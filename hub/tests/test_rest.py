import socket
import sqlite3


from conftest import PNG, PNG_B64, annotation


def count_rows(hub, table):
    with sqlite3.connect(hub.data_dir / "hub.db") as db:
        return db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]


def test_create_batch_and_read_back(hub):
    r = hub.post_batch([
        annotation(),
        annotation(kind="question", body="Why is this here?", page_url="https://app.example.test:8443/other",
                   target={"type": "area", "rect": {"x": 1, "y": 2, "width": 30, "height": 40}},
                   screenshot_png_base64=PNG_B64),
    ], note="overall", author="gar")
    assert r.status_code == 201
    body = r.json()
    assert body["batch_id"].startswith("b_") and len(body["batch_id"]) == 12
    first, second = body["annotation_ids"]
    assert first.startswith("an_") and len(first) == 13

    listed = hub.client.get("/api/annotations").json()["annotations"]
    assert [a["id"] for a in listed] == [second, first]  # newest first
    a = listed[1]
    assert a["origin"] == "https://app.example.test:8443"
    assert a["status"] == "open" and a["author"] == "gar" and a["batch_id"] == body["batch_id"]
    assert a["target"]["selector"] == "#save"
    assert a["has_screenshot"] is False and listed[0]["has_screenshot"] is True
    assert a["message_count"] == 0 and a["last_message_at"] is None and a["last_agent_message"] is None
    assert a["created_at"].endswith("Z") and len(a["created_at"]) == len("2026-01-01T00:00:00.000Z")

    shot = hub.client.get(f"/api/annotations/{second}/screenshot")
    assert shot.status_code == 200 and shot.headers["content-type"] == "image/png" and shot.content == PNG
    assert hub.client.get(f"/api/annotations/{first}/screenshot").status_code == 404
    assert hub.client.get("/api/annotations/an_nope/screenshot").status_code == 404
    assert (hub.data_dir / "shots" / f"{second}.png").read_bytes() == PNG


def test_batch_is_all_or_nothing(hub):
    """G5: an invalid item anywhere rejects the batch with its index and stores nothing."""
    r = hub.post_batch([annotation(), annotation(kind="bogus"), annotation()])
    assert r.status_code == 400
    assert r.json()["index"] == 1
    assert "kind" in r.json()["error"]
    assert count_rows(hub, "annotations") == 0
    assert count_rows(hub, "batches") == 0
    assert list((hub.data_dir / "shots").iterdir()) == []


def test_batch_rollback_removes_written_screenshots(hub, monkeypatch):
    """A failure after the first screenshot was written rolls back rows and deletes the file."""
    from annotate_hub.store import Store

    real = Store._insert_annotation
    calls = []

    def flaky(self, *args, **kwargs):
        if calls:
            raise RuntimeError("boom")
        calls.append(1)
        return real(self, *args, **kwargs)

    monkeypatch.setattr(Store, "_insert_annotation", flaky)
    items = [annotation(screenshot_png_base64=PNG_B64), annotation(screenshot_png_base64=PNG_B64)]
    assert hub.post_batch(items).status_code == 500
    assert len(calls) == 1
    assert count_rows(hub, "annotations") == 0
    assert count_rows(hub, "batches") == 0
    assert list((hub.data_dir / "shots").iterdir()) == []


def test_unspecified_limits_truncate_or_name_the_field(hub):
    long_title, long_name = "t" * 5000, "n" * 500
    r = hub.post_batch([annotation(page_title=long_title, project=long_name)], author=long_name)
    assert r.status_code == 201
    (a,) = hub.client.get("/api/annotations").json()["annotations"]
    assert a["page_title"] == "t" * 2000 and a["project"] == "n" * 200 and a["author"] == "n" * 200
    # a long (but sub-32 KB) URL is accepted
    url = "https://app.example.test/p?q=" + "a" * 20000
    assert hub.post_batch([annotation(page_url=url)]).status_code == 201
    too_long = hub.post_batch([annotation(page_url="https://app.example.test/" + "a" * 33000)])
    assert too_long.status_code == 400 and too_long.json()["error"] == "page_url too long"
    bad = hub.post_batch([annotation(page_url="ftp://x/y")])
    assert bad.json()["error"] == "page_url must be an http(s) URL"
    # empty after strip still means "not given"
    r = hub.post_batch([annotation(project="   ")], author="  ")
    assert r.status_code == 201


def test_inbox_forbids_framing(hub):
    r = hub.client.get("/")
    assert r.status_code == 200
    assert r.headers["content-security-policy"] == "frame-ancestors 'none'"
    assert r.headers["x-frame-options"] == "DENY"


def test_batch_validation_errors(hub):
    cases = [
        ([annotation(body="")], 0),
        ([annotation(page_url="ftp://x/y")], 0),
        ([annotation(), annotation(target="nope")], 1),
        ([annotation(), annotation(), annotation(target={"big": "x" * 60000})], 2),
        ([annotation(), annotation(screenshot_png_base64="!!notbase64")], 1),
        ([annotation(screenshot_png_base64="aGVsbG8=")], 0),  # valid base64, not a PNG
    ]
    for items, index in cases:
        r = hub.post_batch(items)
        assert r.status_code == 400, items
        assert r.json()["index"] == index
    assert hub.post_batch([]).status_code == 400
    assert hub.post_batch([annotation()] * 101).status_code == 400
    assert count_rows(hub, "annotations") == 0


def test_rejects_non_json_content_type(hub):
    r = hub.client.post("/api/batches", content=b"kind=fix", headers={"Content-Type": "text/plain"})
    assert r.status_code == 415
    r = hub.client.post("/mcp", content=b"hi", headers={
        "Content-Type": "text/plain", "Accept": "application/json, text/event-stream"})
    assert r.status_code == 415


def test_rejects_oversized_body(hub):
    # Declared length over 30 MB is refused before the body is read (raw socket: httpx won't lie).
    host, port = hub.url.removeprefix("http://").split(":")
    with socket.create_connection((host, int(port)), timeout=5) as sock:
        sock.sendall((f"POST /api/batches HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {hub.token}\r\n"
                      f"Content-Type: application/json\r\nContent-Length: {31 * 1024 * 1024}\r\n\r\n").encode())
        assert sock.recv(1024).startswith(b"HTTP/1.1 413")


def test_project_map_fills_null_project(hub):
    assert hub.client.put("/api/projects", json={"origin": "https://app.example.test:8443",
                                                 "project": "demo-crm"}).status_code == 200
    assert hub.client.get("/api/projects").json() == {
        "projects": [{"origin": "https://app.example.test:8443", "project": "demo-crm"}]}
    ids = hub.post_batch([annotation(), annotation(project="explicit")]).json()["annotation_ids"]
    assert hub.client.get(f"/api/annotations/{ids[0]}").json()["project"] == "demo-crm"
    assert hub.client.get(f"/api/annotations/{ids[1]}").json()["project"] == "explicit"
    assert [a["id"] for a in hub.client.get("/api/annotations?project=demo-crm").json()["annotations"]] == [ids[0]]
    hub.client.put("/api/projects", json={"origin": "https://app.example.test:8443", "project": None})
    assert hub.client.get("/api/projects").json() == {"projects": []}
    assert hub.client.put("/api/projects", json={"origin": "https://x.test/path", "project": "p"}).status_code == 400


def test_filters(hub):
    ids = hub.post_batch([
        annotation(),
        annotation(kind="research", page_url="https://other.test/a"),
    ]).json()["annotation_ids"]
    hub.client.patch(f"/api/annotations/{ids[0]}", json={"status": "resolved"})
    get = lambda q: [a["id"] for a in hub.client.get("/api/annotations?" + q).json()["annotations"]]
    assert get("status=open") == [ids[1]]
    assert sorted(get("status=open,resolved")) == sorted(ids)
    assert get("kind=research") == [ids[1]]
    assert get("origin=https://other.test") == [ids[1]]
    assert get("page_url=https://other.test/a") == [ids[1]]
    assert len(get("limit=1")) == 1
    batch = hub.client.get(f"/api/annotations/{ids[0]}").json()["batch_id"]
    assert sorted(get(f"batch_id={batch}")) == sorted(ids)
    assert hub.client.get("/api/annotations?status=bogus").status_code == 400


def test_patch(hub):
    (aid,) = hub.post_batch([annotation()]).json()["annotation_ids"]
    r = hub.client.patch(f"/api/annotations/{aid}", json={"status": "acknowledged", "kind": "discuss", "body": "new"})
    assert r.status_code == 200
    a = r.json()
    assert (a["status"], a["kind"], a["body"]) == ("acknowledged", "discuss", "new")
    assert a["updated_at"] >= a["created_at"]
    assert hub.client.patch(f"/api/annotations/{aid}", json={"status": "nope"}).status_code == 400
    assert hub.client.patch("/api/annotations/an_missing", json={"status": "open"}).status_code == 404
    assert hub.client.get("/api/annotations/an_missing").status_code == 404


def test_messages_and_last_agent_message(hub):
    (aid,) = hub.post_batch([annotation()]).json()["annotation_ids"]
    r = hub.client.post(f"/api/annotations/{aid}/messages", json={"body": "Done: " + "y" * 400,
                                                                  "role": "agent", "author": "codex"})
    assert r.status_code == 201
    msg = r.json()
    assert msg["id"].startswith("msg_") and msg["role"] == "agent" and msg["author"] == "codex"
    r = hub.client.post(f"/api/annotations/{aid}/messages", json={"body": "thanks"})
    assert r.json()["role"] == "human" and r.json()["author"] == "gar"
    detail = hub.client.get(f"/api/annotations/{aid}").json()
    assert [m["body"][:5] for m in detail["messages"]] == ["Done:", "thank"]
    item = hub.client.get("/api/annotations").json()["annotations"][0]
    assert item["message_count"] == 2
    assert len(item["last_agent_message"]) == 280 and item["last_agent_message"].startswith("Done:")
    assert item["last_message_at"] == detail["messages"][1]["created_at"]
    assert hub.client.post("/api/annotations/an_missing/messages", json={"body": "x"}).status_code == 404
    assert hub.client.post(f"/api/annotations/{aid}/messages", json={"body": "x", "role": "bot"}).status_code == 400


def test_human_reply_reopens_closed_annotation(hub):
    """G6: a human message on resolved/wontfix reopens; an agent message does not."""
    ids = hub.post_batch([annotation(), annotation()]).json()["annotation_ids"]
    for aid, closed in zip(ids, ["resolved", "wontfix"]):
        hub.client.patch(f"/api/annotations/{aid}", json={"status": closed})
        hub.client.post(f"/api/annotations/{aid}/messages", json={"body": "fixed", "role": "agent"})
        assert hub.client.get(f"/api/annotations/{aid}").json()["status"] == closed
        hub.client.post(f"/api/annotations/{aid}/messages", json={"body": "still broken", "role": "human"})
        assert hub.client.get(f"/api/annotations/{aid}").json()["status"] == "open"


def test_human_reply_keeps_acknowledged(hub):
    (aid,) = hub.post_batch([annotation()]).json()["annotation_ids"]
    hub.client.patch(f"/api/annotations/{aid}", json={"status": "acknowledged"})
    hub.client.post(f"/api/annotations/{aid}/messages", json={"body": "any update?"})
    assert hub.client.get(f"/api/annotations/{aid}").json()["status"] == "acknowledged"


def test_data_url_screenshot_accepted(hub):
    (aid,) = hub.post_batch([annotation(screenshot_png_base64="data:image/png;base64," + PNG_B64)]
                            ).json()["annotation_ids"]
    assert hub.client.get(f"/api/annotations/{aid}/screenshot").content == PNG

"""SQLite storage for batches, annotations, messages and the origin->project map.

All access happens on the event loop thread (handlers and MCP tools are async and the
queries are small), so one connection is shared.
"""

from __future__ import annotations

import base64
import json
import secrets
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

KINDS = ("fix", "question", "discuss", "research")
STATUSES = ("open", "acknowledged", "resolved", "wontfix")
ROLES = ("human", "agent")
CLOSED_STATUSES = ("resolved", "wontfix")

SCHEMA = """
CREATE TABLE IF NOT EXISTS batches (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    note TEXT,
    author TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS annotations (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES batches(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    project TEXT,
    page_url TEXT NOT NULL,
    page_title TEXT,
    origin TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    body TEXT NOT NULL,
    author TEXT NOT NULL,
    target TEXT NOT NULL,
    has_screenshot INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS annotations_project ON annotations(project);
CREATE INDEX IF NOT EXISTS annotations_origin ON annotations(origin);
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    annotation_id TEXT NOT NULL REFERENCES annotations(id),
    author TEXT NOT NULL,
    role TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_annotation ON messages(annotation_id);
CREATE TABLE IF NOT EXISTS projects (
    origin TEXT PRIMARY KEY,
    project TEXT NOT NULL
);
"""


def new_id(prefix: str) -> str:
    """`prefix` + 10 lowercase base32 chars."""
    return prefix + base64.b32encode(secrets.token_bytes(10)).decode().lower()[:10]


def now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _annotation(row: sqlite3.Row) -> dict[str, Any]:
    out = {
        "id": row["id"],
        "batch_id": row["batch_id"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "project": row["project"],
        "page_url": row["page_url"],
        "page_title": row["page_title"],
        "origin": row["origin"],
        "kind": row["kind"],
        "status": row["status"],
        "body": row["body"],
        "author": row["author"],
        "target": json.loads(row["target"]),
        "has_screenshot": bool(row["has_screenshot"]),
    }
    keys = row.keys()
    if "message_count" in keys:
        last_agent = row["last_agent_message"]
        out["message_count"] = row["message_count"]
        out["last_message_at"] = row["last_message_at"]
        out["last_agent_message"] = last_agent[:280] if last_agent is not None else None
    return out


def _message(row: sqlite3.Row) -> dict[str, Any]:
    return {k: row[k] for k in ("id", "annotation_id", "author", "role", "body", "created_at")}


_LIST_SELECT = """
SELECT a.*,
    (SELECT COUNT(*) FROM messages m WHERE m.annotation_id = a.id) AS message_count,
    (SELECT MAX(m.created_at) FROM messages m WHERE m.annotation_id = a.id) AS last_message_at,
    (SELECT m.body FROM messages m WHERE m.annotation_id = a.id AND m.role = 'agent'
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_agent_message
FROM annotations a
"""


class Store:
    def __init__(self, data_dir: Path):
        self.data_dir = Path(data_dir)
        self.shots_dir = self.data_dir / "shots"
        self.shots_dir.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.data_dir / "hub.db", check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.executescript(SCHEMA)

    def close(self) -> None:
        self.db.close()

    def shot_path(self, annotation_id: str) -> Path:
        return self.shots_dir / f"{annotation_id}.png"

    # --- projects -------------------------------------------------------

    def project_for_origin(self, origin: str) -> str | None:
        row = self.db.execute("SELECT project FROM projects WHERE origin = ?", (origin,)).fetchone()
        return row["project"] if row else None

    def list_project_map(self) -> list[dict[str, str]]:
        rows = self.db.execute("SELECT origin, project FROM projects ORDER BY origin").fetchall()
        return [{"origin": r["origin"], "project": r["project"]} for r in rows]

    def set_project(self, origin: str, project: str | None) -> None:
        if project is None:
            self.db.execute("DELETE FROM projects WHERE origin = ?", (origin,))
        else:
            self.db.execute(
                "INSERT INTO projects(origin, project) VALUES(?, ?) "
                "ON CONFLICT(origin) DO UPDATE SET project = excluded.project",
                (origin, project),
            )

    def project_counts(self) -> list[dict[str, Any]]:
        """Every project seen on an annotation or in the map, with per-status counts."""
        rows = self.db.execute(
            "SELECT project, status, COUNT(*) AS n FROM annotations GROUP BY project, status"
        ).fetchall()
        out: dict[str | None, dict[str, Any]] = {}
        for r in rows:
            entry = out.setdefault(r["project"], {"project": r["project"], "origins": []})
            entry[r["status"]] = r["n"]
        for m in self.list_project_map():
            entry = out.setdefault(m["project"], {"project": m["project"], "origins": []})
            entry["origins"].append(m["origin"])
        for entry in out.values():
            for s in STATUSES:
                entry.setdefault(s, 0)
        return sorted(out.values(), key=lambda e: (e["project"] is None, e["project"] or ""))

    # --- batches / annotations -----------------------------------------

    def create_batch(self, note: str | None, author: str, items: list[dict[str, Any]]) -> tuple[str, list[dict]]:
        """Insert a batch and all its annotations in one transaction; screenshots are written
        inside it and removed again if anything fails. Each item carries validated fields plus
        optional `screenshot` bytes. Returns (batch_id, created annotation dicts)."""
        batch_id = new_id("b_")
        ts = now_iso()
        written: list[Path] = []
        created: list[dict] = []
        try:
            self.db.execute("BEGIN IMMEDIATE")
            self.db.execute(
                "INSERT INTO batches(id, created_at, note, author) VALUES(?, ?, ?, ?)",
                (batch_id, ts, note, author),
            )
            for item in items:
                created.append(self._insert_annotation(batch_id, ts, author, item, written))
            self.db.execute("COMMIT")
        except BaseException:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            for p in written:
                p.unlink(missing_ok=True)
            raise
        return batch_id, created

    def _insert_annotation(self, batch_id: str, ts: str, author: str, item: dict, written: list[Path]) -> dict:
        ann_id = new_id("an_")
        project = item.get("project")
        if project is None:
            project = self.project_for_origin(item["origin"])
        shot = item.get("screenshot")
        self.db.execute(
            "INSERT INTO annotations(id, batch_id, created_at, updated_at, project, page_url, page_title,"
            " origin, kind, status, body, author, target, has_screenshot)"
            " VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)",
            (
                ann_id, batch_id, ts, ts, project, item["page_url"], item.get("page_title"),
                item["origin"], item["kind"], item["body"], author,
                json.dumps(item["target"], separators=(",", ":")), 1 if shot else 0,
            ),
        )
        if shot:
            path = self.shot_path(ann_id)
            written.append(path)
            path.write_bytes(shot)
        return {"id": ann_id, "project": project, "batch_id": batch_id}

    def batch_note(self, batch_id: str) -> str | None:
        row = self.db.execute("SELECT note FROM batches WHERE id = ?", (batch_id,)).fetchone()
        return row["note"] if row else None

    def list_annotations(
        self,
        *,
        project: str | None = None,
        origin: str | None = None,
        page_url: str | None = None,
        page_url_contains: str | None = None,
        statuses: list[str] | None = None,
        kind: str | None = None,
        batch_id: str | None = None,
        ids: list[str] | None = None,
        limit: int = 200,
    ) -> list[dict[str, Any]]:
        where: list[str] = []
        args: list[Any] = []
        for col, val in (("project", project), ("origin", origin), ("page_url", page_url),
                         ("kind", kind), ("batch_id", batch_id)):
            if val is not None:
                where.append(f"a.{col} = ?")
                args.append(val)
        if page_url_contains:
            where.append("instr(a.page_url, ?) > 0")
            args.append(page_url_contains)
        if statuses:
            where.append(f"a.status IN ({','.join('?' * len(statuses))})")
            args.extend(statuses)
        if ids is not None:
            where.append(f"a.id IN ({','.join('?' * len(ids))})")
            args.extend(ids)
        sql = _LIST_SELECT
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?"
        args.append(limit)
        return [_annotation(r) for r in self.db.execute(sql, args).fetchall()]

    def get_annotation(self, ann_id: str) -> dict[str, Any] | None:
        row = self.db.execute(_LIST_SELECT + " WHERE a.id = ?", (ann_id,)).fetchone()
        return _annotation(row) if row else None

    def get_messages(self, ann_id: str) -> list[dict[str, Any]]:
        rows = self.db.execute(
            "SELECT * FROM messages WHERE annotation_id = ? ORDER BY created_at, rowid", (ann_id,)
        ).fetchall()
        return [_message(r) for r in rows]

    def update_annotation(self, ann_id: str, fields: dict[str, Any]) -> dict[str, Any] | None:
        if self.get_annotation(ann_id) is None:
            return None
        if fields:
            cols = ", ".join(f"{k} = ?" for k in fields)
            self.db.execute(
                f"UPDATE annotations SET {cols}, updated_at = ? WHERE id = ?",
                (*fields.values(), now_iso(), ann_id),
            )
        return self.get_annotation(ann_id)

    def add_message(self, ann_id: str, body: str, author: str, role: str) -> dict[str, Any] | None:
        ann = self.get_annotation(ann_id)
        if ann is None:
            return None
        msg = {
            "id": new_id("msg_"),
            "annotation_id": ann_id,
            "author": author,
            "role": role,
            "body": body,
            "created_at": now_iso(),
        }
        self.db.execute("BEGIN IMMEDIATE")
        try:
            self.db.execute(
                "INSERT INTO messages(id, annotation_id, author, role, body, created_at) VALUES(?, ?, ?, ?, ?, ?)",
                (msg["id"], ann_id, author, role, body, msg["created_at"]),
            )
            # The reviewer answering on a closed thread reopens it.
            if role == "human" and ann["status"] in CLOSED_STATUSES:
                self.db.execute(
                    "UPDATE annotations SET status = 'open', updated_at = ? WHERE id = ?",
                    (msg["created_at"], ann_id),
                )
            self.db.execute("COMMIT")
        except BaseException:
            self.db.execute("ROLLBACK")
            raise
        return msg

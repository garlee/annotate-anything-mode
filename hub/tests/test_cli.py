import stat

from annotate_hub.cli import load_or_create_token, parse_args


def test_token_created_private_and_reused(tmp_path, capsys):
    path = tmp_path / "cfg" / "annotate-hub" / "token"
    token = load_or_create_token(path)
    assert len(token) >= 43  # 32 bytes urlsafe base64
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
    out = capsys.readouterr().out
    assert str(path) in out and token not in out
    assert load_or_create_token(path) == token


def test_env_fallbacks(monkeypatch):
    monkeypatch.setenv("ANNOTATE_HUB_PORT", "5000")
    monkeypatch.setenv("ANNOTATE_HUB_TOKEN_FILE", "/x/token")
    args = parse_args([])
    assert (args.host, args.port, args.token_file) == ("127.0.0.1", 5000, "/x/token")
    assert parse_args(["--port", "6000"]).port == 6000

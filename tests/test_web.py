"""./demo web: the browser demo manager's server, driven through aiohttp's test
client against a throwaway repo (its own demos, personas, tokens.json, state
file and a fake bot), so nothing touches real demos, Slack or ./run.sh.
Plain sync tests wrapping asyncio.run, like test_tui.py.
"""
import asyncio
import json
import shutil
import textwrap
from pathlib import Path

import pytest
from aiohttp.test_utils import TestClient, TestServer

from demokit import health, state
from demokit.bot import BotProcess
from demokit.web import server
from demokit.web.server import HEADER, Manager, create_app

REAL_PERSONA = Path(__file__).resolve().parent.parent / "personas" / "claude_ai.md"
OK = {HEADER: "1"}


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(state, "STATE_PATH", tmp_path / "state.json")
    monkeypatch.setattr(health, "setup_checks", lambda root=None: [])
    monkeypatch.setattr(server, "other_bot_pids", lambda mine=None: [])


def _write(root, rel, text=""):
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(textwrap.dedent(text))
    return p


@pytest.fixture
def repo(tmp_path):
    root = tmp_path / "repo"
    seed = _write(root, "channels/seed_acme.py", """\
        import sys
        print("posting as", " ".join(sys.argv[1:]) or "nobody")
        sys.exit(3 if "--fail" in sys.argv else 0)
        """)
    _write(root, "demos/acme.toml", f"""\
        name = "Hero refactor"
        customer = "Acme"
        summary = "The hero story."
        scenarios = ["billing_webhook"]
        trigger = "refactor the billing webhook to a durable queue"
        channels = ["acme-hero"]
        files = ["channels/seed_acme.py", "docs/acme/talk.md"]
        docs = [{{ label = "Talk track", path = "docs/acme/talk.md" }}]

        [[actions]]
        id = "post"
        label = "Post backstory"
        run = ["{seed}", "--create"]
        options = [{{ flag = "--invite", label = "Also invite the cast" }}, {{ flag = "--fail", label = "Fail" }}]
        """)
    _write(root, "docs/acme/talk.md", "# talk\n")
    _write(root, "demos/example.toml", 'name = "Built-in example"\nexample = true\n')
    (root / "personas").mkdir()
    shutil.copy(REAL_PERSONA, root / "personas" / "claude_ai.md")
    tokens = root / "tokens.json"
    tokens.write_text(json.dumps({"workspace_id": "W1", "team_id": "T1", "bots": {"A123": {
        "name": "Claude AI", "bot_token": "test-bot-token", "bot_user_id": "U1", "app_token": "test-app-token"}}}))
    tokens.chmod(0o600)
    return root


@pytest.fixture
def fake_bot(tmp_path):
    script = _write(tmp_path, "fake_bot.sh", """\
        #!/usr/bin/env bash
        trap 'exit 0' INT
        echo "bot up, code=$SLACK_CODE_ENABLED tag=$SLACK_TAG_ENABLED"
        while true; do sleep 0.1; done
        """)
    script.chmod(0o755)
    bot = BotProcess(command=(str(script),), cwd=tmp_path)
    yield bot
    bot.stop(grace=0.5)


def _serve(repo, bot, test):
    """Run ``test(client, manager)`` against a server on the throwaway repo."""
    async def go():
        m = Manager(repo, bot)
        async with TestClient(TestServer(create_app(m), host="127.0.0.1")) as client:
            await test(client, m)
    asyncio.run(go())


async def _wait(cond, timeout=10.0):
    for _ in range(int(timeout / 0.05)):
        if cond():
            return
        await asyncio.sleep(0.05)
    raise AssertionError("timed out")


def test_state_lists_demos(repo, fake_bot):
    async def t(c, m):
        data = await (await c.get("/api/state")).json()
        assert [d["id"] for d in data["demos"]] == ["acme", "example"]
        assert data["agent"] == "Claude AI"
        assert data["bot"] == {"running": False, "elsewhere": False}
        page = await (await c.get("/api/demos/acme")).json()
        assert page["name"] == "Hero refactor" and page["actions"][0]["label"] == "Post backstory"
        assert page["docs"] == [{"label": "Talk track", "path": "docs/acme/talk.md", "markdown": True}]
        assert (await c.get("/api/demos/nope")).status == 404
    _serve(repo, fake_bot, t)


def test_guard_refuses_other_sites(repo, fake_bot):
    async def t(c, m):
        assert (await c.post("/api/bot/start")).status == 403            # no header
        assert (await c.get("/api/state", headers={"Host": "evil.example"})).status == 403
        assert (await c.post("/api/demos/acme/responds", json={"on": False}, headers=OK)).status == 200
    _serve(repo, fake_bot, t)


def test_files_only_serves_demo_docs(repo, fake_bot):
    _write(repo, "docs/acme/click-path.html", "<p>hi</p>")
    async def t(c, m):
        r = await c.get("/files/docs/acme/talk.md")
        assert r.status == 200 and "# talk" in await r.text()
        r = await c.get("/files/docs/acme/click-path.html")
        assert r.status == 200 and r.content_type == "text/html"
        assert (await c.get("/files/tokens.json")).status == 404
        assert (await c.get("/files/docs/acme/../../tokens.json")).status == 404
        assert (await c.get("/files/channels/seed_acme.py")).status == 404
    _serve(repo, fake_bot, t)


def test_run_action_streams_and_records(repo, fake_bot):
    async def t(c, m):
        r = await c.post("/api/demos/acme/run", json={"action": "post", "flags": ["--rm-rf"]}, headers=OK)
        assert r.status == 400  # only flags the manifest declares
        r = await c.post("/api/demos/acme/run", json={"action": "post", "flags": ["--invite"]}, headers=OK)
        assert r.status == 200
        await _wait(lambda: m.running is None and m.outputs.get(("acme", "post"), {}).get("code") is not None)
        out = await (await c.get("/api/demos/acme/output/post")).json()
        assert out == {"lines": ["posting as --create --invite"], "code": 0, "running": False}
        page = await (await c.get("/api/demos/acme")).json()
        assert page["actions"][0]["last"]["ok"] is True and page["actions"][0]["has_output"]
        assert any("Done: Post backstory" in e["text"] for e in m.activity)

        # Each streamed line carries its number, so the page can merge it with a fetched copy.
        q = asyncio.Queue()
        m._queues.add(q)
        await c.post("/api/demos/acme/run", json={"action": "post", "flags": ["--fail"]}, headers=OK)
        assert m.running == ("acme", "post")  # marked before the reply, not a moment after
        await _wait(lambda: m.outputs[("acme", "post")]["code"] == 3)
        assert any("Failed (exit 3)" in e["text"] for e in m.activity)
        events = [q.get_nowait() for _ in range(q.qsize())]
        assert [(e["line"], e["n"]) for e in events if e["type"] == "output"] == [("posting as --create --fail", 1)]
    _serve(repo, fake_bot, t)


def test_mute_delete_and_restore(repo, fake_bot):
    async def t(c, m):
        await c.post("/api/demos/acme/responds", json={"on": False}, headers=OK)
        assert "acme" in state.hidden_demo_ids()
        await c.post("/api/demos/acme/responds", json={"on": True}, headers=OK)
        assert "acme" not in state.hidden_demo_ids()

        assert (await c.post("/api/demos/example/delete", headers=OK)).status == 400  # samples can't be deleted
        plan = await (await c.get("/api/demos/acme/delete-plan")).json()
        assert "demos/acme.toml" in plan["move"]
        assert (await c.post("/api/demos/acme/delete", headers=OK)).status == 200
        assert not (repo / "demos/acme.toml").exists()
        entries = await (await c.get("/api/trash")).json()
        assert [e["demo_name"] for e in entries] == ["Hero refactor"]
        r = await c.post(f"/api/trash/{entries[0]['name']}/restore", headers=OK)
        assert (await r.json())["demo_id"] == "acme"
        assert (repo / "demos/acme.toml").exists()
    _serve(repo, fake_bot, t)


def test_bot_start_stop_and_features(repo, fake_bot):
    async def t(c, m):
        r = await c.post("/api/settings", json={"slack_code": True, "tag": False}, headers=OK)
        assert (await r.json())["restarting"] is False
        assert state.bot_features() == {"slack_code": True, "tag": False}
        assert (await c.post("/api/bot/start", headers=OK)).status == 200
        await _wait(lambda: any("bot up" in line for line in m.bot_log))
        assert any("code=1 tag=0" in line for line in m.bot_log)
        assert (await (await c.get("/api/state")).json())["bot"]["running"] is True
        await c.post("/api/bot/stop", headers=OK)
        assert not fake_bot.running
        assert any(e["text"] == "Bot stopped" for e in m.activity)
    _serve(repo, fake_bot, t)


def test_persona_create_and_apply(repo, fake_bot):
    async def t(c, m):
        r = await c.post("/api/personas", json={"name": "GitHub Copilot", "maker": "GitHub"}, headers=OK)
        slug = (await r.json())["slug"]
        assert (await c.post("/api/personas", json={"name": "", "maker": ""}, headers=OK)).status == 400
        await c.post("/api/settings", json={"persona": slug}, headers=OK)
        bot = json.loads((repo / "tokens.json").read_text())["bots"]["A123"]
        assert (bot["persona"], bot["name"]) == (slug, "GitHub Copilot")
        assert (repo / "tokens.json").stat().st_mode & 0o077 == 0
    _serve(repo, fake_bot, t)


def test_persona_delete(repo, fake_bot):
    async def t(c, m):
        r = await c.post("/api/personas", json={"name": "Devin", "maker": "Cognition"}, headers=OK)
        slug = (await r.json())["slug"]
        await c.post("/api/settings", json={"persona": slug}, headers=OK)
        r = await c.post(f"/api/personas/{slug}/delete", headers=OK)
        assert r.status == 400 and "Switch" in (await r.json())["error"]    # in use
        await c.post("/api/settings", json={"persona": "claude_ai"}, headers=OK)
        assert (await c.post("/api/personas/claude_ai/delete", headers=OK)).status == 400  # built in
        assert (await c.post(f"/api/personas/{slug}/delete", headers=OK)).status == 200
        assert not (repo / "personas" / f"{slug}.md").exists()
        assert list((repo / ".trash" / "personas").glob(f"*-{slug}.md"))
        assert (await c.post(f"/api/personas/{slug}/delete", headers=OK)).status == 404
    _serve(repo, fake_bot, t)

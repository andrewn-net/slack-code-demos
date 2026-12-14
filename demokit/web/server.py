"""The demo manager in a browser (``./demo web``).

A small aiohttp server on 127.0.0.1 over the same demokit library the terminal
UI uses, so both front ends read and write the same manifests, run log, hidden
list and bot settings. The page (``static/``) is plain HTML/CSS/JS with no build
step; it fetches JSON from ``/api/...`` and gets live lines (action output, the
bot's log, the activity log) over one server-sent-events stream.

Only this Mac can reach it: it binds to 127.0.0.1, refuses any other Host
header (so another website can't reach it through DNS tricks), and every
request that changes something needs a custom header, which a page on another
site can't send without a CORS preflight this server never answers.
"""
from __future__ import annotations

import asyncio
import json
import mimetypes
import shlex
import shutil
import subprocess
import sys
import time
from collections import deque
from pathlib import Path

from aiohttp import web

from demokit import actions, github, health, personas, routing, slack_links, state, trash
from demokit.bot import BotProcess, other_bot_pids
from demokit.manifest import ROOT, Demo, load_demos

STATIC = Path(__file__).resolve().parent / "static"
HEADER = "X-Demo-Manager"
SURFACE_NAMES = {"slack_code": "Slack Code", "claude_tag": "Claude Tag", "slack": "Seeded messages"}
CLEAN_EXIT = (0, None, -2, 130)


class Manager:
    """Everything the page shows that isn't on disk: the bot this server
    started, the action running now, what each action printed this session,
    and the activity log."""

    def __init__(self, root: Path = ROOT, bot: BotProcess | None = None):
        self.root = root
        self.bot = bot or BotProcess(cwd=root)
        self.running: tuple[str, str] | None = None
        self.outputs: dict[tuple[str, str], dict] = {}   # (demo, action) → {"lines", "code"}
        self.activity: deque[dict] = deque(maxlen=500)
        self.bot_log: deque[str] = deque(maxlen=5000)
        self.bot_elsewhere = False
        self.github_jobs: dict[str, dict] = {}            # demo id → {"lines", "busy", "result"}
        self.self_test: dict | None = None                 # {"running"} or the result
        self._queues: set[asyncio.Queue] = set()
        self._bot_was_running = False
        self._bot_stopping = False
        self._tasks: list[asyncio.Task] = []

    # ---- events -----------------------------------------------------------------

    def publish(self, kind: str, **data) -> None:
        msg = {"type": kind, **data}
        for q in list(self._queues):
            q.put_nowait(msg)

    def record(self, text: str, tone: str = "") -> None:
        entry = {"at": time.time(), "text": text, "tone": tone}
        self.activity.append(entry)
        self.publish("activity", entry=entry)

    def changed(self) -> None:
        """Tell the page to fetch the state again."""
        self.publish("changed")

    # ---- the bot ----------------------------------------------------------------

    @property
    def agent(self) -> str:
        cur = personas.current(self.root)
        return (cur.slack_name if cur and cur.slack_name else "") or "the bot"

    def _bot_line(self, line: str) -> None:
        self.bot_log.append(line)
        self.publish("bot-log", line=line)

    def pump_bot(self) -> None:
        for line in self.bot.drain():
            self._bot_line(line)
        running = self.bot.running
        if running == self._bot_was_running:
            return
        code = self.bot.exit_code
        self._bot_was_running = running
        if running:
            self.record("Bot started", "good")
        elif self._bot_stopping or code in CLEAN_EXIT:
            self.record("Bot stopped")
        else:
            self.record(f"Bot stopped unexpectedly (exit {code}). See Bot log.", "bad")
            self.publish("notify", text="The bot stopped unexpectedly. Open Activity, then Bot log, to see why.",
                         tone="bad")
        self.changed()

    def start_bot(self) -> None:
        if self.bot.running:
            return
        f = state.bot_features()
        env = {"SLACK_CODE_ENABLED": "1" if f["slack_code"] else "", "SLACK_TAG_ENABLED": "1" if f["tag"] else "0"}
        self._bot_line(f"Starting the bot (appears in Slack as {self.agent})")
        self.bot.start(env)
        self.pump_bot()

    async def stop_bot(self) -> None:
        self._bot_stopping = True
        self._bot_line("Stopping the bot…")
        try:
            await asyncio.to_thread(self.bot.stop)
        finally:
            self._bot_stopping = False
        self.pump_bot()

    async def restart_bot(self) -> None:
        self._bot_stopping = True
        self._bot_line("Restarting the bot…")
        try:
            await asyncio.to_thread(self.bot.stop)
        finally:
            self._bot_stopping = False
        self.pump_bot()
        self.start_bot()

    async def _watch_bot(self) -> None:
        while True:
            self.pump_bot()
            await asyncio.sleep(0.25)

    async def _watch_elsewhere(self) -> None:
        while True:
            found = bool(await asyncio.to_thread(other_bot_pids, self.bot))
            if found != self.bot_elsewhere:
                self.bot_elsewhere = found
                self.changed()
            await asyncio.sleep(3)

    async def on_startup(self, _app) -> None:
        self._tasks = [asyncio.create_task(self._watch_bot()), asyncio.create_task(self._watch_elsewhere())]

    async def on_shutdown(self, _app) -> None:
        for t in self._tasks:
            t.cancel()
        for q in list(self._queues):
            q.put_nowait(None)
        if self.bot.running:
            print("[demo] Stopping the bot…")
            await self.stop_bot()

    # ---- actions ----------------------------------------------------------------

    def start_action(self, d: Demo, action_id: str, flags: list[str]) -> asyncio.Task:
        """Mark it running before returning, so the page's next read already sees it."""
        a = d.action(action_id)
        self.outputs[(d.id, a.id)] = {"lines": [], "code": None}
        self.running = (d.id, a.id)
        self.record(f"{d.name}: {a.label}{' ' + ' '.join(flags) if flags else ''}", "strong")
        self.changed()
        return asyncio.create_task(self._run_action(d, a.id, flags))

    async def _run_action(self, d: Demo, action_id: str, flags: list[str]) -> None:
        a = d.action(action_id)
        out = self.outputs[(d.id, a.id)]

        def on_line(line: str) -> None:
            out["lines"].append(line)
            # n: the line's number, so the page can join what it fetched with what streams in.
            self.publish("output", demo=d.id, action=a.id, line=line, n=len(out["lines"]))

        try:
            code = await actions.run_action_async(d, a, flags, on_line=on_line)
        except Exception as e:  # noqa: BLE001 — report it, keep serving
            on_line(f"Couldn't start it: {e}")
            code = -1
        finally:
            self.running = None
        out["code"] = code
        self.record(f"Done: {a.label}" if code == 0 else f"Failed (exit {code}): {a.label}",
                    "good" if code == 0 else "bad")
        self.publish("output-done", demo=d.id, action=a.id, code=code)
        self.changed()


# ---- what the page reads ---------------------------------------------------------

def _last(demo_id: str, action_id: str) -> dict | None:
    r = state.last_run(demo_id, action_id)
    return {"started": r["started"], "ok": r.get("exit_code") == 0} if r else None


def _errors(checks: list[health.Check]) -> list[str]:
    return [c.label for c in checks if not c.ok and not c.warn]


def demo_summary(d: Demo, checks: list[health.Check], hidden: set[str]) -> dict:
    return {"id": d.id, "name": d.name, "customer": d.customer, "example": d.example,
            "hidden": d.id in hidden, "problems": len(_errors(checks))}


def demo_page(m: Manager, d: Demo, demos: list[Demo]) -> dict:
    hidden = d.id in state.hidden_demo_ids()
    f = state.bot_features()
    off = [name for name, slugs, key in (("Slack Code", d.scenarios, "slack_code"),
                                         ("In-thread tasks", d.tag_scenarios, "tag")) if slugs and not f[key]]
    acts = []
    for a in d.actions:
        acts.append({
            "id": a.id, "label": a.label, "note": a.note, "step": a.step, "preview": a.preview,
            "destructive": a.destructive, "confirm": a.confirm, "repeat_warning": a.repeat_warning,
            "options": [{"flag": o.flag, "label": o.label} for o in a.options],
            "last": _last(d.id, a.id), "has_output": (d.id, a.id) in m.outputs,
            "running": m.running == (d.id, a.id),
        })
    if d.actions:
        where = "Reply in the backstory thread" + (f" in #{d.channels[0]}" if d.channels else "") + " with"
    elif d.tag_scenarios and not d.scenarios:
        where = "@-mention the bot in a channel thread with"
    else:
        where = "@-mention the bot in any channel with"
    instead = ""
    if d.trigger:
        r = routing.preview(d.trigger, demos, without=() if hidden else d.scenarios + d.tag_scenarios)
        if r.surface == "reply":
            instead = "just gets a reply in the thread"
        elif r.scenario == "freeform" or r.demo is None:
            instead = "builds something from scratch"
        else:
            instead = f"opens “{r.demo.name}”"
    return {
        "id": d.id, "name": d.name, "customer": d.customer, "summary": d.summary, "example": d.example,
        "hidden": hidden, "kind": " · ".join(SURFACE_NAMES.get(s, s) for s in d.surfaces),
        "errors": _errors(health.demo_checks(d, demos, m.root)), "features_off": off,
        "features_off_keys": [key for slugs, key in ((d.scenarios, "slack_code"), (d.tag_scenarios, "tag"))
                              if slugs and not f[key]],
        "actions": acts, "trigger": d.trigger, "startable": bool(d.trigger and (d.scenarios or d.tag_scenarios)),
        "where": where, "channels": list(d.channels),
        "routes": bool(d.scenarios or d.tag_scenarios), "phrases": list(routing.phrases(d)),
        "task_words": list(routing.task_words()) if d.scenarios else [], "instead": instead,
        "docs": [{"label": doc.label, "path": doc.path, "markdown": doc.path.lower().endswith((".md", ".markdown"))}
                 for doc in d.docs],
        "github": not d.example and github.has_code(d),
    }


def github_state(st: github.RepoState) -> dict:
    return {"error": st.error, "owner": st.owner, "repo": st.repo, "exists": st.exists, "pr_url": st.pr_url,
            "pr_number": st.pr_number, "repo_url": st.repo_url, "connected": st.connected}


def _check(c: health.Check) -> dict:
    return {"label": c.label, "ok": c.ok, "warn": c.warn, "detail": c.detail}


def doc_dirs(demos: list[Demo], root: Path) -> list[Path]:
    """Folders the page may read files from: wherever a demo keeps its docs
    (so an HTML click path's links to its sibling files work)."""
    return list({(root / doc.path).resolve().parent for d in demos for doc in d.docs})


def open_terminal_with(command: str, root: Path) -> bool:
    """Open a new Terminal window running ``command`` in the repo (macOS)."""
    if sys.platform != "darwin":
        return False
    line = f"cd {shlex.quote(str(root))} && {command}".replace("\\", "\\\\").replace('"', '\\"')
    r = subprocess.run(["osascript", "-e", f'tell application "Terminal" to do script "{line}"',
                        "-e", 'tell application "Terminal" to activate'], capture_output=True)
    return r.returncode == 0


# ---- the app ---------------------------------------------------------------------

def create_app(m: Manager) -> web.Application:
    @web.middleware
    async def guard(request: web.Request, handler):
        if request.host.rsplit(":", 1)[0] not in ("127.0.0.1", "localhost"):
            return web.Response(status=403, text="This page only opens from this Mac.")
        if request.method != "GET" and request.headers.get(HEADER) != "1":
            return web.Response(status=403, text="Missing header.")
        return await handler(request)

    app = web.Application(middlewares=[guard])
    app.on_startup.append(m.on_startup)
    app.on_shutdown.append(m.on_shutdown)
    r = web.RouteTableDef()

    def demos() -> list[Demo]:
        return load_demos(m.root)

    def find(request) -> tuple[Demo, list[Demo]]:
        ds = demos()
        d = next((x for x in ds if x.id == request.match_info["id"]), None)
        if d is None:
            raise web.HTTPNotFound(text="No such demo.")
        return d, ds

    async def body(request) -> dict:
        try:
            data = await request.json()
        except (ValueError, json.JSONDecodeError):
            return {}
        return data if isinstance(data, dict) else {}

    def problem(text: str, status: int = 400) -> web.Response:
        return web.json_response({"error": text}, status=status)

    # -- the page

    @r.get("/")
    async def index(_):
        return web.FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-store"})

    @r.get("/static/{name}")
    async def static(request):
        path = (STATIC / request.match_info["name"]).resolve()
        if path.parent != STATIC or not path.is_file():
            raise web.HTTPNotFound()
        return web.FileResponse(path, headers={"Cache-Control": "no-store"})

    @r.get("/files/{path:.+}")
    async def files(request):
        """A demo's doc, or a file next to one (an HTML click path, its images)."""
        path = (m.root / request.match_info["path"]).resolve()
        if not path.is_file() or not any(path.is_relative_to(d) for d in doc_dirs(demos(), m.root)):
            raise web.HTTPNotFound(text="Not a demo doc.")
        ctype = mimetypes.guess_type(path.name)[0] or "text/plain"
        if ctype.startswith("text/") or path.suffix.lower() in (".md", ".markdown", ".txt"):
            ctype = "text/html" if path.suffix.lower() in (".html", ".htm") else "text/plain"
            return web.Response(body=path.read_bytes(), content_type=ctype, charset="utf-8")
        return web.FileResponse(path)

    # -- state

    @r.get("/api/state")
    async def get_state(_):
        def build():
            ds = demos()
            hidden = state.hidden_demo_ids()
            setup = health.setup_checks(m.root)
            return {
                "demos": [demo_summary(d, health.demo_checks(d, ds, m.root), hidden) for d in ds],
                "setup_errors": _errors(setup),
                "trash": len(trash.list_trash(m.root)),
            }
        data = await asyncio.to_thread(build)
        data.update(
            agent=m.agent, bot={"running": m.bot.running, "elsewhere": m.bot_elsewhere},
            running=list(m.running) if m.running else None, claude=bool(shutil.which("claude")),
        )
        return web.json_response(data)

    @r.get("/api/logs")
    async def get_logs(_):
        return web.json_response({"activity": list(m.activity), "bot": list(m.bot_log)})

    @r.get("/api/events")
    async def events(request):
        resp = web.StreamResponse(headers={"Content-Type": "text/event-stream", "Cache-Control": "no-store"})
        await resp.prepare(request)
        q: asyncio.Queue = asyncio.Queue()
        m._queues.add(q)
        try:
            while True:
                try:
                    msg = await asyncio.wait_for(q.get(), timeout=15)
                except TimeoutError:
                    await resp.write(b": keep-alive\n\n")
                    continue
                if msg is None:
                    break
                await resp.write(f"data: {json.dumps(msg)}\n\n".encode())
        except (ConnectionResetError, asyncio.CancelledError):
            pass
        finally:
            m._queues.discard(q)
        return resp

    # -- one demo

    @r.get("/api/demos/{id}")
    async def get_demo(request):
        d, ds = find(request)
        return web.json_response(await asyncio.to_thread(demo_page, m, d, ds))

    @r.post("/api/demos/{id}/run")
    async def run(request):
        d, _ = find(request)
        data = await body(request)
        a = d.action(str(data.get("action", "")))
        if a is None:
            return problem("This demo has no such action.")
        if m.running:
            return problem("Hang on, the last action is still running.", 409)
        flags = [f for f in data.get("flags", []) if isinstance(f, str)]
        try:
            actions.build_command(a, flags)
        except ValueError as e:
            return problem(str(e))
        m.start_action(d, a.id, flags)
        return web.json_response({"ok": True})

    @r.get("/api/demos/{id}/output/{action}")
    async def output(request):
        d, _ = find(request)
        out = m.outputs.get((d.id, request.match_info["action"]), {"lines": [], "code": None})
        running = m.running == (d.id, request.match_info["action"])
        return web.json_response({"lines": out["lines"], "code": out["code"], "running": running})

    @r.post("/api/demos/{id}/responds")
    async def responds(request):
        d, _ = find(request)
        on = bool((await body(request)).get("on"))
        state.set_hidden(d.id, d.scenarios, d.tag_scenarios, hidden=not on)
        m.record(f"Turned “{d.name}” {'on' if on else 'off'}")
        m.changed()
        return web.json_response({"ok": True})

    @r.get("/api/demos/{id}/delete-plan")
    async def delete_plan(request):
        d, ds = find(request)
        try:
            plan = trash.plan_delete(d, ds, m.root)
        except ValueError as e:
            return problem(str(e))
        return web.json_response({"move": list(plan.move), "kept": [list(k) for k in plan.kept_shared]})

    @r.post("/api/demos/{id}/delete")
    async def delete(request):
        d, ds = find(request)
        try:
            trash.delete(trash.plan_delete(d, ds, m.root), m.root)
        except ValueError as e:
            return problem(str(e))
        m.record(f"Deleted “{d.name}” (restorable from Recently deleted)")
        m.changed()
        return web.json_response({"ok": True, "bot_running": m.bot.running})

    @r.get("/api/channel/{name}")
    async def channel(request):
        name = request.match_info["name"]
        try:
            urls = await asyncio.to_thread(slack_links.channel_urls, name)
        except Exception as e:  # noqa: BLE001 — tell the SE
            return problem(f"Couldn't look up #{name}: {e}")
        if not urls:
            return problem(f"There's no #{name} in Slack yet. Set the scene first.", 404)
        return web.json_response({"url": urls[0], "web_url": urls[1]})

    # -- GitHub PR tab

    @r.get("/api/demos/{id}/github")
    async def gh_get(request):
        d, _ = find(request)
        st = await asyncio.to_thread(github.lookup, d, None, m.root)
        job = m.github_jobs.get(d.id)
        return web.json_response({**github_state(st), "busy": bool(job and job["busy"])})

    @r.get("/api/github/owners")
    async def gh_owners(_):
        orgs, me = await asyncio.gather(asyncio.to_thread(github.list_orgs), asyncio.to_thread(github.login))
        return web.json_response({"owners": orgs + ([me] if me else []), "me": me})

    @r.post("/api/demos/{id}/github/{what}")
    async def gh_do(request):
        d, _ = find(request)
        what, data = request.match_info["what"], await body(request)
        if what == "setup":
            owner = str(data.get("owner") or "")
            job = m.github_jobs.get(d.id)
            if not owner:
                return problem("Pick an account first.")
            if job and job["busy"]:
                return problem("Already working on it.", 409)
            job = m.github_jobs[d.id] = {"busy": True}

            def log(msg: str) -> None:
                m.publish("github-log", demo=d.id, line=msg)

            async def go():
                loop = asyncio.get_running_loop()
                try:
                    res = await asyncio.to_thread(github.create, d, owner,
                                                  lambda s: loop.call_soon_threadsafe(log, s), m.root)
                except Exception as e:  # noqa: BLE001
                    res = github.SetupResult(False, error=str(e))
                job["busy"] = False
                if res.ok:
                    m.record(f"GitHub PR tab on for “{d.name}”", "good")
                m.publish("github-done", demo=d.id, ok=res.ok, pr_url=res.pr_url, error=res.error)
            asyncio.create_task(go())
            return web.json_response({"ok": True})
        st = await asyncio.to_thread(github.lookup, d, None, m.root)
        if what == "connect" and st.pr_url:
            await asyncio.to_thread(github.connect, d, st.pr_url, m.root)
            m.record(f"Connected “{d.name}” to {st.pr_url}", "good")
        elif what == "disconnect":
            await asyncio.to_thread(github.disconnect, d, m.root)
            m.record(f"Disconnected “{d.name}” from GitHub (the repo is still there)")
        elif what == "delete" and st.exists:
            err = await asyncio.to_thread(github.delete_repo, st.owner, st.repo)
            if err:
                m.record(f"Couldn't delete {st.owner}/{st.repo}: {err}", "bad")
                return problem(err)
            await asyncio.to_thread(github.disconnect, d, m.root)
            m.record(f"Deleted {st.owner}/{st.repo} on GitHub")
        else:
            return problem("Nothing to do.")
        return web.json_response({"ok": True})

    # -- the bot

    @r.post("/api/bot/start")
    async def bot_start(request):
        force = bool((await body(request)).get("force"))
        if m.bot.running:
            return web.json_response({"ok": True})
        if not force and await asyncio.to_thread(other_bot_pids, m.bot):
            return web.json_response({"elsewhere": True})
        try:
            m.start_bot()
        except OSError as e:
            m._bot_line(f"Couldn't start the bot: {e}")
            return problem(f"Couldn't start the bot: {e}")
        return web.json_response({"ok": True})

    @r.post("/api/bot/stop")
    async def bot_stop(_):
        await m.stop_bot()
        return web.json_response({"ok": True})

    @r.get("/api/settings")
    async def get_settings(_):
        cur = personas.current(m.root)
        active = personas.get(cur.slug, m.root) if cur else None
        return web.json_response({
            "personas": [{"slug": p.slug, "name": p.name, "slack_name": p.slack_name,
                          "builtin": p.slug == personas.DEFAULT_PERSONA}
                         for p in personas.list_personas(m.root)],
            "current": cur.slug if cur else None,
            "mismatch": (f"Slack shows “{cur.slack_name}”, but it talks as {active.name}. "
                         "Pick one and apply to line them up.") if cur and active and not cur.matches(active) else "",
            "app_settings": personas.app_settings_url(cur.app_id) if cur else None,
            "features": state.bot_features(), "bot_running": m.bot.running,
        })

    @r.post("/api/settings")
    async def set_settings(request):
        data = await body(request)
        before = personas.current(m.root)
        changed, picture = False, ""
        slug = data.get("persona")
        if isinstance(slug, str) and slug:
            target = personas.get(slug, m.root)
            if before is None or target is None or not before.matches(target):
                try:
                    p = personas.apply(slug, m.root)
                except (KeyError, RuntimeError, OSError) as e:
                    return problem(f"Couldn't switch: {e}")
                changed, picture = True, p.slack_name
                m.record(f"Switched the bot's persona to {p.slack_name}")
        f = state.bot_features()
        code, tag = bool(data.get("slack_code", f["slack_code"])), bool(data.get("tag", f["tag"]))
        if (f["slack_code"], f["tag"]) != (code, tag):
            state.set_bot_features(code, tag)
            m.record(f"Slack Code {'on' if code else 'off'}, Claude Tag {'on' if tag else 'off'}")
            changed = True
        restarting = changed and m.bot.running
        if restarting:
            asyncio.create_task(m.restart_bot())
        m.changed()
        return web.json_response({"ok": True, "restarting": restarting, "renamed": picture})

    @r.post("/api/personas")
    async def new_persona(request):
        data = await body(request)
        try:
            p = personas.create(str(data.get("name", "")), str(data.get("maker", "")), m.root)
        except (ValueError, FileExistsError) as e:
            return problem(str(e)[:1].upper() + str(e)[1:] + ".")
        return web.json_response({"slug": p.slug})

    @r.post("/api/personas/{slug}/delete")
    async def delete_persona(request):
        slug = request.match_info["slug"]
        try:
            p = personas.get(slug, m.root)
            personas.delete(slug, m.root)
        except KeyError:
            return problem("That persona is already gone.", 404)
        except ValueError as e:
            return problem(str(e)[:1].upper() + str(e)[1:] + ".")
        m.record(f"Deleted the {p.slack_name} persona (kept in .trash/personas/)")
        return web.json_response({"ok": True})

    # -- More

    @r.get("/api/route")
    async def route(request):
        phrase = request.query.get("phrase", "").strip()
        if not phrase:
            return web.json_response({"explanation": ""})
        res = await asyncio.to_thread(routing.preview, phrase, demos())
        return web.json_response({"explanation": res.explanation, "demo": res.demo.id if res.demo else None})

    @r.get("/api/check")
    async def check(_):
        def build():
            ds = demos()
            bad = [c for c in health.repo_checks(ds, m.root) if not c.ok]
            for d in ds:
                bad += [health.Check(f"{d.name}: {c.label}", False, c.detail, c.warn)
                        for c in health.demo_checks(d, ds, m.root) if not c.ok]
            return {"setup": [_check(c) for c in health.setup_checks(m.root)],
                    "demos": [_check(c) for c in bad], "count": len(ds)}
        data = await asyncio.to_thread(build)
        data["self_test"] = m.self_test or state.last_self_test()
        return web.json_response(data)

    @r.post("/api/self-test")
    async def self_test(_):
        if m.self_test and m.self_test.get("running"):
            return web.json_response({"ok": True})
        m.self_test = {"running": True}

        async def go():
            res = await asyncio.to_thread(actions.self_test)
            m.self_test = {"passed": res.passed, "failed": res.failed, "exit_code": res.exit_code,
                           "problems": list(res.problems[:12]), "at": time.time()}
            m.record(f"Self-test: {res.passed} passed, {res.failed} failed", "good" if res.exit_code == 0 else "bad")
            m.publish("self-test", result=m.self_test)
        asyncio.create_task(go())
        return web.json_response({"ok": True})

    @r.get("/api/trash")
    async def get_trash(_):
        return web.json_response([{"name": e.name, "demo_name": e.demo_name, "deleted_at": e.deleted_at,
                                   "files": len(e.files)} for e in trash.list_trash(m.root)])

    @r.post("/api/trash/{name}/{what}")
    async def trash_do(request):
        name, what = request.match_info["name"], request.match_info["what"]
        entry = next((e for e in trash.list_trash(m.root) if e.name == name), None)
        if entry is None:
            return problem("It's not in Recently deleted any more.", 404)
        if what == "restore":
            try:
                trash.restore(name, m.root)
            except trash.RestoreConflict as c:
                return problem("Couldn't restore it. These files exist again: " + ", ".join(c.paths), 409)
            m.record(f"Restored “{entry.demo_name}”")
        elif what == "forget":
            trash.empty_trash(name, m.root)
            m.record(f"Deleted “{entry.demo_name}” for good")
        else:
            raise web.HTTPNotFound()
        m.changed()
        return web.json_response({"ok": True, "demo_id": entry.demo_id})

    @r.post("/api/new-demo")
    async def new_demo(_):
        if not shutil.which("claude"):
            return problem("Claude Code isn't installed, so it can't build a demo here.")
        opened = await asyncio.to_thread(open_terminal_with, "claude /build-slack-demo", m.root)
        return web.json_response({"opened": opened, "command": f"cd {shlex.quote(str(m.root))} && claude /build-slack-demo"})

    app.add_routes(r)
    return app

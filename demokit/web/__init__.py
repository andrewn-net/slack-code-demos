"""The demo manager in a browser (``./demo web``). See ``server.py``."""
from __future__ import annotations

import asyncio
import os
import signal
import webbrowser

DEFAULT_PORT = 8765


def launch(port: int = DEFAULT_PORT, open_browser: bool = True) -> int:
    from aiohttp import web

    from demokit.manifest import ROOT
    from demokit.web.server import Manager, create_app

    os.chdir(ROOT)

    async def serve() -> None:
        manager = Manager(ROOT)
        runner = None
        for p in range(port, port + 20):
            runner = web.AppRunner(create_app(manager), handle_signals=False, access_log=None)
            await runner.setup()
            try:
                await web.TCPSite(runner, "127.0.0.1", p).start()
            except OSError:
                await runner.cleanup()
                runner = None
                continue
            url = f"http://localhost:{p}/"
            break
        if runner is None:
            print(f"[demo] Ports {port}–{port + 19} are all in use. Try ./demo web --port 9000")
            return
        print(f"[demo] The demo manager is open at {url}")
        print("[demo] Keep this window open while you demo. Press Ctrl-C here to stop it (and the bot).")
        if open_browser:
            webbrowser.open(url)
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            loop.add_signal_handler(sig, stop.set)
        await stop.wait()
        print("\n[demo] Shutting down…")
        await runner.cleanup()

    asyncio.run(serve())
    return 0

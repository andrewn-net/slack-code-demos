"""What a backstory seed would post, printed instead of posted (``--dry-run``).

Seed scripts keep their story as ``MESSAGES = [(name, icon_url, text,
is_parent), ...]``. ``print_preview`` reads that list and prints the thread as
it will appear, with ``<@BOT>`` shown as the bot's current Slack name. It never
calls Slack: it reads ``tokens.json`` only for that name.
"""
from __future__ import annotations

import textwrap
from typing import Iterable


def _agent_name() -> str:
    try:
        from config import load_tokens

        bot = next(iter((load_tokens().get("bots") or {}).values()), {})
        return bot.get("name") or "the bot"
    except Exception:  # noqa: BLE001 — a preview should never fail on this
        return "the bot"


def _wrap(text: str, width: int, indent: str) -> str:
    """Wrap each line on its own, so a message's own line breaks (bullets) survive."""
    return "\n".join(textwrap.indent(textwrap.fill(line, width) if line.strip() else "", indent)
                     for line in text.split("\n"))


def print_preview(channel: str, messages: Iterable[tuple], *, also: Iterable[str] = ()) -> None:
    """Print the thread ``messages`` would post to ``#channel``, then ``also``
    (one line per extra thing the real run does, e.g. adding a canvas)."""
    messages = list(messages)
    agent = _agent_name()
    print(f"Would post to #{channel} (and create the channel if it isn't there yet).")
    print("This is a preview: nothing in Slack changes.\n")
    for name, _icon, text, is_parent in messages:
        text = text.replace("<@BOT>", f"@{agent}")
        if is_parent:
            print(f"{name}  · starts the thread")
            print(_wrap(text, 64, "  "))
        else:
            print(f"  ↳ {name}")
            print(_wrap(text, 62, "    "))
        print()
    replies = sum(1 for m in messages if not m[3])
    print(f"{len(messages)} messages: {len(messages) - replies} to start the thread, {replies} in it.")
    for line in also:
        print(line)

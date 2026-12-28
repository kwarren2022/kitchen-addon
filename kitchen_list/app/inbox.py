"""Recipe pages sent from the iPhone Shortcut through Home Assistant, straight to this app.

The Shortcut runs Home Assistant's hassio.addon_stdin action, which writes one line of JSON to this
app's standard input (config.yaml: stdin: true). Home Assistant has already checked who sent it.
"""
from __future__ import annotations

import json
import logging
import os
import threading
from typing import Callable

log = logging.getLogger("kitchen.inbox")

MAX_LINE = 12 * 1024 * 1024  # a page is at most 8 million characters; JSON escapes some of them


def parse(line: bytes) -> dict | None:
    """One line of input as {"url", "html"}, or None if it isn't from the Shortcut."""
    try:
        msg = json.loads(line)
        if isinstance(msg, str):  # Home Assistant quotes the input when the Shortcut passed it as text
            msg = json.loads(msg)
    except ValueError:
        return None
    if not isinstance(msg, dict) or not msg.get("kitchenList"):
        return None
    return {"url": str(msg.get("url") or ""), "html": str(msg.get("html") or "")}


def read_lines(fd: int, on_line: Callable[[bytes], None]) -> None:
    """Hands over each line until the input closes. A line that's too long is dropped whole."""
    buf, dropping = bytearray(), False
    while True:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            return
        if not chunk:
            return
        *ends, rest = chunk.split(b"\n")
        for part in ends:
            if not dropping and (line := bytes(buf + part).strip()):
                on_line(line)
            buf.clear()
            dropping = False
        buf += rest
        if len(buf) > MAX_LINE:
            log.warning("Ignored a page that was too big")
            buf.clear()
            dropping = True


def start(on_line: Callable[[bytes], None], fd: int = 0) -> threading.Thread:
    thread = threading.Thread(target=read_lines, args=(fd, on_line), name="inbox", daemon=True)
    thread.start()
    return thread

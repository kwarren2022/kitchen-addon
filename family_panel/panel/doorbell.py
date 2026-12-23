"""Cameras: hands out current pictures. The doorbell also notices a ring and keeps the picture from it."""
from __future__ import annotations

import asyncio
import logging
import os
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx

from .ha import HAError, HomeAssistant

log = logging.getLogger("family.doorbell")
RINGING = 45  # seconds a ring counts as "someone's at the door"
FRESH = 1.5   # screens asking for a picture within this long share one


class Camera:
    def __init__(self, camera: str, name: str):
        self.camera, self.name = camera, name
        self._lock = asyncio.Lock()
        self._picture: tuple[float, bytes, str] | None = None

    async def picture(self, ha: HomeAssistant) -> tuple[bytes, str]:
        async with self._lock:
            if self._picture and time.monotonic() - self._picture[0] < FRESH:
                return self._picture[1:]
            try:
                resp = await ha.http.get(f"/camera_proxy/{self.camera}")
            except httpx.HTTPError as exc:
                raise HAError(f"{self.name} can't be reached ({type(exc).__name__}).") from exc
            kind = resp.headers.get("content-type", "")
            if resp.status_code != 200 or not kind.startswith("image/"):
                raise HAError(f"{self.name} didn't send a picture.")
            self._picture = (time.monotonic(), resp.content, kind)
            return self._picture[1:]


class Doorbell(Camera):
    def __init__(self, camera: str, ring: str):
        super().__init__(camera, "The doorbell")
        self.ring = ring
        self.file = Path(os.environ.get("DATA_DIR", "/data")) / "doorbell.jpg"  # its date is when they rang
        self.rang = int(self.file.stat().st_mtime * 1000) if self.file.is_file() else 0
        self.pictured = self.rang  # which ring the kept picture is from
        self._last: str | None = None
        self._until = 0.0

    def out(self, ha: HomeAssistant) -> dict | None:
        if not self.camera:
            return None
        return {"online": ha.state(self.camera) is not None, "rang": self.rang or None,
                "picture": self.pictured or None, "ringing": time.monotonic() < self._until}

    def check(self, ha: HomeAssistant) -> bool:
        """True when somebody just pressed it. An event entity's state is the time of the press."""
        before, self._last = self._last, ha.state(self.ring)
        if self._last is None or self._last == before:
            return False
        if self.ring.startswith("event."):
            try:  # an old press comes back after a restart, and must not ring again
                pressed = (datetime.now(timezone.utc) - datetime.fromisoformat(self._last)).total_seconds() < RINGING
            except (ValueError, TypeError):
                pressed = False
        else:
            pressed = self._last == "on" and before == "off"
        if pressed:
            self.rang, self._until = int(time.time() * 1000), time.monotonic() + RINGING
        return pressed

    async def keep(self, ha: HomeAssistant) -> bool:
        """Saves what the camera sees as the picture of the latest ring."""
        rang = self.rang
        try:
            data, _ = await self.picture(ha)
            part = self.file.with_suffix(".part")
            part.write_bytes(data)
            os.utime(part, (rang / 1000, rang / 1000))
            part.replace(self.file)
        except (HAError, OSError) as exc:
            log.warning("No picture of this ring: %s", exc)
            return False
        self.pictured = rang
        return True

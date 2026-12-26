"""The connection to Home Assistant: one websocket that keeps every state fresh, plus REST for calendars.

Calendars need the websocket because only it can edit and delete events (the calendar services can't).
"""
from __future__ import annotations

import asyncio
import itertools
import json
import logging
import time
from datetime import datetime
from typing import Awaitable, Callable

import httpx
import websockets

log = logging.getLogger("family.ha")
QUIET = 4 * 3600  # seconds without a report before a sensor counts as stopped. Battery sensors report at least hourly


class HAError(Exception):
    """Home Assistant couldn't be reached or refused the request. The text is shown to the user."""


class HomeAssistant:
    def __init__(self, base_url: str, ws_url: str, token: str,
                 on_change: Callable[[set[str]], Awaitable[None]], timeout: float = 15):
        self.ws_url, self.token, self.on_change, self.timeout = ws_url, token, on_change, timeout
        self.states: dict[str, dict] = {}   # entity_id -> {"s": state, "a": attributes, "at": when it last changed}
        self.stuck: dict[str, tuple[str, float]] = {}  # sensors that stopped: the reading left behind, and when it came
        self.config: dict = {}
        self.chore_points: dict[str, int] = {}
        self.connected = False
        self._ws = None
        self._ids = itertools.count(1)
        self._waiting: dict[int, asyncio.Future] = {}
        self._states_id = 0
        self._subs: dict[int, Callable[[dict | None], None]] = {}  # None means the connection was lost
        self.http = httpx.AsyncClient(base_url=base_url.rstrip("/"), timeout=timeout,
                                      headers={"Authorization": f"Bearer {token}"})

    # ---- connection -------------------------------------------------------------
    async def run(self) -> None:
        """Stay connected for the life of the app."""
        delay = 1
        while True:
            try:
                await self._session()
                delay = 1
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning("Lost Home Assistant (%s: %s). Trying again in %ss.", type(exc).__name__, exc, delay)
            await self._disconnected()
            await asyncio.sleep(delay)
            delay = min(delay * 2, 30)

    async def _disconnected(self) -> None:
        self._ws = None
        was, self.connected = self.connected, False
        for fut in self._waiting.values():
            if not fut.done():
                fut.set_exception(HAError("Home Assistant disconnected. Try again in a moment."))
        self._waiting.clear()
        for tell in self._subs.values():
            tell(None)
        self._subs.clear()
        if was:
            await self.on_change(set())

    async def _session(self) -> None:
        async with websockets.connect(self.ws_url, max_size=None, open_timeout=self.timeout) as ws:
            await ws.recv()  # auth_required
            await ws.send(json.dumps({"type": "auth", "access_token": self.token}))
            answer = json.loads(await ws.recv())
            if answer.get("type") != "auth_ok":
                raise HAError("Home Assistant refused the app's token")
            self._ws = ws
            setup = asyncio.create_task(self._setup())
            setup.add_done_callback(lambda t: self._setup_done(t, ws))
            try:
                async for raw in ws:
                    await self._receive(json.loads(raw))
            finally:
                setup.cancel()

    def _setup_done(self, task: asyncio.Task, ws) -> None:
        if not task.cancelled() and task.exception():
            log.warning("Couldn't read Home Assistant's setup: %s", task.exception())
            asyncio.ensure_future(ws.close())  # start over instead of running half connected

    async def _setup(self) -> None:
        self.config = await self.command({"type": "get_config"})
        self.states = {}
        self._states_id = next(self._ids)
        await self.command({"type": "subscribe_entities"}, self._states_id)

    async def load_chore_points(self, automation: str) -> None:
        """Point values live in the chore automation. Reading them there keeps one copy."""
        try:
            out = await self.command({"type": "automation/config", "entity_id": automation})
            found = _find_key(out, "chore_points")
            self.chore_points = {k: int(v) for k, v in (found or {}).items()}
        except (HAError, ValueError, TypeError, AttributeError) as exc:
            log.warning("No chore point values from %s: %s", automation, exc)

    async def _receive(self, msg: dict) -> None:
        if msg.get("type") == "result":
            fut = self._waiting.pop(msg["id"], None)
            if fut and not fut.done():
                if msg.get("success"):
                    fut.set_result(msg.get("result"))
                else:
                    fut.set_exception(HAError((msg.get("error") or {}).get("message") or "Home Assistant said no."))
        elif msg.get("type") == "event" and msg.get("id") == self._states_id:
            event = msg["event"]
            changed = set()
            for eid, full in (event.get("a") or {}).items():
                self.states[eid] = {"s": full.get("s"), "a": full.get("a") or {}, "at": full.get("lu") or full.get("lc") or time.time()}
                changed.add(eid)
            for eid, diff in (event.get("c") or {}).items():
                entry = self.states.setdefault(eid, {"s": None, "a": {}})
                plus, minus = diff.get("+") or {}, diff.get("-") or {}
                if "s" in plus:
                    entry["s"] = plus["s"]
                entry["at"] = plus.get("lu") or plus.get("lc") or time.time()
                entry["a"] = {k: v for k, v in entry["a"].items() if k not in (minus.get("a") or [])}
                entry["a"].update(plus.get("a") or {})
                changed.add(eid)
            for eid in event.get("r") or []:
                self.states.pop(eid, None)
                changed.add(eid)
            self.connected = True
            await self.on_change(changed)
        elif msg.get("type") == "event" and msg.get("id") in self._subs:
            self._subs[msg["id"]](msg["event"])

    # ---- requests ---------------------------------------------------------------
    async def command(self, payload: dict, msg_id: int | None = None):
        ws = self._ws
        if ws is None:
            raise HAError("Home Assistant isn't connected yet. Try again in a moment.")
        msg_id = msg_id or next(self._ids)
        fut = asyncio.get_running_loop().create_future()
        self._waiting[msg_id] = fut
        try:
            await ws.send(json.dumps({"id": msg_id, **payload}))
            return await asyncio.wait_for(fut, self.timeout)
        except asyncio.TimeoutError as exc:
            raise HAError("Home Assistant took too long to answer.") from exc
        except websockets.ConnectionClosed as exc:
            raise HAError("Home Assistant disconnected. Try again in a moment.") from exc
        finally:
            self._waiting.pop(msg_id, None)

    async def subscribe(self, payload: dict, tell: Callable[[dict | None], None]) -> int:
        msg_id = next(self._ids)
        self._subs[msg_id] = tell
        try:
            await self.command(payload, msg_id)
        except BaseException:
            self._subs.pop(msg_id, None)
            raise
        return msg_id

    async def unsubscribe(self, msg_id: int) -> None:
        if self._subs.pop(msg_id, None):
            try:
                await self.command({"type": "unsubscribe_events", "subscription": msg_id})
            except HAError as exc:
                log.info("Couldn't end a subscription: %s", exc)

    async def call(self, service: str, entity_id: str | None = None, data: dict | None = None,
                   response: bool = False):
        domain, name = service.split(".", 1)
        msg = {"type": "call_service", "domain": domain, "service": name, "service_data": data or {}}
        if entity_id:
            msg["target"] = {"entity_id": entity_id}
        if response:
            msg["return_response"] = True
        out = await self.command(msg)
        return (out or {}).get("response") if response else None

    async def calendar_events(self, entity_id: str, start: str, end: str) -> list[dict]:
        try:
            resp = await self.http.get(f"/calendars/{entity_id}", params={"start": start, "end": end})
        except httpx.HTTPError as exc:
            raise HAError(f"can't be reached ({type(exc).__name__})") from exc
        if resp.status_code >= 400:
            raise HAError(f"answered {resp.status_code}")
        return resp.json()

    async def find_stuck(self, sensors: list[str]) -> bool:
        """Home Assistant keeps showing the last reading of some sensors after they stop. Finds those; True if any changed."""
        before = dict(self.stuck)
        for eid in sensors:
            value = self.state(eid)
            if value is None or eid not in self.stuck and time.time() - self.states[eid].get("at", 0) < QUIET:
                continue
            try:  # a steady reading isn't sent again, but Home Assistant notes when it was last reported
                resp = await self.http.get(f"/states/{eid}")
                resp.raise_for_status()
                now = resp.json()
                changed = datetime.fromisoformat(now["last_changed"]).timestamp()
                reported = datetime.fromisoformat(now.get("last_reported") or now["last_updated"]).timestamp()
            except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
                log.warning("Couldn't check when %s last reported: %s", eid, exc)
                continue
            # A restart puts the old reading back as if it were new. It counts again once the sensor itself reports.
            put_back = eid in self.stuck and self.stuck[eid][0] == value and reported - changed < 5
            if time.time() - reported > QUIET:
                self.stuck[eid] = (value, reported)
            elif not put_back:
                self.stuck.pop(eid, None)
        for eid in self.stuck.keys() - before.keys():
            log.warning("%s has sent nothing for over %d hours. Its old reading isn't used.", eid, QUIET // 3600)
        return self.stuck != before

    def stopped(self, entity_id: str) -> float | None:
        """When a sensor that stopped sent its last reading, or None while it's fine."""
        value, when = self.stuck.get(entity_id, (None, None))
        return when if value is not None and self.state(entity_id) == value else None

    # ---- reading states ---------------------------------------------------------
    def state(self, entity_id: str) -> str | None:
        """None when it's missing or offline."""
        value = (self.states.get(entity_id) or {}).get("s")
        return None if value in (None, "unavailable", "unknown") else value

    def attr(self, entity_id: str, name: str, default=None):
        return ((self.states.get(entity_id) or {}).get("a") or {}).get(name, default)

    def number(self, entity_id: str) -> float | None:
        try:
            return float(self.state(entity_id))
        except (TypeError, ValueError):
            return None


def _find_key(tree, key: str):
    """The first dict stored under `key` anywhere in an automation's config."""
    if isinstance(tree, dict):
        if isinstance(tree.get(key), dict):
            return tree[key]
        tree = list(tree.values())
    if isinstance(tree, list):
        for branch in tree:
            found = _find_key(branch, key)
            if found is not None:
                return found
    return None

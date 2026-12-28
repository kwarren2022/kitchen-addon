"""Family Panel: calendar, chores, meals and house controls on one screen, served through Home Assistant ingress."""
from __future__ import annotations

import asyncio
import io
import logging
import math
import os
import re
import time
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

import httpx
from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps
from pydantic import BaseModel, Field, model_validator

from . import pdfcal, settings
from .dinners import Dinners
from .doorbell import Camera, Doorbell
from .energy import Energy
from .ha import HAError, HomeAssistant
from .house import SWITCHED, House, Kind, Model, Point, kind_of
from .photos import MAX_BYTES, MOST, NotAPhoto, Photos
from .upkeep import MOST as MOST_JOBS, Upkeep, should_tell

VERSION = "0.18.0"
STATIC_DIR = Path(__file__).parent / "static"
INGRESS_IP = "172.30.32.2"  # the only address Home Assistant's sign-in proxy calls from
CAN_CREATE, CAN_DELETE, CAN_UPDATE = 1, 2, 4  # CalendarEntityFeature
PARENT_MODE = "input_boolean.parent_mode"

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO").upper(),
                    format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logging.getLogger("httpx").setLevel(logging.WARNING)
log = logging.getLogger("family")

opts = settings.load()
KITCHEN_URL = settings.kitchen_list_url(opts)
KITCHEN_HOST = urlsplit(KITCHEN_URL).hostname or ""
KITCHEN_PANEL = "/" + KITCHEN_HOST.replace("-", "_") if KITCHEN_HOST.endswith("-kitchen-list") else ""
_host = os.environ.get("HOSTNAME", "")
MY_PANEL = "/" + _host.replace("-", "_") if _host.endswith("-family-panel") else ""  # opened by a reminder
CALENDARS = {c["entity"]: c for c in opts["calendars"]}
KIDS = {k["id"]: k for k in opts["kids"]}
TOKEN = os.environ.get("SUPERVISOR_TOKEN", "")


# ---- live updates -----------------------------------------------------------------
# A change you could see on the panel bumps a revision and tells every open screen to re-fetch. Most only
# need /api/state; "all" means calendars or meals changed too, which take far longer to fetch.

class Hub:
    def __init__(self):
        self.rev = int(time.time() * 1000)
        self.sockets: set[WebSocket] = set()

    async def changed(self, everything: bool = False):
        self.rev += 1
        for sock in list(self.sockets):
            try:
                await asyncio.wait_for(sock.send_json({"rev": self.rev, "all": everything}), 5)
            except Exception:
                self.sockets.discard(sock)

    async def power(self, watts: float | None):
        """House power changes every few seconds, so screens get just the number and don't fetch anything."""
        async def send(sock):
            try:
                await asyncio.wait_for(sock.send_json({"power": watts}), 5)
            except Exception:
                self.sockets.discard(sock)
        await asyncio.gather(*(send(s) for s in list(self.sockets)))


hub = Hub()


def on_panel(entity_id: str) -> bool:
    if entity_id in WATCHED or entity_id in CALENDARS or any(m["entity"] == entity_id for m in house.marks):
        return True
    return any(entity_id.startswith(f"input_boolean.chore_{k}_") or
               entity_id in (f"input_number.{k}_stars", f"input_number.{k}_streak") for k in KIDS)


WATCHED = {PARENT_MODE, opts["doorbell_camera"], opts["doorbell_ring"], opts["weather"], opts["climate"], opts["internet"], opts["reward_claims"],
           *(c.get("person") or "" for c in opts["calendars"]),
           *(x["entity"] for group in ("temperatures", "lights", "night_lights", "speakers", "cameras") for x in opts[group])} - {""}


async def ha_changed(entities: set[str]) -> None:
    global _shown
    if opts["power"] and opts["power"] in entities:
        background(hub.power(ha.number(opts["power"])))
    if not entities:  # lost Home Assistant
        _shown = None
        await hub.changed()
    elif opts["doorbell_ring"] in entities and doorbell.check(ha):
        _shown = visible()
        await hub.changed()  # screens show the doorbell at once; the kept picture follows
        background(keep_ring_picture())
    elif any(on_panel(e) for e in entities):
        # Phones and speakers report many details the panel doesn't show, such as GPS and song position.
        calendars = any(e in CALENDARS for e in entities)
        before, _shown = _shown, visible()
        if calendars or _shown != before:
            await hub.changed(everything=calendars)
    if opts["chore_automation"] in entities and KIDS:
        background(_reload_points())  # not awaited: the answer arrives on this same socket


_tasks: set[asyncio.Task] = set()


def background(work) -> None:
    task = asyncio.create_task(work)
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)


async def keep_ring_picture() -> None:
    if await doorbell.keep(ha):
        await hub.changed()


_shown: tuple | None = None  # what the screens were last told about


def visible() -> tuple:
    return snapshot(), ha.state(opts["reward_claims"])


async def _reload_points() -> None:
    global _shown
    before = ha.chore_points
    await ha.load_chore_points(opts["chore_automation"])
    if ha.chore_points != before:
        _shown = visible()
        await hub.changed()


ha = HomeAssistant(os.environ.get("HA_API_URL", "http://supervisor/core/api"),
                   os.environ.get("HA_WS_URL", "ws://supervisor/core/websocket"), TOKEN, ha_changed)
photos = Photos()
doorbell = Doorbell(opts["doorbell_camera"], opts["doorbell_ring"])
energy = Energy(opts["energy"]) if opts["energy"] else None
cameras = {c["entity"]: Camera(c["entity"], c["name"]) for c in opts["cameras"]}
upkeep = Upkeep()
dinners = Dinners()
house = House()
adding = asyncio.Lock()  # one at a time: opening a big photo takes a lot of memory
kitchen = httpx.AsyncClient(base_url=KITCHEN_URL, timeout=8)


async def watch_sensors() -> None:
    """Looks for temperature sensors that stopped reporting: soon after connecting, then every 5 minutes."""
    global _shown
    while True:
        try:
            if ha.connected and await ha.find_stuck(sorted({t["entity"] for t in opts["temperatures"]} | {m["entity"] for m in house.marks if m["kind"] == "temperature"})):
                _shown = visible()
                await hub.changed()
        except Exception:
            log.exception("Couldn't check the temperature sensors")
        await asyncio.sleep(300 if ha.connected else 2)


@asynccontextmanager
async def lifespan(_app):
    task = asyncio.create_task(ha.run())
    reminders = asyncio.create_task(remind_forever())
    sensors = asyncio.create_task(watch_sensors())
    log.info("Meals come from %s", KITCHEN_URL or "nowhere: Kitchen List wasn't found")
    yield
    task.cancel()
    reminders.cancel()
    sensors.cancel()


app = FastAPI(title="Family Panel", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


def _from_ingress(client) -> bool:
    """This app can control the house, so only people signed in to Home Assistant may reach it."""
    if os.environ.get("ALLOW_DIRECT") == "1":  # tests and running on a PC
        return True
    return client is not None and client.host == INGRESS_IP


@app.middleware("http")
async def ingress_only(request: Request, call_next):
    if not _from_ingress(request.client) and request.url.path != "/healthz":
        return JSONResponse({"detail": "Open Family Panel from the Home Assistant sidebar."}, 403)
    resp = await call_next(request)
    if request.url.path.startswith("/static/") and resp.status_code in (200, 304):
        # The page asks for each version by a new address. The font has none: rename the file if it changes.
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return resp


@app.exception_handler(HAError)
async def _ha_error(_req, exc: HAError):
    return JSONResponse({"detail": str(exc)}, 502)


def fail(message: str, status: int = 400) -> HTTPException:
    return HTTPException(status, message)


# ---- pages ------------------------------------------------------------------------

@app.get("/", response_class=HTMLResponse)
async def index():
    html = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
    stamp = max(int((STATIC_DIR / f).stat().st_mtime) for f in ("app.js", "air.js", "vents.js", "warmth.js", "comfort.js", "house.js", "style.css"))
    return HTMLResponse(html.replace("__VERSION__", f"{VERSION}-{stamp}"), headers={"Cache-Control": "no-cache"})


@app.get("/healthz")
async def healthz():
    return {"ok": True, "version": VERSION, "home_assistant": ha.connected}


@app.websocket("/ws")
async def ws(socket: WebSocket):
    if not _from_ingress(socket.client):
        await socket.close(1008)
        return
    await socket.accept()
    hub.sockets.add(socket)
    try:
        await socket.send_json({"rev": hub.rev})
        while True:
            await socket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        hub.sockets.discard(socket)


@app.get("/api/rev")
async def rev():
    return {"rev": hub.rev}


# ---- the whole panel except calendar events and meals -------------------------------

def today() -> date:
    try:
        return datetime.now(ZoneInfo(ha.config["time_zone"])).date()
    except (KeyError, ValueError, OSError):
        return date.today()


def parent_unlocked() -> bool:
    return ha.state(PARENT_MODE) == "on" and not _undoing


def reading(entity: str) -> dict:
    """A temperature sensor's reading. One that stopped reporting has none, only when it stopped. A thermostat reads the room it is in."""
    if entity.startswith("climate."):
        return {"state": ha.attr(entity, "current_temperature"), "stopped": None, "unit": ""}
    stopped = ha.stopped(entity)
    return {"state": None if stopped else ha.state(entity), "stopped": stopped, "unit": ha.attr(entity, "unit_of_measurement") or ""}


def device(item: dict) -> dict:
    eid = item["entity"]
    return {"id": eid, "name": item["name"], "state": ha.state(eid)}


def kid_out(kid: dict) -> dict:
    prefix = f"input_boolean.chore_{kid['id']}_"
    chores = []
    for eid in ha.states:
        if eid.startswith(prefix):
            name = ha.attr(eid, "friendly_name") or eid.removeprefix(prefix).replace("_", " ")
            chores.append({"id": eid, "name": re.sub(rf"^{re.escape(kid['name'])}\s*[-:–—]\s*", "", name, flags=re.I),
                           "points": ha.chore_points.get(eid), "done": ha.state(eid) == "on"})
    order = list(ha.chore_points)
    chores.sort(key=lambda c: (order.index(c["id"]) if c["id"] in order else len(order), c["name"]))
    return {**kid, "stars": int(ha.number(f"input_number.{kid['id']}_stars") or 0),
            "streak": int(ha.number(f"input_number.{kid['id']}_streak") or 0), "chores": chores}


TO_MPH = {"mph": 1, "km/h": 0.621371, "m/s": 2.236936, "kn": 1.150779, "ft/s": 0.681818}


POINTS = "N NNE NE ENE E ESE SE SSE S SSW SW WSW W WNW NW NNW".split()


def wind_out(weather: str) -> dict | None:
    """The wind from the panel's weather, or from another weather service in Home Assistant when that one doesn't say."""
    for entity in [weather, *sorted(e for e in ha.states if e.startswith("weather.") and e != weather)]:
        speed, bearing = ha.attr(entity, "wind_speed"), ha.attr(entity, "wind_bearing")
        factor = TO_MPH.get(ha.attr(entity, "wind_speed_unit") or "mph")
        if isinstance(bearing, str):  # some services say "NW" instead of 315
            bearing = POINTS.index(bearing.upper()) * 22.5 if bearing.upper() in POINTS else None
        if isinstance(speed, (int, float)) and isinstance(bearing, (int, float)) and factor:
            return {"mph": round(speed * factor), "from": round(bearing) % 360}
    return None


def climate_out() -> dict | None:
    eid = opts["climate"]
    if not eid:
        return None
    a = lambda n, d=None: ha.attr(eid, n, d)  # noqa: E731
    return {"id": eid, "mode": ha.state(eid), "modes": a("hvac_modes", []), "action": a("hvac_action"),
            "current": a("current_temperature"), "target": a("temperature"),
            "low": a("target_temp_low"), "high": a("target_temp_high"),
            "min": a("min_temp"), "max": a("max_temp"), "step": a("target_temp_step") or 1}


@app.get("/api/state")
async def state():
    claims = []
    if parent_unlocked() and opts["reward_claims"] and ha.number(opts["reward_claims"]):
        try:
            out = await ha.call("todo.get_items", opts["reward_claims"], {"status": ["needs_action"]}, response=True)
            claims = [{"uid": i["uid"], "name": i["summary"], "note": i.get("description") or ""}
                      for i in out[opts["reward_claims"]]["items"]]
        except (HAError, KeyError, TypeError) as exc:
            log.warning("Couldn't read the rewards to hand out: %s", exc)
    return {"rev": hub.rev, "claims": claims, "power": ha.number(opts["power"]) if opts["power"] else None, **snapshot()}


def snapshot() -> dict:
    """Everything on the panel that comes from Home Assistant's live states."""
    w = opts["weather"]
    return {
        "version": VERSION, "connected": ha.connected, "today": today().isoformat(),
        "time_zone": ha.config.get("time_zone"), "idle_minutes": opts["idle_minutes"],
        "home": [{"name": c["name"], "state": ha.state(c["person"])} for c in opts["calendars"] if c.get("person")],
        "configured": bool(CALENDARS or KIDS or opts["climate"] or opts["lights"]),
        "weather": {"state": ha.state(w), "temp": ha.attr(w, "temperature"),
                    "celsius": ha.attr(w, "temperature_unit") == "°C", "wind": wind_out(w)} if w and ha.state(w) else None,
        "calendars": [{"id": e, "name": c["name"], "color": c["color"], "missing": e not in ha.states,
                       "features": ha.attr(e, "supported_features") or 0} for e, c in CALENDARS.items()],
        "parent": parent_unlocked(), "kids": [kid_out(k) for k in KIDS.values()],
        "rewards": opts["rewards"],
        "climate": climate_out(), "internet": ha.state(opts["internet"]) if opts["internet"] else None,
        "temperatures": [{**device(t), **reading(t["entity"])} for t in opts["temperatures"]],
        "lights": [device(x) for x in opts["lights"]], "night_lights": [device(x) for x in opts["night_lights"]],
        "has_power": bool(opts["power"]), "has_energy": energy is not None,
        "speakers": [{**device(s), "title": ha.attr(s["entity"], "media_title"),
                      "volume": ha.attr(s["entity"], "volume_level")} for s in opts["speakers"]],
        "cameras": [{"id": c["entity"], "name": c["name"], "wide": bool(c.get("wide")),
                     "online": ha.state(c["entity"]) is not None} for c in opts["cameras"]],
        "doorbell": doorbell.out(ha), "kitchen_panel": KITCHEN_PANEL, "photos": {"count": len(photos.ids), "rev": photos.rev},
        "upkeep": upkeep.out(),
        "house": {"rev": house.rev, "front": house.front, "vents": {k: v for k, v in house.vents.items() if k != "turned"}, "settling": house.settling(), "windows": house.windows, "doors": house.doors, "yard": house.yard, "lot": house.lot, "marks": [{**m, **reading(m["entity"])}
                                              for m in house.marks]},
    }


@app.get("/api/energy")
async def energy_used(show: Literal["day", "week", "month"] = "day"):
    if energy is None:
        raise fail("Add the energy sensor on this app's Configuration tab.", 404)
    return await energy.out(ha, show)


_forecast: dict = {"at": 0.0, "data": None}


def high_low(halves: list[tuple[date, dict]], today: date) -> tuple:
    """Today's high and tonight's low from a day/night forecast. By evening the day half is gone, so no high."""
    high = next((h.get("temperature") for d, h in halves if d == today and h.get("is_daytime")), None)
    # After midnight there are two nights dated today: the one ending now, and tonight.
    nights = [h.get("temperature") for d, h in halves if d == today and h.get("is_daytime") is False]
    return high, nights[-1] if nights else None


@app.get("/api/forecast")
async def forecast():
    """The next hours, plus today's high and low. Kept for 15 minutes; forecasts don't change faster."""
    w = opts["weather"]
    if not w or ha.state(w) is None:
        return {"hours": [], "high": None, "low": None}
    if _forecast["data"] and time.monotonic() - _forecast["at"] < 900:
        return _forecast["data"]
    tz = ZoneInfo(ha.config.get("time_zone") or "UTC")

    async def ask(kind: str) -> list[dict]:
        try:
            out = await ha.call("weather.get_forecasts", w, {"type": kind}, response=True)
            return out[w]["forecast"] or []
        except (HAError, KeyError, TypeError) as exc:  # not every weather service has both kinds
            log.info("No %s forecast: %s", kind, exc)
            return []

    def local(entry: dict) -> datetime:
        return datetime.fromisoformat(entry["datetime"]).astimezone(tz)

    hourly, daily = await asyncio.gather(ask("hourly"), ask("daily"))
    now = datetime.now(tz)
    hours = [{"hour": local(h).hour, "temp": h.get("temperature"), "state": h.get("condition"),
              "rain": h.get("precipitation_probability")} for h in hourly if local(h) > now - timedelta(hours=1)][:8]
    day = next((d for d in daily if local(d).date() == now.date()), {})
    high, low = day.get("temperature"), day.get("templow")
    if not daily:  # some services, such as the US National Weather Service, split the day in two instead
        high, low = high_low([(local(h).date(), h) for h in await ask("twice_daily")], now.date())
    data = {"hours": hours, "high": high, "low": low}
    if hourly or daily:
        _forecast.update(at=time.monotonic(), data=data)
    return data


# ---- cameras and doorbell ---------------------------------------------------------

@app.get("/api/cameras/{entity}/now")
async def camera_now(entity: str):
    if entity not in cameras:
        raise fail("That camera isn't on the panel.", 404)
    data, kind = await cameras[entity].picture(ha)
    return Response(data, media_type=kind, headers={"Cache-Control": "no-store"})


@app.get("/api/doorbell/now")
async def doorbell_now():
    if not doorbell.camera:
        raise fail("No doorbell is set up.", 404)
    data, kind = await doorbell.picture(ha)
    return Response(data, media_type=kind, headers={"Cache-Control": "no-store"})


@app.get("/api/doorbell/ring")
async def doorbell_ring():
    """The picture kept from the latest ring. The page asks for each ring by a new address."""
    if not doorbell.camera or not doorbell.file.is_file():
        raise fail("Nobody has rung yet.", 404)
    return FileResponse(doorbell.file, headers={"Cache-Control": "private, max-age=31536000, immutable"})


@app.websocket("/ws/doorbell")
async def doorbell_live(socket: WebSocket):
    await live(socket, doorbell.camera)


@app.websocket("/ws/cameras/{entity}")
async def camera_live(socket: WebSocket, entity: str):
    await live(socket, entity if entity in cameras else "")


async def live(socket: WebSocket, entity: str) -> None:
    """Live video goes straight from Home Assistant to the screen; this only passes on their introductions."""
    if not _from_ingress(socket.client) or not entity:
        await socket.close(1008)
        return
    await socket.accept()
    camera = {"entity_id": entity}
    events: asyncio.Queue = asyncio.Queue()
    ready = asyncio.Event()
    session = sub = None

    async def to_screen():
        nonlocal session
        while (event := await events.get()) is not None:
            if event.get("type") == "session":
                session = event["session_id"]
                ready.set()
            else:
                await socket.send_json({k: event[k] for k in ("type", "answer", "candidate", "message") if k in event})

    async def from_screen():
        nonlocal sub
        while True:
            msg = await socket.receive_json()
            if "offer" in msg and sub is None:
                sub = await ha.subscribe({"type": "camera/webrtc/offer", **camera, "offer": str(msg["offer"])}, events.put_nowait)
            elif "candidate" in msg:
                await asyncio.wait_for(ready.wait(), 15)
                await ha.command({"type": "camera/webrtc/candidate", **camera, "session_id": session, "candidate":
                                  {k: v for k, v in msg["candidate"].items() if k in ("candidate", "sdpMid", "sdpMLineIndex")}})

    jobs = []
    try:
        config = await ha.command({"type": "camera/webrtc/get_client_config", **camera})
        await socket.send_json({"type": "config", "config": config.get("configuration") or {}})
        jobs = [asyncio.create_task(to_screen()), asyncio.create_task(from_screen())]
        done, _ = await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
        for job in done:
            job.result()
    except (WebSocketDisconnect, RuntimeError):
        pass  # the screen closed it
    except (HAError, asyncio.TimeoutError, ValueError, KeyError, AttributeError, TypeError) as exc:
        log.info("No live video from %s: %s", entity, exc)
    finally:
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)
        if sub is not None:
            await ha.unsubscribe(sub)
        try:
            await socket.close()
        except (RuntimeError, WebSocketDisconnect):
            pass  # already closed by the screen


# ---- calendar ---------------------------------------------------------------------

def merge_events(found: list[tuple[str, dict]]) -> list[dict]:
    """The same event on several people's calendars becomes one row that names everyone."""
    rows: dict[tuple, dict] = {}
    for eid, e in found:
        start = e["start"].get("dateTime") or e["start"].get("date")
        end = e["end"].get("dateTime") or e["end"].get("date")
        title = (e.get("summary") or "").strip() or "(No title)"
        row = rows.setdefault((title.lower(), start, end), {
            "title": title, "start": start, "end": end, "all_day": "dateTime" not in e["start"],
            "location": e.get("location") or "", "notes": e.get("description") or "", "people": [], "copies": []})
        name = CALENDARS[eid]["name"]
        if name not in row["people"]:
            row["people"].append(name)
        row["copies"].append({"calendar": eid, "uid": e.get("uid"), "recurrence_id": e.get("recurrence_id"),
                              "repeats": bool(e.get("rrule") or e.get("recurrence_id"))})
    # All-day events first within a day, then by time.
    return sorted(rows.values(), key=lambda r: (r["start"][:10], not r["all_day"], r["start"], r["title"].lower()))


@app.get("/api/events")
async def events(start: date, end: date):
    if not timedelta(0) < end - start <= timedelta(days=100):
        raise fail("Pick a range of up to 100 days.")
    tz = ZoneInfo(ha.config.get("time_zone") or "UTC")
    span = [datetime(d.year, d.month, d.day, tzinfo=tz).isoformat() for d in (start, end)]
    here = [e for e in CALENDARS if ha.state(e) is not None]
    results = await asyncio.gather(*(ha.calendar_events(e, *span) for e in here), return_exceptions=True)
    found, problems = [], [CALENDARS[e]["name"] for e in CALENDARS if e not in here]
    for eid, result in zip(here, results):
        if isinstance(result, Exception):
            log.warning("%s: %s", eid, result)
            problems.append(CALENDARS[eid]["name"])
        else:
            found += [(eid, e) for e in result]
    return {"events": merge_events(found), "problems": list(dict.fromkeys(problems))}


class EventWhat(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    day: date
    last_day: date | None = None             # all-day events only; the last day it covers
    start: str | None = Field(default=None, pattern=r"^([01]\d|2[0-3]):[0-5]\d$")  # None = all day
    end: str | None = Field(default=None, pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    location: str = Field(default="", max_length=300)
    notes: str = Field(default="", max_length=2000)
    repeat: Literal["", "DAILY", "WEEKLY", "MONTHLY", "YEARLY"] = ""

    @model_validator(mode="after")
    def _check(self):
        self.title = self.title.strip()
        if not self.title:
            raise ValueError("Give the event a name.")
        if self.last_day and self.last_day < self.day:
            raise ValueError("The event ends before it starts.")
        return self

    def for_ha(self) -> dict:
        out = {"summary": self.title, "location": self.location.strip(), "description": self.notes.strip()}
        if self.start is None:
            out["dtstart"] = self.day.isoformat()
            out["dtend"] = ((self.last_day or self.day) + timedelta(days=1)).isoformat()  # HA's end day is exclusive
        else:
            begin = datetime.fromisoformat(f"{self.day}T{self.start}")
            finish = datetime.fromisoformat(f"{self.day}T{self.end}") if self.end else begin + timedelta(hours=1)
            if finish <= begin:
                finish += timedelta(days=1)  # 10 PM to 1 AM runs past midnight
            out["dtstart"], out["dtend"] = begin.isoformat(), finish.isoformat()  # HA reads these as house time
        if self.repeat:
            out["rrule"] = f"FREQ={self.repeat}"
        return out


class EventIn(EventWhat):
    calendars: list[str] = Field(min_length=1, max_length=20)  # one per person it's for


class EventRef(BaseModel):
    calendar: str
    uid: str = Field(min_length=1)
    recurrence_id: str | None = None


class EventEdit(BaseModel):
    copies: list[EventRef] = Field(min_length=1, max_length=20)
    event: EventIn


def need(calendar: str, feature: int, verb: str) -> dict:
    cal = CALENDARS.get(calendar)
    if not cal:
        raise fail("That calendar isn't on this panel.", 404)
    if not (ha.attr(calendar, "supported_features") or 0) & feature:
        raise fail(f"{cal['name']}'s calendar doesn't allow {verb} events from here.")
    return cal


@app.post("/api/events", status_code=201)
async def add_event(body: EventIn):
    wanted = list(dict.fromkeys(body.calendars))
    for cal in wanted:
        need(cal, CAN_CREATE, "adding")
    for cal in wanted:
        await ha.command({"type": "calendar/event/create", "entity_id": cal, "event": body.for_ha()})
    await hub.changed(everything=True)
    return {"ok": True}


@app.post("/api/events/edit")
async def edit_event(body: EventEdit):
    if any(ref.recurrence_id for ref in body.copies):
        raise fail("Repeating events can be deleted here, but not changed.")
    old, wanted = {ref.calendar: ref for ref in body.copies}, list(dict.fromkeys(body.event.calendars))
    # Check everything first, then add before removing, so a failure part way never loses the event.
    for cal in wanted:
        need(cal, CAN_UPDATE if cal in old else CAN_CREATE, "changing" if cal in old else "adding")
    for cal in old.keys() - set(wanted):
        need(cal, CAN_DELETE, "removing")
    event = body.event.for_ha()
    for cal in wanted:
        if cal in old:
            await ha.command({"type": "calendar/event/update", "entity_id": cal, "uid": old[cal].uid, "event": event})
        else:
            await ha.command({"type": "calendar/event/create", "entity_id": cal, "event": event})
    for cal in old.keys() - set(wanted):
        await ha.command({"type": "calendar/event/delete", "entity_id": cal, "uid": old[cal].uid})
    await hub.changed(everything=True)
    return {"ok": True}


class EventDelete(BaseModel):
    copies: list[EventRef] = Field(min_length=1, max_length=20)
    scope: Literal["one", "future", "all"] = "all"


@app.post("/api/events/delete")
async def delete_event(body: EventDelete):
    for ref in body.copies:
        need(ref.calendar, CAN_DELETE, "removing")
    for ref in body.copies:
        msg = {"type": "calendar/event/delete", "entity_id": ref.calendar, "uid": ref.uid}
        if ref.recurrence_id and body.scope != "all":
            msg["recurrence_id"] = ref.recurrence_id
            if body.scope == "future":
                msg["recurrence_range"] = "THISANDFUTURE"
        await ha.command(msg)
    await hub.changed(everything=True)
    return {"ok": True}


# ---- events from a PDF --------------------------------------------------------------

@app.post("/api/events/read-pdf")
async def read_pdf(request: Request, name: str = "", month: str | None = Query(default=None, pattern=r"^20\d\d-(0[1-9]|1[0-2])$")):
    """Reads the PDF and hands back a draft. Nothing is kept, and nothing reaches a calendar until it's imported."""
    data = bytearray()
    async for chunk in request.stream():
        data += chunk
        if len(data) > pdfcal.MAX_PDF:
            raise fail("That PDF is over 25 MB.", 413)
    try:
        return await asyncio.to_thread(pdfcal.read, bytes(data), name[:200], today(), month)
    except pdfcal.CantRead as exc:
        raise fail(str(exc), 422) from exc
    except Exception as exc:
        log.exception("Couldn't read a PDF")
        raise fail("I couldn't read that PDF.", 422) from exc


class Import(BaseModel):
    id: str = Field(pattern=r"^[a-z0-9-]{8,40}$")  # one per PDF; the screen sends its events a few at a time
    calendars: list[str] = Field(min_length=1, max_length=20)
    events: list[EventWhat] = Field(min_length=1, max_length=20)


_imports: dict[str, dict] = {}  # the last few, so they can be undone
_importing = asyncio.Lock()


async def on_calendar(cal: str, first: date, last: date) -> dict[tuple, list[str]]:
    """What a calendar holds between two days: (title, start) -> uids."""
    tz = ZoneInfo(ha.config.get("time_zone") or "UTC")
    start, end = (datetime(d.year, d.month, d.day, tzinfo=tz) for d in (first, last + timedelta(days=1)))
    out: dict[tuple, list[str]] = {}
    for e in await ha.calendar_events(cal, start.isoformat(), end.isoformat()):
        at = e["start"].get("date") or datetime.fromisoformat(e["start"]["dateTime"]).astimezone(tz).strftime("%Y-%m-%dT%H:%M")
        out.setdefault(((e.get("summary") or "").strip().lower(), at), []).append(e.get("uid") or "")
    return out


def event_key(e: EventWhat) -> tuple:
    return e.title.lower(), f"{e.day}T{e.start}" if e.start else e.day.isoformat()


@app.post("/api/events/import")
async def import_events(body: Import):
    """Adds the checked events. One that's already there is skipped, so trying again after a hiccup is safe."""
    wanted = list(dict.fromkeys(body.calendars))
    for cal in wanted:
        need(cal, CAN_CREATE, "adding")
    first, last = min(e.day for e in body.events), max(e.day for e in body.events)
    added = skipped = 0
    async with _importing:
        there = {cal: await on_calendar(cal, first, last) for cal in wanted}
        batch = _imports.setdefault(body.id, {"new": {}})
        for old in list(_imports)[:-5]:
            del _imports[old]
        try:
            for e in body.events:
                for cal in wanted:
                    key = event_key(e)
                    if key in there[cal]:
                        skipped += 1
                        continue
                    await ha.command({"type": "calendar/event/create", "entity_id": cal, "event": e.for_ha()})
                    there[cal][key] = []
                    batch["new"].setdefault(cal, {})[key] = e.day
                    added += 1
        finally:
            await hub.changed(everything=True)
    return {"added": added, "skipped": skipped}


@app.delete("/api/events/import/{batch}")
async def undo_import(batch: str):
    """Takes back what one import added. It only ever added titles that weren't there, so a match is ours."""
    async with _importing:
        if batch not in _imports:
            raise fail("That import can't be undone any more. Delete its events one by one.", 404)
        new = _imports[batch]["new"]
        for cal in new:
            need(cal, CAN_DELETE, "removing")
        removed = 0
        try:
            for cal, keys in new.items():
                there = await on_calendar(cal, min(keys.values()), max(keys.values()))
                for key in list(keys):
                    for uid in there.get(key, []):
                        if uid:
                            await ha.command({"type": "calendar/event/delete", "entity_id": cal, "uid": uid})
                            removed += 1
                            keys.pop(key, None)
        finally:
            await hub.changed(everything=True)
        missed = sum(len(k) for k in new.values())
        if not missed:
            del _imports[batch]
    return {"removed": removed, "missed": missed}


# ---- chores and rewards -------------------------------------------------------------

class On(BaseModel):
    on: bool


UNDO_SECONDS = 10
_ticked: dict[str, float] = {}  # chores ticked here moments ago, which may be unticked without the PIN
_undoing = False


async def undo_tick(entity_id: str) -> None:
    """Home Assistant's own guard ticks a chore again unless parent mode is on, so it goes on for a moment.
    Meanwhile _undoing keeps everything else that needs a grown-up locked."""
    global _undoing
    async with _pin_lock:
        if parent_unlocked():
            await ha.call("input_boolean.turn_off", entity_id)
            return
        _undoing = True
        try:
            await ha.call("input_boolean.turn_on", PARENT_MODE)
            await ha.call("input_boolean.turn_off", entity_id)
            await asyncio.sleep(1)  # the guard looks at parent mode just after the chore changes
        finally:
            try:
                for tries_left in (2, 1, 0):  # it must not stay unlocked because of one lost message
                    try:
                        await ha.call("input_boolean.turn_off", PARENT_MODE)
                        break
                    except HAError:
                        if not tries_left:
                            raise
                        await asyncio.sleep(1)
                for _ in range(20):
                    if ha.state(PARENT_MODE) != "on":
                        break
                    await asyncio.sleep(0.1)
            finally:
                _undoing = False


@app.put("/api/chores/{entity_id}")
async def set_chore(entity_id: str, body: On):
    if entity_id not in ha.states or not any(entity_id.startswith(f"input_boolean.chore_{k}_") for k in KIDS):
        raise fail("That chore no longer exists.", 404)
    if body.on:
        if ha.state(entity_id) != "on":  # ticking a finished chore again doesn't restart the clock
            _ticked[entity_id] = time.monotonic()
        await ha.call("input_boolean.turn_on", entity_id)
    elif time.monotonic() - _ticked.pop(entity_id, -math.inf) <= UNDO_SECONDS + 2:  # 2 for a slow connection
        await undo_tick(entity_id)
    else:
        grown_up()
        await ha.call("input_boolean.turn_off", entity_id)
    return {"ok": True}


class Pin(BaseModel):
    pin: str = Field(pattern=r"^\d{1,8}$")


_pin_lock = asyncio.Lock()
_pin_fails: list[float] = []


@app.post("/api/parent/unlock")
async def unlock(body: Pin):
    """Home Assistant's own script checks the PIN; this app never knows what it is."""
    async with _pin_lock:
        now = time.monotonic()
        _pin_fails[:] = [t for t in _pin_fails if now - t < 60]
        if len(_pin_fails) >= 5:
            raise fail("Too many wrong PINs. Wait a minute and try again.", 429)
        await ha.call("input_text.set_value", "input_text.parent_pin_entry", {"value": body.pin})
        await ha.call("script.turn_on", "script.unlock_parent_mode")  # turn_on returns at once; the script waits 2 min
        for _ in range(20):
            if parent_unlocked():
                _pin_fails.clear()
                return {"ok": True}
            await asyncio.sleep(0.1)
        _pin_fails.append(now)
        raise fail("That PIN didn't work.", 403)


@app.post("/api/parent/lock")
async def lock():
    await ha.call("script.turn_on", "script.lock_parent_mode")
    return {"ok": True}


def grown_up() -> None:
    if not parent_unlocked():
        raise fail("A grown-up needs to unlock this first.", 403)


class Redeem(BaseModel):
    kid: str
    reward: int = Field(ge=0)


@app.post("/api/rewards/redeem")
async def redeem(body: Redeem):
    grown_up()
    if body.kid not in KIDS or body.reward >= len(opts["rewards"]):
        raise fail("That reward no longer exists.", 404)
    reward = opts["rewards"][body.reward]
    if (ha.number(f"input_number.{body.kid}_stars") or 0) < reward["stars"]:
        raise fail("Not enough stars yet.")
    await ha.call("script.redeem_reward", data={"kid": body.kid, "reward": reward["name"], "cost": reward["stars"]})
    return {"ok": True}


class Claim(BaseModel):
    uid: str = Field(min_length=1)


@app.post("/api/rewards/handed-out")
async def handed_out(body: Claim):
    grown_up()
    await ha.call("todo.update_item", opts["reward_claims"], {"item": body.uid, "status": "completed"})
    return {"ok": True}


class Bonus(BaseModel):
    kid: str
    stars: int = Field(ge=1, le=100)
    reason: str = Field(default="", max_length=100)


@app.post("/api/rewards/bonus")
async def bonus(body: Bonus):
    grown_up()
    kid = KIDS.get(body.kid)
    choices = ha.attr("input_select.bonus_kid", "options") or []
    choice = next((c for c in choices if kid and c.lower() in (kid["id"].lower(), kid["name"].lower())), None)
    if choice is None:
        raise fail("Home Assistant's bonus list doesn't have that kid.", 404)
    await ha.call("input_select.select_option", "input_select.bonus_kid", {"option": choice})
    await ha.call("input_number.set_value", "input_number.bonus_points", {"value": body.stars})
    await ha.call("input_text.set_value", "input_text.bonus_reason", {"value": body.reason.strip()})
    await ha.call("script.award_bonus_from_form")
    return {"ok": True}


# ---- upkeep: jobs around the house with a date to finish ---------------------------------

class Job(BaseModel):
    title: str = Field(min_length=1, max_length=100)
    due: date
    every: int | None = Field(default=None, ge=1, le=999)  # None = just once
    unit: Literal["day", "week", "month", "year"] = "month"
    count_from: Literal["done", "due"] = "done"  # the next date counts from the day it was done, or from the due date
    lead: int = Field(default=0, ge=0, le=60)    # days before the due date to send the first reminder
    who: str = Field(default="", max_length=60)
    notes: str = Field(default="", max_length=1000)

    @model_validator(mode="after")
    def _check(self):
        self.title = self.title.strip()
        if not self.title:
            raise ValueError("Give the job a name.")
        if not 2000 <= self.due.year <= 2100 or self.every and self.unit == "year" and self.every > 50:
            raise ValueError("Pick a date and repeat that make sense.")
        return self


class Jobs(BaseModel):
    jobs: list[Job] = Field(min_length=1, max_length=60)


class Finished(BaseModel):
    due: date        # the due date the screen showed, so two people ticking it at once counts once
    on: date | None = None


class ReminderSettings(BaseModel):
    phones: list[str] = Field(max_length=30)
    hour: int = Field(ge=6, le=20)


def job_or_404(job_id: str) -> dict:
    job = upkeep.find(job_id)
    if not job:
        raise fail("That job was deleted.", 404)
    return job


async def keep(change, *args) -> None:
    try:
        change(*args)
    except OSError as exc:
        log.warning("Couldn't save the upkeep list: %s", exc)
        raise fail("Couldn't save that. Home Assistant may be out of space.", 507) from exc
    await hub.changed()


@app.post("/api/upkeep", status_code=201)
async def add_jobs(body: Jobs):
    if len(upkeep.jobs) + len(body.jobs) > MOST_JOBS:
        raise fail(f"The list is full at {MOST_JOBS} jobs. Delete some first.", 409)
    await keep(upkeep.add, [j.model_dump(mode="json") for j in body.jobs])
    return {"added": len(body.jobs)}


@app.get("/api/upkeep/phones")
async def reminder_phones():
    return {"phones": await phones()}


async def phones() -> list[dict]:
    services = (await ha.command({"type": "get_services"})).get("notify") or {}
    return [{"id": s, "name": s.removeprefix("mobile_app_").replace("_", " ")} for s in sorted(services) if s.startswith("mobile_app_")]


@app.put("/api/upkeep/reminders")
async def set_reminders(body: ReminderSettings):
    known = {p["id"] for p in await phones()}
    if set(body.phones) - known:
        raise fail("One of those phones is no longer in Home Assistant.", 404)

    def change():
        upkeep.phones, upkeep.hour = list(dict.fromkeys(body.phones)), body.hour
        upkeep.save()
    await keep(change)
    return {"ok": True}


@app.post("/api/upkeep/reminders/test")
async def test_reminder():
    if not upkeep.phones:
        raise fail("Pick a phone first.")
    if not await notify("Reminders are working. Jobs around the house will show up like this."):
        raise fail("Home Assistant couldn't reach the phone.", 502)
    return {"ok": True}


@app.put("/api/upkeep/{job_id}")
async def change_job(job_id: str, body: Job):
    await keep(upkeep.change, job_or_404(job_id), body.model_dump(mode="json"))
    return {"ok": True}


@app.delete("/api/upkeep/{job_id}")
async def delete_job(job_id: str):
    await keep(upkeep.remove, job_or_404(job_id))
    return {"ok": True}


@app.post("/api/upkeep/{job_id}/done")
async def finish_job(job_id: str, body: Finished):
    job, on = job_or_404(job_id), body.on or today()
    if job["due"] != body.due.isoformat():
        raise fail("Somebody already marked that done.", 409)
    if on > today() or on.year < 2000:
        raise fail("Pick today or an earlier day.")
    await keep(upkeep.finish, job, on)
    return {"due": job["due"]}


@app.post("/api/upkeep/{job_id}/undo")
async def undo_job(job_id: str):
    job = job_or_404(job_id)
    if not job["history"]:
        raise fail("There's nothing to undo.")
    await keep(upkeep.undo, job)
    return {"ok": True}


async def notify(message: str) -> bool:
    extra = {"tag": "family-upkeep", **({"url": MY_PANEL, "clickAction": MY_PANEL} if MY_PANEL else {})}
    sent = False
    for phone in upkeep.phones:
        try:
            await ha.call(f"notify.{phone}", data={"title": "House upkeep", "message": message, "data": extra})
            sent = True
        except HAError as exc:
            log.warning("Couldn't remind %s: %s", phone, exc)
    return sent


def due_words(job: dict, day: date) -> str:
    n = (date.fromisoformat(job["due"]) - day).days
    when = "due today" if n == 0 else "due tomorrow" if n == 1 else f"due in {n} days" if n > 0 else "1 day overdue" if n == -1 else f"{-n} days overdue"
    return f"{job['title']}: {when}" + (f" ({job['who']})" if job["who"] else "")


async def remind(now: datetime) -> bool:
    """One message a day at most, naming every job that needs bringing up."""
    if not upkeep.phones or not upkeep.hour <= now.hour < 21:
        return False
    day = now.date()
    jobs = sorted((j for j in upkeep.jobs if should_tell(j, day)), key=lambda j: j["due"])
    if not jobs or not await notify("\n".join(due_words(j, day) for j in jobs)):
        return False
    for j in jobs:
        j["told"] = day.isoformat()
    upkeep.save()
    return True


async def remind_forever() -> None:
    while True:
        await asyncio.sleep(float(os.environ.get("REMIND_EVERY", 300)))
        try:
            if ha.connected and ha.config.get("time_zone"):
                await remind(datetime.now(ZoneInfo(ha.config["time_zone"])))
        except Exception:
            log.exception("Couldn't send reminders")


# ---- house ------------------------------------------------------------------------

@app.put("/api/lights/{entity_id}")
async def set_light(entity_id: str, body: On):
    if entity_id not in {x["entity"] for x in opts["lights"] + opts["night_lights"]} | house.entities(*SWITCHED):
        raise fail("That light isn't on this panel.", 404)
    await ha.call("homeassistant.turn_on" if body.on else "homeassistant.turn_off", entity_id)
    return {"ok": True}


MAX_PLAN = 3_000_000


@app.get("/api/house")
async def house_model(v: int = 0):
    if not house.rev:
        raise fail("There's no house plan yet.", 404)
    return FileResponse(house.model_file, media_type="application/json",
                        headers={"Cache-Control": "private, max-age=31536000, immutable" if v == house.rev else "no-cache"})


@app.put("/api/house")
async def set_house(request: Request):
    grown_up()
    if int(request.headers.get("content-length") or 0) > MAX_PLAN:
        raise fail("That file is too large to be a house plan.", 413)
    data = await request.body()
    if len(data) > MAX_PLAN:
        raise fail("That file is too large to be a house plan.", 413)
    try:
        model = Model.model_validate_json(data)
    except ValueError:
        raise fail("That isn't a house plan this app can read.", 415)
    house.set_model(model)
    await hub.changed()
    return {"rev": house.rev}


@app.get("/api/house/devices")
async def house_devices():
    """What a grown-up can put on the plan. Marking a device lets everybody who can open the panel use it."""
    grown_up()
    out = []
    for eid, full in ha.states.items():
        attrs = full["a"]
        kind = kind_of(eid, attrs)
        if kind and (kind != "camera" or eid in cameras or eid == opts["doorbell_camera"]) and (kind != "thermostat" or eid == opts["climate"]):
            named = next((x["name"] for group in ("lights", "temperatures", "speakers", "cameras") for x in opts[group] if x["entity"] == eid), None)
            out.append({"entity": eid, "kind": kind, "name": named or attrs.get("friendly_name") or eid})
    return {"devices": sorted(out, key=lambda d: d["name"].lower())}


class Front(BaseModel):
    faces: Literal[0, 45, 90, 135, 180, 225, 270, 315]


@app.put("/api/house/front")
async def set_front(body: Front):
    grown_up()
    house.set_front(body.faces)
    await hub.changed()
    return {"ok": True}


class WindowsIn(BaseModel):
    room: str | None = Field(default=None, min_length=1, max_length=100)  # "floor:name", or the whole house
    glass: Literal["single", "double", "lowe", "triple"] | None = None
    seal: Literal["tight", "average", "drafty"] | None = None


@app.put("/api/house/windows")
async def set_windows(body: WindowsIn):
    grown_up()
    kind = {"glass": body.glass, "seal": body.seal} if body.glass and body.seal else None
    if not kind and not body.room:
        raise fail("Choose the glass and how well the windows seal.", 422)
    if kind and body.room and body.room not in house.windows["rooms"] and len(house.windows["rooms"]) >= 200:
        raise fail("Too many rooms have their own windows.", 409)
    house.set_windows(body.room, kind)
    await hub.changed()
    return house.windows


DoorAt = Literal["open", "ajar", "shut"]


class DoorIn(BaseModel):
    day: DoorAt
    night: DoorAt


class DoorsIn(BaseModel):
    doors: dict[Annotated[str, Field(min_length=3, max_length=60)], DoorIn] = Field(max_length=200)


@app.put("/api/house/doors")
async def set_doors(body: DoorsIn):
    """How the doors inside are usually left, which only the estimates go by. Replaces the whole list."""
    grown_up()
    house.set_doors({k: d.model_dump() for k, d in body.doors.items()})
    await hub.changed()
    return house.doors


class VentIn(BaseModel):
    type: Literal["supply", "return"]
    place: Literal["floor", "low", "high", "ceiling"]
    width: float = Field(ge=2, le=60)  # the grille, in inches
    height: float = Field(ge=2, le=60)
    pipe: float = Field(default=6, ge=3, le=24)  # the pipe behind a supply, in inches across
    fpm: float | None = Field(default=None, gt=0, le=3000)  # air speed somebody measured at the grille
    shutter: Literal[0, 25, 50, 75, 100] | None = None  # how far the grille's own shutter is open, or None without one
    damper: str | None = Field(default=None, max_length=20)
    new_damper: str | None = Field(default=None, min_length=1, max_length=40)
    floor: str = Field(max_length=30)
    x: float = Field(ge=-1e5, le=1e5)
    y: float = Field(ge=-1e5, le=1e5)


class DamperIn(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    open: Literal[0, 25, 50, 75, 100]
    turned: bool = False  # it was just moved there, rather than found there


class SystemIn(BaseModel):
    tons: Literal[1.5, 2, 2.5, 3, 3.5, 4, 5]


def vent_or_404(vent_id: str) -> dict:
    vent = next((v for v in house.vents["vents"] if v["id"] == vent_id), None)
    if not vent:
        raise fail("That vent is no longer on the plan.", 404)
    return vent


async def put_vent(vent: dict | None, body: VentIn) -> dict:
    if body.damper and not house.find_damper(body.damper):
        raise fail("That damper no longer exists.", 404)
    out = house.put_vent(vent, body.model_dump())
    await hub.changed()
    return out


@app.post("/api/house/vents", status_code=201)
async def add_vent(body: VentIn):
    grown_up()
    if len(house.vents["vents"]) >= 200:
        raise fail("The plan is full. Remove a vent first.", 409)
    return await put_vent(None, body)


@app.put("/api/house/vents/{vent_id}")
async def change_vent(vent_id: str, body: VentIn):
    grown_up()
    return await put_vent(vent_or_404(vent_id), body)


@app.delete("/api/house/vents/{vent_id}")
async def remove_vent(vent_id: str):
    grown_up()
    house.vents["vents"].remove(vent_or_404(vent_id))
    house.save_vents()
    await hub.changed()
    return {"ok": True}


@app.put("/api/house/dampers/{damper_id}")
async def set_damper(damper_id: str, body: DamperIn):
    """Notes where a damper was turned to. Nothing in the house moves."""
    grown_up()
    damper = house.find_damper(damper_id)
    if not damper:
        raise fail("That damper no longer exists.", 404)
    if body.turned and body.open != damper["open"]:
        house.turning()
    damper.update(body.model_dump(exclude={"turned"}))
    house.save_vents()
    await hub.changed()
    return damper


class ShuttersIn(BaseModel):
    positions: dict[str, Literal[0, 25, 50, 75, 100] | None] = Field(min_length=1, max_length=200)
    turned: bool = False


@app.put("/api/house/shutters")
async def set_shutters(body: ShuttersIn):
    """Notes how far the grilles' shutters are open, several at once. Nothing in the house moves."""
    grown_up()
    for vent_id in body.positions:
        vent_or_404(vent_id)
    if body.turned:
        house.turning()
    house.set_shutters(body.positions)
    await hub.changed()
    return {"ok": True}


class FurnaceIn(BaseModel):
    x: float = Field(ge=-1e5, le=1e5)
    y: float = Field(ge=-1e5, le=1e5)


@app.put("/api/house/furnace")
async def set_furnace(body: FurnaceIn):
    grown_up()
    house.vents["furnace"] = body.model_dump()
    house.save_vents()
    await hub.changed()
    return {"ok": True}


class DuctIn(BaseModel):
    """A main duct, as the line it follows. The pipes from it to the vents are worked out."""
    type: Literal["supply", "return"]
    width: float = Field(ge=3, le=60)
    height: float = Field(ge=3, le=60)
    points: list[Point] = Field(min_length=2, max_length=50)


def duct_or_404(duct_id: str) -> dict:
    duct = next((d for d in house.vents["ducts"] if d["id"] == duct_id), None)
    if not duct:
        raise fail("That duct is no longer on the plan.", 404)
    return duct


@app.post("/api/house/ducts", status_code=201)
async def add_duct(body: DuctIn):
    grown_up()
    if len(house.vents["ducts"]) >= 40:
        raise fail("The plan is full. Remove a duct first.", 409)
    out = house.put_duct(None, body.model_dump())
    await hub.changed()
    return out


@app.put("/api/house/ducts/{duct_id}")
async def change_duct(duct_id: str, body: DuctIn):
    grown_up()
    out = house.put_duct(duct_or_404(duct_id), body.model_dump())
    await hub.changed()
    return out


@app.delete("/api/house/ducts/{duct_id}")
async def remove_duct(duct_id: str):
    grown_up()
    house.vents["ducts"].remove(duct_or_404(duct_id))
    house.save_vents()
    await hub.changed()
    return {"ok": True}


@app.put("/api/house/system")
async def set_system(body: SystemIn):
    grown_up()
    house.vents["tons"] = body.tons
    house.save_vents()
    await hub.changed()
    return {"ok": True}


@app.get("/api/house/yard")
async def yard_picture(v: int = 0):
    if not house.yard:
        raise fail("There's no picture of the yard yet.", 404)
    return FileResponse(house.yard_file, headers={"Cache-Control": "private, max-age=31536000, immutable" if v == house.yard["rev"] else "no-cache"})


@app.put("/api/house/yard")
async def set_yard(request: Request):
    grown_up()
    data = bytearray()
    async for chunk in request.stream():
        data += chunk
        if len(data) > MAX_BYTES:
            raise fail("That picture is over 25 MB.", 413)
    async with adding:
        try:
            yard = await asyncio.to_thread(house.set_yard, bytes(data))
        except NotAPhoto:
            raise fail("That isn't a picture this app can open. A screenshot or JPEG works.", 415) from None
        except OSError as exc:
            log.warning("Couldn't save the yard picture: %s", exc)
            raise fail("Couldn't save the picture. Home Assistant may be out of space.", 507) from exc
    await hub.changed()
    return yard


# The Survey's sharp pictures, then its map background: blurrier, but it answers when the others are down.
AERIALS = os.environ.get("AERIAL_URLS", " ".join("https://" + u for u in (
    "imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPPlus/ImageServer/exportImage",
    "imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer/exportImage",
    "basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/export"))).split()


async def aerial(ask: dict) -> tuple[bytes, bool]:
    """The first sharp picture to arrive, or the blurrier one if there's none within 40 seconds. Says which."""
    async with httpx.AsyncClient(timeout=40, follow_redirects=True) as web:
        async def get(url: str) -> bytes | None:
            try:
                out = await web.get(url, params=ask)
                if out.is_success and out.headers.get("content-type", "").startswith("image/"):
                    return out.content
                why = f"{out.status_code} {out.headers.get('content-type', '')}"
            except httpx.HTTPError as exc:
                why = type(exc).__name__
            log.warning("No satellite picture from %s: %s", url.split("/")[-3], why)
            return None
        tasks = [asyncio.create_task(get(u)) for u in AERIALS]
        try:
            for done in asyncio.as_completed(tasks[:-1], timeout=40):
                if picture := await done:
                    tasks[-1].cancel()
                    return picture, True
        except TimeoutError:
            log.warning("The sharp satellite pictures took too long")
        finally:
            for t in tasks[:-1]:
                t.cancel()
        try:
            if picture := await asyncio.wait_for(tasks[-1], 5):
                return picture, False
        except TimeoutError:
            pass
    raise fail("The U.S. Geological Survey didn't send a picture. Try again later, or choose a picture yourself.", 502)


class SatelliteIn(BaseModel):
    feet: Literal[300, 600, 1200]  # how much ground the picture is across


@app.post("/api/house/yard/satellite")
async def satellite(body: SatelliteIn):
    """Asks the U.S. Geological Survey for its picture of the ground around Home Assistant's home. Only when a grown-up says so: it tells them where that is."""
    grown_up()
    lat, lon = ha.attr("zone.home", "latitude"), ha.attr("zone.home", "longitude")
    if lat is None or lon is None or abs(lat) > 85:
        raise fail("Home Assistant doesn't have a location for your home.", 404)
    x, y = math.radians(lon) * 6378137, math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) * 6378137
    half = body.feet * 0.3048 / 2 / math.cos(math.radians(lat))  # this map stretches the ground away from the equator
    ask = {"bbox": f"{x - half},{y - half * 0.75},{x + half},{y + half * 0.75}", "bboxSR": 3857, "imageSR": 3857, "size": "2048,1536", "format": "jpg", "f": "image"}
    try:
        picture, sharp = await aerial(ask)
        async with adding:
            yard = await asyncio.to_thread(house.set_yard, picture)
    except NotAPhoto:
        raise fail("The U.S. Geological Survey didn't send a picture. Try again later, or choose a picture yourself.", 502) from None
    except OSError as exc:
        log.warning("Couldn't save the yard picture: %s", exc)
        raise fail("Couldn't save the picture. Home Assistant may be out of space.", 507) from exc
    await hub.changed()
    return {**yard, "sharp": sharp}


class LotIn(BaseModel):
    points: list[Point] | None = Field(default=None, min_length=3, max_length=60)


@app.put("/api/house/lot")
async def set_lot(body: LotIn):
    """The property line, as its corners in order, or nothing to take it off."""
    grown_up()
    house.set_lot(body.points)
    await hub.changed()
    return {"ok": True}


Share = Annotated[float, Field(ge=0, le=1)]


class YardPlace(BaseModel):
    """Two spots in the picture, as shares of its width and height, and where they are on the plan."""
    at: list[Annotated[list[Share], Field(min_length=2, max_length=2)]] = Field(min_length=2, max_length=2)
    to: list[Point] = Field(min_length=2, max_length=2)


@app.put("/api/house/yard/place")
async def place_yard(body: YardPlace):
    grown_up()
    if not house.yard:
        raise fail("There's no picture of the yard yet.", 404)
    if math.dist(*body.at) < 0.005 or math.dist(*body.to) < 12:
        raise fail("Those two corners are too close together. Tap two different corners of the house.", 422)
    house.place_yard(body.at, body.to)
    await hub.changed()
    return house.yard


@app.delete("/api/house/yard")
async def remove_yard():
    grown_up()
    house.remove_yard()
    await hub.changed()
    return {"ok": True}


class MarkEdit(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    kind: Kind
    floor: str = Field(max_length=30)
    x: float = Field(ge=-1e5, le=1e5)
    y: float = Field(ge=-1e5, le=1e5)


class MarkIn(MarkEdit):
    entity: str = Field(max_length=255)


def mark_or_404(mark_id: str) -> dict:
    mark = house.find(mark_id)
    if not mark:
        raise fail("That device is no longer on the plan.", 404)
    return mark


def check_kind(entity: str, kind: str) -> None:
    natural = kind_of(entity, (ha.states.get(entity) or {}).get("a") or {})
    if natural != kind and not {natural, kind} <= {"light", "plug"}:  # a switch can be shown as either
        raise fail("That device can't be shown that way.")


@app.post("/api/house/marks", status_code=201)
async def add_mark(body: MarkIn):
    grown_up()
    if (body.entity not in ha.states or body.entity.startswith("camera.") and body.entity not in {*cameras, opts["doorbell_camera"]}
            or body.entity.startswith("climate.") and body.entity != opts["climate"]):
        raise fail("Home Assistant doesn't have that device.", 404)
    check_kind(body.entity, body.kind)
    if len(house.marks) >= 200:
        raise fail("The plan is full. Remove a device first.", 409)
    mark = house.add(body.model_dump())
    await hub.changed()
    return mark


@app.put("/api/house/marks/{mark_id}")
async def change_mark(mark_id: str, body: MarkEdit):
    grown_up()
    mark = mark_or_404(mark_id)
    if body.kind != mark["kind"]:
        check_kind(mark["entity"], body.kind)
    mark.update(body.model_dump())
    house.save()
    await hub.changed()
    return mark


@app.delete("/api/house/marks/{mark_id}")
async def remove_mark(mark_id: str):
    grown_up()
    house.marks.remove(mark_or_404(mark_id))
    house.save()
    await hub.changed()
    return {"ok": True}


class SpeakerIn(BaseModel):
    action: Literal["play_pause", "volume"]
    volume: float | None = Field(default=None, ge=0, le=1)


@app.put("/api/speakers/{entity_id}")
async def set_speaker(entity_id: str, body: SpeakerIn):
    if entity_id not in {x["entity"] for x in opts["speakers"]} | house.entities("media_player"):
        raise fail("That speaker isn't on this panel.", 404)
    if body.action == "play_pause":
        await ha.call("media_player.media_play_pause", entity_id)
    elif body.volume is not None:
        await ha.call("media_player.volume_set", entity_id, {"volume_level": body.volume})
    return {"ok": True}


class ClimateIn(BaseModel):
    temperature: float | None = None
    mode: str | None = None


@app.put("/api/climate")
async def set_climate(body: ClimateIn):
    eid = opts["climate"]
    if not eid:
        raise fail("No thermostat is set up.", 404)
    if body.mode is not None:
        if body.mode not in (ha.attr(eid, "hvac_modes") or []):
            raise fail("The thermostat doesn't have that mode.")
        await ha.call("climate.set_hvac_mode", eid, {"hvac_mode": body.mode})
    if body.temperature is not None:
        low, high = ha.attr(eid, "min_temp") or 45, ha.attr(eid, "max_temp") or 95
        if not low <= body.temperature <= high:
            raise fail(f"Pick a temperature from {low:g} to {high:g}.")
        await ha.call("climate.set_temperature", eid, {"temperature": body.temperature})
    return {"ok": True}


# ---- meals, from Kitchen List -------------------------------------------------------

async def ask_kitchen(method: str, path: str, **kw) -> httpx.Response:
    if not KITCHEN_URL:
        raise fail("Kitchen List isn't set up on this panel.", 503)
    try:
        resp = await kitchen.request(method, path, **kw)
    except httpx.HTTPError as exc:
        log.warning("Kitchen List: %s", type(exc).__name__)
        raise fail("Kitchen List isn't answering. Check that it's running.", 503) from exc
    if resp.status_code >= 400:
        raise fail("Kitchen List couldn't do that.", 404 if resp.status_code == 404 else 502)
    return resp


@app.get("/api/meals")
async def meals():
    planned, home = await asyncio.gather(ask_kitchen("GET", "/api/planned"), ask_kitchen("GET", "/api/state"))
    home = home.json()
    fields = ("id", "title", "description", "image", "servings", "prep_time", "cook_time", "total_time",
              "ingredients", "instructions", "notes")
    now = today().isoformat()
    return {"recipes": [{**{f: r.get(f) for f in fields}, "day": dinners.day_of(r["id"], now)} for r in planned.json()["recipes"]],
            "cooked": dinners.cooked.get("title") if dinners.cooked.get("day") == now else None,
            "list_name": next((l["name"] for l in home["lists"] if l["id"] == home["list_id"]), "Groceries"),
            "to_buy": sum(not i["checked"] for i in home["items"]),
            "some": [i["name"] for i in home["items"] if not i["checked"]][:8]}


async def planned_title(recipe_id: int) -> str:
    for r in (await ask_kitchen("GET", "/api/planned")).json()["recipes"]:
        if r["id"] == recipe_id:
            return r["title"]
    raise fail("That recipe isn't on the Want to cook list any more.", 404)


class DinnerDay(BaseModel):
    day: date | None


@app.put("/api/meals/{recipe_id}/day")
async def dinner_day(recipe_id: int, body: DinnerDay):
    await planned_title(recipe_id)
    now = today()
    if body.day and not now <= body.day <= now + timedelta(days=6):
        raise fail("Pick a day in the next week.")
    dinners.put(recipe_id, body.day and body.day.isoformat(), now.isoformat())
    await hub.changed(everything=True)
    return {"ok": True}


@app.post("/api/meals/{recipe_id}/cooked")
async def cooked(recipe_id: int, request: Request):
    who = {h: request.headers[h] for h in ("X-Remote-User-Display-Name", "X-Remote-User-Name") if h in request.headers}
    title = await planned_title(recipe_id)
    await ask_kitchen("PUT", f"/api/recipes/{recipe_id}/planned", json={"planned": False}, headers=who)
    dinners.finish(recipe_id, title, today().isoformat())
    await hub.changed(everything=True)
    return {"ok": True}


THUMB = 168  # shown at 56, so sharp on phones too
_thumbs: dict[str, bytes] = {}


def make_thumb(data: bytes) -> bytes:
    img = Image.open(io.BytesIO(data))
    img.draft("RGB", (THUMB * 2, THUMB * 2))  # lets big JPEGs open at a smaller size
    img = ImageOps.fit(ImageOps.exif_transpose(img).convert("RGB"), (THUMB, THUMB))
    out = io.BytesIO()
    img.save(out, "WEBP", quality=80)
    return out.getvalue()


@app.get("/api/meals/photo/{name}")
async def photo(name: str, thumb: bool = False):
    if not re.fullmatch(r"[\w-][\w.-]*", name):
        raise fail("No such photo.", 404)
    cache = {"Cache-Control": "public, max-age=604800"}
    if thumb and name in _thumbs:
        return Response(_thumbs[name], media_type="image/webp", headers=cache)
    resp = await ask_kitchen("GET", f"/images/{name}")
    kind = resp.headers.get("content-type", "")
    if not kind.startswith("image/"):
        raise fail("No such photo.", 404)
    if thumb:
        try:
            small = await asyncio.to_thread(make_thumb, resp.content)
        except (OSError, ValueError, Image.DecompressionBombError) as exc:  # a kind Pillow can't open: send it as it is
            log.info("No small copy of %s: %s", name, exc)
        else:
            while len(_thumbs) >= 100:
                _thumbs.pop(next(iter(_thumbs)))
            _thumbs[name] = small
            return Response(small, media_type="image/webp", headers=cache)
    return Response(resp.content, media_type=kind, headers=cache)


# ---- photos for the slideshow --------------------------------------------------------

photo_news: asyncio.Task | None = None


async def tell_about_photos():
    await asyncio.sleep(2)  # hundreds can come in a row, and every screen fetches the whole list each time it hears of a change
    await hub.changed()


@app.get("/api/photos")
async def photo_list():
    return {"rev": photos.rev, "ids": photos.ids, "tall": sorted(photos.tall), "about": photos.about}


@app.post("/api/photos", status_code=201)
async def add_photo(request: Request):
    data = bytearray()
    async for chunk in request.stream():
        data += chunk
        if len(data) > MAX_BYTES:
            raise fail("That photo is over 25 MB.", 413)
    # A phone sends a smaller copy, then the original's own date and place details on the end, this many bytes of them.
    size = request.headers.get("X-Details", "")
    size = int(size) if re.fullmatch(r"\d{1,5}", size) and int(size) < len(data) else 0
    data, exif = bytes(data[:len(data) - size]), bytes(data[len(data) - size:])
    only_fill = request.headers.get("X-Only") == "fill"
    async with adding:
        if len(photos.ids) >= MOST and not only_fill:
            raise fail(f"The slideshow is full at {MOST} photos. Remove some first.", 409)
        try:
            did, about = await asyncio.to_thread(photos.add, data, exif, only_fill)
        except NotAPhoto:
            raise fail("That isn't a photo this app can open.", 415) from None
        except OSError as exc:
            log.warning("Couldn't save a photo: %s", exc)
            raise fail("Couldn't save the photo. Home Assistant may be out of space.", 507) from exc
    global photo_news
    if did in ("new", "filled") and (photo_news is None or photo_news.done()):
        photo_news = asyncio.create_task(tell_about_photos())
    return {"did": did, "taken": "taken" in about, "place": "place" in about}


class PhotoIds(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=MOST)


@app.post("/api/photos/remove")
async def remove_photos(body: PhotoIds):
    grown_up()
    async with adding:
        removed = photos.remove(set(body.ids))
    await hub.changed()
    return {"removed": removed}


@app.get("/api/photos/{photo_id}")
async def slideshow_photo(photo_id: str, thumb: bool = False):
    path = photos.path(photo_id, thumb)
    if path is None or not path.is_file():
        raise fail("No such photo.", 404)
    return FileResponse(path, headers={"Cache-Control": "private, max-age=31536000, immutable"})

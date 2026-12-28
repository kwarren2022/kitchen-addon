"""A stand-in Home Assistant for tests and for trying Family Panel on a PC. Speaks the same websocket and
REST messages as the real one, for the parts the panel uses. All names are made up."""
import io
import uuid
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import FastAPI, Response, WebSocket, WebSocketDisconnect
from PIL import Image, ImageDraw

TZ = ZoneInfo("America/New_York")
PIN = "2468"
TODAY = datetime.now(TZ).date()
app = FastAPI()
clients: list = []
calls: list = []


def at(days, h, m=0):
    return datetime(*(TODAY + timedelta(days)).timetuple()[:3], h, m, tzinfo=TZ)


def event(title, start, end, **kw):
    return {"uid": uuid.uuid4().hex, "summary": title, "start": start, "end": end, "rrule": None, "recurrence_id": None,
            "description": "", "location": "", **kw}


CALS = {
    "calendar.sam": [event("Dinner with Grandma", at(0, 18, 30), at(0, 20)), event("Piano lesson", at(0, 23, 40), at(0, 23, 58), location="Music school"),
                     event("Camp", TODAY + timedelta(3), TODAY + timedelta(6))],
    "calendar.alex": [event("Dinner with Grandma", at(0, 18, 30), at(0, 20)), event("Dentist", at(1, 9), at(1, 10))],
    "calendar.rex": [event("Vet <b>visit</b>", at(2, 10, 15), at(2, 11))],
    "calendar.house": [event("Trash Day", TODAY + timedelta(d), TODAY + timedelta(d + 1), uid="trash", rrule="FREQ=WEEKLY",
                             recurrence_id=(TODAY + timedelta(d)).strftime("%Y%m%d")) for d in (4, 11, 18)],
    "calendar.google": [event("Work trip", at(5, 8), at(5, 17))],
}
STATES = {
    "zone.home": ("0", {"latitude": 38.8893, "longitude": -77.0502, "radius": 100}),  # the Lincoln Memorial
    "weather.home": ("cloudy", {"temperature": 34, "temperature_unit": "°F", "wind_speed": 16.1, "wind_speed_unit": "km/h", "wind_bearing": 315}), "input_boolean.parent_mode": ("off", {}),
    "weather.day_night": ("cloudy", {"temperature": 34}), "input_boolean.parent_mode": ("off", {}),
    "person.alex": ("home", {}), "person.jo": ("not_home", {}),
    "input_text.parent_pin_entry": ("", {}), "input_select.bonus_kid": ("Sam", {"options": ["Sam", "Alex"]}),
    "input_number.bonus_points": ("5", {}), "input_text.bonus_reason": ("", {}),
    "input_number.sam_stars": ("18.0", {}), "input_number.sam_streak": ("3.0", {}),
    "input_number.alex_stars": ("11.0", {}), "input_number.alex_streak": ("1.0", {}),
    "input_boolean.chore_sam_dishwasher": ("on", {"friendly_name": "Sam - Load the dishwasher"}),
    "input_boolean.chore_sam_bed": ("off", {"friendly_name": "Sam - Make your bed"}),
    "input_boolean.chore_alex_recycling": ("off", {"friendly_name": "Alex - Take out recycling"}),
    "input_boolean.chore_alex_backpack": ("off", {"friendly_name": "Alex - Backpack by the door"}),
    "automation.chore_points_ledger": ("on", {}), "todo.reward_claims": ("1", {}),
    "climate.cabin": ("off", {"hvac_modes": ["heat", "off"], "current_temperature": 50, "temperature": 50}),
    "climate.thermostat": ("heat", {"hvac_modes": ["heat", "cool", "heat_cool", "fan_only", "off"], "hvac_action": "heating",
                                    "current_temperature": 67, "temperature": 68, "min_temp": 45, "max_temp": 95}),
    "sensor.playroom": ("68.18", {"unit_of_measurement": "°F"}), "sensor.attic": ("unavailable", {}),
    "sensor.loft": ("55.5", {"unit_of_measurement": "°F"}), "sensor.cellar": ("61", {"unit_of_measurement": "°F"}),
    "switch.gazebo": ("on", {}), "switch.night": ("off", {}), "switch.secret": ("off", {}), "switch.shed": ("off", {}),
    "media_player.kitchen": ("playing", {"media_title": "Holiday mix", "volume_level": 0.4}), "media_player.yard": ("off", {}),
    "binary_sensor.internet": ("on", {}),
    "sensor.power": ("1234.4", {"unit_of_measurement": "W"}), "sensor.kwh": ("812.5", {}), "sensor.kwh_cost": ("180", {}),
    "camera.front": ("idle", {}), "camera.side": ("idle", {}), "camera.shed": ("unavailable", {}), "camera.secret": ("idle", {}),
    "camera.door": ("idle", {}), "event.door": ("2026-01-01T12:00:00.000+00:00", {"event_type": "ring"}),
    "binary_sensor.door": ("off", {}),
    **{c: ("off", {"supported_features": 3 if c == "calendar.google" else 7}) for c in CALS},
}
STATES["calendar.google"] = ("off", {"supported_features": 0})
CLAIMS = [{"uid": "c1", "summary": "Alex — Ice cream run", "status": "needs_action", "description": "Redeemed for 25 stars."}]
POINTS = {"input_boolean.chore_sam_dishwasher": 5, "input_boolean.chore_sam_bed": 2,
          "input_boolean.chore_alex_recycling": 5, "input_boolean.chore_alex_backpack": 2}

# Neither has changed for days. The loft stopped; the cellar still reports the same reading.
NOW = datetime.now(TZ)
CHANGED = {"sensor.loft": NOW - timedelta(days=4), "sensor.cellar": NOW - timedelta(days=4)}
REPORTED = {"sensor.loft": CHANGED["sensor.loft"], "sensor.cellar": NOW}

OPTIONS = {
    "climate": "climate.thermostat", "internet": "binary_sensor.internet", "idle_minutes": 0,
    "doorbell_camera": "camera.door", "doorbell_ring": "event.door", "power": "sensor.power", "energy": "sensor.kwh",
    "cameras": [{"entity": "camera.front", "name": "Front yard", "wide": True}, {"entity": "camera.side", "name": "Driveway"}, {"entity": "camera.shed", "name": "Shed"}],
    "calendars": [{"entity": "calendar.sam", "name": "Sam"}, {"entity": "calendar.alex", "name": "Alex", "person": "person.alex"},
                  {"entity": "calendar.rex", "name": "Pets"}, {"entity": "calendar.house", "name": "Home", "color": "#4A5058"},
                  {"entity": "calendar.google", "name": "Jo", "person": "person.jo"}, {"entity": "calendar.gone", "name": "Kim"}],
    "kids": [{"id": "sam", "name": "Sam"}, {"id": "alex", "name": "Alex"}],
    "rewards": [{"name": "30 min extra screen time", "stars": 15}, {"name": "Pick tonight's movie", "stars": 20}],
    "temperatures": [{"entity": "sensor.playroom", "name": "Playroom"}, {"entity": "sensor.attic", "name": "Attic"},
                     {"entity": "sensor.loft", "name": "Loft"}, {"entity": "sensor.cellar", "name": "Cellar"}],
    "lights": [{"entity": "switch.gazebo", "name": "Gazebo lights"}, {"entity": "switch.night", "name": "Night light"}],
    "night_lights": [{"entity": "switch.gazebo", "name": "Backyard lights"}, {"entity": "switch.shed", "name": "Shed"}],
    "speakers": [{"entity": "media_player.kitchen", "name": "Kitchen display"}, {"entity": "media_player.yard", "name": "Backyard"}],
}


async def put(eid, state=None, **attrs):
    old, a = STATES[eid]
    STATES[eid] = (old if state is None else state, {**a, **attrs})
    diff = {"+": {**({"s": state} if state is not None else {}), **({"a": attrs} if attrs else {})}}
    for sock, sub in list(clients):
        await sock.send_json({"id": sub, "type": "event", "event": {"c": {eid: diff}}})


def statistics(m):
    """Every past hour since 20 days ago; the hour under way only in 5-minute pieces, like the real one."""
    assert m["types"] == ["change"]
    step = {"hour": 3600, "5minute": 300}[m["period"]]
    asked, now = datetime.fromisoformat(m["start_time"]).timestamp(), datetime.now(TZ).timestamp()
    t = max(-(-asked // step) * step, now // 3600 * 3600 - 20 * 86400)
    rows = []
    while t + step <= now:
        h = datetime.fromtimestamp(t, TZ).hour
        kwh = (0.5 + (1.4 if 17 <= h < 21 else 0.6 if 7 <= h < 9 else 0) + (t // 86400 % 5) * 0.12) * step / 3600
        rows.append((t, kwh))
        t += step
    return {s: [{"start": t * 1000, "end": (t + step) * 1000, "change": k * (0.25 if s.endswith("_cost") else 1)} for t, k in rows] for s in m["statistic_ids"]}


async def service(name, eid, data):
    if name == "script.turn_on" and eid == "script.unlock_parent_mode":
        if STATES["input_text.parent_pin_entry"][0] == PIN:
            await put("input_boolean.parent_mode", "on")
        await put("input_text.parent_pin_entry", "")
    elif name == "script.turn_on" and eid == "script.lock_parent_mode":
        await put("input_boolean.parent_mode", "off")
    elif name.endswith((".turn_on", ".turn_off")):
        state = name.rsplit("_", 1)[1]
        await put(eid, state)
        if ".chore_" in eid:
            kid = f"input_number.{eid.split('_')[2]}_stars"
            await put(kid, str(float(STATES[kid][0]) + POINTS[eid] * (1 if state == "on" else -1)))
            if state == "off" and STATES["input_boolean.parent_mode"][0] == "off":  # the guard automation ticks it again
                await service("input_boolean.turn_on", eid, {})
    elif name.endswith(".set_value"):
        await put(eid, str(data["value"]))
    elif name == "input_select.select_option":
        await put(eid, data["option"])
    elif name == "script.redeem_reward":
        kid = f"input_number.{data['kid']}_stars"
        await put(kid, str(float(STATES[kid][0]) - data["cost"]))
    elif name == "climate.set_temperature":
        await put(eid, temperature=data["temperature"])
    elif name == "climate.set_hvac_mode":
        await put(eid, data["hvac_mode"])
    elif name == "media_player.media_play_pause":
        await put(eid, "paused" if STATES[eid][0] == "playing" else "playing")
    elif name == "media_player.volume_set":
        await put(eid, volume_level=data["volume_level"])
    elif name == "todo.get_items":
        return {eid: {"items": [c for c in CLAIMS if c["status"] in data["status"]]}}
    elif name == "todo.update_item":
        next(c for c in CLAIMS if c["uid"] == data["item"])["status"] = data["status"]
        await put(eid, str(sum(c["status"] == "needs_action" for c in CLAIMS)))
    elif name == "weather.get_forecasts":
        now = datetime.now(TZ).replace(minute=0, second=0, microsecond=0).astimezone(ZoneInfo("UTC"))
        if data["type"] == "twice_daily":
            return {eid: {"forecast": [{"datetime": at(0, 6).isoformat(), "is_daytime": True, "temperature": 47},
                                       {"datetime": at(0, 18).isoformat(), "is_daytime": False, "temperature": 40},
                                       {"datetime": at(1, 6).isoformat(), "is_daytime": True, "temperature": 57}]}}
        if data["type"] == "daily" and eid == "weather.day_night":
            raise ValueError("Weather entity does not support the daily forecast type")
        if data["type"] == "daily":
            return {eid: {"forecast": [{"datetime": at(0, 12).isoformat(), "temperature": 38, "templow": 27}]}}
        return {eid: {"forecast": [{"datetime": (now + timedelta(hours=i)).isoformat(), "temperature": 34 - i, "condition":
                ["cloudy", "rainy", "snowy", "clear-night"][i % 4], "precipitation_probability": i * 10} for i in range(12)]}}


def parse(v):
    d = date.fromisoformat(v) if len(v) == 10 else datetime.fromisoformat(v)
    return d.replace(tzinfo=TZ) if isinstance(d, datetime) and d.tzinfo is None else d


def calendar_command(m):
    cal, kind = CALS[m["entity_id"]], m["type"].rsplit("/", 1)[1]
    if kind == "delete":
        rid = m.get("recurrence_id")
        gone = [e for e in cal if e["uid"] == m["uid"] and (not rid or e["recurrence_id"] == rid or
                m.get("recurrence_range") == "THISANDFUTURE" and e["recurrence_id"] > rid)]
        cal[:] = [e for e in cal if e not in gone]
        return
    e = m["event"]
    assert set(e) <= {"summary", "description", "location", "dtstart", "dtend", "rrule"}
    start, end = parse(e["dtstart"]), parse(e["dtend"])
    assert end > start and type(start) is type(end)
    new = event(e["summary"], start, end, description=e["description"], location=e["location"], rrule=e.get("rrule"))
    if kind == "update":
        i = next(i for i, x in enumerate(cal) if x["uid"] == m["uid"])
        new["uid"], cal[i] = m["uid"], new
    else:
        cal.append(new)


@app.websocket("/api/websocket")
async def ws(sock: WebSocket):
    await sock.accept()
    await sock.send_json({"type": "auth_required"})
    if (await sock.receive_json())["access_token"] != "test-token":
        await sock.send_json({"type": "auth_invalid"})
        return await sock.close()
    await sock.send_json({"type": "auth_ok"})
    mine = None
    try:
        while True:
            m = await sock.receive_json()
            result, error = None, None
            try:
                if m["type"] == "get_config":
                    result = {"time_zone": str(TZ), "currency": "USD"}
                elif m["type"] == "get_services":
                    result = {"notify": {"mobile_app_alex_phone": {}, "mobile_app_jo_phone": {}, "persistent_notification": {}}, "light": {}}
                elif m["type"] == "subscribe_entities":
                    mine = (sock, m["id"])
                    clients.append(mine)
                elif m["type"] == "automation/config":
                    result = {"config": {"actions": [{"variables": {"chore_points": POINTS}}]}}
                elif m["type"] == "recorder/statistics_during_period":
                    result = statistics(m)
                elif m["type"] == "camera/webrtc/get_client_config":
                    result = {"configuration": {"iceServers": []}}
                elif m["type"] == "camera/webrtc/offer":
                    calls.append([m["type"], m["entity_id"], {"offer": m["offer"]}])
                    for e in ({"type": "session", "session_id": "s1"}, {"type": "answer", "answer": "fake-answer"},
                              {"type": "candidate", "candidate": {"candidate": "c", "sdpMLineIndex": 0}}):
                        await sock.send_json({"id": m["id"], "type": "event", "event": e})
                elif m["type"] in ("camera/webrtc/candidate", "unsubscribe_events"):
                    calls.append([m["type"], None, {k: v for k, v in m.items() if k not in ("id", "type")}])
                elif m["type"] == "call_service":
                    eid = (m.get("target") or {}).get("entity_id")
                    calls.append([f"{m['domain']}.{m['service']}", eid, m["service_data"]])
                    result = {"response": await service(calls[-1][0], eid, m["service_data"])}
                else:
                    calls.append([m["type"], m["entity_id"], {k: v for k, v in m.items() if k not in ("id", "type", "entity_id")}])
                    calendar_command(m)
            except Exception as exc:
                error = {"code": "failed", "message": f"{type(exc).__name__}: {exc}"}
            await sock.send_json({"id": m["id"], "type": "result", "success": not error, "result": result, "error": error})
            if m["type"] == "subscribe_entities":
                await sock.send_json({"id": m["id"], "type": "event", "event": {"a": {k: {"s": s, "a": a, "lc": CHANGED.get(k, NOW).timestamp()} for k, (s, a) in STATES.items()}}})
    except WebSocketDisconnect:
        pass
    finally:
        if mine in clients:
            clients.remove(mine)


@app.get("/api/states/{eid}")
async def one_state(eid: str):
    changed, state = CHANGED.get(eid, NOW), STATES[eid]
    return {"entity_id": eid, "state": state[0], "attributes": state[1], "last_changed": changed.isoformat(), "last_updated": changed.isoformat(),
            "last_reported": REPORTED.get(eid, changed).isoformat()}


@app.get("/api/calendars/{eid}")
async def calendar(eid: str, start: datetime, end: datetime):
    def aware(v):
        return v if isinstance(v, datetime) else datetime(v.year, v.month, v.day, tzinfo=TZ)

    def out(v):
        return {"dateTime": v.isoformat()} if isinstance(v, datetime) else {"date": v.isoformat()}
    return [{**e, "start": out(e["start"]), "end": out(e["end"])} for e in CALS[eid] if aware(e["start"]) < end and aware(e["end"]) > start]


@app.get("/aerial/{kind}/x")
async def aerial(kind: str, bbox: str):
    left, _, right, _ = map(float, bbox.split(","))
    if kind == "down" or kind == "sharp" and right - left > 400:  # for the biggest area, only the rough one answers
        return Response("Bad gateway", 502)
    calls.append(["aerial", bbox, {}])
    out = io.BytesIO()
    Image.new("RGB", (2048, 1536), "#5b7a4c").save(out, "JPEG")
    return Response(out.getvalue(), media_type="image/jpeg")


@app.get("/api/camera_proxy/{eid}")
async def camera(eid: str):
    if STATES[eid][0] == "unavailable":
        return Response(status_code=500)
    calls.append(["camera_proxy", eid, {}])
    pic = Image.new("RGB", (704, 480) if eid == "camera.front" else (1280, 960), "#31473c")
    draw = ImageDraw.Draw(pic)
    draw.rectangle((0, 620, 1280, 960), fill="#6d7a70")
    draw.rectangle((520, 300, 760, 900), fill="#b5552e")
    draw.ellipse((560, 150, 720, 310), fill="#e7c9a5")
    draw.text((900, 20), datetime.now(TZ).strftime("%H:%M:%S"), fill="white", font_size=64)
    out = io.BytesIO()
    pic.save(out, "JPEG")
    return Response(out.getvalue(), media_type="image/jpeg")


@app.get("/_calls")
async def seen():
    out, calls[:] = list(calls), []
    return out


@app.post("/_put")
async def put_state(body: dict):
    eid = body.pop("id")
    await put(eid, body.pop("state", None), **body)


@app.post("/_drop")
async def drop():
    for sock, _ in list(clients):
        await sock.close()

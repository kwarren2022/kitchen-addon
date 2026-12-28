"""Family Panel against a pretend Home Assistant and the real Kitchen List. Run with: pytest tests"""
import io
import shutil
import socket
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta

import httpx
import pytest
from PIL import Image

import fake_ha
import run_panel

T = fake_ha.TODAY


def free_ports():
    socks = [socket.socket() for _ in range(3)]
    for s in socks:
        s.bind(("127.0.0.1", 0))
    ports = [s.getsockname()[1] for s in socks]
    for s in socks:
        s.close()
    return ports


@pytest.fixture()
def env():
    urls, stop = run_panel.start(free_ports())
    with httpx.Client(base_url=urls["panel"], timeout=20) as c:
        c.ha, c.kitchen = urls["ha"], urls["kitchen"]
        c.calls = lambda: httpx.get(urls["ha"] + "/_calls").json()
        yield c
    stop()


def wait(check):
    for _ in range(50):
        if check():
            return True
        time.sleep(0.05)
    return False


def events(c, days=8):
    return c.get("/api/events", params={"start": T, "end": T + timedelta(days)}).raise_for_status().json()


def find(c, title, days=30):
    return next((e for e in events(c, days)["events"] if e["title"] == title), None)


def refs(e):
    return [{k: x[k] for k in ("calendar", "uid", "recurrence_id")} for x in e["copies"]]


def unlock(c):
    c.post("/api/parent/unlock", json={"pin": fake_ha.PIN}).raise_for_status()


def test_a_sensor_that_stopped_has_no_reading(env):
    temps = lambda: {t["name"]: t for t in env.get("/api/state").json()["temperatures"]}
    assert wait(lambda: temps()["Loft"]["stopped"]) or wait(lambda: temps()["Loft"]["stopped"])
    now = temps()
    assert now["Loft"]["state"] is None and 3.9 < (time.time() - now["Loft"]["stopped"]) / 86400 < 4.1
    assert now["Cellar"]["state"] == "61" and now["Playroom"]["state"] == "68.18"  # steady, but still reporting
    assert now["Attic"]["state"] is None and now["Attic"]["stopped"] is None
    httpx.post(env.ha + "/_put", json={"id": "sensor.loft", "state": "56.1"})
    assert wait(lambda: temps()["Loft"]["state"] == "56.1") and temps()["Loft"]["stopped"] is None


STUCK = """
import asyncio, time
from datetime import datetime, timezone
import httpx
from panel.ha import HomeAssistant

async def main():
    changed = reported = time.time() - 9 * 3600
    iso = lambda t: datetime.fromtimestamp(t, timezone.utc).isoformat()
    answer = lambda req: httpx.Response(200, json={"last_changed": iso(changed), "last_updated": iso(changed), "last_reported": iso(reported)})
    ha = HomeAssistant("http://ha", "ws://ha", "t", None)
    ha.http = httpx.AsyncClient(base_url="http://ha", transport=httpx.MockTransport(answer))
    ha.states = {"sensor.x": {"s": "63", "a": {}, "at": changed}}
    assert await ha.find_stuck(["sensor.x", "sensor.gone"]) and ha.stopped("sensor.x") and not await ha.find_stuck(["sensor.x"])
    # Home Assistant restarts and puts the old reading back: still stopped.
    changed = reported = time.time()
    ha.states["sensor.x"]["at"] = changed
    assert not await ha.find_stuck(["sensor.x"]) and ha.stopped("sensor.x")
    # The sensor itself reports the same reading again: fine.
    changed -= 60
    assert await ha.find_stuck(["sensor.x"]) and ha.stopped("sensor.x") is None and not ha.stuck
    # Home Assistant doesn't answer: nothing is decided.
    ha.states["sensor.x"]["at"] = 0
    ha.http = httpx.AsyncClient(base_url="http://ha", transport=httpx.MockTransport(lambda req: httpx.Response(500)))
    assert not await ha.find_stuck(["sensor.x"]) and ha.stopped("sensor.x") is None

asyncio.run(main())
"""


def test_stopped_sensors_survive_a_restart():
    subprocess.run([sys.executable, "-c", STUCK], cwd=run_panel.ROOT / "family_panel", check=True, timeout=60)


def test_state_events_forecast_and_meals(env):
    assert wait(lambda: env.get("/api/state").json()["kids"][0]["chores"][0]["points"])
    s = env.get("/api/state").json()
    sam = s["kids"][0]
    assert [(x["name"], x["points"], x["done"]) for x in sam["chores"]] == [("Load the dishwasher", 5, True), ("Make your bed", 2, False)]
    assert (sam["stars"], sam["streak"], s["today"], s["time_zone"]) == (18, 3, T.isoformat(), "America/New_York")
    assert [x["name"] for x in s["calendars"] if x["missing"]] == ["Kim"]
    assert s["temperatures"][1]["state"] is None and s["climate"]["target"] == 68
    assert s["home"] == [{"name": "Alex", "state": "home"}, {"name": "Jo", "state": "not_home"}]

    out = events(env)
    assert out["problems"] == ["Kim"]
    dinner = find(env, "Dinner with Grandma")
    assert dinner["people"] == ["Sam", "Alex"] and len(dinner["copies"]) == 2
    assert find(env, "Trash Day")["copies"][0]["repeats"] and find(env, "Camp")["all_day"]
    assert env.get("/api/events", params={"start": T, "end": T + timedelta(400)}).status_code == 400

    f = env.get("/api/forecast").json()
    assert (f["high"], f["low"], len(f["hours"])) == (38, 27, 8)

    m = env.get("/api/meals").json()
    assert [r["title"] for r in m["recipes"]] == ["Chicken tacos", "Tomato soup"]
    assert m["to_buy"] == 2 and set(m["some"]) == {"Milk", "Eggs"}
    env.post(f"/api/meals/{m['recipes'][0]['id']}/cooked").raise_for_status()
    assert [r["title"] for r in env.get("/api/meals").json()["recipes"]] == ["Tomato soup"]
    assert env.get("/api/meals/photo/..%2F..%2Fapi").status_code == 404


def test_high_and_low_from_a_day_night_forecast():
    urls, stop = run_panel.start(free_ports(), weather="weather.day_night")
    try:
        f = httpx.get(urls["panel"] + "/api/forecast", timeout=20).json()
        assert (f["high"], f["low"], len(f["hours"])) == (47, 40, 8)
    finally:
        stop()


def test_high_and_low_through_the_night():
    code = """from datetime import date, timedelta
from panel.main import high_low
t = date(2026, 12, 22); n = t + timedelta(1)
day, night = (lambda x: {"is_daytime": True, "temperature": x}), (lambda x: {"is_daytime": False, "temperature": x})
print(high_low([(t, night(40)), (n, day(57)), (n, night(28))], t),
      high_low([(n, night(39)), (n, day(57)), (n, night(28))], n), high_low([], t))"""
    out = subprocess.run([sys.executable, "-c", code], cwd=run_panel.ROOT / "family_panel", capture_output=True, text=True)
    assert out.stdout.strip() == "(None, 40) (57, 28) (None, None)", out.stderr


def test_add_change_and_delete_events(env):
    day = (T + timedelta(2)).isoformat()
    new = {"title": " Recital ", "calendars": ["calendar.sam", "calendar.alex"], "day": day, "start": "22:30", "end": "00:15"}
    env.post("/api/events", json=new).raise_for_status()
    e = find(env, "Recital")
    assert e["people"] == ["Sam", "Alex"] and e["start"].startswith(day + "T22:30")
    assert e["end"].startswith((T + timedelta(3)).isoformat() + "T00:15")

    # Move it from Alex to Pets and make it all day.
    change = {"title": "Big recital", "calendars": ["calendar.sam", "calendar.rex"], "day": day, "last_day": day}
    env.post("/api/events/edit", json={"copies": refs(e), "event": change}).raise_for_status()
    assert find(env, "Recital") is None
    e = find(env, "Big recital")
    assert e["people"] == ["Sam", "Pets"] and e["all_day"] and e["end"] == (T + timedelta(3)).isoformat()
    env.post("/api/events/delete", json={"copies": refs(e)}).raise_for_status()
    assert find(env, "Big recital") is None

    trash = [x for x in events(env, 30)["events"] if x["title"] == "Trash Day"]
    assert env.post("/api/events/edit", json={"copies": refs(trash[0]), "event": change}).status_code == 400
    env.post("/api/events/delete", json={"copies": refs(trash[1]), "scope": "one"}).raise_for_status()
    assert [x["start"] for x in events(env, 30)["events"] if x["title"] == "Trash Day"] == [trash[0]["start"], trash[2]["start"]]
    env.post("/api/events/delete", json={"copies": refs(trash[0]), "scope": "future"}).raise_for_status()
    assert find(env, "Trash Day") is None

    trip = find(env, "Work trip")
    assert env.post("/api/events/delete", json={"copies": refs(trip)}).status_code == 400  # read-only calendar
    for bad in ({"title": "  "}, {"last_day": (T - timedelta(1)).isoformat(), "start": None}, {"start": "25:00"}, {"calendars": []}):
        assert env.post("/api/events", json={**new, **bad}).status_code == 422, bad
    assert env.post("/api/events", json={**new, "calendars": ["calendar.sam", "calendar.google"]}).status_code == 400
    assert find(env, "Recital") is None  # nothing half added


def test_import_a_pdf(env):
    from make_pdf import month, pdf
    m = (T.replace(day=1) + timedelta(40)).replace(day=1)
    data = pdf([month(m.year, m.month, {5: ["Hat Day"], 6: ["9:30 AM Library"], 7: ["Gym"]})])
    r = env.post("/api/events/read-pdf", params={"name": "x.pdf"}, content=data).raise_for_status().json()
    assert [e["title"] for e in r["events"]] == ["Hat Day", "Library", "Gym"] and events(env, 90)["events"] == events(env, 90)["events"]
    assert env.post("/api/events/read-pdf", content=b"nope").status_code == 422
    assert env.post("/api/events/read-pdf?month=soon", content=data).status_code == 422
    keep = [{k: e[k] for k in ("title", "day", "last_day", "start", "end", "notes")} for e in r["events"]]
    env.post("/api/events", json={**keep[2], "calendars": ["calendar.sam"]}).raise_for_status()  # Sam already has this one
    before = events(env, 90)["events"]
    body = {"id": "pdf-test-0001", "calendars": ["calendar.sam", "calendar.alex"], "events": keep}
    assert env.post("/api/events/import", json={**body, "calendars": ["calendar.sam", "calendar.gone"]}).status_code == 400
    assert events(env, 90)["events"] == before
    assert env.post("/api/events/import", json=body).raise_for_status().json() == {"added": 5, "skipped": 1}
    assert env.post("/api/events/import", json=body).json() == {"added": 0, "skipped": 6}
    e = find(env, "Library", 90)
    assert e["people"] == ["Sam", "Alex"] and e["start"][:16] == f"{m.replace(day=6)}T09:30"
    assert env.delete("/api/events/import/pdf-test-0001").json() == {"removed": 5, "missed": 0}
    assert events(env, 90)["events"] == before  # Sam's own one is still there
    assert env.delete("/api/events/import/pdf-test-0001").status_code == 404


def test_chores_and_grown_up_lock(env):
    bed, dishes = "/api/chores/input_boolean.chore_sam_bed", "/api/chores/input_boolean.chore_sam_dishwasher"
    sam = lambda: env.get("/api/state").json()["kids"][0]  # noqa: E731
    env.put(bed, json={"on": True}).raise_for_status()
    assert wait(lambda: sam()["stars"] == 20)
    spend = {"kid": "sam", "reward": 1}
    for r in (env.put(dishes, json={"on": False}), env.post("/api/rewards/redeem", json=spend), env.post("/api/rewards/bonus", json={"kid": "sam", "stars": 5}),
              env.post("/api/rewards/handed-out", json={"uid": "c1"}), env.post("/api/parent/unlock", json={"pin": "1111"})):
        assert r.status_code == 403
    assert env.get("/api/state").json()["claims"] == []

    unlock(env)
    assert [c["uid"] for c in env.get("/api/state").json()["claims"]] == ["c1"]
    env.calls()
    env.post("/api/rewards/redeem", json=spend).raise_for_status()
    assert env.calls() == [["script.redeem_reward", None, {"kid": "sam", "reward": "Pick tonight's movie", "cost": 20}]]
    assert wait(lambda: sam()["stars"] == 0)
    assert env.post("/api/rewards/redeem", json=spend).status_code == 400
    env.post("/api/rewards/bonus", json={"kid": "alex", "stars": 5, "reason": "Helping"}).raise_for_status()
    assert [c[2] for c in env.calls() if c[0] != "todo.get_items"] == [{"option": "Alex"}, {"value": 5}, {"value": "Helping"}, {}]
    env.post("/api/rewards/handed-out", json={"uid": "c1"}).raise_for_status()
    env.put(dishes, json={"on": False}).raise_for_status()
    env.post("/api/parent/lock").raise_for_status()
    assert wait(lambda: not env.get("/api/state").json()["parent"])


def test_screens_hear_only_about_what_they_show(env):
    import asyncio
    import json

    import websockets
    stopped = lambda: any(t["stopped"] for t in env.get("/api/state").json()["temperatures"])
    assert wait(stopped) or wait(stopped)  # that first look at the sensors is news too

    async def listen():
        async with websockets.connect(str(env.base_url).replace("http", "ws") + "/ws") as sock:
            async def heard(wait_for=1.0):
                out = []
                try:
                    while True:
                        out.append(json.loads(await asyncio.wait_for(sock.recv(), wait_for))["all"])
                except asyncio.TimeoutError:
                    return out
            await sock.recv()  # the current revision
            await heard()
            post = lambda path, body: asyncio.to_thread(httpx.post, env.ha + path, json=body)  # noqa: E731
            await post("/_put", {"id": "media_player.kitchen", "media_position": 93})
            assert await heard() == []       # not on the panel, so nobody re-fetches
            await post("/_put", {"id": "switch.night", "state": "on"})
            assert await heard() == [False]  # only the live states
            await post("/_put", {"id": "calendar.sam", "message": "New"})
            assert await heard() == [True]   # calendars too
    asyncio.run(listen())


def test_photos_are_small_in_lists_and_files_are_kept(env):
    import io

    from PIL import Image
    big = io.BytesIO()
    Image.effect_noise((1320, 740), 60).convert("RGB").save(big, "JPEG", quality=90)
    recipe = env.get("/api/meals").json()["recipes"][0]["id"]
    kitchen = env.kitchen
    name = httpx.post(f"{kitchen}/api/recipes/{recipe}/photo", files={"file": ("a.jpg", big.getvalue(), "image/jpeg")}).raise_for_status().json()["image"]
    full, small = env.get(f"/api/meals/photo/{name}"), env.get(f"/api/meals/photo/{name}?thumb=1")
    assert full.content == big.getvalue()
    assert small.headers["content-type"] == "image/webp" and len(small.content) < len(full.content) / 20
    assert Image.open(io.BytesIO(small.content)).size == (168, 168)
    assert env.get(f"/api/meals/photo/{name}?thumb=1").content == small.content
    assert "max-age" in small.headers["cache-control"]

    page = env.get("/")
    assert page.headers["cache-control"] == "no-cache" and "__VERSION__" not in page.text
    for path in ("static/app.js", "static/style.css", "static/fonts/atkinson-next-latin.woff2"):
        assert path in page.text and "immutable" in env.get("/" + path).headers["cache-control"]


def test_slideshow_photos(env):
    import io

    from PIL import Image
    def jpeg(color, size=(3000, 2000), **kw):
        out = io.BytesIO()
        Image.new("RGB", size, color).save(out, "JPEG", **kw)
        return out.getvalue()
    exif = Image.Exif()
    exif[0x0112], exif[0x010F] = 6, "SecretCam"  # turned on its side, and a detail that must not be kept
    exif.get_ifd(0x8825)[1] = "N"
    first = jpeg("red", exif=exif)
    assert b"SecretCam" in first
    assert env.get("/api/photos").json()["ids"] == [] and env.get("/api/state").json()["photos"]["count"] == 0
    assert env.post("/api/photos", content=first).json() == {"did": "new", "taken": False, "place": False}
    assert env.post("/api/photos", content=first).json()["did"] == "had"  # picked twice
    time.sleep(0.01)
    assert env.post("/api/photos", content=jpeg("blue", (300, 200))).json()["did"] == "new"
    assert env.post("/api/photos", content=b"not a photo").status_code == 415
    assert env.post("/api/photos", content=b"").status_code == 415
    assert env.post("/api/photos", content=bytes(26 * 1024 * 1024)).status_code == 413

    red, blue = env.get("/api/photos").json()["ids"]
    assert env.get("/api/photos").json()["tall"] == [red]  # tall once turned the right way up
    r = env.get(f"/api/photos/{red}")
    assert Image.open(io.BytesIO(r.content)).size == (1365, 2048) and b"SecretCam" not in r.content
    assert not Image.open(io.BytesIO(r.content)).getexif() and "immutable" in r.headers["cache-control"]
    assert Image.open(io.BytesIO(env.get(f"/api/photos/{red}?thumb=1").content)).size == (240, 240)
    assert Image.open(io.BytesIO(env.get(f"/api/photos/{blue}").content)).size == (300, 200)
    for bad in ("nope", "..%2Foptions", "0000000000000-0000000000000000"):
        assert env.get(f"/api/photos/{bad}").status_code == 404

    assert env.post("/api/photos/remove", json={"ids": [red]}).status_code == 403
    unlock(env)
    assert wait(lambda: env.get("/api/state").json()["parent"])
    assert env.post("/api/photos/remove", json={"ids": [red, "nope"]}).json() == {"removed": 1}
    assert env.get("/api/photos").json()["tall"] == []
    assert env.get("/api/photos").json()["ids"] == [blue] and env.get(f"/api/photos/{red}").status_code == 404
    assert env.get("/api/state").json()["photos"]["count"] == 1


def test_photos_show_when_and_where_they_were_taken(env):
    import io

    from PIL import Image, ImageDraw
    def shot(x, exif=None):
        img, out = Image.new("RGB", (800, 600), "#3a7"), io.BytesIO()
        ImageDraw.Draw(img).rectangle((x, 100, x + 200, 400), fill="#c33")
        img.save(out, "JPEG", **({"exif": exif} if exif else {}))
        return out.getvalue()
    def facts(day=None, spot=None):
        exif = Image.Exif()
        if day:
            exif.get_ifd(0x8769)[0x9003] = day
        if spot:
            exif.get_ifd(0x8825).update({1: spot[0], 2: spot[1], 3: spot[2], 4: spot[3]})
        return exif.tobytes()
    paris, denver = ("N", (48, 51, 24), "E", (2, 21, 3)), ("N", (39, 44, 21), "W", (104, 59, 5))
    def send(photo, details=b"", **headers):
        return env.post("/api/photos", content=photo + details, headers={"X-Details": str(len(details)), **headers}).json()
    about = lambda: [env.get("/api/photos").json()["about"].get(i, {}) for i in env.get("/api/photos").json()["ids"]]  # noqa: E731

    assert send(shot(0))["did"] == "new" and about() == [{}]
    assert send(shot(0), facts("2024:07:04 18:30:00")) == {"did": "filled", "taken": True, "place": False}  # the same photo, picked again
    assert about() == [{"taken": "2024-07-04"}]
    assert send(shot(0), facts("2020:01:01 00:00:00", denver)) == {"did": "filled", "taken": True, "place": True}  # only what was missing
    assert about() == [{"taken": "2024-07-04", "place": "Denver, CO"}]
    assert send(shot(0), facts("2024:07:04 18:30:00", denver))["did"] == "had"
    time.sleep(0.01)
    assert send(shot(300, facts("2019:05:06 07:08:09", paris)))["did"] == "new"  # sent as it is, details and all
    assert about()[1] == {"taken": "2019-05-06", "place": "Paris, France"}
    for i, bad in enumerate([facts("0000:00:00 00:00:00", ("N", (0, 0, 0), "E", (0, 0, 0))), facts("2999:01:01 00:00:00"), b"Exif\0\0MM\0*junk"]):
        time.sleep(0.01)
        assert send(shot(500 + 60 * i), bad)["did"] == "new" and about()[-1] == {}
    assert send(shot(80), **{"X-Details": "99999"})["did"] == "new" and send(shot(150), **{"X-Details": "nope"})["did"] == "new"
    # A tiny copy is enough to fill one in, and never adds one.
    tiny = io.BytesIO()
    small = Image.open(io.BytesIO(shot(80))); small.thumbnail((512, 512)); small.save(tiny, "JPEG", quality=85)
    count = len(about())
    assert send(tiny.getvalue(), facts(None, denver), **{"X-Only": "fill"}) == {"did": "filled", "taken": False, "place": True}
    assert send(shot(220), facts("2024:07:04 18:30:00"), **{"X-Only": "fill"}) == {"did": "unknown", "taken": False, "place": False}
    clock = Image.Exif()
    clock.get_ifd(0x8825).update({1: "N", 2: denver[1], 3: "W", 4: denver[3], 7: (2, 30, 0), 29: "2024:07:05"})  # 2:30 AM in London is the evening before
    assert send(shot(150), clock.tobytes(), **{"X-Only": "fill"})["did"] == "filled" and len(about()) == count
    assert {"taken": "2024-07-04", "place": "Denver, CO"} == about()[-1]
    saved = env.get(f"/api/photos/{env.get('/api/photos').json()['ids'][0]}").content
    assert not Image.open(io.BytesIO(saved)).getexif()
    assert not any(k in str(env.get("/api/photos").json()["about"]) for k in ("39.7", "104", "48.8"))  # never the exact spot
    unlock(env)
    assert wait(lambda: env.get("/api/state").json()["parent"])
    first = env.get("/api/photos").json()["ids"][0]
    env.post("/api/photos/remove", json={"ids": [first]})
    assert first not in env.get("/api/photos").json()["about"]


def test_towns():
    sys.path.insert(0, str(run_panel.ROOT / "family_panel"))
    from panel.places import town
    for lat, lon, name in [(39.7392, -104.9849, "Denver, CO"), (36.16, -86.78, "Nashville, TN"), (36.03, -86.78, "Brentwood, TN"), (44.46, -110.83, "Near West Yellowstone, MT"),
                           (43.65, -79.38, "Toronto, Canada"), (-33.87, 151.21, "Sydney, Australia"), (30, -45, None), (0, 0, None), (89.9, 10, None), (float("nan"), 1, None), (500, 1, None)]:
        assert town(lat, lon) == name


def test_the_same_photo_saved_another_way(tmp_path):
    code = """import io
from PIL import Image, ImageDraw
from panel import photos
def save(img, **kw):
    out = io.BytesIO(); img.save(out, "JPEG", **kw); return out.getvalue()
def scene(x):
    img = Image.effect_mandelbrot((1600, 1200), (-2, -1.2, 1, 1.2), 60).convert("RGB")
    ImageDraw.Draw(img).ellipse((x, 500, x + 260, 760), fill="#c33"); return img
a = photos.Photos(); shot = scene(600)
add = lambda data: a.add(data)[0] == "new"
print(add(save(shot, quality=95)), add(save(shot, quality=60)), add(save(shot.resize((1000, 750)), quality=80)))
a = photos.Photos()  # remembers after a restart
print(add(save(shot, quality=70)), add(save(scene(640))), add(save(shot.crop((200, 100, 1400, 1000)))))
a.remove({a.ids[0]})
print(add(save(shot, quality=70)), len(a.ids), len(list(photos.FOLDER.glob("*.webp"))))"""
    out = subprocess.run([sys.executable, "-c", code], cwd=run_panel.ROOT / "family_panel", capture_output=True, text=True,
                         env={**__import__("os").environ, "DATA_DIR": str(tmp_path)})
    assert out.stdout.split() == "True False False False True True True 3 3".split(), out.stdout + out.stderr


def test_slideshow_photos_survive_a_restart(tmp_path):
    code = """import io
from PIL import Image
from panel import photos
out = io.BytesIO(); Image.new("RGB", (30, 40)).save(out, "PNG")
a = photos.Photos(); exif = Image.Exif(); exif.get_ifd(0x8769)[0x9003] = "2024:07:04 18:30:00"; a.add(out.getvalue(), exif.tobytes())
(photos.FOLDER / "1234567890123-0123456789abcdef.part").write_bytes(b"half")
print(photos.Photos().ids == a.ids, len(a.ids), photos.Photos().tall == set(a.ids), photos.Photos().about[a.ids[0]]["taken"])
(photos.FOLDER / "about.json").write_text("[broken"); print(photos.Photos().about)"""
    out = subprocess.run([sys.executable, "-c", code], cwd=run_panel.ROOT / "family_panel", capture_output=True, text=True,
                         env={**__import__("os").environ, "DATA_DIR": str(tmp_path)})
    assert out.stdout.split() == "True 1 True 2024-07-04 {}".split(), out.stderr


def test_doorbell_ring(env):
    door = lambda: env.get("/api/state").json()["doorbell"]  # noqa: E731
    put = lambda **b: httpx.post(env.ha + "/_put", json=b).raise_for_status()  # noqa: E731
    assert door() == {"online": True, "rang": None, "picture": None, "ringing": False}  # the old press doesn't ring
    assert env.get("/api/doorbell/ring").status_code == 404
    env.calls()
    now = fake_ha.datetime.now(fake_ha.ZoneInfo("UTC")).isoformat()
    put(id="event.door", state=now)
    assert wait(lambda: door()["picture"])
    d = door()
    assert d["ringing"] and d["picture"] == d["rang"] and abs(d["rang"] / 1000 - time.time()) < 10
    r = env.get("/api/doorbell/ring")
    assert r.headers["content-type"] == "image/jpeg" and r.content[:2] == b"\xff\xd8"
    assert env.get("/api/doorbell/now").headers["cache-control"] == "no-store"
    assert sum(c[0] == "camera_proxy" for c in env.calls()) == 1  # shared, not asked for again
    put(id="event.door", state="unavailable")  # Home Assistant restarts, and brings the same press back
    put(id="event.door", state="2026-01-01T12:00:00+00:00")
    time.sleep(0.3)
    assert door()["rang"] == d["rang"]
    put(id="camera.door", state="unavailable")
    assert wait(lambda: not door()["online"])
    time.sleep(1.6)
    assert env.get("/api/doorbell/now").status_code == 502


def test_doorbell_live_video_introductions(env):
    import json

    from websockets.sync.client import connect
    env.calls()
    with connect(str(env.base_url).replace("http", "ws") + "/ws/doorbell") as sock:
        assert json.loads(sock.recv(5))["type"] == "config"
        sock.send(json.dumps({"offer": "fake-offer"}))
        assert json.loads(sock.recv(5)) == {"type": "answer", "answer": "fake-answer"}
        assert json.loads(sock.recv(5))["candidate"]["sdpMLineIndex"] == 0
        sock.send(json.dumps({"candidate": {"candidate": "x", "sdpMid": "0", "sdpMLineIndex": 0, "usernameFragment": "u"}}))
        seen = []
        assert wait(lambda: seen.extend(env.calls()) or any(c[0] == "camera/webrtc/candidate" for c in seen))
    assert wait(lambda: seen.extend(env.calls()) or any(c[0] == "unsubscribe_events" for c in seen))
    assert next(c for c in seen if c[0] == "camera/webrtc/candidate")[2] == {
        "entity_id": "camera.door", "session_id": "s1", "candidate": {"candidate": "x", "sdpMid": "0", "sdpMLineIndex": 0}}


def test_cameras(env):
    import json

    from websockets.exceptions import ConnectionClosed, InvalidStatus
    from websockets.sync.client import connect
    cams = env.get("/api/state").json()["cameras"]
    assert [(c["name"], c["wide"], c["online"]) for c in cams] == [("Front yard", True, True), ("Driveway", False, True), ("Shed", False, False)]
    r = env.get("/api/cameras/camera.front/now")
    assert r.headers["content-type"] == "image/jpeg" and r.headers["cache-control"] == "no-store"
    assert env.get("/api/cameras/camera.shed/now").status_code == 502
    env.calls()
    ws = str(env.base_url).replace("http", "ws") + "/ws/cameras/"
    with connect(ws + "camera.side") as sock:
        assert json.loads(sock.recv(5))["type"] == "config"
        sock.send(json.dumps({"offer": "o"}))
        assert json.loads(sock.recv(5))["answer"] == "fake-answer"
    assert ["camera/webrtc/offer", "camera.side", {"offer": "o"}] in env.calls()
    # A camera that isn't listed stays private, even though Home Assistant has it.
    for name in ("camera.secret", "camera.door", "nope"):
        assert env.get(f"/api/cameras/{name}/now").status_code == 404
        with pytest.raises((InvalidStatus, ConnectionClosed)):
            with connect(ws + name) as sock:
                sock.recv(5)
    assert not [c for c in env.calls() if c[1] in ("camera.secret", "camera.door")]
    httpx.post(env.ha + "/_put", json={"id": "camera.side", "state": "unavailable"})
    assert wait(lambda: not env.get("/api/state").json()["cameras"][1]["online"])


def test_doorbell_can_be_a_binary_sensor_or_missing(tmp_path):
    code = """import asyncio
from panel.doorbell import Doorbell
class HA:
    s = None
    def state(self, e): return self.s
h = HA(); d = Doorbell("camera.x", "binary_sensor.x"); got = []
for s in ("on", None, "off", "on", "on", "off", "on"):
    h.s = s; got.append(d.check(h))
print(got, Doorbell("", "").out(h))"""
    out = subprocess.run([sys.executable, "-c", code], cwd=run_panel.ROOT / "family_panel", capture_output=True, text=True,
                         env={**__import__("os").environ, "DATA_DIR": str(tmp_path)})
    assert out.stdout.strip() == "[False, False, False, True, False, False, True] None", out.stderr


def test_pin_guessing_is_slowed(env):
    codes = [env.post("/api/parent/unlock", json={"pin": f"000{i}"}).status_code for i in range(6)]
    assert codes == [403] * 5 + [429]


def test_house_controls_only_touch_listed_devices(env):
    env.put("/api/lights/switch.night", json={"on": True}).raise_for_status()
    assert wait(lambda: env.get("/api/state").json()["lights"][1]["state"] == "on")
    # The shed is only on the night clock.
    assert [x["id"] for x in env.get("/api/state").json()["night_lights"]] == ["switch.gazebo", "switch.shed"]
    env.put("/api/lights/switch.shed", json={"on": True}).raise_for_status()
    assert wait(lambda: env.get("/api/state").json()["night_lights"][1]["state"] == "on")
    assert env.put("/api/lights/switch.secret", json={"on": True}).status_code == 404
    assert env.put("/api/chores/input_boolean.parent_mode", json={"on": True}).status_code == 404
    env.put("/api/climate", json={"temperature": 70}).raise_for_status()
    assert env.put("/api/climate", json={"temperature": 120}).status_code == 400
    assert env.put("/api/climate", json={"mode": "party"}).status_code == 400
    env.put("/api/speakers/media_player.kitchen", json={"action": "volume", "volume": 0.5}).raise_for_status()
    assert wait(lambda: (s := env.get("/api/state").json())["climate"]["target"] == 70 and s["speakers"][0]["volume"] == 0.5)


def test_reconnects(env):
    httpx.post(env.ha + "/_drop")
    assert wait(lambda: env.get("/healthz").json()["home_assistant"])
    env.put("/api/lights/switch.night", json={"on": True}).raise_for_status()


def test_only_home_assistant_may_reach_it():
    from starlette.testclient import TestClient
    import sys
    sys.path.insert(0, str(run_panel.ROOT / "family_panel"))
    from panel import main
    client = TestClient(main.app)  # not started, and not calling from the ingress address
    assert client.get("/api/state").status_code == 403
    assert client.put("/api/lights/switch.x", json={"on": True}).status_code == 403
    assert client.get("/healthz").status_code == 200


def test_upkeep_jobs(env):
    iso = lambda n: (T + timedelta(n)).isoformat()  # noqa: E731
    jobs = lambda: env.get("/api/state").json()["upkeep"]["jobs"]  # noqa: E731
    new = [{"title": " Furnace filter ", "due": iso(-2), "every": 30, "unit": "day", "notes": "16x25x1"},
           {"title": "Trash bins", "due": iso(-8), "every": 1, "unit": "week", "count_from": "due"},
           {"title": "Fix the gate", "due": iso(3)}]
    assert env.post("/api/upkeep", json={"jobs": new}).json() == {"added": 3}
    bins, furnace, gate = jobs()
    assert furnace["title"] == "Furnace filter" and gate["every"] is None and furnace["done"] == []

    # Two people tick it at once: it counts once, and undo puts it back.
    assert env.post(f"/api/upkeep/{furnace['id']}/done", json={"due": iso(-2)}).json() == {"due": iso(30)}
    assert env.post(f"/api/upkeep/{furnace['id']}/done", json={"due": iso(-2)}).status_code == 409
    env.post(f"/api/upkeep/{furnace['id']}/undo").raise_for_status()
    assert env.post(f"/api/upkeep/{furnace['id']}/undo").status_code == 400
    assert env.post(f"/api/upkeep/{furnace['id']}/done", json={"due": iso(-2), "on": iso(-1)}).json() == {"due": iso(29)}
    assert env.post(f"/api/upkeep/{furnace['id']}/done", json={"due": iso(29), "on": iso(1)}).status_code == 400
    # A fixed schedule skips the dates it missed; a one-time job is finished for good.
    assert env.post(f"/api/upkeep/{bins['id']}/done", json={"due": iso(-8)}).json() == {"due": iso(6)}
    assert env.post(f"/api/upkeep/{gate['id']}/done", json={"due": iso(3)}).json() == {"due": None}

    env.put(f"/api/upkeep/{bins['id']}", json={**new[1], "title": "Bins out", "due": iso(1)}).raise_for_status()
    assert [(j["title"], j["due"]) for j in jobs()] == [("Bins out", iso(1)), ("Furnace filter", iso(29)), ("Fix the gate", None)]
    env.delete(f"/api/upkeep/{gate['id']}").raise_for_status()
    assert env.delete(f"/api/upkeep/{gate['id']}").status_code == 404 and len(jobs()) == 2
    for bad in ({"title": " ", "due": iso(1)}, {"title": "x", "due": "soon"}, {"title": "x", "due": iso(1), "every": 0}):
        assert env.post("/api/upkeep", json={"jobs": [bad]}).status_code == 422

    # Reminders
    assert env.post("/api/upkeep/reminders/test").status_code == 400
    assert [p["name"] for p in env.get("/api/upkeep/phones").json()["phones"]] == ["alex phone", "jo phone"]
    assert env.put("/api/upkeep/reminders", json={"phones": ["mobile_app_gone"], "hour": 9}).status_code == 404
    env.put("/api/upkeep/reminders", json={"phones": ["mobile_app_jo_phone"], "hour": 8}).raise_for_status()
    env.calls()
    env.post("/api/upkeep/reminders/test").raise_for_status()
    assert [c[0] for c in env.calls()] == ["notify.mobile_app_jo_phone"]


def test_upkeep_dates_and_reminder_days(tmp_path):
    code = """import asyncio
from datetime import date, datetime, timedelta
from panel import main, upkeep
from panel.upkeep import step
d = date(2027, 1, 31)
assert (step(d, 1, "month"), step(d, 2, "month"), step(date(2028, 2, 29), 1, "year")) == (date(2027, 2, 28), date(2027, 3, 31), date(2029, 2, 28))
assert step(date(2026, 12, 22), 3, "month") == date(2027, 3, 22)
sent = []
ok = True
async def notify(m):
    sent.append(m); return ok
main.notify = notify
u = main.upkeep
u.add([{"title": "Filter", "due": "2027-01-10", "every": 1, "unit": "month", "count_from": "done", "lead": 3, "who": "", "notes": ""},
       {"title": "Salt", "due": "2027-01-10", "every": 1, "unit": "month", "count_from": "done", "lead": 0, "who": "Jo", "notes": ""}])
def day(n, h=9): return asyncio.run(main.remind(datetime(2027, 1, 1, h) + timedelta(n - 1)))
assert not day(8)  # no phones picked
u.phones = ["mobile_app_x"]
assert not day(6) and not day(7, 8) and not day(7, 22)
ok = False; assert not day(7)
ok = True; assert day(7) and not day(7, 10) and not day(8)  # a failed try is repeated, a sent one isn't
assert day(10) and not day(11) and not day(16) and day(17)
assert sent[-3:] == ["Filter: due in 3 days", "Filter: due today\\nSalt: due today (Jo)", "Filter: 7 days overdue\\nSalt: 7 days overdue (Jo)"], sent
u.finish(u.jobs[0], date(2027, 1, 17))
again = upkeep.Upkeep()
assert again.out() == u.out() and again.phones == ["mobile_app_x"] and again.jobs[0]["due"] == "2027-02-17"
u.file.write_text("{half")
assert upkeep.Upkeep().jobs == [] and u.file.with_suffix(".bad").exists()
print("fine")"""
    out = subprocess.run([sys.executable, "-c", code], cwd=run_panel.ROOT / "family_panel", capture_output=True, text=True,
                         env={**__import__("os").environ, "DATA_DIR": str(tmp_path)})
    assert out.stdout.strip() == "fine", out.stderr


SQUARE = {"outer": [[0, 0], [120, 0], [120, 120], [0, 120]], "holes": []}
PLAN = {"unit": "inch", "floors": [{"id": "main", "name": "Main floor", "height": 96, "walls": [SQUARE], "openings": [{"kind": "door", "box": [0, 0, 30, 5]}],
                                    "rooms": [{"name": "Den", "label": [60, 60], **SQUARE}], "things": []}]}
SHED = {"entity": "switch.secret", "kind": "light", "name": "Shed", "floor": "main", "x": 60, "y": 60}


def test_house_plan_and_marks(env):
    # Nothing works without a grown-up, and an unmarked device can't be switched.
    assert env.get("/api/house").status_code == 404
    for call in (env.put("/api/house", json=PLAN), env.get("/api/house/devices"), env.post("/api/house/marks", json=SHED)):
        assert call.status_code == 403
    assert env.put("/api/lights/switch.secret", json={"on": True}).status_code == 404

    unlock(env)
    for bad in ({}, {**PLAN, "floors": []}, {**PLAN, "floors": [{**PLAN["floors"][0], "id": "<b>"}]}):
        assert env.put("/api/house", json=bad).status_code == 415
    assert env.put("/api/house", content=b" " * 3_000_001).status_code == 413
    rev = env.put("/api/house", json=PLAN).raise_for_status().json()["rev"]
    assert env.get("/api/state").json()["house"] == {"rev": rev, "front": None, "vents": {"vents": [], "dampers": [], "tons": 3, "furnace": None, "ducts": []}, "settling": None,
                                                      "windows": {"glass": None, "seal": None, "rooms": {}}, "doors": {}, "yard": None, "lot": None, "marks": []}
    assert env.get(f"/api/house?v={rev}").json()["floors"][0]["rooms"][0]["name"] == "Den"

    found = {d["entity"]: d["kind"] for d in env.get("/api/house/devices").json()["devices"]}
    assert found["switch.gazebo"] == "light" and found["switch.secret"] == "plug" and found["sensor.playroom"] == "temperature"
    assert found["camera.door"] == "camera"  # the doorbell can go on it too
    assert "camera.secret" not in found and not any(e.startswith(("input_", "automation.", "person.")) for e in found)
    for bad, code in (({"entity": "switch.nope"}, 404), ({"entity": "camera.secret", "kind": "camera"}, 404),
                      ({"entity": "input_boolean.parent_mode"}, 400), ({"kind": "speaker"}, 400), ({"name": ""}, 422)):
        assert env.post("/api/house/marks", json={**SHED, **bad}).status_code == code

    # The thermostat goes on it too, but only the one this panel uses. It shows what it reads.
    warm = {**SHED, "entity": "climate.thermostat", "name": "Thermostat", "kind": "thermostat"}
    assert found["climate.thermostat"] == "thermostat" and "climate.cabin" not in found
    assert env.post("/api/house/marks", json={**warm, "entity": "climate.cabin"}).status_code == 404
    mark = env.post("/api/house/marks", json=warm).raise_for_status().json()
    s = env.get("/api/state").json()
    assert s["house"]["marks"][0]["state"] == s["climate"]["current"] and s["climate"]["id"] == "climate.thermostat"
    env.delete(f"/api/house/marks/{mark['id']}").raise_for_status()

    mark = env.post("/api/house/marks", json=SHED).raise_for_status().json()
    env.put("/api/lights/switch.secret", json={"on": True}).raise_for_status()
    assert wait(lambda: env.get("/api/state").json()["house"]["marks"][0]["state"] == "on")  # kept current like the rest
    moved = {k: v for k, v in SHED.items() if k != "entity"} | {"x": 10, "name": "Shed door"}
    assert env.put(f"/api/house/marks/{mark['id']}", json={**moved, "kind": "camera"}).status_code == 400
    assert env.put(f"/api/house/marks/{mark['id']}", json=moved).json()["x"] == 10
    env.delete(f"/api/house/marks/{mark['id']}").raise_for_status()
    assert env.delete(f"/api/house/marks/{mark['id']}").status_code == 404
    assert env.put("/api/lights/switch.secret", json={"on": False}).status_code == 404


def test_house_marks_survive_a_restart_and_a_bad_file(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(run_panel.ROOT / "family_panel"))
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    from panel.house import House, Model
    house = House()
    house.set_model(Model.model_validate(PLAN))
    house.add(dict(SHED))
    again = House()
    assert again.marks[0]["name"] == "Shed" and again.rev and again.entities("switch") == {"switch.secret"} and not again.entities("camera")
    (tmp_path / "house-marks.json").write_text("{oops")
    assert House().marks == [] and (tmp_path / "house-marks.bad").exists()


def test_wind_and_front_of_the_house(env):
    assert env.get("/api/state").json()["weather"]["wind"] == {"mph": 10, "from": 315}
    assert env.put("/api/house/front", json={"faces": 90}).status_code == 403
    unlock(env)
    assert env.put("/api/house/front", json={"faces": 91}).status_code == 422
    env.put("/api/house/front", json={"faces": 90}).raise_for_status()
    assert env.get("/api/state").json()["house"]["front"] == 90


VENT = {"type": "supply", "place": "low", "width": 10, "height": 4, "floor": "main", "x": 60, "y": 10}


def test_vents_and_dampers(env):
    assert env.post("/api/house/vents", json=VENT).status_code == 403
    assert env.put("/api/house/system", json={"tons": 2}).status_code == 403
    unlock(env)
    for bad, code in (({"width": 0}, 422), ({"place": "roof"}, 422), ({"damper": "nope"}, 404)):
        assert env.post("/api/house/vents", json={**VENT, **bad}).status_code == code
    first = env.post("/api/house/vents", json={**VENT, "new_damper": "Hall"}).raise_for_status().json()
    second = env.post("/api/house/vents", json={**VENT, "x": 90, "damper": first["damper"]}).raise_for_status().json()
    env.put(f"/api/house/dampers/{first['damper']}", json={"name": "Hall", "open": 50}).raise_for_status()
    assert env.put(f"/api/house/dampers/{first['damper']}", json={"name": "Hall", "open": 40}).status_code == 422
    # A reading remembers where the damper was, and keeps it when something else changes.
    url = f"/api/house/vents/{second['id']}"
    read = {**VENT, "damper": first["damper"], "fpm": 500}
    assert env.put(url, json=read).json()["fpm_at"] == 50
    env.put(f"/api/house/dampers/{first['damper']}", json={"name": "Hall", "open": 100}).raise_for_status()
    assert env.put(url, json={**read, "x": 95}).json()["fpm_at"] == 50
    env.put("/api/house/system", json={"tons": 2.5}).raise_for_status()
    vents = env.get("/api/state").json()["house"]["vents"]
    assert vents["tons"] == 2.5 and len(vents["vents"]) == 2 and [d["open"] for d in vents["dampers"]] == [100]
    for vent in (first, second):
        env.delete(f"/api/house/vents/{vent['id']}").raise_for_status()
    assert env.get("/api/state").json()["house"]["vents"]["dampers"] == []  # gone with its last vent
    assert env.delete(url).status_code == 404


def test_shutters(env):
    assert env.put("/api/house/shutters", json={"positions": {"x": 50}}).status_code == 403
    unlock(env)
    vent = env.post("/api/house/vents", json={**VENT, "fpm": 400, "shutter": 50}).raise_for_status().json()
    assert (vent["shutter"], vent["shutter_at"]) == (50, 50)
    for bad, code in (({}, 422), ({vent["id"]: 40}, 422), ({vent["id"]: 25, "nope": 25}, 404)):
        assert env.put("/api/house/shutters", json={"positions": bad}).status_code == code
    env.put("/api/house/shutters", json={"positions": {vent["id"]: 100}}).raise_for_status()
    now = env.get("/api/state").json()["house"]["vents"]["vents"][0]
    assert (now["shutter"], now["shutter_at"]) == (100, 50)  # the reading keeps where the shutter was
    env.put("/api/house/shutters", json={"positions": {vent["id"]: None}}).raise_for_status()
    env.delete(f"/api/house/vents/{vent['id']}").raise_for_status()


def test_turning_vents_remembers_where_they_were(env):
    unlock(env)
    vent = env.post("/api/house/vents", json={**VENT, "new_damper": "Den", "shutter": 100}).raise_for_status().json()
    damper, shutter = f"/api/house/dampers/{vent['damper']}", f"shutter {vent['id']}"
    settling = lambda: env.get("/api/state").json()["house"]["settling"]
    env.put(damper, json={"name": "Den", "open": 25}).raise_for_status()
    assert settling() is None  # only a note of where it was all along
    env.put(damper, json={"name": "Den", "open": 25, "turned": True}).raise_for_status()
    assert settling() is None  # it didn't move
    env.put(damper, json={"name": "Den", "open": 75, "turned": True}).raise_for_status()
    env.put("/api/house/shutters", json={"positions": {vent["id"]: 50}, "turned": True}).raise_for_status()
    assert settling() == {vent["damper"]: 25, shutter: 100}  # both turns count from the same start
    assert "turned" not in env.get("/api/state").json()["house"]["vents"]
    env.delete(f"/api/house/vents/{vent['id']}").raise_for_status()


def test_yard_picture(env):
    out = io.BytesIO()
    Image.new("RGB", (3000, 1500), "#557755").save(out, "PNG")
    place = {"at": [[0.4, 0.5], [0.6, 0.5]], "to": [[0, 0], [120, 0]]}
    for call in (env.put("/api/house/yard", content=out.getvalue()), env.put("/api/house/yard/place", json=place), env.delete("/api/house/yard")):
        assert call.status_code == 403
    unlock(env)
    assert env.get("/api/house/yard").status_code == env.put("/api/house/yard/place", json=place).status_code == 404
    assert env.put("/api/house/yard", content=b"not a picture").status_code == 415
    made = env.put("/api/house/yard", content=out.getvalue()).raise_for_status().json()
    assert made["ratio"] == 2 and made["at"] is None
    with Image.open(io.BytesIO(env.get(f"/api/house/yard?v={made['rev']}").raise_for_status().content)) as img:
        assert img.format == "JPEG" and img.size == (2048, 1024)
    for bad in ({"at": [[0.4, 0.5], [0.4, 0.5]]}, {"at": [[2, 0], [0, 0]]}, {"to": [[0, 0], [1, 0]]}):
        assert env.put("/api/house/yard/place", json={**place, **bad}).status_code == 422, bad
    env.put("/api/house/yard/place", json=place).raise_for_status()
    assert env.get("/api/state").json()["house"]["yard"] == {**made, **place}
    env.delete("/api/house/yard").raise_for_status()
    assert env.get("/api/state").json()["house"]["yard"] is None


def test_satellite_and_property_line(env):
    lot = [[-100, -100], [500, -100], [500, 600]]
    for call in (env.post("/api/house/yard/satellite", json={"feet": 600}), env.put("/api/house/lot", json={"points": lot})):
        assert call.status_code == 403
    unlock(env)
    assert env.post("/api/house/yard/satellite", json={"feet": 5000}).status_code == 422
    made = env.post("/api/house/yard/satellite", json={"feet": 600}).raise_for_status().json()
    assert abs(made["ratio"] - 4 / 3) < 0.01 and made["at"] is None and made["sharp"]
    assert env.post("/api/house/yard/satellite", json={"feet": 1200}).raise_for_status().json()["sharp"] is False
    assert env.put("/api/house/lot", json={"points": lot[:2]}).status_code == 422
    env.put("/api/house/lot", json={"points": lot}).raise_for_status()
    assert env.get("/api/state").json()["house"]["lot"] == lot
    env.put("/api/house/lot", json={"points": None}).raise_for_status()
    env.delete("/api/house/yard").raise_for_status()
    assert env.get("/api/state").json()["house"]["lot"] is None


def test_furnace_and_ducts(env):
    line = {"type": "supply", "width": 20, "height": 8, "points": [[0, 0], [50, 0], [50, 40]]}
    assert env.put("/api/house/furnace", json={"x": 1, "y": 2}).status_code == 403
    assert env.post("/api/house/ducts", json=line).status_code == 403
    unlock(env)
    for bad in ({"points": [[0, 0]]}, {"width": 0}, {"type": "gas"}, {"points": [[0, 0], [1]]}):
        assert env.post("/api/house/ducts", json={**line, **bad}).status_code == 422, bad
    env.put("/api/house/furnace", json={"x": 1, "y": 2}).raise_for_status()
    made = env.post("/api/house/ducts", json=line).raise_for_status().json()
    url = f"/api/house/ducts/{made['id']}"
    assert env.put(url, json={**line, "width": 16}).json()["width"] == 16
    vents = env.get("/api/state").json()["house"]["vents"]
    assert vents["furnace"] == {"x": 1, "y": 2} and [d["width"] for d in vents["ducts"]] == [16]
    env.delete(url).raise_for_status()
    assert env.delete(url).status_code == 404


def test_window_quality(env):
    url, house = "/api/house/windows", lambda: env.get("/api/state").json()["house"]["windows"]
    assert env.put(url, json={"glass": "lowe", "seal": "tight"}).status_code == 403
    unlock(env)
    for bad in ({}, {"glass": "lowe"}, {"glass": "paper", "seal": "tight"}, {"glass": "lowe", "seal": "tight", "room": ""}):
        assert env.put(url, json=bad).status_code == 422, bad
    env.put(url, json={"glass": "lowe", "seal": "tight"}).raise_for_status()
    env.put(url, json={"room": "main:Den", "glass": "single", "seal": "drafty"}).raise_for_status()
    assert house() == {"glass": "lowe", "seal": "tight", "rooms": {"main:Den": {"glass": "single", "seal": "drafty"}}}
    env.put(url, json={"room": "main:Den"}).raise_for_status()  # back to the same as the house
    assert house() == {"glass": "lowe", "seal": "tight", "rooms": {}}


def test_doors_by_day_and_night(env):
    url, door = "/api/house/doors", {"main:153,66": {"day": "open", "night": "shut"}}
    assert env.put(url, json={"doors": door}).status_code == 403
    unlock(env)
    for bad in ({}, {"doors": {"main:153,66": {"day": "open"}}}, {"doors": {"main:153,66": {"day": "open", "night": "gone"}}}, {"doors": {"": door["main:153,66"]}},
                {"doors": {f"main:{n},1": door["main:153,66"] for n in range(201)}}):
        assert env.put(url, json=bad).status_code == 422, bad
    env.put(url, json={"doors": door}).raise_for_status()
    assert env.get("/api/state").json()["house"]["doors"] == door
    env.put(url, json={"doors": {}}).raise_for_status()
    assert env.get("/api/state").json()["house"]["doors"] == {}


def test_wind_from_another_weather_service(monkeypatch):
    monkeypatch.syspath_prepend(str(run_panel.ROOT / "family_panel"))
    from panel import main
    monkeypatch.setattr(main.ha, "states", {"weather.a": {"s": "sunny", "a": {}}, "weather.b": {"s": "sunny", "a": {"wind_speed": 5, "wind_bearing": "ese"}}})
    assert main.wind_out("weather.a") == {"mph": 5, "from": 112}


@pytest.mark.parametrize("check", ["air_check.mjs", "vents_check.mjs", "warmth_check.mjs", "comfort_check.mjs"])
def test_airflow_estimate(check):
    """The estimate runs in the browser, so this needs Node."""
    node = shutil.which("node")
    if not node:
        pytest.skip("Node isn't installed")
    out = subprocess.run([node, str(run_panel.ROOT / "tests" / check)], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr


def test_dinner_days(env):
    today = date.fromisoformat(env.get("/api/state").json()["today"])
    tacos, soup = (r["id"] for r in env.get("/api/meals").json()["recipes"])
    put = lambda r, n: env.put(f"/api/meals/{r}/day", json={"day": n if n is None else (today + timedelta(n)).isoformat()})
    days = lambda: [r["day"] and (date.fromisoformat(r["day"]) - today).days for r in env.get("/api/meals").json()["recipes"]]
    assert days() == [None, None]
    put(tacos, 0).raise_for_status()
    put(soup, 3).raise_for_status()
    assert days() == [0, 3]
    put(soup, 0).raise_for_status()  # one dinner a day
    assert days() == [None, 0]
    put(tacos, 2).raise_for_status()
    put(tacos, None).raise_for_status()
    assert days() == [None, 0]
    assert put(tacos, -1).status_code == 400 and put(tacos, 7).status_code == 400 and put(99999, 1).status_code == 404
    env.post(f"/api/meals/{soup}/cooked").raise_for_status()
    m = env.get("/api/meals").json()
    assert m["cooked"] == "Tomato soup" and [r["title"] for r in m["recipes"]] == ["Chicken tacos"]
    put(tacos, 0).raise_for_status()
    assert env.get("/api/meals").json()["cooked"] is None


def test_dinner_days_survive_a_restart_and_pass(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(run_panel.ROOT / "family_panel"))
    from panel.dinners import Dinners
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    Dinners().put(5, "2027-01-02", "2027-01-01")
    assert Dinners().day_of(5, "2027-01-02") == "2027-01-02" and Dinners().day_of(5, "2027-01-03") is None
    Dinners().finish(5, "Stew", "2027-01-03")  # late, so it isn't that day's dinner
    assert Dinners().cooked == {} and Dinners().days == {}
    (tmp_path / "dinners.json").write_text("[]")
    assert Dinners().days == {}


def test_undo_a_wrong_tick(env):
    url = "/api/chores/input_boolean.chore_sam_bed"
    state = lambda: env.get("/api/state").json()
    bed = lambda: next(c for c in state()["kids"][0]["chores"] if c["name"] == "Make your bed")["done"]
    stars = state()["kids"][0]["stars"]
    env.put(url, json={"on": True}).raise_for_status()
    assert wait(bed)
    seen = []
    with ThreadPoolExecutor() as pool:
        undo = pool.submit(env.put, url, json={"on": False})
        while not undo.done():
            seen.append(state()["parent"])
        undo.result().raise_for_status()
    assert seen and not any(seen)  # nothing else is unlocked meanwhile
    assert not bed() and state()["kids"][0]["stars"] == stars and not state()["parent"]
    assert env.post("/api/rewards/redeem", json={"kid": "sam", "reward": 0}).status_code == 403
    # Ticking a finished chore again doesn't open a new window.
    dishes = "/api/chores/input_boolean.chore_sam_dishwasher"
    env.put(dishes, json={"on": True}).raise_for_status()
    assert env.put(dishes, json={"on": False}).status_code == 403


def test_electricity_now_and_by_hour_or_day(env):
    s = env.get("/api/state").json()
    assert s["power"] == 1234.4 and s["has_power"] and s["has_energy"]
    now = fake_ha.datetime.now(fake_ha.TZ)
    day = env.get("/api/energy").raise_for_status().json()
    assert len(day["bars"]) in (23, 24, 25) and day["bars"][0]["at"] == f"{T}T00:00" and sum(b["now"] for b in day["bars"]) == 1
    if now.hour:  # finished hours aren't counted twice with the 5-minute history
        assert 0.5 <= day["bars"][0]["kwh"] <= 1 and day["bars"][0]["cost"] == pytest.approx(day["bars"][0]["kwh"] / 4, abs=1e-3)
    if now.hour < 22:
        assert day["bars"][-1]["kwh"] is None
    week = env.get("/api/energy?show=week").json()["bars"]
    assert [b["at"][:10] for b in week] == [str(T - timedelta(n)) for n in range(6, -1, -1)]
    assert all(14 < b["kwh"] < 33 for b in week[:-1])
    month = env.get("/api/energy?show=month").json()["bars"]
    assert len(month) == 30 and month[0]["kwh"] is None and month[-2]["kwh"] == week[-2]["kwh"]
    assert env.get("/api/energy?show=year").status_code == 422


def test_power_reaches_screens_without_a_refresh(env):
    from websockets.sync.client import connect
    with connect(str(env.base_url).replace("http", "ws").rstrip("/") + "/ws") as sock:
        import json
        rev = json.loads(sock.recv(timeout=5))["rev"]
        httpx.post(env.ha + "/_put", json={"id": "sensor.power", "state": "2210"})
        assert json.loads(sock.recv(timeout=5)) == {"power": 2210.0}
        httpx.post(env.ha + "/_put", json={"id": "sensor.power", "state": "unavailable"})
        assert json.loads(sock.recv(timeout=5)) == {"power": None}
    assert env.get("/api/rev").json()["rev"] == rev


def test_days_when_the_clocks_change():
    sys.path.insert(0, str(run_panel.ROOT / "family_panel"))
    from panel.energy import slots
    at = lambda m, d: fake_ha.datetime(2026, m, d, 12, tzinfo=fake_ha.TZ)
    assert [len(slots("day", at(*d))) for d in ((3, 8), (11, 1), (7, 4))] == [23, 25, 24]
    week = slots("week", at(3, 10))
    assert all(a[1] == b[0] for a, b in zip(week, week[1:])) and sum((e - s).total_seconds() for s, e in week) == 167 * 3600

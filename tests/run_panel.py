"""Try Family Panel on a PC with a pretend Home Assistant and a real, empty-ish Kitchen List:
    .\\.venv\\Scripts\\python tests\\run_panel.py      then open http://localhost:8099 (the PIN is 2468)"""
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]


def start(ports=(8099, 8100, 8101), **options):
    """Starts all three servers. Returns (addresses, stop)."""
    port, ha_port, kitchen_port = ports
    sys.path.insert(0, str(ROOT / "tests"))
    import fake_ha
    tmp = Path(tempfile.mkdtemp(prefix="family-panel-"))
    (tmp / "options.json").write_text(json.dumps({**fake_ha.OPTIONS, "kitchen_list_url": f"http://127.0.0.1:{kitchen_port}", **options}))
    env = {**os.environ, "SUPERVISOR_TOKEN": "", "PYTHONDONTWRITEBYTECODE": "1", "DATA_DIR": str(tmp)}
    panel_env = {**env, "SUPERVISOR_TOKEN": "test-token", "OPTIONS_FILE": str(tmp / "options.json"), "ALLOW_DIRECT": "1",
                 "AERIAL_URLS": os.environ.get("AERIAL_URLS", " ".join(f"http://127.0.0.1:{ha_port}/{p}" for p in ("aerial/down/x", "aerial/sharp/x", "aerial/rough/x"))),
                 "HA_API_URL": f"http://127.0.0.1:{ha_port}/api", "HA_WS_URL": f"ws://127.0.0.1:{ha_port}/api/websocket"}

    def serve(folder, target, p, e):
        return subprocess.Popen([sys.executable, "-m", "uvicorn", target, "--port", str(p), "--log-level", "warning"], cwd=ROOT / folder, env=e)
    procs = [serve("tests", "fake_ha:app", ha_port, env), serve("kitchen_list", "app.main:app", kitchen_port, env),
             serve("family_panel", "panel.main:app", port, panel_env)]
    urls = {"panel": f"http://127.0.0.1:{port}", "ha": f"http://127.0.0.1:{ha_port}", "kitchen": f"http://127.0.0.1:{kitchen_port}"}

    def stop():
        for p in procs:
            p.terminate()
        for p in procs:
            p.wait(10)

    def ready():
        try:
            return httpx.get(urls["panel"] + "/healthz").json()["home_assistant"] and httpx.get(urls["kitchen"] + "/healthz").is_success
        except httpx.HTTPError:
            return False
    deadline = time.time() + 30
    while not ready():
        if time.time() > deadline or any(p.poll() is not None for p in procs):
            stop()
            raise RuntimeError("The servers didn't start")
        time.sleep(0.1)
    k = urls["kitchen"]
    for recipe in ({"title": "Chicken tacos", "total_time": 35, "ingredients": ["# Filling", "2 lb chicken", "8 tortillas"], "instructions": ["Cook the chicken.", "Fill the tortillas."]},
                   {"title": "Tomato soup", "total_time": 80}, {"title": "Not planned"}):
        rid = httpx.post(k + "/api/recipes", json=recipe).raise_for_status().json()["id"]
        if recipe["title"] != "Not planned":
            httpx.put(f"{k}/api/recipes/{rid}/planned", json={"planned": True}).raise_for_status()
    lid = httpx.get(k + "/api/state").json()["list_id"]
    for item in ("Milk", "Eggs"):
        httpx.post(f"{k}/api/lists/{lid}/items", json={"text": item}).raise_for_status()
    return urls, stop


if __name__ == "__main__":
    urls, stop = start(idle_minutes=5)
    print("Open", urls["panel"], "(Ctrl+C to stop)", flush=True)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        stop()

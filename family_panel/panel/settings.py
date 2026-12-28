"""The app's Configuration tab: which calendars, kids, rewards and devices to show.

Everything about the household lives there, in Home Assistant. This code is public, so it has no names in it.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

COLORS = ["#6B5FC4", "#23806b", "#b5552e", "#96620f", "#4a7492", "#9B5F94", "#4A5058"]

DEFAULTS = {
    "weather": "weather.home", "climate": "", "internet": "", "reward_claims": "todo.reward_claims",
    "chore_automation": "automation.chore_points_ledger", "kitchen_list_url": "", "idle_minutes": 0,
    "doorbell_camera": "", "doorbell_ring": "", "cameras": [], "power": "", "energy": "",
    "calendars": [], "kids": [], "rewards": [], "temperatures": [], "lights": [], "night_lights": [], "speakers": [],
}


def load() -> dict:
    path = Path(os.environ.get("OPTIONS_FILE", "/data/options.json"))
    try:
        given = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        given = {}
    opts = {k: given.get(k) if given.get(k) is not None else v for k, v in DEFAULTS.items()}
    # Calendars that share a name (say, two pets) act as one person: same color, one filter button.
    colors: dict[str, str] = {}
    for cal in opts["calendars"]:
        name = cal["name"]
        if name not in colors:
            colors[name] = cal.get("color") or COLORS[len(colors) % len(COLORS)]
        cal["color"] = colors[name]
    for kid in opts["kids"]:
        kid["color"] = kid.get("color") or colors.get(kid["name"]) or COLORS[0]
    return opts


def kitchen_list_url(opts: dict) -> str:
    """Kitchen List comes from the same repository, so its address differs from ours only in the last part:
    this container is <repo id>-family-panel, Kitchen List is <repo id>-kitchen-list."""
    if opts["kitchen_list_url"]:
        return opts["kitchen_list_url"].rstrip("/")
    host = os.environ.get("HOSTNAME", "")
    return f"http://{host.removesuffix('-family-panel')}-kitchen-list:8099" if host.endswith("-family-panel") else ""

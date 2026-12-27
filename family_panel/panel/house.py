"""The 3D house: a floor plan, and where each device is on it. Both stay in the app's data folder, never in the code."""
from __future__ import annotations

import json
import logging
import os
import re
import time
import uuid
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, Field

from .photos import smaller

log = logging.getLogger("family.house")

Number = Annotated[float, Field(ge=-1e5, le=1e5, allow_inf_nan=False)]
Point = Annotated[list[Number], Field(min_length=2, max_length=2)]
Ring = Annotated[list[Point], Field(min_length=3, max_length=2000)]
Kind = Literal["light", "plug", "fan", "speaker", "temperature", "thermostat", "camera"]
SWITCHED = ("light", "switch", "fan")  # what a tap may turn on and off
SETTLES = 12 * 3600  # seconds until the rooms show what turning a vent did


class Shape(BaseModel):
    outer: Ring
    holes: list[Ring] = Field(default=[], max_length=200)


class Room(Shape):
    name: str = Field(max_length=60)
    label: Point


class Opening(BaseModel):
    kind: Literal["window", "glass", "door", "garage", "open"]
    box: Annotated[list[Number], Field(min_length=4, max_length=4)]


class Thing(BaseModel):
    kind: str = Field(max_length=30)
    box: Annotated[list[Number], Field(min_length=4, max_length=4)]
    height: float = Field(gt=0, le=200)


class Floor(BaseModel):
    id: str = Field(pattern=r"^[a-z0-9_-]{1,30}$")
    name: str = Field(min_length=1, max_length=40)
    height: float = Field(gt=0, le=400)
    walls: list[Shape] = Field(max_length=500)
    openings: list[Opening] = Field(default=[], max_length=500)
    rooms: list[Room] = Field(max_length=200)
    things: list[Thing] = Field(default=[], max_length=500)


class Model(BaseModel):
    """Lengths are in inches, x to the right and y toward the back."""
    unit: Literal["inch"]
    floors: list[Floor] = Field(min_length=1, max_length=6)


def kind_of(entity: str, attrs: dict) -> str | None:
    """What a Home Assistant entity would be on the plan, or None if it can't go there."""
    domain = entity.split(".")[0]
    if domain == "sensor":
        return "temperature" if attrs.get("device_class") == "temperature" or attrs.get("unit_of_measurement") in ("°F", "°C") else None
    if domain == "switch":
        return "light" if re.search(r"light|lamp|gazebo|lantern", f"{entity} {attrs.get('friendly_name') or ''}", re.I) else "plug"
    return {"light": "light", "fan": "fan", "media_player": "speaker", "climate": "thermostat", "camera": "camera"}.get(domain)


class House:
    def __init__(self):
        folder = Path(os.environ.get("DATA_DIR", "/data"))
        self.model_file, self.marks_file = folder / "house.json", folder / "house-marks.json"
        self.rev = int(self.model_file.stat().st_mtime * 1000) if self.model_file.exists() else 0
        self.front_file = folder / "house-front.json"  # compass degrees the front door faces, for the wind
        try:
            self.front = int(json.loads(self.front_file.read_text(encoding="utf-8")))
        except (OSError, ValueError, TypeError):
            self.front = None
        self.vents_file = folder / "house-vents.json"
        self.vents: dict = {"vents": [], "dampers": [], "tons": 3, "furnace": None, "ducts": []}
        try:
            self.vents |= json.loads(self.vents_file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            pass
        except (OSError, ValueError, TypeError) as exc:
            log.error("Couldn't read the vents (%s). Keeping them as house-vents.bad.", exc)
            try:
                self.vents_file.replace(self.vents_file.with_suffix(".bad"))
            except OSError:
                pass
        self.windows_file = folder / "house-windows.json"
        self.windows: dict = {"glass": None, "seal": None, "rooms": {}}  # None until somebody says
        try:
            self.windows |= json.loads(self.windows_file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            pass
        except (OSError, ValueError, TypeError) as exc:
            log.error("Couldn't read the kinds of window (%s). Set them again in the 3D house.", exc)
        self.doors_file = folder / "house-doors.json"
        self.doors: dict[str, dict] = {}  # "floor:x,y" of a door inside to how it's left by day and by night
        try:
            self.doors = dict(json.loads(self.doors_file.read_text(encoding="utf-8")))
        except FileNotFoundError:
            pass
        except (OSError, ValueError, TypeError) as exc:
            log.error("Couldn't read how the doors are left (%s). Set them again in the 3D house.", exc)
        # A picture of the property from above, and two spots in it that are known on the plan.
        self.yard_file, self.yard_info = folder / "house-yard.jpg", folder / "house-yard.json"
        self.yard: dict | None = None
        try:
            if self.yard_file.exists():
                self.yard = json.loads(self.yard_info.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            log.error("Couldn't read the yard picture (%s). Add it again.", exc)
        self.lot_file = folder / "house-lot.json"  # corners of the property line
        try:
            self.lot = json.loads(self.lot_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.lot = None
        self.marks: list[dict] = []
        try:
            self.marks = json.loads(self.marks_file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            pass
        except (OSError, ValueError) as exc:
            log.error("Couldn't read where the devices are (%s). Keeping that as house-marks.bad.", exc)
            try:
                self.marks_file.replace(self.marks_file.with_suffix(".bad"))
            except OSError:
                pass

    @staticmethod
    def _write(file: Path, text: str) -> None:
        part = file.with_suffix(".part")
        part.write_text(text, encoding="utf-8")
        part.replace(file)

    def set_model(self, model: Model) -> None:
        self._write(self.model_file, model.model_dump_json())
        self.rev = max(self.rev + 1, int(time.time() * 1000))

    def set_front(self, degrees: int) -> None:
        self._write(self.front_file, json.dumps(degrees))
        self.front = degrees

    def set_windows(self, room: str | None, kind: dict | None) -> None:
        """For the whole house, or for one room ("floor:name") that differs. None puts a room back to the house's kind."""
        rooms = {k: v for k, v in self.windows["rooms"].items() if k != room}
        if room:
            self.windows["rooms"] = rooms | ({room: kind} if kind else {})
        elif kind:
            self.windows |= kind
        self._write(self.windows_file, json.dumps(self.windows, indent=1))

    def set_doors(self, doors: dict[str, dict]) -> None:
        self._write(self.doors_file, json.dumps(doors, indent=1))
        self.doors = doors

    def save_vents(self) -> None:
        used = {v["damper"] for v in self.vents["vents"]}
        self.vents["dampers"] = [d for d in self.vents["dampers"] if d["id"] in used]  # a damper goes with its last vent
        self._write(self.vents_file, json.dumps(self.vents, indent=1))

    def find_damper(self, damper_id: str) -> dict | None:
        return next((d for d in self.vents["dampers"] if d["id"] == damper_id), None)

    def put_vent(self, vent: dict | None, new: dict) -> dict:
        """Adds a vent, or changes one. new_damper names a damper to make for it."""
        name = new.pop("new_damper")
        if name:
            new["damper"] = uuid.uuid4().hex[:12]
            self.vents["dampers"].append({"id": new["damper"], "name": name, "open": 100})
        if vent is None or new["fpm"] != vent["fpm"] or new["damper"] != vent["damper"]:
            damper = self.find_damper(new["damper"]) if new["damper"] else None
            new["fpm_at"] = damper["open"] if damper else 100  # a reading only means something with where the damper was
            new["shutter_at"] = 100 if new["shutter"] is None else new["shutter"]
        if vent is None:
            vent = {"id": uuid.uuid4().hex[:12]}
            self.vents["vents"].append(vent)
        vent.update(new)
        self.save_vents()
        return vent

    def settling(self) -> dict | None:
        """Where the dampers and shutters were before they were last turned, while the rooms haven't caught up yet."""
        turned = self.vents.get("turned")
        return turned["was"] if turned and time.time() - turned["at"] < SETTLES else None

    def turning(self) -> None:
        """Call before noting a turn. Several in a row count as one."""
        was = self.settling() or {d["id"]: d["open"] for d in self.vents["dampers"]} | {f"shutter {v['id']}": v["shutter"] for v in self.vents["vents"] if v.get("shutter") is not None}
        self.vents["turned"] = {"at": int(time.time()), "was": was}

    def set_shutters(self, positions: dict[str, int | None]) -> None:
        for vent in self.vents["vents"]:
            if vent["id"] in positions:
                vent["shutter"] = positions[vent["id"]]
        self.save_vents()

    def set_yard(self, data: bytes) -> dict:
        """Keeps a smaller copy. It isn't shown until place_yard says where it goes."""
        img, icc = smaller(data)
        part = self.yard_file.with_suffix(".part")
        img.save(part, "JPEG", quality=85, icc_profile=icc)
        part.replace(self.yard_file)
        self.yard = {"rev": int(time.time() * 1000), "ratio": img.width / img.height, "at": None, "to": None}
        self._write(self.yard_info, json.dumps(self.yard))
        return self.yard

    def place_yard(self, at: list, to: list) -> None:
        self.yard |= {"at": at, "to": to}
        self._write(self.yard_info, json.dumps(self.yard))

    def remove_yard(self) -> None:
        for file in (self.yard_file, self.yard_info):
            file.unlink(missing_ok=True)
        self.yard = None

    def set_lot(self, points: list | None) -> None:
        self._write(self.lot_file, json.dumps(points))
        self.lot = points

    def put_duct(self, duct: dict | None, new: dict) -> dict:
        if duct is None:
            duct = {"id": uuid.uuid4().hex[:12]}
            self.vents["ducts"].append(duct)
        duct.update(new)
        self.save_vents()
        return duct

    def save(self) -> None:
        self._write(self.marks_file, json.dumps(self.marks, indent=1))

    def find(self, mark_id: str) -> dict | None:
        return next((m for m in self.marks if m["id"] == mark_id), None)

    def add(self, mark: dict) -> dict:
        self.marks.append({"id": uuid.uuid4().hex[:12], **mark})
        self.save()
        return self.marks[-1]

    def entities(self, *domains: str) -> set[str]:
        return {m["entity"] for m in self.marks if not domains or m["entity"].split(".")[0] in domains}

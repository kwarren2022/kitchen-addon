"""The slideshow's photos: added from a phone, kept as smaller copies in the app's own data folder."""
from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import re
import time
from datetime import date, datetime, timedelta
from pathlib import Path

from PIL import Image, ImageChops, ImageOps, ImageStat

from . import places

log = logging.getLogger(__name__)
FOLDER = Path(os.environ.get("DATA_DIR", "/data")) / "slideshow"
LONG_EDGE, TILE = 2048, 240
MOST, MAX_BYTES = 1000, 25 * 1024 * 1024
NAME = re.compile(r"\d{13}-[0-9a-f]{16}")  # when it was added, and what's in it


class NotAPhoto(ValueError):
    pass


def smaller(data: bytes) -> tuple[Image.Image, bytes | None]:
    """The picture the right way up, at most LONG_EDGE long, and its color profile. Nothing else in the file is kept."""
    try:
        img = Image.open(io.BytesIO(data))
        icc = img.info.get("icc_profile")
        img.draft("RGB", (LONG_EDGE, LONG_EDGE))
        img = ImageOps.exif_transpose(img).convert("RGB")
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as exc:
        raise NotAPhoto from exc
    img.thumbnail((LONG_EDGE, LONG_EDGE))
    img.info.clear()
    return img, icc


def details(exif: Image.Exif) -> dict[str, str]:
    """The day a photo was taken and the town it was in, as far as it says. The exact spot isn't kept."""
    out = {}
    try:
        when = exif.get_ifd(0x8769)
        y, m, d = re.match(r"(\d{4})[:-](\d\d)[:-](\d\d)", str(when.get(0x9003) or when.get(0x9004))).groups()
        day = date(int(y), int(m), int(d))
        if date(1900, 1, 1) <= day <= date.today() + timedelta(days=1):
            out["taken"] = day.isoformat()
    except Exception:  # noqa: BLE001  cameras and apps write all sorts of things here, and a photo is still a photo without them
        pass
    try:
        gps = exif.get_ifd(0x8825)
        lat, lon = (sum(float(v) / 60 ** i for i, v in enumerate(gps[n])) * (-1 if str(gps[n - 1])[:1] in ("S", "W") else 1) for n in (2, 4))
        town = places.town(lat, lon)
        if town:
            out["place"] = town
        if "taken" not in out:  # the satellites' own clock is in London time, so shift it to about the time there
            y, m, d = re.match(r"(\d{4})[:-](\d\d)[:-](\d\d)", str(gps[29])).groups()
            there = datetime(int(y), int(m), int(d), *(int(v) for v in gps[7])) + timedelta(hours=lon / 15)
            if date(1980, 1, 1) <= there.date() <= date.today() + timedelta(days=1):
                out["taken"] = there.date().isoformat()
    except Exception:  # noqa: BLE001
        pass
    return out


def tiny(tile: Image.Image) -> Image.Image:
    return tile.convert("RGB").resize((24, 24), Image.Resampling.BOX)


def look(tile: Path) -> Image.Image | None:
    """A tiny copy, for telling whether two files are the same picture."""
    try:
        with Image.open(tile) as img:
            return tiny(img)
    except (OSError, ValueError):
        return None


def same(a: Image.Image, b: Image.Image) -> bool:
    """The same picture saved another way differs by under 1 on average and 6 at most (of 255). Photos taken
    seconds apart start around 2 and 17, so those still count as different."""
    diff = ImageChops.difference(a, b)
    return max(high for _, high in diff.getextrema()) <= 10 and sum(ImageStat.Stat(diff).mean) / 3 <= 1.5


class Photos:
    def __init__(self):
        self.looks: dict[str, Image.Image | None] = {}  # filled in when the first photo is added
        self.ids = sorted(p.stem for p in FOLDER.glob("*.jpg") if NAME.fullmatch(p.stem))
        self.tall = {i for i in self.ids if self._is_tall(FOLDER / f"{i}.jpg")}
        self.about = self._read_about()
        self.rev = int(time.time() * 1000)

    def _read_about(self) -> dict[str, dict[str, str]]:
        try:
            saved = json.loads((FOLDER / "about.json").read_text("utf-8"))
            return {i: {k: str(v) for k, v in saved[i].items() if k in ("taken", "place")} for i in self.ids if i in saved}
        except (OSError, ValueError, AttributeError, TypeError):
            return {}

    def _write_about(self) -> None:
        part = FOLDER / "about.part"
        try:
            part.write_text(json.dumps(self.about), "utf-8")
            part.replace(FOLDER / "about.json")
        except OSError as exc:  # the photos matter more than their captions
            log.warning("Couldn't save the photos' dates and places: %s", exc)

    def _fill(self, photo_id: str, facts: dict[str, str]) -> bool:
        """Adds what wasn't known about a photo. True if that was anything."""
        had = self.about.get(photo_id, {})
        if not facts.keys() - had.keys():
            return False
        self.about[photo_id] = facts | had
        self._write_about()
        self.rev += 1
        return True

    @staticmethod
    def _is_tall(path: Path) -> bool:
        try:
            with Image.open(path) as img:  # reads only the start of the file
                return img.height > img.width * 1.1
        except (OSError, ValueError):
            return False

    def path(self, photo_id: str, tile: bool = False) -> Path | None:
        if photo_id not in self.ids:
            return None
        return FOLDER / f"{photo_id}.{'webp' if tile else 'jpg'}"

    def _twin(self, tile: Image.Image) -> str | None:
        """The photo in the slideshow that is this same picture."""
        for i in self.ids:
            if i not in self.looks:
                self.looks[i] = look(FOLDER / f"{i}.webp")
        new = tiny(tile)
        return next((i for i, old in self.looks.items() if old and same(new, old)), None)

    def add(self, data: bytes, exif: bytes = b"", only_fill: bool = False) -> tuple[str, dict[str, str]]:
        """"new", or when the slideshow already has it, even from another phone or in another size: "filled" if this copy
        says when or where it was taken and that wasn't known yet, otherwise "had". exif is the photo's own details, for a copy
        that was made smaller without them. The saved copy holds none. With only_fill, a photo it doesn't have is "unknown"
        and isn't added; a very small copy is enough to tell. Also returns what is now known about the photo."""
        digest = hashlib.sha256(data).hexdigest()[:16]
        facts = self._facts(data, exif)
        for i in self.ids:
            if i.endswith(digest):
                return "filled" if self._fill(i, facts) else "had", self.about.get(i, {})
        img, icc = smaller(data)
        square = ImageOps.fit(img, (TILE, TILE))
        twin = self._twin(square)
        if twin:
            return "filled" if self._fill(twin, facts) else "had", self.about.get(twin, {})
        if only_fill:
            return "unknown", {}
        photo_id = f"{int(time.time() * 1000):013d}-{digest}"
        FOLDER.mkdir(parents=True, exist_ok=True)
        tile = FOLDER / f"{photo_id}.webp"
        part = FOLDER / f"{photo_id}.part"
        try:
            square.save(tile, "WEBP", quality=78, icc_profile=icc)
            img.save(part, "JPEG", quality=85, icc_profile=icc)
            part.replace(FOLDER / f"{photo_id}.jpg")  # only whole photos ever count
        except OSError:
            for f in (part, tile):
                f.unlink(missing_ok=True)
            raise
        self.ids = sorted([*self.ids, photo_id])
        self.looks[photo_id] = look(tile)
        if img.height > img.width * 1.1:
            self.tall.add(photo_id)
        if not self._fill(photo_id, facts):
            self.rev += 1
        return "new", self.about.get(photo_id, {})

    @staticmethod
    def _facts(data: bytes, exif: bytes) -> dict[str, str]:
        try:
            if exif:
                sent = Image.Exif()
                sent.load(exif)
                return details(sent)
            with Image.open(io.BytesIO(data)) as img:
                return details(img.getexif())
        except Exception:  # noqa: BLE001  whether it's a photo at all is checked when it's opened for real
            return {}

    def remove(self, ids: set[str]) -> int:
        gone = [i for i in self.ids if i in ids]
        for i in gone:
            self.looks.pop(i, None)
            self.about.pop(i, None)
            for kind in ("jpg", "webp"):
                (FOLDER / f"{i}.{kind}").unlink(missing_ok=True)
        self.ids = [i for i in self.ids if i not in ids]
        self.tall -= ids
        self._write_about()
        self.rev += 1
        return len(gone)

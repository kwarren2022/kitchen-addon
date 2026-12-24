"""The slideshow's photos: added from a phone, kept as smaller copies in the app's own data folder."""
from __future__ import annotations

import hashlib
import io
import os
import re
import time
from pathlib import Path

from PIL import Image, ImageOps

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


class Photos:
    def __init__(self):
        self.ids = sorted(p.stem for p in FOLDER.glob("*.jpg") if NAME.fullmatch(p.stem))
        self.tall = {i for i in self.ids if self._is_tall(FOLDER / f"{i}.jpg")}
        self.rev = int(time.time() * 1000)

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

    def add(self, data: bytes) -> bool:
        """False when the slideshow already has it. Saving a fresh copy also drops where the photo was taken."""
        digest = hashlib.sha256(data).hexdigest()[:16]
        if any(i.endswith(digest) for i in self.ids):
            return False
        img, icc = smaller(data)
        photo_id = f"{int(time.time() * 1000):013d}-{digest}"
        FOLDER.mkdir(parents=True, exist_ok=True)
        ImageOps.fit(img, (TILE, TILE)).save(FOLDER / f"{photo_id}.webp", "WEBP", quality=78, icc_profile=icc)
        part = FOLDER / f"{photo_id}.part"
        try:
            img.save(part, "JPEG", quality=85, icc_profile=icc)
            part.replace(FOLDER / f"{photo_id}.jpg")  # only whole photos ever count
        except OSError:
            for f in (part, FOLDER / f"{photo_id}.webp"):
                f.unlink(missing_ok=True)
            raise
        self.ids = sorted([*self.ids, photo_id])
        if img.height > img.width * 1.1:
            self.tall.add(photo_id)
        self.rev += 1
        return True

    def remove(self, ids: set[str]) -> int:
        gone = [i for i in self.ids if i in ids]
        for i in gone:
            for kind in ("jpg", "webp"):
                (FOLDER / f"{i}.{kind}").unlink(missing_ok=True)
        self.ids = [i for i in self.ids if i not in ids]
        self.tall -= ids
        self.rev += 1
        return len(gone)

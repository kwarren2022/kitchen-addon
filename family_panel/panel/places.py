"""Names the town for a spot on the map, from a list that comes with the app, so nobody is asked where a photo was taken.

US towns have their real outlines (Census Bureau). Elsewhere it's the nearest town of 15,000 or more (GeoNames, CC BY 4.0).
"""
from __future__ import annotations

import gzip
import math
from functools import lru_cache
from pathlib import Path

NEAR, FAR = 15, 80  # km past the edge of town: "Near ..." from here, and no name at all from there


@lru_cache(maxsize=1)
def towns() -> dict[tuple[int, int], list[str]]:
    """The list's lines, by the whole degree each town's middle is in."""
    by: dict[tuple[int, int], list[str]] = {}
    for line in gzip.decompress((Path(__file__).parent / "places.tsv.gz").read_bytes()).decode().split("\n"):
        _, lat, lon, _ = line.split("\t", 3)
        by.setdefault((math.floor(float(lat)), math.floor(float(lon))), []).append(line)
    return by


def outline(text: str) -> list[tuple[float, float]]:
    points, values, value, shift = [], [], 0, 0
    for c in text.encode():
        value |= (c - 63 & 31) << shift
        shift += 5
        if c < 95:
            values.append(~(value >> 1) if value & 1 else value >> 1)
            value = shift = 0
    lat = lon = 0
    for a, b in zip(values[::2], values[1::2]):
        lat, lon = lat + a, lon + b
        points.append((lat / 1e4, lon / 1e4))
    return points


def inside(rings: str, lat: float, lon: float) -> bool:
    odd = False
    for ring in rings.split(" "):
        points = outline(ring)
        for (a, b), (c, d) in zip(points, points[1:]):
            if (a > lat) != (c > lat) and lon < (d - b) * (lat - a) / (c - a) + b:
                odd = not odd
    return odd


def town(lat: float, lon: float) -> str | None:
    if not (-90 <= lat <= 90 and -180 <= lon <= 180) or abs(lat) < 0.01 and abs(lon) < 0.01:  # cameras write 0, 0 for "don't know"
        return None
    wide = math.cos(math.radians(lat))
    reach = min(4, math.ceil(1 / max(wide, 0.25)))
    here, nearest = [], (float(FAR), "")
    for y in range(math.floor(lat) - 1, math.floor(lat) + 2):
        for x in range(math.floor(lon) - reach, math.floor(lon) + reach + 1):
            for line in towns().get((y, (x + 180) % 360 - 180), ()):
                name, a, b, size, edge, rings = line.split("\t")
                far = math.hypot(float(a) - lat, ((float(b) - lon + 180) % 360 - 180) * wide) * 111.2
                if rings and far <= float(edge) and inside(rings, lat, lon):
                    here.append((float(size), name))
                nearest = min(nearest, (far - float(size), name))
    if here:
        return min(here)[1]
    far, name = nearest
    return f"Near {name}" if name and far > NEAR else name or None

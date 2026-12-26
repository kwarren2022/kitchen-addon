"""Builds family_panel/panel/places.tsv.gz, which names the town a photo was taken in without asking anyone online.

  python tools/make_places.py <folder>   where the folder holds
    us.zip      https://www2.census.gov/geo/tiger/GENZ2025/shp/cb_2025_us_place_500k.zip   (public domain)
    world.zip   https://download.geonames.org/export/dump/cities15000.zip                  (GeoNames, CC BY 4.0)
    countryInfo.txt  https://download.geonames.org/export/dump/countryInfo.txt
Each line: name, middle (lat, lon), size in km as if round, farthest edge in km, outline (US only, 1e-4 degrees, polyline coded).
"""
import gzip
import math
import re
import struct
import sys
import zipfile
from pathlib import Path

EASE = 0.0015  # how far, in degrees, an outline may move to save points: about 160 m
MERGED = re.compile(r"( city)?( \(balance\))$|( (metropolitan|metro|unified|consolidated) government)( \(balance\))?$")
SHORT = {"Nashville-Davidson": "Nashville", "Louisville/Jefferson County": "Louisville", "Lexington-Fayette": "Lexington",
         "Athens-Clarke County": "Athens", "Augusta-Richmond County": "Augusta", "Macon-Bibb County": "Macon", "Urban Honolulu": "Honolulu"}


def records(b):
    n, head, size = struct.unpack("<IHH", b[4:12])
    fields, p = [], 32
    while b[p] != 13:
        fields.append((b[p:p + 11].split(b"\0")[0].decode(), b[p + 16]))
        p += 32
    for i in range(n):
        o, row = head + i * size + 1, {}
        for name, width in fields:
            row[name] = b[o:o + width].decode("utf-8", "replace").strip()
            o += width
        yield row


def shapes(b):
    p = 100
    while p < len(b):
        q, rings = p + 8, []
        if struct.unpack("<i", b[q:q + 4])[0] == 5:
            parts, total = struct.unpack("<ii", b[q + 36:q + 44])
            at = [*struct.unpack(f"<{parts}i", b[q + 44:q + 44 + 4 * parts]), total]
            xy = struct.unpack(f"<{2 * total}d", b[q + 44 + 4 * parts:q + 44 + 4 * parts + 16 * total])
            rings = [list(zip(xy[2 * a + 1:2 * c:2], xy[2 * a:2 * c:2])) for a, c in zip(at, at[1:])]
        yield rings
        p = q + struct.unpack(">I", b[p + 4:p + 8])[0] * 2


def simpler(ring):
    half, end = len(ring) // 2, len(ring) - 1
    keep, todo = {0, half, end}, [(0, half), (half, end)]
    while todo:
        a, b = todo.pop()
        (y, x), (v, u) = ring[a], ring[b]
        dy, dx = v - y, u - x
        long = math.hypot(dx, dy) or 1e-12
        far, at = max(((abs(dx * (ring[i][0] - y) - dy * (ring[i][1] - x)) / long, i) for i in range(a + 1, b)), default=(0, 0))
        if far > EASE:
            keep.add(at)
            todo += [(a, at), (at, b)]
    return [ring[i] for i in sorted(keep)]


def coded(ring):
    out, last = [], (0, 0)
    for point in ring:
        now = tuple(round(v * 1e4) for v in point)
        for v in (now[0] - last[0], now[1] - last[1]):
            v = ~(v << 1) if v < 0 else v << 1
            while v >= 32:
                out.append(chr((32 | v & 31) + 63))
                v >>= 5
            out.append(chr(v + 63))
        last = now
    return "".join(out)


def km(a, b):
    return math.hypot((a[0] - b[0]) * 111.2, (a[1] - b[1]) * 111.2 * math.cos(math.radians(a[0])))


def main(folder):
    us, lines = zipfile.ZipFile(folder / "us.zip"), []

    def part(end):
        return us.read(next(n for n in us.namelist() if n.endswith(end)))

    for row, rings in zip(records(part(".dbf")), shapes(part(".shp"))):
        if not rings:
            continue
        points = [p for r in rings for p in r]
        mid = tuple((min(p[i] for p in points) + max(p[i] for p in points)) / 2 for i in (0, 1))
        name = MERGED.sub("", row["NAME"])
        size = max(0.5, math.sqrt(int(row["ALAND"]) / math.pi) / 1000)
        outline = " ".join(coded(simpler(r)) for r in rings if len(r) > 3)
        lines.append(f"{SHORT.get(name, name)}, {row['STUSPS']}\t{mid[0]:.4f}\t{mid[1]:.4f}\t{size:.1f}\t{max(km(mid, p) for p in points) + .2:.1f}\t{outline}")
    countries = {c[0]: c[4] for c in (x.split("\t") for x in (folder / "countryInfo.txt").read_text("utf-8").splitlines() if x[:1] != "#")}
    for c in (x.split("\t") for x in zipfile.ZipFile(folder / "world.zip").read("cities15000.txt").decode("utf-8").splitlines()):
        if c[8] in ("US", "PR") or c[7] in ("PPLX", "PPLH", "PPLQ", "PPLW"):  # parts of a town, and places nobody lives in now
            continue
        size = max(1.5, 0.012 * math.sqrt(int(c[14] or 0)))
        lines.append(f"{c[1]}, {countries[c[8]]}\t{float(c[4]):.4f}\t{float(c[5]):.4f}\t{size:.1f}\t0\t")
    out = Path(__file__).parents[1] / "family_panel/panel/places.tsv.gz"
    out.write_bytes(gzip.compress("\n".join(sorted(lines)).encode(), 9, mtime=0))
    print(len(lines), "places,", out.stat().st_size, "bytes")


if __name__ == "__main__":
    main(Path(sys.argv[1]))

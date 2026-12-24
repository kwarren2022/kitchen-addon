"""Reads events out of a calendar PDF, such as the month a school sends home.

Two layouts: a month grid (days of the week across the top, a box for each day) and a plain list of dates.
It works from the text in the PDF and where that text sits, so a scan or photo has nothing to read. The result
is a draft: somebody checks it on screen before anything reaches a calendar.
"""
from __future__ import annotations

import base64
import calendar
import io
import re
import threading
from collections import defaultdict
from dataclasses import dataclass
from datetime import date

MAX_PDF = 25 * 1024 * 1024
MAX_PAGES = 24
MOST_EVENTS = 300
_pdfium = threading.Lock()  # PDFium can only do one thing at a time

DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
MONTHS = [m.lower() for m in calendar.month_name]
DASH = "\\-\u2010\u2011\u2012\u2013\u2014"  # written so it can go inside [ ] in a pattern


class CantRead(Exception):
    """The message is for the person importing."""


@dataclass
class Word:
    text: str
    x0: float
    y0: float
    x1: float
    y1: float

    @property
    def x(self) -> float:
        return (self.x0 + self.x1) / 2

    @property
    def y(self) -> float:
        return (self.y0 + self.y1) / 2

    @property
    def size(self) -> float:
        return self.y1 - self.y0


@dataclass
class Page:
    words: list[Word]
    across: list[tuple[float, float, float]]  # ruled lines: y, from x, to x
    down: list[tuple[float, float, float]]    # x, from y, to y
    width: float


# ---- getting words and ruled lines off the page ----------------------------------------------

def _load(page) -> Page:
    import pypdfium2.raw as raw

    wide, tall = page.get_size()
    turn = page.get_rotation()
    left, bottom, right, top = page.get_mediabox()

    def place(x0, y0, x1, y1):  # the way it looks on screen, for pages stored sideways
        if turn == 90:
            x0, y0, x1, y1 = y0 - bottom, right - x1, y1 - bottom, right - x0
        elif turn == 180:
            x0, y0, x1, y1 = right - x1, top - y1, right - x0, top - y0
        elif turn == 270:
            x0, y0, x1, y1 = top - y1, x0 - left, top - y0, x1 - left
        return x0, y0, x1, y1

    text, words, chars = page.get_textpage(), [], []

    def finish():
        if chars:
            word = Word("".join(c[0] for c in chars), min(c[1] for c in chars), min(c[2] for c in chars),
                        max(c[3] for c in chars), max(c[4] for c in chars))
            # Some programs fake bold by printing the same word twice.
            if not any(w.text == word.text and abs(w.x0 - word.x0) < 2 and abs(w.y0 - word.y0) < 2 for w in words[-40:]):
                words.append(word)
            chars.clear()

    for i in range(min(text.count_chars(), 60000)):
        code = raw.FPDFText_GetUnicode(text.raw, i)
        char = "-" if code in (0x02, 0xFFFE) else chr(code)  # PDFium's marks for a hyphen at the end of a line
        if char.isspace() or code < 32 and char != "-":
            finish()
            continue
        x0, y0, x1, y1 = place(*text.get_charbox(i, loose=True))
        if chars:
            _, _, py0, px1, py1 = chars[-1]
            size = max(py1 - py0, 1)
            if abs(y0 - py0) > size * 0.5 or x0 - px1 > size * 0.6 or x0 < px1 - size * 2:
                finish()
        chars.append((char, x0, y0, x1, y1))
    finish()

    across, down = [], []

    def ruled(x0, y0, x1, y1):
        if x1 - x0 <= 4 and y1 - y0 >= 15:
            down.append(((x0 + x1) / 2, y0, y1))
        elif y1 - y0 <= 4 and x1 - x0 >= 15:
            across.append(((y0 + y1) / 2, x0, x1))
        elif x1 - x0 > 15 and y1 - y0 > 15:
            down.extend([(x0, y0, y1), (x1, y0, y1)])
            across.extend([(y0, x0, x1), (y1, x0, x1)])

    for obj in page.get_objects(filter=[raw.FPDF_PAGEOBJ_PATH], max_depth=1):
        try:
            ruled(*place(*obj.get_bounds()))
        except Exception:  # noqa: BLE001, S112 - a drawing PDFium can't measure is only decoration
            continue
    return Page(words, across, down, tall if turn in (90, 270) and wide < tall else wide)


def _picture(page) -> str:
    """The page itself, so whoever checks the events can compare."""
    wide, _ = page.get_size()
    img = page.render(scale=min(1400 / max(wide, 1), 4)).to_pil().convert("RGB")
    img.thumbnail((1400, 1800))
    out = io.BytesIO()
    img.save(out, "JPEG", quality=72)
    return "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode()


# ---- lines of text ---------------------------------------------------------------------------

def _rows(words: list[Word]) -> list[list[Word]]:
    """Words that sit side by side, top row first."""
    rows: list[list[Word]] = []
    for w in sorted(words, key=lambda w: -w.y):
        row = next((r for r in rows[-3:] if abs(r[0].y - w.y) < min(r[0].size, w.size) * 0.5), None)
        if row:
            row.append(w)
        else:
            rows.append([w])
    return [sorted(r, key=lambda w: w.x0) for r in rows]


def _join(lines: list[str]) -> str:
    out = ""
    for line in lines:
        if out and out[-1] in DASH and out[-2:-1].strip():
            # "commu-" + "nity" is one word; "Pajama Day-" + "Welcome Back!" is two halves.
            out = out[:-1] + line if line[:1].islower() else f"{out[:-1]} \u2013 {line}"
        else:
            out = f"{out} {line}" if out else line
    return re.sub(r"\s+", " ", out).strip()


# ---- turning the words in a box into events --------------------------------------------------

_CLOCK = r"(\d{1,2})(?::([0-5]\d))?\s*([ap])?\.?(?:m\b\.?)?"
_TIME = re.compile(rf"(?<![\d/$#]){_CLOCK}(?:\s*(?:[{DASH}]|to)\s*{_CLOCK})?(?![\d/%:])", re.I)
_BULLET = re.compile(r"^\s*[\u2022\u25cf\u25e6\u25aa\u2023\u00b7*]\s*")


def _time(text: str, only_first: bool = False) -> tuple[str | None, str | None, str]:
    """The start, the end, and the words left once they're taken out."""
    for m in _TIME.finditer(text):
        h1, m1, half1, h2, m2, half2 = m.groups()
        if not (m1 or half1 or half2):  # just a number, as in "Grade 5"
            continue
        if only_first and m.start() > 2:
            break
        half1 = half1 or (half2 if h2 and half2 and (int(h1) % 12 <= int(h2) % 12) else None)
        start = _clock(h1, m1, half1)
        end = _clock(h2, m2, half2, after=start) if h2 and start else None
        if not start:
            continue
        before = re.sub(rf"(?:\bat|\bfrom|@|[{DASH},(])\s*$", "", text[:m.start()].rstrip(), flags=re.I)
        after = re.sub(rf"^[\s{DASH}:,;)]+", "", text[m.end():])
        return start, end, f"{before.strip()} {after}".strip()
    return None, None, text


def _clock(hour: str, minute: str | None, half: str | None, after: str | None = None) -> str | None:
    h = int(hour)
    if h > 23 or h == 0 and half:
        return None
    if half and h <= 12:
        h = h % 12 + (12 if half.lower() == "p" else 0)
    elif not half and h < 7:
        h += 12  # nobody plans a 3:30 in the night
    out = f"{h:02}:{minute or '00'}"
    if after and out <= after and not half and h < 12:
        out = f"{h + 12:02}:{minute or '00'}"
    return out


def _sentence(words: list[str]) -> bool:
    letters = [w for w in words if w[:1].isalpha()]
    return len(letters) >= 3 and sum(w[0].islower() for w in letters) >= len(letters) / 2


def _event(day: date, lines: list[str], last: date | None = None) -> dict | None:
    lines = [x for x in (_BULLET.sub("", line).strip() for line in lines) if x]
    whole = _join(lines)
    start, end, text = _time(whole)
    if not re.search(r"\w", text):
        text = whole if re.search(r"[^\W\d]", whole) else ""
    if not text:
        return None
    title, notes = text, ""
    halves = re.split(rf"\s+[{DASH}]+\s+", text, maxsplit=1)
    if len(halves) == 2 and len(halves[0]) >= 3 and halves[1]:
        title, notes = halves
    elif len(lines) > 1 and not start:
        # A short heading with a sentence under it: "Snowflake Creations / Make coffee filter snowflakes."
        head, rest = lines[0].split(), _join(lines[1:])
        if len(head) > 1 and all(w[0].isupper() for w in head if w[0].isalpha()) and _sentence(rest.split()) and head[-1][-1] not in DASH and ":" not in lines[0]:
            title, notes = lines[0], rest
    if len(title) > 200:
        title, notes = title[:197].rstrip() + "\u2026", f"{title} {notes}".strip()
    return {"day": day.isoformat(), "last_day": last.isoformat() if last and last > day else None, "title": title.strip(),
            "notes": notes[:1].upper() + notes[1:2000], "start": start, "end": end, "lines": lines}


def _box(day: date, words: list[Word]) -> list[dict]:
    """One box often holds several events. A bullet, a time or a clear gap starts the next one."""
    groups: list[list[str]] = []
    rows = _rows(words)
    gaps = [a[0].y - b[0].y for a, b in zip(rows, rows[1:])]
    usual = min(gaps, default=0)
    for i, row in enumerate(rows):
        line = " ".join(w.text for w in row)
        new = i == 0 or bool(_BULLET.match(line)) or _time(line, only_first=True)[0] is not None or gaps[i - 1] > usual * 1.5
        if new:
            groups.append([line])
        else:
            groups[-1].append(line)
    # A time alone on its line belongs with what's under it.
    merged: list[list[str]] = []
    for g in groups:
        if merged and not re.search(r"[^\W\d_]{3}", " ".join(merged[-1])):
            merged[-1] += g
        else:
            merged.append(g)
    return [e for g in merged if (e := _event(day, g))]


# ---- month grids -----------------------------------------------------------------------------

def _weekday(text: str) -> int | None:
    t = text.lower().strip(".,:")
    return next((i for i, d in enumerate(DAYS) if t == d or t in (d[:3], d[:4], d[:5]) or len(t) == 2 and t == d[:2]), None)


def _header(page: Page) -> list[tuple[int, Word]] | None:
    """The row naming the days of the week, left to right."""
    best = None
    for row in _rows(page.words):
        named = [(d, w) for w in row if (d := _weekday(w.text)) is not None]
        if len(named) < 5:
            letters = [w for w in row if len(w.text) == 1]
            order = {"SMTWTFS": [6, 0, 1, 2, 3, 4, 5], "MTWTFSS": [0, 1, 2, 3, 4, 5, 6], "MTWTF": [0, 1, 2, 3, 4]}.get("".join(w.text for w in letters).upper())
            named = list(zip(order, letters)) if order else []
        days = [d for d, _ in named]
        if not 5 <= len(days) <= 7 or any((b - a) % 7 != 1 for a, b in zip(days, days[1:])):
            continue
        spread = named[-1][1].x1 - named[0][1].x0
        if spread > page.width * 0.45 and (not best or spread > best[0]):  # not a tiny calendar in the corner
            best = (spread, named)
    return best and best[1]


def _between(lines: list[tuple[float, float, float]], low: float, high: float) -> float | None:
    """The longest ruled line between two places."""
    length: dict[int, list[float]] = defaultdict(list)
    for at, a, b in lines:
        if low <= at <= high:
            length[round(at / 3)] += [at] * max(1, int(b - a))
    return max(length.values(), key=len)[0] if length else None


def _columns(page: Page, header: list[tuple[int, Word]], numbers: dict[int, Word] | None = None) -> list[tuple[float, float]]:
    """The left and right of each day's column. The numbers, once found, tell how the page is lined up."""
    ws = [w for _, w in header]
    step = (ws[-1].x - ws[0].x) / (len(ws) - 1)
    ruled = [_between(page.down, a.x, b.x) for a, b in zip(ws, ws[1:])]
    if all(r is not None for r in ruled):
        cuts = ruled
    else:
        def uneven(xs):
            return sum(abs(b - a - step) for a, b in zip(xs, xs[1:]))
        shift = sorted(min((n.x0 - w.x0 for w in ws), key=abs) for n in (numbers or {}).values())
        if shift and abs(shift[len(shift) // 2]) < step * 0.1 and uneven([w.x0 for w in ws]) < uneven([w.x for w in ws]) * 0.5:
            # Names and numbers both start at the left of each box.
            cuts = [w.x0 - step * 0.05 for w in ws[1:]]
        else:
            cuts = [(a.x + b.x) / 2 for a, b in zip(ws, ws[1:])]
    edges = [cuts[0] - step * 1.1, *cuts, cuts[-1] + step * 1.1]
    return list(zip(edges, edges[1:]))


_NUMBER = re.compile(r"^(\d{1,2})(?:/(\d{1,2}))?$")


def _numbers(page: Page, year: int, month: int, header: list[tuple[int, Word]], columns) -> tuple[dict[int, Word], int]:
    """Where each day's number is. Only a number under its own day of the week counts, which also proves the month."""
    top, at = header[0][1].y0, {d: c for c, (d, _) in enumerate(header)}
    lead = (date(year, month, 1).weekday() - header[0][0]) % 7
    days = [d for d in range(1, calendar.monthrange(year, month)[1] + 1) if date(year, month, d).weekday() in at]
    found: dict[int, list[Word]] = defaultdict(list)
    for w in page.words:
        m = _NUMBER.match(w.text)
        if m and w.y < top and int(m[1]) in days:
            lo, hi = columns[at[date(year, month, int(m[1])).weekday()]]
            if lo <= w.x <= hi:
                found[int(m[1])].append(w)
    weeks: dict[int, list[int]] = defaultdict(list)
    for d in days:
        weeks[(d - 1 + lead) // 7].append(d)
    picked: dict[int, Word] = {}
    above = top
    for week in sorted(weeks):
        options = [w for d in weeks[week] for w in found[d] if w.y < above]
        if not options:
            continue
        # The row where most of the week's numbers line up; the highest one if several do.
        row = max(options, key=lambda o: (len({d for d in weeks[week] for w in found[d] if abs(w.y - o.y) < o.size * 0.6}), o.size, o.y))
        for d in weeks[week]:
            near = [w for w in found[d] if abs(w.y - row.y) < row.size * 0.6]
            if near:
                picked[d] = max(near, key=lambda w: w.size)
        above = row.y0
    return picked, len(days)


def _month_choices(page: Page, name: str, today: date) -> list[list[tuple[int, int]]]:
    """Months this page could be: with a year it names, then, only if none of those fit, with a year close to now."""
    sized: dict[int, float] = {}
    for w in page.words:
        t = w.text.lower().strip(".,:")
        for i in range(1, 13):
            if t == MONTHS[i] or t == MONTHS[i][:3]:
                sized[i] = max(sized.get(i, 0), w.size)
    # File names such as January2027Calendar.pdf.
    in_name = [i for i in range(1, 13) if MONTHS[i] in name.lower()]
    months = sorted(sized, key=lambda i: -sized[i]) + [i for i in in_name if i not in sized]
    years = [int(y) for w in sorted(page.words, key=lambda w: -w.size) for y in re.findall(r"\b20\d\d\b", w.text)]
    years += [int(y) for y in re.findall(r"20\d\d", name)]
    return [[(y, m) for m in months for y in dict.fromkeys(ys)] for ys in (years, [today.year, today.year + 1, today.year - 1])]


def _grid(page: Page, name: str, today: date, month: str | None) -> dict | None:
    header = _header(page)
    if not header:
        return None
    columns = _columns(page, header)
    best = None
    for choices in [[(int(month[:4]), int(month[5:]))]] if month else _month_choices(page, name, today):
        for y, m in choices:
            numbers, of = _numbers(page, y, m, header, columns)
            if len(numbers) >= of * 0.7 and (not best or len(numbers) > len(best[2]) * 1.1):
                best = (y, m, numbers)
        if best:
            break
    if not best:
        raise CantRead(f"The days in this PDF don't line up with {calendar.month_name[int(month[5:])]} {month[:4]}. Try another month." if month
                       else "This looks like a month calendar, but I can't tell which month it is. Pick the month and try again.")
    year, mon, numbers = best
    columns = _columns(page, header, numbers)

    # One band per week. The number may be at the top, middle or bottom of its box, so ruled lines come first.
    lead = (date(year, mon, 1).weekday() - header[0][0]) % 7
    weeks: dict[int, list[Word]] = defaultdict(list)
    for d, w in numbers.items():
        weeks[(d - 1 + lead) // 7].append(w)
    order = sorted(weeks)
    ys = [sum(w.y for w in weeks[k]) / len(weeks[k]) for k in order]
    tops = [max(w.y1 for w in weeks[k]) for k in order]
    step = (ys[0] - ys[-1]) / (len(ys) - 1) if len(ys) > 1 else ys[0]
    head = header[0][1].y0
    offset = max(0.0, min(head - tops[0], step * 0.6))
    cuts = [_between(page.across, ys[0], head + 2) or min(head, tops[0] + offset)]
    for a, b, t in zip(ys, ys[1:], tops[1:]):
        cuts.append(_between(page.across, b, a) or t + offset)
    cuts.append(_between(page.across, ys[-1] - step, ys[-1]) or cuts[-1] - step)

    boxes: dict[int, list[Word]] = defaultdict(list)
    used, left_over = {id(w) for w in numbers.values()}, []
    for w in page.words:
        if id(w) in used or w.y >= cuts[0] or w.y < cuts[-1]:
            continue
        col = next((c for c, (lo, hi) in enumerate(columns) if lo <= w.x < hi), None)
        band = next((k for k, (hi, lo) in enumerate(zip(cuts, cuts[1:])) if lo <= w.y < hi), None)
        if col is None or band is None:
            continue
        first = order[band] * 7 - lead + 1
        d = first + (header[col][0] - header[0][0]) % 7
        if d in numbers:
            boxes[d].append(w)
        elif not _NUMBER.match(w.text):
            left_over.append(w)
    events = [e for d in sorted(boxes) for e in _box(date(year, mon, d), boxes[d])]
    notes = []
    if left_over:
        notes.append("Not in any day's box: " + _join([" ".join(w.text for w in r) for r in _rows(left_over)])[:300])
    shared = [w.text for w in numbers.values() if "/" in w.text]
    if shared:
        notes.append(f"Two days share a box ({', '.join(shared)}), so check those dates.")
    return {"month": f"{year}-{mon:02}", "events": events, "notes": notes}


# ---- lists of dates --------------------------------------------------------------------------

_M = "|".join(rf"{m[:3]}(?:{m[3:]})?" if m != "september" else "sept?(?:ember)?" for m in MONTHS[1:])
_WD = r"(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?\.?,?\s+)?"
_LISTED = re.compile(
    rf"^{_WD}(?:(?P<m>{_M})\.?\s+(?P<d>\d{{1,2}})(?:st|nd|rd|th)?|(?P<nm>\d{{1,2}})/(?P<nd>\d{{1,2}})(?:/(?P<ny>\d{{4}}|\d\d))?)"
    rf"(?:\s*(?:[{DASH}]|to|through)\s*{_WD}(?:(?P<m2>{_M})\.?\s+|(?P<nm2>\d{{1,2}})/)?(?P<d2>\d{{1,2}})(?:st|nd|rd|th)?(?![\d:]|\s*[ap]\.?m))?"
    rf"(?:,?\s+(?P<y>20\d\d))?\s*[{DASH}:,|.]*\s*(?P<rest>.*)$", re.I)


def _month_no(name: str) -> int:
    return next(i for i in range(1, 13) if MONTHS[i][:3] == name.lower()[:3])


def _listed(pages: list[Page], name: str, today: date) -> list[dict]:
    lines = [" ".join(w.text for w in r) for p in pages for r in _rows(p.words)]
    text = " ".join([name, *lines])
    school = re.search(rf"\b(20\d\d)\s*[{DASH}/]\s*(?:20)?(\d\d)\b", text)
    single = re.search(r"(?<!\d)(20\d\d)(?!\d)", text)

    def when(month: int, day: int, year: str | None) -> date | None:
        if year:
            y = int(year) + (2000 if len(year) == 2 else 0)
        elif school and int(school[2]) == (int(school[1]) + 1) % 100:
            y = int(school[1]) + (month < 7)  # a school year: fall is the first year, spring the second
        elif single:
            y = int(single[1])
        else:
            y = today.year + ((today.month - month) > 3)
        try:
            return date(y, month, day)
        except ValueError:
            return None

    events: list[dict] = []
    waiting: tuple[date, date | None] | None = None
    for line in lines:
        m = _LISTED.match(_BULLET.sub("", line))
        if not m:
            if waiting and (e := _event(waiting[0], [line], waiting[1])):
                events.append(e)
            waiting = None
            continue
        month = _month_no(m["m"]) if m["m"] else int(m["nm"])
        day = when(month, int(m["d"] or m["nd"]), m["y"] or m["ny"])
        if not day:
            continue
        last = None
        if m["d2"]:
            last = when(_month_no(m["m2"]) if m["m2"] else int(m["nm2"] or month), int(m["d2"]), m["y"] or m["ny"])
            if last and last < day:
                last = when(last.month, last.day, str(day.year + 1))
            if last and (last - day).days > 120:
                last = None
        waiting = None
        if m["rest"].strip():
            if e := _event(day, [m["rest"]], last):
                events.append(e)
        else:
            waiting = (day, last)
    return events


def read(data: bytes, name: str = "", today: date | None = None, month: str | None = None) -> dict:
    """{"months", "events", "notes", "pages"}; pages are pictures to compare with."""
    import pypdfium2 as pdfium

    today = today or date.today()
    with _pdfium:
        try:
            pdf = pdfium.PdfDocument(data)
        except pdfium.PdfiumError as exc:
            raise CantRead("That PDF needs a password, or is damaged." if data[:1024].lstrip().startswith(b"%PDF") else "That isn't a PDF.") from exc
        try:
            if len(pdf) > MAX_PAGES:
                raise CantRead(f"That PDF has {len(pdf)} pages. Use one with up to {MAX_PAGES}.")
            pages = [_load(pdf[i]) for i in range(len(pdf))]
            pictures = [_picture(pdf[i]) for i in range(min(len(pdf), 6))]
        finally:
            pdf.close()
    if sum(len(p.words) for p in pages) < 5:
        raise CantRead("There's no text in that PDF, so it's probably a scan or a photo. Ask for the original PDF.")
    grids, others, problem = [], [], None
    for p in pages:
        try:
            g = _grid(p, name, today, month if len(pages) == 1 else None)
        except CantRead as exc:
            problem, g = exc, None
        grids.append(g) if g else others.append(p)
    events = [e for g in grids for e in g["events"]]
    if not grids:
        events = _listed(others, name, today)
        if not events:
            raise problem or CantRead("I couldn't find any dates in that PDF. It needs a month grid or a list of dates.")
    return {"months": [g["month"] for g in grids], "events": sorted(events, key=lambda e: (e["day"], e["start"] or ""))[:MOST_EVENTS],
            "notes": [n for g in grids for n in g["notes"]], "pages": pictures}

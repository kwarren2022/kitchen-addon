"""Read a recipe out of plain text: a pasted video caption, an email, a note, or the text of a PDF.

No AI: it looks for the headings recipes nearly always have ("Ingredients", "Directions", ...). When
there are none (a short caption), it sorts lines by shape: amounts first are ingredients, sentences
are steps. The result is shaped like every other importer's (see importers.py) and the person can fix
it in the recipe editor afterwards.
"""
from __future__ import annotations

import re

from . import parsing

# ---- headings -------------------------------------------------------------------

_ING_HEAD = r"ingredients?|you(?:'|’)?ll need|you will need|what you(?:'|’)?ll need|what you need|shopping list"
_STEP_HEAD = (r"instructions?|directions?|method|steps|preparation|prep(?:aration)? steps|procedure"
              r"|how to make(?: it)?|to make|cooking instructions|making it")
_NOTE_HEAD = r"notes?|recipe notes|tips?|chef(?:'|’)?s notes|cook(?:'|’)?s notes|variations|storage"
_SKIP_HEAD = r"nutrition(?: facts| information)?|equipment|tools|you(?:'|’)?ll also need|keywords|course|cuisine"

# "Ingredients", "INGREDIENTS:", "📝 Ingredients", "Ingredients (serves 4)", "Ingredients for the dough",
# "Ingredients: 2 cups flour". Not "How To Make A Better Pizza", a blog's subheading.
_HEAD_RE = re.compile(
    rf"^\W*(?P<kind>(?P<ing>{_ING_HEAD})|(?P<step>{_STEP_HEAD})|(?P<note>{_NOTE_HEAD})|(?P<skip>{_SKIP_HEAD}))"
    r"\b\s*(?P<extra>\([^)]{0,30}\)|for\b[^:]{0,30})?\s*(?:[:\-–—]\s*(?P<rest>.*))?$",
    re.IGNORECASE,
)
# Where a printed web page's recipe ends: the comments, ratings and "more recipes" after it.
_STOP_RE = re.compile(
    r"^\W*(?:\d+\s+comments?|comments?|reviews?|leave a (?:comment|review|reply)|did you make this.*|"
    r"tried this recipe.*|rate this recipe.*|share this recipe|more recipes.*|you (?:may|might) also like.*|"
    r"related recipes|\d(?:\.\d+)? from \d+ votes.*|\d+ ratings?.*)\W*$", re.IGNORECASE)

_SERVES_RE = re.compile(r"^\W*(?:serves|servings?|yield|yields|makes)\s*[:\-]?\s*(?P<v>.{1,40})$", re.I)
_TIME_RE = re.compile(r"^\W*(?P<k>prep|cook(?:ing)?|bake|total|active)\s*time\s*[:\-]?\s*(?P<v>.{1,40})$", re.I)
# Several facts on one line: "Prep: 10 min | Cook: 20 min | Serves 4".
_FACT_SPLIT_RE = re.compile(r"\s*[|•·]\s*|\s{3,}")

_FRACTIONS = "½⅓⅔¼¾⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞"
# Bullets, checkboxes and emoji that start a line. Digits, letters, fractions and "(" stay.
_LEAD_JUNK_RE = re.compile(rf"^[^\w{_FRACTIONS}(\"'“‘]+")
# "1.", "1)", "Step 1:", and a printed card's bare "1 Preheat the oven".
_STEP_NUM_RE = re.compile(r"^(?:step\s*)?(\d{1,2})\s*[.):\-]\s*|^step\s*(\d{1,2})\b\s*|^(\d{1,2})\s+(?=(?-i:[A-Z]))", re.I)
_QTY_START_RE = re.compile(
    rf"^(?:\d|[{_FRACTIONS}]|an?\s|one\s|two\s|three\s|four\s|half\s|a\s+(?:few|pinch|handful|dash)|pinch|handful|dash)",
    re.I)
_EMOJI_RE = re.compile("[\U0001F000-\U0001FAFF\u2600-\u27BF\uFE0F\u200D]+")
_TITLE_BREAK_RE = re.compile("\\s*(?:[\U0001F000-\U0001FAFF\u2600-\u27BF\uFE0F\u200D]+|(?<=[a-z])[.!?]\\s+|\\s[-–—|]\\s)\\s*")
_HASHTAG_LINE_RE = re.compile(r"^(?:[#@][\w.]+\s*)+$")
_TRAILING_TAGS_RE = re.compile(r"(?:\s+#[\w]+)+\s*$")
_PAGE_JUNK_RE = re.compile(
    r"^(?:page\s*\d+(?:\s*of\s*\d+)?|\d+\s*/\s*\d+|https?://\S+|www\.\S+|\d{1,2}/\d{1,2}/\d{2,4},?\s+\d{1,2}:\d{2}.*"
    r"|print(?: recipe)?|jump to recipe|pin(?: recipe)?|rate (?:this )?recipe|save recipe|watch on"
    r"|watch the (?:recipe )?video!?|jump to (?:recipe|video)(?: jump to (?:recipe|video))?.*"
    r"|(?:author|by|course|cuisine|keywords?|calories|diet|method|equipment|category)\s*:.{0,60})$",
    re.I)


def _clean_line(line: str) -> str:
    line = line.replace("\u00a0", " ").replace("\t", " ").strip()
    line = _TRAILING_TAGS_RE.sub("", line)
    return re.sub(r"\s{2,}", " ", line).strip()


def _is_subheading(line: str) -> bool:
    """'For the sauce:', 'Topping:', 'FOR THE CRUST' inside a list."""
    bare = line.rstrip(":").strip()
    if not bare or len(bare) > 40 or re.search(r"\d", bare):
        return False
    if line.endswith(":"):
        return True
    return bool(re.match(r"^for (?:the )?\w", bare, re.I)) and len(bare.split()) <= 5


def _ends_sentence(line: str) -> bool:
    return bool(re.search(r"[.!?)]\s*$", line))


def _numbered(line: str) -> tuple[int | None, str]:
    m = _STEP_NUM_RE.match(line)
    if not m:
        return None, line
    return int(m.group(1) or m.group(2) or m.group(3)), line[m.end():].strip()


# ---- one section at a time ------------------------------------------------------

def _ingredients(lines: list[str], pdf: bool = False) -> list[str]:
    out: list[str] = []
    widest = max((len(ln) for ln in lines), default=0)
    last_raw = ""                  # the previous line as it was printed, before any joining
    for raw in lines:
        line = _LEAD_JUNK_RE.sub("", raw).strip()
        if not line:
            continue
        if _is_subheading(line):
            out.append("# " + line.rstrip(":").strip())
            last_raw = ""
            continue
        if out and line == out[-1]:
            continue                       # a printed page repeats a video's caption
        prev = out[-1] if out and not out[-1].startswith("# ") else ""
        # A PDF wraps long ingredient lines: "4 carrots, sliced into thick" / "rounds, plus more". The
        # first half ran to the column's edge, or plainly isn't finished.
        wrapped = bool(prev) and line[0].islower() and not _QTY_START_RE.match(line) and (
            prev.endswith((",", "(", "-", " or", " and", " plus")) or prev.count("(") > prev.count(")")
            or (pdf and widest >= 30 and len(last_raw) >= 0.85 * widest))   # typed text doesn't wrap
        if wrapped:
            out[-1] = f"{prev} {line}"
        else:
            out.append(line)
        last_raw = raw.strip()
    return out


def _steps(lines: list[str]) -> list[str]:
    out: list[str] = []
    numbered = sum(1 for ln in lines if _numbered(_LEAD_JUNK_RE.sub("", ln))[0] is not None) >= 2
    for raw in lines:
        line = raw.strip()
        if not line:
            continue
        num, text = _numbered(_LEAD_JUNK_RE.sub("", line) if not line[0].isdigit() else line)
        text = _LEAD_JUNK_RE.sub("", text).strip() if num is None else text
        if not text:
            continue
        if num is None and _is_subheading(text) and len(text.split()) <= 5:
            out.append("# " + text.rstrip(":").strip())
            continue
        prev = out[-1] if out and not out[-1].startswith("# ") else ""
        if numbered:
            # Numbered steps: anything unnumbered continues the step above it.
            if num is None and prev:
                out[-1] = f"{prev} {text}"
            else:
                out.append(text)
        elif prev and (not _ends_sentence(prev) or text[0].islower()):
            out[-1] = f"{prev} {text}"      # a wrapped line from a PDF
        else:
            out.append(text)
    return out


def _facts(line: str, recipe: dict) -> bool:
    """Pull 'Serves 4' / 'Prep time: 10 mins' into the recipe. True when the line was only facts."""
    parts = [p for p in _FACT_SPLIT_RE.split(line) if p.strip()]
    used = 0
    for part in parts:
        if m := _SERVES_RE.match(part):
            recipe["servings"] = recipe["servings"] or m.group("v").strip(" .")
            used += 1
        elif m := _TIME_RE.match(part):
            key = {"prep": "prep_time", "total": "total_time", "active": "prep_time"}.get(m.group("k").lower(), "cook_time")
            recipe[key] = recipe[key] or parsing.parse_minutes(m.group("v"))
            used += 1
    return bool(parts) and used == len(parts)


def _looks_like_title(line: str) -> bool:
    bare = _LEAD_JUNK_RE.sub("", line).strip()
    return (3 <= len(bare) <= 70 and len(bare.split()) >= 2 and not re.search(r"[.!?,;]$", bare)
            and not _QTY_START_RE.match(bare) and not bare.isupper() and not bare.endswith(",")
            and not re.match(r"^[\w ]{2,20}:\s", bare))


def _guess_kind(line: str) -> str:
    """Sort a line when the text has no headings at all."""
    bare = _LEAD_JUNK_RE.sub("", line).strip()
    if _numbered(bare)[0] is not None:
        return "step"
    if _QTY_START_RE.match(bare) and len(bare) <= 80 and not _ends_sentence(bare.rstrip(")")):
        return "ing"
    if len(bare) > 60 or (_ends_sentence(bare) and len(bare.split()) >= 4):
        return "step"
    return "other"


# ---- the whole text -------------------------------------------------------------

def parse(text: str, title_hint: str = "", prefer_last: bool = False) -> dict:
    """prefer_last: the text is from a PDF, where the title tends to follow a site or book name."""
    recipe = {
        "title": "", "description": "", "source_url": None, "servings": "", "prep_time": None,
        "cook_time": None, "total_time": None, "ingredients": [], "instructions": [], "notes": "",
        "tags": [], "favorite": False, "image_bytes": None, "image_url": None,
    }
    lines = []
    for raw in (text or "").splitlines():
        line = _clean_line(raw)
        if not line or _HASHTAG_LINE_RE.match(line) or _PAGE_JUNK_RE.match(line):
            continue
        lines.append(line)

    # Split into blocks at each heading: [(kind, lines)]. A printed web page can have several
    # (the blog's "What you need" and the recipe card's "Ingredients"); the best pair is chosen below.
    blocks: list[list] = [["head", []]]
    found_heading = False
    for line in lines:
        if _STOP_RE.match(line):
            blocks.append(["skip", []])
            continue
        m = _HEAD_RE.match(line)
        if m and not _QTY_START_RE.match(line):
            kind = ("ing" if m.group("ing") else "step" if m.group("step")
                    else "note" if m.group("note") else "skip")
            extra = (m.group("extra") or "").strip()
            if kind != blocks[-1][0]:
                blocks.append([kind, []])
            if extra.lower().startswith("for") and kind in ("ing", "step"):
                blocks[-1][1].append(extra[0].upper() + extra[1:] + ":")   # "Ingredients for the dough"
            found_heading = found_heading or kind in ("ing", "step")
            if (m.group("rest") or "").strip() and kind != "skip":
                blocks[-1][1].append(m.group("rest").strip())
            continue
        kind = blocks[-1][0]
        if kind in ("head", "note", "skip") and _facts(line, recipe):
            continue
        blocks[-1][1].append(line)

    def amounts(block):
        return sum(1 for ln in block[1] if _QTY_START_RE.match(_LEAD_JUNK_RE.sub("", ln)))

    sections: dict[str, list[str]] = {"head": blocks[0][1], "ing": [], "step": [], "note": []}
    ing_blocks = [i for i, b in enumerate(blocks) if b[0] == "ing"]
    best = max(ing_blocks, key=lambda i: (amounts(blocks[i]), i)) if ing_blocks else None
    if best is not None:
        sections["ing"] = blocks[best][1]
        # The steps that belong to it: the next steps block, else the largest one anywhere.
        after = [i for i, b in enumerate(blocks) if b[0] == "step" and i > best]
        step_i = after[0] if after else None
        if best > 1:
            sections["head"] = sum((b[1] for b in blocks[:best] if b[0] == "head"), [])
            # The title of a printed recipe card sits just above its ingredients, wherever that is.
            sections["head"] += [ln for b in blocks[1:best] if b[0] != "head" for ln in b[1]][-12:]
    else:
        step_i = None
    steps = [i for i, b in enumerate(blocks) if b[0] == "step"]
    if step_i is None and steps:
        step_i = max(steps, key=lambda i: len(blocks[i][1]))
    if step_i is not None:
        sections["step"] = blocks[step_i][1]
    sections["note"] = sum((b[1] for i, b in enumerate(blocks) if b[0] == "note" and (step_i is None or i > step_i)), [])
    long_doc = len(sections["head"]) > 12

    head = sections["head"]
    if not found_heading:
        # A caption or note with no headings: keep the first short line as the title, sort the rest.
        sections = {"head": [], "ing": [], "step": [], "note": sections["note"]}
        for i, line in enumerate(head):
            kind = _guess_kind(line)
            if kind == "other" and not sections["ing"] and not sections["step"]:
                sections["head"].append(line)
            elif kind == "other":
                # Lines between ingredients and steps without amounts ("salt and pepper") stay with the
                # ingredients; after steps start, they're more steps.
                sections["step" if sections["step"] else "ing"].append(line)
            else:
                sections[kind].append(line)
        if not sections["ing"]:
            sections["step"] = []     # chat ("Can you send me that recipe?"), not a recipe
        head = sections["head"]

    # Title: the first short line before the recipe proper that isn't a sentence. On a long printed
    # page, the one nearest the ingredients (the recipe card's own title), and no blog story.
    title = ""
    rest_head = []
    if found_heading and (long_doc or prefer_last):
        # A PDF puts the site or book name first ("Family Recipes", "BREADS & DOUGHS"), the title after.
        titles = [ln for ln in head if _looks_like_title(ln)]
        if titles:
            pick = titles[-1]
            head = [pick] + ([] if long_doc else [ln for ln in head if ln != pick and not _looks_like_title(ln)])
    for line in head:
        bare = _LEAD_JUNK_RE.sub("", line).strip()
        if not title and bare:
            # A caption's first line is often "Garlic Potatoes 🥔 These are SO good!": the name is the
            # part before the first emoji, sentence end or dash.
            first, _, after = _TITLE_BREAK_RE.sub("\x00", bare, count=1).partition("\x00")
            first = first.strip().rstrip(":")
            if first and len(first) <= 80 and not (_ends_sentence(first) and len(first.split()) > 8):
                title = _EMOJI_RE.sub("", first).strip()
                if after.strip():
                    rest_head.append(after.strip())
                continue
        rest_head.append(line)
    recipe["title"] = title or title_hint.strip()
    recipe["description"] = " ".join(rest_head)[:600]
    recipe["ingredients"] = _ingredients(sections["ing"], pdf=prefer_last)
    recipe["instructions"] = _steps(sections["step"])
    recipe["notes"] = "\n".join(sections["note"])
    return recipe

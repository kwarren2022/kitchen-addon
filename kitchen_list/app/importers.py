"""Turn web pages and other apps' export files into recipe dicts.

Every importer returns dicts shaped like:
    {"title", "description", "source_url", "servings", "prep_time", "cook_time", "total_time",
     "ingredients": [str], "instructions": [str], "notes", "tags": [str], "favorite", "rating",
     "image_bytes": bytes | None, "image_url": str | None}
Lines in "ingredients" and "instructions" that start with "# " are section headings ("# For the sauce").
"""
from __future__ import annotations

import base64
import gzip
import html as html_lib
import io
import json
import logging
import re
import zipfile
from urllib.parse import urlparse

import requests

from . import textimport

log = logging.getLogger(__name__)

MAX_ENTRY_BYTES = 25 * 1024 * 1024      # one recipe inside an archive, photos included
MAX_IMAGE_BYTES = 10 * 1024 * 1024
FETCH_TIMEOUT = 20
# Plenty of recipe sites refuse requests that don't look like a browser.
BROWSER_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 "
        "(KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}


class ImportError_(Exception):
    """A message that is safe and useful to show the person importing."""


class Blocked(ImportError_):
    """The site only opens for a person's own browser, so the page has to come from their phone."""

    def __init__(self, host: str):
        super().__init__(f"{host} only opens in a real browser, so the link alone isn't enough. "
                         "Open the recipe in Safari and send it with the Add to Kitchen List Shortcut.")


def _lines(text) -> list[str]:
    if text is None:
        return []
    if isinstance(text, list):
        return [str(t).strip() for t in text if str(t).strip()]
    return [ln.strip() for ln in str(text).splitlines() if ln.strip()]


def _strip_step_numbers(steps: list[str]) -> list[str]:
    return [re.sub(r"^(?:step\s*)?\d+[.):]\s+", "", s, flags=re.IGNORECASE) for s in steps]


def _blank() -> dict:
    return {
        "title": "", "description": "", "source_url": None, "servings": "", "prep_time": None,
        "cook_time": None, "total_time": None, "ingredients": [], "instructions": [], "notes": "",
        "tags": [], "favorite": False, "rating": None, "image_bytes": None, "image_url": None,
    }


# ---- web links ------------------------------------------------------------------

def check_url(url: str) -> str:
    url = (url or "").strip()
    m = re.search(r"https?://\S+", url)  # tolerate "Check this out! https://..." from a share sheet
    if m:
        url = m.group(0).rstrip(").,")
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ImportError_("That doesn't look like a web link. Paste the full address, starting with https://")
    return url


def from_url(url: str) -> dict:
    from recipe_scrapers import scrape_html  # heavy import, only when needed

    url = check_url(url)
    try:
        resp = requests.get(url, headers=BROWSER_HEADERS, timeout=FETCH_TIMEOUT)
    except requests.RequestException as exc:
        raise ImportError_(f"Couldn't reach {urlparse(url).netloc}. Check the link and your internet connection.") from exc
    host = urlparse(url).netloc.removeprefix("www.")
    # Many recipe blogs sit behind bot protection that turns away every app, print views included.
    # We don't try to get past it: the person's own browser can open the page and hand it over.
    if resp.status_code in (401, 402, 403, 406, 429) or resp.headers.get("cf-mitigated") == "challenge":
        log.info("%s turned the app away (%s)", host, resp.status_code)
        raise Blocked(host)
    if resp.status_code == 404:
        raise ImportError_(f"{host} says that page doesn't exist. Check the link.")
    if resp.status_code >= 400:
        raise ImportError_(f"{host} answered with error {resp.status_code}. Try again later, "
                           "or write the recipe in yourself.")
    if "charset" not in resp.headers.get("Content-Type", "").lower():
        resp.encoding = resp.apparent_encoding  # requests assumes Latin-1, which garbles ½ and é
    return from_html(resp.text, resp.url or url, scrape_html)


# ---- reading the page's schema.org Recipe ourselves ------------------------------
# recipe-scrapers flattens instructions into one list and mixes in each step's "name" (WP Recipe Maker
# fills it with labels like "Step 1", "Preheat" or "skillet") and each section's name. Reading the
# JSON-LD directly keeps sections as "# " headings and drops the throwaway labels.

_LD_RE = re.compile(r"<script[^>]*application/ld\+json[^>]*>(.*?)</script>", re.S | re.I)
_BLOCK_TAG_RE = re.compile(r"</?(?:br|p|div|li|ul|ol|h\d)\b[^>]*>", re.I)
_TAG_RE = re.compile(r"<[^>]+>")


def _clean(text) -> str:
    if not isinstance(text, str):
        return ""
    text = html_lib.unescape(text)
    text = html_lib.unescape(_TAG_RE.sub("", _BLOCK_TAG_RE.sub(" ", text)))
    return re.sub(r"\s+", " ", text).strip()


def _is_type(obj, name: str) -> bool:
    t = obj.get("@type") if isinstance(obj, dict) else None
    return t == name or (isinstance(t, list) and name in t)


def _find_recipe(obj):
    if isinstance(obj, list):
        for x in obj:
            if (found := _find_recipe(x)) is not None:
                return found
    elif isinstance(obj, dict):
        if _is_type(obj, "Recipe"):
            return obj
        for v in obj.values():
            if isinstance(v, (list, dict)) and (found := _find_recipe(v)) is not None:
                return found
    return None


def _ld_recipe(html: str) -> dict | None:
    for blob in _LD_RE.findall(html):
        try:
            data = json.loads(blob.strip(), strict=False)
        except json.JSONDecodeError:
            continue
        if (found := _find_recipe(data)) is not None:
            return found
    return None


def _step_text(step: dict) -> str:
    text = _clean(step.get("text"))
    name = _clean(step.get("name"))
    if not text:
        return name
    # Keep a step name only when it says something the text doesn't ("Preheat the oven to 425°F").
    # One- or two-word names ("Cut", "skillet") and "Step 3" are labels; drop them.
    if (name and len(name.split()) >= 3 and not re.fullmatch(r"step\s*\d+\.?", name, re.I)
            and name.rstrip(":.").lower() not in text.lower()):
        return f"{name.rstrip()} {text}" if name.endswith((":", ".", "!", "?")) else f"{name}. {text}"
    return text


def _ld_instructions(node, out: list[str]) -> None:
    if isinstance(node, str):
        out.extend(_lines(_clean(node.replace("\n", "<br>")) if "<" in node else node))
    elif isinstance(node, list):
        for x in node:
            _ld_instructions(x, out)
    elif isinstance(node, dict):
        children = node.get("itemListElement")
        if _is_type(node, "HowToSection") or (children and not _is_type(node, "HowToStep")):
            name = _clean(node.get("name")).rstrip(":")
            if name:
                out.append(f"# {name}")
            _ld_instructions(children or [], out)
        elif _is_type(node, "HowToTip"):
            if tip := _clean(node.get("text")):
                out.append(f"Tip: {tip}")
        else:
            if step := _step_text(node):
                out.append(step)


def instructions_from_ld(html: str) -> list[str]:
    recipe = _ld_recipe(html)
    if not recipe:
        return []
    out: list[str] = []
    _ld_instructions(recipe.get("recipeInstructions"), out)
    out = _strip_step_numbers([s for s in out if s])
    # A lone heading at the top ("# Instructions") adds nothing; a list that is only headings is no use.
    if out and out[0].startswith("# ") and sum(s.startswith("# ") for s in out) == 1:
        out = out[1:]
    return out if any(not s.startswith("# ") for s in out) else []


def instructions_from_markup(html: str) -> list[str]:
    """Steps from a recipe card that marks them only in its HTML (Jetpack recipes, such as Smitten Kitchen)."""
    from bs4 import BeautifulSoup

    box = BeautifulSoup(html, "html.parser").select_one(
        ".e-instructions, .jetpack-recipe-directions, [itemprop=recipeInstructions]")
    if not box:
        return []
    return _strip_step_numbers([s for s in map(_clean, re.split(r"</?(?:p|li|br|div|h\d)\b[^>]*>|\n\s*\n",
                                                                box.decode_contents(), flags=re.I)) if s])


def from_html(html: str, url: str, scrape_html=None) -> dict:
    if scrape_html is None:
        from recipe_scrapers import scrape_html
    try:
        s = scrape_html(html, org_url=url, supported_only=False)
    except Exception as exc:  # recipe_scrapers raises many types for "no recipe here"
        log.info("scrape failed for %s: %s", url, exc)
        raise ImportError_("No recipe found on that page. If you can see one there, copy its words "
                           "and use From text.") from exc

    def get(name, default=None):
        try:
            value = getattr(s, name)()
            return default if value in (None, "") else value
        except Exception:
            return default

    r = _blank()
    r["title"] = get("title", "") or ""
    r["source_url"] = get("canonical_url", url) or url
    r["description"] = get("description", "") or ""
    r["servings"] = str(get("yields", "") or "")
    r["prep_time"], r["cook_time"], r["total_time"] = get("prep_time"), get("cook_time"), get("total_time")
    r["image_url"] = get("image")

    ingredients: list[str] = []
    groups = get("ingredient_groups", []) or []
    if len(groups) > 1:
        for g in groups:
            purpose = (getattr(g, "purpose", None) or "").strip().rstrip(":")
            if purpose and purpose.lower() != "ingredients":
                ingredients.append(f"# {purpose}")
            ingredients.extend(g.ingredients)
    else:
        ingredients = list(get("ingredients", []) or [])
    r["ingredients"] = [i.strip() for i in ingredients if i and i.strip()]
    r["instructions"] = (instructions_from_ld(html) or
                         _strip_step_numbers(_lines(get("instructions_list", []) or get("instructions", ""))) or
                         instructions_from_markup(html))

    tags = []
    for field in ("category", "cuisine"):
        v = get(field, "")
        if v:
            tags += [t.strip() for t in str(v).split(",") if t.strip()]
    r["tags"] = list(dict.fromkeys(tags))[:8]

    if not r["title"] or not r["ingredients"]:
        raise ImportError_("That page has no single recipe on it. If it's an article or a list of recipes, "
                           "open the one you want and use that page. Otherwise copy the recipe's words and use "
                           "From text.")
    return r


def download_image(url: str | None) -> tuple[bytes, str] | None:
    if not url or not url.startswith(("http://", "https://")):
        return None
    try:
        with requests.get(url, headers=BROWSER_HEADERS, timeout=FETCH_TIMEOUT, stream=True) as resp:
            ctype = resp.headers.get("Content-Type", "").split(";")[0].strip().lower()
            if resp.status_code >= 400 or not ctype.startswith("image/"):
                return None
            data = b""
            for chunk in resp.iter_content(64 * 1024):
                data += chunk
                if len(data) > MAX_IMAGE_BYTES:
                    return None
            return data, ctype
    except requests.RequestException:
        return None


# ---- files from other apps ----------------------------------------------------

def _read_entry(zf: zipfile.ZipFile, info: zipfile.ZipInfo) -> bytes:
    if info.file_size > MAX_ENTRY_BYTES:
        raise ImportError_(f"{info.filename} is too large to import.")
    with zf.open(info) as fh:
        data = fh.read(MAX_ENTRY_BYTES + 1)
    if len(data) > MAX_ENTRY_BYTES:
        raise ImportError_(f"{info.filename} is too large to import.")
    return data


def _b64(data) -> bytes | None:
    if not data or not isinstance(data, str):
        return None
    try:
        return base64.b64decode(data, validate=False)
    except (ValueError, TypeError):
        return None


def stars(value) -> int | None:
    """A rating of 1 to 5 from another app's file; anything else counts as not rated."""
    return value if isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= 5 else None


def mela_recipe(obj: dict) -> dict:
    r = _blank()
    r["title"] = obj.get("title") or ""
    r["description"] = obj.get("text") or ""
    r["source_url"] = obj.get("link") or None
    r["servings"] = str(obj.get("yield") or "")
    r["prep_time"] = obj.get("prepTime") or None
    r["cook_time"] = obj.get("cookTime") or None
    r["total_time"] = obj.get("totalTime") or None
    r["ingredients"] = _lines(obj.get("ingredients"))
    # Mela marks step sections with "#"; keep them as headings, like ingredient sections.
    r["instructions"] = _strip_step_numbers([("# " + ln.lstrip("#").strip()) if ln.startswith("#") else ln
                                             for ln in _lines(obj.get("instructions")) if ln.lstrip("#").strip()])
    r["notes"] = obj.get("notes") or ""
    r["tags"] = [str(c) for c in (obj.get("categories") or [])]
    r["favorite"] = bool(obj.get("favorite"))
    images = obj.get("images") or []
    if images:
        r["image_bytes"] = _b64(images[0])
    return r


def paprika_recipe(obj: dict) -> dict:
    r = _blank()
    r["title"] = obj.get("name") or ""
    r["description"] = obj.get("description") or ""
    r["source_url"] = obj.get("source_url") or None
    r["servings"] = str(obj.get("servings") or "")
    r["prep_time"] = obj.get("prep_time") or None
    r["cook_time"] = obj.get("cook_time") or None
    r["total_time"] = obj.get("total_time") or None
    r["ingredients"] = _lines(obj.get("ingredients"))
    r["instructions"] = _strip_step_numbers(_lines(obj.get("directions")))
    r["notes"] = obj.get("notes") or ""
    r["tags"] = [str(c) for c in (obj.get("categories") or [])]
    r["favorite"] = bool(obj.get("on_favorites"))
    r["rating"] = stars(obj.get("rating"))
    r["image_bytes"] = _b64(obj.get("photo_data"))
    if not r["image_bytes"]:
        r["image_url"] = obj.get("image_url") or None
    return r


def own_recipe(obj: dict) -> dict:
    r = _blank()
    for k in ("title", "description", "source_url", "servings", "prep_time", "cook_time", "total_time",
              "ingredients", "instructions", "notes", "tags", "favorite"):
        if k in obj:
            r[k] = obj[k]
    r["rating"] = stars(obj.get("rating"))
    r["image_bytes"] = _b64(obj.get("image_data"))
    return r


def _json(data: bytes, name: str):
    try:
        return json.loads(data.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ImportError_(f"{name} isn't a recipe file this app can read.") from exc


# ---- plain text and PDFs ---------------------------------------------------------

MAX_TEXT_CHARS = 60_000
MAX_PDF_PAGES = 30


def from_text(text: str, title_hint: str = "", from_pdf: bool = False) -> dict:
    """A recipe from pasted words: a video's caption, an email, a note, Live Text from a photo."""
    text = (text or "")[:MAX_TEXT_CHARS]
    if not text.strip():
        raise ImportError_("Paste the recipe's words first.")
    r = textimport.parse(text, title_hint, prefer_last=from_pdf)
    if not r["ingredients"] and not r["instructions"]:
        raise ImportError_("Couldn't find ingredients or steps in that text. Make sure it includes the "
                           "ingredient list, or write the recipe in.")
    r["title"] = r["title"] or "New recipe"
    return r


def pdf_text(data: bytes, filename: str = "the PDF") -> str:
    from pypdf import PdfReader  # only loaded when someone imports a PDF
    from pypdf.errors import PdfReadError

    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            reader.decrypt("")  # many "protected" recipe PDFs only block printing, with no password
        pages = [p.extract_text() or "" for p in reader.pages[:MAX_PDF_PAGES]]
    except (PdfReadError, ValueError, KeyError, NotImplementedError) as exc:
        raise ImportError_(f"Couldn't open {filename}. It may be damaged or password protected.") from exc
    text = "\n".join(pages)
    if len(re.sub(r"\s", "", text)) < 40:
        raise ImportError_(f"{filename} is a scanned picture, with no text to read. On iPhone, open it, "
                           "touch and hold the words to select and copy them (Live Text), then paste them "
                           "under From text or a PDF.")
    return text


def from_pdf(data: bytes, filename: str) -> dict:
    stem = re.sub(r"\.pdf$", "", filename or "", flags=re.I).replace("_", " ").strip()
    return from_text(pdf_text(data, filename or "the PDF"), title_hint=stem, from_pdf=True)


def from_file(filename: str, data: bytes) -> tuple[list[dict], list[str]]:
    """Returns (recipes, problems). Problems are per-recipe messages; the rest still import."""
    name = filename.lower()
    recipes: list[dict] = []
    problems: list[str] = []

    def add(fn, obj, label):
        try:
            r = fn(obj)
            if r["title"]:
                recipes.append(r)
            else:
                problems.append(f"{label}: skipped, it has no title.")
        except Exception as exc:  # one bad recipe shouldn't sink a 300-recipe import
            problems.append(f"{label}: {exc}")

    if name.endswith(".pdf") or data[:5] == b"%PDF-":
        recipes.append(from_pdf(data, filename))   # its problems are the whole import's, so let them raise
    elif name.endswith((".txt", ".text")):
        recipes.append(from_text(data.decode("utf-8", "replace"), re.sub(r"\.te?xt$", "", filename, flags=re.I)))
    elif name.endswith(".melarecipe"):
        add(mela_recipe, _json(data, filename), filename)
    elif name.endswith(".paprikarecipe"):
        add(paprika_recipe, _json(_gunzip(data, filename), filename), filename)
    elif name.endswith((".melarecipes", ".paprikarecipes", ".zip")):
        try:
            zf = zipfile.ZipFile(io.BytesIO(data))
        except zipfile.BadZipFile as exc:
            raise ImportError_(f"{filename} isn't a valid export file.") from exc
        for info in zf.infolist():
            entry = info.filename.lower()
            if info.is_dir() or entry.startswith("__macosx"):
                continue
            try:
                raw = _read_entry(zf, info)
                if entry.endswith(".melarecipe"):
                    add(mela_recipe, _json(raw, info.filename), info.filename)
                elif entry.endswith(".paprikarecipe"):
                    add(paprika_recipe, _json(_gunzip(raw, info.filename), info.filename), info.filename)
            except ImportError_ as exc:
                problems.append(str(exc))
        if not recipes and not problems:
            raise ImportError_(f"No recipes found inside {filename}.")
    elif name.endswith(".json"):
        obj = _json(data, filename)
        if isinstance(obj, dict) and obj.get("format") == "kitchen-list":
            for i, rec in enumerate(obj.get("recipes", [])):
                add(own_recipe, rec, rec.get("title") or f"recipe {i + 1}")
        else:
            raise ImportError_("That JSON file isn't a Kitchen List backup.")
    else:
        raise ImportError_("Import a PDF, a text file, a Mela (.melarecipes) or Paprika (.paprikarecipes) export, "
                           "or a Kitchen List backup (.json).")
    return recipes, problems


def _gunzip(data: bytes, name: str) -> bytes:
    try:
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as gz:
            out = gz.read(MAX_ENTRY_BYTES + 1)
    except OSError:
        return data  # some exporters skip the gzip layer
    if len(out) > MAX_ENTRY_BYTES:
        raise ImportError_(f"{name} is too large to import.")
    return out

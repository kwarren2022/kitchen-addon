"""Turn web pages and other apps' export files into recipe dicts.

Every importer returns dicts shaped like:
    {"title", "description", "source_url", "servings", "prep_time", "cook_time", "total_time",
     "ingredients": [str], "instructions": [str], "notes", "tags": [str], "favorite",
     "image_bytes": bytes | None, "image_url": str | None}
Lines in "ingredients" that start with "# " are section headings ("# For the sauce").
"""
from __future__ import annotations

import base64
import gzip
import io
import json
import logging
import re
import zipfile
from urllib.parse import urlparse

import requests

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
        "tags": [], "favorite": False, "image_bytes": None, "image_url": None,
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
    if resp.status_code >= 400:
        raise ImportError_(f"{urlparse(url).netloc} answered with error {resp.status_code}. "
                           "Some sites block apps; try the recipe's print view link instead.")
    return from_html(resp.text, resp.url or url, scrape_html)


def from_html(html: str, url: str, scrape_html=None) -> dict:
    if scrape_html is None:
        from recipe_scrapers import scrape_html
    try:
        s = scrape_html(html, org_url=url, supported_only=False)
    except Exception as exc:  # recipe_scrapers raises many types for "no recipe here"
        log.info("scrape failed for %s: %s", url, exc)
        raise ImportError_("No recipe found on that page. If the page has a recipe card, "
                           "try its print view, or add the recipe by hand.") from exc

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
            if getattr(g, "purpose", None):
                ingredients.append(f"# {g.purpose}")
            ingredients.extend(g.ingredients)
    else:
        ingredients = list(get("ingredients", []) or [])
    r["ingredients"] = [i.strip() for i in ingredients if i and i.strip()]
    r["instructions"] = _strip_step_numbers(_lines(get("instructions_list", []) or get("instructions", "")))

    tags = []
    for field in ("category", "cuisine"):
        v = get(field, "")
        if v:
            tags += [t.strip() for t in str(v).split(",") if t.strip()]
    r["tags"] = list(dict.fromkeys(tags))[:8]

    if not r["title"] or not r["ingredients"]:
        raise ImportError_("That page has no recipe card this app can read. Add the recipe by hand instead.")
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
    r["instructions"] = _strip_step_numbers([ln for ln in _lines(obj.get("instructions")) if not ln.startswith("#")])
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
    r["favorite"] = bool(obj.get("on_favorites")) or (obj.get("rating") or 0) >= 5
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
    r["image_bytes"] = _b64(obj.get("image_data"))
    return r


def _json(data: bytes, name: str):
    try:
        return json.loads(data.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ImportError_(f"{name} isn't a recipe file this app can read.") from exc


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

    if name.endswith(".melarecipe"):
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
        raise ImportError_("Import a Mela (.melarecipes), Paprika (.paprikarecipes) or Kitchen List backup (.json) file.")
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

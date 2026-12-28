"""Kitchen List: a shared grocery list and recipe box, served through Home Assistant ingress."""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import secrets
import time
from contextlib import asynccontextmanager
from datetime import date
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError
from starlette.concurrency import run_in_threadpool

from . import hasync, importers, inbox, parsing
from .db import Database, NotFound

VERSION = "0.10.0"
DATA_DIR = Path(os.environ.get("DATA_DIR", "/data"))
IMAGE_DIR = DATA_DIR / "images"
STATIC_DIR = Path(__file__).parent / "static"
MAX_UPLOAD_BYTES = 200 * 1024 * 1024
MAX_PAGE_CHARS = 8 * 1024 * 1024  # a saved recipe page; the big ones are ~2 MB

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO").upper(),
                    format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("kitchen")

db = Database(DATA_DIR / "kitchen.db")
IMAGE_DIR.mkdir(parents=True, exist_ok=True)

# Two-way sync with a Home Assistant to-do list (and through the iPhone app, Apple Reminders).
# Set on the app's Configuration tab; off when not running inside Home Assistant.
SYNC_INTERVAL = 10  # seconds between checks of the to-do list; Kitchen List changes go out within ~1 s
todo_sync: hasync.TodoSync | None = None
_sync_poke: asyncio.Event | None = None


async def _sync_loop(sync: hasync.TodoSync) -> None:
    while True:
        try:
            if await run_in_threadpool(sync.run_once):
                await hub.changed(from_sync=True)
        except Exception:  # a bug in one pass must not stop syncing for good
            log.exception("Shopping list sync pass failed")
        try:
            await asyncio.wait_for(_sync_poke.wait(), SYNC_INTERVAL)
            await asyncio.sleep(1)  # let a burst of taps (ticking several items) go out together
        except asyncio.TimeoutError:
            pass
        _sync_poke.clear()


# ---- pages sent from the iPhone Shortcut ------------------------------------------
ARRIVED_FOR = 600  # seconds the app keeps showing what came of the last page
arrived: dict | None = None  # {"at", "id", "title"} or {"at", "error"}


async def page_arrived(line: bytes) -> None:
    """Import a page the Shortcut sent. Nobody is waiting for an answer, so every open phone shows how it went."""
    global arrived
    msg = inbox.parse(line)
    if msg is None:
        log.warning("Ignored a message that isn't from the Add to Kitchen List Shortcut")
        return
    try:
        out = await add_page(PageIn(**msg))
        arrived = {"at": time.time(), "id": out["id"], "title": db.recipe(out["id"])["title"], "existing": out["existing"]}
    except (importers.ImportError_, ValueError) as exc:
        why = "The Shortcut sent an empty page. Open the recipe in Safari first." if isinstance(exc, ValidationError) else str(exc)
        log.info("Couldn't add a page from the Shortcut: %s", why)
        arrived = {"at": time.time(), "error": why}
    except Exception:
        log.exception("Adding a page from the Shortcut failed")
        arrived = {"at": time.time(), "error": "Something went wrong adding that recipe. Try again."}
    await hub.changed()


async def _inbox_loop(lines: asyncio.Queue) -> None:
    while True:
        await page_arrived(await lines.get())


@asynccontextmanager
async def lifespan(_app):
    global todo_sync, _sync_poke
    todo_sync = hasync.from_environment(db)
    task = None
    if todo_sync:
        _sync_poke = asyncio.Event()
        log.info("Syncing list %r with %s", todo_sync.list_name or "(first list)", todo_sync.entity_id)
        task = asyncio.create_task(_sync_loop(todo_sync))
    reader = None
    if os.environ.get("SUPERVISOR_TOKEN"):  # inside Home Assistant, standard input is the Shortcut's way in
        lines: asyncio.Queue = asyncio.Queue()
        loop = asyncio.get_running_loop()
        inbox.start(lambda line: loop.call_soon_threadsafe(lines.put_nowait, line))
        reader = asyncio.create_task(_inbox_loop(lines))
    yield
    for t in (task, reader):
        if t:
            t.cancel()


app = FastAPI(title="Kitchen List", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


# ---- live sync ------------------------------------------------------------------
# Every change bumps a revision number and tells every open phone. Phones then re-fetch.
# Phones that lost their socket (iOS suspends background tabs) catch up by polling /api/rev
# and on wake.

class Hub:
    def __init__(self):
        self.rev = int(time.time() * 1000)
        self.sockets: set[WebSocket] = set()

    async def changed(self, from_sync: bool = False):
        self.rev += 1
        if _sync_poke is not None and not from_sync:
            _sync_poke.set()  # send this change to the to-do list now, not at the next timed check
        dead = []
        for ws in list(self.sockets):
            try:
                await ws.send_json({"rev": self.rev})
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.sockets.discard(ws)


hub = Hub()


def current_user(request: Request) -> str | None:
    """Home Assistant ingress tells us who is signed in to HA."""
    name = request.headers.get("X-Remote-User-Display-Name") or request.headers.get("X-Remote-User-Name")
    return name.strip()[:60] if name and name.strip() else None


def not_found(what: str):
    return HTTPException(404, f"That {what} no longer exists. It may have been deleted on another phone.")


@app.exception_handler(NotFound)
async def _nf(_req, exc: NotFound):
    return JSONResponse({"detail": f"That {exc} no longer exists. It may have been deleted on another phone."}, 404)


@app.exception_handler(ValueError)
async def _bad(_req, exc: ValueError):
    return JSONResponse({"detail": str(exc)}, 400)


@app.exception_handler(importers.ImportError_)
async def _imp(_req, exc: importers.ImportError_):
    return JSONResponse({"detail": str(exc), "blocked": isinstance(exc, importers.Blocked)}, 422)


# ---- pages ------------------------------------------------------------------------

@app.get("/", response_class=HTMLResponse)
async def index():
    html = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
    return HTMLResponse(html.replace("__VERSION__", VERSION), headers={"Cache-Control": "no-cache"})


@app.get("/healthz")
async def healthz():
    db.lists()  # proves the database answers
    return {"ok": True, "version": VERSION}


@app.websocket("/ws")
async def ws(socket: WebSocket):
    await socket.accept()
    hub.sockets.add(socket)
    try:
        await socket.send_json({"rev": hub.rev})
        while True:
            await socket.receive_text()  # pings from the page keep proxies from idling us out
    except WebSocketDisconnect:
        pass
    finally:
        hub.sockets.discard(socket)


@app.get("/api/rev")
async def rev():
    return {"rev": hub.rev}


@app.get("/api/state")
async def state(request: Request, list_id: str = ""):
    lists = db.lists()
    ids = [l["id"] for l in lists]
    wanted = int(list_id) if list_id.isdigit() else None
    chosen = wanted if wanted in ids else ids[0]
    return {
        "rev": hub.rev,
        "version": VERSION,
        "me": current_user(request),
        "lists": lists,
        "list_id": chosen,
        "items": db.items(chosen),
        "categories": parsing.CATEGORIES,
        "planned": db.planned(),
        "arrived": arrived if arrived and time.time() - arrived["at"] < ARRIVED_FOR else None,
        "sync": todo_sync.status.public() if todo_sync else None,
    }


# ---- lists & items ----------------------------------------------------------------

class ListIn(BaseModel):
    name: str = Field(min_length=1, max_length=60)


class ItemIn(BaseModel):
    text: str = Field(min_length=1, max_length=300)


class ItemPatch(BaseModel):
    name: str | None = Field(default=None, max_length=200)
    qty: str | None = Field(default=None, max_length=100)
    note: str | None = Field(default=None, max_length=300)
    category: str | None = None
    checked: bool | None = None


@app.post("/api/lists", status_code=201)
async def create_list(body: ListIn):
    out = db.create_list(body.name)
    await hub.changed()
    return out


@app.patch("/api/lists/{list_id}")
async def rename_list(list_id: int, body: ListIn):
    db.rename_list(list_id, body.name)
    await hub.changed()
    return {"ok": True}


@app.delete("/api/lists/{list_id}")
async def delete_list(list_id: int):
    db.delete_list(list_id)
    await hub.changed()
    return {"ok": True}


@app.post("/api/lists/{list_id}/items", status_code=201)
async def add_item(list_id: int, body: ItemIn, request: Request):
    out = db.add_item(list_id, body.text, current_user(request))
    await hub.changed()
    return out


@app.post("/api/lists/{list_id}/clear-checked")
async def clear_checked(list_id: int):
    n = db.clear_checked(list_id)
    await hub.changed()
    return {"removed": n}


@app.patch("/api/items/{item_id}")
async def update_item(item_id: int, body: ItemPatch, request: Request):
    db.update_item(item_id, body.model_dump(exclude_none=True), current_user(request))
    await hub.changed()
    return {"ok": True}


@app.delete("/api/items/{item_id}")
async def delete_item(item_id: int):
    db.delete_item(item_id)
    await hub.changed()
    return {"ok": True}


@app.get("/api/suggestions")
async def suggestions():
    return {"names": db.suggestions()}


# ---- recipes ----------------------------------------------------------------------

class RecipeIn(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    description: str = ""
    source_url: str | None = None
    servings: str = ""
    prep_time: int | str | None = None
    cook_time: int | str | None = None
    total_time: int | str | None = None
    ingredients: list[str] = []
    instructions: list[str] = []
    notes: str = ""
    tags: list[str] = []
    favorite: bool = False
    rating: int | None = Field(default=None, ge=1, le=5)


class RecipePatch(BaseModel):
    title: str | None = Field(default=None, max_length=200)
    description: str | None = None
    source_url: str | None = None
    servings: str | None = None
    prep_time: int | str | None = None
    cook_time: int | str | None = None
    total_time: int | str | None = None
    ingredients: list[str] | None = None
    instructions: list[str] | None = None
    notes: str | None = None
    tags: list[str] | None = None
    favorite: bool | None = None
    rating: int | None = Field(default=None, ge=1, le=5)  # null takes the rating off


class UrlIn(BaseModel):
    url: str = Field(min_length=4, max_length=2000)


class PageIn(BaseModel):
    """A page the iPhone Shortcut read in Safari, pasted into the app."""
    url: str = Field(min_length=4, max_length=2000)
    html: str = Field(min_length=20, max_length=MAX_PAGE_CHARS)


class PlanIn(BaseModel):
    planned: bool
    # Taking a recipe off: was it cooked? Family Panel doesn't say, and only takes one off with Cooked it.
    made: bool = True


class HistoryPatch(BaseModel):
    made: bool | None = None
    day: date | None = None


class ToListIn(BaseModel):
    list_id: int
    ingredients: list[str] = Field(min_length=1, max_length=200)


_EXT = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif",
        "image/avif": ".avif", "image/heic": ".heic"}


def _image_ext(data: bytes, ctype: str | None = None) -> str | None:
    if ctype in _EXT:
        return _EXT[ctype]
    if data[:3] == b"\xff\xd8\xff":
        return ".jpg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return ".png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return ".gif"
    if data[4:12] in (b"ftypavif", b"ftypheic", b"ftypmif1"):
        return ".avif" if data[8:12] == b"avif" else ".heic"
    return None


def _save_image(data: bytes | None, ctype: str | None = None) -> str | None:
    if not data or len(data) > importers.MAX_IMAGE_BYTES:
        return None
    ext = _image_ext(data, ctype)
    if not ext:
        return None
    name = secrets.token_hex(12) + ext
    (IMAGE_DIR / name).write_bytes(data)
    return name


def _delete_image(name: str | None):
    if name and "/" not in name and "\\" not in name:
        (IMAGE_DIR / name).unlink(missing_ok=True)


def _store_imported(r: dict) -> int:
    image = _save_image(r.pop("image_bytes", None))
    url = r.pop("image_url", None)
    if not image and url:
        got = importers.download_image(url)
        if got:
            image = _save_image(*got)
    r["image"] = image
    try:
        return db.create_recipe(r)
    except Exception:
        _delete_image(image)
        raise


@app.get("/api/recipes")
async def list_recipes(q: str = ""):
    return {"recipes": db.recipes(q)}


@app.get("/api/recipes/{recipe_id}")
async def get_recipe(recipe_id: int):
    return db.recipe(recipe_id)


@app.post("/api/recipes", status_code=201)
async def create_recipe(body: RecipeIn):
    rid = db.create_recipe(body.model_dump())
    await hub.changed()
    return {"id": rid}


@app.patch("/api/recipes/{recipe_id}")
async def update_recipe(recipe_id: int, body: RecipePatch):
    db.update_recipe(recipe_id, body.model_dump(exclude_unset=True))
    await hub.changed()
    return {"ok": True}


@app.delete("/api/recipes/{recipe_id}")
async def delete_recipe(recipe_id: int):
    _delete_image(db.delete_recipe(recipe_id))
    await hub.changed()
    return {"ok": True}


@app.post("/api/recipes/{recipe_id}/photo")
async def set_photo(recipe_id: int, file: UploadFile = File(...)):
    data = await file.read(importers.MAX_IMAGE_BYTES + 1)
    if len(data) > importers.MAX_IMAGE_BYTES:
        raise HTTPException(413, "That photo is over 10 MB. Pick a smaller one.")
    old = db.recipe(recipe_id)["image"]
    name = _save_image(data, file.content_type)
    if not name:
        raise HTTPException(415, "That file isn't a photo this app can show (use JPEG, PNG or WebP).")
    db.update_recipe(recipe_id, {"image": name})
    _delete_image(old)
    await hub.changed()
    return {"image": name}


@app.post("/api/recipes/import-url", status_code=201)
async def import_url(body: UrlIn):
    url = importers.check_url(body.url)
    existing = db.find_recipe_by_url(url)
    if existing:
        return JSONResponse({"id": existing, "existing": True}, 200)
    recipe = await run_in_threadpool(importers.from_url, url)
    existing = db.find_recipe_by_url(recipe["source_url"] or url)
    if existing:
        return JSONResponse({"id": existing, "existing": True}, 200)
    rid = await run_in_threadpool(_store_imported, recipe)
    await hub.changed()
    return {"id": rid, "existing": False}


@app.post("/api/recipes/import-page", status_code=201)
async def import_page(body: PageIn):
    """A page the phone already loaded, pasted from the Shortcut."""
    out = await add_page(body)
    await hub.changed()
    return JSONResponse(out, 200) if out["existing"] else out


async def add_page(body: PageIn) -> dict:
    """Works for sites that turn away the app's own requests, since the person's browser fetched the page."""
    url = importers.check_url(body.url)
    recipe = await run_in_threadpool(importers.from_html, body.html, url)
    existing = db.find_recipe_by_url(recipe["source_url"] or url) or db.find_recipe_by_url(url)
    if existing:
        return {"id": existing, "existing": True}
    return {"id": await run_in_threadpool(_store_imported, recipe), "existing": False}


class TextIn(BaseModel):
    text: str = Field(max_length=importers.MAX_TEXT_CHARS * 2)


@app.post("/api/recipes/import-text", status_code=201)
async def import_text(body: TextIn):
    """Pasted words: a video's caption, an email, a note, Live Text copied from a photo or PDF."""
    recipe = await run_in_threadpool(importers.from_text, body.text)
    rid = await run_in_threadpool(_store_imported, recipe)
    await hub.changed()
    return {"id": rid, "existing": False}


@app.get("/api/planned")
async def planned():
    return {"recipes": db.planned(full=True)}


@app.put("/api/recipes/{recipe_id}/planned")
async def set_planned(recipe_id: int, body: PlanIn, request: Request):
    user, kept = current_user(request), False
    if body.planned:
        db.plan(recipe_id, user)
    else:
        kept = db.finish_meal(recipe_id, body.made, user)
    await hub.changed()
    return {"ok": True, "in_history": kept}


@app.post("/api/recipes/{recipe_id}/made")
async def made_it(recipe_id: int, request: Request):
    """Cooked, whether or not it was on the want-to-cook list."""
    db.finish_meal(recipe_id, True, current_user(request), only_planned=False)
    await hub.changed()
    return {"ok": True}


@app.get("/api/history")
async def history():
    return {"entries": db.history()}


@app.patch("/api/history/{entry_id}")
async def update_history(entry_id: int, body: HistoryPatch):
    db.update_history(entry_id, body.made, body.day)
    await hub.changed()
    return {"ok": True}


@app.delete("/api/history/{entry_id}")
async def delete_history(entry_id: int):
    db.delete_history(entry_id)
    await hub.changed()
    return {"ok": True}


@app.post("/api/recipes/import-file")
async def import_file(file: UploadFile = File(...)):
    data = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "That file is over 200 MB. Export fewer recipes at a time.")
    recipes, problems = await run_in_threadpool(importers.from_file, file.filename or "", data)

    def store_all():
        ids = []
        for r in recipes:
            try:
                ids.append(_store_imported(r))
            except Exception as exc:
                problems.append(f"{r.get('title') or 'A recipe'}: {exc}")
        return ids

    ids = await run_in_threadpool(store_all)
    if ids:
        await hub.changed()
    return {"imported": len(ids), "ids": ids, "problems": problems[:50]}


@app.post("/api/recipes/{recipe_id}/to-list")
async def recipe_to_list(recipe_id: int, body: ToListIn, request: Request):
    db.recipe(recipe_id)  # 404 if gone
    user = current_user(request)
    added = merged = 0
    for line in body.ingredients:
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        out = db.add_item(body.list_id, line, user, recipe_id=recipe_id)
        merged += out["merged"]
        added += not out["merged"]
    if added or merged:
        db.mark_shopped(recipe_id)
    await hub.changed()
    return {"added": added, "merged": merged}


@app.get("/images/{name}")
async def image(name: str):
    if "/" in name or "\\" in name or name.startswith("."):
        raise not_found("photo")
    path = IMAGE_DIR / name
    if not path.is_file():
        raise not_found("photo")
    return FileResponse(path, headers={"Cache-Control": "public, max-age=31536000, immutable"})


@app.get("/api/export")
async def export():
    def build():
        out = []
        for r in db.all_recipes_full():
            img = r.pop("image")
            r.pop("id"), r.pop("created_at"), r.pop("updated_at")
            if img and (IMAGE_DIR / img).is_file():
                r["image_data"] = base64.b64encode((IMAGE_DIR / img).read_bytes()).decode()
            out.append(r)
        return {"format": "kitchen-list", "version": 1, "recipes": out}

    payload = await run_in_threadpool(build)
    stamp = time.strftime("%Y-%m-%d")
    return Response(json.dumps(payload), media_type="application/json",
                    headers={"Content-Disposition": f'attachment; filename="kitchen-list-recipes-{stamp}.json"'})

"""SQLite storage. One connection guarded by a lock: a household app never needs more."""
from __future__ import annotations

import json
import sqlite3
import threading
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from . import parsing

SCHEMA_VERSION = 6

# Run in order on databases older than SCHEMA_VERSION. Each step only adds; nothing is rewritten.
MIGRATIONS = {
    # 0.2.0: the "want to cook" list. NULL = not planned.
    2: ["ALTER TABLE recipes ADD COLUMN planned_at TEXT",
        "ALTER TABLE recipes ADD COLUMN planned_by TEXT",
        "CREATE INDEX IF NOT EXISTS idx_recipes_planned ON recipes(planned_at) WHERE planned_at IS NOT NULL"],
    # 0.4.0: links between list items and items on a Home Assistant to-do list (see hasync.py).
    # No foreign key on item_id: a link must outlive its item so the sync can see it was deleted.
    3: ["""CREATE TABLE todo_links (
             item_id     INTEGER NOT NULL UNIQUE,
             entity_id   TEXT    NOT NULL,
             uid         TEXT    NOT NULL,
             ha_summary  TEXT    NOT NULL,
             ha_done     INTEGER NOT NULL CHECK (ha_done IN (0, 1)),
             kl_summary  TEXT    NOT NULL,
             kl_done     INTEGER NOT NULL CHECK (kl_done IN (0, 1)),
             UNIQUE (entity_id, uid))"""],
    # 0.5.0: the note last sent with the item ("For Chicken Tacos"), so it's sent once, not every pass.
    4: ["ALTER TABLE todo_links ADD COLUMN description TEXT NOT NULL DEFAULT ''"],
    # 0.5.0: every meal an item is for. Chicken for tacos and chicken for alfredo is one line,
    # "2 Chicken, for Chicken Tacos and Chicken Alfredo". items.recipe_id stays as the first meal.
    5: ["""CREATE TABLE item_recipes (
             item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
             recipe_id  INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
             PRIMARY KEY (item_id, recipe_id))""",
        "INSERT OR IGNORE INTO item_recipes(item_id, recipe_id) SELECT id, recipe_id FROM items WHERE recipe_id IS NOT NULL"],
    # 0.10.0: star ratings, and what happened to each meal that was wanted: made, or taken off unmade.
    # recipes.shopped_at is when its groceries were last added to a list, while the meal is still ahead.
    # The title is copied so the history still reads right after a recipe is deleted.
    6: ["ALTER TABLE recipes ADD COLUMN rating INTEGER CHECK (rating IS NULL OR rating BETWEEN 1 AND 5)",
        "ALTER TABLE recipes ADD COLUMN shopped_at TEXT",
        """CREATE TABLE cook_history (
             id          INTEGER PRIMARY KEY,
             recipe_id   INTEGER REFERENCES recipes(id) ON DELETE SET NULL,
             title       TEXT    NOT NULL,
             made        INTEGER NOT NULL CHECK (made IN (0, 1)),
             wanted_at   TEXT,
             wanted_by   TEXT,
             shopped_at  TEXT,
             ended_at    TEXT    NOT NULL,
             ended_by    TEXT)""",
        "CREATE INDEX idx_cook_history_recipe ON cook_history(recipe_id)",
        """UPDATE recipes SET shopped_at = (SELECT MIN(i.created_at) FROM items i JOIN item_recipes ir
             ON ir.item_id = i.id WHERE ir.recipe_id = recipes.id) WHERE planned_at IS NOT NULL"""],
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS lists (
    id          INTEGER PRIMARY KEY,
    name        TEXT    NOT NULL CHECK (length(trim(name)) > 0),
    position    INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS recipes (
    id            INTEGER PRIMARY KEY,
    title         TEXT    NOT NULL CHECK (length(trim(title)) > 0),
    description   TEXT    NOT NULL DEFAULT '',
    source_url    TEXT,
    image         TEXT,
    servings      TEXT    NOT NULL DEFAULT '',
    prep_time     INTEGER CHECK (prep_time IS NULL OR prep_time > 0),
    cook_time     INTEGER CHECK (cook_time IS NULL OR cook_time > 0),
    total_time    INTEGER CHECK (total_time IS NULL OR total_time > 0),
    ingredients   TEXT    NOT NULL DEFAULT '[]',
    instructions  TEXT    NOT NULL DEFAULT '[]',
    notes         TEXT    NOT NULL DEFAULT '',
    tags          TEXT    NOT NULL DEFAULT '[]',
    favorite      INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
    created_at    TEXT    NOT NULL,
    updated_at    TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
    id          INTEGER PRIMARY KEY,
    list_id     INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    name        TEXT    NOT NULL CHECK (length(trim(name)) > 0),
    name_key    TEXT    NOT NULL,
    qty         TEXT    NOT NULL DEFAULT '',
    note        TEXT    NOT NULL DEFAULT '',
    category    TEXT    NOT NULL DEFAULT 'Other',
    checked     INTEGER NOT NULL DEFAULT 0 CHECK (checked IN (0, 1)),
    checked_at  TEXT,
    checked_by  TEXT,
    added_by    TEXT,
    recipe_id   INTEGER REFERENCES recipes(id) ON DELETE SET NULL,
    created_at  TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_list ON items(list_id, checked);
CREATE INDEX IF NOT EXISTS idx_items_recipe ON items(recipe_id);

-- Remembers what you buy and which section you put it in, for suggestions and aisle sorting.
CREATE TABLE IF NOT EXISTS item_memory (
    name_key   TEXT    PRIMARY KEY,
    name       TEXT    NOT NULL,
    category   TEXT    NOT NULL,
    uses       INTEGER NOT NULL DEFAULT 1,
    last_used  TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
);
"""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _age(stamp: str) -> timedelta:
    return datetime.now(timezone.utc) - datetime.fromisoformat(stamp)


class NotFound(Exception):
    pass


class Database:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA foreign_keys = ON")
        self.conn.execute("PRAGMA journal_mode = WAL")
        self.lock = threading.RLock()
        with self.lock:
            self.conn.executescript(SCHEMA)
            # SCHEMA is the version-1 layout; a new database starts at 1 and migrates up like an old one.
            self.conn.execute("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '1')")
            self._migrate()
            if not self.conn.execute("SELECT 1 FROM lists LIMIT 1").fetchone():
                self.conn.execute(
                    "INSERT INTO lists(name, position, created_at) VALUES ('Groceries', 0, ?)",
                    (now(),),
                )

    def _migrate(self) -> None:
        version = int(self._one("SELECT value FROM meta WHERE key = 'schema_version'")[0])
        for target in sorted(v for v in MIGRATIONS if v > version):
            with self._tx():
                for sql in MIGRATIONS[target]:
                    self.conn.execute(sql)
                self.conn.execute("UPDATE meta SET value = ? WHERE key = 'schema_version'", (str(target),))

    # ---- helpers -------------------------------------------------------------
    def _tx(self):
        return _Tx(self)

    def _one(self, sql, args=()):
        return self.conn.execute(sql, args).fetchone()

    def _all(self, sql, args=()):
        return self.conn.execute(sql, args).fetchall()

    # ---- lists ----------------------------------------------------------------
    def lists(self) -> list[dict]:
        with self.lock:
            rows = self._all(
                """SELECT l.id, l.name,
                          (SELECT COUNT(*) FROM items i WHERE i.list_id = l.id AND i.checked = 0) AS remaining
                   FROM lists l ORDER BY l.position, l.id"""
            )
            return [dict(r) for r in rows]

    def create_list(self, name: str) -> dict:
        with self._tx():
            pos = self._one("SELECT COALESCE(MAX(position), -1) + 1 FROM lists")[0]
            cur = self.conn.execute(
                "INSERT INTO lists(name, position, created_at) VALUES (?, ?, ?)",
                (name.strip(), pos, now()),
            )
            return {"id": cur.lastrowid, "name": name.strip(), "remaining": 0}

    def rename_list(self, list_id: int, name: str) -> None:
        with self._tx():
            if self.conn.execute("UPDATE lists SET name = ? WHERE id = ?", (name.strip(), list_id)).rowcount == 0:
                raise NotFound("list")

    def delete_list(self, list_id: int) -> None:
        with self._tx():
            if self._one("SELECT COUNT(*) FROM lists")[0] <= 1:
                raise ValueError("Keep at least one list.")
            if self.conn.execute("DELETE FROM lists WHERE id = ?", (list_id,)).rowcount == 0:
                raise NotFound("list")

    def _require_list(self, list_id: int) -> None:
        if not self._one("SELECT 1 FROM lists WHERE id = ?", (list_id,)):
            raise NotFound("list")

    # ---- items ----------------------------------------------------------------
    def items(self, list_id: int) -> list[dict]:
        with self.lock:
            self._require_list(list_id)
            rows = self._all(
                """SELECT i.id, i.name, i.qty, i.note, i.category, i.checked, i.checked_at,
                          i.checked_by, i.added_by, i.recipe_id, r.title AS recipe_title, i.created_at,
                          (SELECT json_group_array(t.title) FROM
                             (SELECT r2.title FROM item_recipes ir JOIN recipes r2 ON r2.id = ir.recipe_id
                              WHERE ir.item_id = i.id ORDER BY ir.rowid) t) AS recipe_titles
                   FROM items i LEFT JOIN recipes r ON r.id = i.recipe_id
                   WHERE i.list_id = ?
                   ORDER BY i.checked, i.created_at, i.id""",
                (list_id,),
            )
            return [dict(r, checked=bool(r["checked"]), recipe_titles=json.loads(r["recipe_titles"] or "[]"))
                    for r in rows]

    def item(self, item_id: int) -> dict:
        with self.lock:
            row = self._one("SELECT id, list_id, name, qty, note, checked FROM items WHERE id = ?", (item_id,))
            if not row:
                raise NotFound("item")
            return dict(row, checked=bool(row["checked"]))

    def _category_for(self, key: str, name: str) -> str:
        row = self._one("SELECT category FROM item_memory WHERE name_key = ?", (key,))
        return row["category"] if row else parsing.guess_category(name)

    def _remember(self, key: str, name: str, category: str) -> None:
        self.conn.execute(
            """INSERT INTO item_memory(name_key, name, category, uses, last_used)
               VALUES (?, ?, ?, 1, ?)
               ON CONFLICT(name_key) DO UPDATE SET
                   name = excluded.name, category = excluded.category,
                   uses = item_memory.uses + 1, last_used = excluded.last_used""",
            (key, name, category, now()),
        )

    def add_item(self, list_id: int, text: str, user: str | None,
                 recipe_id: int | None = None, category: str | None = None) -> dict:
        """Add a typed line. If the same thing is already on the list, combine quantities."""
        parsed = parsing.parse_item(text)
        key = parsing.name_key(parsed["name"])
        with self._tx():
            self._require_list(list_id)
            existing = self._one(
                "SELECT id, qty, note FROM items WHERE list_id = ? AND name_key = ? AND checked = 0",
                (list_id, key),
            )
            if existing:
                qty = parsing.merge_qty(existing["qty"], parsed["qty"])
                if not parsed["qty"] and not existing["qty"]:
                    qty = ""
                # Another meal needs the same thing and neither says how much: count it per meal,
                # so chicken for two dinners reads "2 Chicken". (Typing "milk" twice still means milk.)
                new_meal = recipe_id is not None and not self._one(
                    "SELECT 1 FROM item_recipes WHERE item_id = ? AND recipe_id = ?", (existing["id"], recipe_id))
                if new_meal and not parsed["qty"] and (not existing["qty"] or existing["qty"].isdigit()):
                    qty = str(int(existing["qty"] or 1) + 1)
                self.conn.execute("UPDATE items SET qty = ? WHERE id = ?", (qty, existing["id"]))
                item_id, merged = existing["id"], True
            else:
                cat = category if category in parsing.CATEGORIES else self._category_for(key, parsed["name"])
                cur = self.conn.execute(
                    """INSERT INTO items(list_id, name, name_key, qty, note, category, added_by, recipe_id, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (list_id, parsed["name"], key, parsed["qty"], parsed["note"], cat, user, recipe_id, now()),
                )
                item_id, merged = cur.lastrowid, False
                self._remember(key, parsed["name"], cat)
            if recipe_id is not None:
                self.conn.execute("INSERT OR IGNORE INTO item_recipes(item_id, recipe_id) VALUES (?, ?)",
                                  (item_id, recipe_id))
            return {"id": item_id, "merged": merged}

    def update_item(self, item_id: int, changes: dict, user: str | None) -> None:
        with self._tx():
            row = self._one("SELECT * FROM items WHERE id = ?", (item_id,))
            if not row:
                raise NotFound("item")
            sets, args = [], []
            if "name" in changes and changes["name"].strip():
                name = changes["name"].strip()
                sets += ["name = ?", "name_key = ?"]
                args += [name, parsing.name_key(name)]
            for field in ("qty", "note"):
                if field in changes:
                    sets.append(f"{field} = ?")
                    args.append(changes[field].strip())
            if "category" in changes:
                if changes["category"] not in parsing.CATEGORIES:
                    raise ValueError("Unknown section.")
                sets.append("category = ?")
                args.append(changes["category"])
            if "checked" in changes:
                checked = bool(changes["checked"])
                sets += ["checked = ?", "checked_at = ?", "checked_by = ?"]
                args += [int(checked), now() if checked else None, user if checked else None]
            if not sets:
                return
            self.conn.execute(f"UPDATE items SET {', '.join(sets)} WHERE id = ?", (*args, item_id))
            if "category" in changes or "name" in changes:
                new = self._one("SELECT name, name_key, category FROM items WHERE id = ?", (item_id,))
                self._remember(new["name_key"], new["name"], new["category"])

    def delete_item(self, item_id: int) -> None:
        with self._tx():
            if self.conn.execute("DELETE FROM items WHERE id = ?", (item_id,)).rowcount == 0:
                raise NotFound("item")

    def clear_checked(self, list_id: int) -> int:
        with self._tx():
            self._require_list(list_id)
            return self.conn.execute("DELETE FROM items WHERE list_id = ? AND checked = 1", (list_id,)).rowcount

    # ---- links to a Home Assistant to-do list (hasync.py) -------------------------
    def todo_links(self, entity_id: str) -> list[dict]:
        with self.lock:
            return [dict(r) for r in self._all("SELECT * FROM todo_links WHERE entity_id = ?", (entity_id,))]

    def save_todo_link(self, link: dict) -> None:
        with self._tx():
            old = self._one("SELECT description FROM todo_links WHERE item_id = ? AND entity_id = ? AND uid = ?",
                            (link["item_id"], link["entity_id"], link["uid"]))
            self.conn.execute("DELETE FROM todo_links WHERE item_id = ? OR (entity_id = ? AND uid = ?)",
                              (link["item_id"], link["entity_id"], link["uid"]))
            self.conn.execute(
                """INSERT INTO todo_links(item_id, entity_id, uid, ha_summary, ha_done, kl_summary, kl_done, description)
                   VALUES (:item_id, :entity_id, :uid, :ha_summary, :ha_done, :kl_summary, :kl_done, :description)""",
                {**link, "ha_done": int(link["ha_done"]), "kl_done": int(link["kl_done"]),
                 "description": old["description"] if old else ""})

    def set_todo_link_description(self, item_id: int, description: str) -> None:
        with self._tx():
            self.conn.execute("UPDATE todo_links SET description = ? WHERE item_id = ?", (description, item_id))

    def drop_todo_link(self, item_id: int) -> None:
        with self._tx():
            self.conn.execute("DELETE FROM todo_links WHERE item_id = ?", (item_id,))

    def suggestions(self, limit: int = 400) -> list[str]:
        with self.lock:
            rows = self._all("SELECT name FROM item_memory ORDER BY uses DESC, last_used DESC LIMIT ?", (limit,))
            return [r["name"] for r in rows]

    # ---- recipes --------------------------------------------------------------
    _RECIPE_FIELDS = ("title", "description", "source_url", "image", "servings", "prep_time",
                      "cook_time", "total_time", "ingredients", "instructions", "notes", "tags", "favorite",
                      "rating")

    @staticmethod
    def _recipe_out(row: sqlite3.Row) -> dict:
        d = dict(row)
        for f in ("ingredients", "instructions", "tags"):
            d[f] = json.loads(d[f])
        d["favorite"] = bool(d["favorite"])
        return d

    def recipes(self, q: str = "") -> list[dict]:
        with self.lock:
            sql = "SELECT id, title, image, total_time, prep_time, cook_time, tags, favorite, rating, planned_at FROM recipes"
            args: tuple = ()
            if q.strip():
                sql += " WHERE title LIKE ? OR ingredients LIKE ? OR tags LIKE ?"
                like = f"%{q.strip()}%"
                args = (like, like, like)
            sql += " ORDER BY favorite DESC, title COLLATE NOCASE"
            out = []
            for r in self._all(sql, args):
                d = dict(r)
                d["tags"] = json.loads(d["tags"])
                d["favorite"] = bool(d["favorite"])
                out.append(d)
            return out

    def recipe(self, recipe_id: int) -> dict:
        with self.lock:
            row = self._one("SELECT * FROM recipes WHERE id = ?", (recipe_id,))
            if not row:
                raise NotFound("recipe")
            made = self._one("SELECT COUNT(*) AS n, MAX(ended_at) AS last FROM cook_history WHERE recipe_id = ? AND made = 1",
                             (recipe_id,))
            return {**self._recipe_out(row), "made_count": made["n"], "last_made": made["last"]}

    @classmethod
    def _clean_recipe(cls, data: dict) -> dict:
        clean = {}
        for f in cls._RECIPE_FIELDS:
            if f not in data:
                continue
            v = data[f]
            if f in ("ingredients", "instructions", "tags"):
                v = json.dumps([str(x).strip() for x in (v or []) if str(x).strip()])
            elif f in ("prep_time", "cook_time", "total_time"):
                v = parsing.parse_minutes(v)
            elif f == "favorite":
                v = int(bool(v))
            elif f == "rating":
                if v is not None and (isinstance(v, bool) or v not in (1, 2, 3, 4, 5)):
                    raise ValueError("A rating is 1 to 5 stars.")
            elif v is None and f in ("source_url", "image"):
                v = None
            else:
                v = str(v or "").strip()
            clean[f] = v
        return clean

    def create_recipe(self, data: dict) -> int:
        clean = self._clean_recipe(data)
        if not clean.get("title"):
            raise ValueError("A recipe needs a title.")
        ts = now()
        clean.update(created_at=ts, updated_at=ts)
        cols = ", ".join(clean)
        marks = ", ".join("?" for _ in clean)
        with self._tx():
            return self.conn.execute(f"INSERT INTO recipes({cols}) VALUES ({marks})", tuple(clean.values())).lastrowid

    def update_recipe(self, recipe_id: int, data: dict) -> None:
        clean = self._clean_recipe(data)
        if "title" in clean and not clean["title"]:
            raise ValueError("A recipe needs a title.")
        clean["updated_at"] = now()
        sets = ", ".join(f"{k} = ?" for k in clean)
        with self._tx():
            if self.conn.execute(f"UPDATE recipes SET {sets} WHERE id = ?", (*clean.values(), recipe_id)).rowcount == 0:
                raise NotFound("recipe")

    def delete_recipe(self, recipe_id: int) -> str | None:
        with self._tx():
            row = self._one("SELECT image FROM recipes WHERE id = ?", (recipe_id,))
            if not row:
                raise NotFound("recipe")
            self.conn.execute("DELETE FROM recipes WHERE id = ?", (recipe_id,))
            return row["image"]

    # ---- want to cook ---------------------------------------------------------
    def plan(self, recipe_id: int, user: str | None) -> None:
        with self._tx():
            row = self._one("SELECT planned_at, shopped_at FROM recipes WHERE id = ?", (recipe_id,))
            if not row:
                raise NotFound("recipe")
            if row["planned_at"]:
                return  # already on the list: keep its place and who put it there
            # Wanted again after being taken off unmade: it isn't a forgotten meal any more, so its
            # history line goes, and what it knew about the groceries comes back.
            old = self._one("SELECT id, shopped_at FROM cook_history WHERE recipe_id = ? AND made = 0 "
                            "ORDER BY ended_at DESC, id DESC LIMIT 1", (recipe_id,))
            shopped = old["shopped_at"] if old else row["shopped_at"]
            if old:
                self.conn.execute("DELETE FROM cook_history WHERE id = ?", (old["id"],))
            elif shopped and _age(shopped) > timedelta(days=14):
                shopped = None  # groceries from an older round
            self.conn.execute("UPDATE recipes SET planned_at = ?, planned_by = ?, shopped_at = ? WHERE id = ?",
                              (datetime.now(timezone.utc).isoformat(timespec="microseconds"), user, shopped, recipe_id))

    def finish_meal(self, recipe_id: int, made: bool, user: str | None, only_planned: bool = True) -> bool:
        """The meal was made, or it comes off the list without being made. True if history kept it."""
        with self._tx():
            row = self._one("SELECT title, planned_at, planned_by, shopped_at FROM recipes WHERE id = ?", (recipe_id,))
            if not row:
                raise NotFound("recipe")
            if not row["planned_at"]:
                if only_planned or not made:
                    return False  # another phone already did this
                last = self._one("SELECT MAX(ended_at) FROM cook_history WHERE recipe_id = ? AND made = 1", (recipe_id,))[0]
                if last and _age(last) < timedelta(hours=2):
                    return False  # the same meal, tapped twice
            # Tapped on and straight back off, with nothing bought for it: not worth remembering.
            keep = made or bool(row["shopped_at"]) or _age(row["planned_at"]) > timedelta(hours=1)
            if keep:
                self.conn.execute(
                    """INSERT INTO cook_history(recipe_id, title, made, wanted_at, wanted_by, shopped_at, ended_at, ended_by)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                    (recipe_id, row["title"], int(made), row["planned_at"], row["planned_by"], row["shopped_at"], now(), user))
            self.conn.execute("UPDATE recipes SET planned_at = NULL, planned_by = NULL, shopped_at = NULL WHERE id = ?",
                              (recipe_id,))
            return keep

    def mark_shopped(self, recipe_id: int) -> None:
        with self._tx():
            self.conn.execute("UPDATE recipes SET shopped_at = ? WHERE id = ?", (now(), recipe_id))

    # ---- cooking history --------------------------------------------------------
    def history(self, limit: int = 500) -> list[dict]:
        with self.lock:
            rows = self._all(
                """SELECT h.*, COALESCE(r.title, h.title) AS title, r.image, r.rating, r.planned_at
                   FROM cook_history h LEFT JOIN recipes r ON r.id = h.recipe_id
                   ORDER BY h.ended_at DESC, h.id DESC LIMIT ?""", (limit,))
            return [dict(r, made=bool(r["made"])) for r in rows]

    def update_history(self, entry_id: int, made: bool | None, day: date | None) -> None:
        with self._tx():
            row = self._one("SELECT made, ended_at FROM cook_history WHERE id = ?", (entry_id,))
            if not row:
                raise NotFound("history entry")
            ended = f"{day.isoformat()}T17:00:00+00:00" if day else row["ended_at"]  # midday in the US
            self.conn.execute("UPDATE cook_history SET made = ?, ended_at = ? WHERE id = ?",
                              (row["made"] if made is None else int(made), ended, entry_id))

    def delete_history(self, entry_id: int) -> None:
        with self._tx():
            if self.conn.execute("DELETE FROM cook_history WHERE id = ?", (entry_id,)).rowcount == 0:
                raise NotFound("history entry")

    def planned(self, full: bool = False) -> list[dict]:
        """Recipes on the want-to-cook list, oldest first (the order they were picked)."""
        with self.lock:
            if full:
                rows = self._all("SELECT * FROM recipes WHERE planned_at IS NOT NULL ORDER BY planned_at, id")
                return [self._recipe_out(r) for r in rows]
            rows = self._all("SELECT id, title FROM recipes WHERE planned_at IS NOT NULL ORDER BY planned_at, id")
            return [dict(r) for r in rows]

    def find_recipe_by_url(self, url: str) -> int | None:
        with self.lock:
            row = self._one("SELECT id FROM recipes WHERE source_url = ?", (url,))
            return row["id"] if row else None

    def all_recipes_full(self) -> list[dict]:
        with self.lock:
            return [self._recipe_out(r) for r in self._all("SELECT * FROM recipes ORDER BY id")]


class _Tx:
    """BEGIN IMMEDIATE ... COMMIT under the lock, so a multi-statement change is all or nothing."""

    def __init__(self, db: Database):
        self.db = db

    def __enter__(self):
        self.db.lock.acquire()
        self.db.conn.execute("BEGIN IMMEDIATE")
        return self

    def __exit__(self, exc_type, exc, tb):
        try:
            self.db.conn.execute("ROLLBACK" if exc_type else "COMMIT")
        finally:
            self.db.lock.release()
        return False

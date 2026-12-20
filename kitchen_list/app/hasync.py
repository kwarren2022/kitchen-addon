"""Two-way sync between one Kitchen List list and a Home Assistant to-do list (todo.shopping_list).

The iPhone Home Assistant app can sync that to-do list with Apple Reminders, so this makes
Reminders <-> Shopping list <-> Kitchen List.

How it works: every linked pair remembers what each side looked like after the last sync
(todo_links: ha_summary/ha_done and kl_summary/kl_done). Each pass compares both sides with that
snapshot, so it can tell which side changed, and whether an item was deleted or is new.
- Changed on one side: copied to the other. Changed on both: Kitchen List wins.
- Deleted on one side: deleted on the other.
- New and not done: matched to an unlinked item with the same name on the other side, else copied.
- New and already done (ticked off): left alone. Those are history, like the hundreds of
  ticked-off items already on the Shopping list; copying them would only clutter.
"""
from __future__ import annotations

import json
import logging
import os
import time
from dataclasses import dataclass, field
from pathlib import Path

import requests

from . import parsing
from .db import Database, NotFound

log = logging.getLogger("kitchen.sync")

ADDED_BY = "Home Assistant"
SET_DESCRIPTION = 64  # TodoListEntityFeature.SET_DESCRIPTION_ON_ITEM


def meals_text(titles: list[str]) -> str:
    """'Tacos', 'Tacos and Alfredo', 'Tacos, Alfredo and Soup'."""
    titles = [t for t in titles if t]
    return titles[0] if len(titles) == 1 else ", ".join(titles[:-1]) + " and " + titles[-1] if titles else ""


def item_description(item: dict) -> str:
    """The note sent with an item (Reminders shows it under the title): which meals it's for."""
    titles = item.get("recipe_titles") or ([item["recipe_title"]] if item.get("recipe_title") else [])
    return f"For {meals_text(titles)}" if titles else ""  # shown as "added by" / "checked by" for changes that came from the to-do list


def item_summary(item: dict) -> str:
    """One list item as one line of text, the way you'd type it: '2 lb Chicken, boneless'."""
    text = f"{item.get('qty') or ''} {item['name']}".strip()
    if item.get("note"):
        text += f", {item['note']}"
    return text


class HAError(Exception):
    """Home Assistant couldn't be reached or refused the call. The pass stops and retries later."""


class HAClient:
    """The few to-do services the sync needs, over Home Assistant's REST API."""

    def __init__(self, base_url: str, token: str, timeout: float = 15):
        self.base = base_url.rstrip("/")
        self.session = requests.Session()
        self.session.headers["Authorization"] = f"Bearer {token}"
        self.timeout = timeout

    def _call(self, service: str, data: dict, want_response: bool = False):
        url = f"{self.base}/services/todo/{service}" + ("?return_response" if want_response else "")
        try:
            resp = self.session.post(url, json=data, timeout=self.timeout)
        except requests.RequestException as exc:
            raise HAError(f"can't reach Home Assistant ({exc.__class__.__name__})") from exc
        if resp.status_code >= 400:
            raise HAError(f"Home Assistant answered {resp.status_code} to todo.{service}: {resp.text[:200]}")
        return resp.json() if want_response else None

    def get_items(self, entity_id: str) -> list[dict]:
        out = self._call("get_items", {"entity_id": entity_id, "status": ["needs_action", "completed"]}, True)
        try:
            return out["service_response"][entity_id]["items"]
        except (KeyError, TypeError) as exc:
            raise HAError(f"{entity_id} wasn't found in Home Assistant") from exc

    def add(self, entity_id: str, summary: str) -> None:
        self._call("add_item", {"entity_id": entity_id, "item": summary})

    def update(self, entity_id: str, uid: str, summary: str | None = None, done: bool | None = None,
               description: str | None = None) -> None:
        data = {"entity_id": entity_id, "item": uid}
        if summary is not None:
            data["rename"] = summary
        if done is not None:
            data["status"] = "completed" if done else "needs_action"
        if description is not None:
            data["description"] = description
        self._call("update_item", data)

    def supports_description(self, entity_id: str) -> bool:
        """Whether items on this to-do list can carry a note. Local To-do lists can; the built-in
        Shopping list can't (it stores only a name and done/not done)."""
        try:
            resp = self.session.get(f"{self.base}/states/{entity_id}", timeout=self.timeout)
        except requests.RequestException as exc:
            raise HAError(f"can't reach Home Assistant ({exc.__class__.__name__})") from exc
        if resp.status_code >= 400:
            raise HAError(f"{entity_id} wasn't found in Home Assistant ({resp.status_code})")
        return bool(int(resp.json().get("attributes", {}).get("supported_features") or 0) & SET_DESCRIPTION)

    def remove(self, entity_id: str, uids: list[str]) -> None:
        if uids:
            self._call("remove_item", {"entity_id": entity_id, "item": uids})


@dataclass
class SyncStatus:
    entity_id: str = ""
    list_name: str = ""
    ok: bool | None = None       # None until the first pass ran
    last_ok: float | None = None
    error: str = ""
    notes: bool | None = None    # whether the to-do list can carry each item's meal as a note
    counts: dict = field(default_factory=dict)

    def public(self) -> dict | None:
        if not self.entity_id:
            return None
        return {"entity_id": self.entity_id, "list": self.list_name, "ok": self.ok,
                "last_ok": self.last_ok, "error": self.error, "notes": self.notes}


class TodoSync:
    def __init__(self, db: Database, ha, entity_id: str, list_name: str = ""):
        self.db, self.ha, self.entity_id, self.list_name = db, ha, entity_id, list_name.strip()
        self.status = SyncStatus(entity_id=entity_id)

    def _list_id(self) -> int:
        lists = self.db.lists()
        for l in lists:
            if self.list_name and l["name"].strip().lower() == self.list_name.lower():
                return l["id"]
        return lists[0]["id"]

    def run_once(self) -> bool:
        """One pass. Returns True when the Kitchen List side changed (so phones should re-fetch)."""
        try:
            changed = self._pass()
        except HAError as exc:
            if self.status.ok is not False or self.status.error != str(exc):
                log.warning("Shopping list sync paused: %s", exc)
            self.status.ok, self.status.error = False, str(exc)
            return False
        if self.status.ok is False:
            log.info("Shopping list sync working again")
        self.status.ok, self.status.error, self.status.last_ok = True, "", time.time()
        return changed

    def _pass(self) -> bool:
        ent = self.entity_id
        list_id = self._list_id()
        self.status.list_name = next(l["name"] for l in self.db.lists() if l["id"] == list_id)
        ha_items = {i["uid"]: i for i in self.ha.get_items(ent)}
        kl_items = {i["id"]: i for i in self.db.items(list_id)}
        links = self.db.todo_links(ent)
        linked_uids = {l["uid"] for l in links}
        linked_ids = {l["item_id"] for l in links}
        kl_changed = False
        n = {"to_ha": 0, "to_kl": 0}

        def ha_done(h):
            return h.get("status") == "completed"

        def snapshot(item_id, uid, ha_summary, ha_is_done):
            kl = self.db.item(item_id)
            self.db.save_todo_link({"item_id": item_id, "entity_id": ent, "uid": uid,
                                    "ha_summary": ha_summary, "ha_done": ha_is_done,
                                    "kl_summary": item_summary(kl), "kl_done": kl["checked"]})

        def apply_to_kl(item_id, summary, done, rename):
            nonlocal kl_changed
            changes = {}
            if rename:
                p = parsing.parse_item(summary)
                changes.update(name=p["name"] or summary, qty=p["qty"], note=p["note"])
            if done is not None:
                changes["checked"] = done
            if changes:
                self.db.update_item(item_id, changes, ADDED_BY)
                kl_changed = True
                n["to_kl"] += 1

        # 1. Pairs we already know about.
        for link in links:
            item_id, uid = link["item_id"], link["uid"]
            kl, ha = kl_items.get(item_id), ha_items.get(uid)
            if kl is None and ha is None:
                self.db.drop_todo_link(item_id)
            elif kl is None:                       # deleted in Kitchen List
                self.ha.remove(ent, [uid])
                self.db.drop_todo_link(item_id)
                n["to_ha"] += 1
            elif ha is None:                       # deleted on the to-do list (or in Reminders)
                try:
                    self.db.delete_item(item_id)
                    kl_changed = True
                    n["to_kl"] += 1
                except NotFound:
                    pass
                self.db.drop_todo_link(item_id)
            else:
                kl_sum, kl_done = item_summary(kl), bool(kl["checked"])
                ha_sum, ha_is_done = ha["summary"], ha_done(ha)
                kl_moved = kl_sum != link["kl_summary"] or kl_done != bool(link["kl_done"])
                ha_moved = ha_sum != link["ha_summary"] or ha_is_done != bool(link["ha_done"])
                if kl_moved:                       # Kitchen List wins a tie
                    new_sum = kl_sum if kl_sum != link["kl_summary"] else None
                    new_done = kl_done if kl_done != ha_is_done else None
                    if new_sum is not None or new_done is not None:
                        self.ha.update(ent, uid, summary=new_sum, done=new_done)
                        n["to_ha"] += 1
                    snapshot(item_id, uid, new_sum if new_sum is not None else ha_sum,
                             new_done if new_done is not None else ha_is_done)
                elif ha_moved:
                    apply_to_kl(item_id, ha_sum, ha_is_done if ha_is_done != kl_done else None,
                                rename=ha_sum != link["ha_summary"])
                    snapshot(item_id, uid, ha_sum, ha_is_done)

        # 2. New on the to-do list: link to the same thing in Kitchen List, or add it.
        free_kl = {}
        for item in self.db.items(list_id):
            if item["id"] not in linked_ids and not item["checked"]:
                free_kl.setdefault(parsing.name_key(item["name"]), item["id"])
        relinked = {l["item_id"] for l in self.db.todo_links(ent)}
        for uid, ha in ha_items.items():
            if uid in linked_uids or ha_done(ha) or not ha["summary"].strip():
                continue
            key = parsing.name_key(parsing.parse_item(ha["summary"])["name"] or ha["summary"])
            item_id = free_kl.pop(key, None)
            if item_id is None:
                out = self.db.add_item(list_id, ha["summary"], ADDED_BY)
                item_id = out["id"]
                kl_changed = True
                n["to_kl"] += 1
                if item_id in relinked:            # merged into an item that's already linked: a duplicate
                    self.ha.remove(ent, [uid])
                    continue
            relinked.add(item_id)
            snapshot(item_id, uid, ha["summary"], False)

        # 3. New in Kitchen List: add to the to-do list, then find the new item's uid.
        new_kl = [i for i in self.db.items(list_id) if i["id"] not in relinked and not i["checked"]]
        if new_kl:
            for item in new_kl:
                self.ha.add(ent, item_summary(item))
                n["to_ha"] += 1
            known = {l["uid"] for l in self.db.todo_links(ent)}
            fresh = [h for h in self.ha.get_items(ent) if h["uid"] not in known and not ha_done(h)]
            for item in new_kl:
                want = item_summary(item).strip().lower()
                match = next((h for h in fresh if h["summary"].strip().lower() == want), None)
                if match:
                    fresh.remove(match)
                    snapshot(item["id"], match["uid"], match["summary"], False)
                # No match (the to-do list reworded it?): step 2 of the next pass links it by name instead.

        # 4. Notes: tell the to-do list (and Reminders) which meal each item is for. One way only:
        # a note edited in Reminders stays until the item's meal changes in Kitchen List.
        if self.ha.supports_description(ent):
            items_now = {i["id"]: i for i in self.db.items(list_id)}
            for link in self.db.todo_links(ent):
                item = items_now.get(link["item_id"])
                want = item_description(item) if item else ""
                if item and want and want != link["description"]:
                    self.ha.update(ent, link["uid"], description=want)
                    self.db.set_todo_link_description(link["item_id"], want)
                    n["to_ha"] += 1
            self.status.notes = True
        else:
            self.status.notes = False

        self.status.counts = n
        if n["to_ha"] or n["to_kl"]:
            log.info("Shopping list sync: %d change(s) sent to %s, %d received", n["to_ha"], ent, n["to_kl"])
        return kl_changed


# ---- set-up inside Home Assistant -------------------------------------------------

def load_options(path: Path = Path("/data/options.json")) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def from_environment(db: Database) -> TodoSync | None:
    """The sync configured on the app's Configuration tab, or None when it's off or can't run here."""
    opts = load_options()
    entity = (opts.get("shopping_list_sync") or os.environ.get("SHOPPING_LIST_SYNC") or "").strip()
    if not entity:
        return None
    if not entity.startswith("todo."):
        log.warning("shopping_list_sync must be a to-do list such as todo.shopping_list, not %r. Sync is off.", entity)
        return None
    token = os.environ.get("SUPERVISOR_TOKEN")
    if not token:
        log.info("Not running inside Home Assistant (no SUPERVISOR_TOKEN); Shopping list sync is off.")
        return None
    ha = HAClient(os.environ.get("HA_API_URL", "http://supervisor/core/api"), token)
    return TodoSync(db, ha, entity, opts.get("sync_list") or "")

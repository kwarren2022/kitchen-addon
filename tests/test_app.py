"""Run with:  pytest tests   (from the kitchen-addon folder, with kitchen_list/requirements.txt installed)"""
import base64
import gzip
import io
import json
import os
import sys
import time
import zipfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1] / "kitchen_list"
sys.path.insert(0, str(ROOT))

from app import importers, parsing  # noqa: E402

PNG_1PX = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)


# ---- parsing ----------------------------------------------------------------

@pytest.mark.parametrize("line,name,qty,note", [
    ("2 cups flour", "Flour", "2 cups", ""),
    ("1 1/2 tsp salt", "Salt", "1 1/2 tsp", ""),
    ("½ cup sugar", "Sugar", "1/2 cup", ""),
    ("1½ cups milk", "Milk", "1 1/2 cups", ""),
    ("2 (14 oz) cans diced tomatoes, drained", "Diced tomatoes", "2 (14 oz) cans", "drained"),
    ("3 large eggs", "Eggs", "3 large", ""),
    ("1 onion, finely chopped", "Onion", "1", "finely chopped"),
    ("Milk", "Milk", "", ""),
    ("bananas x6", "Bananas", "6", ""),
    ("2 carrots", "Carrots", "2", ""),
    ("1-2 cloves garlic, minced", "Garlic", "1-2 cloves", "minced"),
    ("Salt and pepper to taste", "Salt and pepper to taste", "", ""),
    ("4 oz cream cheese (softened)", "Cream cheese", "4 oz", "softened"),
])
def test_parse_item(line, name, qty, note):
    assert parsing.parse_item(line) == {"name": name, "qty": qty, "note": note}


@pytest.mark.parametrize("name,cat", [
    ("Bananas", "Produce"), ("Sweet potatoes", "Produce"), ("Milk", "Dairy & Eggs"),
    ("Peanut butter", "Pantry"), ("Chicken thighs", "Meat & Seafood"), ("Paper towels", "Household"),
    ("Ground cumin", "Baking & Spices"), ("Ice cream", "Frozen"), ("Rice", "Pantry"),
    ("Eggplant", "Produce"), ("Mystery thing", "Other"),
])
def test_guess_category(name, cat):
    assert parsing.guess_category(name) == cat


def test_name_key_matches_plurals():
    assert parsing.name_key("Tomatoes") == parsing.name_key("tomato")
    assert parsing.name_key("Berries") == parsing.name_key("berry")
    assert parsing.name_key("Eggs") == parsing.name_key("egg")
    assert parsing.name_key("Swiss") == "swiss"


@pytest.mark.parametrize("a,b,out", [
    ("1 cup", "1/2 cup", "1 1/2 cup"),
    ("2", "3", "5"),
    ("1 lb", "2 lbs", "3 lb"),
    ("1 can", "2 cups", "1 can + 2 cups"),
    ("", "2", "2"),
    ("2", "", "2"),
])
def test_merge_qty(a, b, out):
    assert parsing.merge_qty(a, b) == out


@pytest.mark.parametrize("value,minutes", [
    ("PT1H30M", 90), ("PT45M", 45), ("1 hr 30 mins", 90), ("45 minutes", 45), ("1:15", 75),
    (20, 20), ("", None), (None, None), ("about an hour", None), ("2 hours", 120), ("P0DT0H25M", 25),
])
def test_parse_minutes(value, minutes):
    assert parsing.parse_minutes(value) == minutes


# ---- importers ---------------------------------------------------------------

RECIPE_HTML = """<html><head><title>Weeknight Chili</title>
<script type="application/ld+json">{
 "@context": "https://schema.org", "@type": "Recipe", "name": "Weeknight Chili",
 "image": ["https://example.com/chili.jpg"], "recipeYield": "6 servings",
 "prepTime": "PT15M", "cookTime": "PT45M", "totalTime": "PT1H",
 "recipeCategory": "Dinner", "recipeCuisine": "American",
 "recipeIngredient": ["1 lb ground beef", "1 onion, diced", "2 (15 oz) cans kidney beans"],
 "recipeInstructions": [{"@type": "HowToStep", "text": "Brown the beef."},
                        {"@type": "HowToStep", "text": "Add everything and simmer."}]
}</script></head><body></body></html>"""


def test_from_html_reads_schema_org():
    r = importers.from_html(RECIPE_HTML, "https://example.com/chili")
    assert r["title"] == "Weeknight Chili"
    assert r["ingredients"] == ["1 lb ground beef", "1 onion, diced", "2 (15 oz) cans kidney beans"]
    assert r["instructions"] == ["Brown the beef.", "Add everything and simmer."]
    assert r["total_time"] == 60
    assert r["image_url"] == "https://example.com/chili.jpg"
    assert "Dinner" in r["tags"]


def _page(instructions, ingredients=("1 cup flour",)):
    recipe = {"@context": "https://schema.org", "@type": "Recipe", "name": "Test",
              "recipeIngredient": list(ingredients), "recipeInstructions": instructions}
    # Real sites usually wrap the Recipe in a @graph next to WebPage and Organization entries.
    graph = {"@context": "https://schema.org", "@graph": [{"@type": "WebPage", "name": "x"}, recipe]}
    return f'<html><head><script type="application/ld+json">{json.dumps(graph)}</script></head></html>'


def test_wprm_sections_become_headings_and_labels_are_dropped():
    # Shapes seen on live WP Recipe Maker sites (Dec 2026): section names, one-word step names, "Step 1".
    html = _page([
        {"@type": "HowToSection", "name": "Make the Dough:", "itemListElement": [
            {"@type": "HowToStep", "name": "Step 1", "text": "Mix flour &amp; water."},
            {"@type": "HowToStep", "name": "skillet", "text": "Heat oil in a skillet."}]},
        {"@type": "HowToSection", "name": "Bake", "itemListElement": [
            {"@type": "HowToStep", "name": "Preheat the oven to 425°F", "text": "Line a pan with foil."},
            {"@type": "HowToStep", "name": "Bake until golden", "text": "Bake until golden, 20 minutes."},
            {"@type": "HowToTip", "text": "Cool before <b>slicing</b>."}]},
    ])
    r = importers.from_html(html, "https://example.com/bread")
    assert r["instructions"] == [
        "# Make the Dough", "Mix flour & water.", "Heat oil in a skillet.",
        "# Bake", "Preheat the oven to 425°F. Line a pan with foil.", "Bake until golden, 20 minutes.",
        "Tip: Cool before slicing.",
    ]


def test_plain_string_instructions_and_lone_heading():
    assert importers.from_html(_page("1. Stir.\n2. Serve."), "https://e.com/a")["instructions"] == ["Stir.", "Serve."]
    one_section = [{"@type": "HowToSection", "name": "Instructions",
                    "itemListElement": [{"@type": "HowToStep", "text": "Stir."}]}]
    assert importers.from_html(_page(one_section), "https://e.com/b")["instructions"] == ["Stir."]


def test_blocked_site_gets_a_useful_message(monkeypatch):
    class Resp:
        status_code, text, url = 403, "Forbidden", "https://www.blog.example/r"
    monkeypatch.setattr(importers.requests, "get", lambda *a, **k: Resp())
    with pytest.raises(importers.ImportError_, match="blog.example only opens in a real browser") as e:
        importers.from_url("https://www.blog.example/r")
    assert "print view" not in str(e.value)


def test_from_html_without_recipe_gives_clear_error():
    with pytest.raises(importers.ImportError_, match="recipe"):
        importers.from_html("<html><body>Hello</body></html>", "https://example.com/x")


def test_check_url_pulls_link_out_of_shared_text():
    assert importers.check_url("Look at this https://example.com/a/b?c=1") == "https://example.com/a/b?c=1"
    with pytest.raises(importers.ImportError_):
        importers.check_url("not a link")
    with pytest.raises(importers.ImportError_):
        importers.check_url("file:///etc/passwd")


def mela(title="Pancakes"):
    return {
        "id": "x", "title": title, "text": "Fluffy", "yield": "4", "prepTime": "10 min", "cookTime": "15 min",
        "ingredients": "# Batter\n1 cup flour\n1 egg\n\n1 cup milk", "instructions": "#Batter\nMix.\nCook.",
        "categories": ["Breakfast"], "favorite": True, "link": "https://example.com/pancakes",
        "images": [base64.b64encode(PNG_1PX).decode()],
    }


def paprika(name="Soup"):
    obj = {"name": name, "ingredients": "1 onion\n2 cups stock", "directions": "1. Chop.\n2. Simmer.",
           "servings": "2", "prep_time": "5 mins", "cook_time": "20 mins", "categories": ["Lunch"],
           "photo_data": base64.b64encode(PNG_1PX).decode(), "rating": 5, "source_url": None}
    return gzip.compress(json.dumps(obj).encode())


def test_mela_archive():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("Pancakes.melarecipe", json.dumps(mela()))
        zf.writestr("Waffles.melarecipe", json.dumps(mela("Waffles")))
        zf.writestr("broken.melarecipe", "{not json")
    recipes, problems = importers.from_file("Recipes.melarecipes", buf.getvalue())
    assert [r["title"] for r in recipes] == ["Pancakes", "Waffles"]
    assert recipes[0]["ingredients"] == ["# Batter", "1 cup flour", "1 egg", "1 cup milk"]
    assert recipes[0]["instructions"] == ["# Batter", "Mix.", "Cook."]
    assert recipes[0]["image_bytes"] == PNG_1PX
    assert recipes[0]["favorite"] is True
    assert len(problems) == 1


def test_paprika_archive():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("Soup.paprikarecipe", paprika())
    recipes, problems = importers.from_file("Export.paprikarecipes", buf.getvalue())
    assert problems == []
    assert recipes[0]["title"] == "Soup"
    assert recipes[0]["instructions"] == ["Chop.", "Simmer."]
    assert recipes[0]["image_bytes"] == PNG_1PX


def test_unknown_file_type():
    with pytest.raises(importers.ImportError_, match="Mela"):
        importers.from_file("notes.docx", b"hello")
    with pytest.raises(importers.ImportError_, match="ingredients"):
        importers.from_file("notes.txt", b"hello")   # text files are read as a recipe now


# ---- API -----------------------------------------------------------------------

@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    for mod in [m for m in sys.modules if m == "app.main"]:
        del sys.modules[mod]
    import importlib
    from fastapi.testclient import TestClient
    # import_module, not "from app import main": that would hand back the package's cached
    # attribute, and every test would share the first test's database.
    main = importlib.import_module("app.main")
    monkeypatch.setattr(main.importers, "download_image", lambda url: (PNG_1PX, "image/png"))
    return TestClient(main.app, headers={"X-Remote-User-Display-Name": "Sam"})


def test_list_flow(client):
    st = client.get("/api/state").json()
    assert st["me"] == "Sam"
    lid = st["list_id"]
    assert client.post(f"/api/lists/{lid}/items", json={"text": "2 bananas"}).json()["merged"] is False
    assert client.post(f"/api/lists/{lid}/items", json={"text": "3 banana"}).json()["merged"] is True
    client.post(f"/api/lists/{lid}/items", json={"text": "milk"})
    items = client.get(f"/api/state?list_id={lid}").json()["items"]
    assert {(i["name"], i["qty"], i["category"]) for i in items} == {("Bananas", "5", "Produce"), ("Milk", "", "Dairy & Eggs")}

    milk = next(i for i in items if i["name"] == "Milk")
    client.patch(f"/api/items/{milk['id']}", json={"checked": True})
    milk = next(i for i in client.get("/api/state").json()["items"] if i["name"] == "Milk")
    assert milk["checked"] and milk["checked_by"] == "Sam"

    # Moving an item to another section is remembered for next time.
    bananas = next(i for i in items if i["name"] == "Bananas")
    client.patch(f"/api/items/{bananas['id']}", json={"category": "Snacks"})
    assert client.post(f"/api/lists/{lid}/clear-checked").json()["removed"] == 1
    client.delete(f"/api/items/{bananas['id']}")
    client.post(f"/api/lists/{lid}/items", json={"text": "bananas"})
    assert client.get("/api/state").json()["items"][0]["category"] == "Snacks"
    assert "Bananas" in client.get("/api/suggestions").json()["names"]

    assert client.patch("/api/items/9999", json={"checked": True}).status_code == 404
    assert client.patch(f"/api/items/{bananas['id']}", json={"category": "Nope"}).status_code in (400, 404)


def test_state_tolerates_missing_or_stale_list_id(client):
    first = client.get("/api/state").json()["list_id"]
    assert client.get("/api/state?list_id=").json()["list_id"] == first
    assert client.get("/api/state?list_id=999").json()["list_id"] == first
    assert client.get("/api/state?list_id=abc").json()["list_id"] == first


def test_lists_crud(client):
    new = client.post("/api/lists", json={"name": "Costco"}).json()
    assert {l["name"] for l in client.get("/api/state").json()["lists"]} == {"Groceries", "Costco"}
    client.patch(f"/api/lists/{new['id']}", json={"name": "Sam's Club"})
    assert client.delete(f"/api/lists/{new['id']}").status_code == 200
    only = client.get("/api/state").json()["lists"][0]["id"]
    assert client.delete(f"/api/lists/{only}").status_code == 400  # keep at least one


def test_recipe_url_import_and_add_to_list(client, monkeypatch):
    from app import main

    monkeypatch.setattr(main.importers, "from_url",
                        lambda url: importers.from_html(RECIPE_HTML, "https://example.com/chili"))
    out = client.post("/api/recipes/import-url", json={"url": "https://example.com/chili"})
    assert out.status_code == 201, out.text
    rid = out.json()["id"]
    r = client.get(f"/api/recipes/{rid}").json()
    assert r["title"] == "Weeknight Chili" and r["image"].endswith(".png")
    assert client.get(f"/images/{r['image']}").content == PNG_1PX

    again = client.post("/api/recipes/import-url", json={"url": "https://example.com/chili"}).json()
    assert again == {"id": rid, "existing": True}

    lid = client.get("/api/state").json()["list_id"]
    client.post(f"/api/lists/{lid}/items", json={"text": "1 onion"})
    out = client.post(f"/api/recipes/{rid}/to-list", json={"list_id": lid, "ingredients": r["ingredients"]}).json()
    assert out == {"added": 2, "merged": 1}
    items = client.get("/api/state").json()["items"]
    onion = next(i for i in items if i["name"] == "Onion")
    assert onion["qty"] == "2"
    beef = next(i for i in items if i["name"] == "Ground beef")
    assert beef["recipe_title"] == "Weeknight Chili" and beef["category"] == "Meat & Seafood"

    assert client.delete(f"/api/recipes/{rid}").status_code == 200
    assert client.get(f"/images/{r['image']}").status_code == 404
    # Items stay on the list after the recipe is deleted.
    assert any(i["name"] == "Ground beef" for i in client.get("/api/state").json()["items"])


def test_import_page_from_shortcut(client):
    # What the iPhone Shortcut sends: the page Safari loaded, so blocked sites still import.
    body = {"url": "https://blocked.example/chili?utm_source=x", "html": RECIPE_HTML}
    out = client.post("/api/recipes/import-page", json=body)
    assert out.status_code == 201, out.text
    rid = out.json()["id"]
    assert client.get(f"/api/recipes/{rid}").json()["title"] == "Weeknight Chili"
    assert client.post("/api/recipes/import-page", json=body).json() == {"id": rid, "existing": True}
    bad = client.post("/api/recipes/import-page", json={"url": "https://x.example/a", "html": "<html>no recipe here</html>"})
    assert bad.status_code == 422 and "recipe" in bad.json()["detail"]
    assert client.post("/api/recipes/import-page", json={"url": "javascript:alert(1)", "html": RECIPE_HTML}).status_code == 422


def test_want_to_cook(client):
    a = client.post("/api/recipes", json={"title": "Tacos", "ingredients": ["1 lb beef", "# Toppings", "cheese"]}).json()["id"]
    b = client.post("/api/recipes", json={"title": "Soup", "ingredients": ["2 carrots"]}).json()["id"]
    assert client.get("/api/state").json()["planned"] == []

    assert client.put(f"/api/recipes/{b}/planned", json={"planned": True}).status_code == 200
    assert client.put(f"/api/recipes/{a}/planned", json={"planned": True}).status_code == 200
    # Marking again keeps its place in line.
    client.put(f"/api/recipes/{b}/planned", json={"planned": True})
    assert [p["title"] for p in client.get("/api/state").json()["planned"]] == ["Soup", "Tacos"]

    full = client.get("/api/planned").json()["recipes"]
    assert full[1]["ingredients"] == ["1 lb beef", "# Toppings", "cheese"] and full[1]["planned_by"] == "Sam"
    listed = {r["title"]: r["planned_at"] for r in client.get("/api/recipes").json()["recipes"]}
    assert listed["Tacos"] and listed["Soup"]

    client.put(f"/api/recipes/{b}/planned", json={"planned": False})  # cooked it
    assert [p["title"] for p in client.get("/api/state").json()["planned"]] == ["Tacos"]
    assert client.get(f"/api/recipes/{b}").json()["planned_at"] is None
    assert client.put("/api/recipes/9999/planned", json={"planned": True}).status_code == 404


def test_old_database_is_upgraded(tmp_path):
    """A 0.1.x database (schema 1) gains the want-to-cook columns and keeps its recipes."""
    import sqlite3
    from app import db as dbmod
    path = tmp_path / "kitchen.db"
    old = sqlite3.connect(path)
    old.executescript(dbmod.SCHEMA)
    old.execute("INSERT INTO meta(key, value) VALUES ('schema_version', '1')")
    old.execute("INSERT INTO recipes(title, created_at, updated_at) VALUES ('Old favorite', 'x', 'x')")
    old.commit()
    old.close()
    d = dbmod.Database(path)
    assert d._one("SELECT value FROM meta WHERE key = 'schema_version'")[0] == str(dbmod.SCHEMA_VERSION)
    d.plan(1, "Sam")
    assert d.planned() == [{"id": 1, "title": "Old favorite"}]
    dbmod.Database(path)  # opening again doesn't re-run the upgrade


def test_file_import_export_roundtrip(client):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("a.melarecipe", json.dumps(mela()))
    out = client.post("/api/recipes/import-file", files={"file": ("x.melarecipes", buf.getvalue())}).json()
    assert out["imported"] == 1
    backup = client.get("/api/export")
    assert backup.status_code == 200
    data = backup.json()
    assert data["recipes"][0]["image_data"]
    out = client.post("/api/recipes/import-file", files={"file": ("backup.json", backup.content)}).json()
    assert out["imported"] == 1
    assert len(client.get("/api/recipes").json()["recipes"]) == 2
    assert len(client.get("/api/recipes?q=flour").json()["recipes"]) == 2


def test_manual_recipe_validation(client):
    assert client.post("/api/recipes", json={"title": ""}).status_code == 422
    rid = client.post("/api/recipes", json={"title": "Toast", "prep_time": "5 min", "ingredients": ["bread"]}).json()["id"]
    assert client.get(f"/api/recipes/{rid}").json()["prep_time"] == 5
    assert client.patch(f"/api/recipes/{rid}", json={"title": "  "}).status_code == 400


def test_websocket_announces_changes(client):
    with client.websocket_connect("/ws") as ws:
        first = ws.receive_json()["rev"]
        lid = client.get("/api/state").json()["list_id"]
        client.post(f"/api/lists/{lid}/items", json={"text": "eggs"})
        assert ws.receive_json()["rev"] == first + 1


def test_index_and_health(client):
    page = client.get("/")
    assert "static/app.js?v=" in page.text and "__VERSION__" not in page.text
    assert client.get("/healthz").json()["ok"] is True
    assert client.get("/images/..%2Fkitchen.db").status_code == 404


# ---- Shopping list sync (hasync) -------------------------------------------------------

class FakeHA:
    """Behaves like Home Assistant's built-in Shopping list through the todo services."""

    def __init__(self, items=(), notes=False):
        self.items = [dict(i) for i in items]
        self.next_uid = 100
        self.up = True
        self.notes = notes  # the built-in Shopping list can't hold notes; a Local To-do list can
        self.description_calls = 0

    def _check(self):
        if not self.up:
            from app import hasync
            raise hasync.HAError("can't reach Home Assistant (ConnectionError)")

    def get_items(self, entity_id):
        self._check()
        return [dict(i) for i in self.items]

    def add(self, entity_id, summary):
        self._check()
        self.next_uid += 1
        self.items.append({"uid": str(self.next_uid), "summary": summary, "status": "needs_action"})

    def supports_description(self, entity_id):
        self._check()
        return self.notes

    def update(self, entity_id, uid, summary=None, done=None, description=None):
        self._check()
        item = next(i for i in self.items if i["uid"] == uid)
        if description is not None:
            assert self.notes, "Shopping list would refuse a description"
            item["description"] = description
            self.description_calls += 1
        if summary is not None:
            item["summary"] = summary
        if done is not None:
            item["status"] = "completed" if done else "needs_action"

    def remove(self, entity_id, uids):
        self._check()
        self.items = [i for i in self.items if i["uid"] not in uids]

    def find(self, summary):
        return next((i for i in self.items if i["summary"] == summary), None)


@pytest.fixture()
def synced(tmp_path):
    from app import hasync
    from app.db import Database
    db = Database(tmp_path / "k.db")
    ha = FakeHA([
        {"uid": "1", "summary": "Testing", "status": "needs_action"},
        {"uid": "2", "summary": "Oreos, chopped", "status": "completed"},  # old history
    ])
    sync = hasync.TodoSync(db, ha, "todo.shopping_list")
    return db, ha, sync, db.lists()[0]["id"]


def names(db, lid, checked=None):
    return sorted(i["name"] for i in db.items(lid) if checked is None or i["checked"] == checked)


def test_sync_first_pass_links_open_items_and_skips_history(synced):
    db, ha, sync, lid = synced
    db.add_item(lid, "2 lb chicken", "Sam")
    db.add_item(lid, "testing", "Sam")          # same thing as the open to-do item: linked, not doubled
    sync.run_once()
    assert names(db, lid) == ["Chicken", "Testing"]
    assert sorted(i["summary"] for i in ha.items) == ["2 lb Chicken", "Oreos, chopped", "Testing"]
    assert sync.status.ok is True
    sync.run_once()                              # nothing new: nothing moves
    assert len(ha.items) == 3 and len(db.items(lid)) == 2


def test_sync_both_directions(synced):
    db, ha, sync, lid = synced
    sync.run_once()
    # Reminders/HA side: add, tick, rename
    ha.add("todo.shopping_list", "Milk x2")
    sync.run_once()
    milk = next(i for i in db.items(lid) if i["name"] == "Milk")
    assert milk["qty"] == "2" and milk["added_by"] == "Home Assistant"
    ha.update("todo.shopping_list", ha.find("Testing")["uid"], done=True)
    sync.run_once()
    assert names(db, lid, checked=True) == ["Testing"]
    ha.update("todo.shopping_list", ha.find("Milk x2")["uid"], summary="1 gallon Milk")
    sync.run_once()
    milk = next(i for i in db.items(lid) if i["name"] == "Milk")
    assert milk["qty"] == "1 gallon"
    # Kitchen List side: tick, edit, delete
    db.update_item(milk["id"], {"checked": True}, "Sam")
    sync.run_once()
    assert ha.find("1 gallon Milk")["status"] == "completed"
    db.update_item(milk["id"], {"checked": False, "qty": "2 gallons"}, "Sam")
    sync.run_once()
    assert ha.find("2 gallons Milk")["status"] == "needs_action"
    db.delete_item(milk["id"])
    sync.run_once()
    assert ha.find("2 gallons Milk") is None
    # deleted on the HA side
    ha.remove("todo.shopping_list", [ha.find("Testing")["uid"]])
    sync.run_once()
    assert names(db, lid) == []
    assert [i["summary"] for i in ha.items] == ["Oreos, chopped"]


def test_sync_kitchen_list_wins_when_both_changed(synced):
    db, ha, sync, lid = synced
    sync.run_once()
    item = db.items(lid)[0]
    db.update_item(item["id"], {"qty": "3"}, "Sam")
    ha.update("todo.shopping_list", "1", summary="Something else")
    sync.run_once()
    assert ha.find("3 Testing") is not None and db.items(lid)[0]["name"] == "Testing"


def test_sync_duplicate_from_ha_merges(synced):
    db, ha, sync, lid = synced
    sync.run_once()
    ha.add("todo.shopping_list", "testing")      # a second copy typed in Reminders
    sync.run_once()
    assert names(db, lid) == ["Testing"]
    assert [i["summary"] for i in ha.items if i["status"] == "needs_action"] == ["Testing"]


def test_sync_survives_home_assistant_restart(synced):
    db, ha, sync, lid = synced
    ha.up = False
    assert sync.run_once() is False
    assert sync.status.ok is False and "can't reach" in sync.status.error
    db.add_item(lid, "eggs", "Sam")
    ha.up = True
    sync.run_once()
    assert sync.status.ok is True and ha.find("Eggs") is not None


def test_sync_uses_named_list(tmp_path):
    from app import hasync
    from app.db import Database
    db = Database(tmp_path / "k.db")
    costco = db.create_list("Costco")["id"]
    ha = FakeHA([{"uid": "1", "summary": "Paper towels", "status": "needs_action"}])
    hasync.TodoSync(db, ha, "todo.shopping_list", "costco").run_once()
    assert names(db, costco) == ["Paper towels"]
    assert names(db, db.lists()[0]["id"]) == []


def test_sync_off_without_home_assistant(monkeypatch, tmp_path):
    from app import hasync
    from app.db import Database
    monkeypatch.delenv("SUPERVISOR_TOKEN", raising=False)
    monkeypatch.setenv("SHOPPING_LIST_SYNC", "todo.shopping_list")
    assert hasync.from_environment(Database(tmp_path / "k.db")) is None
    monkeypatch.setenv("SUPERVISOR_TOKEN", "x")
    monkeypatch.setenv("SHOPPING_LIST_SYNC", "shopping_list")   # not a to-do entity
    assert hasync.from_environment(Database(tmp_path / "k2.db")) is None


def test_sync_sends_meal_as_note_when_list_supports_it(tmp_path):
    from app import hasync
    from app.db import Database
    db = Database(tmp_path / "k.db")
    lid = db.lists()[0]["id"]
    rid = db.create_recipe({"title": "Chicken Tacos", "ingredients": ["1 lb chicken"]})
    db.add_item(lid, "1 lb chicken", "Sam", recipe_id=rid)
    db.add_item(lid, "milk", "Sam")
    ha = FakeHA(notes=True)
    sync = hasync.TodoSync(db, ha, "todo.groceries")
    sync.run_once()
    chicken, milk = ha.find("1 lb Chicken"), ha.find("Milk")
    assert chicken["description"] == "For Chicken Tacos" and "description" not in milk
    assert sync.status.notes is True
    calls = ha.description_calls
    db.update_item(db.items(lid)[0]["id"], {"checked": True}, "Sam")   # a re-snapshot keeps the sent note
    sync.run_once(); sync.run_once()
    assert ha.description_calls == calls


def test_sync_skips_notes_on_shopping_list(synced):
    db, ha, sync, lid = synced
    rid = db.create_recipe({"title": "Chili", "ingredients": ["beans"]})
    db.add_item(lid, "beans", "Sam", recipe_id=rid)
    sync.run_once()                                   # FakeHA asserts if a description were sent
    assert ha.find("Beans") is not None and sync.status.notes is False


def test_same_item_from_two_meals_is_counted_and_both_meals_shown(tmp_path):
    from app import hasync
    from app.db import Database
    db = Database(tmp_path / "k.db")
    lid = db.lists()[0]["id"]
    tacos = db.create_recipe({"title": "Chicken Tacos", "ingredients": ["chicken"]})
    alfredo = db.create_recipe({"title": "Chicken Alfredo", "ingredients": ["chicken"]})
    soup = db.create_recipe({"title": "Soup", "ingredients": ["1 lb chicken"]})
    db.add_item(lid, "chicken", "Sam", recipe_id=tacos)
    db.add_item(lid, "chicken", "Sam", recipe_id=alfredo)
    [item] = db.items(lid)
    assert item["qty"] == "2" and item["recipe_titles"] == ["Chicken Tacos", "Chicken Alfredo"]
    db.add_item(lid, "chicken", "Sam", recipe_id=alfredo)     # same meal again: not another one
    assert db.items(lid)[0]["qty"] == "2"
    db.add_item(lid, "milk", "Sam"); db.add_item(lid, "milk", "Sam")   # typed twice: still just milk
    assert next(i for i in db.items(lid) if i["name"] == "Milk")["qty"] == ""
    ha = FakeHA(notes=True)
    hasync.TodoSync(db, ha, "todo.groceries").run_once()
    assert ha.find("2 Chicken")["description"] == "For Chicken Tacos and Chicken Alfredo"
    db.add_item(lid, "1 lb chicken", "Sam", recipe_id=soup)    # amounts that can't be added up
    assert hasync.item_description(db.items(lid)[0]) == "For Chicken Tacos, Chicken Alfredo and Soup"


# ---- recipes from pasted text and PDFs ------------------------------------------

CAPTION = """Crispy Garlic Parmesan Potatoes 🥔🧄 These are SO good and so easy!

🛒 Ingredients:
• 2 lbs baby potatoes, halved
• 3 tbsp olive oil
• 4 cloves garlic, minced
• ½ cup grated parmesan
• salt and pepper

👩‍🍳 Directions:
1. Preheat oven to 425°F.
2. Toss potatoes with oil, salt and pepper.
3. Roast 25 minutes, sprinkle with parmesan, and roast 10 more.

Follow @someone for more! #potatoes #sidedish"""


def test_text_import_video_caption():
    from app import importers
    r = importers.from_text(CAPTION)
    assert r["title"] == "Crispy Garlic Parmesan Potatoes"
    assert r["description"] == "These are SO good and so easy!"
    assert r["ingredients"] == ["2 lbs baby potatoes, halved", "3 tbsp olive oil", "4 cloves garlic, minced",
                                "½ cup grated parmesan", "salt and pepper"]
    assert r["instructions"][0] == "Preheat oven to 425°F." and len(r["instructions"]) == 3
    assert "#potatoes" not in r["instructions"][-1]


def test_text_import_without_headings():
    from app import importers
    r = importers.from_text("Easy Taco Soup\n1 lb ground beef\n1 onion, diced\n2 cans black beans\n"
                            "Brown the beef with the onion in a big pot.\n"
                            "Add everything else with 4 cups of water and simmer for 20 minutes.")
    assert r["title"] == "Easy Taco Soup"
    assert r["ingredients"] == ["1 lb ground beef", "1 onion, diced", "2 cans black beans"]
    assert len(r["instructions"]) == 2


def test_text_import_sections_facts_and_notes():
    from app import importers
    r = importers.from_text("""Grandma's Chili
Serves 6 | Prep time: 15 minutes | Cook time: 1 hour
Ingredients for the chili:
2 lbs ground beef
1 can kidney beans
Topping:
1 cup shredded cheddar
Method
Step 1: Brown the beef.
Step 2: Add the beans and
simmer for an hour.
Notes
Freezes well.""")
    assert (r["servings"], r["prep_time"], r["cook_time"]) == ("6", 15, 60)
    assert r["ingredients"] == ["# For the chili", "2 lbs ground beef", "1 can kidney beans", "# Topping",
                                "1 cup shredded cheddar"]
    assert r["instructions"] == ["Brown the beef.", "Add the beans and simmer for an hour."]
    assert r["notes"] == "Freezes well."


def test_text_import_refuses_text_with_no_recipe():
    from app import importers
    with pytest.raises(importers.ImportError_):
        importers.from_text("Hi! Can you send me that recipe from Sunday?")


def test_pdf_import(tmp_path):
    """A two-column recipe card printed to PDF: wrapped lines are joined, the site name isn't the title."""
    from app import importers
    from pypdf import PdfWriter
    from pypdf.generic import ContentStream, DecodedStreamObject, DictionaryObject, NameObject
    lines = ["Family Recipes", "Grandma Ruth Beef Stew", "Serves 6", "Ingredients", "2 lbs beef chuck, cut into cubes",
             "4 carrots, peeled and sliced into thick", "rounds, plus extra for the top", "2 bay leaves",
             "Directions", "1. Brown the beef in batches, about 5", "minutes per batch.",
             "2. Add the carrots and simmer for 2 hours."]
    w = PdfWriter()
    page = w.add_blank_page(612, 792)
    font = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"),
                             NameObject("/BaseFont"): NameObject("/Helvetica")})
    page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})})
    body = "BT /F1 11 Tf 14 TL 72 740 Td " + " ".join(f"({ln.replace('(', '').replace(')', '')}) Tj T*" for ln in lines) + " ET"
    stream = DecodedStreamObject()
    stream.set_data(body.encode("latin-1"))
    page[NameObject("/Contents")] = w._add_object(stream)
    buf = io.BytesIO()
    w.write(buf)
    r = importers.from_pdf(buf.getvalue(), "stew.pdf")
    assert r["title"] == "Grandma Ruth Beef Stew" and r["servings"] == "6"
    assert r["ingredients"][1] == "4 carrots, peeled and sliced into thick rounds, plus extra for the top"
    assert r["instructions"] == ["Brown the beef in batches, about 5 minutes per batch.",
                                 "Add the carrots and simmer for 2 hours."]
    with pytest.raises(importers.ImportError_, match="scanned"):
        blank = PdfWriter(); blank.add_blank_page(612, 792); b = io.BytesIO(); blank.write(b)
        importers.from_pdf(b.getvalue(), "scan.pdf")


def test_import_text_endpoint(client):
    out = client.post("api/recipes/import-text", json={"text": CAPTION}).json()
    rec = client.get(f"api/recipes/{out['id']}").json()
    assert rec["title"] == "Crispy Garlic Parmesan Potatoes" and len(rec["ingredients"]) == 5
    bad = client.post("api/recipes/import-text", json={"text": "hello there"})
    assert bad.status_code >= 400 and "ingredients" in bad.json()["detail"]


# ---- 0.10.0: ratings, history, and pages sent straight from the Shortcut ----------

def test_ratings(client):
    rid = client.post("/api/recipes", json={"title": "Tacos", "rating": 4}).json()["id"]
    other = client.post("/api/recipes", json={"title": "Soup"}).json()["id"]
    rated = lambda: {r["id"]: r["rating"] for r in client.get("/api/recipes").json()["recipes"]}
    assert rated() == {rid: 4, other: None}
    client.patch(f"/api/recipes/{rid}", json={"title": "Fish tacos"})
    assert rated()[rid] == 4  # editing the rest leaves the stars alone
    for bad in (0, 6, "lots"):
        assert client.patch(f"/api/recipes/{rid}", json={"rating": bad}).status_code == 422
    client.patch(f"/api/recipes/{other}", json={"rating": 2})
    backup = client.get("/api/export").content
    assert client.patch(f"/api/recipes/{rid}", json={"rating": None}).status_code == 200 and rated()[rid] is None
    ids = client.post("/api/recipes/import-file", files={"file": ("b.json", backup)}).json()["ids"]
    assert [rated()[i] for i in ids] == [4, 2]
    assert [importers.stars(v) for v in (5, 0, None, True, 9, "4")] == [5, None, None, None, None, None]


def _age_plan(client, rid, days):
    """Pretend it went on the want-to-cook list some days ago."""
    from datetime import datetime, timedelta, timezone
    from app import main
    main.db.conn.execute("UPDATE recipes SET planned_at = ? WHERE id = ?",
                         ((datetime.now(timezone.utc) - timedelta(days=days)).isoformat(), rid))


def test_history_keeps_what_was_made_and_what_wasnt(client):
    make = lambda t: client.post("/api/recipes", json={"title": t, "ingredients": ["1 lb beef"]}).json()["id"]
    plan = lambda i, **k: client.put(f"/api/recipes/{i}/planned", json=k).json()
    hist = lambda: [(h["title"], h["made"], bool(h["shopped_at"])) for h in client.get("/api/history").json()["entries"]]
    tacos, soup, stew = make("Tacos"), make("Soup"), make("Stew")
    lid = client.get("/api/state").json()["list_id"]

    # Tapped on and off again: nothing to remember.
    plan(tacos, planned=True)
    assert plan(tacos, planned=False, made=False)["in_history"] is False and hist() == []

    # Groceries bought, never made: kept, and says so.
    plan(tacos, planned=True)
    client.post(f"/api/recipes/{tacos}/to-list", json={"list_id": lid, "ingredients": ["1 lb beef"]})
    assert client.get("/api/planned").json()["recipes"][0]["shopped_at"]
    assert plan(tacos, planned=False, made=False)["in_history"] is True
    assert plan(tacos, planned=False, made=False)["in_history"] is False  # a second phone doesn't add it twice
    assert hist() == [("Tacos", False, True)]

    # Wanted a while without shopping counts too.
    plan(soup, planned=True)
    _age_plan(client, soup, 3)
    plan(soup, planned=False, made=False)
    assert hist() == [("Soup", False, False), ("Tacos", False, True)]

    # Wanted again: it leaves the not-made ones and still knows about the groceries. Then it gets made.
    plan(tacos, planned=True)
    assert hist() == [("Soup", False, False)]
    assert client.get("/api/planned").json()["recipes"][0]["shopped_at"]
    plan(tacos, planned=False)  # Family Panel's Cooked it sends just this
    assert hist()[0] == ("Tacos", True, True)
    r = client.get(f"/api/recipes/{tacos}").json()
    assert (r["made_count"], r["planned_at"], r["shopped_at"]) == (1, None, None) and r["last_made"]

    # Cooked without ever being on the list; a double tap counts once.
    for _ in range(2):
        assert client.post(f"/api/recipes/{stew}/made").status_code == 200
    assert client.get(f"/api/recipes/{stew}").json()["made_count"] == 1
    assert client.post("/api/recipes/999/made").status_code == 404

    # Fixing an entry, and deleting the recipe or the entry.
    e = next(h for h in client.get("/api/history").json()["entries"] if h["title"] == "Soup")
    client.patch(f"/api/history/{e['id']}", json={"made": True, "day": "2026-01-05"})
    client.delete(f"/api/recipes/{soup}")
    last = client.get("/api/history").json()["entries"][-1]
    assert (last["title"], last["made"], last["ended_at"][:10], last["recipe_id"]) == ("Soup", True, "2026-01-05", None)
    assert client.delete(f"/api/history/{e['id']}").status_code == 200
    assert client.delete(f"/api/history/{e['id']}").status_code == 404 and len(hist()) == 2


def test_upgrade_from_0_9_keeps_plans_and_finds_their_groceries(tmp_path):
    import sqlite3
    from app import db as dbmod
    path = tmp_path / "kitchen.db"
    old = sqlite3.connect(path)
    old.executescript(dbmod.SCHEMA)
    old.execute("INSERT INTO meta(key, value) VALUES ('schema_version', '5')")
    for step in range(2, 6):
        for sql in dbmod.MIGRATIONS[step]:
            old.execute(sql)
    old.execute("INSERT INTO lists VALUES (1, 'Groceries', 0, 'x')")
    for rid, planned in ((1, "2026-12-01T00:00:00+00:00"), (2, "2026-12-01T00:00:00+00:00"), (3, None)):
        old.execute("INSERT INTO recipes(id, title, planned_at, created_at, updated_at) VALUES (?, 'R', ?, 'x', 'x')", (rid, planned))
    old.execute("INSERT INTO items(id, list_id, name, name_key, created_at) VALUES (1, 1, 'Beef', 'beef', '2026-12-02T00:00:00+00:00')")
    old.executemany("INSERT INTO item_recipes VALUES (1, ?)", [(1,), (3,)])
    old.commit()
    old.close()
    d = dbmod.Database(path)
    assert [(r["id"], r["rating"], r["shopped_at"]) for r in d.all_recipes_full()] == [
        (1, None, "2026-12-02T00:00:00+00:00"), (2, None, None), (3, None, None)]
    assert len(d.planned()) == 2 and d.history() == []


def test_page_from_shortcut_needs_no_paste(client):
    """The Shortcut's page comes in on standard input as one line, and every phone hears what came of it."""
    import asyncio
    from app import inbox, main
    send = lambda msg: asyncio.run(main.page_arrived(json.dumps(msg).encode()))
    news = lambda: client.get("/api/state").json()["arrived"]
    assert news() is None
    page = {"kitchenList": 1, "url": "https://blocked.example/chili", "html": RECIPE_HTML}
    send(page)
    first = news()
    assert first["existing"] is False and client.get(f"/api/recipes/{first['id']}").json()["title"] == first["title"]
    send(json.dumps(page))  # Home Assistant quotes it when the Shortcut passes text
    assert news()["existing"] is True and news()["id"] == first["id"]
    send({**page, "html": "<html><body>Ten best chilis</body></html>"})
    assert "recipe" in news()["error"]
    send({**page, "html": ""})
    assert "empty page" in news()["error"]
    before = news()
    send({"hello": 1})
    asyncio.run(main.page_arrived(b"not json"))
    assert news() == before
    main.arrived["at"] -= main.ARRIVED_FOR
    assert news() is None

    r, w = os.pipe()  # lines split anywhere, a blank one, and one that's too big
    got = []
    thread = inbox.start(got.append, r)
    inbox_max, inbox.MAX_LINE = inbox.MAX_LINE, 100
    try:
        for part in (b'{"a":', b' 1}\n\n{"b"', b": 2}\n", b"x" * 150, b"xx\n", b"last\n"):
            os.write(w, part)
            time.sleep(0.05)
        os.close(w)
        thread.join(5)
    finally:
        inbox.MAX_LINE = inbox_max
        os.close(r)
    assert got == [b'{"a": 1}', b'{"b": 2}', b"last"]


def test_blocked_link_says_so(client, monkeypatch):
    class Resp:
        status_code, headers, url = 403, {"cf-mitigated": "challenge"}, "https://blog.example/r"
    monkeypatch.setattr(importers.requests, "get", lambda *a, **k: Resp())
    out = client.post("/api/recipes/import-url", json={"url": "https://blog.example/r"})
    assert out.status_code == 422 and out.json()["blocked"] is True
    assert client.post("/api/recipes/import-url", json={"url": "nope"}).json()["blocked"] is False


def test_steps_from_markup_only_recipe_card():
    html = """<html><head><title>Risotto</title></head><body><div class="h-recipe jetpack-recipe" itemscope
      itemtype="https://schema.org/Recipe"><h3 itemprop="name">Risotto</h3><ul><li itemprop="recipeIngredient">1 cup rice</li></ul>
      <div class="jetpack-recipe-directions e-instructions"><strong>Heat oven:</strong> To 350.</p> <p>Bake <a href="#">it</a>.</p></div>
      </div></body></html>"""
    assert importers.from_html(html, "https://e.com/r")["instructions"] == ["Heat oven: To 350.", "Bake it."]

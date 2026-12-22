# Kitchen List

A shared grocery list and recipe box that runs as a Home Assistant add-on. It shows up in the
HA sidebar as **Groceries**, so you both open it from the Home Assistant app on your phones.

- **One list, two phones.** Tick something off and it's gone on the other phone within a second.
- **Sorted by store section.** Items group under signs like Produce, Dairy & Eggs and Frozen.
  Move an item to a different section once and it goes there every time after that.
- **Shows who did what.** "Checked by Jess" and "added by Kevin" use your Home Assistant names.
- **Recipes from links.** Paste a link from almost any recipe site; the ingredients, steps
  and photo come in.
- **Recipes from other apps.** Import Mela (`.melarecipes`) and Paprika (`.paprikarecipes`) exports.
- **Ingredients to the list.** Open a recipe, untick what you already have, tap **Add to Groceries**.
  If something's already on the list, the amounts are combined (1 onion + 2 onions = 3).
- **More than one list.** For example Groceries, Costco and Hardware store.
- **Cooking help.** Tap steps to mark them done, and keep the screen awake while you cook.

Your data lives in the add-on's own folder and is included in Home Assistant backups.

## Install (no GitHub needed)

This copies the add-on straight onto your Home Assistant box as a *local add-on*.

1. **Turn on file sharing.** In Home Assistant: **Settings → Add-ons → Add-on Store**, install
   **Samba share**. On its **Configuration** tab set a username and password, then **Start** it.
2. **Copy the folder.** From your Windows PC, copy the `kitchen_list` folder (the one with
   `config.yaml` in it) into the `addons` share. In PowerShell:

   ```powershell
   # Run from the folder that contains kitchen_list
   Copy-Item -Recurse -Force .\kitchen_list \\homeassistant.local\addons\
   ```

   If `homeassistant.local` doesn't resolve, use your HA box's IP address, such as `\\192.168.1.50\addons\`.
   You should end up with `\\homeassistant.local\addons\kitchen_list\config.yaml`.
3. **Find it in the store.** **Settings → Add-ons → Add-on Store**, open the **⋮** menu (top right),
   choose **Check for updates**, then refresh the page. A **Local add-ons** section appears with **Kitchen List**.
4. **Install and start.** Open Kitchen List, choose **Install** (on a Raspberry Pi the first build takes a few
   minutes), then **Start**. Turn on **Show in sidebar**.
5. Open **Groceries** in the sidebar.

## Set it up on both phones

1. **Give each person their own login.** **Settings → People → Add person**, turn on
   **Allow login**. Each person's name then shows up as "checked by …". They don't need to be an administrator.
2. **Turn on remote access.** With Nabu Casa: **Settings → Home Assistant Cloud** and turn on **Remote control**.
   The Companion app then works away from home with nothing else to set up.
3. **Install the Home Assistant Companion app** on each iPhone and sign in. **Groceries** is in the sidebar.
   To open it in one tap, long-press the app icon or add the panel to a dashboard.

## Updating

When there's a new version, change the files in `kitchen_list`, raise `version:` in `config.yaml`
(for example `0.1.0` → `0.1.1`), copy the folder over again, then in the Add-on Store use **⋮ → Check for updates**.
Kitchen List will offer **Update**. To rebuild without changing the version, open the add-on and choose **Rebuild**.

## Install from GitHub (easiest, works from your phone)

1. In the Home Assistant app: **Settings → Add-ons → Add-on Store**, tap **⋮** (top right), then **Repositories**.
2. Paste `https://github.com/kwarren2022/kitchen-addon` and tap **Add**. Close the dialog and refresh the page.
3. Open **Kitchen List**, tap **Install**, then **Start**, and turn on **Show in sidebar**.

New versions show up as an **Update** button on the add-on.

## Family Panel

This repository also has **Family Panel**: calendar, chores, meals from Kitchen List and house controls on one
screen. It installs and updates the same way as Kitchen List. See [its guide](family_panel/DOCS.md) for setup.

## Running the tests (on a PC)

```powershell
python -m venv .venv
.\.venv\Scripts\pip install -r kitchen_list\requirements.txt -r family_panel\requirements.txt pytest httpx
.\.venv\Scripts\python -m pytest tests
```

To try Family Panel with a pretend Home Assistant, run `.\.venv\Scripts\python tests\run_panel.py` and open
http://localhost:8099 (the PIN is 2468).

To try Kitchen List on your PC without Home Assistant:

```powershell
cd kitchen_list
$env:DATA_DIR = "$PWD\..\devdata"
..\.venv\Scripts\uvicorn app.main:app --port 8099
# then open http://localhost:8099
```

## How it's built

| Part | What it is |
|---|---|
| `kitchen_list/config.yaml` | Tells Home Assistant how to run the add-on and put it in the sidebar |
| `kitchen_list/Dockerfile` | Builds the container (Python 3.12) |
| `app/main.py` | The web server: list, recipe and import endpoints, plus the live sync channel |
| `app/db.py` | SQLite database stored in the add-on's `/data` folder |
| `app/parsing.py` | Splits "2 cans diced tomatoes, drained" into item, amount and note; guesses the store section |
| `app/importers.py` | Reads recipe web pages, Mela and Paprika files, and this app's own backups |
| `app/static/` | The phone screens: plain HTML, CSS and JavaScript, no build step |

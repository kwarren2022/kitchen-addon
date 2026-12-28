# Kitchen List

A shared grocery list and recipe box. Open **Groceries** in the sidebar.

## Tips

- **Add items** by typing in the box at the top. You can include an amount: `2 lb chicken`, `milk x2`, `3 avocados`.
- **Tick an item** by tapping it. Tap it again under **In the cart** to put it back.
- **Move an item to another section** with the pencil button. The list remembers that section for next time.
- **Switch lists, or make new ones,** by tapping the list name at the top.
- **Import a recipe** from **Recipes → Add recipe**. Paste a link, or pick a Mela or Paprika export file.
- **Add ingredients to the list** from a recipe. Untick what you already have and tap **Add to …**.
- **Plan meals** with **Want to cook** on a recipe. Those recipes show under **Coming up** on the
  Recipes page and at the top of the list. **Shop for these** shows all their ingredients at once: untick
  what you have and add the rest in one go. On the Cook page, tap **Cooked it** when a meal is done, or
  **Not making it** to take it off.
- **Rate a recipe** with the stars under its name; tap the same star again to take the rating off. The
  buttons under the search box show only the ratings you pick.
- **Look back** with **Cook → History**: meals you made, and meals that came off Want to cook without being
  made, with the date their groceries were added. The **+** puts one back; the pencil fixes a mistake.
  A meal that was only on the list for a few minutes with nothing bought isn't kept.
- **Back up your recipes** from the list menu (tap the list name). Home Assistant backups also include everything.

## Add recipes from Safari on iPhone

Many recipe sites only open in a real browser, so a link alone isn't enough. An iPhone Shortcut gets
around this by sending the page already open in Safari. The step-by-step setup, with a **Copy script**
button, is in the app: **Recipes → Add recipe → Set up the Shortcut**. In short:

1. Shortcuts app → **+** → name it **Add to Kitchen List**. In its details, turn on **Show in Share Sheet**
   and receive only **Safari web pages**.
2. Actions: **Run JavaScript on Web Page** (paste the script from the app; its top
   line must say **on Shortcut Input**); Home Assistant's **Perform
   action** with the action `hassio.addon_stdin` and **JavaScript Result** as its action data; **Open URLs**
   with `homeassistant://navigate/d612428c_kitchen_list`.
3. iPhone Settings → Apps → Shortcuts → Advanced → turn on **Allow Running Scripts**.

To use it: in Safari, Share → **Add to Kitchen List**. The app opens and says the recipe was added.

Home Assistant only lets **administrators** use that action. For anyone else, use **Copy to Clipboard**
in place of Perform action, then **Recipes → Add recipe → Paste recipe from Safari**.

## Add recipes from text or a PDF

Recipes → Add recipe → **From text or a PDF**:

- **Video recipes** (TikTok, Instagram, YouTube): copy the caption or description, paste it in the box
  and tap **Add from text**. A recipe that's only spoken in the video has nothing to copy.
- **PDFs**: tap **Pick a PDF**. A recipe site's own **Print** button, saved as a PDF, gives the cleanest
  result.
- **Cookbook pages and recipe cards**: take a photo, touch and hold the words to copy them, then paste.

It reads the recipe by finding headings like "Ingredients" and "Directions", so it's a best guess: the
recipe opens afterwards so you can check it and fix anything with the pencil button. A scanned PDF (a
picture of a page) has no text to read; copy its words from a photo instead.

## Apple Reminders and the Home Assistant Shopping list

Kitchen List keeps one of its lists (the first one, unless you name another) the same as Home
Assistant's built-in **Shopping list**, both ways: adding, ticking off, changing and deleting items.
Ticked-off items already on the Shopping list are left alone. If something changed in both places at
once, the Kitchen List version wins. Changes from Kitchen List go out within a second or two; changes
on the Shopping list come in within about 10 seconds.

To get **Apple Reminders** in on it too, the iPhone Home Assistant app links a Reminders list to the
Shopping list: Home Assistant app → Settings → Companion app → **Reminders Sync** → Add.

Settings are on this app's **Configuration** tab:
- **Sync with this Home Assistant to-do list**: `todo.shopping_list`. Clear it to turn the sync off.
- **Kitchen List list to sync**: a list name such as `Groceries`. Empty means the first list.

### Showing which meal an item is for in Reminders

Items added from a recipe are sent with a note, such as **For Chicken Tacos**, and Reminders shows it
under the item. The built-in Shopping list can't hold notes, so for this, sync with a **Local To-do**
list instead:

1. Home Assistant: Settings → Devices & services → **Add integration** → **Local To-do**, name it
   **Groceries**. That makes `todo.groceries`.
2. This app's Configuration tab: set **Sync with this Home Assistant to-do list** to `todo.groceries`
   and save. Kitchen List copies everything still to buy onto the new list.
3. iPhone Home Assistant app → Settings → Companion app → Reminders Sync: delete the
   Groceries ↔ Shopping list sync, then **Add** Groceries ↔ Groceries. Items already in Reminders are
   matched by name, not doubled. Each iPhone with Reminders Sync does this step.

Open the list menu (tap the list name) to see whether the sync is in step. While Home Assistant
restarts it can't sync; it catches up by itself afterwards.

## Who checked what

The app uses the name of the Home Assistant user who is signed in. Give each person in the
house their own Home Assistant login under **Settings → People** so names show correctly.

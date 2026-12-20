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
  what you have and add the rest in one go. Tap **Cooked it** when a meal is done.
- **Back up your recipes** from the list menu (tap the list name). Home Assistant backups also include everything.

## Add recipes from Safari on iPhone

Some recipe sites refuse apps that read them from a link. An iPhone Shortcut gets around this by
reading the recipe from the page already open in Safari. The step-by-step setup, with a **Copy script**
button, is in the app: **Recipes → Add recipe → Set up the Shortcut**. In short:

1. Shortcuts app → **+** → name it **Add to Kitchen List**. In its details, turn on **Show in Share Sheet**
   and receive only **Safari web pages**.
2. Actions: **Run JavaScript on Web Page** (paste the script from the app), **Copy to Clipboard**,
   **Open URLs** with `homeassistant://navigate/hassio/ingress/d612428c_kitchen_list`.
3. iPhone Settings → Apps → Shortcuts → Advanced → turn on **Allow Running Scripts**.

To use it: in Safari, Share → **Add to Kitchen List**, then in the app **Recipes → Add recipe →
Paste recipe from Safari**. Share the shortcut with the household through its iCloud link
(touch and hold it → Share → Copy iCloud Link); each person turns on Allow Running Scripts themselves.

## Who checked what

The app uses the name of the Home Assistant user who is signed in. Give each person in the
house their own Home Assistant login under **Settings → People** so names show correctly.

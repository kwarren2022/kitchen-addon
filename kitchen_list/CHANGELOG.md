# Changelog

## 0.10.1
- Set up the Shortcut: clearer steps for choosing Shortcut Input and JavaScript Result, and what to check when it says a required key is missing.

## 0.10.0
- Recipes from sites that turn apps away: the iPhone Shortcut now sends the page from Safari straight to Kitchen List, with nothing to copy or paste. It needs a one-time change: Recipes › Add recipe › Set up the Shortcut. The old Shortcut still works with Paste recipe from Safari.
- When a site turns a link away, the app says so and opens the page for you to send from Safari.
- Star ratings, 1 to 5, on every recipe. Filter the Recipes page by one or more ratings, or by Not rated. Favorites are now a heart, so the stars only mean ratings.
- History (Cook › History): what you made and when, and what you wanted but never made, with the date its groceries were added. The + puts a meal back on Want to cook.
- Cook has Not making it next to Cooked it.
- Steps are read from more recipe cards, such as Smitten Kitchen's. Links to an article or a list of recipes say so.

## 0.9.0
- Recipes say when to start: pick when you want it ready and the page shows the time to start by. It uses the total time, or prep plus cook when there's no total, and remembers the time you picked.

## 0.8.0
- A Family button at the bottom goes to Family Panel, when that app is installed too.

## 0.7.0
- Add recipe › From text or a PDF: paste a video's caption, an email or a note, or pick a PDF, and it
  finds the title, ingredients and steps. Reads headings like Ingredients / Directions, sections such as
  "For the sauce", serving and time lines, and joins lines a PDF wrapped. Works without headings too.
- Recipe files can be plain text (.txt) as well.

## 0.6.0
- Recipe page: Start cooking and Want to cook sit at the top, above the photo, side by side.
- Recipes page: a round + button on each recipe's photo adds it to Want to cook without opening it
  (a tick takes it off again).

## 0.5.0
- Items added from a recipe carry the meal as a note ("For Chicken Tacos"), which Apple Reminders shows
  under the item. Needs a Local To-do list as the synced list: Home Assistant's built-in Shopping list
  can't hold notes. Setup steps are in the documentation.
- The same thing for two meals is one line that names both: chicken for tacos and chicken for alfredo
  reads "2 Chicken, for Chicken Tacos and Chicken Alfredo". Amounts that can be added up still are
  (1 lb + 2 lb = 3 lb).

## 0.4.0
- Two-way sync with Home Assistant's Shopping list (todo.shopping_list). With the iPhone Home Assistant
  app's Reminders Sync linking that list to Apple Reminders, an item added in Reminders or by Siri shows
  up in Groceries, and ticking it off in either place ticks it off in the other. Set it on the app's
  Configuration tab; the list menu shows whether it's in step.

## 0.3.0
- New Cook tab: the recipes you want to cook, each with a Cook button, plus Shop for these.
- Cook mode (Start cooking on any recipe): big ingredients and steps, tap to tick them off, the next step
  is marked, the screen stays on, and your place is kept if the phone locks. Side by side on a tablet.
- The app opens on the tab you used last (List, Cook or Recipes).
- iPhone Shortcut: now opens the Groceries panel itself. Change the Shortcut's Open URLs action to
  homeassistant://navigate/d612428c_kitchen_list

## 0.2.0
- Want to cook: mark recipes for the coming days. They show under Coming up on the Recipes page and
  at the top of the list, and Shop for these adds the ingredients for all of them in one go.
- Add recipes from Safari with an iPhone Shortcut, for sites that won't let the app read their links.
  Setup steps are in Recipes > Add recipe > Set up the Shortcut.

## 0.1.1
- Recipe links: steps keep the site's sections as headings, and stray labels like "Step 1" or "skillet" no longer show up as steps.
- Recipe links: Simply Recipes and other pages whose steps came in empty now import them.
- Clearer message when a site blocks apps from reading it.
- Mela imports keep step headings.

## 0.1.0
- First version: shared grocery list with live sync, store sections, multiple lists.
- Recipe box: import from links, Mela and Paprika; add ingredients to a list.

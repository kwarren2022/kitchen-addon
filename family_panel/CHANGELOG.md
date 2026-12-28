# Changelog

## 0.18.0
- House shows the electricity being used right now, updated every few seconds, and a graph of today by the hour, the last 7 days or the last 30. Tap a bar for its kWh and cost. Choose the two sensors on the Configuration tab.

## 0.17.0
- Temps and vents counts the doors inside. Under Your setup, tap Doors and say which are open, ajar or shut by day and at night.
- The list picks one group of vent settings that suits both, so there's nothing to turn each evening. Each room shows its day and night temperature, now and after the changes, and Day and Night switch the picture.
- When the vents can't make up for a shut door, it says which one to leave ajar.
- The estimate now counts the air the blower draws back through the returns and mixes, and how a shut door holds air in or out of a room.

## 0.16.1
- Photos page: a photo with no date or no town says so on its picture, and you can show only those.
- Fill in dates and towns is its own button. It never adds a photo, so you can pick as many as you like, and it's much quicker because only a tiny copy is sent. Adding photos the slideshow already has is quicker too.
- When it's done, the page says how many photos came without a location, so you know to turn that on in the iPhone's photo picker.
- A photo with a location but no date now gets its date from the location's own clock.

## 0.16.0
- Slideshow: each photo shows the date it was taken and the town, in small letters in its corner. On an iPhone, turn on Location under Options in the photo picker to include the town.
- For photos already in the slideshow, pick the same ones again under Add photos. That fills in their dates and towns without adding them twice.
- Towns are looked up in a list inside the app, so no location goes to any website. Only the town's name is kept.

## 0.15.0
- 3D house: mark where the thermostat is, from Temps and vents or Mark devices. The heating or cooling runs until that room reaches the setting, so every other room is now worked out from there instead of from the average of the house.
- The list says which changes are in the thermostat's room, since those make the other rooms warmer or cooler, and warns when a supply is close enough to blow on it.

## 0.14.1
- A temperature sensor that stops reporting no longer counts. Home Assistant can keep showing its last reading for days; after 4 hours of silence the panel shows "No reading since" and the date instead, and Temps and vents leaves it out and says so.

## 0.14.0
- 3D house: Temperatures and Vents are one view, Temps and vents. The wind, the windows and the vents now count together, so turning a damper or a windy day changes every room's estimate.
- It opens with a numbered list of what to turn, most helpful first: each damper or shutter, from where to where, and what that does to its room. The numbers are on the plan too. Tap one when it's done, or note them all at once.
- Now and After show the rooms as they are and as they would be.
- Below the list: what turning vents can't fix, such as a larger pipe, a second supply or sealing drafts, and a room to check when its sensor disagrees with its settings.
- The estimate is matched to your room sensors, and now includes the basement.

## 0.13.3
- Recipes say when to start: pick when you want dinner ready and it shows the time to start by.
- Adding a photo the slideshow already has is skipped even when it comes from another phone, or as a smaller or re-saved copy. Similar shots taken moments apart are still kept.

## 0.13.2
- Satellite picture: when one of the U.S. Geological Survey's picture services is down, the panel uses another. If only a blurrier picture is available, it says so.

## 0.13.1
- Today has buttons for 3D house, Kitchen and Photos in the corner. Kitchen opens Kitchen List on Recipes, and Photos starts the slideshow; the grocery row still opens the list.
- The slideshow no longer darkens the bottom of each photo.

## 0.13.0
- 3D house is one page now. Switch between Devices, Fresh air, Temperatures and Vents at the top, and the picture stays where it is. Airflow and Heating vents no longer have pages of their own.
- Whole property: zoom out to the yard, so outside lights, cameras and the doorbell can be marked and seen where they are. The normal view now makes room for devices just outside the walls.
- Yard picture: put a picture of your property from above under the house (Mark devices > Yard and property line). Get one from the U.S. Geological Survey, or choose your own. Tap two corners of the house in it and it lines up by itself. It stays on your Home Assistant.
- Property line: tap the corners of your property to draw it on the plan. Whole property then zooms to fit it.
- Show photos on Today starts the slideshow. Swipe, or use the arrows, to move through the photos and back.
- The slideshow stays up until you tap Exit in the corner, so a stray touch no longer closes it.
- Shutters: note how far the shutter in each grille is open (Vents > Note the shutters). They count in the estimate, and rooms whose pipes have no damper now get advice too.
- Every marked device is listed beside the picture, inside and outside, with a switch.

## 0.12.0
- Dinner tonight: open a recipe and tap Make this tonight. The other recipes are hidden for the rest of the day, and Change brings them back up.
- Give a recipe any day in the next week. Recipes with a day come first in the list, and each takes over as Dinner tonight when its day comes. Recipes without a day stay in the list.
- A chore ticked by mistake can be unticked for 10 seconds without the PIN, with Undo or by tapping it again.
- The thermostat asks before it changes temperature, switches mode or turns off.

## 0.11.1
- Today on a wall screen: recipes take less room, so more of them show, and room names are no longer cut short.

## 0.11.0
- Wall screens: wide landscape screens, such as a 21.5-inch wall display, get their own layout. It fills the screen with larger text and buttons, whatever pixel size the screen reports.
- Today on a wall screen shows everything at once, with no scrolling: what's coming up, chores you can tick right there, upkeep, meals, groceries, the thermostat, room temperatures, lights and the front door. Longer lists end with a button that opens the rest.
- Cameras has its own button at the side on wall screens, and the pictures are larger.
- The calendar fills a wall screen and fits more events in each day.
- The thermostat shows the temperature inside first, with what it's set to underneath. Speakers show their volume.

## 0.10.0
- Furnace and ducts: Heating vents > Mark vents > Furnace and ducts. Mark the furnace and draw the main supply and return ducts. The plan shows them with a pipe to each vent, and rooms far from the furnace are given less air.
- Vent estimates now count friction in the pipes, so a large grille on a small pipe no longer looks better than it is.
- Heating vents points out a cold room with no supply, and pipes that look small for the system.

## 0.9.0
- Import a calendar from a PDF, such as the month a school sends home: Calendar > Import PDF. It reads the events and their dates, you check them and pick whose calendar they go on, and Undo takes them back off.

## 0.8.0
- Plan view: see the house flat from straight above, on the 3D house, Airflow and Heating vents pages. Drag to move around. Marking devices or vents now starts in it.
- Scroll to zoom in on the spot under the mouse, or pinch on a touch screen.
- Airflow > Temperatures: how warm each room would settle with this wind and outside temperature, with the heating or cooling on or off. Tap a room to see which wind cools it most.
- Window quality: say what glass you have and how well it seals, for the house or for one room. Heating vents uses it too.
- Airflow starts with the windows closed.

## 0.7.0
- 3D house: House > 3D house shows your floor plan in 3D. Lit rooms glow, and tapping a room or a device switches it.
- Mark devices puts anything from Home Assistant where it is in the house, and moves or removes it later. Needs the grown-up PIN.
- Airflow: 3D house > Airflow estimates how outside air moves through the rooms. Open and close windows and doors on the picture, change the wind or use the wind right now, and see which rooms stay stale.
- Heating vents: mark supplies, returns and dampers on the plan with their size and height. It estimates how the air is shared between the rooms and which dampers to try.

## 0.6.0
- Cameras: House > Cameras shows a current picture from each camera you list on the Configuration tab. Tap one to watch it live.

## 0.5.0
- Night clock: buttons for the lights you pick, such as the backyard, that work without leaving the dark screen. List them under Night screen lights on the Configuration tab.
- The night clock now closes with its Exit button, so a stray touch no longer lights up the room.

## 0.4.0
- Upkeep: jobs around the house that come back, such as furnace filters, water filters and softener salt. Pick several at once from a list of ideas, or add your own.
- Jobs show on the calendar on the day to finish them, and on Today in the week before. Marking one done sets its next date.
- Optional reminders on the phones you pick.

## 0.3.0
- Doorbell: when somebody rings, every open screen shows who's there, even over the slideshow.
- House shows the picture from the last ring, with a Watch live button. Set the two doorbell entities on the Configuration tab.

## 0.2.1
- Wide screens show two tall photos side by side.
- Tap a photo to see it larger or delete it. Delete photos lets you pick several at once.

## 0.2.0
- Photo slideshow: add photos from your phone under House > Photos. They show on a wall tablet when nobody is using it, with the time, weather and next event.
- Start the slideshow by hand on any screen. Removing photos needs the grown-up PIN.

## 0.1.2
- Opens faster: small copies of meal photos, and files are kept between visits.
- Lighter on phones and wall tablets: a light or sensor changing no longer reloads every calendar and meal.

## 0.1.1
- Today shows the high and low for weather services that only give a day/night forecast.

## 0.1.0
- First version: Today, Calendar, Chores and House.
- Add, change and delete events on calendars kept in Home Assistant.
- Today shows a clock, the hourly forecast, who is home and a countdown to the next event.
- Optional clock screen for a wall tablet when nobody is using it.
- Meals come from Kitchen List's Want to cook list.

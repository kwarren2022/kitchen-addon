# Family Panel

Calendar, chores, meals and house controls on one screen. Open **Family** in the sidebar.

## Set it up

Everything is on this app's **Configuration** tab. Use **⋮ → Edit in YAML** to paste it in one go:

```yaml
weather: weather.home
climate: climate.thermostat
idle_minutes: 10       # photos, or a big clock, on a wall tablet when idle; 0 = off
calendars:
  - entity: calendar.sam
    name: Sam
    color: "#6B5FC4"
    person: person.sam   # optional: shows who is home
kids:
  - id: sam          # as in input_boolean.chore_sam_bed
    name: Sam
rewards:
  - name: Ice cream run
    stars: 25
temperatures:
  - entity: sensor.playroom_temperature
    name: Playroom
lights:
  - entity: switch.porch
    name: Porch
night_lights:               # optional: buttons on the dim night clock
  - entity: switch.porch
    name: Porch
speakers:
  - entity: media_player.kitchen
    name: Kitchen
power: sensor.house_power                   # optional: watts right now
energy: sensor.house_electricity            # optional: kWh total, for the graph
cameras:                    # optional
  - entity: camera.driveway
    name: Driveway
    wide: true              # only if its picture looks squeezed
doorbell_camera: camera.doorbell            # optional
doorbell_ring: event.doorbell_doorbell      # optional: opens the picture on a ring
```

Save, then restart the app.

## Calendars kept in Home Assistant

**Settings → Devices & services → Add integration → Local Calendar** makes a calendar that lives on your
Home Assistant box. It needs no Google sign-in, and is part of Home Assistant backups. To bring an existing
calendar over, choose to upload an iCalendar (.ics) file when you add it.

Events on Local Calendars can be added, changed and deleted from the panel. Repeating events can be added and
deleted, but not changed. Google calendars still show, and can be added to if Home Assistant has write access.
Local Calendars don't appear in the iPhone Calendar app; use the Family screen in the Home Assistant app instead.

## Import a calendar from a PDF

**Calendar → Import PDF** reads the events out of a PDF, such as the month a school sends home. It understands a month
grid (a box for each day) and a plain list of dates. Check the list against the picture of the page, untick or reword
what you like, pick whose calendar it goes on, and choose **Add**. **Undo** on the last screen takes them all back off.

Events that are already on that calendar are skipped, so importing the same PDF twice adds nothing. Pictures in the PDF
can't be read, and neither can a scan or a photo of a calendar. The PDF itself isn't kept.

## Photo slideshow

On your phone, open **Family → House → Photos** and tap **Add photos**. Pick as many as you like, and keep the page
open until it finishes. On an iPhone this includes everything in iCloud Photos.

The app keeps smaller copies (up to 2048 pixels) on your Home Assistant box. They
are included in Home Assistant backups. Photos show on tablets and other large screens after `idle_minutes`
without a touch. Swipe or use the arrows to move through them; **Exit** brings the panel back. **Photos** on Today
starts them right away on any screen. Set the tablet itself to stay awake.

The day each photo was taken, and the town, show in small letters in its corner. On an iPhone, tap **Options** in the photo
picker and turn on **Location** before choosing photos, or the town is left out; Android phones often leave it out too. The app
looks the town up in a list of its own, so no location is sent to anyone, and keeps only the town's name, not the exact spot.

On the Photos page, a photo with no date or town is marked, and **No town** and **No date** show only those. To fill them in, tap
**Fill in dates and towns** and pick the same photos again. It never adds a photo, so picking too many is fine. A photo that was
saved without a location, such as a screenshot or one from a text message, stays without a town.

US town outlines are from the Census Bureau. Towns elsewhere are the nearest of 15,000 people or more, from
[GeoNames](https://www.geonames.org) (CC BY 4.0).

From 9 PM to 6 AM a dim clock shows instead, with a button for each of the `night_lights`. Touching anywhere else does
nothing; **Exit** brings the panel back.

To delete one, tap it on the Photos page and choose **Delete**. For several, choose **Delete photos** and tap each one.
Deleting needs the grown-up PIN, and never touches the copies on your phone or in iCloud.

Photos already in the slideshow are skipped, even when they come from another phone or as a smaller copy, so it's fine to pick
the same ones again. A cropped or edited version counts as a new photo.

## Shortcuts on Today

**3D house** opens the house plan, once one is loaded. **Kitchen** opens Kitchen List on its Recipes page, with its Cook and
list pages one tap away. **Photos** starts the slideshow.

## Wall screens
Landscape screens at least 940 pixels wide get a layout made for reading from across the room. **Today** shows the day, chores,
upkeep, meals and the house without scrolling, and chores and lights can be switched there. It sizes itself to the screen, so
the tablet's own display size setting can stay as it is. Phones and smaller or squarer tablets keep the scrolling layout.

## Electricity

With `power` and `energy` set, **House** shows what the house is using right now and a graph of today by the hour, or the last
7 or 30 days. Tap a bar for its amount. The cost shows too once the kWh sensor has a price in Home Assistant's **Energy** dashboard.
Home Assistant updates the graph every 5 minutes.

## Cameras

**House → Cameras** (or **Cameras** at the side of a wall screen) shows a picture from each of the `cameras`, renewed about every ten seconds while the page is open.
Tap one to watch it live for up to five minutes. There is no sound. Everybody who can open Family can watch them.

Any camera entity in Home Assistant works. For a security recorder, use each camera's smaller second stream (H.264), which
is easier on the tablet. Many recorders squeeze that stream; `wide: true` stretches it back to 16:9.

## 3D house

**House → 3D house** shows your home from above. Drag to turn it and pinch to zoom. Tap a device to use it, or a room to
switch all the lights marked in it. **Devices**, **Temps and vents** and **Fresh air** at the top change what the same
picture shows.

**Add house plan** takes a `house.json` file with the walls and rooms. It stays in this app's data on your Home Assistant.
**Mark devices → Replace plan** swaps it for a newer one and keeps your devices where they are.

**Mark devices** (grown-up PIN) puts your devices on it: pick one, then tap where it is. Drag to move one, or tap it to
rename or remove it. Lights, switches, fans, speakers, temperature sensors and the thermostat in Home Assistant can go on it, and so can
the cameras listed in `cameras` and the doorbell. Everybody who can open Family can use what you mark.

**Whole property** zooms out to the yard, for lights and cameras outside. To see the real driveway, trees and fences there,
tap **Mark devices → Yard and property line**. **Get a satellite picture** sends your home's location, as set in Home
Assistant, to the U.S. Geological Survey and saves the picture it sends back; nothing is sent until you choose it. Or choose
your own picture from straight above, such as your survey. Then tap two corners of the house in it, and it's turned and sized
to fit. **Draw the property line** by tapping its corners. It all stays in this app's data. A line you draw is a guide, not a survey.

**Fresh air** shows where outside air would go. Tap a window or door in the picture to open or close it there, and tap a
room to try an exhaust fan. It uses the wind from your weather entity, or tap the weather to choose any. Set there which way the front door
faces once (grown-up PIN), or the wind will come from the wrong side. It opens nothing in the real house.

It's an estimate for comparing choices: each room counts as one evenly mixed space, windows open halfway, and trees,
neighboring houses and stairs are left out.

**Plan view** shows the floor flat, from straight above: drag to move, scroll or pinch to zoom in on a spot. Marking
devices or vents starts in it.

**Temps and vents** estimates how warm each room settles, with the wind, the outside temperature, the windows and the vents all
counted together, and lists what to turn to even the rooms out:

- **Vents to change:** the most helpful first, with where each damper or shutter is now, where to turn it, and what that does to
  the room. The numbers match the yellow ones on the picture. Turn it by hand, then tap it and **Done** (grown-up PIN). The
  panel can't move a damper.
- **What turning vents can't fix:** a door to leave ajar, and bigger jobs such as a larger pipe, a second supply or sealing drafts, each tried in the same
  estimate. A room whose sensor reads far from what its settings should give is listed as one to check.
- **Rooms:** coldest first, now and after the changes. Tap one for its air, its vents, its windows and which wind suits it.

**Now** and **After** color the picture either way. Tap the weather to try a windy night or another temperature, and **Heating** to
switch to cooling or off. With the system off it looks about 3 hours ahead. The list can change with the weather, so go by a
day that is typical for the season.

Tap **Mark vents**, then **Add supply** or **Add return**, and tap where it is. Give its height on the wall, the grille's size, the
pipe behind it and its damper; vents on one damper share it. Under **Your setup**, set the system's size in tons, the kind of
**Windows** (tap a room to give it its own), and note how far each shutter is open. Without a note a shutter counts as open.
Where a pipe has its own damper, the shutter is best left open, because a half-shut grille is noisier.

Room sensors make the estimate better: mark one on the plan, or list it in `temperatures` under the same name as a room. The
estimate is matched to them in the present weather. After turning vents, give the rooms a day before going by the list again.
A sensor that has sent nothing for 4 hours is left out until it reports again.

**Your setup → Doors** says how each door inside is usually left, by day and at night (grown-up PIN): open, ajar (about three
inches) or shut. A shut room can't share warmth with the hall and has only the gap under the door to pass air, so a room short
of air gets much colder with its door shut. Dampers stay where they are all day, so the list picks the settings that do best for
both. Each room then shows a day and a night temperature, and **Day** and **Night** switch the picture. If a shut door still
leaves a room far off, the list suggests leaving it ajar. Night is 9 PM to 6 AM. Until the doors are set they count as the plan
shows them, or as opened under **Fresh air**.

**Your setup → Thermostat** marks where the thermostat hangs (grown-up PIN). The heating or cooling runs until that room reaches the
setting, so the other rooms are worked out from there. In a hall, the nearest room stands in for it. Less air in the
thermostat's room makes the system run longer, and the other rooms get more; the list says so next to those changes.

**Mark vents → Furnace and ducts** places the furnace and draws the main ducts: tap the start, each corner and the end,
then **Finish duct** and give its size. The pipe from a duct to each vent is drawn as a straight guess and used for the
distance. Ducts show on every floor.

It assumes ordinary bends and no leaks, a basement that is below ground, and, until the thermostat is marked, its setting as the
average of the living floor. It leaves out sunshine, except for an ordinary sunny afternoon when cooling. An air speed reading at every supply
(feet a minute, from an inexpensive airflow meter) replaces most of the guessing.

## Doorbell

Works with any doorbell that has a camera entity in Home Assistant. A ring opens its picture on every screen that has
the panel open, and closes again after a minute unless somebody touches it. **House** keeps the picture from the last
ring, and **Watch live** opens the camera at any time, for up to five minutes.

Screens whose browser can't play live video get a new picture every couple of seconds instead. There is no sound, and
no talking back; use the doorbell's own app for that.

## Upkeep

**Upkeep** keeps track of jobs that come back. **Pick from ideas** adds several common ones at once, and **Add a job**
makes your own, repeating or just once. Each job shows on this app's calendar on the day to finish it, stays on today
while it's overdue, and moves to its next date when you tap **Done**. Tap a job to see when it was last done, use an
earlier date, or undo. The jobs stay in this app, so they don't appear in Google Calendar or the iPhone Calendar app.

**Reminders** picks which phones get a message, and when. Phones appear there once they're signed in to the Home
Assistant app with notifications allowed.

## Meals

Tap **Want to cook** on a recipe in Kitchen List and it shows here. **Cooked it** takes it off both.

Open a recipe to choose **Make this tonight** or give it a day in the next week. Each day has one dinner, so choosing another
puts the first one back in the list without a day. While there's a dinner for tonight, only that one shows; **Change** opens
the rest. A dinner that wasn't cooked on its day goes back to having none. The days are kept in this app, so Kitchen List doesn't show them.

## Chores

The panel uses the chore toggles, stars, PIN and scripts already in Home Assistant. Kids can tick chores, and
undo a wrong tick for 10 seconds. After that, unticking one needs the grown-up PIN, as do spending stars and giving bonus stars.

// Checks the list of changes on a made-up house: a room on each side of a hall, over a basement.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const load = (f) => import("data:text/javascript;base64," + readFileSync(new URL("../family_panel/panel/static/" + f, import.meta.url)).toString("base64"));
const T = Object.assign({}, ...await Promise.all(["air.js", "vents.js", "warmth.js", "comfort.js"].map(load)));

const box = (x1, y1, x2, y2) => ({ outer: [[x1, y1], [x2, y1], [x2, y2], [x1, y2]], holes: [] });
const floor = {
  id: "main", name: "Main floor", height: 96, walls: [{ ...box(0, 0, 306, 132), holes: [box(6, 6, 150, 126).outer, box(156, 6, 300, 126).outer] }], things: [],
  rooms: [{ name: "West", label: [78, 66], ...box(6, 6, 150, 126) }, { name: "East", label: [228, 66], ...box(156, 6, 300, 126) }],
  openings: [{ kind: "window", box: [0, 48, 6, 84] }, { kind: "door", box: [150, 50, 156, 82] }, { kind: "window", box: [300, 48, 306, 84] }],
};
const model = { floors: [floor, { id: "basement", name: "Basement", height: 96, walls: [box(0, 0, 306, 132)], things: [], openings: [], rooms: [{ name: "Basement", label: [150, 66], ...box(6, 6, 300, 126) }] }] };
const plan = T.survey(floor);
const vent = (id, x, more = {}) => ({ id, type: "supply", place: "floor", width: 10, height: 4, pipe: 6, fpm: null, fpm_at: 100, shutter: null, damper: null, floor: "main", x, y: 20, ...more });
const weather = { out: -5, wind: 0, from: 270, mode: "heat" };
const run = (vents, open = {}, more = {}, temps = []) => T.comfort(model, { vents, dampers: Object.entries(open).map(([id, at]) => ({ id, name: id, open: at })), tons: 2 },
  { front: 180, windows: { rooms: {} }, open: new Set(), fans: new Set(), inside: 20, target: 20, advise: true, live: weather, ...weather, ...more }, new Map(temps), { ...T, plan, floor });
const spread = ([a, b]) => b - a, room = (out, name) => out.rooms.find((r) => r.name === name);
const two = [vent("1", 60, { damper: "a" }), vent("2", 240, { damper: "b" })];

const even = run(two, { a: 100, b: 100 });
assert.equal(even.steps.length, 0, "an even house is left alone");
assert.ok(room(even, "Basement").now > 5 && room(even, "Basement").now < 20, "the basement is counted");

// One side nearly shut: opening it comes first, and evens the rooms out.
const shut = run(two, { a: 25, b: 100 });
assert.ok(room(shut, "West").now < room(shut, "East").now - 2);
assert.ok(shut.steps[0].gate.id === "a" && shut.steps[0].to > 25);
assert.ok(spread(shut.range(shut.after.t)) < spread(shut.range(shut.before.t)) / 3);
assert.ok(shut.steps.every((s) => s.to > 0), "never fully shut");

// Wind on one side changes what to turn.
const wind = run([...two, vent("3", 100, { damper: "a" })], { a: 50, b: 100 }, { wind: 25, windows: { glass: "single", seal: "drafty", rooms: {} } }), calm = run([...two, vent("3", 100, { damper: "a" })], { a: 50, b: 100 });
assert.ok(room(wind, "West").now < room(calm, "West").now - 0.5);
assert.ok((wind.best.get("a") - wind.best.get("b")) > (calm.best.get("a") - calm.best.get("b")), "a windy side is given more");

// Everything shut strains the blower, so some is opened even in an even house.
const tight = run(two, { a: 0, b: 0 });
assert.ok(tight.flow.openness(tight.flow.now) < T.STRAIN && tight.flow.openness(tight.best) >= T.STRAIN - 0.02 && tight.steps.length === 2);

// A shutter whose pipe has its own damper is only ever opened.
const wide = run([vent("1", 60, { damper: "a", shutter: 25 }), vent("2", 240)], { a: 100 });
assert.ok(wide.steps.length === 1 && wide.steps[0].gate.vent.id === "1" && wide.steps[0].to === 100);

// No supply: no damper fixes that, so a supply is suggested.
const bare = run([vent("2", 240)]);
assert.ok(bare.steps.length === 0 && bare.jobs[0].kind === "supply" && bare.jobs[0].first && bare.zones[bare.jobs[0].zone].name === "West");
assert.ok(bare.jobs[0].t[bare.jobs[0].zone] > room(bare, "West").now + 1);
assert.ok(run(two, { a: 100, b: 100 }, { wind: 20, windows: { glass: "single", seal: "drafty", rooms: {} } }).jobs.some((j) => j.kind === "seal" && j.saves > 0.03), "sealing drafts saves heat");

// A sensor corrects its room, and a big difference is pointed out.
const felt = run(two, { a: 100, b: 100 }, {}, [["main:0", 16]]);
assert.ok(felt.tuned && Math.abs(room(felt, "West").now - 16) < 0.2 && room(felt, "West").odd < -3 && room(felt, "East").odd === 0);
assert.ok(felt.steps.some((s) => s.gate.id === "b" && s.to < 100), "and the list goes by it");
assert.ok(!run(two, { a: 100, b: 100 }, { mode: "cool", out: 33 }, [["main:0", 16]]).tuned, "but not in the other season");

// The thermostat's own room sits at the setting, and the rest follow from there.
const shutWest = room(shut, "West").now, shutEast = room(shut, "East").now;
const inWest = run(two, { a: 25, b: 100 }, { stat: "main:0" }), inEast = run(two, { a: 25, b: 100 }, { stat: "main:1" });
assert.ok(Math.abs(room(inWest, "West").now - 20) < 0.05 && room(inWest, "East").now > shutEast + 1, "in the cold room it overheats the other");
assert.ok(Math.abs(room(inEast, "East").now - 20) < 0.05 && room(inEast, "West").now < shutWest - 1, "in the warm room it leaves the other cold");
assert.ok(room(inWest, "West").stat && !room(inWest, "East").stat && inWest.steps[0].gate.id === "a");
assert.ok(Math.abs(room(inWest, "West").later - 20) < 0.05 && spread(inWest.range(inWest.after.t)) < 0.7);
assert.equal(room(run(two, { a: 25, b: 100 }, { stat: "main:9" }), "West").now, shutWest, "a room that isn't there changes nothing");
// A sensor elsewhere still corrects its room, one beside the thermostat is left out, and neither runs away.
const both = run(two, { a: 100, b: 100 }, { stat: "main:0" }, [["main:0", 17], ["main:1", 22]]);
assert.ok(Math.abs(room(both, "West").now - 20) < 0.05 && Math.abs(room(both, "East").now - 22) < 0.3 && room(both, "West").odd === 0);
// Still warming up: both rooms 3 short of the setting is no reason to call either cold.
const early = run(two, { a: 100, b: 100 }, { stat: "main:0", inside: 17 }, [["main:1", 17]]);
assert.ok(early.steps.length === 0 && Math.abs(room(early, "East").now - 20) < 0.5, `${room(early, "East").now}`);

// Just turned: the sensor still shows the old setting, so the room isn't taken to be colder than it is.
const turned = run(two, { a: 100, b: 100 }, { live: { ...weather, vents: { a: 25, b: 100 } } }, [["main:0", room(shut, "West").now]]);
assert.ok(turned.steps.length === 0 && Math.abs(room(turned, "West").now - room(even, "West").now) < 0.3);

// Doors: a room short of air borrows warmth through an open door, and gets much colder once it's shut. One group of settings suits both.
const ways = [{ open: new Set([1]), ajar: new Map() }, { open: new Set(), ajar: new Map() }], back = { ...vent("r", 200), type: "return", width: 20, height: 10 };
const doors = run([...two, back], { a: 25, b: 100 }, { cases: ways }), west = room(doors, "West"), swing = (when) => Math.abs(west.at[0][when] - west.at[1][when]);
assert.ok(doors.cases === 2 && west.at[1].now < west.at[0].now - 1, `shut, it's colder: ${west.at.map((a) => a.now)}`);
assert.ok(doors.steps.length && swing("later") < swing("now") / 2, `${swing("now")} to ${swing("later")}`);
for (const k of [0, 1]) { const v = doors.view(k); assert.ok(spread(doors.range(v.after.t)) < Math.max(1.2, spread(doors.range(v.before.t)) / 2)); assert.equal(room(v, "West").now, west.at[k].now); }
assert.equal(run([...two, back], { a: 25, b: 100 }, { cases: [ways[1]] }).view(0).before.t[0], doors.view(1).before.t[0], "each case stands alone");
// The air blown into a shut room has only the gap under the door to leave by, so less gets in.
const [free, held] = [0, 1].map((k) => room(run([...two, back], { a: 100, b: 100 }, { cases: ways }).view(k), "West").cfm);
assert.ok(held < free * 0.99 && held > free * 0.3, `${free} ${held}`);
// Nothing to turn, and still far apart with the door shut: leave it ajar.
const stuck = run([vent("2", 240), back], {}, { cases: ways }), ajar = stuck.jobs.find((j) => j.kind === "ajar");
assert.ok(ajar && ajar.case === 1 && ajar.door === 1 && stuck.zones[ajar.zone].name === "West" && ajar.t[ajar.zone] > room(stuck, "West").at[1].later + 0.5);
// A sensor is compared with the doors as they are now.
const nightly = run([...two, back], { a: 25, b: 100 }, { cases: ways, live: { ...weather, doors: 1 } }, [["main:0", west.at[1].now]]);
assert.ok(Math.abs(room(nightly, "West").odd) < 0.1 && Math.abs(room(nightly, "West").at[0].now - west.at[0].now) < 0.1);

const off = run(two, { a: 25, b: 100 }, { mode: "off", advise: false });
assert.ok(off.steps.length === 0 && off.jobs.length === 0 && off.before.btu === 0);
const unmarked = run([]);
assert.ok(!unmarked.piped && unmarked.steps.length === 0 && spread(unmarked.range(unmarked.before.t)) < 0.5);

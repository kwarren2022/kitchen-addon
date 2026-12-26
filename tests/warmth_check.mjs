// Checks the room temperature estimate on a made-up house: two equal rooms, a shut door between, a window at each end.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const load = (f) => import("data:text/javascript;base64," + readFileSync(new URL("../family_panel/panel/static/" + f, import.meta.url)).toString("base64"));
const { shell, windowsIn } = await load("vents.js"), { survey, solve, solveLinear } = await load("air.js"), { house, glassLoss } = await load("warmth.js");

const box = (x1, y1, x2, y2) => ({ outer: [[x1, y1], [x2, y1], [x2, y2], [x1, y2]], holes: [] });
const floor = {
  id: "main", name: "Main floor", height: 96, walls: [{ ...box(0, 0, 306, 132), holes: [box(6, 6, 150, 126).outer, box(156, 6, 300, 126).outer] }], things: [],
  rooms: [{ name: "West", label: [78, 66], ...box(6, 6, 150, 126) }, { name: "East", label: [228, 66], ...box(156, 6, 300, 126) }],
  openings: [{ kind: "window", box: [0, 48, 6, 84] }, { kind: "door", box: [150, 50, 156, 82] }, { kind: "window", box: [300, 48, 306, 84] }],
};
const plan = survey(floor), parts = shell({ floors: [floor] }, 180);
assert.deepEqual(parts.map((p) => [p.glass.length, p.glass[0].facing, Math.round(p.wall), p.doors]), [[1, 270, 34, 0], [1, 90, 34, 0]]);
const run = ({ windows = {}, open = [], wind = 15, from = 270, cfm, extra, ...more } = {}) => {
  const glass = (name) => windowsIn(windows, "main", name), leak = (l) => glass(floor.rooms[l.rooms.find((r) => r >= 0)].name).leak;
  const air = solve(plan, { open: new Set(open), fans: new Set(), wind, from, front: 180, warmth: 20, leak });
  const it = house(parts, "main", air, (p) => glass(p.name), { out: -5, inside: 20, target: 20, mode: "heat", tons: 2, solveLinear, ...more }), out = it.settle(cfm && new Map([["main:0", cfm[0]], ["main:1", cfm[1]]]), extra);
  return { ...out, it, west: out.t[0], east: out.t[1] };
};
const near = (a, b, by = 0.05) => assert.ok(Math.abs(a - b) < by, `${a} and ${b}`);

const calm = run({ wind: 0 }), west = run(), east = run({ from: 90 });
near(calm.west, 20); near(calm.east, 20);
assert.ok(west.west < west.east - 0.5, `the side the wind hits runs cooler: ${west.west} ${west.east}`);
near(west.west, east.east); near(west.mean, 20);
assert.ok(west.btu > calm.btu * 1.05, "wind costs heat");

const drafty = run({ windows: { glass: "single", seal: "drafty", rooms: {} } }), good = run({ windows: { glass: "triple", seal: "tight", rooms: {} } });
assert.ok(drafty.btu > west.btu && west.btu > good.btu, "better windows need less heat");
assert.ok(drafty.east - drafty.west > good.east - good.west, "and even out the rooms");
const one = run({ wind: 0, windows: { rooms: { "main:West": { glass: "single", seal: "average" } } } });
assert.ok(one.west < one.east - 0.5, "one room with poor windows runs cooler");
near(glassLoss(0.45, 4.5), 0.45, 0.01);

const off = run({ mode: "off" });
assert.ok(off.west < 20 && off.west > -5 && off.west < off.east && off.btu === 0, "with the system off it cools down");
const wide = run({ open: [0, 1, 2], out: -20, wind: 25 });
assert.ok(wide.short && wide.mean < 18, "wide open in a gale, the furnace can't keep up");
const summer = run({ mode: "cool", out: 35 });
near(summer.mean, 20); assert.ok(summer.west > summer.east && summer.btu > 0, "in summer the wind brings heat in");

// The vents and the wind count together.
const uneven = run({ wind: 0, cfm: [100, 300] }), windward = run({ cfm: [100, 300] }), helped = run({ cfm: [275, 200] });
assert.ok(uneven.west < uneven.east - 2 && windward.east - windward.west > uneven.east - uneven.west, "less air and more wind both cool a room");
assert.ok(Math.abs(helped.east - helped.west) < 1, "more air on the windy side makes up for the wind");
near(uneven.mean, 20);
const quick = windward.it.quick(windward.t)(new Map([["main:0", 100], ["main:1", 300]]));
near(quick[0], windward.west, 0.1);
const needs = run().it.needs(run().t);
assert.ok(needs[0] > needs[1] && Math.abs(needs[0] + needs[1] - 1) < 1e-9, "the windy side needs more");
near(run({ cfm: [200 * needs[0], 200 * needs[1]] }).west, 20, 0.2);

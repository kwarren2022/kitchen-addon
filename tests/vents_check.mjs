// Checks the heating and cooling estimate on a made-up house: two equal rooms side by side.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const load = (f) => import("data:text/javascript;base64," + readFileSync(new URL("../family_panel/panel/static/" + f, import.meta.url)).toString("base64"));
const { balance, roomAt } = await load("vents.js"), { survey, solve, field } = await load("air.js");

const box = (x1, y1, x2, y2) => ({ outer: [[x1, y1], [x2, y1], [x2, y2], [x1, y2]], holes: [] });
const floor = {
  id: "main", name: "Main floor", height: 96, walls: [{ ...box(0, 0, 306, 132), holes: [box(6, 6, 150, 126).outer, box(156, 6, 300, 126).outer] }], things: [],
  rooms: [{ name: "West", label: [78, 66], ...box(6, 6, 150, 126) }, { name: "East", label: [228, 66], ...box(156, 6, 300, 126) }],
  openings: [{ kind: "window", box: [0, 48, 6, 84] }, { kind: "open", box: [150, 50, 156, 82] }, { kind: "window", box: [300, 48, 306, 84] }],
};
const model = { floors: [floor] }, set = { front: 180, cooling: false, target: 70 };
const vent = (id, x, more = {}) => ({ id, type: "supply", place: "floor", width: 10, height: 4, pipe: 6, fpm: null, fpm_at: 100, damper: null, floor: "main", x, y: 20, ...more });
const dampers = (a = 100, b = 100) => [{ id: "a", name: "A", open: a }, { id: "b", name: "B", open: b }];
const run = (vents, d = [], temps) => balance(model, { vents, dampers: d, tons: 2 }, set, temps);

assert.equal(roomAt(floor, 3, 60).room, 0, "a grille in the wall belongs to the room beside it");
const even = run([vent("1", 60, { damper: "a" }), vent("2", 240, { damper: "b" })], dampers());
assert.ok(even.rooms.every((r) => Math.abs(r.flow - 400) < 1 && Math.abs(r.need - 400) < 8 && r.grade === "right"));
assert.ok(even.dampers.every((d) => d.try === 100), "balanced rooms are left alone");

// Three times the grilles on one side: turn that damper down, and leave the starved room's open.
const lots = run([vent("1", 60, { damper: "a" }), vent("2", 100, { damper: "a" }), vent("3", 130, { damper: "a" }), vent("4", 240, { damper: "b" })], dampers());
assert.deepEqual(lots.rooms.map((r) => r.grade), ["high", "low"]);
assert.ok(lots.dampers[0].try < 100 && lots.dampers[1].try === 100);
assert.ok(lots.rooms[1].later > lots.rooms[1].flow + 50);
assert.ok(Math.abs(lots.rooms.reduce((s, r) => s + r.flow, 0) - 800) < 1, "all the air goes somewhere");

const cold = run([vent("1", 60), vent("2", 240)], [], new Map([["main:0", 65], ["main:1", 70]]));
assert.ok(cold.rooms[0].need > cold.rooms[1].need * 1.2, "a cold room needs more heat");
const read = run([vent("1", 60, { fpm: 600 }), vent("2", 240, { fpm: 300 })]);
assert.equal(read.measured, 2);
assert.ok(Math.abs(read.rooms[0].flow - 125) < 1 && Math.abs(read.rooms[1].flow - 62.5) < 1, "readings are used as they are");
const shut = run([vent("1", 60, { damper: "a" }), vent("2", 240, { damper: "b" })], dampers(0, 0));
assert.ok(shut.tight && shut.dampers.every((d) => d.try === 100), "a choked system is opened up");
const none = run([]);
assert.ok(none.rooms.every((r) => r.grade === "none" && r.flow === 0) && none.returns.count === 0);
assert.ok(run([vent("1", 60), vent("9", 60, { type: "return", width: 20, height: 14 })]).returns.have === 280);

// The picture: air blown in on the west side is drawn back on the east side.
const map = survey(floor), open = new Set([1]);
const flow = solve(map, { open, fans: new Set(), blown: new Map([[0, 100], [1, -100]]), wind: 0, from: 0, front: 0, warmth: 0 });
assert.ok(flow.error < 0.01 && Math.abs(flow.ways[1].flow * 2118.88 - 100) < 2, "it all goes through the doorway");
flow.spots = [{ room: 0, spot: [30, 66], cfm: 100 }, { room: 1, spot: [276, 66], cfm: -100 }];
const paths = field(map, flow);
assert.ok(paths.u[paths.cell(90, 66)] > 0 && paths.u[paths.cell(216, 66)] > 0);

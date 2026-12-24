// Checks the heating and cooling estimate on a made-up house: two equal rooms side by side.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const load = (f) => import("data:text/javascript;base64," + readFileSync(new URL("../family_panel/panel/static/" + f, import.meta.url)).toString("base64"));
const { balance, roomAt, placeOf } = await load("vents.js"), { survey, solve, field } = await load("air.js");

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

// Ducts: the same two vents, one beside the furnace and one at the far end of a small duct.
const line = (more = {}) => ({ id: "m", type: "supply", width: 8, height: 6, points: [[60, 40], [1260, 40]], ...more });
const along = (more, extra = {}) => balance(model, { vents: [vent("1", 60), vent("2", 240)], dampers: [], tons: 2, furnace: { x: 60, y: 40 }, ducts: [line(more)], ...extra }, set);
const far = along({ points: [[60, 40], [240, 40]] }), wide = along({ width: 30, height: 10, points: [[60, 40], [240, 40]] });
assert.ok(far.rooms[0].flow > far.rooms[1].flow + 5 && Math.abs(far.total - far.rooms[0].flow - far.rooms[1].flow) < 1, "the far room gets less");
assert.ok(far.rooms[1].flow < wide.rooms[1].flow && wide.rooms[0].flow - wide.rooms[1].flow < 10, "a larger duct evens it out");
assert.ok(Math.round(far.vents[1].link.feet) === 17 && Math.abs(far.mains[0].cfm - 800) < 1 && far.mains[0].fpm > 2000);
const split = along({ points: [[60, 40], [150, 40]] }, { ducts: [line({ points: [[60, 40], [150, 40]] }), line({ id: "n", points: [[240, 100], [150, 100], [150, 40]] })] });
assert.ok(split.ducts.lines.supply[1].parent?.id === "m" && split.vents[1].link.duct.id === "n" && Math.abs(split.mains[0].cfm - 800) < 1 && split.mains[1].cfm < 500, "a duct can branch from another");
const metered = balance(model, { vents: [vent("1", 60, { fpm: 300 }), vent("2", 240, { fpm: 600 })], dampers: [], tons: 2, furnace: { x: 60, y: 40 }, ducts: [line()] }, set);
assert.ok(Math.abs(metered.rooms[1].flow - 125) < 2, "readings still win");
const big = run([vent("1", 60, { width: 14, height: 8, pipe: 5 }), vent("2", 240, { width: 8, height: 4, pipe: 5 })]);
assert.ok(big.rooms[0].flow < big.rooms[1].flow * 1.15, "the pipe decides, not the grille");

// Shutters: a pipe without a damper gets its advice from the shutter; one with its own damper keeps the shutter open.
const both = run([vent("1", 60, { shutter: 50 }), vent("2", 240, { shutter: 100 })]);
assert.ok(both.rooms[0].flow < both.rooms[1].flow - 100 && both.shutters[0].try === 100 && both.shutters[1].try === 100, "a half-shut grille gets less, and is opened");
const three = run([vent("1", 60, { shutter: 100 }), vent("2", 100, { shutter: 100 }), vent("3", 130, { shutter: 100 }), vent("4", 240, { shutter: 100 })]);
assert.ok(three.shutters.slice(0, 3).some((d) => d.try < 100) && three.shutters[3].try === 100);
assert.deepEqual(three.vents.map((v) => v.title), ["West 1", "West 2", "West 3", "East"]);
const pair = run([vent("1", 60, { damper: "a", shutter: 50 }), vent("2", 100, { damper: "b", shutter: 100 }), vent("4", 240)], dampers());
assert.ok(pair.shutters.every((d) => d.wide && d.try === 100) && pair.dampers.some((d) => d.try < 100));
const was = run([vent("1", 60, { fpm: 300, shutter_at: 50, shutter: 100 }), vent("2", 240, { fpm: 300 })]);
assert.ok(was.rooms[0].flow > was.rooms[1].flow * 1.2, "a reading counts with the shutter where it was then");
assert.deepEqual([placeOf(floor, 60, 60), placeOf(floor, 3, 10), placeOf(floor, 400, 60)], ["West", "", null]);

// The picture: air blown in on the west side is drawn back on the east side.
const map = survey(floor), open = new Set([1]);
const flow = solve(map, { open, fans: new Set(), blown: new Map([[0, 100], [1, -100]]), wind: 0, from: 0, front: 0, warmth: 0 });
assert.ok(flow.error < 0.01 && Math.abs(flow.ways[1].flow * 2118.88 - 100) < 2, "it all goes through the doorway");
flow.spots = [{ room: 0, spot: [30, 66], cfm: 100 }, { room: 1, spot: [276, 66], cfm: -100 }];
const paths = field(map, flow);
assert.ok(paths.u[paths.cell(90, 66)] > 0 && paths.u[paths.cell(216, 66)] > 0);

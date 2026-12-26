// Checks how the system's air is shared, on a made-up house: two equal rooms side by side.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const load = (f) => import("data:text/javascript;base64," + readFileSync(new URL("../family_panel/panel/static/" + f, import.meta.url)).toString("base64"));
const { airflow, roomAt, placeOf } = await load("vents.js"), { survey, solve, field } = await load("air.js");

const box = (x1, y1, x2, y2) => ({ outer: [[x1, y1], [x2, y1], [x2, y2], [x1, y2]], holes: [] });
const floor = {
  id: "main", name: "Main floor", height: 96, walls: [{ ...box(0, 0, 306, 132), holes: [box(6, 6, 150, 126).outer, box(156, 6, 300, 126).outer] }], things: [],
  rooms: [{ name: "West", label: [78, 66], ...box(6, 6, 150, 126) }, { name: "East", label: [228, 66], ...box(156, 6, 300, 126) }],
  openings: [{ kind: "window", box: [0, 48, 6, 84] }, { kind: "open", box: [150, 50, 156, 82] }, { kind: "window", box: [300, 48, 306, 84] }],
};
const model = { floors: [floor] };
const vent = (id, x, more = {}) => ({ id, type: "supply", place: "floor", width: 10, height: 4, pipe: 6, fpm: null, fpm_at: 100, damper: null, floor: "main", x, y: 20, ...more });
const dampers = (a = 100, b = 100) => [{ id: "a", name: "A", open: a }, { id: "b", name: "B", open: b }];
const run = (vents, d = []) => airflow(model, { vents, dampers: d, tons: 2 });

assert.equal(roomAt(floor, 3, 60).room, 0, "a grille in the wall belongs to the room beside it");
const even = run([vent("1", 60, { damper: "a" }), vent("2", 240, { damper: "b" })], dampers());
assert.ok(even.rooms.every((r) => Math.abs(r.flow - 400) < 1) && even.openness(even.now) === 1);
const half = run([vent("1", 60, { damper: "a" }), vent("2", 240, { damper: "b" })], dampers(25));
assert.ok(half.rooms[0].flow < 200 && half.rooms[1].flow > 400 && half.rooms[0].flow + half.rooms[1].flow < 800, "shutting one sends air to the other, and the blower moves less");
const tried = half.share(new Map([["a", 100], ["b", 100]])).cfm;
assert.ok(tried.every((n) => Math.abs(n - 400) < 1), "other positions can be tried");
const read = run([vent("1", 60, { fpm: 600 }), vent("2", 240, { fpm: 300 })]);
assert.equal(read.measured, 2);
assert.ok(Math.abs(read.rooms[0].flow - 125) < 1 && Math.abs(read.rooms[1].flow - 62.5) < 1, "readings are used as they are");
const metered2 = run([vent("1", 60, { fpm: 300, damper: "a", fpm_at: 25 }), vent("2", 240, { fpm: 600 })], dampers(25).slice(0, 1));
assert.ok(Math.abs(metered2.rooms[0].flow - 62.5) < 1, "also with a damper partly shut");
assert.ok(run([vent("1", 60, { damper: "a" }), vent("2", 240, { damper: "b" })], dampers(0, 0)).openness(new Map([["a", 0], ["b", 0]])) < 0.6, "a choked system is known");
const none = run([]);
assert.ok(none.rooms.every((r) => r.flow === 0) && none.returns.count === 0 && none.openness(none.now) === 1);
assert.ok(run([vent("1", 60), vent("9", 60, { type: "return", width: 20, height: 14 })]).returns.have === 280);

// Ducts: the same two vents, one beside the furnace and one at the far end of a small duct.
const line = (more = {}) => ({ id: "m", type: "supply", width: 8, height: 6, points: [[60, 40], [1260, 40]], ...more });
const along = (more, extra = {}) => airflow(model, { vents: [vent("1", 60), vent("2", 240)], dampers: [], tons: 2, furnace: { x: 60, y: 40 }, ducts: [line(more)], ...extra });
const far = along({ points: [[60, 40], [240, 40]] }), wide = along({ width: 30, height: 10, points: [[60, 40], [240, 40]] });
assert.ok(far.rooms[0].flow > far.rooms[1].flow + 5 && Math.abs(far.total - far.rooms[0].flow - far.rooms[1].flow) < 1, "the far room gets less");
assert.ok(far.rooms[1].flow < wide.rooms[1].flow && wide.rooms[0].flow - wide.rooms[1].flow < 10, "a larger duct evens it out");
assert.ok(Math.round(far.vents[1].link.feet) === 17 && Math.abs(far.mains[0].cfm - 800) < 1 && far.mains[0].fpm > 2000);
const split = along({ points: [[60, 40], [150, 40]] }, { ducts: [line({ points: [[60, 40], [150, 40]] }), line({ id: "n", points: [[240, 100], [150, 100], [150, 40]] })] });
assert.ok(split.ducts.lines.supply[1].parent?.id === "m" && split.vents[1].link.duct.id === "n" && Math.abs(split.mains[0].cfm - 800) < 1 && split.mains[1].cfm < 500, "a duct can branch from another");
const metered = airflow(model, { vents: [vent("1", 60, { fpm: 300 }), vent("2", 240, { fpm: 600 })], dampers: [], tons: 2, furnace: { x: 60, y: 40 }, ducts: [line()] });
assert.ok(Math.abs(metered.rooms[1].flow - 125) < 2, "readings still win");
const big = run([vent("1", 60, { width: 14, height: 8, pipe: 5 }), vent("2", 240, { width: 8, height: 4, pipe: 5 })]);
assert.ok(big.rooms[0].flow < big.rooms[1].flow * 1.15, "the pipe decides, not the grille");

// Shutters: noted ones can be turned; one whose pipe has its own damper is best left open.
const both = run([vent("1", 60, { shutter: 50 }), vent("2", 240, { shutter: 100 })]);
assert.ok(both.rooms[0].flow < both.rooms[1].flow - 100 && both.shutters.length === 2 && both.gates.length === 2, "a half-shut grille gets less");
const three = run([vent("1", 60), vent("2", 100), vent("3", 130), vent("4", 240)]);
assert.deepEqual(three.vents.map((v) => v.title), ["West 1", "West 2", "West 3", "East"]);
const pair = run([vent("1", 60, { damper: "a", shutter: 50 }), vent("2", 240)], dampers().slice(0, 1));
assert.ok(pair.shutters[0].wide && pair.shutters[0].vent.id === "1" && !both.shutters[0].wide);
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

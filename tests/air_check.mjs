// Checks the airflow estimate on a made-up house: two rooms side by side, a door between, a window at each end.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const code = readFileSync(new URL("../family_panel/panel/static/air.js", import.meta.url));
const { survey, solve, field, grade } = await import("data:text/javascript;base64," + code.toString("base64"));

const box = (x1, y1, x2, y2) => ({ outer: [[x1, y1], [x2, y1], [x2, y2], [x1, y2]], holes: [] });
const floor = {
  height: 96, walls: [{ ...box(0, 0, 306, 132), holes: [box(6, 6, 150, 126).outer, box(156, 6, 300, 126).outer] }],
  rooms: [{ name: "West", label: [78, 66], ...box(6, 6, 150, 126) }, { name: "East", label: [228, 66], ...box(156, 6, 300, 126) }],
  openings: [{ kind: "window", box: [0, 48, 6, 84] }, { kind: "open", box: [150, 50, 156, 82] }, { kind: "window", box: [300, 48, 306, 84] }],
};
const plan = survey(floor);
assert.deepEqual(plan.links.map((l) => [l.kind, l.outside, ...l.rooms]), [["window", true, -1, 0], ["open", false, 0, 1], ["window", true, 1, -1]]);
const run = (open, more = {}) => solve(plan, { open: new Set(open), fans: new Set(), wind: 9, from: 270, front: 180, warmth: 0, ...more });

const through = run([0, 1, 2]);  // west wind, front to the south: in at the west window, through, out at the east
assert.ok(through.error < 0.001, "air in matches air out");
assert.ok(through.ways.every((w) => w.flow > 0.01));
assert.ok(Math.abs(through.ways[0].flow - through.ways[2].flow) < 1e-4);
assert.ok(through.rooms[0].minutes < through.rooms[1].minutes && grade(through.rooms[1].minutes) === "good");
assert.ok(run([0, 1, 2], { from: 90 }).ways.every((w) => w.flow < -0.01), "the wind turns around");
assert.ok(run([0, 1, 2], { front: 0 }).ways.every((w) => w.flow < -0.01), "so does turning the house");

const shutDoor = run([0, 2]);
assert.ok(shutDoor.intake < through.intake / 5, "a closed door stops the breeze");
assert.ok(run([]).rooms.every((r) => grade(r.minutes) === "poor"));
const calm = run([0, 1, 2], { wind: 0 }), cold = run([0, 1, 2], { wind: 0, warmth: 15 });
assert.ok(Math.abs(calm.intake) < 0.01 && cold.rooms[0].minutes < calm.rooms[0].minutes, "cold air trades places with warm");
const fan = run([0, 1], { wind: 0, fans: new Set([1]) });
assert.ok(Math.abs(fan.intake - 80) < 0.5 && fan.ways[1].flow > 0, "a fan pulls its own amount through the house");

const paths = field(plan, through), middle = paths.cell(78, 66);
assert.ok(paths.u[middle] > 0.005 && Math.abs(paths.v[middle]) < paths.u[middle] / 5, "the air crosses the room from west to east");

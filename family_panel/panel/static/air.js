// How outdoor air would move through the house: an estimate for "what if I open this window", not a measurement.
//
// Every room is one point with a pressure. Wind pushes on the outside walls (Swami & Chandra's formula for low houses),
// each opening passes air according to the pressure across it, and the pressures are adjusted until every room lets out
// as much as it takes in. The age of the air in each room then follows from where its air comes from.
// Plan lengths are inches. Everything else is metric until it is shown.
const M = 0.0254, RHO = 1.2, CD = 0.6;
const CFM = 2118.88;                  // m³/s to cubic feet a minute
const FAN = 80 / CFM;                 // an ordinary bathroom fan
const SHELTER = 0.4;                  // wind at window height among other houses, compared with the weather report
const DOORWAY_WARMTH = 0.2;           // °C between two rooms, enough to trade some air through an open doorway

const inRing = ([x, y], ring) => {
  let is = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [a, b] = ring[i], [c, d] = ring[j];
    if (b > y !== d > y && x < (c - a) * (y - b) / (d - b) + a) is = !is;
  }
  return is;
};
const holds = (room, at) => inRing(at, room.outer) && !room.holes.some((h) => inRing(at, h));
const size = (ring) => Math.abs(ring.reduce((sum, [x, y], i) => { const [a, b] = ring[(i + 1) % ring.length]; return sum + x * b - a * y; }, 0) / 2);

// Rooms and the ways between them. Closets and sealed-off corners are left out.
export function survey(floor) {
  const area = floor.rooms.map((r) => size(r.outer) - r.holes.reduce((n, h) => n + size(h), 0));
  const counts = floor.rooms.map((r, i) => Boolean(r.name) && area[i] > 12 * 144 && !/closet|crawl/i.test(r.name));
  const at = (p) => floor.rooms.findIndex((r) => holds(r, p));
  const links = [];
  floor.openings.forEach((o, id) => {
    const [x1, y1, x2, y2] = o.box, across = x2 - x1 > y2 - y1, cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
    const reach = (across ? y2 - y1 : x2 - x1) / 2 + 5, wide = (across ? x2 - x1 : y2 - y1) * M;
    const n = across ? [0, 1] : [1, 0], ends = [-1, 1].map((s) => [cx + n[0] * s * reach, cy + n[1] * s * reach]), rooms = ends.map(at);
    if (rooms.some((r) => r >= 0 && !counts[r]) || rooms[0] === rooms[1]) return;
    const out = rooms.indexOf(-1), high = { window: 0.55, glass: 1.95, door: 2, garage: 2.1, open: 2 }[o.kind];  // a window opens about halfway
    const names = rooms.filter((r) => r >= 0).map((r) => floor.rooms[r].name);
    links.push({
      id, kind: o.kind, rooms, ends, at: [cx, cy], box: o.box, area: wide * high * (o.kind === "glass" ? 0.5 : 1), high, outside: out >= 0,
      normal: out < 0 ? null : n.map((v) => v * (out ? 1 : -1)),
      name: o.kind === "garage" ? "Garage door" : out < 0 ? `Door between ${names.join(" and ")}` : `${names[0]} ${{ window: "window", glass: "sliding door" }[o.kind] || "outside door"}`,
    });
  });
  // Rooms with nothing between them, such as a kitchen that runs into the living room.
  for (let a = 0; a < floor.rooms.length; a++) for (let b = a + 1; b < floor.rooms.length; b++) {
    if (!counts[a] || !counts[b]) continue;
    for (const [i, p] of floor.rooms[a].outer.entries()) for (const [j, r] of floor.rooms[b].outer.entries()) {
      const q = floor.rooms[a].outer[(i + 1) % floor.rooms[a].outer.length], s = floor.rooms[b].outer[(j + 1) % floor.rooms[b].outer.length];
      for (const [k, o] of [[0, 1], [1, 0]]) {
        if ([q, r, s].some((v) => Math.abs(v[k] - p[k]) > 1)) continue;
        const from = Math.max(Math.min(p[o], q[o]), Math.min(r[o], s[o])), to = Math.min(Math.max(p[o], q[o]), Math.max(r[o], s[o]));
        if (to - from < 18) continue;
        const mid = (from + to) / 2, spot = (d) => (k ? [mid, p[1] + d] : [p[0] + d, mid]), up = holds(floor.rooms[a], spot(5));
        links.push({ id: null, kind: "gap", rooms: up ? [b, a] : [a, b], ends: [spot(-5), spot(5)], at: spot(0), outside: false, high: floor.height * M,
          box: k ? [from, p[1] - 1, to, p[1] + 1] : [p[0] - 1, from, p[0] + 1, to], area: (to - from) * floor.height * M * M });
      }
    }
  }
  const xs = floor.walls.flatMap((w) => w.outer.map((p) => p[0])), ys = floor.walls.flatMap((w) => w.outer.map((p) => p[1]));
  const ratio = (Math.max(...xs) - Math.min(...xs)) / (Math.max(...ys) - Math.min(...ys));
  return { floor, counts, links, ratio, area, volume: area.map((a) => a * floor.height * M ** 3) };
}

// How hard wind presses on a wall. angle: between the wind and the wall's own direction; ratio: this wall to the next one.
function push(angle, ratio) {
  const a = Math.abs(angle), G = Math.log(ratio), s = Math.sin(a / 2), c = Math.cos(a / 2);
  return 0.6 * Math.log(1.248 - 0.703 * s - 1.175 * Math.sin(a) ** 2 + 0.131 * Math.sin(2 * a * G) ** 3 + 0.769 * c + 0.07 * (G * s) ** 2 + 0.717 * c * c);
}

export function solveLinear(A, b) {
  const n = b.length;
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]];
    for (let r = i + 1; r < n; r++) {
      const f = A[r][i] / A[i][i];
      if (f) { for (let c = i; c < n; c++) A[r][c] -= f * A[i][c]; b[r] -= f * b[i]; }
    }
  }
  for (let i = n - 1; i >= 0; i--) { for (let c = i + 1; c < n; c++) b[i] -= A[i][c] * b[c]; b[i] /= A[i][i]; }
  return b;
}

// set: { open: Set of opening ids, fans: Set of room numbers, wind: mph, from: compass degrees, front: compass degrees, warmth: °C in minus out,
//   leak: what gets by an opening when it is shut, in m²; ajar: Map of opening id to m², for a door that is neither open nor shut }
export function solve(plan, set) {
  const { links, volume, counts, ratio } = plan, zones = counts.flatMap((c, i) => c ? [i] : []), at = new Map(zones.map((z, i) => [z, i])), n = zones.length;
  const U = set.wind * 0.44704 * SHELTER, turn = (set.from - set.front - 180) * Math.PI / 180;
  const toward = [-Math.sin(turn), -Math.cos(turn)];  // where the wind is going, on the plan
  const ways = links.map((l) => {
    const part = set.ajar?.get(l.id), open = l.kind === "gap" || set.open.has(l.id) || part > 0.1, area = part ?? (open ? l.area : l.outside ? set.leak?.(l) ?? 0.005 : 0.012);  // cracks in an ordinary house, and the gap under a door
    let press = 0;
    if (l.outside) {
      const [x, y] = l.normal, angle = Math.acos(Math.max(-1, Math.min(1, -(x * toward[0] + y * toward[1]))));
      press = push(angle, y ? ratio : 1 / ratio) * RHO * U * U / 2;
    }
    return { ...l, open, area, press, a: at.get(l.rooms[0]), b: at.get(l.rooms[1]) };
  });
  const fan = zones.map((z) => (set.fans.has(z) ? FAN : 0) - (set.blown?.get(z) || 0) / CFM);  // air taken out, less air blown in
  const p = new Array(n).fill(0), SOFT = 1e-4;  // pascals: below this the flow is treated as smooth
  const across = (w, q) => (w.a == null ? w.press : q[w.a]) - (w.b == null ? w.press : q[w.b]);
  const flow = (w, q) => { const d = across(w, q), k = CD * w.area * Math.sqrt(2 / RHO); return k * d / (d * d + SOFT * SOFT) ** 0.25; };  // from a to b
  const off = (q) => { const r = fan.map((f) => -f); for (const w of ways) { const f = flow(w, q); if (w.a != null) r[w.a] -= f; if (w.b != null) r[w.b] += f; } return r; };
  const worst = (r) => Math.max(0, ...r.map(Math.abs));
  let rest = off(p);
  for (let step = 0; step < 200 && worst(rest) > 1e-8; step++) {
    const J = zones.map(() => new Array(n).fill(0));
    for (const w of ways) {
      const d = across(w, p), s = d * d + SOFT * SOFT, g = CD * w.area * Math.sqrt(2 / RHO) * (s ** -0.25 - d * d / 2 * s ** -1.25);
      if (w.a != null) J[w.a][w.a] += g; if (w.b != null) J[w.b][w.b] += g;
      if (w.a != null && w.b != null) { J[w.a][w.b] -= g; J[w.b][w.a] -= g; }
    }
    for (let i = 0; i < n; i++) J[i][i] += 1e-12;
    const change = solveLinear(J, [...rest]);
    let t = 1, next, left;
    do { next = p.map((v, i) => v + t * change[i]); left = off(next); t /= 2; } while (worst(left) >= worst(rest) && t > 1e-6);
    next.forEach((v, i) => { p[i] = v; }); rest = left;
  }

  // Age: the air in a room is its own time there, plus the age of whatever flows in. Open ways also trade air both ways.
  const A = zones.map(() => new Array(n).fill(0)), hold = zones.map((z) => volume[z]), fresh = new Array(n).fill(0);
  for (const w of ways) {
    w.flow = flow(w, p);
    const warm = w.outside ? Math.abs(set.warmth) : DOORWAY_WARMTH;
    w.trade = !w.open ? 0 : Math.max(w.outside ? 0.025 * w.area * U : 0, CD / 3 * w.area * Math.sqrt(9.81 * w.high * warm / 293));
    // Wind pushing one way through an opening leaves less room for trading.
    w.trade = Math.max(0, w.trade - Math.abs(w.flow) / 2);
    for (const [to, from, q] of [[w.b, w.a, Math.max(0, w.flow) + w.trade], [w.a, w.b, Math.max(0, -w.flow) + w.trade]]) {
      if (to == null) continue;
      A[to][to] += q;
      if (from == null) fresh[to] += q; else A[to][from] -= q;
    }
  }
  for (let i = 0; i < n; i++) A[i][i] += 1e-9;
  const age = solveLinear(A, hold);
  const rooms = zones.map((z, i) => ({ room: z, name: plan.floor.rooms[z].name, minutes: Math.max(0, age[i]) / 60, fresh: fresh[i] * CFM, fan: set.fans.has(z), press: p[i] }));  // press: pascals
  const intake = ways.reduce((sum, w) => sum + (w.outside ? Math.max(0, w.a == null ? w.flow : -w.flow) : 0), 0);
  return { rooms, ways, intake: intake * CFM, toward, wind: U, error: worst(rest) * CFM };
}
export const grade = (minutes) => minutes <= 30 ? "good" : minutes <= 120 ? "some" : "poor";

// The path of the air inside each room, on a grid of half-foot squares.
export function field(plan, result) {
  const CELL = 6, { floor, counts } = plan, all = floor.walls.flatMap((w) => w.outer);
  const x0 = Math.min(...all.map((p) => p[0])), y0 = Math.min(...all.map((p) => p[1]));
  const w = Math.ceil((Math.max(...all.map((p) => p[0])) - x0) / CELL) + 1, h = Math.ceil((Math.max(...all.map((p) => p[1])) - y0) / CELL) + 1;
  const room = new Int16Array(w * h).fill(-1), source = new Float64Array(w * h), phi = new Float64Array(w * h), way = new Int16Array(w * h).fill(-1);
  const cell = (x, y) => { const i = Math.floor((x - x0) / CELL), j = Math.floor((y - y0) / CELL); return i < 0 || j < 0 || i >= w || j >= h ? -1 : j * w + i; };
  const list = [];
  floor.rooms.forEach((r, k) => {
    if (!counts[k]) return;
    const xs = r.outer.map((p) => p[0]), ys = r.outer.map((p) => p[1]);
    for (let j = Math.floor((Math.min(...ys) - y0) / CELL); j <= (Math.max(...ys) - y0) / CELL; j++) for (let i = Math.floor((Math.min(...xs) - x0) / CELL); i <= (Math.max(...xs) - x0) / CELL; i++) {
      if (holds(r, [x0 + (i + 0.5) * CELL, y0 + (j + 0.5) * CELL])) { room[j * w + i] = k; list.push(j * w + i); }
    }
  });
  const spread = (k, [x1, y1, x2, y2], q, id) => {
    const near = list.filter((c) => { const x = x0 + (c % w + 0.5) * CELL, y = y0 + (Math.floor(c / w) + 0.5) * CELL; return room[c] === k && x > x1 && x < x2 && y > y1 && y < y2; });
    for (const c of near) { source[c] += q / near.length; if (id != null) way[c] = id; }
  };
  result.ways.forEach((l, id) => {
    const [x1, y1, x2, y2] = l.box, across = x2 - x1 > y2 - y1, grown = across ? [x1, y1 - 9, x2, y2 + 9] : [x1 - 9, y1, x2 + 9, y2];
    if (l.rooms[0] >= 0) spread(l.rooms[0], grown, -l.flow, l.open ? id : null);
    if (l.rooms[1] >= 0) spread(l.rooms[1], grown, l.flow, l.open ? id : null);
  });
  for (const s of result.spots || []) { const [x, y] = s.spot; spread(s.room, [x - 9, y - 9, x + 9, y + 9], s.cfm / CFM, null); }
  for (const r of result.rooms) if (r.fan) { const [x, y] = floor.rooms[r.room].label; spread(r.room, [x - 9, y - 9, x + 9, y + 9], -FAN, null); }
  const beside = list.map((c) => [c - 1, c + 1, c - w, c + w].filter((d) => room[d] === room[c]));
  for (let turn = 0; turn < 500; turn++) list.forEach((c, k) => {
    const near = beside[k];
    if (!near.length) return;
    let sum = source[c];
    for (const d of near) sum += phi[d];
    phi[c] += 1.9 * (sum / near.length - phi[c]);
  });
  const u = new Float32Array(w * h), v = new Float32Array(w * h), per = CELL * M * floor.height * M;
  for (const c of list) {
    const step = (d, s) => room[d] === room[c] ? s * (phi[c] - phi[d]) : 0;
    u[c] = (step(c + 1, 1) + step(c - 1, -1)) / 2 / per; v[c] = (step(c + w, 1) + step(c - w, -1)) / 2 / per;  // metres a second
  }
  return { cell, room, way, u, v, list, spot: (c) => [x0 + (c % w + Math.random()) * CELL, y0 + (Math.floor(c / w) + Math.random()) * CELL] };
}

// Heating and cooling: roughly how the system's air is shared between the rooms, how that compares with what each room
// needs, and which dampers to try. An estimate from what was marked on the plan. Readings taken at the grilles, and
// temperatures from the rooms, make it better.
const FREE = 0.75;        // share of a grille that is open
const FACE = 400;         // feet a minute: faster than this through a return is noisy and starves the system
const DAMPER = { 0: 0.05, 25: 0.2, 50: 0.5, 75: 0.85, 100: 1 };  // how much of the air a damper lets by
const SHUTTER = { 0: 0.1, 25: 0.4, 50: 0.7, 75: 0.92, 100: 1 };  // the same for the shutter in a grille, which leaks more
const both = (a, b) => 1 / Math.sqrt(1 / a ** 2 + 1 / b ** 2 - 1);  // one after the other
const SUN = [0.5, 0.9, 1.3, 1.2, 1, 1.4, 1.5, 0.9];  // cooling: sun through windows facing N, NE, E ... NW

const inRing = ([x, y], ring) => {
  let is = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [a, b] = ring[i], [c, d] = ring[j];
    if (b > y !== d > y && x < (c - a) * (y - b) / (d - b) + a) is = !is;
  }
  return is;
};
const holds = (room, at) => inRing(at, room.outer) && !room.holes.some((h) => inRing(at, h));
const area = (ring) => Math.abs(ring.reduce((sum, [x, y], i) => { const [a, b] = ring[(i + 1) % ring.length]; return sum + x * b - a * y; }, 0) / 2);
const heated = (r) => Boolean(r.name) && !/garage|closet|crawl/i.test(r.name) && area(r.outer) > 12 * 144;

// The room a spot is in, "" for somewhere else in the house, or null outside.
export const placeOf = (floor, x, y) => floor.rooms.find((r) => holds(r, [x, y]))?.name ?? (floor.walls.some((w) => inRing([x, y], w.outer)) ? "" : null);

// The room a grille serves: where it was put, or the nearest room when it sits in a wall. Also a point just inside it.
export function roomAt(floor, x, y) {
  for (const far of [0, 6, 12, 18]) for (let k = 0; k < (far ? 8 : 1); k++) {
    const p = [x + far * Math.cos(k * Math.PI / 4), y + far * Math.sin(k * Math.PI / 4)], i = floor.rooms.findIndex((r) => heated(r) && holds(r, p));
    if (i >= 0) return { room: i, at: far ? [x + (far + 6) * Math.cos(k * Math.PI / 4), y + (far + 6) * Math.sin(k * Math.PI / 4)] : p };
  }
  return null;
}

// Kinds of window: u is heat lost, BTU an hour per square foot per °F; sun is the share of the sun's heat let in.
export const GLASS = { single: { u: 1, sun: 0.85 }, double: { u: 0.45, sun: 0.7 }, lowe: { u: 0.3, sun: 0.35 }, triple: { u: 0.2, sun: 0.28 } };
export const SEAL = { tight: 0.002, average: 0.005, drafty: 0.01 };  // m² of cracks around a shut window
export function windowsIn(windows, floor, name) {
  const w = windows?.rooms?.[`${floor}:${name}`] || windows || {};
  return { ...GLASS[w.glass || "double"], leak: SEAL[w.seal || "average"] };
}

// What each room is made of: feet of outside wall, glass, doors and what it sits beside. Closets are left out.
export function shell(model, front) {
  const out = [];
  model.floors.forEach((floor, level) => {
    const below = /basement/i.test(floor.name), crawl = model.floors.flatMap((f) => f === floor ? [] : f.rooms.filter((r) => /crawl/i.test(r.name)));
    floor.rooms.forEach((room, i) => {
      if (!heated(room) && !/garage/i.test(room.name)) return;
      let wall = 0, garage = 0;
      const beside = new Map();
      room.outer.forEach(([x1, y1], k) => {
        const [x2, y2] = room.outer[(k + 1) % room.outer.length], long = Math.hypot(x2 - x1, y2 - y1), n = Math.max(1, Math.round(long / 12));
        for (let s = 0; s < n; s++) {
          const t = (s + 0.5) / n, x = x1 + t * (x2 - x1), y = y1 + t * (y2 - y1), a = [(y2 - y1) / long, (x1 - x2) / long];
          const side = holds(room, [x + a[0] * 2, y + a[1] * 2]) ? -1 : 1, p = [x + side * a[0] * 12, y + side * a[1] * 12];
          const next = floor.rooms.findIndex((r) => holds(r, p)), feet = long / n / 12;
          if (next >= 0) {
            if (/garage|crawl/i.test(floor.rooms[next].name)) garage += feet;
            if (next !== i) beside.set(next, (beside.get(next) || 0) + feet);
          } else if (!floor.walls.some((w) => inRing(p, w.outer))) wall += feet;
        }
      });
      const glass = [];
      let doors = 0;
      for (const o of floor.openings) {
        if (o.kind === "open") continue;
        const [x1, y1, x2, y2] = o.box, across = x2 - x1 > y2 - y1, c = [(x1 + x2) / 2, (y1 + y2) / 2], n = across ? [0, 1] : [1, 0], reach = (across ? y2 - y1 : x2 - x1) / 2 + 5;
        const ends = [-1, 1].map((s) => [c[0] + s * n[0] * reach, c[1] + s * n[1] * reach]), mine = ends.findIndex((p) => holds(room, p));
        if (mine < 0 || floor.rooms.some((r) => holds(r, ends[1 - mine]))) continue;
        const size = (across ? x2 - x1 : y2 - y1) / 12 * (o.kind === "window" ? 3.8 : 6.7);
        if (o.kind === "door" || o.kind === "garage") { doors += size; continue; }
        const s = mine ? -1 : 1, facing = (front + 180 + Math.atan2(n[0] * s, n[1] * s) * 180 / Math.PI + 720) % 360;
        glass.push({ size, facing, normal: [n[0] * s, n[1] * s] });
      }
      out.push({ key: `${floor.id}:${i}`, floor: floor.id, room: i, name: room.name, heated: heated(room), feet: area(room.outer) / 144, high: floor.height / 12,
        wall, garage, beside, glass, doors, below, top: level === 0, crawl: crawl.some((r) => holds(r, room.label)) });
    });
  });
  return out;
}

// Heat a room loses (or gains) on a design day, in BTU an hour. Only the comparison between rooms matters.
export function loads(model, front, cooling, windows) {
  return shell(model, front).filter((r) => r.heated).map((r) => {
    const kind = windowsIn(windows, r.floor, r.name), glass = r.glass.reduce((s, g) => s + g.size, 0), sun = r.glass.reduce((s, g) => s + g.size * SUN[Math.round(g.facing / 45) % 8], 0) * kind.sun / 0.7;
    const warm = cooling ? 18 : 60, outside = Math.max(0, r.wall * r.high - glass - r.doors);
    const load = r.below ? r.wall * r.high * 0.08 * (cooling ? 0 : 25) + r.feet * (cooling ? 1 : 1.5)
      : (outside * 0.08 + r.garage * r.high * 0.05 + glass * kind.u + r.doors * 0.3 + outside * 0.03) * warm  // the last part is drafts
        + (r.top ? r.feet * 0.035 * (cooling ? 45 : 60) : 0) + (r.crawl ? r.feet * 0.05 * (cooling ? 5 : 35) : 0)
        + (cooling ? sun * 30 + r.feet * 1.5 + (/kitchen/i.test(r.name) ? 1200 : 0) : 0);
    const least = r.below ? 0 : r.feet * (cooling ? 4 : 5);  // an inside room still needs a little
    return { key: r.key, floor: r.floor, room: r.room, name: r.name, feet: r.feet, load: Math.max(least, load) };
  });
}

// Friction in a duct so many inches across: inches of water for each foot, for each CFM squared, near the flow given.
const drag = (across, near) => 0.109136 / across ** 5.02 / 100 * near ** -0.1;
const roundAs = (w, h) => 1.3 * (w * h) ** 0.625 / (w + h) ** 0.25;  // the round duct that carries as much as a flat one
const BENDS = 60;         // feet of straight pipe that an ordinary run's elbows, take-off and boot are worth
const comfortable = (pipe) => 60 * (pipe / 5) ** 2.64;  // CFM a house pipe carries quietly

// Where p meets a line of points: how far away, how far along it, and the spot itself.
function meets(points, [x, y]) {
  let best = { far: Infinity }, along = 0;
  for (let i = 1; i < points.length; i++) {
    const [a, b] = points[i - 1], [c, d] = points[i], long = Math.hypot(c - a, d - b);
    const t = long ? Math.max(0, Math.min(1, ((x - a) * (c - a) + (y - b) * (d - b)) / long ** 2)) : 0, at = [a + t * (c - a), b + t * (d - b)], far = Math.hypot(x - at[0], y - at[1]);
    if (far < best.far) best = { far, along: along + t * long, at };
    along += long;
  }
  return best;
}

// The main ducts, each fed by the furnace or by the duct it branches from, and the nearest one for every vent.
export function ductwork(data) {
  const lines = { supply: [], return: [] }, links = new Map(), f = data.furnace;
  for (const type of ["supply", "return"]) {
    const rest = (data.ducts || []).filter((d) => d.type === type).map((d) => ({ ...d, parent: null, joins: 0, gap: 0, start: 0, k: drag(roundAs(d.width, d.height), 500) }));
    while (f && rest.length) {
      let pick = null;
      for (const d of rest) {
        const m = meets(d.points, [f.x, f.y]);
        if (!pick || m.far < pick.gap) pick = { d, parent: null, gap: m.far, start: m.along, joins: 0 };
        for (const p of lines[type]) {
          for (const q of d.points) { const n = meets(p.points, q); if (n.far < pick.gap - 1) pick = { d, parent: p, gap: n.far, start: meets(d.points, q).along, joins: n.along }; }
          for (const q of p.points) { const n = meets(d.points, q); if (n.far < pick.gap - 1) pick = { d, parent: p, gap: n.far, start: n.along, joins: meets(p.points, q).along }; }
        }
      }
      const { d, ...how } = pick;
      rest.splice(rest.indexOf(d), 1); lines[type].push(Object.assign(d, how, { back: (how.parent ? how.parent.back + Math.abs(how.joins - how.parent.start) : 0) + how.gap }));
    }
    for (const v of data.vents) if (v.type === type) {
      let best = null;
      for (const d of lines[type]) { const m = meets(d.points, [v.x, v.y]); if (!best || m.far < best.far) best = { ...m, duct: d }; }
      if (best) links.set(v.id, { ...best, branch: (Math.abs(v.x - best.at[0]) + Math.abs(v.y - best.at[1])) / 12, feet: (best.duct.back + Math.abs(best.along - best.duct.start) + best.far) / 12 });
    }
  }
  return { lines, links };
}

// data: { vents, dampers, tons, furnace, ducts }, temps: Map of room key to °F, set: { front, cooling, target (°F), windows }
export function balance(model, data, set, temps = new Map()) {
  const rooms = loads(model, set.front, set.cooling, set.windows).map((r) => ({ ...r, supplies: 0, returns: 0, flow: 0, temp: temps.get(`${r.floor}:${r.room}`) ?? null }));
  const byKey = new Map(rooms.map((r) => [r.key, r])), dampers = data.dampers.map((d) => ({ ...d, vents: 0, rooms: new Set() }));
  const vents = data.vents.map((v) => {
    const floor = model.floors.find((f) => f.id === v.floor), at = floor && roomAt(floor, v.x, v.y), room = at && byKey.get(`${v.floor}:${at.room}`), face = v.width * v.height / 144;
    return { ...v, face, room, spot: at?.at, gate: dampers.find((d) => d.id === v.damper), cfm: 0 };
  });
  const ducts = ductwork(data), supplies = vents.filter((v) => v.type === "supply" && v.room), returns = vents.filter((v) => v.type === "return");
  for (const v of supplies) {
    const grille = v.face * FREE, pipe = Math.PI * (v.pipe / 24) ** 2;
    v.link = ducts.links.get(v.id); v.room.supplies++;
    const rise = { floor: 2, low: 4, high: 9, ceiling: /basement/i.test(v.floor) ? 2 : 11 }[v.place] ?? 3;
    // What it takes to push one CFM through the grille, the pipe and its bends. It grows with the square of the flow.
    v.r = (1 / grille ** 2 + 1 / pipe ** 2) / 4005 ** 2 + drag(v.pipe, 80) * (BENDS + rise + (v.link ? v.link.branch : 12));
    if (v.gate) { v.gate.vents++; v.gate.rooms.add(v.room); }
    v.reading = v.fpm ? v.fpm * v.face * FREE : null;
  }
  for (const r of rooms) {  // "Living 1", "Living 2" from left to right, so they can be told apart
    const mine = supplies.filter((v) => v.room === r).sort((a, b) => a.x - b.x || a.y - b.y);
    mine.forEach((v, i) => { v.number = mine.length > 1 ? i + 1 : 0; v.title = `${r.name}${v.number ? ` ${v.number}` : ""}`; });
  }
  // Everything that can be turned by hand. A shutter with its own damper stays open: the damper does the same with less noise.
  const shutters = supplies.filter((v) => v.shutter != null).map((v) => ({ id: `shutter ${v.id}`, vent: v, open: v.shutter, rooms: new Set([v.room]), wide: v.gate?.vents === 1 }));
  const gates = [...dampers, ...shutters];
  const lets = (v, open) => both(v.gate ? DAMPER[open.get(v.gate.id)] : 1, v.shutter == null ? 1 : SHUTTER[open.get(`shutter ${v.id}`)]);
  const now = new Map(gates.map((d) => [d.id, d.open])), read = supplies.filter((v) => v.reading);
  // Flow through every supply with the same push from the blower, less what the main ducts use up on the way.
  const flows = (letBy) => {
    const r = supplies.map((v, i) => v.r / letBy[i] ** 2), used = supplies.map(() => 0);
    let q = r.map((x) => 1 / Math.sqrt(x));
    if (!ducts.lines.supply.length) return q;
    for (let turn = 0; turn < 16; turn++) {
      const order = ducts.lines.supply, all = new Map(order.map((d) => [d, 0])), offs = new Map(order.map((d) => [d, []])), start = new Map();
      supplies.forEach((v, i) => { all.set(v.link.duct, all.get(v.link.duct) + q[i]); offs.get(v.link.duct).push({ along: v.link.along, q: q[i], vent: i }); });
      for (const d of [...order].reverse()) if (d.parent) { all.set(d.parent, all.get(d.parent) + all.get(d)); offs.get(d.parent).push({ along: d.joins, q: all.get(d), duct: d }); }
      for (const d of order) for (const side of [1, -1]) {
        const list = offs.get(d).map((o) => ({ ...o, t: (o.along - d.start) * side })).filter((o) => o.t > 0 || !o.t && side > 0).sort((m, n) => m.t - n.t);
        let left = list.reduce((n, o) => n + o.q, 0), before = 0, lost = start.get(d) || 0;
        for (const o of list) {
          lost += d.k * (o.t - before) / 12 * left ** 2; before = o.t; left -= o.q;
          if (o.duct) start.set(o.duct, lost + o.duct.k * o.duct.gap / 12 * o.q ** 2); else used[o.vent] = lost;
        }
      }
      q = q.map((was, i) => (was + Math.sqrt(Math.max(0.02, 1 - used[i]) / r[i])) / 2);
    }
    return q;
  };
  if (read.length) for (let turn = 0; turn < 8; turn++) {  // fit the grilles that were measured, each with its damper and shutter where they were then
    const q = flows(supplies.map((v) => v.reading ? both(DAMPER[v.fpm_at ?? 100], SHUTTER[v.shutter_at ?? 100]) : lets(v, now)));
    const k = read.reduce((n, v) => n + v.reading, 0) / supplies.reduce((n, v, i) => n + (v.reading ? q[i] : 0), 0);
    supplies.forEach((v, i) => { if (v.reading) v.r *= (q[i] * k / v.reading) ** 2; });
  }
  const total = read.length && read.length === supplies.length ? read.reduce((s, v) => s + v.reading, 0) : data.tons * 400;
  const share = (open) => {
    const pass = flows(supplies.map((v) => lets(v, open))), all = pass.reduce((a, b) => a + b, 0);
    return { all, cfm: pass.map((p) => all ? total * p / all : 0) };
  };
  const served = rooms.filter((r) => r.supplies), wants = (r) => {
    // A room that runs cold in winter or warm in summer has shown it needs more than the walls and windows suggest.
    const off = r.temp == null || set.target == null ? 0 : (set.cooling ? r.temp - set.target : set.target - r.temp);
    return r.load * (1 + Math.max(-0.4, Math.min(0.4, off * 0.07)));
  };
  const sum = served.reduce((s, r) => s + wants(r), 0);
  for (const r of rooms) r.need = r.supplies ? total * wants(r) / sum : 0;
  const current = share(now);
  supplies.forEach((v, i) => { v.cfm = current.cfm[i]; v.room.flow += v.cfm; });
  const rate = (r) => !r.supplies ? "none" : r.flow < r.need * 0.8 ? "low" : r.flow > r.need * 1.25 ? "high" : "right";
  for (const r of rooms) r.grade = rate(r);

  // Try every damper and shutter at each quarter turn until no single change helps. Never fully shut, and never choke the system.
  const widest = share(new Map(gates.map((d) => [d.id, 100]))).all, miss = (open) => {
    const { all, cfm } = share(open), got = new Map(served.map((r) => [r, 0]));
    supplies.forEach((v, i) => got.set(v.room, got.get(v.room) + cfm[i]));
    return served.reduce((s, r) => s + r.need / total * Math.log(Math.max(1, got.get(r)) / r.need) ** 2, 0)
      + (all < widest * 0.6 ? 10 : 0) + gates.reduce((s, d) => s + (100 - open.get(d.id)) / 100 * (d.vent ? 0.02 : 0.01), 0);
  };
  // One that only feeds rooms short of air is never turned down.
  const least = new Map(gates.map((d) => [d.id, d.wide ? 100 : d.rooms.size && [...d.rooms].every((r) => r.grade === "low") ? Math.max(25, d.open) : 25]));
  let best = new Map(gates.map((d) => [d.id, Math.max(least.get(d.id), d.open)])), score = miss(best);
  for (const start of [best, new Map(gates.map((d) => [d.id, 100]))]) {
    let at = new Map(start), left = miss(at);
    for (let pass = 0; pass < 12; pass++) {
      const before = left;
      for (const d of gates) for (const p of [25, 50, 75, 100]) if (p >= least.get(d.id)) { const next = new Map(at).set(d.id, p), m = miss(next); if (m < left - 1e-9) { at = next; left = m; } }
      if (before === left) break;
    }
    if (left < score) { best = at; score = left; }
  }
  const usable = served.length > 1, after = share(best), later = new Map(served.map((r) => [r, 0]));
  supplies.forEach((v, i) => later.set(v.room, later.get(v.room) + after.cfm[i]));
  for (const r of served) r.later = later.get(r);
  const tight = share(now).all < widest * 0.6;
  for (const d of gates) d.try = usable && (d.vent || d.vents) && (miss(now) - score > 0.003 || tight) ? best.get(d.id) : d.open;

  const have = returns.reduce((s, v) => s + v.face * 144, 0);
  // Air can only be drawn back as fast as it is blown out, shared here by the size of each return.
  for (const v of returns) { v.cfm = have ? total * v.face * 144 / have : 0; if (v.room) v.room.returns++; }
  const mains = ducts.lines.supply.map((d) => {  // how fast the air goes where it enters each main duct
    const under = (x) => { for (let p = x; p; p = p.parent) if (p === d) return true; return false; };
    const cfm = supplies.reduce((n, v) => n + (under(v.link?.duct) ? v.cfm : 0), 0);
    return { id: d.id, cfm, fpm: cfm / (d.width * d.height / 144) };
  });
  return { rooms, vents, dampers, shutters, total, ducts, mains, carries: supplies.reduce((n, v) => n + comfortable(v.pipe), 0), target: set.target, measured: read.length, supplies: supplies.length, returns: { count: returns.length, have, want: total / FACE / FREE * 144 }, tight,
    lost: vents.filter((v) => v.type === "supply" && !v.room).length };
}

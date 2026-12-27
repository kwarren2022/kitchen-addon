// What to change so the rooms are closer to the same temperature: which dampers and shutters to turn, then what no vent can fix.
//
// Doors are opened and shut every day but dampers aren't, so one group of settings has to do for each way the doors are left.
//
// Every setting is tried in the same estimate that shows the rooms (house in warmth.js), so the wind, the outside temperature,
// the windows and the vents all count. Where a room has a sensor, the estimate is first brought into line with it.

const STEPS = [25, 50, 75, 100];
const FREE = 0.6;         // openness under which the blower strains
const TROUBLE = 0.08;     // °C²: a change has to even the house out by at least this much to be worth a trip to the basement
const WORTH = 0.3;        // and the whole list by this much, unless the blower strains
const SUCK = 25;          // pascals: how hard an ordinary return draws, so how much a room sealed off behind a shut door holds back
export const AJAR = 0.15;  // m²: a door left open about three inches
const OFF = 1.4;          // °C from the thermostat's setting before a room is worth a bigger job
export const STRAIN = FREE;

// model, data: the plan and the vents marked on it. temps: Map of room key to what its sensor reads, °C.
// set: { front, windows, open, fans, mode, out, inside, target (°C), wind (mph), from, stat: key of the room the thermostat is in, if known, live: { out, wind, from, mode, vents } or null }. live.vents: where the vents
// were when the rooms last settled, if some have been turned since; live.doors: which of cases the doors are in now
// cases: the ways the doors are left, [{ open: Set of opening ids, ajar: Map of opening id to m² }], such as by day and by night. Without it, open is the only one.
// advise: false leaves out the changes, when the system is off or windows stand open.
// tools: the functions of air.js, vents.js and warmth.js, with plan and floor from survey.
export function comfort(model, data, set, temps, tools) {
  const { solve, shell, windowsIn, airflow, house, solveLinear, plan, floor } = tools;
  const parts = shell(model, set.front), flow = airflow(model, data), piped = flow.supplies.length > 0;
  const cases = set.cases?.length ? set.cases : [{ open: set.open }];
  const build = (w, windows = set.windows, doors = cases[0], target = set.target) => {
    const glass = (p) => windowsIn(windows, p.floor, p.name), leak = (l) => l.kind === "window" || l.kind === "glass" ? glass({ floor: floor.id, name: floor.rooms[l.rooms.find((r) => r >= 0)].name }).leak : undefined;
    const through = (blown) => solve(plan, { open: doors.open, ajar: doors.ajar, blown, fans: set.fans, wind: w.wind, from: w.from, front: set.front, warmth: Math.round(set.inside - w.out), leak });
    return Object.assign(house(parts, floor.id, through(), glass, { out: w.out, inside: set.inside, target, mode: w.mode ?? set.mode, tons: data.tons, stat: set.stat, solveLinear }), { through });
  };
  const blown = (open, air = flow, stuffy) => {
    if (!piped) return null;
    const cfm = new Map(), got = air.share(open, stuffy).cfm;
    air.supplies.forEach((v, i) => cfm.set(v.room.key, (cfm.get(v.room.key) || 0) + got[i]));
    return cfm;
  };
  // What the blower does with the vents like this: air blown into each room, drawn back from the rooms with returns, and moved through the doors to make up the difference.
  // A shut door leaves only the gap under it, so the pressure in that room then holds back its supply, or its return.
  const driven = (model, open, air = flow) => {
    if (!piped) return null;
    const main = `${floor.id}:`, size = new Map();
    for (const v of air.vents) if (v.type === "return" && v.room && model.at.has(v.room.key)) size.set(v.room.key, (size.get(v.room.key) || 0) + v.face);
    if (!size.size) { const big = model.zones.reduce((a, z) => z.heated && !z.below && z.feet > (a?.feet || 0) ? z : a, null); if (big) size.set(big.key, 1); }  // none marked: the air finds its way back through the largest room
    let stuffy, cfm, back, ways, press = new Map();
    for (let turn = 0; turn < 5; turn++) {
      cfm = blown(open, air, stuffy);
      const draw = [...size].map(([k, s]) => [k, s * Math.sqrt(Math.max(0.02, 1 + (press.get(k) || 0) / SUCK))]), all = draw.reduce((s, d) => s + d[1], 0);
      back = new Map(draw.map(([k, s]) => [k, s / all]));
      // What comes in on this floor goes back on this floor.
      const inn = [...cfm].reduce((s, [k, q]) => s + (k.startsWith(main) ? q : 0), 0), here = [...back].reduce((s, [k, p]) => s + (k.startsWith(main) ? p : 0), 0), net = new Map();
      const add = (k, q) => { if (k.startsWith(main)) { const r = +k.slice(main.length); net.set(r, (net.get(r) || 0) + q); } };
      for (const [k, q] of cfm) add(k, q);
      if (here) for (const [k, p] of back) add(k, -inn * p / here); else net.clear();
      const result = model.through(net); ways = result.ways;
      press = new Map(result.rooms.map((r) => [main + r.room, ((press.get(main + r.room) || 0) + r.press) / (turn ? 2 : 1)]));
      stuffy = new Map([...press].map(([k, p]) => [k, p / 249]));  // inches of water
    }
    return { cfm, back, ways, stuffy };
  };

  const heres = cases.map((c) => build(set, set.windows, c)), here = heres[0], { zones, stat } = here, seen = zones.map((z) => z.heated ? temps.get(z.key) ?? null : null);
  const told = seen.map((v, i) => i === stat ? null : v);  // the thermostat holds its own room, so a sensor there has nothing to add
  const shutOut = (c) => ({ ...c, open: new Set([...c.open].filter((id) => !plan.links.some((l) => l.id === id && l.outside))) });
  // Heat a sensor shows that the estimate misses, in watts for each °C between the thermostat's setting and outside. Only the weather it was read in can tell.
  let missed = null, plainly = null;
  if (set.live && set.mode !== "off" && set.live.mode === set.mode && Math.abs(set.target - set.live.out) > 5 && told.some((v) => v != null)) {
    const felt = new Map(flow.gates.map((d) => [d.id, set.live.vents?.[d.id] ?? d.open]));
    // With the thermostat well off its setting, the sensors show a house on its way there.
    const held = stat != null && Math.abs(set.inside - set.target) > 0.8 ? set.inside : set.target;
    const then = build(set.live, set.windows, shutOut(cases[set.live.doors] || cases[0]), held), air = driven(then, felt), more = zones.map(() => 0);
    for (let turn = 0, off = 1; turn < 40 && off > 0.03; turn++) {
      const is = then.settle(air, more), { t } = is, stiff = then.stiff(is, air);
      plainly ||= t;  // before any correction
      off = Math.max(...told.map((v, i) => v == null ? 0 : Math.abs(v - t[i])));
      told.forEach((v, i) => { if (v != null) more[i] += 0.8 * stiff[i] * (v - t[i]); });
    }
    missed = more.map((w) => w / (held - set.live.out));
  }
  const extra = (out) => missed?.map((w) => w * (set.target - out)), more = extra(set.out);

  const at = (open, models = heres, air = flow) => models.map((m) => { const air_ = driven(m, open, air); return { ...m.settle(air_, more), air: air_ }; });  // one for each case
  const before = at(flow.now), living = zones.map((z) => z.heated && !z.below), weight = zones.map((z) => z.heated ? Math.sqrt(z.feet) * (z.below ? 0.15 : 1) : 0), all = weight.reduce((a, b) => a + b, 0);
  // How far the rooms are from the thermostat's setting on the whole, with the coldest and the hottest counted once more, so one room isn't traded away for the rest.
  const uneven = (t) => {
    const off = t.map((v) => v - set.target), lived = off.filter((_, i) => living[i]), far = (v) => 0.2 * Math.max(0, v) ** 2;
    return off.reduce((s, v, i) => s + weight[i] * v * v, 0) / all + far(Math.max(...lived)) + far(-Math.min(...lived));
  };
  const blend = (list) => (list.reduce((s, v) => s + v, 0) / list.length + Math.max(...list)) / 2, over = (all) => blend(all.map((s) => uneven(s.t)));  // as good as it can be in both, without giving one up for the other
  const range = (t) => { const v = t.filter((_, i) => living[i]); return [Math.min(...v), Math.max(...v)]; };

  // Try every damper and shutter at each quarter turn until no single change helps. Never fully shut, and never choke the system.
  let best = flow.now;
  const steps = [];
  if (piped && set.advise && flow.gates.length) {
    const may = new Map(flow.gates.map((d) => [d.id, d.wide ? [100, d.open] : [...new Set([d.open, ...STEPS])]]));
    const from = (all) => { const q = heres.map((m, k) => m.quick(all[k], more, all[k].air)); return (open) => q.map((f, k) => f(blown(open, flow, all[k].air.stuffy))); };
    let guess = from(before);
    const strain = (open) => 60 * Math.max(0, FREE - flow.openness(open));
    const cost = (open) => blend(guess(open).map(uneven)) + strain(open) + flow.gates.reduce((s, d) => s + (open.get(d.id) === d.open ? 0 : TROUBLE) + (100 - open.get(d.id)) / 100 * (d.vent ? 0.01 : 0.005), 0);
    // One at a time, any distance.
    const walk = (start) => {
      let now = start, left = cost(now), was;
      do {
        was = left;
        for (const d of flow.gates) for (const p of may.get(d.id)) if (p !== now.get(d.id)) { const next = new Map(now).set(d.id, p), c = cost(next); if (c < left - 1e-9) { now = next; left = c; } }
      } while (left < was);
      return [now, left];
    };
    // Then two at once, a step each: often one can only be turned down when another is opened, or one change does the work of two.
    const pairs = ([now, left]) => {
      for (let turn = 0; turn < 6; turn++) {
        const was = left, near = (d) => { const list = [...may.get(d.id)].sort((a, b) => a - b), k = list.indexOf(now.get(d.id)); return [list[k - 1], list[k + 1], d.open].filter((p, n, all) => p != null && p !== now.get(d.id) && all.indexOf(p) === n); };
        flow.gates.forEach((d, i) => { for (const e of flow.gates.slice(i + 1)) for (const p of near(d)) for (const q of near(e)) { const next = new Map(now).set(d.id, p).set(e.id, q), c = cost(next); if (c < left - 1e-9) { now = next; left = c; } } });
        if (left === was) break;
        [now, left] = walk(now);
      }
      return now;
    };
    best = pairs([flow.now, new Map(flow.gates.map((d) => [d.id, 100]))].map(walk).sort((a, b) => a[1] - b[1])[0]);
    // Again, with the air moving as it would by then. Every round is judged by the full estimate.
    let now = at(best), left = cost(best) - blend(guess(best).map(uneven)) + over(now);
    for (let turn = 0; turn < 3; turn++) {
      guess = from(now);
      const next = walk(best)[0], then = at(next), c = cost(next) - blend(guess(next).map(uneven)) + over(then);
      if (c >= left - 1e-6) break;
      best = next; now = then; left = c;
    }
    if (over(before) - over(now) < WORTH && flow.openness(flow.now) >= FREE - 0.05) best = flow.now;
    // The order to do them in: whichever helps the most comes first.
    const todo = flow.gates.filter((d) => best.get(d.id) !== d.open), sofar = new Map(flow.now);
    while (todo.length) {
      const worth = (d) => blend(guess(new Map(sofar).set(d.id, best.get(d.id))).map(uneven));
      todo.sort((a, b) => worth(a) - worth(b));
      const d = todo.shift(), was = guess(sofar); sofar.set(d.id, best.get(d.id));
      const to = guess(sofar), gain = zones.map((_, i) => living[i] ? to.reduce((s, t, k) => s + Math.abs(was[k][i] - set.target) - Math.abs(t[i] - set.target), 0) : -Infinity);
      steps.push({ gate: d, from: d.open, to: best.get(d.id), helps: zones[gain.indexOf(Math.max(...gain))].key });
    }
  }
  const after = steps.length ? at(best) : before;

  // What the vents can't fix: each bigger job is tried on its own, once the vents are set.
  const jobs = [], cold = set.mode === "cool" ? -1 : 1, base = over(after), btu = (all) => all.reduce((s, v) => s + v.btu, 0), worst = (all, i) => Math.max(...all.map((s) => cold * (set.target - s.t[i])));
  if (set.advise) {
    // Better windows are worth it for the heat they save, even when the vents would want turning again afterward.
    const add = (job, all) => { const gain = base - over(all), saves = 1 - btu(all) / (btu(after) || 1); if (gain > 0.05 || job.zone == null && saves > 0.03) jobs.push({ ...job, ts: all.map((s) => s.t), saves, gain }); }, rebuilt = (windows) => at(best, cases.map((c) => build(set, windows, c)));
    const kind = { ...set.windows, rooms: set.windows.rooms || {} }, seal = kind.seal || "average", glass = kind.glass || "double", all = (change) => ({ ...kind, ...change, rooms: Object.fromEntries(Object.entries(kind.rooms).map(([k, r]) => [k, { ...r, ...change }])) });
    if (seal !== "tight") { const to = seal === "drafty" ? "average" : "tight"; add({ kind: "seal", to }, rebuilt(all({ seal: to }))); }
    if (glass === "single" || glass === "double") add({ kind: "glass", to: "lowe" }, rebuilt(all({ glass: "lowe" })));
    if (piped) zones.forEach((z, i) => {
      if (!living[i] || worst(after, i) < OFF) return;
      const mine = data.vents.filter((v) => flow.supplies.some((s) => s.id === v.id && s.room.key === z.key)), small = mine.filter((v) => v.pipe < 7);
      const like = mine[0] || { width: 12, height: 4, pipe: 6, place: "low", damper: null }, label = floor.rooms[z.room].label;
      const with_ = (vents) => { const air = airflow(model, { ...data, vents, dampers: data.dampers.map((d) => ({ ...d, open: best.get(d.id) ?? d.open })) }); return at(new Map([...air.now].map(([id, p]) => [id, best.get(id) ?? p])), heres, air); };
      if (small.length) add({ kind: "pipe", zone: i, from: Math.min(...small.map((v) => v.pipe)), to: 7 }, with_(data.vents.map((v) => small.includes(v) ? { ...v, pipe: 7, width: Math.max(v.width, 14), height: Math.max(v.height, 6), fpm: null } : v)));
      add({ kind: "supply", zone: i, first: !mine.length }, with_([...data.vents, { ...like, id: "new", type: "supply", fpm: null, shutter: null, damper: null, floor: z.floor, x: label[0], y: label[1] }]));
    });
    // A door that seals a room off can be left open a little instead.
    if (cases.length > 1 || cases[0].ajar) cases.forEach((c, k) => { for (const l of plan.links) if (l.kind !== "gap" && !l.outside && !c.open.has(l.id) && !(c.ajar?.get(l.id) > 0)) {
      const one = at(best, [build(set, set.windows, { ...c, ajar: new Map(c.ajar).set(l.id, AJAR) })])[0], all = after.map((s, n) => n === k ? one : s);
      const zone = l.rooms.map((r) => here.at.get(`${floor.id}:${r}`)).filter((i) => living[i]).sort((a, b) => Math.abs(one.t[b] - after[k].t[b]) - Math.abs(one.t[a] - after[k].t[a]))[0];
      if (zone != null && Math.abs(one.t[zone] - set.target) < Math.abs(after[k].t[zone] - set.target) - 0.5) add({ kind: "ajar", zone, door: l.id, case: k }, all);
    } });
    jobs.sort((a, b) => b.gain - a.gain);
  }

  // The rooms with the doors left as in one of the cases. at: every case, so the difference between them can be shown.
  const total = (cfm) => [...cfm.values()].reduce((a, b) => a + b, 0);
  const view = (k) => {
    const cfm = before[k].air?.cfm, later = after[k].air?.cfm, need = heres[k].needs(after[k], more, after[k].air);
    return {
      before: before[k], after: after[k], jobs: jobs.map((j) => ({ ...j, t: j.ts[j.case ?? k] })),
      rooms: zones.map((z, i) => ({ key: z.key, floor: z.floor, room: z.room, name: z.name, heated: z.heated, below: z.below, now: before[k].t[i], later: after[k].t[i], at: cases.map((_, n) => ({ now: before[n].t[i], later: after[n].t[i] })), sensor: seen[i],
        supplies: flow.rooms.find((r) => r.key === z.key)?.supplies || 0, returns: flow.rooms.find((r) => r.key === z.key)?.returns || 0,
        cfm: cfm?.get(z.key) || 0, then: later?.get(z.key) || 0, stat: i === stat, odd: piped && plainly && told[i] != null ? told[i] - plainly[i] : 0, need: cfm ? need[i] * total(cfm) : 0 })),
      // The same house in other weather, with the vents as they are or as suggested.
      in: (w, open = flow.now) => { const m = build(w, set.windows, cases[k]); return m.settle(driven(m, open), extra(w.out)); },
    };
  };
  return { flow, zones, best, steps, range, tuned: missed != null, piped, cases: cases.length, view, ...view(0) };
}

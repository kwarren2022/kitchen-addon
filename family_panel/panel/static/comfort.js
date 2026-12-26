// What to change so the rooms are closer to the same temperature: which dampers and shutters to turn, then what no vent can fix.
//
// Every setting is tried in the same estimate that shows the rooms (house in warmth.js), so the wind, the outside temperature,
// the windows and the vents all count. Where a room has a sensor, the estimate is first brought into line with it.

const STEPS = [25, 50, 75, 100];
const FREE = 0.6;         // openness under which the blower strains
const TROUBLE = 0.08;     // °C²: a change has to even the house out by at least this much to be worth a trip to the basement
const WORTH = 0.3;        // and the whole list by this much, unless the blower strains
const OFF = 1.4;          // °C from the thermostat's setting before a room is worth a bigger job
export const STRAIN = FREE;

// model, data: the plan and the vents marked on it. temps: Map of room key to what its sensor reads, °C.
// set: { front, windows, open, fans, mode, out, inside, target (°C), wind (mph), from, stat: key of the room the thermostat is in, if known, live: { out, wind, from, mode, vents } or null }. live.vents: where the vents
// were when the rooms last settled, if some have been turned since
// advise: false leaves out the changes, when the system is off or windows stand open.
// tools: the functions of air.js, vents.js and warmth.js, with plan and floor from survey.
export function comfort(model, data, set, temps, tools) {
  const { solve, shell, windowsIn, airflow, house, solveLinear, plan, floor } = tools;
  const parts = shell(model, set.front), flow = airflow(model, data), piped = flow.supplies.length > 0;
  const build = (w, windows = set.windows, open = set.open, target = set.target) => {
    const glass = (p) => windowsIn(windows, p.floor, p.name), leak = (l) => l.kind === "window" || l.kind === "glass" ? glass({ floor: floor.id, name: floor.rooms[l.rooms.find((r) => r >= 0)].name }).leak : undefined;
    const result = solve(plan, { open, fans: set.fans, wind: w.wind, from: w.from, front: set.front, warmth: Math.round(set.inside - w.out), leak });
    return house(parts, floor.id, result, glass, { out: w.out, inside: set.inside, target, mode: w.mode ?? set.mode, tons: data.tons, stat: set.stat, solveLinear });
  };
  const blown = (open, air = flow) => {
    if (!piped) return null;
    const cfm = new Map(), got = air.share(open).cfm;
    air.supplies.forEach((v, i) => cfm.set(v.room.key, (cfm.get(v.room.key) || 0) + got[i]));
    return cfm;
  };

  const here = build(set), { zones, stat } = here, seen = zones.map((z) => z.heated ? temps.get(z.key) ?? null : null);
  const told = seen.map((v, i) => i === stat ? null : v);  // the thermostat holds its own room, so a sensor there has nothing to add
  // Heat a sensor shows that the estimate misses, in watts for each °C between the thermostat's setting and outside. Only the weather it was read in can tell.
  let missed = null, plainly = null;
  if (set.live && set.mode !== "off" && set.live.mode === set.mode && Math.abs(set.target - set.live.out) > 5 && told.some((v) => v != null)) {
    const felt = new Map(flow.gates.map((d) => [d.id, set.live.vents?.[d.id] ?? d.open]));
    // With the thermostat well off its setting, the sensors show a house on its way there.
    const held = stat != null && Math.abs(set.inside - set.target) > 0.8 ? set.inside : set.target;
    const then = build(set.live, set.windows, new Set([...set.open].filter((id) => !plan.links.some((l) => l.id === id && l.outside))), held), more = zones.map(() => 0);
    for (let turn = 0; turn < 12; turn++) {
      const { t } = then.settle(blown(felt), more), stiff = then.stiff(t);
      plainly ||= t;  // before any correction
      told.forEach((v, i) => { if (v != null) more[i] += 0.8 * stiff[i] * (v - t[i]); });
    }
    missed = more.map((w) => w / (held - set.live.out));
  }
  const extra = (out) => missed?.map((w) => w * (set.target - out)), more = extra(set.out);

  const at = (open, model = here, extras = more, air = flow) => model.settle(blown(open, air), extras);
  const before = at(flow.now), living = zones.map((z) => z.heated && !z.below), weight = zones.map((z) => z.heated ? Math.sqrt(z.feet) * (z.below ? 0.15 : 1) : 0), all = weight.reduce((a, b) => a + b, 0);
  // How far the rooms are from the thermostat's setting on the whole, with the coldest and the hottest counted once more, so one room isn't traded away for the rest.
  const uneven = (t) => {
    const off = t.map((v) => v - set.target), lived = off.filter((_, i) => living[i]), far = (v) => 0.2 * Math.max(0, v) ** 2;
    return off.reduce((s, v, i) => s + weight[i] * v * v, 0) / all + far(Math.max(...lived)) + far(-Math.min(...lived));
  };
  const range = (t) => { const v = t.filter((_, i) => living[i]); return [Math.min(...v), Math.max(...v)]; };

  // Try every damper and shutter at each quarter turn until no single change helps. Never fully shut, and never choke the system.
  let best = flow.now;
  const steps = [];
  if (piped && set.advise && flow.gates.length) {
    const may = new Map(flow.gates.map((d) => [d.id, d.wide ? [100, d.open] : [...new Set([d.open, ...STEPS])]]));
    let guess = here.quick(before.t, more);
    const strain = (open) => 60 * Math.max(0, FREE - flow.openness(open));
    const cost = (open) => uneven(guess(blown(open))) + strain(open) + flow.gates.reduce((s, d) => s + (open.get(d.id) === d.open ? 0 : TROUBLE) + (100 - open.get(d.id)) / 100 * (d.vent ? 0.01 : 0.005), 0);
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
    guess = here.quick(at(best).t, more);  // again, with the rooms trading air as they would by then
    best = walk(best)[0];
    if (uneven(before.t) - uneven(at(best).t) < WORTH && flow.openness(flow.now) >= FREE - 0.05) best = flow.now;
    // The order to do them in: whichever helps the most comes first.
    const todo = flow.gates.filter((d) => best.get(d.id) !== d.open), sofar = new Map(flow.now);
    while (todo.length) {
      const worth = (d) => uneven(guess(blown(new Map(sofar).set(d.id, best.get(d.id)))));
      todo.sort((a, b) => worth(a) - worth(b));
      const d = todo.shift(), was = guess(blown(sofar)); sofar.set(d.id, best.get(d.id));
      const t = guess(blown(sofar)), gain = t.map((v, i) => living[i] ? Math.abs(was[i] - set.target) - Math.abs(v - set.target) : -Infinity);
      steps.push({ gate: d, from: d.open, to: best.get(d.id), helps: zones[gain.indexOf(Math.max(...gain))].key });
    }
  }
  const after = steps.length ? at(best) : before;

  // What the vents can't fix: each bigger job is tried on its own, once the vents are set.
  const jobs = [], cold = set.mode === "cool" ? -1 : 1, base = uneven(after.t), need = here.needs(after.t, more);
  if (set.advise) {
    // Better windows are worth it for the heat they save, even when the vents would want turning again afterward.
    const add = (job, t) => { const gain = base - uneven(t.t), saves = 1 - t.btu / (after.btu || 1); if (gain > 0.05 || job.zone == null && saves > 0.03) jobs.push({ ...job, t: t.t, saves, gain }); };
    const kind = { ...set.windows, rooms: set.windows.rooms || {} }, seal = kind.seal || "average", glass = kind.glass || "double", all = (change) => ({ ...kind, ...change, rooms: Object.fromEntries(Object.entries(kind.rooms).map(([k, r]) => [k, { ...r, ...change }])) });
    if (seal !== "tight") { const to = seal === "drafty" ? "average" : "tight"; add({ kind: "seal", to }, build(set, all({ seal: to })).settle(blown(best), more)); }
    if (glass === "single" || glass === "double") add({ kind: "glass", to: "lowe" }, build(set, all({ glass: "lowe" })).settle(blown(best), more));
    if (piped) zones.forEach((z, i) => {
      if (!living[i] || cold * (set.target - after.t[i]) < OFF) return;
      const mine = data.vents.filter((v) => flow.supplies.some((s) => s.id === v.id && s.room.key === z.key)), small = mine.filter((v) => v.pipe < 7);
      const like = mine[0] || { width: 12, height: 4, pipe: 6, place: "low", damper: null }, label = floor.rooms[z.room].label;
      const with_ = (vents) => { const air = airflow(model, { ...data, vents, dampers: data.dampers.map((d) => ({ ...d, open: best.get(d.id) ?? d.open })) }); return at(new Map([...air.now].map(([id, p]) => [id, best.get(id) ?? p])), here, more, air); };
      if (small.length) add({ kind: "pipe", zone: i, from: Math.min(...small.map((v) => v.pipe)), to: 7 }, with_(data.vents.map((v) => small.includes(v) ? { ...v, pipe: 7, width: Math.max(v.width, 14), height: Math.max(v.height, 6), fpm: null } : v)));
      add({ kind: "supply", zone: i, first: !mine.length }, with_([...data.vents, { ...like, id: "new", type: "supply", fpm: null, shutter: null, damper: null, floor: z.floor, x: label[0], y: label[1] }]));
    });
    jobs.sort((a, b) => b.gain - a.gain);
  }

  const total = (cfm) => [...cfm.values()].reduce((a, b) => a + b, 0), cfm = blown(flow.now), later = blown(best);
  return {
    flow, zones, before, after, best, steps, jobs, range, tuned: missed != null, piped,
    rooms: zones.map((z, i) => ({ key: z.key, floor: z.floor, room: z.room, name: z.name, heated: z.heated, below: z.below, now: before.t[i], later: after.t[i], sensor: seen[i], supplies: flow.rooms.find((r) => r.key === z.key)?.supplies || 0, returns: flow.rooms.find((r) => r.key === z.key)?.returns || 0,
      cfm: cfm?.get(z.key) || 0, then: later?.get(z.key) || 0, stat: i === stat, odd: piped && plainly && told[i] != null ? told[i] - plainly[i] : 0, need: cfm ? need[i] * total(cfm) : 0 })),
    // The same house in other weather, with the vents as they are or as suggested.
    in: (w, open = flow.now) => { const m = build(w); return m.settle(blown(open), extra(w.out)); },
  };
}

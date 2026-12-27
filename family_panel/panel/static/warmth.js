// How warm each room would settle with this wind, these windows and the heating or cooling running: an estimate.
//
// Every room loses heat through its outside walls, glass, ceiling and floor, trades it with its neighbors, and is cooled
// or warmed by the outdoor air that the wind drives through it. The heating or cooling reaches each room in proportion to
// the air its vents blow, so the wind and the vents are weighed together. While the blower runs it also draws air back
// from the rooms with returns and mixes it, and what a room is blown beyond its return has to leave by the door.

const BTU = 0.5275;       // BTU an hour per °F to watts per °C
const WATTS = 0.2931;     // BTU an hour to watts
const AIR = 1206;         // watts per °C carried by a cubic metre of air a second
const CFM = 2118.88;      // m³/s to cubic feet a minute
const MASS = 100000;      // joules per °C stored by a square metre of an ordinary wooden house
const RATED = 1 / 26;     // the wind a window's rating is measured in, as a resistance (m²·°C per watt)
const HOURS = 3;          // with the system off, look this far ahead
const GROUND = 11;        // °C beside and under a basement
const DUCTS = 0.1;        // share of the heating or cooling that the ducts and furnace leave in the basement
const SUN = [0.5, 0.9, 1.3, 1.2, 1, 1.4, 1.5, 0.9];  // cooling: sun through windows facing N, NE, E ... NW
export const PER_TON = { heat: 20000, cool: 12000 };  // BTU an hour: a usual furnace and air conditioner for that size of ducts

// A window loses more when wind strips the still air from the outside of it. The poorer the glass, the more that matters.
export function glassLoss(u, wind) {
  const inner = Math.max(0.02, 1 / (u * 5.678) - RATED);
  return 1 / (inner + 1 / (8 + 4 * wind)) / 5.678;
}

// parts: what each room is made of (shell in vents.js). floor: the id of the floor that result (solve in air.js) is for.
// glass(part): the kind of window in that room. set: { out, inside, target (°C), mode: "heat" | "cool" | "off", tons, stat: key of the room the thermostat is in, if known, solveLinear (in air.js) }
export function house(parts, floor, result, glass, set) {
  const { solveLinear } = set, cooling = set.mode === "cool";
  const zones = [...result.rooms.map((r) => parts.find((p) => p.floor === floor && p.room === r.room)), ...parts.filter((p) => p.floor !== floor && p.heated)], n = zones.length;
  const at = new Map(zones.map((z, i) => [z.key, i])), garage = (z) => /garage/i.test(z.name);
  const loss = (z, wind, kind) => {  // to the outside, BTU an hour per °F
    if (z.below) return z.wall * 0.3;  // the foot or two above the ground
    const size = z.glass.reduce((s, g) => s + g.size, 0), panes = z.glass.reduce((s, g) => {
      const against = -(g.normal[0] * result.toward[0] + g.normal[1] * result.toward[1]);
      return s + g.size * glassLoss(kind.u, wind * (against > 0.3 ? 1 : 0.5));
    }, 0);
    return Math.max(0, z.wall * z.high - size - z.doors) * (garage(z) ? 0.2 : 0.08) + z.doors * 0.3 + panes + (z.top ? z.feet * (garage(z) ? 0.1 : 0.035) : 0) + (z.crawl ? z.feet * 0.03 : 0);
  };
  const outer = zones.map((z) => loss(z, result.wind, glass(z)) * BTU), ground = zones.map((z) => z.below ? (z.wall * z.high * 0.1 + z.feet * 0.03) * BTU : 0);
  // An ordinary sunny afternoon, when cooling: sun through the glass and on the roof, people, and the stove.
  const gains = zones.map((z) => !cooling || !z.heated ? 0 : ((z.below ? 0 : z.glass.reduce((s, g) => s + g.size * SUN[Math.round(g.facing / 45) % 8], 0) * glass(z).sun / 0.7 * 30 + (z.top ? z.feet * 0.035 * 27 : 0))
    + z.feet * 1.5 + (/kitchen/i.test(z.name) ? 1200 : 0)) * WATTS);
  const area = zones.map((z) => z.heated && !z.below ? z.feet : 0), living = area.reduce((a, b) => a + b, 0) || 1;
  const mean = (t) => t.reduce((s, v, i) => s + v * area[i], 0) / living;
  const spot = zones.findIndex((z) => z.heated && z.key === set.stat), stat = spot < 0 ? null : spot, felt = (t) => stat == null ? mean(t) : t[stat];  // what the thermostat goes by: its own room, or the average until that is known
  const limit = set.mode === "off" ? 0 : set.tons * PER_TON[set.mode] * WATTS;
  const cellar = zones.reduce((s, z) => s + (z.below ? z.feet : 0), 0);

  // What part of the heating or cooling reaches each room. cfm: Map of room key to air blown in, or nothing when no vents are marked: then it is shared fairly for a calm day.
  const reach = (cfm) => {
    const s = zones.map((z) => cfm ? cfm.get(z.key) || 0 : z.heated ? Math.max(z.feet * 0.04, loss(z, 0, { u: 0.45 }) + z.garage * z.high * 0.05) : 0), all = s.reduce((a, b) => a + b, 0);
    return s.map((v, i) => (all ? v / all : 0) * (cellar ? 1 - DUCTS : 1) + (cellar && zones[i].below ? DUCTS * zones[i].feet / cellar : 0));
  };
  // blow: what the blower does while it runs, { cfm: Map of room key to air blown in, back: Map of room key to its share of the air drawn back, ways: the openings, from solve, with the blower on }.
  // A Map of the air alone leaves out the mixing and the doors. duty: the part of the time it runs.
  const given = (blow) => blow instanceof Map ? { cfm: blow } : blow || {};
  const mix = (K, { cfm, back }, duty) => {
    if (!cfm || !back || !duty) return K;
    for (const [key, q] of cfm) { const i = at.get(key), g = q / CFM * AIR * duty; if (i == null) continue; K[i][i] += g; for (const [from, part] of back) K[i][at.get(from)] -= g * part; }
    return K;
  };
  // The equations at these temperatures. extra: watts per °C that tie a room to how warm it was a moment ago.
  const network = (t, more, extra, was, ways, duty = 0) => {
    const K = zones.map(() => new Array(n).fill(0)), b = gains.map((g, i) => g + (more?.[i] || 0));
    const tie = (i, j, k) => { K[i][i] += k; if (j == null) b[i] += k * set.out; else K[i][j] -= k; };
    zones.forEach((z, i) => {
      tie(i, null, outer[i] + 1e-6);
      K[i][i] += ground[i]; b[i] += ground[i] * GROUND;
      if (extra) { K[i][i] += extra[i]; b[i] += extra[i] * was[i]; }
      for (const [room, long] of z.beside) { const j = at.get(`${z.floor}:${room}`); if (j != null) tie(i, j, long * z.high * (z.heated && zones[j].heated ? 0.3 : 0.05) * BTU); }
      const under = at.get(z.under);
      if (under != null) { tie(i, under, z.feet * 0.2 * BTU); tie(under, i, z.feet * 0.2 * BTU); }
    });
    const pass = (w, part) => {
      if (!part) return;
      const apart = w.a != null && w.b != null ? Math.max(0.2, Math.abs(t[w.a] - t[w.b])) : 0;
      const trade = w.outside || !w.open ? w.trade : Math.max(0, 0.2 * w.area * Math.sqrt(9.81 * w.high * apart / 293) - Math.abs(w.flow) / 2);
      if (w.b != null) tie(w.b, w.a, (Math.max(0, w.flow) + trade) * AIR * part);
      if (w.a != null) tie(w.a, w.b, (Math.max(0, -w.flow) + trade) * AIR * part);
    };
    result.ways.forEach((w, k) => { pass(w, ways ? 1 - duty : 1); if (ways) pass(ways[k], duty); });
    return { K, b };
  };
  const run = (base, more) => {  // as much heating or cooling as the thermostat asks for
    const need = (set.target - felt(base)) / felt(more), watts = !Number.isFinite(need) ? 0 : set.mode === "heat" ? Math.min(limit, Math.max(0, need)) : Math.max(-limit, Math.min(0, need));
    return { t: base.map((v, i) => v + watts * more[i]), watts, short: Math.abs(need) > limit && need > 0 === (set.mode === "heat") };
  };

  // Where every room settles. more: watts added to each room, for what a sensor shows and the estimate misses.
  const settle = (air, more) => {
    const blow = given(air);
    let t = zones.map(() => set.inside), out = { t, watts: 0 }, duty = 0;
    if (set.mode === "off") {
      const step = 900, hold = zones.map((z) => z.feet * 0.0929 * MASS / step);
      for (let s = 0; s < HOURS * 3600 / step; s++) { const { K, b } = network(t, more, hold, t); t = solveLinear(K, b); }
      out.t = t;
    } else {
      const share = reach(blow.cfm);
      for (let turn = 0; turn < 16; turn++) {  // rooms further apart in temperature trade more air
        const { K, b } = network(t, more, null, null, blow.ways, duty); mix(K, blow, duty);
        out = run(...solveBoth(K, b, [...share])); duty = (duty + Math.min(1, Math.abs(out.watts) / (limit || 1))) / 2; t = t.map((v, i) => (v + out.t[i]) / 2);
      }
    }
    return { t: out.t, duty, btu: Math.abs(out.watts) / WATTS, short: Boolean(out.short), mean: mean(out.t) };
  };
  // The same thing with the air through the doors held as it is once settled (from settle, with blow): quick enough to try hundreds of settings.
  const quick = ({ t, duty }, more, air) => {
    const blow = given(air), { K, b } = network(t, more, null, null, blow.ways, duty);
    return (cfm) => { const M = mix(K.map((r) => [...r]), { cfm, back: blow.back }, duty); return run(...solveBoth(M, [...b], reach(cfm))).t; };
  };
  // Air each room would need to sit at the thermostat's setting, as a share of all of it.
  // Two right-hand sides at once, for the price of one.
  const solveBoth = (K, b, c) => {
    for (let i = 0; i < n; i++) {
      let p = i;
      for (let r = i + 1; r < n; r++) if (Math.abs(K[r][i]) > Math.abs(K[p][i])) p = r;
      if (p !== i) { [K[i], K[p]] = [K[p], K[i]]; [b[i], b[p]] = [b[p], b[i]]; [c[i], c[p]] = [c[p], c[i]]; }
      const top = K[i];
      for (let r = i + 1; r < n; r++) { const row = K[r], f = row[i] / top[i]; if (f) { for (let k = i; k < n; k++) row[k] -= f * top[k]; b[r] -= f * b[i]; c[r] -= f * c[i]; } }
    }
    for (let i = n - 1; i >= 0; i--) { for (let k = i + 1; k < n; k++) { b[i] -= K[i][k] * b[k]; c[i] -= K[i][k] * c[k]; } b[i] /= K[i][i]; c[i] /= K[i][i]; }
    return [b, c];
  };
  const needs = ({ t, duty }, more, air) => {
    const { K, b } = network(t, more, null, null, given(air).ways, duty), sign = cooling ? -1 : 1, w = zones.map((z, i) => z.heated && !z.below ? Math.max(0, sign * (K[i].reduce((s, k, j) => s + k * (zones[j].heated && !zones[j].below ? set.target : t[j]), 0) - b[i])) : 0);
    const all = w.reduce((a, b) => a + b, 0);
    return w.map((v) => all ? v / all : 0);
  };
  return { zones, at, stat, settle, quick, needs, stiff: ({ t, duty }, air) => { const blow = given(air); return mix(network(t, null, null, null, blow.ways, duty).K, blow, duty).map((r, i) => r[i]); } };
}

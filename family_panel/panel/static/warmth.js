// How warm each room would settle with this wind, these windows and the heating or cooling running: an estimate.
//
// Every room loses heat through its outside walls, glass, ceiling and floor, trades it with its neighbors, and is cooled
// or warmed by the outdoor air that the wind drives through it. The heating or cooling reaches each room in proportion to
// the air its vents blow, so the wind and the vents are weighed together.

const BTU = 0.5275;       // BTU an hour per °F to watts per °C
const WATTS = 0.2931;     // BTU an hour to watts
const AIR = 1206;         // watts per °C carried by a cubic metre of air a second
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
  // The equations at these temperatures. extra: watts per °C that tie a room to how warm it was a moment ago.
  const network = (t, more, extra, was) => {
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
    for (const w of result.ways) {
      const apart = w.a != null && w.b != null ? Math.max(0.2, Math.abs(t[w.a] - t[w.b])) : 0;
      const trade = w.outside || !w.open ? w.trade : Math.max(0, 0.2 * w.area * Math.sqrt(9.81 * w.high * apart / 293) - Math.abs(w.flow) / 2);
      if (w.b != null) tie(w.b, w.a, (Math.max(0, w.flow) + trade) * AIR);
      if (w.a != null) tie(w.a, w.b, (Math.max(0, -w.flow) + trade) * AIR);
    }
    return { K, b };
  };
  const run = (base, more) => {  // as much heating or cooling as the thermostat asks for
    const need = (set.target - felt(base)) / felt(more), watts = !Number.isFinite(need) ? 0 : set.mode === "heat" ? Math.min(limit, Math.max(0, need)) : Math.max(-limit, Math.min(0, need));
    return { t: base.map((v, i) => v + watts * more[i]), watts, short: Math.abs(need) > limit && need > 0 === (set.mode === "heat") };
  };

  // Where every room settles. more: watts added to each room, for what a sensor shows and the estimate misses.
  const settle = (cfm, more) => {
    let t = zones.map(() => set.inside), out = { t, watts: 0 };
    if (set.mode === "off") {
      const step = 900, hold = zones.map((z) => z.feet * 0.0929 * MASS / step);
      for (let s = 0; s < HOURS * 3600 / step; s++) { const { K, b } = network(t, more, hold, t); t = solveLinear(K, b); }
      out.t = t;
    } else {
      const share = reach(cfm);
      for (let turn = 0; turn < 12; turn++) {  // rooms further apart in temperature trade more air
        const { K, b } = network(t, more), base = solveLinear(K.map((r) => [...r]), b);
        out = run(base, solveLinear(K, [...share])); t = t.map((v, i) => (v + out.t[i]) / 2);
      }
    }
    return { t: out.t, btu: Math.abs(out.watts) / WATTS, short: Boolean(out.short), mean: mean(out.t) };
  };
  // The same thing with the trade between rooms held as it is at these temperatures: quick enough to try hundreds of settings.
  const quick = (t, more) => {
    const { K, b } = network(t, more), flip = zones.map((_, j) => solveLinear(K.map((r) => [...r]), zones.map((_, i) => i === j ? 1 : 0))), base = zones.map((_, i) => flip.reduce((s, col, j) => s + col[i] * b[j], 0));
    return (cfm) => { const share = reach(cfm); return run(base, zones.map((_, i) => flip.reduce((s, col, j) => s + col[i] * share[j], 0))).t; };
  };
  // Air each room would need to sit at the thermostat's setting, as a share of all of it.
  const needs = (t, more) => {
    const { K, b } = network(t, more), sign = cooling ? -1 : 1, w = zones.map((z, i) => z.heated && !z.below ? Math.max(0, sign * (K[i].reduce((s, k, j) => s + k * (zones[j].heated && !zones[j].below ? set.target : t[j]), 0) - b[i])) : 0);
    const all = w.reduce((a, b) => a + b, 0);
    return w.map((v) => all ? v / all : 0);
  };
  return { zones, at, stat, settle, quick, needs, stiff: (t) => network(t).K.map((r, i) => r[i]) };
}

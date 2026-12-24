// How warm each room would settle with this wind, these windows and the heating or cooling running: an estimate.
//
// Every room loses heat through its outside walls, glass, ceiling and floor, trades it with its neighbors, and is cooled
// or warmed by the air that the airflow estimate sends through it. The system is taken to be shared out fairly for a calm
// day with ordinary windows, so a difference between rooms comes from the wind, the windows and what is open.

const BTU = 0.5275;       // BTU an hour per °F to watts per °C
const AIR = 1206;         // watts per °C carried by a cubic metre of air a second
const MASS = 100000;      // joules per °C stored by a square metre of an ordinary wooden house
const RATED = 1 / 26;     // the wind a window's rating is measured in, as a resistance (m²·°C per watt)
const HOURS = 3;          // with the system off, look this far ahead
export const PER_TON = { heat: 20000, cool: 12000 };  // BTU an hour: a usual furnace and air conditioner for that size of ducts

// A window loses more when wind strips the still air from the outside of it. The poorer the glass, the more that matters.
export function glassLoss(u, wind) {
  const inner = Math.max(0.02, 1 / (u * 5.678) - RATED);
  return 1 / (inner + 1 / (8 + 4 * wind)) / 5.678;
}

// parts: what each room is made of (shell in vents.js). glass(name): the kind of window in that room.
// set: { out, inside, target (°C), mode: "heat" | "cool" | "off", tons, solveLinear (in air.js) }
export function temperatures(result, parts, glass, set) {
  const { solveLinear } = set;
  const zones = result.rooms.map((r) => parts.find((p) => p.room === r.room)), n = zones.length, at = new Map(zones.map((z, i) => [z.room, i]));
  const loss = (z, wind, u) => {  // to the outside, BTU an hour per °F
    const garage = /garage/i.test(z.name), size = z.glass.reduce((s, g) => s + g.size, 0);
    const panes = z.glass.reduce((s, g) => {
      const against = -(g.normal[0] * result.toward[0] + g.normal[1] * result.toward[1]);
      return s + g.size * glassLoss(u, wind * (against > 0.3 ? 1 : 0.5));
    }, 0);
    return Math.max(0, z.wall * z.high - size - z.doors) * (garage ? 0.2 : 0.08) + z.doors * 0.3 + panes + z.feet * (garage ? 0.1 : 0.035) + (z.crawl ? z.feet * 0.03 : 0);
  };
  const outer = zones.map((z) => loss(z, result.wind, glass(z.name).u) * BTU);
  const share = zones.map((z) => z.heated ? Math.max(z.feet * 0.04, loss(z, 0, 0.45) + z.garage * z.high * 0.05) : 0), all = share.reduce((a, b) => a + b, 0);
  const area = zones.map((z) => z.heated ? z.feet : 0), floor = area.reduce((a, b) => a + b, 0);
  const mean = (t) => t.reduce((s, v, i) => s + v * area[i], 0) / floor;
  const limit = set.mode === "off" || !all ? 0 : set.tons * PER_TON[set.mode] * 0.2931;

  // extra: watts per °C that tie a room to how warm it was a moment ago
  const settle = (t, extra, was, power) => {
    const K = zones.map(() => new Array(n).fill(0)), b = new Array(n).fill(0);
    const tie = (i, j, k) => { K[i][i] += k; if (j == null) b[i] += k * set.out; else K[i][j] -= k; };
    zones.forEach((z, i) => {
      tie(i, null, outer[i] + 1e-6);
      K[i][i] += extra[i]; b[i] += extra[i] * was[i];
      for (const [room, long] of z.beside) { const j = at.get(room); if (j != null) tie(i, j, long * z.high * (z.heated && zones[j].heated ? 0.3 : 0.05) * BTU); }
    });
    for (const w of result.ways) {
      const apart = w.a != null && w.b != null ? Math.max(0.2, Math.abs(t[w.a] - t[w.b])) : 0;
      const trade = w.outside || !w.open ? w.trade : Math.max(0, 0.2 * w.area * Math.sqrt(9.81 * w.high * apart / 293) - Math.abs(w.flow) / 2);
      if (w.b != null) tie(w.b, w.a, (Math.max(0, w.flow) + trade) * AIR);
      if (w.a != null) tie(w.a, w.b, (Math.max(0, -w.flow) + trade) * AIR);
    }
    const base = solveLinear(K.map((r) => [...r]), [...b]);
    if (!power) return { t: base, watts: 0 };
    const more = solveLinear(K, share.map((s) => s / all));  // what one watt from the system adds to each room
    const need = (set.target - mean(base)) / mean(more), watts = set.mode === "heat" ? Math.min(limit, Math.max(0, need)) : Math.max(-limit, Math.min(0, need));
    return { t: base.map((v, i) => v + watts * more[i]), watts, short: Math.abs(need) > limit && need > 0 === (set.mode === "heat") };
  };

  let t = zones.map(() => set.inside), out = { t, watts: 0 };
  if (set.mode === "off") {
    const step = 900, hold = zones.map((z) => z.feet * 0.0929 * MASS / step);
    for (let s = 0; s < HOURS * 3600 / step; s++) t = settle(t, hold, t, false).t;
    out.t = t;
  } else {
    const none = zones.map(() => 0);
    for (let turn = 0; turn < 12; turn++) { out = settle(t, none, none, true); t = t.map((v, i) => (v + out.t[i]) / 2); }  // rooms further apart in temperature trade more air
  }
  return { rooms: new Map(zones.map((z, i) => [z.room, out.t[i]])), btu: Math.abs(out.watts) / 0.2931, short: Boolean(out.short), mean: mean(out.t) };
}

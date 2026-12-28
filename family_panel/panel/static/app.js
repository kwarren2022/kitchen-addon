"use strict";
// Family Panel. Plain JavaScript, no build step. Every address is relative, because Home Assistant
// serves the app under a changing path.

const VERSION_TAG = new URL(document.currentScript.src).search;  // parts loaded later carry the same version
const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

const TABS = {
  Today: "M4 11l8-7 8 7v9H4zM10 20v-6h4v6",
  Calendar: "M4 6h16v14H4zM4 10h16M8 3v4M16 3v4",
  Chores: "M12 3l2.7 5.8 6.3.7-4.7 4.3 1.3 6.2L12 16.9 6.4 20l1.3-6.2L3 9.5l6.3-.7z",
  Upkeep: "M14.5 6.5a4.5 4.5 0 015.6-2.8l-2.9 2.9 2.2 2.2 2.9-2.9a4.5 4.5 0 01-5.9 5.7L8 20a2.1 2.1 0 01-3-3l8.5-8.5a4.5 4.5 0 011-2z",
  Cameras: "M4 7h11v10H4zM15 11l5-3v8l-5-3",
  House: "M9 14V5a3 3 0 016 0v9a5 5 0 11-6 0zM12 9v8",
};
const WEATHER = {
  "clear-night": "Clear", cloudy: "Cloudy", exceptional: "Severe", fog: "Fog", hail: "Hail", lightning: "Lightning",
  "lightning-rainy": "Thunderstorms", partlycloudy: "Partly cloudy", pouring: "Heavy rain", rainy: "Rain",
  snowy: "Snow", "snowy-rainy": "Sleet", sunny: "Sunny", windy: "Windy", "windy-variant": "Windy",
};
const REPEATS = { "": "Doesn't repeat", DAILY: "Every day", WEEKLY: "Every week", MONTHLY: "Every month", YEARLY: "Every year" };

let S = null;                       // /api/state
let meals = null, mealsError = "", sky = null;
let tab = [...Object.keys(TABS), "Photos", "Plan"].includes(location.hash.slice(1)) ? location.hash.slice(1) : "Today";
let month = "", day = "";           // "2026-12", "2026-12-22"
let hidden = new Set(JSON.parse(localStorage.getItem("fp-hidden") || "[]"));
const loaded = { soon: null, month: null };  // {key, events, problems}
let online = true, wantedTemp = null, askedTemp = null;

// ---- wall screens. A wide landscape screen gets a layout drawn for 1280 by 720 and enlarged to fill it, so the
// text is as big on the wall whatever pixel size the device reports. Style sheet rules for it start with .wall.
let wall = false, zoom = 1;
function measure() {
  const w = innerWidth, h = innerHeight;
  wall = w >= 940 && h >= 500 && w / h > 1.45;
  zoom = wall ? Math.min(w / 1280, Math.max(h / 720, 0.75), 3) : 1;
  document.documentElement.classList.toggle("wall", wall);
  document.documentElement.style.setProperty("--z", zoom);
}
measure();
let sizeTimer;
addEventListener("resize", () => { clearTimeout(sizeTimer); sizeTimer = setTimeout(() => { measure(); lastHtml = ""; if (S) draw(); }, 150); });
// Lists marked data-fit show what there's room for, and the button after them counts the rest.
function fit() {
  for (const box of document.querySelectorAll("#view [data-fit]")) {
    const more = box.nextElementSibling, rows = [...box.querySelectorAll(".row")], full = () => box.scrollHeight > box.clientHeight + 1;
    more.hidden = true;
    for (const x of box.children) x.hidden = false;
    if (!wall || !full()) continue;
    more.hidden = false;
    let n = 0;
    while (full() && rows.length > 1) {  // finished chores go first
      const i = Math.max(rows.findLastIndex((x) => x.classList.contains("on")), -1);
      rows.splice(i < 0 ? rows.length - 1 : i, 1)[0].hidden = true;
      n++;
      for (const h of box.querySelectorAll("h3")) { let x = h.nextElementSibling; while (x?.hidden) x = x.nextElementSibling; h.hidden = !x || x.tagName === "H3"; }
    }
    more.textContent = `${n} more ›`;
    more.hidden = !n;
  }
}
document.fonts?.ready.then(() => fit());

// ---- dates: plain "YYYY-MM-DD" text in house time, so a phone in another time zone shows the same thing
const D = (iso) => new Date(iso.slice(0, 10) + "T00:00:00Z");
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = D(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const addMonths = (m, n) => { const d = D(m + "-01"); d.setUTCMonth(d.getUTCMonth() + n); return iso(d).slice(0, 7); };
const fmt = (s, o) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...o }).format(D(s));
const longDay = (s) => fmt(s, { weekday: "long", month: "long", day: "numeric" });
const dayName = (s) => s === S.today ? "Today" : s === addDays(S.today, 1) ? "Tomorrow" : longDay(s);
const clock = (t) => { const [h, m] = t.slice(11, 16).split(":"); return `${h % 12 || 12}:${m} ${h < 12 ? "AM" : "PM"}`; };
const lastDay = (e) => e.all_day || e.end.slice(11, 16) === "00:00" && e.end.slice(0, 10) > e.start.slice(0, 10)
  ? addDays(e.end, -1) : e.end.slice(0, 10);
const onDay = (events, d) => (events || []).filter((e) => e.start.slice(0, 10) <= d && lastDay(e) >= d
  && e.people.some((p) => !hidden.has(p)));
const when = (e) => {
  const from = e.start.slice(0, 10), to = lastDay(e), short = (s) => fmt(s, { month: "short", day: "numeric" });
  if (e.all_day) return from === to ? "All day" : `${short(from)} to ${short(to)}`;
  return from === to ? `${clock(e.start)} to ${clock(e.end)}` : `${short(from)} ${clock(e.start)} to ${short(to)} ${clock(e.end)}`;
};

// ---- server -----------------------------------------------------------------
async function api(method, path, body) {
  let r;
  try {
    r = await fetch(path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body && JSON.stringify(body) });
  } catch { throw new Error("Can't reach Home Assistant. Check your connection."); }
  const out = await r.json().catch(() => ({}));
  if (!r.ok) {
    const d = out.detail;
    throw new Error(typeof d === "string" ? d : Array.isArray(d) ? d.map((x) => x.msg.replace(/^Value error, /, "")).join(" ") : `Something went wrong (${r.status}).`);
  }
  return out;
}
let toastTimer;
function toast(text, stay = false, button = "") {
  $("#toast").innerHTML = esc(text) + button;
  clearTimeout(toastTimer);
  if (!stay) toastTimer = setTimeout(() => { $("#toast").textContent = ""; }, button ? 10000 : 4500);
}
const attempt = async (fn) => { try { return await fn() ?? true; } catch (e) { toast(e.message); return null; } };

const monthStart = () => addDays(month + "-01", -D(month + "-01").getUTCDay());
async function loadEvents(slot, start, end) {
  const out = await api("GET", `api/events?start=${start}&end=${end}`);
  if (slot === "month" && start !== monthStart()) return;  // moved on to another month meanwhile
  loaded[slot] = { key: start, ...out };
}
// Everything, or only the live states (all = false), which is much quicker and covers most changes.
let busy = false, again = "", newest = 0;
async function refresh(all = true) {
  if (busy) { again = all || again === "all" ? "all" : "state"; return; }
  busy = true;
  const extras = () => [
    api("GET", "api/meals").then((m) => { meals = m; mealsError = ""; }, (e) => { mealsError = e.message; }),
    api("GET", "api/forecast").then((f) => { sky = f; }, () => {}),
  ];
  try {
    const early = all ? extras() : [];  // these don't need to wait for the state
    S = await api("GET", "api/state");
    online = true;
    if (S.doorbell?.ringing && S.doorbell.rang !== answered) openDoor(S.doorbell.rang);
    if (!month) { day = S.today; month = day.slice(0, 7); }
    draw();
    if (!all && loaded.soon?.key !== S.today) { all = true; early.push(...extras()); }  // a new day
    const start = monthStart();
    if (all) await Promise.all([
      ...early,
      loadEvents("soon", S.today, addDays(S.today, 8)).catch((e) => { loaded.soon ??= { key: S.today, events: [], problems: [], error: e.message }; }),
      tab === "House" ? loadUse() : 0,
      tab === "Calendar" ? loadEvents("month", start, addDays(start, 42)).catch((e) => toast(e.message)) : 0,
    ]);
  } catch { online = false; }
  busy = false;
  draw();
  const next = again || (online && newest > S.rev ? "state" : "");
  again = "";
  if (next) refresh(next === "all");
}
let soonTimer, soonAll = false;
const refreshSoon = (all = false) => {
  soonAll ||= all;
  clearTimeout(soonTimer);
  soonTimer = setTimeout(() => { const a = soonAll; soonAll = false; refresh(a); }, 200);
};

function connect() {
  const url = new URL("ws", location.href);
  url.protocol = url.protocol.replace("http", "ws");
  url.hash = "";
  const sock = new WebSocket(url);
  const ping = setInterval(() => sock.readyState === 1 && sock.send("ping"), 25000);
  let first = true;
  sock.onmessage = (m) => {
    const { rev, all, power: watts } = JSON.parse(m.data);
    if (rev === undefined) { if (S) { S.power = watts; showWatts(); } return; }
    newest = rev;
    // The first message after a dropped connection may stand for changes of any kind.
    if (!S) { if (!busy) refreshSoon(true); }
    else if (all || rev !== S.rev) refreshSoon(all || first);
    first = false;
  };
  sock.onclose = () => { clearInterval(ping); setTimeout(connect, 4000); };
}

// ---- pieces -----------------------------------------------------------------
const people = () => [...new Map(S.calendars.map((c) => [c.name, c])).values()];
const colorOf = (name) => name === UPKEEP ? UPKEEP_COLOR : (S.calendars.find((c) => c.name === name) || S.kids.find((k) => k.name === name) || {}).color || "#4A5058";
function initials(name) {
  const clash = people().some((p) => p.name !== name && p.name[0].toLowerCase() === name[0].toLowerCase());
  return name[0].toUpperCase() + (clash ? name.slice(1, 2) : "");
}
const dot = (name) => `<span class="dot" style="--c:${esc(colorOf(name))}" aria-hidden="true">${esc(initials(name))}</span>`;
let shownEvents = [];
const eventRow = (e) => `<button class="row" data-do="event" data-i="${shownEvents.push(e) - 1}">
  <span class="grow"><b>${esc(e.title)}</b><small>${esc(when(e))} · ${esc(e.people.join(", "))}</small></span>
  <span class="dots">${e.people.slice(0, 4).map(dot).join("")}</span></button>`;
// One line for the wall: when, what, who.
const slotRow = (e, d) => {
  const at = e.all_day ? "All day" : e.start.slice(0, 10) === d ? clock(e.start) : lastDay(e) === d ? `Until ${clock(e.end)}` : "All day";
  return `<button class="row slot" data-do="event" data-i="${shownEvents.push(e) - 1}"><span class="at">${at}</span><b class="grow">${esc(e.title)}</b><span class="dots">${e.people.slice(0, 3).map(dot).join("")}</span><span class="sr">${esc(e.people.join(", "))}</span></button>`;
};
const problems = (slot) => slot?.error ? `<p class="warn">Couldn't load the calendars. ${esc(slot.error)}</p>`
  : slot?.problems.length ? `<p class="warn">Not showing right now: ${esc(slot.problems.join(", "))}. Home Assistant can't read ${slot.problems.length > 1 ? "those calendars" : "that calendar"}.</p>` : "";
const progress = (k) => {
  const total = k.chores.reduce((n, c) => n + (c.points ?? 1), 0);
  return { total, done: k.chores.reduce((n, c) => n + (c.done ? c.points ?? 1 : 0), 0), points: k.chores.some((c) => c.points != null) };
};
const kidHead = (k) => { const p = progress(k); return `<span class="kid">${dot(k.name)}<span class="grow">${esc(k.name)}</span><span class="pts">${k.stars} ★</span></span>
  <span class="bar" style="--c:${esc(k.color)};display:block"><i style="width:${p.total ? p.done / p.total * 100 : 0}%"></i></span>`; };
const time = (r) => { const m = r.total_time || (r.prep_time || 0) + (r.cook_time || 0); return m ? (m >= 60 ? `${Math.floor(m / 60)} hr ${m % 60 ? m % 60 + " min" : ""}` : `${m} min`) : ""; };
// A sensor that stopped still has an old reading in Home Assistant, which isn't shown.
const offline = (t) => t.stopped ? `No reading since ${new Date(t.stopped * 1000).toLocaleDateString("en-US", { timeZone: S.time_zone || undefined, month: "short", day: "numeric" })}` : "Offline";
const degrees = (n) => n == null ? "–" : `${Math.round(n)}°`;

// ---- today's top band --------------------------------------------------------
const SKY = {  // simple line icons, drawn for this app
  sun: "M12 8a4 4 0 100 8 4 4 0 000-8zM12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6L19 19M5 19l1.4-1.4M17.6 6.4L19 5",
  moon: "M20 14A8 8 0 0110 4a8 8 0 1010 10z",
  cloud: "M7 18a4 4 0 010-8 5.5 5.5 0 0110.5 1.5A3.3 3.3 0 0117.5 18z",
  part: "M8 4V2.5M3.5 8H2M4.8 4.8L3.7 3.7M11 5l1-1M5 10a3.5 3.5 0 016-3M9 20a3.5 3.5 0 010-7 5 5 0 019.5 1.5A2.8 2.8 0 0118.5 20z",
  rain: "M7 14a4 4 0 010-8 5.5 5.5 0 0110.5 1.5A3.3 3.3 0 0117.5 14zM8 17l-1 4M12.5 17l-1 4M17 17l-1 4",
  snow: "M7 14a4 4 0 010-8 5.5 5.5 0 0110.5 1.5A3.3 3.3 0 0117.5 14zM8 18v.01M12 21v.01M12 17.5v.01M16 18v.01",
  storm: "M7 14a4 4 0 010-8 5.5 5.5 0 0110.5 1.5A3.3 3.3 0 0117.5 14zM13 12l-3 5h4l-3 5",
  wind: "M3 9h11a2.5 2.5 0 10-2.5-2.5M3 13h15a2.5 2.5 0 11-2.5 2.5M3 17h7",
};
const SKY_OF = { "clear-night": "moon", sunny: "sun", partlycloudy: "part", rainy: "rain", pouring: "rain", hail: "snow", snowy: "snow",
  "snowy-rainy": "snow", lightning: "storm", "lightning-rainy": "storm", windy: "wind", "windy-variant": "wind" };
const skyIcon = (state) => `<svg class="wx" viewBox="0 0 24 24" role="img" aria-label="${esc(WEATHER[state] || state)}"><path d="${SKY[SKY_OF[state] || "cloud"]}"/></svg>`;
const houseNow = () => {  // "2026-12-22T15:21" on the house's clock
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: S.time_zone || undefined, hourCycle: "h23", year: "numeric",
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
const minutesTo = (t) => Math.round((Date.parse(t.slice(0, 16) + "Z") - Date.parse(houseNow() + "Z")) / 60000);
const bigClock = () => { const [t, half] = clock(houseNow()).split(" "); return `<div class="clock">${t}<small>${half}</small></div>`; };
const QUICK = {  // icons for the shortcuts on Today
  house: "M12 2.5l8.5 4.8v9.4L12 21.5l-8.5-4.8V7.3zM3.5 7.3L12 12l8.5-4.7M12 12v9.5",
  kitchen: "M4 10.5h16V16a4 4 0 01-4 4H8a4 4 0 01-4-4zM1.5 12.5H4M20 12.5h2.5M9 7.5c0-2 1.5-2 1.5-4M14 7.5c0-2 1.5-2 1.5-4",
  photos: "M3 5h18v14H3zM3 16l5-5 4 4 3-3 6 5M16 9h.01",
};
function shortcuts() {
  const key = (icon, name, act) => `<button data-do="${act}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${QUICK[icon]}"/></svg>${name}</button>`;
  const keys = [S.house.rev ? key("house", "3D house", 'tab" data-tab="Plan') : "", S.kitchen_panel ? key("kitchen", "Kitchen", 'kitchen" data-page="recipes') : "",
    S.photos.count ? key("photos", "Photos", "slideshow") : ""].join("");
  return keys && `<div class="quick">${keys}</div>`;
}
function band() {
  const w = S.weather, high = sky?.high != null ? `High ${degrees(sky.high)}` : "", low = sky?.low != null ? `${high ? ", low" : "Low"} ${degrees(sky.low)}` : "", range = high + low;
  const hour = (h) => `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`;
  return `<div class="band"><div>${bigClock()}<h1>${longDay(S.today)}</h1></div>
    ${w ? `<div class="sky"><div class="wx-now">${skyIcon(w.state)}<strong>${degrees(w.temp)}</strong><span>${esc(WEATHER[w.state] || w.state)}<small style="display:block">${range}</small></span></div>
      ${sky?.hours.length ? `<div class="hours">${sky.hours.map((h, i) => `<div>${i ? hour(h.hour) : "Now"}${skyIcon(h.state)}<b>${degrees(h.temp)}</b>${h.rain >= 20 ? `${h.rain}%` : ""}</div>`).join("")}</div>` : ""}</div>` : "<div></div>"}
    <div class="side">${S.home.length ? `<div class="home">${S.home.map((p) => `<span class="${p.state === "home" ? "" : "away"}">${dot(p.name)}<span>${esc(p.name)} <small>${p.state === "home" ? "Home" : p.state == null ? "Unknown" : p.state === "not_home" ? "Away" : esc(p.state)}</small></span></span>`).join("")}</div>` : ""}${shortcuts()}</div></div>`;
}
const upcoming = (events) => events.filter((e) => !e.all_day && minutesTo(e.end) > 0)[0];
function nextUp(events) {
  const e = upcoming(events);
  if (!e) return '<div class="next quiet"><span class="grow"><b>Nothing else scheduled today</b></span></div>';
  const m = minutesTo(e.start), [t, half] = clock(e.start).split(" ");
  const big = m <= 0 ? "Now" : m < 100 ? `${m}<span>min</span>` : `${t}<span>${half}</span>`;
  return `<button class="next" style="--c:${esc(colorOf(e.people[0]))}" data-do="event" data-i="${shownEvents.push(e) - 1}">
    <span class="grow">Next up · ${esc(e.people.join(", "))}<b>${esc(e.title)}</b>${esc(when(e))}${e.location ? ` · ${esc(e.location)}` : ""}</span><span class="big">${big}</span></button>`;
}
function houseLine() {
  const on = S.lights.filter((l) => l.state === "on").length;
  const bits = [S.lights.length ? on ? `${plural(on, "light")} on` : "Lights off" : "", S.climate?.current != null ? `${degrees(S.climate.current)} inside` : "",
    S.internet === "off" ? "Internet is down" : ""].filter(Boolean);
  return bits.length ? `<button class="row" data-do="tab" data-tab="House"><span class="grow"><b>House</b><small>${esc(bits.join(" · "))}</small></span></button>` : "";
}

// ---- clock and slideshow screen -------------------------------------------------------------
let touched = Date.now();
const idle = $("#idle");
function drawIdle() {
  const h = +houseNow().slice(11, 13), e = loaded.soon && upcoming(onDay(loaded.soon.events, S.today));
  const night = isNight(h), pictures = album.ids.length > 0 && (!night || asked);
  idle.className = pictures ? "photos" : night ? "night" : "";
  if (pictures && !slideTimer) nextSlide();
  if (!pictures) stopSlides();
  // Moves a little each minute so nothing burns into the screen.
  $(".info", idle).innerHTML = `<div style="transform:translate(${Math.random() * 24 - 12}px,${Math.random() * 24 - 12}px)">${bigClock()}<p class="date">${longDay(S.today)}</p>
    ${S.weather ? `<p>${degrees(S.weather.temp)} ${esc(WEATHER[S.weather.state] || S.weather.state)}</p>` : ""}${e ? `<p>${esc(e.title)} at ${clock(e.start)}</p>` : ""}</div>`;
  drawKeys();
}
// The night clock and the photos stay up until Exit, so their buttons work, or the screen can be brushed, without waking the panel.
const stays = () => atNight() || !idle.hidden && idle.className === "photos";
const isNight = (h) => h >= 21 || h < 6;
const atNight = () => !idle.hidden && idle.className === "night";
let lastKeys = "";
function drawKeys() {
  const html = idle.className === "photos" ? `${album.ids.length > 1 ? '<button data-do="slide" data-n="-1" aria-label="Previous photo">‹</button><button data-do="slide" data-n="1" aria-label="Next photo">›</button>' : ""}<button class="out" data-do="exitidle">Exit</button>` : !atNight() ? "" : S.night_lights.map((l) => l.state == null || l.state === "unavailable" ? `<button disabled>${esc(l.name)}<small>Offline</small></button>`
    : `<button role="switch" aria-checked="${l.state === "on"}" data-do="light" data-id="${esc(l.id)}">${esc(l.name)}<small>${l.state === "on" ? "On" : "Off"}</small></button>`).join("")
    + '<button data-do="exitidle">Exit</button>';
  if (html === lastKeys) return;
  const keys = $(".keys", idle), i = [...keys.children].indexOf(document.activeElement);
  keys.innerHTML = lastKeys = html;
  keys.children[i]?.focus();
}
const SLIDE = 30000;
let album = { rev: 0, ids: [], tall: [], about: {} }, queue = [], seen = [], slideAt = -1, slideTurn = 0, slideTimer = 0, asked = false, awake = null;
async function loadAlbum() {
  if (S?.photos && S.photos.rev !== album.rev) {
    album = await api("GET", "api/photos");
    queue = queue.filter((i) => album.ids.includes(i)); seen = []; slideAt = -1;
  }
}
// When and where a photo was taken, as far as the photo itself said.
const takenOn = (id) => album.about[id]?.taken ? fmt(album.about[id].taken, { month: "long", day: "numeric", year: "numeric" }) : "";
const caption = (id) => [takenOn(id), album.about[id]?.place].filter(Boolean).join(" · ");
function pickSlide() {  // the next photo, or two tall ones side by side
  if (!queue.length) {  // every photo once, in a new order each time round
    queue = [...album.ids];
    for (let i = queue.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [queue[i], queue[j]] = [queue[j], queue[i]]; }
    if (queue.length > 1 && idle.dataset.photo?.includes(queue.at(-1))) queue.reverse();
  }
  const id = queue.pop(), wide = innerWidth / innerHeight > 1.2;
  if (!id) return null;
  const ids = [id];
  if (wide && album.tall.includes(id)) {  // two tall photos fill a wide screen; the last odd one borrows a partner
    const i = queue.findLastIndex((x) => album.tall.includes(x)), others = album.tall.filter((x) => x !== id);
    if (i >= 0) ids.push(...queue.splice(i, 1));
    else if (others.length) ids.push(others[Math.floor(Math.random() * others.length)]);
  }
  return ids;
}
// step: 1 or -1 when somebody moves through them by hand. Going back shows the ones just seen.
async function nextSlide(step = 0) {
  clearTimeout(slideTimer);
  slideTimer = setTimeout(nextSlide, SLIDE);
  if (document.hidden) return;
  if (step < 0) { if (slideAt < 1) return; slideAt--; } else if (slideAt < seen.length - 1) slideAt++; else {
    const ids = pickSlide();
    if (!ids) return;
    seen.push(ids); if (seen.length > 60) seen.shift(); slideAt = seen.length - 1;
  }
  const ids = seen[slideAt], turn = ++slideTurn, key = [...ids].sort().join();
  idle.toggleAttribute("data-quick", Boolean(step));
  if (key === idle.dataset.photo) return;
  const loads = await Promise.all(ids.map(async (x) => {
    const img = Object.assign(new Image(), { alt: "", draggable: false, src: `api/photos/${x}` });
    try { await img.decode(); } catch { return null; }
    const fig = document.createElement("figure"), says = caption(x);
    fig.append(img);
    if (says) {
      const p = Object.assign(document.createElement("figcaption"), { textContent: says });
      p.style.transform = `translate(${Math.random() * 12}px,${Math.random() * 12}px)`;  // so it doesn't burn in
      fig.append(p);
    }
    return fig;
  }));
  const imgs = loads.filter(Boolean);
  if (!imgs.length || idle.hidden || !slideTimer || turn !== slideTurn) return;
  // Fill the space unless that would cut off much of the photo, as with a lone tall photo on a wide screen.
  for (const { firstChild: img } of imgs) {
    const shape = img.naturalWidth / img.naturalHeight / (innerWidth / imgs.length / innerHeight);
    img.style.objectFit = Math.min(shape, 1 / shape) > 0.65 ? "cover" : "contain";
  }
  const [a, b] = idle.querySelectorAll(".slide"), next = a.classList.contains("show") ? b : a;
  next.replaceChildren(...imgs);
  idle.dataset.photo = key;
  next.classList.add("show");
  (next === a ? b : a).classList.remove("show");
}
function stopSlides() {
  clearTimeout(slideTimer);
  slideTimer = 0;
  delete idle.dataset.photo;
  for (const x of idle.querySelectorAll(".slide")) { x.classList.remove("show"); x.replaceChildren(); }
}
async function showIdle(byHand = false) {
  asked = byHand;
  idle.hidden = false;
  $("#view").inert = $("#nav").inert = true;
  await loadAlbum().catch(() => {});
  if (idle.hidden) return;
  drawIdle();
  if (byHand && (!awake || awake.released)) awake = await navigator.wakeLock?.request("screen").catch(() => null);
}
function wake() {
  idle.hidden = true; asked = false;
  $("#view").inert = $("#nav").inert = false;
  awake?.release(); awake = null;
  stopSlides();
}
function minute() {
  if (!S || document.hidden) return;
  if (!idle.hidden) return showIdle(asked);
  const due = S.idle_minutes && innerWidth >= 720 && !sheet.open && !door.open && Date.now() - touched > S.idle_minutes * 60000;
  if (due) { ACT.tab({ tab: "Today" }); showIdle(); } else draw();
}
for (const type of ["pointerdown", "keydown"]) {
  addEventListener(type, (e) => {
    if (stays()) {
      if (e.key === "Escape") ACT.exitidle();
      if (!atNight() && (e.key === "ArrowLeft" || e.key === "ArrowRight")) nextSlide(e.key === "ArrowLeft" ? -1 : 1);
      swipe = e.type === "pointerdown" && !e.target.closest?.("button") ? [e.clientX, e.clientY] : null;
      return;
    }
    touched = Date.now();
    if (!idle.hidden) { wake(); e.preventDefault(); e.stopPropagation(); swallow = true; setTimeout(() => { swallow = false; }, 400); draw(); }
  }, true);
}
let swipe = null;
idle.addEventListener("pointerup", (e) => {
  const from = swipe, dx = from && e.clientX - from[0];
  swipe = null;
  if (from && !atNight() && Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(e.clientY - from[1])) nextSlide(dx < 0 ? 1 : -1);
});
let swallow = false;  // the tap that wakes the screen must not also press what's under it
addEventListener("click", (e) => { if (swallow) { e.stopPropagation(); e.preventDefault(); } }, true);
setTimeout(function tick() { minute(); setTimeout(tick, 60000 - Date.now() % 60000 + 50); }, 60000 - Date.now() % 60000 + 50);

// ---- doorbell ---------------------------------------------------------------
// Pictures show at once and keep refreshing. Live video takes over when it starts, if this browser can play it.
const door = $("#door");
let answered = 0, doorTimer = 0, stopLive = null;
const at = (ms) => new Intl.DateTimeFormat("en-US", { timeZone: S.time_zone || undefined, hour: "numeric", minute: "2-digit" }).format(ms);
const rangAt = (ms) => {
  const d = new Intl.DateTimeFormat("en-CA", { timeZone: S.time_zone || undefined, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
  return `${d === S.today ? "Today" : d === addDays(S.today, -1) ? "Yesterday" : fmt(d, { month: "short", day: "numeric" })} at ${at(ms)}`;
};
function openDoor(rang = 0, cam = null) {
  if (rang) answered = rang;
  const again = !idle.hidden && asked;  // go back to a slideshow somebody started
  if (!idle.hidden) wake();
  stopLive?.();
  door.innerHTML = `<div class="view"><img alt="What the camera sees"><video muted autoplay playsinline hidden aria-label="Live video"></video></div>
    <div class="foot"><div class="grow"><h1 id="door-title">${rang ? "Someone's at the door" : cam ? esc(cam.name) : "Front door"}</h1><p role="status">Connecting…</p></div>
    <button class="btn" data-do="closedoor">Close</button></div>`;
  door.className = cam?.wide ? "wide" : "";
  if (!door.open) door.showModal();
  stopLive = watchDoor($("img", door), $("video", door), (text) => { $("p", door).textContent = (rang ? `Rang at ${at(rang)}. ` : "") + text; }, cam ? `cameras/${encodeURIComponent(cam.id)}` : "doorbell");
  door.dataset.again = again ? "1" : "";
  clearTimeout(doorTimer);
  doorTimer = setTimeout(closeDoor, rang ? 60000 : 300000);
}
door.addEventListener("pointerdown", () => { clearTimeout(doorTimer); doorTimer = setTimeout(closeDoor, 300000); });
// Not left to the dialog's close event: that waits while the page is hidden, and the video would keep running.
function closeDoor() {
  clearTimeout(doorTimer);
  if (!stopLive) return;
  stopLive(); stopLive = null;
  if (door.open) door.close();
  door.innerHTML = "";
  if (door.dataset.again && !document.hidden) showIdle(true);
  else watchTiles();
}
door.addEventListener("close", () => { if (!door.open) closeDoor(); });  // Esc or the back gesture
document.addEventListener("visibilitychange", () => { if (document.hidden) closeDoor(); else watchTiles(); });

function watchDoor(img, video, say, from) {
  let on = true, playing = false, pc = null, sock = null, misses = 0;
  const stopVideo = () => { pc?.close(); sock?.close(); pc = sock = null; };
  const pictures = async () => {
    while (on && !playing) {
      const next = new Image(), began = Date.now();
      next.src = `api/${from}/now?t=${began}`;
      try {
        await next.decode();
        if (!on || playing) return;
        img.src = next.src; misses = 0;
        say(pc ? "Starting live video…" : "New picture every few seconds");
      } catch { if (on && !playing && ++misses > 2) say(`The ${from === "doorbell" ? from : "camera"} isn't answering. Still trying…`); }
      await new Promise((r) => setTimeout(r, Math.max(300, 2000 - (Date.now() - began))));
    }
  };
  const fallBack = () => {
    if (!pc && !sock) return;
    stopVideo();
    video.ontimeupdate = null;  // one last tick would call the frozen picture live
    video.srcObject = null;
    video.hidden = true;
    const was = playing;
    playing = false;
    if (on && was) pictures();
  };
  if (window.RTCPeerConnection) {
    const url = new URL(`ws/${from}`, location.href);
    url.protocol = url.protocol.replace("http", "ws");
    url.hash = "";
    sock = new WebSocket(url);
    const send = (m) => sock?.readyState === 1 && sock.send(JSON.stringify(m));
    sock.onmessage = async (e) => {
      const m = JSON.parse(e.data);
      try {
        if (m.type === "config") {
          pc = new RTCPeerConnection(m.config);
          pc.addTransceiver("video", { direction: "recvonly" });
          pc.ontrack = (t) => { video.srcObject = t.streams[0] || new MediaStream([t.track]); video.play().catch(() => {}); };
          pc.onconnectionstatechange = () => { if (pc?.connectionState === "failed") fallBack(); };
          const early = [];
          let sent = false;
          pc.onicecandidate = (c) => { if (c.candidate) sent ? send({ candidate: c.candidate.toJSON() }) : early.push(c.candidate.toJSON()); };
          await pc.setLocalDescription(await pc.createOffer());
          send({ offer: pc.localDescription.sdp });
          sent = true;
          early.forEach((candidate) => send({ candidate }));
        } else if (m.type === "answer") await pc?.setRemoteDescription({ type: "answer", sdp: m.answer });
        else if (m.type === "candidate") await pc?.addIceCandidate(typeof m.candidate === "string" ? { candidate: m.candidate, sdpMLineIndex: 0 } : m.candidate);
        else if (m.type === "error") fallBack();
      } catch { if (m.type !== "candidate") fallBack(); }
    };
    sock.onclose = () => fallBack();
    video.ontimeupdate = () => {
      if (!on || playing || video.currentTime < 0.1 || !video.videoWidth) return;
      playing = true; video.hidden = false; say("Live");
    };
    setTimeout(() => { if (on && !playing) fallBack(); }, 20000);
  }
  pictures();
  return () => { on = false; stopVideo(); video.srcObject = null; };
}

// ---- cameras ------------------------------------------------------------------
// Each picture on the Cameras page renews itself while the page is in view, so one slow camera doesn't hold up the rest.
const tiling = new Set();
const tilesShown = () => tab === "Cameras" && !document.hidden && idle.hidden && !door.open;
const tileOf = (id) => [...document.querySelectorAll(".cams [data-do=cam]")].find((b) => b.dataset.id === id);
function watchTiles() {
  if (!S || !tilesShown()) return;
  for (const c of S.cameras) if (c.online && !tiling.has(c.id)) { tiling.add(c.id); renewTile(c.id).finally(() => tiling.delete(c.id)); }
}
async function renewTile(id) {
  while (tilesShown() && tileOf(id)) {
    const next = Object.assign(new Image(), { alt: "", src: `api/cameras/${encodeURIComponent(id)}/now?t=${Date.now()}` });
    const ok = await next.decode().then(() => true, () => false), tile = tileOf(id);
    if (!tile) return;
    if (ok) $(".shot", tile).replaceChildren(next);
    $("small", tile).textContent = ok ? "Tap to watch live" : "Not answering. Still trying…";
    for (let i = 0; i < 20 && tilesShown() && tileOf(id) === tile; i++) await new Promise((r) => setTimeout(r, 500));
  }
}

// ---- 3D house -------------------------------------------------------------------
const plan = { model: null, rev: 0, floor: "", tall: false, editing: false, placing: null, show: "lights", level: false, before: false, wide: false, lot: null, view: null, busy: false, error: "" };
async function drawPlan() {
  if (!S.house.rev || plan.busy || plan.error) return;
  if (!plan.view || plan.rev !== S.house.rev) {
    plan.busy = true;
    try {
      const rev = S.house.rev, code = Promise.all([import(`./house.js${VERSION_TAG}`), import(`./air.js${VERSION_TAG}`), import(`./vents.js${VERSION_TAG}`), import(`./warmth.js${VERSION_TAG}`), import(`./comfort.js${VERSION_TAG}`)]), model = await api("GET", `api/house?v=${rev}`), [{ createHouse }, ...parts] = await code, tools = Object.assign({}, ...parts);
      plan.view ||= createHouse({ mark: tapMark, room: tapRoom, place: placeMark, move: (id, x, y) => saveMark(id, { x, y }), vent: turnVent, space: (i) => plan.show === "comfort" ? comfortRoomSheet(`${plan.floor}:${i}`) : spaceSheet(i) });
      Object.assign(plan, { model, rev, tools }); air.floor = null; duct.key = "";
      if (!model.floors.some((f) => f.id === plan.floor)) plan.floor = model.floors[0].id;
    } catch (e) {
      plan.error = /webgl/i.test(e.message) ? "This screen can't show 3D. The House page has the same lights." : `The 3D house didn't load. ${e.message}`;
    }
    plan.busy = false;
    return draw();
  }
  const stage = $("#stage");
  if (!stage) return;
  if (plan.view.host.parentNode !== stage) stage.replaceChildren(plan.view.host);
  stage.classList.toggle("laying", !!duct.draft || !!plan.lot || ["furnace", "thermostat"].includes(plan.placing));  // taps go through the vents to the plan
  plan.view.show({ model: plan.model, floor: plan.floor, air: { air: air.view, comfort: duct.view }[plan.show] || null, ducts: plan.show === "comfort" ? ductLines() : null, marks: plan.show === "comfort" ? duct.marks : S.house.marks, editing: plan.editing, tall: plan.tall && !plan.level, level: plan.level,
    wide: plan.wide, around: S.house.marks.filter((m) => m.floor === plan.floor).map((m) => [m.x, m.y]), yard: S.house.yard, lot: plan.lot ? plan.lot.length ? plan.lot : null : S.house.lot });
}
const levelKey = () => `<button class="btn" data-do="planlevel" aria-pressed="${plan.level}">Plan view</button>`;

// One picture of the house, looked at in different ways.
const LOOKS = { lights: "Devices", comfort: "Temps and vents", air: "Fresh air" };
const wideKey = () => `<button class="btn" data-do="planwide" aria-pressed="${plan.wide}">Whole property</button>`;
const levelKeys = () => plan.model?.floors.length > 1 ? plan.model.floors.map((f) => `<button class="btn" data-do="planfloor" data-id="${esc(f.id)}" aria-pressed="${f.id === plan.floor}">${esc(f.name)}</button>`).join("") : "";
// The same frame for every view, so the picture stays put while the rest changes. What to do next goes above the picture; the rest goes beside it.
function planPage(keys, hint, says, side) {
  const tabs = Object.entries(LOOKS).map(([v, l]) => `<button data-do="planshow" data-view="${v}" aria-pressed="${plan.show === v}">${l}</button>`).join("");
  return `<header><h1>3D house</h1><button class="btn" data-do="tab" data-tab="House">‹ House</button></header>
    ${plan.editing ? "" : `<div class="views" role="group" aria-label="Show">${tabs}</div>`}<div class="btns tools slim">${keys}</div>${hint ? `<p class="muted" role="status">${hint}</p>` : ""}
    <div class="airview ${plan.show === "comfort" && !plan.editing ? "listed" : ""}"><div id="stage"></div><section>${says ? `<p class="muted" role="status">${says}</p>` : ""}${side}</section></div>`;
}
const viewKeys = () => `${levelKey()}${wideKey()}<button class="btn" data-do="planhome">Reset view</button>`;
const SAYS = { playing: "Playing", paused: "Paused", on: "On", off: "Off" };
function lightsPage() {
  const here = plan.model.floors.find((f) => f.id === plan.floor), marks = S.house.marks.filter((m) => m.floor === plan.floor), spot = new Map(marks.map((m) => [m, plan.tools.placeOf(here, m.x, m.y)]));
  const row = (m) => {
    const turns = ["light", "plug", "fan"].includes(m.kind) && m.state != null, at = spot.get(m), room = at && at.toLowerCase() !== m.name.toLowerCase() ? at : "";
    const says = m.state == null ? offline(m) : m.kind === "temperature" || m.kind === "thermostat" ? degrees(m.state) : m.kind === "camera" ? "Watch" : turns ? "" : SAYS[m.state] || "Off";
    return `<button class="row ${turns && m.state === "on" ? "on" : ""}" data-do="planmark" data-id="${m.id}" ${turns ? `role="switch" aria-checked="${m.state === "on"}"` : ""}><span class="grow"><b>${esc(m.name)}</b>${room ? `<small>${esc(room)}</small>` : ""}</span>${turns ? '<span class="sw"></span>' : `<b>${says}</b>`}</button>`;
  };
  const group = (title, list) => list.length ? `<h2 class="gap">${title}</h2>${list.sort((a, b) => a.name.localeCompare(b.name)).map(row).join("")}` : "";
  const outside = marks.filter((m) => spot.get(m) === null);
  if (plan.lot) return planPage(`<button class="btn go" data-do="lotdone" ${plan.lot.length > 2 ? "" : "disabled"}>Finish line</button><button class="btn" data-do="lotundo" ${plan.lot.length ? "" : "disabled"}>Undo corner</button><button class="btn" data-do="lotcancel">Cancel</button>${wideKey()}<button class="btn" data-do="planhome">Reset view</button>`,
    `Tap each corner of your property in order. ${plan.lot.length > 2 ? "Finish line when they're all in." : "The line closes itself."} Drag and zoom to reach them.`, "", "");
  if (plan.editing) return planPage(`${levelKeys()}<button class="btn go" data-do="planpick">${plan.placing ? "Pick another device" : "Pick a device"}</button>${viewKeys()}<button class="btn" data-do="yard">Yard and property line</button><button class="btn" data-do="planfile">Replace plan</button><button class="btn" data-do="planedit">Done</button>`,
    plan.placing ? `Now tap where <b>${esc(plan.placing.name)}</b> is.${plan.wide ? "" : " Is it out in the yard? Tap Whole property first."}` : "Pick a device, then tap where it is, inside or out in the yard. Drag one to move it, or tap it to change or remove it.", "", group("Inside", marks.filter((m) => !outside.includes(m))) + group("Outside", outside));
  return planPage(`${levelKeys()}${viewKeys()}${plan.level ? "" : `<button class="btn" data-do="planwalls" aria-pressed="${plan.tall}">Full walls</button>`}<button class="btn" data-do="planedit">Mark devices</button>`, "",
    S.house.marks.length ? `Tap a device, or a room to switch its lights. ${plan.level ? "Drag to move around" : "Drag to turn"}, scroll or pinch to zoom.` : "Nothing is marked yet. Tap Mark devices to put your lights where they are.", group("Inside", marks.filter((m) => !outside.includes(m))) + group("Outside", outside));
}

// The picture of the property goes under the house by matching two corners of the house in it.
const lining = { at: [], zoom: 1 };
function yardSheet() {
  const y = S.house.yard;
  open(`<h1>Yard and property line</h1><p>${y ? y.at ? "Your property shows around the house. Tap Whole property to see all of it." : "The picture is saved, but not lined up with the house yet." : "Put a picture of your property under the house, so the driveway, trees and fences show and outside lights and cameras go where they really are."}</p>
    <button class="row" data-do="satellite"><span class="grow"><b>Get a satellite picture</b><small>Free, from the U.S. Geological Survey</small></span><b>›</b></button>
    <button class="row" data-do="yardpick"><span class="grow"><b>${y ? "Use a different picture" : "Choose a picture"}</b><small>Such as your survey, or a screenshot of the county's property map</small></span><b>›</b></button>
    ${y ? `<button class="row" data-do="yardline"><span class="grow"><b>${y.at ? "Line it up again" : "Line it up"}</b><small>Tap two corners of the house</small></span><b>›</b></button>` : ""}
    <button class="row" data-do="lotdraw"><span class="grow"><b>${S.house.lot ? "Draw the property line again" : "Draw the property line"}</b><small>${y?.at ? "Tap its corners on the picture" : "Easier once a picture is lined up"}</small></span><b>›</b></button>
    ${S.house.lot ? '<button class="row" data-do="lotremove"><b class="grow">Remove the property line</b></button>' : ""}
    <div class="btns">${y ? '<button class="btn danger" data-do="yardremove">Remove picture</button>' : ""}<button class="btn" data-do="close">Close</button></div>`, true);
}
function satelliteSheet() {
  open(`<h1>Satellite picture</h1><p>This sends your home's location, as set in Home Assistant, to the U.S. Geological Survey, and saves the picture it sends back on your Home Assistant.</p><h3>How much to show</h3>
    ${[[300, "The house and a small yard"], [600, "About 6 acres"], [1200, "About 25 acres"]].map(([n, l]) => `<button class="row" data-do="satelliteget" data-n="${n}"><span class="grow"><b>${n.toLocaleString("en-US")} feet across</b><small>${l}</small></span><b>›</b></button>`).join("")}
    <p class="muted">The picture may be a few years old. If your house is near the edge or missing, choose a larger one.</p><div class="btns"><button class="btn" data-do="yard">Back</button></div>`, true);
}
const saveLot = (points) => asGrownUp(async () => { if (await attempt(() => api("PUT", "api/house/lot", { points }))) { if (sheet.open) sheet.close(); plan.lot = null; toast(points ? "Property line saved" : "Property line removed"); } refresh(false); });
function farCorners() {  // the two corners of the house that are farthest apart, left one first
  const floor = plan.model.floors.find((f) => f.openings.length) || plan.model.floors[0], pts = floor.walls.flatMap((w) => w.outer);
  let best = [pts[0], pts[1]], far = 0;
  for (const a of pts) for (const b of pts) { const d = Math.hypot(a[0] - b[0], a[1] - b[1]); if (d > far) { far = d; best = a[0] < b[0] ? [a, b] : [b, a]; } }
  return { floor, best };
}
function yardLine() {
  Object.assign(lining, { at: [], zoom: 1 });
  const { floor, best } = farCorners(), pts = floor.walls.flatMap((w) => w.outer), xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]), [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const line = floor.walls.map((w) => [w.outer, ...w.holes].map((r) => `M${r.map(([x, y]) => `${x} ${-y}`).join("L")}Z`).join("")).join("");
  open(`<div class="lineup"><h1>Line it up</h1><div class="twin"><p id="line-say" role="status"></p><svg class="mini" viewBox="${x0 - 60} ${-y1 - 60} ${x1 - x0 + 120} ${y1 - y0 + 120}" role="img" aria-label="Your floor plan with the two corners numbered"><path d="${line}"/>${best.map(([x, y], i) => `<g data-n="${i}"><circle cx="${x}" cy="${-y}" r="52"/><text x="${x}" y="${-y + 22}">${i + 1}</text></g>`).join("")}</svg></div>
    <div class="yardpic"><div><img alt="Your property from above" src="api/house/yard?v=${S.house.yard.rev}" data-do="yardtap" draggable="false"></div></div>
    <p class="error" hidden></p><div class="btns"><button class="btn" data-do="yardzoom" data-n="-1" aria-label="Smaller">−</button><button class="btn" data-do="yardzoom" data-n="1" aria-label="Larger">+</button><button class="btn" data-do="yardundo">Undo</button></div>
    <div class="btns"><button class="btn" data-do="close">Cancel</button><button class="btn go" data-do="yardsave">Save</button></div></div>`);
  lineUp();
}
function lineUp() {
  const n = lining.at.length, holder = $(".yardpic > div", sheet), box = holder.parentNode, was = box.scrollWidth, [x, y] = [(box.scrollLeft + box.clientWidth / 2) / was, (box.scrollTop + box.clientHeight / 2) / box.scrollHeight];
  $("#line-say", sheet).innerHTML = n < 2 ? `Tap <b>corner ${n + 1}</b> of the house in the picture. The small plan shows which one. Zoom in first for a closer fit.` : "Both corners are marked. Tap Save, or Undo to try one again.";
  holder.style.width = `${lining.zoom * 100}%`;
  if (was !== box.scrollWidth) { box.scrollLeft = x * box.scrollWidth - box.clientWidth / 2; box.scrollTop = y * box.scrollHeight - box.clientHeight / 2; }
  holder.querySelectorAll("i").forEach((i) => i.remove());
  lining.at.forEach(([u, v], i) => holder.insertAdjacentHTML("beforeend", `<i style="left:${u * 100}%;top:${v * 100}%">${i + 1}</i>`));
  sheet.querySelectorAll(".mini g").forEach((g, i) => g.classList.toggle("now", i === n));
  $("[data-do=yardsave]", sheet).disabled = n < 2; $("[data-do=yardundo]", sheet).disabled = !n;
  $("[data-n='-1'][data-do=yardzoom]", sheet).disabled = lining.zoom <= 1; $("[data-n='1'][data-do=yardzoom]", sheet).disabled = lining.zoom >= 6;
}

// Airflow: a what-if on this screen only. Nothing here touches the house.
const WINDS = { Calm: 0, Light: 4, Moderate: 9, Breezy: 15, Strong: 25 };
const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"], LONG = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];
const heading = (deg) => Math.round(deg / 45) % 8;
const air = { floor: null, plan: null, open: new Set(), fans: new Set(), wind: null, outside: null, system: null, key: "", view: null };
// The weather and thermostat both estimates go by: what is happening now, or what was chosen here to try.
function skies() {
  const floor = plan.model.floors.find((f) => f.openings.length) || plan.model.floors[0];
  if (air.floor !== floor) {
    air.floor = floor; air.plan = plan.tools.survey(floor); air.fans.clear(); air.key = "";
    air.open = new Set(air.plan.links.filter((l) => l.kind === "open").map((l) => l.id));
  }
  const now = S.weather?.wind, wind = air.wind || (now ? { mph: now.mph, from: now.from } : { mph: 9, from: 270 }), isC = S.weather?.celsius, C = (n) => isC ? n : (n - 32) / 1.8;
  const c = S.climate, target = c?.target ?? c?.current ?? (isC ? 20 : 68), inside = c?.current ?? target, real = S.weather?.temp ?? null, mild = real ?? (isC ? 7 : 45);
  const running = c?.mode === "off" ? "off" : c?.mode === "heat" || c?.mode === "cool" ? c.mode : mild > target ? "cool" : "heat", mode = air.system ?? (running === "off" ? mild > target ? "cool" : "heat" : running);
  // Cooling is worked out for a hot day when it's cold out, and heating for a cold one when it's hot.
  const wrong = mode === "cool" ? mild <= target : mode === "heat" && mild >= target, outside = air.outside ?? (wrong ? isC ? (mode === "cool" ? 32 : -7) : mode === "cool" ? 90 : 20 : mild);
  return { wind, outside, target, inside, mode, running, real, now, isC, C, live: !air.wind && Boolean(now) && air.outside == null && !wrong, front: S.house.front ?? 180, windows: S.house.windows };
}
const windowLeak = (l) => l.kind === "window" || l.kind === "glass" ? plan.tools.windowsIn(S.house.windows, air.floor.id, air.floor.rooms[l.rooms.find((r) => r >= 0)].name).leak : undefined;
function airNow() {
  const sky = skies(), { wind, outside, inside, C, front, windows } = sky, key = JSON.stringify([[...air.open], [...air.fans], wind, outside, inside, windows, front]);
  if (key !== air.key) {
    const out = plan.tools.solve(air.plan, { open: air.open, fans: air.fans, wind: wind.mph, from: wind.from, front, warmth: Math.round(C(inside) - C(outside)), leak: windowLeak });
    air.key = key; air.view = { ...out, rooms: out.rooms.map((r) => ({ ...r, grade: plan.tools.grade(r.minutes) })), flow: plan.tools.field(air.plan, out) };
  }
  return { ...air.view, ...sky };
}
const GRADES = { good: "Fresh", some: "Slow", poor: "Stale" };
const newAir = (m) => m > 1440 ? "Almost no new air" : m > 90 ? `New air in about ${Math.round(m / 60)} hours` : `New air in about ${plural(Math.max(1, Math.round(m)), "minute")}`;
const FEELS = { cold: "Cold", cool: "Cooler", even: "Even", warm: "Warmer", hot: "Hot" }, RUNNING = { heat: "Heating", cool: "Cooling", off: "System off" };
const PANES = { single: "Single pane", double: "Double pane", lowe: "Double, low-E", triple: "Triple pane" }, SEALS = { tight: "Tight", average: "Average", drafty: "Drafty" };
const windKey = ({ wind, outside, live }) => `<button class="btn" data-do="airwind">${wind.mph ? `${COMPASS[heading(wind.from)]} ${wind.mph} mph` : "No wind"}, ${Math.round(outside)}°${live ? " now" : ""}</button>`;
function airPage() {
  const now = airNow(), { rooms, intake } = now, count = (g) => rooms.filter((r) => r.grade === g && !/garage/i.test(r.name)).length, poor = count("poor"), slow = count("some");
  plan.floor = air.floor.id;
  const list = [...rooms].sort((a, b) => b.minutes - a.minutes).map((r) => `<button class="row" data-do="airroom" data-i="${r.room}"><span class="grow"><b>${esc(r.name)}</b><small>${newAir(r.minutes)}${r.fan ? " · fan on" : ""}</small>
    <span class="airbar ${r.grade}"><i style="width:${Math.round(100 * Math.max(0.04, Math.min(1, 1 - Math.log10(Math.max(1, r.minutes)) / 3.2)))}%"></i></span></span><b>${GRADES[r.grade]}</b></button>`).join("");
  const says = `${poor ? `${plural(poor, "room")} with stale air.` : slow ? `Air is slow to change in ${plural(slow, "room")}.` : "Every living space gets fresh air."} About ${Math.round(intake / 10) * 10} cubic feet of outside air comes in each minute.`;
  return planPage(viewKeys(), "", "", `<div class="btns tools slim">${windKey(now)}<button class="btn" data-do="airglass">Window quality</button>${windowsOpen() ? '<button class="btn" data-do="airall">Close windows</button>' : '<button class="btn" data-do="airall" data-on="1">Open windows</button>'}</div>
    <p class="muted" role="status">${S.house.front == null ? "First, tap the weather and set which way your front door faces. " : ""}${says}</p><h2>Room by room</h2>${list}<p class="muted">Tap a window or door in the picture to open or close it here. It's an estimate to compare choices, not a measurement, and leaves out your heating and cooling.</p>`);
}
const windowsOpen = () => air.plan.links.filter((l) => l.outside && air.open.has(l.id)).length;
function glassSheet(room) {  // room: "floor:name", or nothing for the whole house
  const w = S.house.windows, own = room && w.rooms[room], at = own || (room ? {} : w), usual = { glass: w.glass || "double", seal: w.seal || "average" };
  const some = Object.keys(w.rooms).filter((r) => r !== room).map((r) => r.slice(r.indexOf(":") + 1));
  const pick = (name, list, now) => `<div class="btns wrap">${Object.entries(list).map(([v, l]) => `<button class="btn" data-do="glassset" data-room="${esc(room || "")}" data-${name}="${v}" aria-pressed="${now === v}">${l}</button>`).join("")}</div>`;
  open(`<h1>${room ? `Windows in ${esc(room.slice(room.indexOf(":") + 1))}` : "Window quality"}</h1><p>${room ? own ? "This room has its own setting." : `Same as the rest of the house: ${PANES[usual.glass].toLowerCase()}, ${SEALS[usual.seal].toLowerCase()}.` : `For the whole house.${w.glass ? "" : " Until you choose, the estimate uses double pane, average."}`}</p>
    <h3>Glass</h3>${pick("glass", PANES, at.glass)}<h3>How well they seal</h3>${pick("seal", SEALS, at.seal)}
    <p class="muted">${room ? "" : `${some.length ? `Different in ${esc(some.join(", "))}. ` : "If one room's windows are different, tap the room and choose there. "}`}Low-E is a nearly invisible coating, common on newer windows. Drafty means you can feel air or see a curtain move on a windy day. Needs the grown-up PIN.</p>
    ${own ? `<div class="btns"><button class="btn" data-do="glassset" data-room="${esc(room)}">Same as the house</button></div>` : ""}<div class="btns"><button class="btn go" data-do="close">Done</button></div>`);
}
function turnVent(id) { air.open.has(id) ? air.open.delete(id) : air.open.add(id); draw(); }
function spaceSheet(i) {
  const now = airNow(), r = now.rooms.find((q) => q.room === i);
  if (!r) return;
  const ways = now.ways.filter((w) => w.id != null && w.rooms.includes(i));
  open(`<h1>${esc(r.name)}</h1><p>${newAir(r.minutes)}. ${GRADES[r.grade]}.</p>${ways.map((w) => `<button class="row ${w.open ? "on" : ""}" role="switch" aria-checked="${w.open}" data-do="airvent" data-id="${w.id}" data-i="${i}"><b class="grow">${esc(w.name)}</b><span class="sw"></span></button>`).join("")}
    <button class="row ${r.fan ? "on" : ""}" role="switch" aria-checked="${r.fan}" data-do="airfan" data-i="${i}"><span class="grow"><b>Try an exhaust fan</b><small>80 cubic feet a minute, blowing outside</small></span><span class="sw"></span></button>
    ${ways.some((w) => w.kind === "window" || w.kind === "glass") ? windowRow(air.floor.id, r.name) : ""}
    <div class="btns"><button class="btn" data-do="close">Close</button></div>`, true);
}
const windowRow = (floor, name) => `<button class="row" data-do="airglass" data-room="${esc(`${floor}:${name}`)}"><span class="grow"><b>Window quality</b><small>${S.house.windows.rooms[`${floor}:${name}`] ? "Set for this room" : "Same as the house"}</small></span><b>›</b></button>`;
function windSheet() {
  const { wind, live, outside } = skies(), front = S.house.front, dirs = (act, at) => `<div class="compass">${COMPASS.map((c, i) => `<button class="btn" data-do="${act}" data-n="${i * 45}" aria-label="${LONG[i]}" aria-pressed="${at === i}">${c}</button>`).join("")}</div>`;
  open(`<h1>Wind and weather</h1>${S.weather?.wind ? `<button class="btn" data-do="windnow" aria-pressed="${live}">Use the weather right now</button>` : ""}
    <h3>Blowing from</h3>${dirs("windfrom", heading(wind.from))}
    <h3>Strength</h3><div class="btns">${Object.entries(WINDS).map(([n, mph]) => `<button class="btn" data-do="windmph" data-n="${mph}" aria-pressed="${wind.mph === mph}">${n}</button>`).join("")}</div>
    <h3>Outside temperature</h3><div class="temp"><button class="btn square" data-do="airout" data-n="-5" aria-label="Colder">−</button><div class="grow"><strong>${Math.round(outside)}°</strong></div><button class="btn square" data-do="airout" data-n="5" aria-label="Warmer">+</button></div>
    <h3>Your front door faces</h3>${dirs("front", front == null ? -1 : heading(front))}<p class="muted">Set once for the whole house. Needs the grown-up PIN.</p>
    <div class="btns"><button class="btn go" data-do="close">Done</button></div>`);
}
const setWind = (change) => { air.wind = { ...skies().wind, ...change }; draw(); windSheet(); };

// Temperatures and vents: how warm each room would be with the wind, the windows and the vents as they are, and what to turn to even them out.
const duct = { draft: null, lines: null, look: "", key: "", view: null, looks: "", marks: [], out: null, after: false, night: null };  // night: which doors to show, or null for the ones in use now
const PLACES = { floor: "In the floor", low: "Low on the wall", high: "High on the wall", ceiling: "In the ceiling" };
const TURNS = { 100: "Open", 75: "¾ open", 50: "½ open", 25: "¼ open", 0: "Closed" };
const cfm = (n) => `${Math.round(n / 5) * 5} CFM`;
const inF = (n, isC) => n == null || n === "" || !Number.isFinite(+n) ? null : isC ? +n * 1.8 + 32 : +n;
function roomTemps() {  // what the sensors in each room read, in °F
  const f = inF, temps = new Map(), put = (floor, i, t) => { if (i >= 0 && t != null) temps.set(`${floor.id}:${i}`, t); };
  for (const floor of plan.model.floors) {
    for (const t of S.temperatures) put(floor, floor.rooms.findIndex((r) => r.name.toLowerCase() === t.name.toLowerCase()), f(t.state, t.unit === "°C"));  // same name as a room
    for (const m of S.house.marks) if (m.kind === "temperature" && m.floor === floor.id) put(floor, plan.tools.roomAt(floor, m.x, m.y)?.room ?? -1, f(m.state, m.unit === "°C"));
  }
  return temps;
}
// Where the thermostat is: the heating runs until that room is warm enough. In a hall that isn't counted, the room nearest to it stands in.
const thermo = () => S.house.marks.find((m) => m.kind === "thermostat" && m.entity === S.climate?.id);
function thermoRoom() {
  const m = thermo(), floor = m && plan.model.floors.find((f) => f.id === m.floor), at = floor && plan.tools.roomAt(floor, m.x, m.y, 72);
  if (!at) return null;
  return { key: `${floor.id}:${at.room}`, name: floor.rooms[at.room].name, inside: Boolean(plan.tools.roomAt(floor, m.x, m.y)) };
}
const inC = (f) => (f - 32) / 1.8, shown = (c) => Math.round(S.weather?.celsius ? c : c * 1.8 + 32), deg = (c) => `${shown(c)}°`;
const between = ([a, b]) => shown(a) === shown(b) ? `about ${deg(a)}` : `${deg(a)} to ${deg(b)}`;
const calmer = (w) => ({ wind: Math.round(w.mph / 5) * 5, from: heading(w.from) * 45 }), fives = (n, isC) => isC ? Math.round(n / 3) * 3 : Math.round(n / 5) * 5;
// Doors inside, and how they're left by day and by night. A door is known by where it is, so a new copy of the plan keeps them.
const innerDoors = () => air.plan.links.filter((l) => l.kind !== "gap" && !l.outside), doorKey = (l) => `${air.floor.id}:${Math.round(l.at[0])},${Math.round(l.at[1])}`;
const doorIs = (l, when) => S.house.doors[doorKey(l)]?.[when] ?? (l.kind === "open" ? "open" : "shut"), DOOR_IS = { open: "Open", ajar: "Ajar", shut: "Shut" };
function doorNames(l) {  // the room it closes off, then the one it opens onto: the room with fewer ways out is named first
  const ways = (r) => air.plan.links.filter((q) => !q.outside && q.rooms.includes(r)).length, [a, b] = [...l.rooms].sort((p, q) => ways(p) - ways(q) || air.plan.area[p] - air.plan.area[q]);
  return [air.floor.rooms[a].name, air.floor.rooms[b].name];
}
const doorSet = () => innerDoors().some((l) => S.house.doors[doorKey(l)]);
// Day then night, or a single one when the doors are left the same. Until they're set, the ones opened under Fresh air are used.
function doorCases() {
  const inner = innerDoors(), out = [...air.open].filter((id) => !inner.some((l) => l.id === id));
  if (!doorSet()) return [{ open: new Set(air.open) }];
  const of = (when) => ({ open: new Set([...out, ...inner.filter((l) => doorIs(l, when) === "open").map((l) => l.id)]), ajar: new Map(inner.filter((l) => doorIs(l, when) === "ajar").map((l) => [l.id, plan.tools.AJAR])) });
  return inner.every((l) => doorIs(l, "day") === doorIs(l, "night")) ? [of("day")] : [of("day"), of("night")];
}
// Weather and sensors are taken in steps, so the list holds still while somebody walks around the house with it.
function comfortNow() {
  const v = S.house.vents, sky = skies(), { C, isC, mode, running } = sky, temps = new Map([...roomTemps()].map(([k, f]) => [k, inC(Math.round(f))]));
  const cases = doorCases(), nightly = isNight(new Date().getHours()), lately = isNight(new Date(Date.now() - 3 * 36e5).getHours());  // rooms take a few hours to follow the doors
  const live = sky.now && sky.real != null ? { ...calmer(sky.now), out: C(fives(sky.real, isC)), mode: running, vents: S.house.settling, doors: cases.length > 1 && lately ? 1 : 0 } : null;
  const set = { ...calmer(sky.wind), out: C(fives(sky.outside, isC)), inside: C(sky.inside), target: C(sky.target), mode, front: sky.front, windows: sky.windows, stat: thermoRoom()?.key ?? null, live, advise: mode !== "off" && !windowsOpen() }, key = JSON.stringify([v, set, [...temps], cases.map((c) => [[...c.open], [...c.ajar || []]]), [...air.fans], plan.rev, thermo()?.x, thermo()?.y]);
  if (key !== duct.key) {
    duct.key = key;
    duct.out = plan.tools.comfort(plan.model, v, { ...set, cases, fans: air.fans }, temps, { ...plan.tools, plan: air.plan, floor: air.floor });
    Object.assign(duct.out, { sky, set, doors: cases, step: new Map(duct.out.steps.map((s, i) => [s.gate.id, i])) });
    if (!duct.out.steps.length) duct.after = false;
  }
  duct.out.sky = sky;
  const k = duct.out.cases > 1 && (duct.night ?? nightly) ? 1 : 0;
  if (duct.out.shows !== k) Object.assign(duct.out, duct.out.view(k), { shows: k });
  comfortView(duct.out);
  return duct.out;
}
const feel = (off) => off < -2.2 ? "cold" : off < -0.9 ? "cool" : off <= 0.9 ? "even" : off <= 2.2 ? "warm" : "hot";
const stepOf = (out, v) => out.step.get(v.gate?.id) ?? out.step.get(`shutter ${v.id}`);
function comfortView(out) {
  const look = JSON.stringify([duct.key, plan.floor, plan.editing, duct.after, out.shows]);
  if (look === duct.looks) return;
  duct.looks = look;
  const { flow, set } = out, floor = plan.model.floors.find((x) => x.id === plan.floor), main = floor === air.floor, map = main ? air.plan : plan.tools.survey(floor), doors = out.doors[out.shows], moved = (duct.after ? out.after : out.before).air, got = flow.share(duct.after ? out.best : flow.now, moved?.stuffy).cfm, blows = new Map(flow.supplies.map((s, i) => [s.id, got[i]]));
  const here = flow.vents.filter((x) => x.floor === floor.id && x.room), blown = here.filter((x) => x.type === "supply"), back = here.filter((x) => x.type === "return").map((x) => ({ ...x, cfm: moved ? (moved.back.get(x.room.key) || 0) * flow.total * x.face / flow.vents.reduce((s, y) => s + (y.type === "return" && y.room === x.room ? y.face : 0), 0) : x.cfm }));
  const inn = blown.reduce((s, x) => s + blows.get(x.id), 0), out_ = back.reduce((s, x) => s + x.cfm, 0), even = out_ ? inn / out_ : 0;  // what comes in on this floor goes back on this floor
  const spots = [...blown.map((x) => ({ room: x.room.room, spot: x.spot, cfm: blows.get(x.id) })), ...back.map((x) => ({ room: x.room.room, spot: x.spot, cfm: -x.cfm * even }))], net = new Map();
  for (const s of spots) net.set(s.room, (net.get(s.room) || 0) + s.cfm);
  const moves = plan.tools.solve(map, { open: main ? doors.open : new Set(map.links.filter((l) => !l.outside && l.kind !== "door").map((l) => l.id)), ajar: main ? doors.ajar : undefined, fans: main ? air.fans : new Set(), blown: set.mode === "off" ? null : net, wind: main ? set.wind : 0, from: set.from, front: set.front, warmth: Math.round(set.inside - set.out), leak: main ? windowLeak : undefined });
  moves.spots = set.mode === "off" ? [] : spots;
  const rooms = out.rooms.filter((r) => r.floor === floor.id), at = (r) => duct.after ? r.later : r.now;
  duct.view = { ...moves, spouts: set.mode === "off" ? [] : blown.map((x) => x.spot), rooms: rooms.map((r) => ({ room: r.room, grade: r.heated ? feel(at(r) - set.target) : "none" })), tags: plan.editing ? null : new Map(rooms.filter((r) => r.heated).map((r) => [r.room, deg(at(r))])), flow: plan.tools.field(map, moves) };
  duct.marks = flow.vents.map((x) => {
    const i = plan.editing ? null : stepOf(out, x), s = i == null ? null : out.steps[i];
    return { id: x.id, kind: x.type, floor: x.floor, x: x.x, y: x.y, badge: s ? i + 1 : null, quiet: !plan.editing && !s, name: s ? "" : x.type === "return" ? "Return" : x.title || "Supply", label: s ? `Change ${i + 1}: ${stepSays(s)}` : x.type === "return" ? "Return" : "Supply" };
  }).concat(plan.editing && S.house.vents.furnace ? [{ id: "furnace", kind: "furnace", floor: plan.floor, ...S.house.vents.furnace, name: "Furnace", label: "Heating system" }] : [], thermo() ? [{ ...thermo(), id: "thermostat", quiet: !plan.editing, name: "Thermostat", label: `Set to ${deg(set.target)}` }] : []);
}
// The main ducts as drawn, and a straight guess at the pipe from the nearest one to each vent.
function ductLines() {
  const { lines, links } = comfortNow().flow.ducts, look = JSON.stringify([duct.key, duct.draft]);
  if (look !== duct.look) {
    duct.look = look; duct.lines = S.house.vents.ducts.map((d) => ({ type: d.type, points: d.points, wide: d.width }));
    for (const v of S.house.vents.vents) { const l = links.get(v.id); if (l) duct.lines.push({ type: v.type, wide: 5, points: [[v.x, v.y], l.at] }); }
    if (duct.draft?.points.length) duct.lines.push({ ...duct.draft, wide: 8, draft: true });
  }
  return duct.lines;
}
const DUCTS = { supply: "Supply duct", return: "Return duct" }, ductFeet = (d) => Math.round(d.points.slice(1).reduce((n, [x, y], i) => n + Math.hypot(x - d.points[i][0], y - d.points[i][1]), 0) / 12);
function ductsSheet() {
  const { furnace, ducts } = S.house.vents, mains = new Map(comfortNow().flow.mains.map((m) => [m.id, m]));
  open(`<h1>Furnace and ducts</h1><p>Mark the furnace, then draw the main ducts. The panel works out the pipe from the nearest one to each vent.</p>
    <button class="row" data-do="ductdraw" data-type="furnace"><span class="grow"><b>${furnace ? "Move the furnace" : "Place the furnace"}</b><small>Tap where it stands</small></span><b>›</b></button>
    ${Object.entries(DUCTS).map(([t, l]) => `<button class="row" data-do="ductdraw" data-type="${t}"><span class="grow"><b>Draw a ${l.toLowerCase()}</b><small>Tap each end and each corner</small></span><b>›</b></button>`).join("")}
    ${ducts.length ? `<h3>On the plan</h3>${ducts.map((d) => `<button class="row" data-do="ductedit" data-id="${d.id}"><span class="grow"><b>${DUCTS[d.type]}</b><small>${d.width} × ${d.height} in, ${ductFeet(d)} feet${mains.has(d.id) ? ` · about ${cfm(mains.get(d.id).cfm)}` : ""}</small></span><b>›</b></button>`).join("")}` : ""}
    <div class="btns"><button class="btn" data-do="close">Close</button></div>`, true);
}
let ducting = null;  // the duct on the sheet
function ductSheet(d) {
  ducting = d;
  open(`<h1>${DUCTS[d.type]}</h1><p>${ductFeet(d)} feet long. Measure the outside of the metal, or leave these if you're not sure yet.</p>
    <div class="pair"><label>Width (in)<input id="duct-width" type="number" inputmode="decimal" min="3" max="60" step="any" value="${d.width}"></label><label>Height (in)<input id="duct-height" type="number" inputmode="decimal" min="3" max="60" step="any" value="${d.height}"></label></div>
    <p class="error" hidden></p><div class="btns">${d.id ? '<button class="btn danger" data-do="ductremove">Remove</button>' : '<button class="btn" data-do="ductcancel">Discard</button>'}<button class="btn go" data-do="ductsave">Save</button></div>
    ${d.id ? '<div class="btns"><button class="btn" data-do="close">Cancel</button></div>' : ""}`, true);
}
function saveDuct() {
  const [width, height] = ["width", "height"].map((k) => Number($(`#duct-${k}`, sheet).value)), err = $(".error", sheet), { id, type, points } = ducting;
  if (![width, height].every((n) => n >= 3 && n <= 60)) { err.textContent = "Enter the duct's width and height in inches, from 3 to 60."; err.hidden = false; return; }
  asGrownUp(async () => {
    if (await attempt(() => api(id ? "PUT" : "POST", id ? `api/house/ducts/${id}` : "api/house/ducts", { type, width, height, points }))) { duct.draft = null; plan.placing = null; if (sheet.open) sheet.close(); toast("Duct saved"); }
    refresh(false);
  });
}
// A point of a duct being drawn. A supply starts at the furnace; a return stays where it is tapped, so it can run beside the supply. Later points line up straight along or across from the last point.
function drawTo(x, y) {
  const { type, points } = duct.draft, f = S.house.vents.furnace, last = points.at(-1);
  if (f && type === "supply" && !points.length && Math.hypot(x - f.x, y - f.y) < 36) [x, y] = [f.x, f.y];
  if (last) { const dx = Math.abs(x - last[0]), dy = Math.abs(y - last[1]); if (Math.max(dx, dy) < 6) return; if (dy < dx * 0.18) y = last[1]; else if (dx < dy * 0.18) x = last[0]; }
  points.push([x, y]); draw();
}
const damperName = (n) => /damper/i.test(n) ? n.replace(/damper/i, "damper") : `${n} damper`;
const gateName = (g) => g.vent ? `${g.vent.title} shutter` : damperName(g.name);
const SHORT = { ...TURNS, 75: "¾", 50: "½", 25: "¼" }, upper = (s) => s[0].toUpperCase() + s.slice(1);
const FAR = { 100: "all the way", 75: "to ¾", 50: "to halfway", 25: "to ¼" };
const stepSays = ({ gate, from, to }) => to > from ? `Open the ${gateName(gate)} ${FAR[to]}` : `Turn the ${gateName(gate)} down ${FAR[to]}`;
const roomsOf = (out, gate) => [...gate.rooms].map((r) => out.rooms.find((q) => q.key === r.key)).filter(Boolean);
// Opened though its own room gains little by it.
const forBlower = (s, mine, set) => s.to > s.from && !mine.some((r) => r.stat) && mine.every((r) => (set.mode === "cool" ? r.now - r.later : r.later - r.now) < 1);
const change = (r) => shown(r.now) === shown(r.later) ? `${deg(r.now)}` : `${deg(r.now)} → ${deg(r.later)}`, WHEN = ["Day", "Night"];
const goes = (r) => r.at.length < 2 || change(r.at[0]) === change(r.at[1]) ? change(r.at[0]) : `day ${change(r.at[0])}, night ${change(r.at[1])}`;
const goesBoth = (r) => r.at.length < 2 || change(r.at[0]) === change(r.at[1]) ? `<b class="goes">${change(r)}</b>` : `<span class="both">${r.at.map((a, k) => `<small>${WHEN[k]}</small><b>${change(a)}</b>`).join("")}</span>`;
const swing = (r, when) => Math.abs(shown(r.at[0][when]) - shown(r.at.at(-1)[when]));
const ranges = (out, when) => { const all = Array.from({ length: out.cases }, (_, k) => between(out.range(out.view(k)[when].t))); return all.length < 2 || all[0] === all[1] ? all[0] : `${all[0]} by day and ${all[1]} at night`; };
const sensing = (r) => r.sensor != null;
// Less air in the thermostat's own room keeps the system running longer, and the rest of the house gets the more for it.
const others = (s, set) => `the other rooms get${s.to > s.from ? " a little" : ""} ${s.to < s.from === (set.mode !== "cool") ? "warmer" : "cooler"}`;
function silent() {  // sensors on the plan that stopped, so a room missing its reading is explained
  const rooms = new Set(plan.model.floors.flatMap((f) => f.rooms.map((r) => r.name.toLowerCase()))), names = new Map();
  for (const t of [...S.house.marks.filter((m) => m.kind === "temperature"), ...S.temperatures.filter((t) => rooms.has(t.name.toLowerCase()))]) if (t.stopped) names.set(t.entity || t.id, t);
  return [...names.values()].map((t) => `<p class="warn">The ${esc(t.name)} sensor stopped. ${offline(t)}, so it isn't used here. Check its battery and its signal.</p>`).join("");
}
function jobSays(j, out) {
  const r = j.zone == null ? null : out.rooms[j.zone], to = r && deg(j.t[j.zone]), cut = Math.round(j.saves * 100), less = `about ${cut}% less ${out.set.mode === "cool" ? "cooling" : "heating"}`, all = j.gain > 0.05 ? `Rooms ${between(out.range(j.t))}${cut >= 3 ? `, with ${less}` : ""}` : `${upper(less)}. Then look at this list again`;
  if (j.kind === "ajar") return [`Leave the ${r.name} door ajar ${out.cases > 1 ? j.case ? "at night" : "by day" : ""}`.trim(), `About three inches: ${deg(r.at[j.case].later)} → ${to}`];
  return j.kind === "seal" ? ["Seal drafts around windows and doors", all] : j.kind === "glass" ? ["Fit low-E double-pane windows", all]
    : j.kind === "pipe" ? [`Fit a larger pipe to the ${r.name} supply`, `${j.from} in to ${j.to} in: about ${deg(r.later)} → ${to}`] : [`Add a ${j.first ? "" : "second "}supply in ${r.name}`, `About ${deg(r.later)} → ${to}`];
}
function comfortPage() {
  if (duct.draft || plan.editing) return ventEditPage();
  const out = comfortNow(), { flow, steps, jobs, sky, set } = out, off = set.mode === "off", now = ranges(out, "before"), then = ranges(out, "after"), windows = windowsOpen();
  const keys = `${levelKeys()}${steps.length ? `<span class="seg" role="group" aria-label="Show temperatures"><button data-do="comfortafter" aria-pressed="${!duct.after}">Now</button><button data-do="comfortafter" data-on="1" aria-pressed="${duct.after}">After</button></span>` : ""}${out.cases > 1 ? `<span class="seg" role="group" aria-label="Show doors as they are">${WHEN.map((w, k) => `<button data-do="comfortdoors" data-k="${k}" aria-pressed="${out.shows === k}">${w}</button>`).join("")}</span>` : ""}${levelKey()}<button class="btn" data-do="planhome">Reset view</button><button class="btn" data-do="planedit">Mark vents</button>`;
  const top = `<div class="btns tools slim">${windKey(sky)}<button class="btn" data-do="airsystem">${RUNNING[set.mode]}</button></div>${S.house.front == null ? '<p class="warn">Tap the weather and set which way your front door faces, so the wind comes from the right side.</p>' : ""}
`;

  let lead;
  if (off) lead = `<h2>With the system off</h2><p>In about 3 hours, rooms would run ${now}. Tap System off to see what the vents can do.</p>`;
  else if (windows) lead = `<h2>With ${plural(windows, "window or door", "windows and doors")} open</h2><p>Rooms would run ${now}. You opened ${windows === 1 ? "it" : "them"} under Fresh air to try. Close ${windows === 1 ? "it" : "them"} there to see which vents to change.</p><div class="btns"><button class="btn go" data-do="airshut">Close ${windows === 1 ? "it" : "them all"}</button></div>`;
  else if (!out.piped) lead = `<h2>Mark your vents first</h2><p>With the air shared fairly, rooms would run ${now}. Once your supplies, returns and dampers are on the plan, this lists what to turn.</p><div class="btns"><button class="btn go" data-do="planedit">Mark vents</button></div>`;
  else if (!steps.length) lead = `<h2>Nothing to turn</h2><p>Rooms run ${now}. ${flow.gates.length ? "No damper or shutter would even them out much more in this weather." : "Name a damper on a supply, or note the shutters, to get advice here."}</p>`;
  else lead = `<h2>${plural(steps.length, "vent")} to change</h2><p>Rooms run ${now} now. With ${steps.length === 1 ? "this" : "all of these"}, ${then}. ${out.cases > 1 ? "One setting has to do for your doors by day and by night, so there's nothing to turn each evening." : ""} ${steps.length > 1 ? "The most helpful is first." : ""}${steps.some((s) => forBlower(s, roomsOf(out, s.gate), set)) ? " Some are to let the blower breathe." : ""}</p>
    ${steps.map((s, i) => { const mine = roomsOf(out, s.gate), helped = out.rooms.find((r) => r.key === s.helps); return `<button class="row step" data-do="step" data-i="${i}"><span class="num">${i + 1}</span><span class="grow"><b>${esc(upper(gateName(s.gate)))}</b><small>${esc(mine.map((r) => `${r.name} ${goes(r)}`).join(", "))}${mine.some((r) => r.stat) ? `. ${s.to > s.from ? "Lets the blower breathe. The" : "The"} thermostat is here, so ${others(s, set)}` : forBlower(s, mine, set) ? ". Lets the blower breathe" : s.to < s.from && helped && !mine.includes(helped) ? `. Leaves more for ${esc(helped.name)}` : ""}</small></span><b class="goes">${SHORT[s.from]} → ${SHORT[s.to]}</b></button>`; }).join("")}
    <div class="btns"><button class="btn" data-do="stepsdone">I've set ${steps.length === 1 ? "it" : "them all"}</button></div><p class="muted">${S.house.settling ? "Vents were turned in the last 12 hours, so the sensors haven't caught up. Wait until tomorrow before turning more." : "Give the rooms a day to settle before turning more."} ${otherWind(out)}</p>`;
  lead += silent();
  if (S.climate && !thermo()) lead += `<button class="row" data-do="thermostat"><span class="grow"><b>Mark your thermostat</b><small>Every room depends on where it is</small></span><b>›</b></button>`;
  if (!doorSet() && innerDoors().length) lead += `<button class="row" data-do="doors"><span class="grow"><b>Set your doors</b><small>Which are open or shut, by day and at night. A shut door can change a room a lot</small></span><b>›</b></button>`;
  if (!off && out.before.short) lead += `<p class="warn">In this weather the system can't quite keep up, whatever the vents do.</p>`;

  // Bigger jobs: one line for each room, since a larger pipe and a second supply are two ways to do the same thing.
  const odd = out.rooms.filter((r) => r.supplies && (set.mode === "cool" ? r.odd : -r.odd) > 2.5), seen = new Set(), bigger = jobs.filter((j) => j.zone == null || !seen.has(j.zone) && seen.add(j.zone)).slice(0, 4);
  const fixes = [...odd.map((r) => `<button class="row" data-do="comfortroom" data-key="${esc(r.key)}"><span class="grow"><b>Check the ${esc(r.name)} supply</b><small>The sensor reads ${deg(r.sensor)}, but these settings should give about ${deg(r.sensor - r.odd)}</small></span><b>›</b></button>`),
    ...bigger.map((j) => { const [title, says] = jobSays(j, out); return j.zone == null ? `<button class="row" data-do="airglass"><span class="grow"><b>${title}</b><small>${says}</small></span><b>›</b></button>` : `<button class="row" data-do="comfortroom" data-key="${esc(out.rooms[j.zone].key)}"><span class="grow"><b>${esc(title)}</b><small>${says}</small></span><b>›</b></button>`; })].join("");
  const rooms = out.rooms.filter((r) => r.heated).sort((a, b) => Math.min(...a.at.map((x) => x.now)) - Math.min(...b.at.map((x) => x.now))).map((r) => `<button class="row" data-do="comfortroom" data-key="${esc(r.key)}"><i class="feel ${feel(r.now - set.target)}"></i><span class="grow"><b>${esc(r.name)}</b><small>${FEELS[feel(r.now - set.target)]}${sensing(r) ? ` · sensor ${deg(r.sensor)}` : ""}${r.stat ? " · thermostat" : ""}${out.piped && !r.supplies ? " · no supply" : ""}</small></span>${goesBoth(r)}</button>`).join("");
  return planPage(keys, "", "", `${top}${lead}${fixes ? `<h2 class="gap">${steps.length ? "What turning vents can't fix" : "Bigger jobs that would help"}</h2>${fixes}` : ""}<h2 class="gap">Rooms, coldest first</h2>${rooms}<h2 class="gap">Your setup</h2>${setupRows(out)}
    <p class="muted">An estimate${out.tuned ? `, matched to your ${plural(out.rooms.filter(sensing).length, "room sensor")}` : ""}. ${thermoRoom() ? "" : "It takes the thermostat's setting as the average of the main floor. "}${out.rooms.filter(sensing).length < 3 ? "A temperature sensor in more rooms makes it better." : ""} ${set.mode === "cool" ? "It assumes a sunny afternoon." : "It leaves out sunshine."}</p>`);
}
// How the same settings would do on a calm day, or on a windy one when it's calm now.
function otherWind(out) {
  const { set } = out, windy = set.wind >= 10, w = { ...set, wind: windy ? 0 : 20 }, r = Array.from({ length: out.cases }, (_, k) => out.range(out.view(k).in(w, out.best).t)).reduce((a, b) => [Math.min(a[0], b[0]), Math.max(a[1], b[1])]);
  return windy ? `On a calm day the same settings give ${between(r)}.` : `In a 20 mph ${LONG[heading(set.from)]} wind the same settings give ${between(r)}.`;
}
function setupRows({ flow }) {
  const v = S.house.vents, row = (act, title, says) => `<button class="row" data-do="${act}"><span class="grow"><b>${title}</b><small>${says}</small></span><b>›</b></button>`, w = S.house.windows, noted = flow.shutters.length, n = flow.supplies.length;
  const shut = flow.dampers.filter((d) => d.open <= 25).length, { have, want, count } = flow.returns;
  const small = flow.carries < flow.total * 0.75 && flow.measured < n;
  return `${flow.dampers.length ? row("dampers", "Dampers", `${flow.dampers.length} marked${shut ? `, ${shut} closed or nearly` : ""}`) : ""}${n ? row("shutters", "Shutters", noted ? `${noted} of ${n} noted. The rest count as open` : "Not noted, so they count as open") : ""}
    ${row("airglass", "Windows", w.glass ? `${PANES[w.glass]}, ${SEALS[w.seal].toLowerCase()}` : "Not set. Counted as double pane, average")}${innerDoors().length ? row("doors", "Doors", !doorSet() ? "Not set. Counted as the plan shows them" : ["day", "night"].map((w) => { const n = innerDoors().filter((l) => doorIs(l, w) !== "open").length; return `${n || "none"} shut${innerDoors().some((l) => doorIs(l, w) === "ajar") ? " or ajar" : ""} ${w === "day" ? "by day" : "at night"}`; }).join(", ")) : ""}${n ? row("ventair", "Pipes and returns", count && have < want * 0.8 ? "The returns look small" : small ? "The pipes look small" : !count ? "No returns marked" : "Large enough") : ""}${row("ventsystem", "System size", `${v.tons} tons`)}${S.climate ? row("thermostat", "Thermostat", !thermo() ? "Not marked yet" : thermoSays()) : ""}`;
}
const thermoSays = () => { const r = thermoRoom(); return !r ? "Not near a heated room" : r.inside ? esc(r.name) : `Next to ${esc(r.name)}`; };
function thermostatSheet() {
  const m = thermo(), r = m && thermoRoom(), c = S.climate, { set, flow } = comfortNow(), runs = set.mode === "cool" ? "cooling" : "heating";
  const by = !r ? [] : flow.supplies.filter((v) => v.room.key === r.key && Math.hypot(v.x - m.x, v.y - m.y) < 48);
  open(`<h1>Thermostat</h1><p>${!m ? `The ${runs} runs until the spot around the thermostat reaches its setting, so every room depends on where it is. Until it's marked, its setting is taken as the average of the main floor.`
    : !r ? "It's marked too far from any heated room, so its setting is taken as the average of the main floor. Move it to where it hangs."
    : `${r.inside ? `It's in <b>${esc(r.name)}</b>` : `The nearest room is <b>${esc(r.name)}</b>, which is counted as the thermostat's room`}. ${c.current == null ? "It has no reading now" : `It reads ${degrees(c.current)}`}${c.target == null ? "" : ` and is set to ${degrees(c.target)}`}.</p><p>The ${runs} runs until this room gets there. Less air here makes it run longer, so the other rooms get ${set.mode === "cool" ? "cooler" : "warmer"}. More air here does the opposite.`}</p>
    ${by.length ? `<p class="warn">A supply is about ${plural(Math.max(1, Math.round(Math.hypot(by[0].x - m.x, by[0].y - m.y) / 12)), "foot", "feet")} from it. If that air reaches the thermostat, the ${runs} stops too soon. Aim the grille away from it.</p>` : ""}
    <div class="btns">${m ? `<button class="btn danger" data-do="markremove" data-id="${m.id}">Remove</button>` : '<button class="btn" data-do="close">Cancel</button>'}<button class="btn go" data-do="thermoplace">${m ? "Move it" : "Place it"}</button></div>
    ${m ? '<div class="btns"><button class="btn" data-do="close">Close</button></div>' : ""}`, true);
}
const saveThermostat = (at) => asGrownUp(async () => {
  const m = thermo(), body = { name: "Thermostat", kind: "thermostat", floor: plan.floor, ...at };
  if (await attempt(() => m ? api("PUT", `api/house/marks/${m.id}`, { ...body, name: m.name }) : api("POST", "api/house/marks", { ...body, entity: S.climate.id }))) {
    plan.placing = null; if (sheet.open) sheet.close(); toast("Thermostat saved");
    if (plan.quick && plan.editing) ACT.planedit();  // back to the list it was marked from
  }
  refresh(false);
});
function ventEditPage() {
  const bar = duct.draft ? `<button class="btn go" data-do="ductdone" ${duct.draft.points.length > 1 ? "" : "disabled"}>Finish duct</button><button class="btn" data-do="ductundo" ${duct.draft.points.length ? "" : "disabled"}>Undo point</button><button class="btn" data-do="ductcancel">Cancel</button><button class="btn" data-do="planhome">Reset view</button>`
    : `${levelKeys()}<button class="btn go" data-do="ventadd" data-type="supply" aria-pressed="${plan.placing === "supply"}">Add supply</button><button class="btn go" data-do="ventadd" data-type="return" aria-pressed="${plan.placing === "return"}">Add return</button><button class="btn" data-do="ducts">Furnace and ducts</button>${levelKey()}<button class="btn" data-do="planhome">Reset view</button><button class="btn" data-do="planedit">Done</button>`;
  const hint = duct.draft ? `Tap where the ${duct.draft.type} duct ${duct.draft.points.length ? "turns or ends, then Finish duct" : "starts, by the furnace"}.` : plan.placing === "thermostat" ? "Now tap where the thermostat hangs, just inside its room." : plan.placing ? `Now tap where the ${plan.placing} is.` : "Add a supply (blows air out) or a return (draws it back), then tap where it is. Scroll or pinch to zoom in first. Drag a vent to move it, or tap it to change it.";
  const out = comfortNow(), list = out.flow.vents.filter((v) => v.floor === plan.floor).sort((a, b) => (b.type > a.type ? 1 : b.type < a.type ? -1 : 0) || (a.title || a.room?.name || "").localeCompare(b.title || b.room?.name || "")).map(ventRow).join("");
  return planPage(bar, hint, "", `${list ? `<h2>On this floor</h2>${list}` : ""}<h2 class="gap">Your setup</h2>${setupRows(out)}`);
}
const ventRow = (v) => `<button class="row" data-do="vent" data-id="${v.id}"><span class="grow"><b>${v.type === "supply" ? `${esc(v.title || "Supply")} supply` : `${esc(v.room?.name || "Hall")} return`}</b><small>${PLACES[v.place]} · ${v.width} × ${v.height} in${v.type === "supply" ? ` · ${v.pipe} in pipe` : ""}${v.gate ? ` · ${esc(damperName(v.gate.name))}` : ""}</small></span><b>›</b></button>`;
function comfortRoomSheet(key) {
  const out = comfortNow(), r = out.rooms.find((q) => q.key === key), { set, flow } = out;
  if (!r) return;
  const mine = flow.vents.filter((v) => v.room?.key === key), i = out.rooms.indexOf(r), todo = out.steps.filter((s) => s.gate.rooms.has(flow.rooms.find((q) => q.key === key)));
  const winds = set.wind && r.floor === air.floor.id ? COMPASS.map((_, n) => [out.in({ ...set, from: n * 45 }).t[i], n]).sort((a, b) => a[0] - b[0]) : [], [low, high] = [winds[0], winds.at(-1)];
  const drafts = !winds.length ? "" : high[0] - low[0] < 0.8 ? `<p>The wind's direction makes little difference here.</p>` : `<p>At ${set.wind} mph it's coolest with wind from the ${LONG[low[1]]} (${deg(low[0])}) and warmest with wind from the ${LONG[high[1]]} (${deg(high[0])}).</p>`;
  const bad = r.supplies && (set.mode === "cool" ? r.odd : -r.odd) > 2.5, jobs = out.jobs.filter((j) => j.zone === i);
  open(`<h1>${esc(r.name)}</h1><p>${set.mode === "off" ? "In about 3 hours with the system off, about" : "About"} <b>${r.at.length < 2 || shown(r.at[0].now) === shown(r.at[1].now) ? deg(r.now) : `${deg(r.at[0].now)} by day and ${deg(r.at[1].now)} at night`}</b>${sensing(r) ? `. The sensor reads ${deg(r.sensor)}` : ""}.${change(r) === deg(r.now) && r.at.every((a) => change(a) === deg(a.now)) ? "" : ` With the changes, <b>${r.at.length < 2 || shown(r.at[0].later) === shown(r.at[1].later) ? deg(r.later) : `${deg(r.at[0].later)} by day and ${deg(r.at[1].later)} at night`}</b>.`}${swing(r, "now") > 2 ? ` The doors make a ${swing(r, "now")}° difference here${swing(r, "later") < swing(r, "now") ? `, or ${swing(r, "later")}° with the changes` : ""}.` : ""}</p>
    ${r.supplies && set.mode !== "off" ? `<p>${r.below ? `Gets about ${cfm(r.cfm)}.` : r.stat ? `Gets about ${cfm(r.cfm)}.` : `Gets about ${cfm(r.cfm)}. Sitting at ${deg(set.target)} would take about ${cfm(r.need)}.`}</p>` : r.supplies ? "" : out.piped ? `<p>No supply is marked here, so its ${set.mode === "cool" ? "cooling" : "heat"} comes from the rooms beside it.</p>` : ""}
    ${r.stat && set.mode !== "off" ? `<p>The thermostat is here, so the ${set.mode === "cool" ? "cooling" : "heating"} runs until this room reaches ${deg(set.target)}. Its vents change every other room.</p>` : ""}
    ${bad ? `<h3>Check the supply first</h3><p>These settings should give about ${deg(r.sensor - r.odd)}. Something the plan doesn't show is making the difference. Feel for air at the grille, check that the damper really turned and the pipe is attached, and look for drafts near the sensor.</p>` : ""}
    ${jobs.length ? `<h3>${jobs.length > 1 ? "Either of these would help" : "This would help"}</h3><ul>${jobs.map((j) => { const [t, s] = jobSays(j, out); return `<li><b>${esc(t)}.</b> ${s}</li>`; }).join("")}</ul>` : ""}${drafts}
    ${todo.length ? `<h3>To change</h3>${todo.map((s) => `<button class="row step" data-do="step" data-i="${out.steps.indexOf(s)}"><span class="num">${out.steps.indexOf(s) + 1}</span><b class="grow">${esc(stepSays(s))}</b><b>›</b></button>`).join("")}` : ""}
    ${mine.length ? `<h3>Vents</h3>${mine.map(ventRow).join("")}` : ""}${r.below ? "" : windowRow(r.floor, r.name)}
    <div class="btns"><button class="btn" data-do="close">Close</button></div>`, true);
}
let stepping = null;  // the change on the sheet, so it stays the same one if the list moves
function stepSheet(i) {
  const out = comfortNow(), s = out.steps[i];
  if (!s) return;
  stepping = s;
  const mine = roomsOf(out, s.gate), helped = out.rooms.find((r) => r.key === s.helps), less = s.to < s.from;
  open(`<h1>${esc(stepSays(s))}</h1><p>It's ${TURNS[s.from].toLowerCase()} now. Turn it by hand, then tap Done here.</p>
    ${mine.map((r) => `<div class="row"><b class="grow">${esc(r.name)}</b>${goesBoth(r)}</div>`).join("")}<p class="muted">${out.steps.length > 1 ? "That's with every change on the list made. " : ""}${mine.some((r) => r.stat) ? `${less ? "The" : "This lets the blower breathe. The"} thermostat is in this room, so ${others(s, out.set)}.` : less && helped && !mine.includes(helped) ? `Turning this down leaves more air for ${esc(helped.name)}.` : s.gate.wide ? "This pipe has its own damper, so leave the shutter open and use the damper: it's quieter." : ""}</p>
    <div class="btns"><button class="btn" data-do="close">Not yet</button><button class="btn go" data-do="stepdone">Done</button></div>
    <div class="btns"><button class="btn" data-do="${s.gate.vent ? "shutter" : "damper"}" data-id="${s.gate.vent ? s.gate.vent.id : s.gate.id}">It's at another position</button></div>`, true);
}
// Notes where dampers and shutters are now. Nothing in the house moves.
const setGates = (list, says) => asGrownUp(async () => {
  const shutters = list.filter(([g]) => g.vent);
  const ok = await attempt(async () => {
    for (const [g, at] of list) if (!g.vent) await api("PUT", `api/house/dampers/${g.id}`, { name: g.name, open: at, turned: true });
    if (shutters.length) await api("PUT", "api/house/shutters", { positions: Object.fromEntries(shutters.map(([g, at]) => [g.vent.id, at])), turned: true });
  });
  if (ok) { if (sheet.open) sheet.close(); toast(says); }
  refresh(false);
});
function dampersSheet() {
  const { flow, best } = comfortNow();
  open(`<h1>Dampers</h1><p>Where each one is now. Tap one to note a different position.</p>${flow.dampers.map((d) => `<button class="row" data-do="damper" data-id="${d.id}"><span class="grow"><b>${esc(damperName(d.name))}</b><small>${esc([...d.rooms].map((r) => r.name).join(", ") || "No supply")}${(best.get(d.id) ?? d.open) === d.open ? "" : ` · suggested: ${TURNS[best.get(d.id)].toLowerCase()}`}</small></span><b>${TURNS[d.open]}</b></button>`).join("")}
    <div class="btns"><button class="btn" data-do="close">Close</button></div>`, true);
}
// How each door is usually left. The estimates go by it; nothing in the house moves.
function doorsSheet() {
  const pick = (l, w, says) => `<select data-door="${doorKey(l)}" data-when="${w}" aria-label="${esc(doorNames(l)[0])}, ${says}">${Object.entries(DOOR_IS).map(([k, t]) => `<option value="${k}" ${doorIs(l, w) === k ? "selected" : ""}>${t}</option>`).join("")}</select>`;
  open(`<h1>Doors</h1><p>How do you usually leave each one? The list then picks vent settings that suit both. If there's no door there, leave it open.</p>
    <div class="doors"><span></span><b>Day</b><b>Night</b>${innerDoors().map((l) => { const [a, b] = doorNames(l); return `<span><b>${esc(a)}</b><small>to ${esc(b)}</small></span>${pick(l, "day", "by day")}${pick(l, "night", "at night")}`; }).join("")}</div>
    <p class="muted">Night is 9 PM to 6 AM. Ajar is about three inches.</p><div class="btns"><button class="btn" data-do="close">Cancel</button><button class="btn go" data-do="doorssave">Save</button></div>`);
}
function saveDoors() {
  const doors = {};
  for (const s of sheet.querySelectorAll("[data-door]")) (doors[s.dataset.door] ||= {})[s.dataset.when] = s.value;
  asGrownUp(async () => {
    if (await attempt(() => api("PUT", "api/house/doors", { doors: { ...S.house.doors, ...doors } }))) { if (sheet.open) sheet.close(); toast("Doors saved"); }
    refresh(false);
  });
}
function airPathSheet() {
  const { flow } = comfortNow(), { have, want, count } = flow.returns, n = flow.supplies.length, fast = flow.mains.filter((m) => m.fpm > 1000), small = flow.carries < flow.total * 0.75 && flow.measured < n;
  open(`<h1>Pipes and returns</h1><h3>Pipes</h3><p>${small ? `The pipes you marked quietly carry about ${cfm(flow.carries)} in all, but a ${S.house.vents.tons} ton system moves about ${cfm(flow.total)}. Check the pipe sizes, the system size, and whether a supply is missing. If they're all right, the pipes are small for the system.` : "The pipes are large enough for the system."}${fast.length ? ` Air enters the main supply duct at about ${Math.round(Math.max(...fast.map((m) => m.fpm)) / 50) * 50} feet a minute. Over 900 is fast for a house, so it may be noisy or too small.` : ""}</p>
    ${flow.openness(flow.now) < plan.tools.STRAIN ? "<p>So many dampers and shutters are closed that the blower is straining. The list opens some for that reason too.</p>" : ""}
    <h3>Returns</h3><p>${count ? `${plural(count, "return")}, ${Math.round(have)} square inches in all. This system would like about ${Math.round(want / 10) * 10}. ${have < want * 0.8 ? "<b>That looks small.</b> Every room gets less air when the blower can't draw enough back." : "That looks like enough."}` : "Mark your returns to check that they're large enough."}</p>
    <h3>More exact</h3><p>${S.house.vents.furnace && flow.mains.length ? "" : "Mark the furnace and main ducts to count the distance to each vent. "}${flow.measured ? `${flow.measured} of ${n} supplies have an air speed reading. ` : ""}An air speed reading at every supply, entered under Mark vents, replaces most of the guessing.</p>
    <div class="btns"><button class="btn" data-do="ducts">Furnace and ducts</button><button class="btn" data-do="close">Close</button></div>`, true);
}
let venting = null;  // the vent on the sheet
function ventSheet(v) {
  venting = v;
  const supply = v.type === "supply", pick = (id, list, at) => `<select id="${id}">${list.map(([k, l]) => `<option value="${esc(k)}" ${String(k) === String(at ?? "") ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
  open(`<h1>${supply ? "Supply vent" : "Return vent"}</h1><label>Where${pick("vent-place", Object.entries(PLACES), v.place)}</label>
    <div class="pair"><label>Width (in)<input id="vent-width" type="number" inputmode="decimal" min="2" max="60" step="any" value="${v.width}"></label><label>Height (in)<input id="vent-height" type="number" inputmode="decimal" min="2" max="60" step="any" value="${v.height}"></label></div>
    ${supply ? `<label>Pipe behind it${pick("vent-pipe", [4, 5, 6, 7, 8, 10, 12].map((n) => [n, `${n} in round`]), v.pipe)}</label>
    <label>Damper in the pipe${pick("vent-damper", [["", "None, or not sure"], ...S.house.vents.dampers.map((d) => [d.id, d.name]), ["new", "Add a damper…"]], v.damper)}</label>
    <label id="vent-new" hidden>Name the damper<input id="vent-name" maxlength="40" placeholder="Damper 1"></label>
    <label>Shutter in the grille${pick("vent-shutter", SHUTTERS, v.shutter)}</label>
    <label>Air speed at the grille (feet a minute)<input id="vent-fpm" type="number" inputmode="numeric" min="1" max="3000" step="any" value="${v.fpm ?? ""}" placeholder="If you've measured it"></label>` : ""}
    <p class="error" hidden></p><div class="btns">${v.id ? '<button class="btn danger" data-do="ventremove">Remove</button>' : '<button class="btn" data-do="close">Cancel</button>'}<button class="btn go" data-do="ventsave">Save</button></div>
    ${v.id ? '<div class="btns"><button class="btn" data-do="close">Cancel</button></div>' : ""}`, true);
  $("#vent-damper", sheet)?.addEventListener("change", (e) => { $("#vent-new", sheet).hidden = e.target.value !== "new"; if (e.target.value === "new") $("#vent-name", sheet).focus(); });
}
const ventBody = ({ type, place, width, height, pipe, fpm, shutter = null, damper, floor, x, y }) => ({ type, place, width, height, pipe, fpm, shutter, damper, floor, x, y });
function sendVent(id, body) {
  asGrownUp(async () => {
    const out = await attempt(() => api(id ? "PUT" : "POST", id ? `api/house/vents/${id}` : "api/house/vents", body));
    if (out) { if (sheet.open) sheet.close(); toast(id ? "Vent saved" : "Vent added. Tap to add another, or Done."); }
    refresh(false);
  });
}
function saveVent() {
  const val = (id) => $(`#vent-${id}`, sheet)?.value, size = [val("width"), val("height")].map(Number), fpm = val("fpm"), damper = val("damper"), shutter = val("shutter"), err = $(".error", sheet);
  const say = (m) => { err.textContent = m; err.hidden = false; };
  if (!size.every((n) => n >= 2 && n <= 60)) return say("Enter the grille's width and height in inches, from 2 to 60.");
  if (fpm && !(fpm > 0 && fpm <= 3000)) return say("The air speed should be between 1 and 3000 feet a minute.");
  const name = damper === "new" ? val("name").trim() || `Damper ${S.house.vents.dampers.length + 1}` : null;
  sendVent(venting.id, { ...ventBody(venting), place: val("place"), width: size[0], height: size[1], pipe: Number(val("pipe") || venting.pipe), fpm: fpm ? Number(fpm) : null, shutter: shutter ? Number(shutter) : null, damper: damper && damper !== "new" ? damper : null, new_damper: name });
}
const positions = (now, best, act, id) => [100, 75, 50, 25, 0].map((n) => `<button class="row ${n === now ? "on" : ""}" data-do="${act}" data-id="${id}" data-n="${n}" aria-pressed="${n === now}"><b class="grow">${TURNS[n]}</b>${n === now ? "<small>Now</small>" : n === best ? "<small>Suggested</small>" : ""}</button>`).join("");
function damperSheet(id) {
  const { flow, best } = comfortNow(), d = flow.dampers.find((q) => q.id === id);
  if (d) open(`<h1>${esc(damperName(d.name))}</h1><p>Turn it by hand, then note here where it is.</p>${positions(d.open, best.get(d.id), "damperset", d.id)}<div class="btns"><button class="btn" data-do="close">Close</button></div>`, true);
}
const SHUTTERS = [["", "Not noted"], ...[100, 75, 50, 25, 0].map((n) => [n, TURNS[n]])];
const sendShutters = (positions) => asGrownUp(async () => { if (await attempt(() => api("PUT", "api/house/shutters", { positions }))) { if (sheet.open) sheet.close(); toast("Shutters noted"); } refresh(false); });
function shutterSheet(id) {
  const { flow, best } = comfortNow(), d = flow.shutters.find((q) => q.vent.id === id);
  if (d) open(`<h1>${esc(d.vent.title)} shutter</h1><p>${d.wide ? `This pipe has its own damper, ${esc(damperName(d.vent.gate.name))}. Use that to cut the air, and leave the shutter open. ` : ""}Move it by hand, then note here where it is.</p>${positions(d.open, best.get(d.id), "shutterset", id)}<div class="btns"><button class="btn" data-do="close">Close</button></div>`, true);
}
function shuttersSheet() {  // all of them at once, for a walk around the house
  const list = comfortNow().flow.vents.filter((v) => v.type === "supply").sort((a, b) => (a.title || "~").localeCompare(b.title || "~"));
  open(list.length ? `<h1>Shutters</h1><p>Walk around and note how far the shutter in each grille is open now. Numbers match the ones on the plan.</p>
    ${list.map((v) => `<label class="noted"><span><b>${esc(v.title || "Supply")}</b><small>${v.width} × ${v.height} in${v.gate ? ` · ${esc(v.gate.name)}` : " · no damper"}</small></span><select data-id="${v.id}">${SHUTTERS.map(([n, l]) => `<option value="${n}" ${String(n) === String(v.shutter ?? "") ? "selected" : ""}>${l}</option>`).join("")}</select></label>`).join("")}
    <div class="btns"><button class="btn" data-do="shuttersopen">All open</button></div><div class="btns"><button class="btn" data-do="close">Cancel</button><button class="btn go" data-do="shutterssave">Save</button></div>`
    : `<h1>Shutters</h1><p>Mark your supplies first.</p><div class="btns"><button class="btn" data-do="close">Close</button></div>`);
}
const findMark = (id) => S.house.marks.find((m) => m.id === id);
// Unlocking lasts a couple of minutes, so ask for the PIN again when it has run out, then carry on.
const asGrownUp = (go) => S.parent ? go() : pinSheet(go);
function switchMarks(list, on) {
  for (const { entity } of list) {
    const all = () => [...S.lights, ...S.night_lights].filter((l) => l.id === entity).concat(S.house.marks.filter((m) => m.entity === entity));
    const before = all()[0]?.state;
    for (const l of all()) l.state = on ? "on" : "off";
    attempt(() => api("PUT", `api/lights/${entity}`, { on })).then((ok) => { if (!ok) { for (const l of all()) l.state = before; draw(); } });
  }
  draw();
}
function tapMark(id) {
  if (duct.draft || plan.lot) return;
  if (plan.show === "comfort" && id === "furnace") return ductsSheet();
  if (plan.show === "comfort" && id === "thermostat") return thermostatSheet();
  if (plan.show === "comfort") {
    const v = S.house.vents.vents.find((q) => q.id === id), out = comfortNow(), seen = out.flow.vents.find((q) => q.id === id), i = seen && stepOf(out, seen);
    if (v) plan.editing ? ventSheet(v) : i != null ? stepSheet(i) : seen.room ? comfortRoomSheet(seen.room.key) : ventSheet(v);
    return;
  }
  const m = findMark(id);
  if (!m) return;
  if (plan.editing) return markSheet(m);
  if (m.state == null) return toast(m.stopped ? `${m.name}: ${offline(m).replace("No", "no")}` : `${m.name} is offline`);
  if (m.kind === "camera") { const c = S.cameras.find((x) => x.id === m.entity); if (c) openDoor(0, c); else if (S.doorbell) openDoor(); return; }
  if (m.kind === "speaker") {
    if (["playing", "paused", "buffering"].includes(m.state)) attempt(() => api("PUT", `api/speakers/${m.entity}`, { action: "play_pause" }));
    else toast(`Nothing is playing on ${m.name}`);
    return;
  }
  if (m.kind === "thermostat") { if (S.climate?.target == null) return toast(`It reads ${degrees(m.state)}`); askedTemp = wantedTemp ?? S.climate.target; return tempSheet(); }
  if (m.kind !== "temperature") switchMarks([m], m.state !== "on");
}
function tapRoom(lights, name) {
  if (lights.length) switchMarks(lights, !lights.some((l) => l.state === "on"));
  else if (name) toast(`No lights marked in ${name}`);
}
function placeMark(x, y) {
  if (plan.lot) { plan.lot = [...plan.lot, [x, y]]; return draw(); }
  if (plan.show === "comfort") {
    if (duct.draft) return drawTo(x, y);
    if (plan.placing === "furnace") return saveFurnace({ x, y });
    if (plan.placing === "thermostat") return saveThermostat({ x, y });
    if (!plan.placing) return toast("Choose Add supply or Add return first");
    const supply = plan.placing === "supply", last = S.house.vents.vents.findLast((v) => v.type === plan.placing) || { place: supply ? "floor" : "low", width: supply ? 10 : 20, height: supply ? 4 : 14, pipe: 6 };
    return ventSheet({ type: plan.placing, place: last.place, width: last.width, height: last.height, pipe: last.pipe, fpm: null, shutter: null, damper: null, floor: plan.floor, x, y });
  }
  const d = plan.placing;
  if (!d) return pickDevice();
  asGrownUp(async () => {
    const mark = await attempt(() => api("POST", "api/house/marks", { ...d, floor: plan.floor, x, y }));
    if (sheet.open) sheet.close();
    if (!mark) return;
    plan.placing = null; toast(`${d.name} is on the plan`); refresh(false);
  });
}
const saveFurnace = (at) => asGrownUp(async () => { if (await attempt(() => api("PUT", "api/house/furnace", at))) { plan.placing = null; if (sheet.open) sheet.close(); toast("Furnace saved"); } refresh(false); });
function saveMark(id, change) {
  if (plan.show === "comfort" && id === "furnace") return saveFurnace(change);
  if (plan.show === "comfort" && id === "thermostat") return saveThermostat(change);
  if (plan.show === "comfort") return sendVent(id, { ...ventBody(S.house.vents.vents.find((v) => v.id === id)), ...change });
  const { name, kind, floor, x, y } = findMark(id);
  asGrownUp(async () => { if (await attempt(() => api("PUT", `api/house/marks/${id}`, { name, kind, floor, x, y, ...change })) && sheet.open) sheet.close(); refresh(false); });
}
const KINDS = { light: "Light", plug: "Switch or plug", fan: "Fan", speaker: "Speaker", temperature: "Temperature", thermostat: "Thermostat", camera: "Camera" };
function pickDevice() {
  asGrownUp(async () => {
    const out = await attempt(() => api("GET", "api/house/devices"));
    if (!out) return;
    const used = new Set(S.house.marks.map((m) => m.entity)), left = out.devices.filter((d) => !used.has(d.entity));
    plan.devices = left;
    open(`<h1>Which device?</h1>${left.length ? Object.entries(KINDS).map(([kind, label]) => {
      const some = left.map((d, i) => [d, i]).filter(([d]) => d.kind === kind);
      return some.length ? `<h3>${label}</h3>${some.map(([d, i]) => `<button class="row" data-do="plandevice" data-i="${i}"><span class="grow"><b>${esc(d.name)}</b><small>${esc(d.entity)}</small></span></button>`).join("")}` : "";
    }).join("") : "<p>Everything Home Assistant has is already on the plan.</p>"}<div class="btns"><button class="btn" data-do="close">Cancel</button></div>`);
  });
}
function markSheet(m) {
  const choice = ["light", "plug"].includes(m.kind) ? `<label>Show as<select id="mark-kind">${["light", "plug"].map((k) => `<option value="${k}" ${k === m.kind ? "selected" : ""}>${KINDS[k]}</option>`).join("")}</select></label>` : "";
  open(`<h1>${esc(m.name)}</h1><p class="muted">${esc(m.entity)}</p><label>Name<input id="mark-name" maxlength="60" value="${esc(m.name)}"></label>${choice}
    <div class="btns"><button class="btn danger" data-do="markremove" data-id="${m.id}">Remove</button><button class="btn go" data-do="marksave" data-id="${m.id}">Save</button></div>
    <div class="btns"><button class="btn" data-do="close">Cancel</button></div>`, true);
}

// ---- upkeep: jobs around the house ---------------------------------------------
const UPKEEP = "Upkeep", UPKEEP_COLOR = "#8a5a14";
const UNITS = { day: "day", week: "week", month: "month", year: "year" };
const every = (j) => !j.every ? "Just once" : j.every === 1 ? `Every ${j.unit}` : `Every ${j.every} ${j.unit}s`;
const daysTo = (d) => Math.round((D(d) - D(S.today)) / 864e5);
const niceDay = (s) => fmt(s, { month: "short", day: "numeric", ...(s.slice(0, 4) === S.today.slice(0, 4) ? {} : { year: "numeric" }) });
function dueText(j) {
  if (!j.due) return `Finished ${niceDay(j.done.at(-1))}`;
  const n = daysTo(j.due);
  return n < 0 ? `<strong class="late">${plural(-n, "day")} overdue</strong>` : n === 0 ? "<strong>Due today</strong>" : n === 1 ? "Due tomorrow" : n < 7 ? `Due ${fmt(j.due, { weekday: "long" })}` : `Due ${niceDay(j.due)}`;
}
const jobRow = (j) => `<div class="row job"><button class="grow" data-do="job" data-id="${j.id}"><b>${esc(j.title)}</b><small>${[dueText(j), j.every ? every(j) : "", esc(j.who)].filter(Boolean).join(" · ")}</small></button>
  ${j.due ? `<button class="btn" data-do="jobdone" data-id="${j.id}" aria-label="${esc(j.title)} is done">Done</button>` : ""}</div>`;
// On the calendar a job sits on its due date, or on today once it's late.
const jobsOn = (d) => hidden.has(UPKEEP) ? [] : S.upkeep.jobs.filter((j) => j.due && (j.due < S.today ? S.today : j.due) === d);

// Common jobs to pick from. A month means the season it belongs in; the rest are spread over the coming weekends.
const IDEAS = {
  "Filters and water": [["Change the furnace filter", 3, "month"], ["Change the fridge water filter", 6, "month"], ["Change the whole-house water filter", 3, "month"],
    ["Change the under-sink water filter", 6, "month"], ["Add water softener salt", 1, "month"], ["Clean the range hood filter", 3, "month"], ["Change the humidifier pad", 1, "year", 10], ["Drain and flush the water heater", 1, "year"]],
  Safety: [["Test smoke and CO alarms", 1, "month"], ["Change smoke and CO alarm batteries", 1, "year", 11], ["Check the fire extinguishers", 1, "year"], ["Clean the dryer vent", 1, "year"], ["Test the sump pump", 3, "month"], ["Test the GFCI outlets", 6, "month"]],
  "Heating and cooling": [["Furnace tune-up", 1, "year", 9], ["Air conditioner tune-up", 1, "year", 4], ["Clean the vents and returns", 6, "month"]],
  "Kitchen and laundry": [["Clean the dishwasher filter", 1, "month"], ["Clean the washing machine", 1, "month"], ["Clean the garbage disposal", 1, "month"], ["Deep clean the oven", 3, "month"], ["Vacuum the fridge coils", 6, "month"]],
  Outside: [["Clean the gutters", 6, "month", 5], ["Shut off outdoor faucets for winter", 1, "year", 10], ["Blow out the sprinklers", 1, "year", 10], ["Service the mower", 1, "year", 3], ["Check caulk around windows and doors", 1, "year", 9], ["Pump the septic tank", 3, "year"]],
  "Around the house": [["Rotate the mattresses", 6, "month"], ["Wash the windows", 6, "month", 4], ["Change the car's oil", 6, "month"], ["Rotate the car's tires", 6, "month"]],
};
const ALL_IDEAS = Object.values(IDEAS).flat();
function firstDue(ideas) {
  let n = 0;
  return ideas.map(([, , , m]) => {
    if (m) { const y = +S.today.slice(0, 4), d = `${y}-${String(m).padStart(2, "0")}-01`; return d > S.today ? d : `${y + 1}${d.slice(4)}`; }
    const saturday = addDays(S.today, (6 - D(S.today).getUTCDay() + 7) % 7 || 7);
    return addDays(saturday, 7 * Math.floor(n++ / 2));  // two a weekend, so they don't all land at once
  });
}
function ideasSheet(before = []) {
  const have = new Set(S.upkeep.jobs.map((j) => j.title.toLowerCase()));
  open(`<form class="ideas"><h1>Pick jobs to add</h1><p class="muted">Tick everything that fits your house. You choose the dates next.</p>
    ${Object.entries(IDEAS).map(([group, list]) => `<h3>${group}</h3>${list.map((x) => { const had = have.has(x[0].toLowerCase()); return `<label class="check"><input type="checkbox" value="${ALL_IDEAS.indexOf(x)}" ${had ? "disabled" : before.includes(x) ? "checked" : ""}><span class="grow">${x[0]}<small>${had ? "Already on your list" : every({ every: x[1], unit: x[2] })}</small></span></label>`; }).join("")}`).join("")}
    <div class="btns foot"><button type="button" class="btn" data-do="close">Cancel</button><button class="btn go" disabled>Next</button></div></form>`);
  const f = $("form", sheet), go = $(".go", f), ticked = () => [...f.querySelectorAll("input:checked")].map((i) => ALL_IDEAS[+i.value]);
  sheet.scrollTop = 0;
  const count = () => { const n = ticked().length; go.disabled = !n; go.textContent = n ? `Next: ${plural(n, "job")}` : "Next"; };
  f.addEventListener("change", count);
  count();
  f.addEventListener("submit", (e) => { e.preventDefault(); ideaDates(ticked()); });
}
function ideaDates(ideas) {
  const due = firstDue(ideas);
  open(`<form class="ideas"><h1>When is each one next due?</h1><p class="muted">These are suggestions, spread out so they don't all land at once. Change any you know.</p>
    ${ideas.map((x, i) => `<div class="pick2"><b>${x[0]}</b><label>First due<input type="date" name="due" required min="${S.today}" value="${due[i]}"></label>
      <div class="pair"><label>Every<input type="number" name="every" required min="1" max="999" inputmode="numeric" value="${x[1]}"></label><label>&nbsp;<select name="unit" aria-label="Days, weeks, months or years">${unitOptions(x[2])}</select></label></div></div>`).join("")}
    <p class="error" hidden></p><div class="btns foot"><button type="button" class="btn" data-back>Back</button><button class="btn go">Add ${plural(ideas.length, "job")}</button></div></form>`);
  sheet.scrollTop = 0;
  $("[data-back]", sheet).addEventListener("click", () => ideasSheet(ideas));
  submitForm(async (f) => {
    const all = (n) => [...f.querySelectorAll(`[name=${n}]`)].map((x) => x.value), [d, n, u] = [all("due"), all("every"), all("unit")];
    await api("POST", "api/upkeep", { jobs: ideas.map((x, i) => ({ title: x[0], due: d[i], every: +n[i], unit: u[i] })) });
    sheet.close(); toast(`Added ${plural(ideas.length, "job")}`); refresh(false);
  });
}
const unitOptions = (now) => Object.keys(UNITS).map((u) => `<option value="${u}" ${u === now ? "selected" : ""}>${u}s</option>`).join("");
function submitForm(work) {
  $("form", sheet).addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target, err = $(".error", f), b = e.submitter || $(".go", f);
    b.disabled = true; err.hidden = true;
    try { await work(f, b); } catch (x) { err.textContent = x.message; err.hidden = false; err.scrollIntoView({ block: "nearest" }); }
    b.disabled = false;
  });
}
function jobForm(j, start = S.today) {
  const names = [...new Set([...S.kids.map((k) => k.name), ...people().map((p) => p.name), j?.who].filter(Boolean))];
  open(`<form><h1>${j ? "Change job" : "Add a job"}</h1>
    <label>What needs doing<input name="title" required maxlength="100" value="${esc(j?.title)}" autocomplete="off"></label>
    <label>Finish by<input type="date" name="due" required value="${j?.due || start}"></label>
    <label class="check"><input type="checkbox" name="repeats" ${!j || j.every ? "checked" : ""}>It comes back</label>
    <div data-repeat><div class="pair"><label>Every<input type="number" name="every" min="1" max="999" inputmode="numeric" value="${j?.every || 3}"></label>
      <label>&nbsp;<select name="unit" aria-label="Days, weeks, months or years">${unitOptions(j?.unit || "month")}</select></label></div>
      <label>Count the next date from<select name="count_from"><option value="done">The day it was done</option><option value="due" ${j?.count_from === "due" ? "selected" : ""}>The date it was due</option></select></label></div>
    <label>Who<select name="who"><option value="">Anyone</option>${names.map((n) => `<option ${n === j?.who ? "selected" : ""}>${esc(n)}</option>`).join("")}</select></label>
    <label>First reminder<select name="lead">${[[0, "On the day"], [1, "1 day before"], [3, "3 days before"], [7, "1 week before"], [14, "2 weeks before"]].map(([v, t]) => `<option value="${v}" ${v === (j?.lead ?? 0) ? "selected" : ""}>${t}</option>`).join("")}</select></label>
    <label>Notes<textarea name="notes" rows="2" maxlength="1000" placeholder="Filter size, brand, where to buy it">${esc(j?.notes)}</textarea></label>
    <p class="error" hidden></p>
    <div class="btns"><button type="button" class="btn" data-do="close">Cancel</button>${j ? "" : '<button class="btn wide" value="more">Save, add another</button>'}<button class="btn go">Save</button></div></form>`);
  const f = $("form", sheet), sync = () => { $("[data-repeat]", f).hidden = !f.repeats.checked; f.every.required = f.repeats.checked; };
  f.addEventListener("change", sync);
  sync();
  // Enter should save, not press "add another", which comes first in the form.
  f.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("input")) { e.preventDefault(); f.requestSubmit($(".go", f)); } });
  submitForm(async (_, b) => {
    const job = { title: f.title.value, due: f.due.value, every: f.repeats.checked ? +f.every.value : null, unit: f.unit.value, count_from: f.count_from.value, who: f.who.value, lead: +f.lead.value, notes: f.notes.value };
    if (j) await api("PUT", `api/upkeep/${j.id}`, job); else await api("POST", "api/upkeep", { jobs: [job] });
    toast(j ? "Saved" : `Added ${job.title.trim()}`);
    refresh(false);
    if (b.value !== "more") return sheet.close();
    f.title.value = f.notes.value = "";
    sheet.scrollTop = 0; f.title.focus();
  });
}
function jobSheet(j) {
  const last = j.done.at(-1);
  open(`<h1>${esc(j.title)}</h1><p>${dueText(j)}${j.due && Math.abs(daysTo(j.due)) < 7 ? ` · ${longDay(j.due)}` : ""}<br>${every(j)}${j.who ? ` · ${esc(j.who)}` : ""}</p>
    ${j.notes ? `<p style="white-space:pre-wrap">${esc(j.notes)}</p>` : ""}
    ${last ? `<div class="row"><span class="grow"><b>Last done ${niceDay(last)}</b>${j.done.length > 1 ? `<small>Before that: ${j.done.slice(0, -1).reverse().map(niceDay).join(", ")}</small>` : ""}</span><button class="btn" data-do="jobundo" data-id="${j.id}">Undo</button></div>` : ""}
    ${j.due ? `<label>Finished on<input type="date" id="done-on" max="${S.today}" value="${S.today}"></label>
    <div class="btns"><button class="btn go" data-do="jobdone" data-id="${j.id}">Mark done</button></div>` : ""}
    <div class="btns"><button class="btn danger" data-do="jobask" data-id="${j.id}">Delete</button><button class="btn" data-do="jobedit" data-id="${j.id}">Change</button><button class="btn" data-do="close">Close</button></div>`);
}
async function remindSheet() {
  open('<h1>Phone reminders</h1><p class="muted">Loading…</p>', true);
  const out = await attempt(() => api("GET", "api/upkeep/phones"));
  if (!out) return sheet.close();
  const on = new Set(S.upkeep.phones), hour = (h) => `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`;
  open(`<form><h1>Phone reminders</h1><p>Picked phones get one message on days when a job is due, and again each week it stays overdue.</p>
    ${out.phones.map((p) => `<label class="check"><input type="checkbox" name="phone" value="${esc(p.id)}" ${on.has(p.id) ? "checked" : ""}><span class="grow">${esc(p.name)}</span></label>`).join("") || '<p class="warn">No phones found. Sign in to the Home Assistant app on a phone first.</p>'}
    <label>Send at<select name="hour">${[...Array(15)].map((_, i) => i + 6).map((h) => `<option value="${h}" ${h === S.upkeep.hour ? "selected" : ""}>${hour(h)}</option>`).join("")}</select></label>
    <p class="error" hidden></p><div class="btns"><button type="button" class="btn" data-do="close">Cancel</button><button class="btn wide" value="test">Save and send a test</button><button class="btn go">Save</button></div></form>`);
  submitForm(async (f, b) => {
    const phones = [...f.querySelectorAll("[name=phone]:checked")].map((x) => x.value);
    await api("PUT", "api/upkeep/reminders", { phones, hour: +f.hour.value });
    refresh(false);
    if (b.value === "test") { await api("POST", "api/upkeep/reminders/test"); return toast("Test sent"); }
    sheet.close(); toast(phones.length ? "Reminders are on" : "Reminders are off");
  });
}

// ---- screens ----------------------------------------------------------------
const choreRow = (c) => `<button class="row ${c.done ? "on" : ""}" role="checkbox" aria-checked="${c.done}" data-do="chore" data-id="${esc(c.id)}"><span class="box" aria-hidden="true">✓</span><span class="grow chore">${esc(c.name)}</span>${c.points != null ? `<span class="pts ${c.done ? "dim" : ""}">${c.points} ★</span>` : ""}</button>`;
const ticked = new Map();  // chore id: until when it can be unticked without the PIN (the server decides)
const lightRow = (l) => l.state == null ? `<div class="row"><b class="grow">${esc(l.name)}</b><small>Offline</small></div>`
  : `<button class="row ${l.state === "on" ? "on" : ""}" role="switch" aria-checked="${l.state === "on"}" data-do="light" data-id="${esc(l.id)}"><b class="grow">${esc(l.name)}</b><span class="sw"></span></button>`;
const MODE = { heat: "Heat", cool: "Cool", off: "Off", heat_cool: "Auto", auto: "Auto", fan_only: "Fan", dry: "Dry" };
function dial() {
  const c = S.climate, target = wantedTemp ?? c.target;
  const doing = { heating: "Heating", cooling: "Cooling", idle: "Idle", off: "Off", fan: "Fan on" };
  return `<div class="temp">
    ${target != null ? '<button class="btn square" data-do="temp" data-n="-1" aria-label="Cooler">−</button>' : ""}
    <div class="grow"><strong>${c.current != null ? degrees(c.current) : MODE[c.mode] || esc(c.mode)}</strong>${c.current != null ? " inside" : ""}
    <div class="muted">${[target != null ? `<b>Set to ${degrees(target)}</b>` : c.low != null ? `<b>Set to ${degrees(c.low)}–${degrees(c.high)}</b>` : "", doing[c.action]].filter(Boolean).join(" · ")}</div></div>
    ${target != null ? '<button class="btn square" data-do="temp" data-n="1" aria-label="Warmer">+</button>' : ""}</div>`;
}

// ---- electricity ------------------------------------------------------------
const use = { show: "day", bar: null, got: {}, error: "" };
const kwhSays = (n) => n == null ? "–" : `${n < 10 ? n.toFixed(2) : n < 100 ? n.toFixed(1) : Math.round(n)} kWh`;
const wattsSay = (w) => w == null ? "–" : Math.round(w).toLocaleString("en-US");
function showWatts() {  // on its own, so the page isn't redrawn every few seconds
  const el = $("#watts");
  if (el) el.textContent = wattsSay(S.power);
}
async function loadUse() {
  if (!S?.has_energy) return;
  const show = use.show;
  try { use.got[show] = await api("GET", `api/energy?show=${show}`); use.error = ""; } catch (e) { use.error = e.message; }
  if (tab === "House") draw();
}
const hourSays = (h) => `${h % 12 || 12} ${h % 24 < 12 ? "AM" : "PM"}`;
function barSays(b, days) {
  if (days) return b.at.slice(0, 10) === S.today ? "Today so far" : fmt(b.at, { weekday: "long", month: "short", day: "numeric" });
  const h = +b.at.slice(11, 13);
  return b.now ? `Since ${hourSays(h)}` : `${hourSays(h)} to ${hourSays(h + 1)}`;
}
function topOf(most) {  // a round number at or above the tallest bar, that also halves neatly
  const ten = 10 ** Math.floor(Math.log10(most));
  return [1, 1.5, 2, 3, 4, 5, 6, 8, 10].find((n) => n * ten >= most * 0.999) * ten;
}
function electricity() {
  if (!S.has_power && !S.has_energy) return "";
  const now = S.has_power ? `<div class="watts"><strong id="watts">${wattsSay(S.power)}</strong> watts<small>${S.power == null ? "The power sensor is offline" : "Right now"}</small></div>` : "";
  if (!S.has_energy) return `<section class="power"><h2>Electricity</h2><div class="powercard">${now}</div></section>`;
  const got = use.got[use.show], days = use.show !== "day";
  const pick = `<div class="seg" role="group" aria-label="How far back">${[["day", "Today"], ["week", "7 days"], ["month", "30 days"]].map(([k, says]) => `<button data-do="use" data-show="${k}" aria-pressed="${k === use.show}">${says}</button>`).join("")}</div>`;
  let sums = "", graph = `<p class="muted">${use.error ? esc(use.error) : "Loading…"}</p>`;
  if (got) {
    const money = (n) => n == null ? "" : new Intl.NumberFormat("en-US", { style: "currency", currency: got.currency }).format(n);
    const bar = got.bars[use.bar], some = got.bars.filter((b) => b.kwh != null);
    const name = bar ? barSays(bar, days) : { day: "Today so far", week: "Last 7 days", month: "Last 30 days" }[use.show], shown = bar || got;
    sums = `<div class="sums" role="status"><small>${name}</small><b>${shown.kwh == null ? "Nothing recorded" : kwhSays(shown.kwh)}</b>${shown.cost != null ? `<b>${money(shown.cost)}</b>` : ""}</div>`;
    if (some.length) {
      const top = topOf(Math.max(...some.map((b) => b.kwh), 0.01)), n = got.bars.length;
      const under = (b, i) => days ? n === 7 ? fmt(b.at, { weekday: "short" }) : (n - 1 - i) % 7 ? "" : fmt(b.at, { month: "short", day: "numeric" })
        : i % 6 ? "" : hourSays(+b.at.slice(11, 13));
      graph = `<div class="graph ${n === 7 ? "week" : ""}"><div class="scale" aria-hidden="true">${[1, 0.5, 0].map((k) => `<span style="bottom:${k * 100}%">${+(top * k).toPrecision(3)}${k === 1 ? " kWh" : ""}</span>`).join("")}</div>
        <div class="plot">${got.bars.map((b, i) => `<button data-do="usebar" data-n="${i}" ${b.kwh == null ? "disabled" : ""} aria-pressed="${i === use.bar}" aria-label="${barSays(b, days)}, ${kwhSays(b.kwh)}${b.cost != null ? `, ${money(b.cost)}` : ""}">${b.kwh ? `<i style="height:${(b.kwh / top * 100).toFixed(1)}%">${n === 7 ? `<em>${b.kwh < 10 ? b.kwh.toFixed(1) : Math.round(b.kwh)}</em>` : ""}</i>` : ""}<span>${under(b, i)}</span></button>`).join("")}</div></div>`;
    } else graph = '<p class="muted">Nothing recorded for this time yet.</p>';
    if (use.error) graph += `<p class="muted">Couldn't update the graph. ${esc(use.error)}</p>`;
  }
  return `<section class="power"><h2>Electricity</h2><div class="powercard"><div class="about">${now}${sums}</div><div class="grow">${pick}${graph}</div></div></section>`;
}

// Today on the wall: the day, the chores and the house on one screen, with nothing to scroll.
function board() {
  const soon = loaded.soon, today = onDay(soon?.events, S.today), next = upcoming(today);
  const days = soon ? [...Array(8)].map((_, i) => addDays(S.today, i)).map((d) => [d, d !== S.today ? onDay(soon.events, d)
    : today.filter((e) => e !== next && (e.all_day || minutesTo(e.end) > 0))]).filter(([, e]) => e.length) : [];
  const due = S.upkeep.jobs.filter((j) => j.due && daysTo(j.due) <= 7), b = S.doorbell, c = S.climate;
  const more = (to) => `<button class="more" data-do="tab" data-tab="${to}" hidden></button>`;
  const temps = S.temperatures.filter((t) => t.state != null);
  const chores = S.kids.length ? `<h2>Chores</h2><div class="kids">${S.kids.map((k) => `<div class="kidcol"><button class="kidtop" data-do="tab" data-tab="Chores">${kidHead(k)}</button>
      <div data-fit>${k.chores.map(choreRow).join("") || '<p class="muted">No chores set up</p>'}</div>${more("Chores")}</div>`).join("")}</div>` : "";
  const jobs = due.length ? `<h2 class="gap">Upkeep this week</h2>${due.slice(0, 2).map(jobRow).join("")}${due.length > 2 ? `<button class="more" data-do="tab" data-tab="Upkeep">${due.length - 2} more ›</button>` : ""}` : "";
  const house = `${c ? c.mode ? dial() : '<p class="warn">The thermostat is offline.</p>' : ""}
      ${temps.length ? `<button class="temps" data-do="tab" data-tab="House">${temps.slice(0, 3).map((t) => `<span>${esc(t.name)}<b>${degrees(t.state)}</b></span>`).join("")}</button>` : ""}
      ${S.lights.length ? `<div class="lights">${S.lights.slice(0, 4).map(lightRow).join("")}</div>` : ""}${S.lights.length > 4 ? `<button class="more" data-do="tab" data-tab="House">${S.lights.length - 4} more ›</button>` : ""}
      ${b ? `<button class="row" data-do="watch" ${b.online ? "" : "disabled"}><span class="grow"><b>Front door</b><small>${!b.online ? "Offline" : b.rang ? `Last ring: ${rangAt(b.rang)}` : "Nobody has rung yet"}</small></span><b>Watch ›</b></button>` : ""}
      ${S.internet === "off" ? '<p class="warn">Internet is down.</p>' : ""}`;
  return `${band()}<div class="board">
    <section><h2 class="sr">Coming up</h2>${soon ? nextUp(today) : ""}${problems(soon)}<div data-fit>${soon ? days.map(([d, e]) => `<h3>${dayName(d)}</h3>${e.map((x) => slotRow(x, d)).join("")}`).join("") || (soon.error ? "" : '<p class="muted">Nothing planned in the next 8 days.</p>') : '<p class="muted">Loading…</p>'}</div>${more("Calendar")}</section>
    ${chores || jobs ? `<section>${chores}${jobs}</section>` : ""}
    <section><h2>${mealsTitle()}</h2>${mealsView()}${house.trim() ? `<h2 class="gap">House</h2>${house}` : ""}</section></div>`;
}

const VIEWS = {
  Today() {
    if (wall) return board();
    const days = [...Array(8)].map((_, i) => addDays(S.today, i));
    const soon = loaded.soon;
    const list = days.map((d) => [d, onDay(soon?.events, d)]).filter(([d, e]) => e.length || d === S.today);
    const kids = S.kids.map((k) => {
      const left = k.chores.filter((c) => !c.done);
      return `<button class="row" data-do="tab" data-tab="Chores"><span class="grow">${kidHead(k)}<small>${left.length ? `${left.length} left: ${esc(left.map((c) => c.name).join(", "))}` : k.chores.length ? "All done!" : "No chores set up"}</small></span></button>`;
    }).join("");
    const next = soon ? nextUp(onDay(soon.events, S.today)) : "";
    const due = S.upkeep.jobs.filter((j) => j.due && daysTo(j.due) <= 7), jobs = due.length ? `<h2 class="gap">Upkeep this week</h2>${due.slice(0, 5).map(jobRow).join("")}${due.length > 5 ? `<button class="row" data-do="tab" data-tab="Upkeep"><b>${due.length - 5} more ›</b></button>` : ""}` : "";
    return `${band()}
    <div class="cols two three">
      <section>${next}<h2>Coming up</h2>${problems(soon)}
        ${soon ? list.map(([d, e]) => `<h3>${dayName(d)}</h3>${e.map(eventRow).join("") || '<p class="muted">Nothing planned.</p>'}`).join("") : '<p class="muted">Loading…</p>'}</section>
      ${S.kids.length || jobs ? `<section>${S.kids.length ? `<h2>Chores left today</h2>${kids}` : ""}${jobs}</section>` : ""}
      <section><h2>${mealsTitle()}</h2>${mealsView()}${houseLine()}</section>
    </div>`;
  },

  Calendar() {
    const first = monthStart(), data = loaded.month?.key === first ? loaded.month : null;
    const weeks = Math.ceil((D(month + "-01").getUTCDay() + new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).getUTCDate()) / 7);
    // How many titles a day has room for: the wall's grid fills the screen, elsewhere two.
    const lines = wall ? Math.max(1, Math.floor(((innerHeight / zoom - 192) / weeks - 34) / 20)) : 2;
    const room = (ev) => !wall || ev.length <= lines ? lines : lines - 1;  // the wall keeps a line for "+2 more"
    let cells = "";
    for (let i = 0; i < weeks * 7; i++) {
      const d = addDays(first, i), todo = jobsOn(d), ev = [...todo.map((j) => ({ title: j.title, people: [UPKEEP] })), ...onDay(data?.events, d)];
      const names = [...new Set(ev.flatMap((e) => e.people))].filter((p) => !hidden.has(p));
      const only = ev.length - todo.length;
      cells += `<button data-do="day" data-day="${d}" class="${d.slice(0, 7) === month ? "" : "out"} ${d === S.today ? "now" : ""} ${d === day ? "sel" : ""}"
        aria-label="${longDay(d)}, ${plural(only, "event")}${todo.length ? `, ${plural(todo.length, "job")} due` : ""}" ${d === day ? 'aria-current="date"' : ""}>${+d.slice(8)}
        <span class="pips">${names.map((p) => `<i style="--c:${esc(colorOf(p))}"></i>`).join("")}</span>
        ${ev.slice(0, room(ev)).map((e) => `<em style="--c:${esc(colorOf(e.people[0]))}">${esc(e.title)}</em>`).join("")}${ev.length > room(ev) ? `<em style="--c:transparent">+${ev.length - room(ev)} more</em>` : ""}</button>`;
    }
    const chosen = onDay(data?.events, day);
    return `<header><h1>${fmt(month + "-01", { month: "long", year: "numeric" })}</h1>
        <button class="btn" data-do="month" data-n="-1" aria-label="Previous month">‹</button>
        <button class="btn" data-do="today">Today</button>
        <button class="btn" data-do="month" data-n="1" aria-label="Next month">›</button></header>
      ${problems(data)}
      <div class="chips">${people().map((p) => `<button class="chip" data-do="person" data-name="${esc(p.name)}" aria-pressed="${!hidden.has(p.name)}">${dot(p.name)}${esc(p.name)}</button>`).join("")}${S.upkeep.jobs.length ? `<button class="chip" data-do="person" data-name="${UPKEEP}" aria-pressed="${!hidden.has(UPKEEP)}"><span class="dot" style="--c:${UPKEEP_COLOR}" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="${TABS.Upkeep}"/></svg></span>${UPKEEP}</button>` : ""}</div>
      <div class="cols calw"><div class="cal">${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((x) => `<span>${x}</span>`).join("")}${cells}</div>
      <section><h2>${longDay(day)}</h2><div class="daylist">${jobsOn(day).map(jobRow).join("")}${data ? chosen.map(eventRow).join("") || (jobsOn(day).length ? "" : '<p class="muted">Nothing planned.</p>') : '<p class="muted">Loading…</p>'}</div>
        <div class="btns">${S.calendars.some((c) => c.features & 1) ? '<button class="btn go wide" data-do="add">Add event</button><button class="btn" data-do="importpdf">Import PDF</button>' : ""}<button class="btn" data-do="jobadd" data-day="${day}">Add job</button></div></section></div>`;
  },

  Chores() {
    if (!S.kids.length) return `<header><h1>Chores</h1></header><p>Add your kids on the app's Configuration tab to see chores here.</p>`;
    const claims = S.claims.map((c) => `<div class="row"><span class="grow"><b>${esc(c.name)}</b><small>${esc(c.note)}</small></span><button class="btn" data-do="handed" data-uid="${esc(c.uid)}">Handed out</button></div>`).join("");
    return `<header><h1>Chores</h1><button class="btn ${S.parent ? "go" : ""}" data-do="${S.parent ? "lock" : "unlock"}">${S.parent ? "Lock" : "Grown-ups"}</button></header>
      ${S.parent ? `<section style="margin-bottom:22px"><h2>Unlocked for grown-ups</h2>
        <div class="row"><span class="grow">Untick chores, spend stars, or give extra ones.</span><button class="btn" data-do="bonus">Bonus stars</button></div>
        ${claims ? `<h3>To hand out</h3>${claims}` : ""}</section>` : ""}
      <div class="cols two">${S.kids.map((k) => { const p = progress(k); return `<section>${kidHead(k)}
        <p class="muted">${p.points ? `${p.done} of ${p.total} stars today` : `${k.chores.filter((c) => c.done).length} of ${k.chores.length} done`} · ${k.streak}-day streak</p>
        ${k.chores.map(choreRow).join("")}
        ${S.rewards.length ? "<h3>Rewards</h3>" : ""}${S.rewards.map((r, i) => {
          const short = r.stars - k.stars;
          return `<div class="row"><span class="grow"><b>${esc(r.name)}</b><small>${short > 0 ? `${short} more to go` : S.parent ? "Ready" : "Ready. Ask a grown-up"}</small></span>
            ${short <= 0 && S.parent ? `<button class="btn go" data-do="redeem" data-kid="${esc(k.id)}" data-i="${i}">Spend ${r.stars} ★</button>` : `<span class="pts ${short > 0 ? "dim" : ""}">${r.stars} ★</span>`}</div>`;
        }).join("")}</section>`; }).join("")}</div>`;
  },

  Upkeep() {
    const { jobs, phones } = S.upkeep, open = jobs.filter((j) => j.due), n = (j) => daysTo(j.due);
    const once = jobs.filter((j) => !j.due).sort((a, b) => b.done.at(-1).localeCompare(a.done.at(-1))).slice(0, 10);
    const part = (title, list) => list.length ? `<h2 class="gap">${title}</h2>${list.map(jobRow).join("")}` : "";
    const late = open.filter((j) => n(j) < 0), now = open.filter((j) => n(j) >= 0 && n(j) <= 30), later = open.filter((j) => n(j) > 30);
    return `<header><h1>Upkeep</h1></header>
      <div class="btns tools"><button class="btn ${jobs.length ? "go" : ""}" data-do="jobadd">Add a job</button><button class="btn ${jobs.length ? "" : "go"}" data-do="ideas">Pick from ideas</button><button class="btn" data-do="remind">Reminders: ${phones.length ? plural(phones.length, "phone") : "off"}</button></div>
      ${jobs.length ? `<div class="cols two"><section>${part("Overdue", late)}${part("Next 30 days", now) || (late.length ? "" : '<p class="muted">Nothing due in the next 30 days.</p>')}</section>
        <section>${part("Later", later)}${part("Finished", once)}</section></div>`
      : '<p>Keep track of filters, softener salt, gutters and anything else that comes back. Each job shows on the calendar on the day it should be finished, and moves to its next date when you mark it done.</p>'}`;
  },

  House() {
    const c = S.climate;
    const thermostat = !c ? "" : !c.mode ? '<h2>Thermostat</h2><p class="warn">The thermostat is offline.</p>' : `<h2>Thermostat</h2>${dial()}
        <div class="btns">${c.modes.filter((m) => m !== "fan_only" && m !== "dry").map((m) => `<button class="btn" data-do="mode" data-mode="${esc(m)}" aria-pressed="${m === c.mode}">${MODE[m] || esc(m)}</button>`).join("")}</div>`;
    const temps = S.temperatures.length ? `<h3>Around the house</h3>${S.temperatures.map((t) => `<div class="row"><span class="grow">${esc(t.name)}</span><b>${t.state == null ? offline(t) : degrees(t.state)}</b></div>`).join("")}` : "";
    const b = S.doorbell;
    const bell = b ? `<h2>Front door</h2><button class="doorcard" data-do="watch">${b.picture ? `<img alt="Who rang last" width="1280" height="960" src="api/doorbell/ring?v=${b.picture}">` : ""}
      <span class="row"><span class="grow"><b>${b.rang ? `Last ring: ${rangAt(b.rang)}` : "Nobody has rung yet"}</b><small>${b.online ? "Tap to see the camera now" : "The doorbell is offline"}</small></span><span class="btn">Watch live</span></span></button>` : "";
    const cams = S.cameras.length && !wall ? `<button class="row" data-do="tab" data-tab="Cameras"><span class="grow"><b>Cameras</b><small>${esc(S.cameras.map((x) => x.name).join(", "))}</small></span><b>Open ›</b></button>` : "";
    const lights = S.lights.length || bell || cams ? `<section>${bell}${cams}${S.lights.length ? `<h2${bell || cams ? ' class="gap"' : ""}>Lights</h2>` : ""}${S.lights.map(lightRow).join("")}</section>` : "";
    const slides = `<h2 class="gap">Photos</h2><button class="row" data-do="tab" data-tab="Photos"><span class="grow"><b>Slideshow</b><small>${S.photos.count ? plural(S.photos.count, "photo") : "Add photos to show when nobody's using the panel"}</small></span><b>Open ›</b></button>`;
    const speakers = S.speakers.length ? `<h2>Speakers</h2>${S.speakers.map((s) => {
      const active = ["playing", "paused", "buffering"].includes(s.state);
      return `<div class="row"><span class="grow"><b>${esc(s.name)}</b><small>${s.state == null ? "Offline" : active ? esc(s.title || (s.state === "paused" ? "Paused" : "Playing")) : "Nothing playing"}</small></span>
        ${active ? `${s.volume != null ? `<button class="btn" data-do="volume" data-id="${esc(s.id)}" data-n="-0.1" aria-label="${esc(s.name)} quieter">−</button><b>${Math.round(s.volume * 100)}%</b><button class="btn" data-do="volume" data-id="${esc(s.id)}" data-n="0.1" aria-label="${esc(s.name)} louder">+</button>` : ""}
        <button class="btn" data-do="play" data-id="${esc(s.id)}">${s.state === "paused" ? "Play" : "Pause"}</button>` : ""}</div>`;
    }).join("")}` : "";
    return `<header><h1>House</h1><button class="btn" data-do="tab" data-tab="Plan">3D house</button>${S.internet ? `<span class="aside">Internet is ${S.internet === "on" ? "up" : "down"}</span>` : ""}</header>
      <div class="cols two three">${thermostat || temps ? `<section>${thermostat}${temps}</section>` : ""}${electricity()}${lights}<section>${speakers}${slides}</section></div>`;
  },

  Cameras() {
    return `<header><h1>Cameras</h1>${wall ? "" : '<button class="btn" data-do="tab" data-tab="House">‹ House</button>'}</header>
      ${S.cameras.length ? `<div class="cams">${S.cameras.map((c) => `<button class="doorcard ${c.wide ? "wide" : ""}" data-do="cam" data-id="${esc(c.id)}" ${c.online ? "" : "disabled"}><span class="shot"></span>
        <span class="row"><span class="grow"><b>${esc(c.name)}</b><small>${c.online ? "Getting a picture…" : "Offline"}</small></span></span></button>`).join("")}</div>`
      : "<p>No cameras yet. List them on this app's Configuration tab.</p>"}`;
  },

  Plan() {
    const back = '<button class="btn" data-do="tab" data-tab="House">‹ House</button>';
    if (!S.house.rev) return `<header><h1>3D house</h1>${back}</header><p>Add your house plan to see the rooms in 3D and switch things on from there.</p><div class="btns tools"><button class="btn go" data-do="planfile">Add house plan</button></div>`;
    if (plan.error) return `<header><h1>3D house</h1>${back}</header><p class="warn">${esc(plan.error)}</p>`;
    if (!plan.model) return `<header><h1>3D house</h1>${back}</header><p class="muted" role="status">Opening your house…</p><div id="stage"></div>`;
    return { air: airPage, comfort: comfortPage, lights: lightsPage }[plan.show]();
  },

  Photos() {
    const n = album.ids.length, ready = album.rev === S.photos.rev, tools = choosing && n;
    const no = { place: album.ids.filter((i) => lacks(i, "place")), taken: album.ids.filter((i) => lacks(i, "taken")) };
    if (only && !no[only].length) only = "";
    const tab3 = (k, says) => `<button data-do="onlyphotos" data-k="${k}" aria-pressed="${only === k}">${says}</button>`;
    const missing = no.place.length || no.taken.length;
    return `<header><h1>Photos</h1><button class="btn" data-do="tab" data-tab="House">‹ House</button></header>
      ${tools ? `<div class="btns tools choosing"><button class="btn" data-do="choose">Cancel</button><button class="btn danger" data-do="askremove"></button></div><p class="muted">Tap every photo you want to delete.</p>` : `<div class="btns tools"><button class="btn go" data-do="addphotos">Add photos</button>
        ${missing ? '<button class="btn" data-do="fillphotos">Fill in dates and towns</button>' : ""}
        ${n ? '<button class="btn" data-do="slideshow">Start slideshow</button><button class="btn" data-do="choose">Delete photos</button>' : ""}</div>
      ${sentSays ? `<div class="warn" role="status">${sentSays}</div>` : ""}
      <p class="muted">${n ? `${plural(n, "photo")}. Tap one to see it larger or delete it.` : ready ? "No photos yet. Open this page on your phone, tap Add photos, and pick as many as you like." : "Loading…"}
        ${S.idle_minutes ? `They show on tablets and other large screens after ${plural(S.idle_minutes, "minute")} without a touch.` : "To have them start by themselves, set the idle minutes on this app's Configuration tab."}
        ${sentSays || n && !missing ? "" : `The date and town show in the corner. ${LOCATION}, or the town is left out.`}</p>`}
      ${missing ? `<div class="seg lacking" role="group" aria-label="Which photos to show">${tab3("", `All ${n}`)}${no.place.length ? tab3("place", `No town ${no.place.length}`) : ""}${no.taken.length ? tab3("taken", `No date ${no.taken.length}`) : ""}</div>` : ""}
      <div class="tiles">${[...only ? no[only] : album.ids].reverse().map((id) => { const l = lacking(id); return `<button data-do="${tools ? "pickphoto" : "seephoto"}" data-id="${id}" aria-label="Photo, ${esc(caption(id) || `added ${new Date(+id.slice(0, 13)).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}`)}${l ? `, ${l.toLowerCase()}` : ""}"><img alt="" loading="lazy" width="240" height="240" src="api/photos/${id}?thumb=1">${l ? `<small>${l}</small>` : ""}</button>`; }).join("")}</div>`;
  },
};

// Dinner tonight on its own once it's picked, otherwise everything on the list: the days first, then the rest.
const tonight = () => meals?.recipes.find((r) => r.day === S.today);
const mealsTitle = () => tonight() || meals?.cooked ? "Dinner tonight" : "Want to cook";
const mealDay = (d) => d === S.today ? "Tonight" : d === addDays(S.today, 1) ? "Tomorrow" : fmt(d, { weekday: "long" });
const byDay = () => [...meals.recipes].sort((a, b) => (a.day || "9").localeCompare(b.day || "9"));
const mealRow = (r, day = true) => { const under = [day && r.day ? `<strong>${mealDay(r.day)}</strong>` : "", time(r).trim()].filter(Boolean).join(" · "); return `<button class="row" data-do="meal" data-id="${r.id}">${r.image ? `<img class="photo" alt="" width="56" height="56" src="api/meals/photo/${encodeURIComponent(r.image)}?thumb=1">` : ""}<span class="grow"><b>${esc(r.title)}</b>${under ? `<small>${under}</small>` : ""}</span></button>`; };
function mealsView() {
  if (!meals) return `<p class="muted">${esc(mealsError || "Loading…")}</p>`;
  const now = tonight(), plan = meals.recipes.length ? '<button class="btn" data-do="meals">Change</button>' : "";
  const rows = now ? `<div class="dinner">${mealRow(now, false)}${plan}</div>` : meals.cooked ? `<div class="dinner"><div class="row"><span class="grow"><b>${esc(meals.cooked)}</b><small>Cooked</small></span></div>${plan}</div>`
    : byDay().map((r) => mealRow(r)).join("");
  const some = meals.some.slice(0, wall ? 8 : 4);
  return `${mealsError ? `<p class="warn">${esc(mealsError)}</p>` : ""}<div data-fit>${rows || '<p class="muted">Nothing picked yet. Tap Want to cook on a recipe in Kitchen List.</p>'}</div><button class="more" data-do="meals" hidden></button>
    <${S.kitchen_panel ? 'button data-do="kitchen" data-page="list"' : "div"} class="row"><span class="grow"><b>${esc(meals.list_name)}</b><small>${meals.to_buy ? `${meals.to_buy} to buy: ${esc(some.join(", "))}${meals.to_buy > some.length ? "…" : ""}` : "Nothing to buy"}</small></span>${S.kitchen_panel ? "<b>Open ›</b>" : ""}</${S.kitchen_panel ? "button" : "div"}>`;
}

// Which photos are picked stays out of the page's HTML, so picking one doesn't rebuild every picture.
const picked = new Set();
let choosing = false, doomed = [];
function showPicked() {
  for (const i of picked) if (!album.ids.includes(i)) picked.delete(i);
  for (const b of document.querySelectorAll(".tiles button")) choosing && b.setAttribute("aria-pressed", picked.has(b.dataset.id));
  const b = $("[data-do=askremove]");
  if (b) { b.disabled = !picked.size; b.textContent = picked.size ? `Delete ${plural(picked.size, "photo")}` : "Delete"; }
}
// The date and place in a photo are lost when it's made smaller, so they're sent along with it: the part of the file that
// starts with "Exif", whatever kind of photo it is.
async function details(file) {
  try {
    const b = new Uint8Array(await file.arrayBuffer());
    for (let i = b.indexOf(69); i >= 0 && i < b.length - 14; i = b.indexOf(69, i + 1)) {
      if (b[i + 1] !== 120 || b[i + 2] !== 105 || b[i + 3] !== 102 || b[i + 4] || b[i + 5]) continue;
      const order = String.fromCharCode(...b.subarray(i + 6, i + 10));
      if (order === "II*\0" || order === "MM\0*") return b.slice(i, i + 65000);
    }
  } catch { /* the photo still goes, only without them */ }
  return new Uint8Array();
}
const LOCATION = "On an iPhone, tap <b>Options</b> in the photo picker first and turn on <b>Location</b>";
const lacks = (id, k) => !album.about[id]?.[k];
const lacking = (id) => lacks(id, "taken") ? lacks(id, "place") ? "No date or town" : "No date" : lacks(id, "place") ? "No town" : "";
let only = "";  // showing only the photos with no "place" or no date "taken"
// Phones hold photos far larger than a wall tablet needs, so make them smaller before sending. This also turns HEIC into JPEG.
async function copy(img, long, quality) {
  const k = Math.min(1, long / Math.max(img.naturalWidth, img.naturalHeight));
  const c = Object.assign(document.createElement("canvas"), { width: Math.round(img.naturalWidth * k), height: Math.round(img.naturalHeight * k) });
  const pen = c.getContext("2d");
  pen.imageSmoothingQuality = "high";
  pen.drawImage(img, 0, 0, c.width, c.height);
  const out = await new Promise((r) => c.toBlob(r, "image/jpeg", quality));
  c.width = c.height = 0;  // iPhones are slow to free this otherwise
  return out;
}
async function sendPhoto(photo, more, fill) {
  const headers = { "Content-Type": "application/octet-stream", "X-Details": String(more.length), ...(fill ? { "X-Only": "fill" } : {}) };
  const r = await fetch("api/photos", { method: "POST", headers, body: new Blob([photo, more]) });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(typeof out.detail === "string" ? out.detail : "Home Assistant didn't accept it.");
  return out;
}
// Most of the time goes into sending, so a very small copy goes first: that's enough to tell whether the slideshow has the photo.
async function onePhoto(file, fill) {
  const more = await details(file);
  if (fill && !more.length) return { did: "blank" };
  const url = URL.createObjectURL(file), img = new Image();
  try {
    img.src = url;
    const opened = await img.decode().then(() => true, () => false);
    const small = opened && album.ids.length ? await copy(img, 512, 0.85) : null;
    if (small) {
      const out = await sendPhoto(small, more, true);
      if (out.did !== "unknown") return out;
    }
    return await sendPhoto(opened && await copy(img, 2048, 0.88) || file, more, fill);
  } finally { URL.revokeObjectURL(url); img.src = ""; }
}
let sending = false, fillOnly = false, sentSays = "";
async function addPhotos(files, fill = false) {
  if (sending || !files.length) return;
  sending = true; sentSays = "";
  const n = { new: 0, filled: 0, had: 0, unknown: 0, blank: 0, failed: 0, townless: 0 };
  let next = 0, done = 0, why = "";
  const say = () => toast(`${fill ? "Checked" : "Sent"} ${done} of ${files.length}. Keep this open.`, true);
  const lane = async () => {
    while (next < files.length) {
      const f = files[next++];
      try {
        const out = await onePhoto(f, fill);
        n[out.did]++;
        if (["new", "filled", "had"].includes(out.did) && !out.place) n.townless++;
      } catch (e) {
        n.failed++;
        why = e instanceof TypeError ? "The connection dropped." : e.message;
      }
      done++; say();
    }
  };
  say();
  await Promise.all([lane(), lane()]);  // two at a time: more would fill an older phone's memory
  sending = false;
  toast(n.new ? `Added ${plural(n.new, "photo")}` : "Done");
  sentSays = [n.new || !fill && !n.filled && !n.had && !n.failed ? `<b>Added ${plural(n.new, "photo")}.</b>` : "", n.filled ? `<b>Filled in ${plural(n.filled, "photo")}.</b>` : "",
    n.had ? `${n.had} already there, with nothing new to fill in.` : "", n.blank ? `${n.blank} had no date or location in ${n.blank === 1 ? "it" : "them"}.` : "",
    n.unknown ? `${n.unknown} ${n.unknown === 1 ? "isn't" : "aren't"} in the slideshow, so nothing was done with ${n.unknown === 1 ? "it" : "them"}.` : "",
    n.townless ? `<b>${n.townless} came without a location</b>, so ${n.townless === 1 ? "it has" : "they have"} no town. ${LOCATION}, then pick ${n.townless === 1 ? "it" : "them"} again. A photo saved without a location stays without a town.` : "",
    n.failed ? `${n.failed} didn't go. ${esc(why)}` : ""].filter(Boolean).join(" ");
  draw();
  refresh(false);
}
$("#pick").addEventListener("change", (e) => { const files = [...e.target.files]; e.target.value = ""; addPhotos(files, fillOnly); });

let lastHtml = "";
function draw() {
  if (!S) {
    if (!online) $("#view").innerHTML = '<p class="warn">Can\'t reach Home Assistant. Trying again…</p>';
    return;
  }
  shownEvents = [];
  const notice = !online || !S.connected ? '<p class="warn">Reconnecting to Home Assistant. What you see may be out of date.</p>'
    : !S.configured ? '<p class="warn">Almost there. Add your calendars, kids and devices on this app\'s Configuration tab, then restart it.</p>' : "";
  const html = notice + VIEWS[tab]();
  if (html !== lastHtml) {
    // Keep the keyboard focus where it was when the screen refreshes itself.
    const f = document.activeElement?.closest?.("#view [data-do]"), key = f && JSON.stringify(f.dataset);
    $("#view").innerHTML = lastHtml = html;
    if (key) [...document.querySelectorAll("#view [data-do]")].find((b) => JSON.stringify(b.dataset) === key)?.focus({ preventScroll: true });
    fit();
  }
  if (tab === "Photos") {
    showPicked();
    if (album.rev !== S.photos.rev && !sending) loadAlbum().then(() => { if (album.rev === S.photos.rev) draw(); }, (e) => toast(e.message));
  }
  watchTiles();
  drawKeys();
  if (tab === "Plan") drawPlan();
  const cams = wall && S.cameras.length, at = tab === "Photos" || tab === "Plan" || (tab === "Cameras" && !cams) ? "House" : tab, key = `${at}${cams ? "+" : ""}`;
  if ($("#nav").dataset.tab !== key) {
    $("#nav").dataset.tab = key;
    $("#nav").innerHTML = Object.entries(TABS).filter(([t]) => t !== "Cameras" || cams).map(([t, d]) => `<button data-do="tab" data-tab="${t}" ${t === at ? 'aria-current="page"' : ""}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>${t}</button>`).join("");
  }
}

// ---- sheets -----------------------------------------------------------------
const sheet = $("#sheet");
function open(html, small = false) {
  sheet.innerHTML = html;
  sheet.className = small ? "small" : "";
  sheet.setAttribute("aria-label", $("h1", sheet)?.textContent || "");
  if (!sheet.open) sheet.showModal();
  // A long form on the wall shrinks a little when that brings its last button into view.
  sheet.style.removeProperty("--z");
  const k = sheet.clientHeight / sheet.scrollHeight;
  if (wall && k < 1) sheet.style.setProperty("--z", zoom * Math.max(k * 0.99, 0.7));
}
sheet.addEventListener("click", (e) => { if (e.target === sheet && !$("form", sheet)) sheet.close(); });

let pin = "", afterPin = null;
function pinSheet(then) {
  pin = ""; afterPin = then || null;
  open(`<h1>Grown-up PIN</h1><div class="pin" aria-live="polite"></div><p class="error" hidden></p>
    <div class="pad">${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<button class="btn" data-do="key" data-k="${n}">${n}</button>`).join("")}
    <button class="btn word" data-do="key" data-k="back">Erase</button><button class="btn" data-do="key" data-k="0">0</button><button class="btn go word" data-do="key" data-k="ok">Unlock</button></div>
    <div class="btns"><button class="btn" data-do="close">Cancel</button></div>`, true);
}
async function pinKey(k) {
  const err = $(".error", sheet);
  if (k === "back") pin = pin.slice(0, -1);
  else if (k !== "ok") pin = (pin + k).slice(0, 8);
  else if (pin) {
    const tried = pin; pin = "";
    try {
      await api("POST", "api/parent/unlock", { pin: tried });
      sheet.close();
      const then = afterPin; afterPin = null;
      await refresh();
      if (then) then();
    } catch (e) { err.textContent = e.message; err.hidden = false; }
  }
  const box = $(".pin", sheet);
  if (box) { box.textContent = "●".repeat(pin.length); if (pin) err.hidden = true; }
}

let editing = null;
function eventForm(e) {
  editing = e || null;
  const mine = new Set(e ? e.copies.map((c) => c.calendar) : []);
  const cals = S.calendars.filter((c) => mine.has(c.id) || c.features & 1);
  const from = e ? e.start.slice(0, 10) : day;
  open(`<form><h1>${e ? "Change event" : "Add event"}</h1>
    <label>What<input name="title" required maxlength="200" value="${esc(e?.title)}" autocomplete="off"></label>
    <fieldset class="pick"><legend>Who</legend><div class="chips">${cals.map((c) => `<button type="button" class="chip" data-do="who" data-id="${esc(c.id)}" aria-pressed="${mine.has(c.id)}">${dot(c.name)}${esc(cals.filter((x) => x.name === c.name).length > 1 ? c.id.split(".")[1].replace(/_/g, " ") : c.name)}</button>`).join("")}</div></fieldset>
    <label class="check"><input type="checkbox" name="all_day" ${e?.all_day ? "checked" : ""}>All day</label>
    <label>Day<input type="date" name="day" required value="${from}"></label>
    <label data-all-day>Last day<input type="date" name="last_day" value="${e ? lastDay(e) : from}"></label>
    <div class="pair" data-timed><label>Starts<input type="time" name="start" value="${e && !e.all_day ? e.start.slice(11, 16) : "17:00"}"></label>
    <label>Ends<input type="time" name="end" value="${e && !e.all_day ? e.end.slice(11, 16) : "18:00"}"></label></div>
    ${e ? "" : `<label>Repeat<select name="repeat">${Object.entries(REPEATS).map(([v, t]) => `<option value="${v}">${t}</option>`).join("")}</select></label>`}
    <label>Where<input name="location" maxlength="300" value="${esc(e?.location)}" autocomplete="off"></label>
    <label>Notes<textarea name="notes" rows="2" maxlength="2000">${esc(e?.notes)}</textarea></label>
    <p class="error" hidden></p>
    <div class="btns"><button type="button" class="btn" data-do="close">Cancel</button><button class="btn go">${e ? "Save" : "Add event"}</button></div></form>`);
  const f = $("form", sheet);
  const sync = () => {
    $("[data-all-day]", f).hidden = !f.all_day.checked;
    $("[data-timed]", f).hidden = f.all_day.checked;
    if (f.last_day.value < f.day.value) f.last_day.value = f.day.value;
  };
  f.addEventListener("change", sync);
  sync();
  f.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const err = $(".error", f), allDay = f.all_day.checked, save = $(".go", f);
    const say = (t) => { err.textContent = t; err.hidden = false; err.scrollIntoView({ block: "nearest" }); };
    const calendars = [...f.querySelectorAll('[data-do=who][aria-pressed=true]')].map((b) => b.dataset.id);
    if (!calendars.length) return say("Pick who it's for.");
    if (!allDay && !f.start.value) return say("Pick a start time.");
    const event = { title: f.title.value, calendars, day: f.day.value, location: f.location.value, notes: f.notes.value,
      ...(allDay ? { last_day: f.last_day.value || null } : { start: f.start.value, end: f.end.value || null }),
      repeat: f.repeat?.value || "" };
    save.disabled = true;
    try {
      if (e) await api("POST", "api/events/edit", { copies: e.copies.map(({ calendar, uid, recurrence_id }) => ({ calendar, uid, recurrence_id })), event });
      else await api("POST", "api/events", event);
      day = f.day.value; month = day.slice(0, 7);
      sheet.close();
      toast(e ? "Saved" : "Added");
      refresh();
    } catch (x) { say(x.message); save.disabled = false; }
  });
}

// ---- a calendar from a PDF: read it, check it, then add it
let draft = null;  // {file, id, who, months, notes, pages, events: [{day, title, notes, start, end, lines, on}]}
async function readPdf(file, month = "") {
  const who = draft?.file === file ? draft.who : new Set();
  open(`<h1>Import a PDF</h1><p role="status">Reading ${esc(file.name)}…</p>`);
  try {
    if (file.size > 25 * 1024 * 1024) throw new Error("That PDF is over 25 MB.");
    const r = await fetch(`api/events/read-pdf?name=${encodeURIComponent(file.name)}${month ? `&month=${month}` : ""}`, { method: "POST", headers: { "Content-Type": "application/pdf" }, body: file });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(typeof out.detail === "string" ? out.detail : "I couldn't read that PDF.");
    draft = { ...out, file, who, id: `pdf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, events: out.events.map((e) => ({ ...e, on: true })) };
    if (sheet.open) draftSheet();
  } catch (e) {
    draft = { file, who, events: [], months: [] };
    if (sheet.open) open(`<h1>Import a PDF</h1><p class="error">${esc(e instanceof TypeError ? "Can't reach Home Assistant. Check your connection." : e.message)}</p>
      <label>Month in the PDF<input type="month" id="pdf-month" value="${month || S.today.slice(0, 7)}"></label>
      <div class="btns"><button class="btn" data-do="close">Cancel</button><button class="btn" data-do="importpdf">Pick another PDF</button><button class="btn go" data-do="pdfagain">Try again</button></div>`);
  }
}
const canAdd = () => S.calendars.filter((c) => c.features & 1);
function draftSheet() {
  const cals = canAdd(), d = draft;
  const month = d.months.map((m) => fmt(m + "-01", { month: "long", year: "numeric" })).join(", ");
  open(`<div class="draft"><h1>${month || "Import a PDF"}</h1><p>Found ${plural(d.events.length, "event")}. Check them before adding. Words inside pictures can't be read, so compare with the PDF.</p>
    ${d.notes.map((n) => `<p class="warn">${esc(n)}</p>`).join("")}
    <fieldset class="pick"><legend>Whose calendar</legend><div class="chips">${cals.map((c) => `<button type="button" class="chip" data-do="pdfwho" data-id="${esc(c.id)}" aria-pressed="${d.who.has(c.id)}">${dot(c.name)}${esc(cals.filter((x) => x.name === c.name).length > 1 ? c.id.split(".")[1].replace(/_/g, " ") : c.name)}</button>`).join("")}</div></fieldset>
    <details><summary>See the PDF</summary>${d.pages.map((p, i) => `<img alt="Page ${i + 1} of the PDF" src="${p}">`).join("")}</details>
    ${d.events.map((e, i) => `<div class="found"><input type="checkbox" data-i="${i}" ${e.on ? "checked" : ""} aria-label="Add ${esc(e.title)}, ${longDay(e.day)}">
      <div class="grow"><small>${fmt(e.day, { weekday: "short", month: "short", day: "numeric" })}${e.last_day ? ` to ${fmt(e.last_day, { month: "short", day: "numeric" })}` : ""} · ${e.start ? clock(`${e.day}T${e.start}`) + (e.end ? ` to ${clock(`${e.day}T${e.end}`)}` : "") : "All day"}</small>
      <textarea data-title="${i}" maxlength="200" rows="${Math.ceil(e.title.length / 24)}" aria-label="Name">${esc(e.title)}</textarea>${e.notes ? `<small>${esc(e.notes)}</small>` : ""}</div>
      ${e.lines.length > 1 ? `<button class="btn" data-do="pdfsplit" data-i="${i}" aria-label="Split ${esc(e.title)} into ${e.lines.length} events">Split</button>` : ""}</div>`).join("")}
    <p class="error" hidden></p>
    <div class="btns foot"><button class="btn" data-do="close">Cancel</button><button class="btn go" data-do="pdfadd"></button></div></div>`);
  countDraft();
}
function countDraft() {
  const n = draft.events.filter((e) => e.on).length, b = $("[data-do=pdfadd]", sheet);
  b.textContent = `Add ${plural(n, "event")}`; b.disabled = !n;
}
sheet.addEventListener("input", (e) => {
  const t = e.target;
  if (!t.closest?.(".draft")) return;
  if (t.dataset.title) draft.events[+t.dataset.title].title = t.value.replace(/\s+/g, " ");
  else if (t.dataset.i) { draft.events[+t.dataset.i].on = t.checked; countDraft(); }
});
async function addDraft() {
  const d = draft, err = $(".error", sheet), chosen = d.events.filter((e) => e.on), who = [...d.who];
  const say = (t) => { err.textContent = t; err.hidden = false; err.scrollIntoView({ block: "nearest" }); };
  if (!who.length) return say("Pick whose calendar they go on.");
  if (chosen.some((e) => !e.title.trim())) return say("One of the ticked events has no name.");
  const names = [...new Set(who.map((id) => S.calendars.find((c) => c.id === id)?.name))].join(" and ");
  let added = 0, skipped = 0;
  for (const x of sheet.querySelectorAll("button, input, textarea")) x.disabled = true;
  try {
    for (let i = 0; i < chosen.length; i += 5) {
      $("[data-do=pdfadd]", sheet).textContent = `Adding ${Math.min(i + 5, chosen.length)} of ${chosen.length}…`;
      const out = await api("POST", "api/events/import", { id: d.id, calendars: who, events: chosen.slice(i, i + 5).map(({ day, last_day, title, notes, start, end }) => ({ day, last_day, title, notes, start, end })) });
      added += out.added; skipped += out.skipped;
    }
  } catch (e) {
    for (const x of sheet.querySelectorAll("button, input, textarea")) x.disabled = false;
    countDraft();
    return say(`${e.message} ${added ? `${plural(added, "event")} went on before that. ` : ""}Choose Add to carry on; nothing is added twice.`);
  }
  day = chosen[0].day; month = day.slice(0, 7);
  open(`<h1>${added ? `Added ${plural(added, "event")}` : "Nothing new to add"}</h1><p>${added ? `They're on ${esc(names)}'s calendar.` : ""} ${skipped ? `${skipped} ${skipped === 1 ? "was" : "were"} already there.` : ""}</p>
    <div class="btns">${added && who.every((id) => S.calendars.find((c) => c.id === id)?.features & 2) ? '<button class="btn danger" data-do="pdfundo">Undo</button>' : ""}<button class="btn go" data-do="close">Done</button></div>`, true);
  refresh();
}
$("#pdf").addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) readPdf(f); });

function eventSheet(e) {
  const can = (bit) => e.copies.every((c) => c.uid && (S.calendars.find((x) => x.id === c.calendar)?.features & bit));
  const repeats = e.copies.some((c) => c.repeats);
  // Changing a days-long timed event would lose its last day, so the form handles same-day ones only.
  const sameDay = e.all_day || addDays(e.start, 1) >= e.end.slice(0, 10) && lastDay(e) === e.start.slice(0, 10) || e.end.slice(11) < e.start.slice(11) && e.end.slice(0, 10) === addDays(e.start, 1);
  editing = e;
  open(`<h1>${esc(e.title)}</h1><p><b>${longDay(e.start)}</b><br>${esc(when(e))}</p>
    <div class="chips">${e.people.map((p) => `<span class="chip">${dot(p)}${esc(p)}</span>`).join("")}</div>
    ${e.location ? `<p>${esc(e.location)}</p>` : ""}${e.notes ? `<p style="white-space:pre-wrap">${esc(e.notes)}</p>` : ""}
    ${repeats ? '<p class="muted">This event repeats.</p>' : ""}
    ${can(2) || can(4) ? "" : '<p class="muted">This calendar can only be changed where it came from.</p>'}
    <div class="btns">${can(2) ? '<button class="btn danger" data-do="askdelete">Delete</button>' : ""}
    ${can(4) && !repeats && sameDay ? '<button class="btn" data-do="edit">Change</button>' : ""}<button class="btn" data-do="close">Close</button></div>`);
}
function deleteSheet(e) {
  const repeats = e.copies.some((c) => c.recurrence_id);
  open(`<h1>Delete ${esc(e.title)}?</h1><p>${longDay(e.start)}${e.people.length > 1 ? `. It comes off ${esc(e.people.join(", "))}'s calendars` : ""}. This can't be undone.</p>
    <div class="btns" style="flex-direction:column">${repeats ? `<button class="btn danger" data-do="delete" data-scope="one">Just this one</button>
    <button class="btn danger" data-do="delete" data-scope="future">This and all later ones</button><button class="btn danger" data-do="delete" data-scope="all">Every one</button>`
    : '<button class="btn danger" data-do="delete" data-scope="all">Delete</button>'}<button class="btn" data-do="close">Keep it</button></div>`, true);
}

// When to start a recipe that takes `mins` so it's ready at `ready` ("17:00"). `now` is minutes since midnight.
function startBy(ready, mins, now) {
  const say = (m) => { m = ((m % 1440) + 1440) % 1440; const h = Math.floor(m / 60); return `${h % 12 || 12}:${String(m % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; };
  const [h, m] = ready.split(":").map(Number), end = h * 60 + m, start = end - mins, back = Math.ceil(-start / 1440);
  return { at: say(start) + (back > 1 ? `, ${back} days before` : back > 0 ? " the day before" : ""), late: now > start && now < end ? `That's already past. If you start now, it's ready about ${say(now + mins)}${now + mins >= 1440 ? " tomorrow" : ""}.` : "" };
}
const readyBy = { get: () => { const t = localStorage.getItem("readyBy"); return /^\d\d:\d\d$/.test(t) ? t : "17:00"; }, set: (t) => localStorage.setItem("readyBy", t) };  // Kitchen List and Family Panel share this
function paintStart() {  // on the open recipe
  const box = $("#start-by", sheet), ready = box && $("#ready", sheet).value;
  if (!box) return;
  const [h, m] = houseNow().slice(11).split(":").map(Number), s = ready && startBy(ready, +box.dataset.mins, h * 60 + m);
  box.innerHTML = s ? `Start by <b>${s.at}</b>${s.late && box.dataset.day <= S.today ? `<small>${s.late}</small>` : ""}` : "Pick a time";
}
function mealSheet(r) {
  const lines = (list, tag) => {
    let html = "", openList = false;
    for (const x of list || []) {
      if (x.startsWith("#")) { html += `${openList ? `</${tag}>` : ""}<h3>${esc(x.replace(/^#+\s*/, ""))}</h3>`; openList = false; }
      else { if (!openList) html += `<${tag}>`; openList = true; html += `<li>${esc(x)}</li>`; }
    }
    return html + (openList ? `</${tag}>` : "");
  };
  open(`<div class="recipe">${r.image ? `<img class="hero" alt="" src="api/meals/photo/${encodeURIComponent(r.image)}">` : ""}<h1>${esc(r.title)}</h1>
    <p class="muted">${[r.day ? `<strong>${mealDay(r.day)}</strong>` : "", time(r).trim(), r.servings ? `Serves ${esc(r.servings)}` : ""].filter(Boolean).join(" · ")}</p>
    ${time(r) ? `<div class="ready"><label>Ready by <input type="time" id="ready" value="${readyBy.get()}"></label><p role="status" id="start-by" data-mins="${r.total_time || (r.prep_time || 0) + (r.cook_time || 0)}" data-day="${r.day || ""}"></p></div>` : ""}
    ${r.day === S.today ? "" : `<button class="btn go tonight" data-do="mealday" data-id="${r.id}" data-day="${S.today}">Make this tonight</button>`}
    <div class="days" role="group" aria-label="Or pick a day">${[1, 2, 3, 4, 5, 6].map((n) => { const d = addDays(S.today, n), on = r.day === d, other = !on && meals.recipes.find((x) => x.day === d);
      return `<button class="btn" data-do="mealday" data-id="${r.id}" data-day="${d}" aria-pressed="${on}"><b>${fmt(d, { weekday: "short" })}</b>${other ? `<small>${esc(other.title)}</small>` : ""}</button>`; }).join("")}</div>
    ${r.day ? `<button class="btn tonight" data-do="mealday" data-id="${r.id}" data-day="">${r.day === S.today ? "Not tonight" : "No set day"}</button>` : ""}
    ${r.ingredients?.length ? `<h2>Ingredients</h2>${lines(r.ingredients, "ul")}` : ""}${r.instructions?.length ? `<h2>Steps</h2>${lines(r.instructions, "ol")}` : ""}
    ${r.notes ? `<h2>Notes</h2><p style="white-space:pre-wrap">${esc(r.notes)}</p>` : ""}
    <div class="btns"><button class="btn" data-do="close">Close</button><button class="btn ${r.day === S.today ? "go" : ""}" data-do="cooked" data-id="${r.id}">Cooked it</button></div></div>`);
  paintStart();
  $("#ready", sheet)?.addEventListener("input", (e) => { if (e.target.value) readyBy.set(e.target.value); paintStart(); });
  sheet.scrollTop = 0;
}
function mealsSheet() {
  open(`<h1>Dinners</h1><p class="muted">Tap one to make it tonight or give it a day.</p>${byDay().map((r) => mealRow(r)).join("") || '<p>Nothing picked yet. Tap Want to cook on a recipe in Kitchen List.</p>'}
    <div class="btns"><button class="btn" data-do="close">Close</button></div>`);
  sheet.scrollTop = 0;
}
// Nothing on the thermostat changes until it's confirmed.
function tempSheet() {
  const now = wantedTemp ?? S.climate.target;
  open(`<div class="asktemp"><h1>Change the temperature?</h1><div class="temp"><button class="btn square" data-do="temp" data-n="-1" aria-label="Cooler">−</button>
    <div class="grow" aria-live="polite"><strong>${degrees(askedTemp)}</strong><div class="muted">It's set to ${degrees(now)}</div></div><button class="btn square" data-do="temp" data-n="1" aria-label="Warmer">+</button></div>
    <div class="btns"><button class="btn" data-do="close">Cancel</button><button class="btn go" data-do="settemp" ${askedTemp === now ? "disabled" : ""}>Set to ${degrees(askedTemp)}</button></div></div>`, true);
}
function bonusSheet() {
  open(`<form><h1>Bonus stars</h1><label>Who<select name="kid">${S.kids.map((k) => `<option value="${esc(k.id)}">${esc(k.name)}</option>`).join("")}</select></label>
    <label>Stars<input type="number" name="stars" min="1" max="100" value="5" required inputmode="numeric"></label>
    <label>What for<input name="reason" maxlength="100" autocomplete="off"></label><p class="error" hidden></p>
    <div class="btns"><button type="button" class="btn" data-do="close">Cancel</button><button class="btn go">Give stars</button></div></form>`, true);
  $("form", sheet).addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const f = ev.target;
    $(".go", f).disabled = true;
    try {
      await api("POST", "api/rewards/bonus", { kid: f.kid.value, stars: +f.stars.value, reason: f.reason.value });
      sheet.close(); toast("Stars given"); refresh();
    } catch (x) { $(".error", f).textContent = x.message; $(".error", f).hidden = false; $(".go", f).disabled = false; }
  });
}

function goTo(path) {  // move Home Assistant itself to another sidebar page
  try {
    window.parent.history.pushState(null, "", path);
    window.parent.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
  } catch { window.top.location.href = path; }
}

// ---- taps -------------------------------------------------------------------
const findJob = (id) => S.upkeep.jobs.find((j) => j.id === id);
const ACT = {
  tab: (d) => { tab = d.tab; only = ""; if (!sending) sentSays = ""; plan.editing = false; plan.show = "lights"; plan.placing = plan.lot = duct.draft = null; choosing = false; picked.clear(); history.replaceState(null, "", "#" + tab); scrollTo(0, 0); draw(); if (tab === "Calendar") refresh(); if (tab === "House") loadUse(); },
  use: (d) => { use.show = d.show; use.bar = null; draw(); loadUse(); },
  usebar: (d) => { use.bar = use.bar === +d.n && !use.hover ? null : +d.n; draw(); },
  close: () => sheet.close(),
  watch: () => openDoor(),
  cam: (d) => openDoor(0, S.cameras.find((c) => c.id === d.id)),
  closedoor: closeDoor,
  planshow: (d) => { plan.show = d.view; draw(); },
  planwide: () => { plan.wide = !plan.wide; draw(); },
  planmark: (d) => tapMark(d.id),
  shutter: (d) => shutterSheet(d.id),
  shutters: shuttersSheet,
  shutterset: (d) => sendShutters({ [d.id]: +d.n }),
  shuttersopen: () => sheet.querySelectorAll(".noted select").forEach((s) => { s.value = "100"; }),
  shutterssave: () => sendShutters(Object.fromEntries([...sheet.querySelectorAll(".noted select")].map((s) => [s.dataset.id, s.value ? +s.value : null]))),
  yard: yardSheet,
  satellite: satelliteSheet,
  satelliteget: (d) => asGrownUp(async () => {
    if (sheet.open) sheet.close();
    toast("Getting the picture. This can take up to a minute…", true);
    let got;
    if (await attempt(async () => { got = await api("POST", "api/house/yard/satellite", { feet: +d.n }); })) { toast(got.sharp ? "Picture added" : "The sharp picture wasn't available, so this one is blurrier. Try again another day."); await refresh(false); yardLine(); }
  }),
  lotdraw: () => { sheet.close(); plan.placing = null; plan.lot = []; plan.wide = true; draw(); },
  lotundo: () => { plan.lot = plan.lot.slice(0, -1); draw(); },
  lotcancel: () => { plan.lot = null; draw(); },
  lotdone: () => saveLot(plan.lot),
  lotremove: () => saveLot(null),
  yardpick: () => asGrownUp(() => { if (sheet.open) sheet.close(); $("#yardfile").click(); }),
  yardline: yardLine,
  yardtap: (d, b, e) => { const r = $(".yardpic img", sheet).getBoundingClientRect(); if (lining.at.length < 2) lining.at.push([(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]); lineUp(); },
  yardundo: () => { lining.at.pop(); lineUp(); },
  yardzoom: (d) => { lining.zoom = Math.max(1, Math.min(6, lining.zoom * (+d.n > 0 ? 1.5 : 1 / 1.5))); if (lining.zoom < 1.05) lining.zoom = 1; lineUp(); },
  yardsave: () => { const at = lining.at.map((p) => p.map((n) => Math.max(0, Math.min(1, n)))), to = farCorners().best; asGrownUp(async () => { if (await attempt(() => api("PUT", "api/house/yard/place", { at, to }))) { if (sheet.open) sheet.close(); plan.wide = true; toast("Your property is on the plan"); } refresh(false); }); },
  yardremove: () => asGrownUp(async () => { if (await attempt(() => api("DELETE", "api/house/yard"))) { if (sheet.open) sheet.close(); toast("Yard picture removed"); } refresh(false); }),
  ventadd: (d) => { plan.placing = d.type; draw(); },
  ducts: ductsSheet,
  thermostat: thermostatSheet,
  thermoplace: () => { sheet.close(); duct.draft = null; plan.placing = "thermostat"; plan.quick = !plan.editing; if (plan.quick) ACT.planedit(); draw(); },
  ductdraw: (d) => { sheet.close(); duct.draft = d.type === "furnace" ? null : { type: d.type, points: [] }; plan.placing = d.type === "furnace" ? "furnace" : null; if (!plan.editing) ACT.planedit(); draw(); },
  ductundo: () => { duct.draft.points.pop(); draw(); },
  ductcancel: () => { duct.draft = null; if (sheet.open) sheet.close(); draw(); },
  ductdone: () => { const last = S.house.vents.ducts.findLast((x) => x.type === duct.draft.type); ductSheet({ ...duct.draft, width: last?.width ?? 20, height: last?.height ?? 8 }); },
  ductedit: (d) => ductSheet(S.house.vents.ducts.find((x) => x.id === d.id)),
  ductsave: saveDuct,
  ductremove: () => { const { id } = ducting; asGrownUp(async () => { if (await attempt(() => api("DELETE", `api/house/ducts/${id}`))) { sheet.close(); toast("Duct removed"); } refresh(false); }); },
  comfortroom: (d) => comfortRoomSheet(d.key),
  comfortdoors: (d) => { duct.night = d.k === "1"; draw(); },
  doors: doorsSheet, doorssave: saveDoors,
  comfortafter: (d) => { duct.after = Boolean(d.on); draw(); },
  step: (d) => stepSheet(+d.i),
  stepdone: () => setGates([[stepping.gate, stepping.to]], "Noted. Give the rooms a day to settle."),
  stepsdone: () => { const list = comfortNow().steps.map((s) => [s.gate, s.to]); setGates(list, `${plural(list.length, "change")} noted. Give the rooms a day to settle.`); },
  dampers: dampersSheet,
  ventair: airPathSheet,
  vent: (d) => ventSheet(S.house.vents.vents.find((v) => v.id === d.id)),
  ventsave: saveVent,
  ventremove: () => { const { id } = venting; asGrownUp(async () => { if (await attempt(() => api("DELETE", `api/house/vents/${id}`))) { sheet.close(); toast("Vent removed"); } refresh(false); }); },
  ventsystem: () => open(`<h1>System size</h1><p>The air conditioner's size, in tons. Its label often has a number such as 036: divide by 12 for the tons. Each ton moves about 400 cubic feet of air a minute (CFM).</p>${[1.5, 2, 2.5, 3, 3.5, 4, 5].map((n) => `<button class="row ${n === S.house.vents.tons ? "on" : ""}" data-do="venttons" data-n="${n}" aria-pressed="${n === S.house.vents.tons}"><b class="grow">${n} tons</b><small>${n * 400} CFM</small></button>`).join("")}<div class="btns"><button class="btn" data-do="close">Close</button></div>`, true),
  venttons: (d) => asGrownUp(async () => { if (await attempt(() => api("PUT", "api/house/system", { tons: +d.n })) && sheet.open) sheet.close(); refresh(false); }),
  damper: (d) => damperSheet(d.id),
  damperset: (d) => asGrownUp(async () => { const at = S.house.vents.dampers.find((q) => q.id === d.id); if (await attempt(() => api("PUT", `api/house/dampers/${d.id}`, { name: at.name, open: +d.n })) && sheet.open) sheet.close(); refresh(false); }),
  airall: (d) => { for (const l of air.plan.links) if (l.kind === "window") d.on ? air.open.add(l.id) : air.open.delete(l.id); draw(); },
  airshut: () => { for (const l of air.plan.links) if (l.outside) air.open.delete(l.id); draw(); },
  airroom: (d) => spaceSheet(+d.i),
  airvent: (d) => { turnVent(+d.id); spaceSheet(+d.i); },
  airfan: (d) => { air.fans.has(+d.i) ? air.fans.delete(+d.i) : air.fans.add(+d.i); draw(); spaceSheet(+d.i); },
  airwind: windSheet,
  airsystem: () => { const list = ["heat", "cool", "off"]; air.system = list[(list.indexOf(skies().mode) + 1) % 3]; draw(); },
  airout: (d) => { air.outside = Math.max(-40, Math.min(120, Math.round(skies().outside / 5) * 5 + +d.n)); draw(); windSheet(); },
  airglass: (d) => glassSheet(d.room),
  glassset: (d) => asGrownUp(async () => {
    const w = S.house.windows, was = d.room && w.rooms[d.room] || w, change = d.glass || d.seal ? { glass: d.glass || was.glass || "double", seal: d.seal || was.seal || "average" } : {};
    await attempt(() => api("PUT", "api/house/windows", { room: d.room || null, ...change })); await refresh(false); glassSheet(d.room);
  }),
  planlevel: () => { plan.level = !plan.level; draw(); },
  windnow: () => { air.wind = air.outside = null; draw(); windSheet(); },
  windfrom: (d) => setWind({ from: +d.n }),
  windmph: (d) => setWind({ mph: +d.n }),
  front: (d) => asGrownUp(async () => { if (await attempt(() => api("PUT", "api/house/front", { faces: +d.n }))) { await refresh(false); windSheet(); } }),
  planfile: () => asGrownUp(() => { if (sheet.open) sheet.close(); $("#planfile").click(); }),
  planfloor: (d) => { plan.floor = d.id; draw(); },
  planwalls: () => { plan.tall = !plan.tall; draw(); },
  planhome: () => plan.view?.home(),
  planedit: () => {
    if (plan.editing) { plan.editing = false; plan.placing = null; plan.level = plan.before; return draw(); }
    asGrownUp(() => { if (sheet.open) sheet.close(); plan.editing = true; plan.before = plan.level; plan.level = true; draw(); });  // marking is easiest on a flat plan
  },
  planpick: pickDevice,
  plandevice: (d) => { plan.placing = plan.devices[+d.i]; sheet.close(); draw(); },
  marksave: (d) => { const name = $("#mark-name", sheet).value.trim(); if (name) saveMark(d.id, { name, ...($("#mark-kind", sheet) ? { kind: $("#mark-kind", sheet).value } : {}) }); },
  markremove: (d) => asGrownUp(async () => { if (await attempt(() => api("DELETE", `api/house/marks/${d.id}`))) { sheet.close(); toast("Taken off the plan"); refresh(false); } }),
  kitchen: (d) => {  // Kitchen List opens on the tab it had last, which it keeps in this same browser storage
    try { localStorage.setItem("lastTab", d.page); } catch { /* it opens where it was */ }
    goTo(S.kitchen_panel);
  },
  event: (d) => eventSheet(shownEvents[+d.i]),
  edit: () => eventForm(editing),
  askdelete: () => deleteSheet(editing),
  delete: async (d) => {
    const copies = editing.copies.map(({ calendar, uid, recurrence_id }) => ({ calendar, uid, recurrence_id }));
    if (await attempt(() => api("POST", "api/events/delete", { copies, scope: d.scope }))) { sheet.close(); toast("Deleted"); refresh(); }
  },
  add: () => eventForm(),
  who: (d, b) => b.setAttribute("aria-pressed", b.getAttribute("aria-pressed") !== "true"),
  person: (d) => { hidden.has(d.name) ? hidden.delete(d.name) : hidden.add(d.name); localStorage.setItem("fp-hidden", JSON.stringify([...hidden])); draw(); },
  day: (d) => { day = d.day; if (day.slice(0, 7) !== month) { month = day.slice(0, 7); refresh(); } draw(); },
  month: (d) => { month = addMonths(month, +d.n); day = month === S.today.slice(0, 7) ? S.today : month + "-01"; draw(); refresh(); },
  today: () => { day = S.today; month = day.slice(0, 7); draw(); refresh(); },
  unlock: () => pinSheet(),
  lock: () => attempt(() => api("POST", "api/parent/lock")),
  key: (d) => pinKey(d.k),
  chore: async (d) => {
    const c = S.kids.flatMap((k) => k.chores).find((x) => x.id === d.id);
    const set = () => attempt(() => api("PUT", `api/chores/${d.id}`, { on: !c.done })), undo = ticked.get(d.id) > Date.now();
    if (c.done && !S.parent && !undo) return pinSheet(set);
    if (c.done) { ticked.delete(d.id); if (undo) toast("Unticked"); }
    if (!await set()) return;
    if (!c.done) { ticked.set(d.id, Date.now() + 10000); toast(`${c.name}: done`, false, `<button data-do="untick" data-id="${esc(d.id)}">Undo</button>`); }
    refreshSoon();
  },
  untick: async (d, b) => {
    b.disabled = true; ticked.delete(d.id);
    if (await attempt(() => api("PUT", `api/chores/${d.id}`, { on: false }))) { toast("Unticked"); refreshSoon(); }
  },
  redeem: async (d) => {
    const r = S.rewards[+d.i], k = S.kids.find((x) => x.id === d.kid);
    open(`<h1>Spend ${r.stars} stars?</h1><p>${esc(k.name)} gets: ${esc(r.name)}.</p><div class="btns"><button class="btn" data-do="close">Cancel</button>
      <button class="btn go" data-do="spend" data-kid="${esc(d.kid)}" data-i="${d.i}">Spend ${r.stars} ★</button></div>`, true);
  },
  spend: async (d, b) => {
    b.disabled = true;
    if (await attempt(() => api("POST", "api/rewards/redeem", { kid: d.kid, reward: +d.i }))) { toast("Reward added to the list to hand out"); refreshSoon(); }
    sheet.close();
  },
  importpdf: () => $("#pdf").click(),
  pdfagain: () => readPdf(draft.file, $("#pdf-month", sheet).value),
  pdfwho: (d, b) => { const on = !draft.who.delete(d.id); if (on) draft.who.add(d.id); b.setAttribute("aria-pressed", on); $(".error", sheet).hidden = true; },
  pdfsplit: (d) => {
    const e = draft.events[+d.i], top = sheet.scrollTop;
    draft.events.splice(+d.i, 1, ...e.lines.map((line) => ({ ...e, title: line, notes: "", lines: [line] })));
    const seen = $("details", sheet).open;
    draftSheet();
    $("details", sheet).open = seen; sheet.scrollTop = top;
  },
  pdfadd: () => addDraft(),
  pdfundo: async (d, b) => {
    b.disabled = true;
    const out = await attempt(() => api("DELETE", `api/events/import/${draft.id}`));
    b.disabled = false;
    if (!out) return;
    if (out.missed) toast(`Took off ${plural(out.removed, "event")}. ${out.missed} can't be found yet. Try Undo again in a minute.`);
    else { sheet.close(); toast(`Took off ${plural(out.removed, "event")}`); }
    refresh();
  },
  handed: async (d, b) => { b.disabled = true; if (await attempt(() => api("POST", "api/rewards/handed-out", { uid: d.uid }))) refreshSoon(); else b.disabled = false; },
  bonus: () => bonusSheet(),
  light: (d) => {
    const find = () => [...S.lights, ...S.night_lights].filter((x) => x.id === d.id), show = (state) => { for (const l of find()) l.state = state; draw(); };
    const before = find()[0].state, on = before !== "on";
    show(on ? "on" : "off");
    attempt(() => api("PUT", `api/lights/${d.id}`, { on })).then((ok) => { if (!ok) show(before); });
  },
  slide: (d) => nextSlide(+d.n),
  exitidle: () => { touched = Date.now(); wake(); draw(); },
  play: (d) => attempt(() => api("PUT", `api/speakers/${d.id}`, { action: "play_pause" })),
  volume: (d) => {
    const s = S.speakers.find((x) => x.id === d.id);
    s.volume = Math.min(1, Math.max(0, Math.round((s.volume + +d.n) * 100) / 100));
    attempt(() => api("PUT", `api/speakers/${d.id}`, { action: "volume", volume: s.volume }));
  },
  mode: (d) => {
    const c = S.climate, name = MODE[d.mode] || esc(d.mode);
    if (d.mode === c.mode) return;
    open(`<h1>${d.mode === "off" ? "Turn the thermostat off?" : `Switch to ${name}?`}</h1><p>${d.mode === "off" ? "Heating and cooling stop until someone turns it back on." : `It's on ${MODE[c.mode] || esc(c.mode)} now.`}</p>
      <div class="btns"><button class="btn" data-do="close">Cancel</button><button class="btn ${d.mode === "off" ? "danger" : "go"}" data-do="setmode" data-mode="${esc(d.mode)}">${d.mode === "off" ? "Turn off" : `Switch to ${name}`}</button></div>`, true);
  },
  setmode: (d) => { sheet.close(); attempt(() => api("PUT", "api/climate", { mode: d.mode })); },
  temp: (d) => {
    const c = S.climate;
    if (c?.target == null) return sheet.open && sheet.close();
    const from = sheet.open && $(".asktemp", sheet) ? askedTemp : wantedTemp ?? c.target;
    askedTemp = Math.min(c.max ?? 95, Math.max(c.min ?? 45, from + +d.n * c.step));
    tempSheet();
    $(`[data-n="${d.n}"]`, sheet).focus();
  },
  settemp: async () => {
    const t = wantedTemp = askedTemp;
    sheet.close(); draw();
    await attempt(() => api("PUT", "api/climate", { temperature: t }));
    await new Promise((r) => setTimeout(r, 1500));  // give the thermostat time to report back
    if (wantedTemp === t) { wantedTemp = null; refresh(false); }
  },
  addphotos: () => { if (sending) return toast("Still sending the last ones"); fillOnly = false; $("#pick").click(); },
  fillphotos: () => sending ? toast("Still sending the last ones") : open(`<h1>Fill in dates and towns</h1><p>Pick photos that are already in the slideshow, from the phone that has them. Only what's missing is filled in and nothing is added, so it's fine to pick too many.</p>
    <div class="warn">${LOCATION}. Without that, iPhones leave the location out.</div>
    <div class="btns"><button class="btn" data-do="close">Cancel</button><button class="btn go" data-do="fillpick">Pick photos</button></div>`, true),
  fillpick: () => { sheet.close(); fillOnly = true; $("#pick").click(); },
  onlyphotos: (d) => { only = d.k; draw(); },
  slideshow: () => showIdle(true),
  pickphoto: (d) => { if (!picked.delete(d.id)) picked.add(d.id); showPicked(); },
  choose: () => { choosing = !choosing; picked.clear(); draw(); },
  seephoto: (d) => open(`<img class="see" alt="" src="api/photos/${d.id}"><p><b>${esc([caption(d.id), lacking(d.id)].filter(Boolean).join(" · "))}</b></p><p class="muted">Added ${new Date(+d.id.slice(0, 13)).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}</p>
    <div class="btns"><button class="btn" data-do="close">Close</button><button class="btn danger" data-do="askremove" data-id="${d.id}">Delete</button></div>`),
  askremove: (d) => {
    doomed = d.id ? [d.id] : [...picked];
    const one = doomed.length === 1;
    open(`<h1>Delete ${one ? "this photo" : plural(doomed.length, "photo")}?</h1><p>${one ? "It comes" : "They come"} off the dashboard for everyone. Your phone and iCloud aren't touched.${S.parent ? "" : " You'll need the grown-up PIN."}</p>
      <div class="btns"><button class="btn" data-do="close">Keep</button><button class="btn danger" data-do="removephotos">Delete</button></div>`, true);
  },
  removephotos: () => {
    const go = async () => {
      const out = await attempt(() => api("POST", "api/photos/remove", { ids: doomed }));
      if (out) { choosing = false; picked.clear(); sheet.close(); toast(`Deleted ${plural(out.removed, "photo")}`); draw(); refresh(false); }
    };
    return S.parent ? go() : pinSheet(go);
  },
  ideas: () => ideasSheet(),
  remind: () => remindSheet(),
  jobadd: (d) => jobForm(null, d.day),
  job: (d) => { const j = findJob(d.id); if (j) jobSheet(j); },
  jobedit: (d) => { const j = findJob(d.id); if (j) jobForm(j); },
  jobdone: async (d, b) => {
    const j = findJob(d.id), on = sheet.open && $("#done-on", sheet)?.value || null;
    if (!j) return;
    b.disabled = true;
    const out = await attempt(() => api("POST", `api/upkeep/${j.id}/done`, { due: j.due, on }));
    if (out) { sheet.close(); toast(out.due ? `Done. Next due ${niceDay(out.due)}.` : "Done"); }
    b.disabled = false;
    refresh(false);
  },
  jobundo: async (d) => { if (await attempt(() => api("POST", `api/upkeep/${d.id}/undo`))) { sheet.close(); toast("Put back"); refresh(false); } },
  jobask: (d) => { const j = findJob(d.id); if (j) open(`<h1>Delete ${esc(j.title)}?</h1><p>${j.every ? "It won't come back, and its history goes too." : "This can't be undone."}</p>
    <div class="btns"><button class="btn" data-do="close">Keep</button><button class="btn danger" data-do="jobdelete" data-id="${j.id}">Delete</button></div>`, true); },
  jobdelete: async (d) => { if (await attempt(() => api("DELETE", `api/upkeep/${d.id}`))) { sheet.close(); toast("Deleted"); refresh(false); } },
  meal: (d) => mealSheet(meals.recipes.find((r) => r.id === +d.id)),
  meals: () => mealsSheet(),
  mealday: async (d) => {
    const r = meals.recipes.find((x) => x.id === +d.id);
    if (!await attempt(() => api("PUT", `api/meals/${d.id}/day`, { day: d.day || null }))) return;
    sheet.close();
    toast(!d.day ? `${r.title} has no set day` : d.day === S.today ? `${r.title} is tonight's dinner` : `${r.title} is planned for ${d.day === addDays(S.today, 1) ? "tomorrow" : mealDay(d.day)}`);
    refresh();
  },
  cooked: async (d, b) => { b.disabled = true; if (await attempt(() => api("POST", `api/meals/${d.id}/cooked`))) { sheet.close(); refresh(); } else b.disabled = false; },
};
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-do]");
  if (b && !b.disabled) ACT[b.dataset.do](b.dataset, b, e);
});
document.addEventListener("keydown", (e) => {  // arrow keys walk along the graph
  const step = { ArrowLeft: "previousElementSibling", ArrowRight: "nextElementSibling" }[e.key];
  let to = step && e.target.closest?.(".plot button");
  if (!to) return;
  do to = to[step]; while (to?.disabled);
  to?.focus();
});
// A mouse shows each bar's amount as it passes over; a tap or a click picks one.
document.addEventListener("pointerover", (e) => {
  const b = e.pointerType === "mouse" && e.target.closest(".plot button");
  if (!b && use.hover) { use.hover = false; use.bar = null; draw(); }
  else if (b && !b.disabled && use.bar !== +b.dataset.n) { use.hover = true; use.bar = +b.dataset.n; draw(); }
});
document.addEventListener("keydown", (e) => {
  if (!sheet.open || !$(".pad", sheet)) return;
  if (/^\d$/.test(e.key)) pinKey(e.key);
  else if (e.key === "Backspace") pinKey("back");
  else if (e.key === "Enter" && !e.target.closest?.("[data-do]")) pinKey("ok");
});
$("#planfile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const out = await attempt(async () => {
    let body;
    try { body = JSON.parse(await file.text()); } catch { throw new Error("That isn't a house plan this app can read."); }
    return api("PUT", "api/house", body);
  });
  if (out) { plan.error = ""; toast("House plan added"); refresh(false); }
});
$("#yardfile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  toast("Adding the picture…", true);
  const out = await attempt(async () => {
    const r = await fetch("api/house/yard", { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: await shrink(file) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || "The picture couldn't be saved.");
    return r.json();
  });
  if (out) { toast("Picture added"); await refresh(false); yardLine(); }
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
setInterval(() => { if (!document.hidden) refresh(); }, 60000);
refresh();
connect();

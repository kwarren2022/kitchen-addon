/* Kitchen List front end. Plain JS, no build step. All URLs are relative so it works behind HA ingress. */
"use strict";

const S = {
  rev: null,
  me: null,
  lists: [],
  listId: Number(localStorage.getItem("listId")) || null,
  items: [],
  categories: [],
  suggestions: [],
  recipes: null,
  recipeQuery: "",
  ratings: new Set(),  // star filter on Recipes: 1 to 5, and 0 for not rated. Empty shows everything
  historyShow: "all",  // or "made" / "missed"
  justDone: null,
  planned: [],  // [{id, title}] on the want-to-cook list, in the order they were picked
};

// What the iPhone Shortcut runs on the Safari page (the "Run JavaScript on Web Page" action).
// Safari already loaded the page, so sites that turn away the app's own requests still work.
// The sidebar panel's own address (the "Groceries" entry), not /hassio/ingress/..., which is the app's
// settings-side page and doesn't open from a Shortcut.
const APP_SLUG = "d612428c_kitchen_list";
const HA_APP_URL = `homeassistant://navigate/${APP_SLUG}`;
// It leaves out ads, code and pictures, so the page is small enough to send. The answer is the action data
// for Home Assistant's hassio.addon_stdin, which passes "input" to this app (inbox.py). Copied to the
// clipboard instead, it works with Paste recipe from Safari.
const SHORTCUT_JS = `(function () {
  var d = document.documentElement.cloneNode(true);
  d.querySelectorAll('script:not([type="application/ld+json"]),style,svg,noscript,iframe,template,video,link:not([rel="canonical"])').forEach(function (e) { e.remove(); });
  d.querySelectorAll('[style],[srcset],[sizes]').forEach(function (e) { ['style', 'srcset', 'sizes'].forEach(function (a) { e.removeAttribute(a); }); });
  completion(JSON.stringify({addon: '${APP_SLUG}', input: {kitchenList: 1, url: location.href, html: d.outerHTML.replace(/\\s+/g, ' ').slice(0, 3000000)}}));
})();`;
// Which tab to show when the app opens without a page in the address (from the sidebar or the Shortcut).
const TABS = ["list", "cook", "recipes"];

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ICON = {
  check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  edit: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg>',
  down: '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
  back: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>',
  pot: '<svg viewBox="0 0 24 24"><path d="M3 10h18M5 10v7a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3v-7M2 10h2M20 10h2M9 6c0-1 1-1.5 1-2.5M14 6c0-1 1-1.5 1-2.5"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
};

// ---- network ---------------------------------------------------------------
class ApiError extends Error {}  // .data is what the app answered, when it did

async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body instanceof FormData) opts.body = body;
  else if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw new ApiError("No connection to Home Assistant. Check your signal and try again.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    let msg = data.detail;
    if (Array.isArray(msg)) msg = "Some of that information isn't valid. Check the fields and try again.";
    throw Object.assign(new ApiError(msg || `Something went wrong (error ${res.status}). Try again.`), { data });
  }
  return data;
}

function toast(msg, isError = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "show" + (isError ? " error" : "");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.className = ""), isError ? 5000 : 2600);
}

async function attempt(fn) {
  try {
    return await fn();
  } catch (e) {
    toast(e.message || String(e), true);
    return undefined;
  }
}

// ---- live sync ---------------------------------------------------------------
const sync = {
  ws: null,
  backoff: 1000,
  pollTimer: null,
  failures: 0,
  connect() {
    const url = new URL("ws", location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.hash = "";
    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      this.startPolling();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.backoff = 1000;
      this.stopPolling();
      setOffline(false);
    };
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.rev !== S.rev) refresh();
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.startPolling();
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30000);
    };
  },
  startPolling() {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(async () => {
      try {
        const r = await fetch("api/rev");
        const { rev } = await r.json();
        this.failures = 0;
        setOffline(false);
        if (rev !== S.rev) refresh();
      } catch {
        if (++this.failures >= 2) setOffline(true);
      }
    }, 5000);
  },
  stopPolling() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.failures = 0;
  },
};
setInterval(() => sync.ws && sync.ws.readyState === 1 && sync.ws.send("ping"), 25000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    refresh();
    if (!sync.ws || sync.ws.readyState > 1) sync.connect();
  }
});

function setOffline(on) {
  $("#offline").hidden = !on;
}

let refreshing = null;
async function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const st = await api("GET", S.listId ? `api/state?list_id=${S.listId}` : "api/state");
      S.rev = st.rev;
      S.me = st.me;
      S.version = st.version;
      S.sync = st.sync;
      paintArrived(st.arrived);
      S.lists = st.lists;
      S.listId = st.list_id;
      S.items = st.items;
      S.categories = st.categories;
      const plannedBefore = S.planned.map((p) => p.id).join();
      S.planned = st.planned || [];
      localStorage.setItem("listId", S.listId);
      const r = route();
      if (r.name === "list") paintList();
      if (r.name === "recipes") loadRecipes();
      // Repaint only when the recipes changed, so ticks someone is making aren't wiped by another phone.
      const plannedChanged = plannedBefore !== S.planned.map((p) => p.id).join();
      if (r.name === "coming-up" && plannedChanged) renderComingUp();
      if (r.name === "cook" && plannedChanged) renderCookList();
      if (r.name === "history" && !$("#sheet-root").firstChild) renderHistory();
    } catch (e) {
      if (!S.rev) $("#view").innerHTML = `<div class="empty"><strong>Can't load your list</strong>${esc(e.message)}</div>`;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

// ---- routing ---------------------------------------------------------------
function route() {
  const h = location.hash.replace(/^#\/?/, "");
  let m;
  if (h === "recipes") return { name: "recipes" };
  if (h === "cook") return { name: "cook" };
  if (h === "coming-up") return { name: "coming-up" };
  if (h === "history") return { name: "history" };
  if (h === "recipe/new") return { name: "editor", id: null };
  if ((m = h.match(/^recipe\/(\d+)\/edit$/))) return { name: "editor", id: Number(m[1]) };
  if ((m = h.match(/^recipe\/(\d+)\/cook$/))) return { name: "cooking", id: Number(m[1]) };
  if ((m = h.match(/^recipe\/(\d+)$/))) return { name: "recipe", id: Number(m[1]) };
  return { name: "list" };
}

function render() {
  closeSheet();
  const r = route();
  const tab = r.name === "list" ? "list" : ["cook", "coming-up", "history"].includes(r.name) ? "cook" : "recipes";
  if (TABS.includes(r.name)) localStorage.setItem("lastTab", r.name);
  document.querySelectorAll(".tabs a").forEach((a) =>
    a.dataset.tab === tab ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"));
  document.body.classList.toggle("cooking", r.name === "cooking");
  if (r.name !== "cooking") setWake(false);
  window.scrollTo(0, 0);
  if (r.name === "list") renderList();
  else if (r.name === "recipes") renderRecipes();
  else if (r.name === "cook") renderCookList();
  else if (r.name === "coming-up") renderComingUp();
  else if (r.name === "history") renderHistory();
  else if (r.name === "recipe") renderRecipe(r.id);
  else if (r.name === "cooking") renderCooking(r.id);
  else renderEditor(r.id);
}
window.addEventListener("hashchange", render);

// ---- sheet --------------------------------------------------------------------
function openSheet(html, onMount) {
  closeSheet();
  const root = $("#sheet-root");
  root.innerHTML = `<div class="scrim" data-close></div>
    <div class="sheet" role="dialog" aria-modal="true"><div class="sheet-grab"></div>${html}</div>`;
  root.querySelector("[data-close]").addEventListener("click", closeSheet);
  const sheet = root.querySelector(".sheet");
  onMount && onMount(sheet);
  const first = sheet.querySelector("input:not([type=file]), textarea");
  if (first && !matchMedia("(pointer: coarse)").matches) first.focus();
  return sheet;
}
function closeSheet() {
  $("#sheet-root").innerHTML = "";
}
document.addEventListener("keydown", (e) => e.key === "Escape" && closeSheet());

// ---- list view ---------------------------------------------------------------
function currentList() {
  return S.lists.find((l) => l.id === S.listId) || { name: "List", remaining: 0 };
}

function renderList() {
  $("#view").innerHTML = `
    <header class="top">
      <div class="top-row">
        <h1 class="title"><button class="list-switch" id="switch" aria-haspopup="dialog">
          <span id="list-name"></span>${ICON.down}</button></h1>
        <span class="count" id="count"></span>
      </div>
      <form class="add-bar" id="add-form" autocomplete="off">
        <label class="visually-hidden" for="add-input">Add an item</label>
        <input id="add-input" name="text" list="suggest" placeholder="Add an item, like 2 lb chicken" enterkeyhint="done" maxlength="300">
        <datalist id="suggest"></datalist>
        <button class="btn-sticker" aria-label="Add">${ICON.plus.replace("<svg", '<svg width="24" height="24" stroke="currentColor" stroke-width="3" fill="none"')}</button>
      </form>
    </header>
    <div id="list-body"></div>`;

  $("#switch").addEventListener("click", openListMenu);
  $("#add-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("#add-input");
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    const out = await attempt(() => api("POST", `api/lists/${S.listId}/items`, { text }));
    if (out === undefined) input.value = text;
    else if (out.merged) toast("Already on the list, so the amounts were combined");
    await refresh();
  });
  $("#list-body").addEventListener("click", onListClick);
  loadSuggestions();
  if (S.rev) paintList();
}

async function loadSuggestions() {
  const out = await api("GET", "api/suggestions").catch(() => null);
  if (!out) return;
  S.suggestions = out.names;
  const dl = $("#suggest");
  if (dl) dl.innerHTML = S.suggestions.map((n) => `<option value="${esc(n)}">`).join("");
}

function rowHTML(it) {
  const sub = [];
  if (it.note) sub.push(esc(it.note));
  const meals = it.recipe_titles?.length ? it.recipe_titles : (it.recipe_title ? [it.recipe_title] : []);
  if (meals.length && !it.checked) sub.push(`for ${esc(meals.length > 1
    ? meals.slice(0, -1).join(", ") + " and " + meals.at(-1) : meals[0])}`);
  if (it.checked && it.checked_by) sub.push(`checked by ${esc(it.checked_by)}`);
  else if (!it.checked && it.added_by && S.me && it.added_by !== S.me) sub.push(`added by ${esc(it.added_by)}`);
  const cls = ["row", it.checked ? "done" : "", S.justDone === it.id ? "just-done" : ""].join(" ");
  return `<li class="${cls}" data-id="${it.id}">
    <button class="row-main" data-act="toggle" aria-pressed="${it.checked}">
      <span class="box">${ICON.check}</span>
      <span class="row-text"><span class="row-name">${esc(it.name)}</span>${it.qty ? `<span class="row-qty">${esc(it.qty)}</span>` : ""}
      ${sub.length ? `<span class="row-sub">${sub.join("; ")}</span>` : ""}</span>
    </button>
    <button class="icon-btn row-edit" data-act="edit" aria-label="Edit ${esc(it.name)}">${ICON.edit}</button>
  </li>`;
}

function paintList() {
  const body = $("#list-body");
  if (!body) return;
  const list = currentList();
  $("#list-name").textContent = list.name;
  // A just-ticked item stays in its aisle for a moment so you see the strike, then drops to the cart.
  const open = S.items.filter((i) => !i.checked || i.id === S.justDone);
  const done = S.items.filter((i) => i.checked && i.id !== S.justDone).sort((a, b) => (b.checked_at || "").localeCompare(a.checked_at || ""));
  const left = open.filter((i) => !i.checked).length;
  $("#count").textContent = left ? `${left} left` : "All done";

  const banner = S.planned.length ? `<a class="plan-banner" href="#/coming-up">
      <span><b>Coming up:</b> ${esc(S.planned.map((p) => p.title).join(", "))}</span>
      <span class="plan-banner-go">Shop for these ›</span></a>` : "";
  if (!S.items.length) {
    body.innerHTML = banner + `<div class="empty"><strong>Nothing on ${esc(list.name)} yet</strong>
      Type an item above, or open a recipe and add its ingredients.</div>`;
    return;
  }
  let html = banner;
  for (const cat of S.categories) {
    const group = open.filter((i) => i.category === cat);
    if (!group.length) continue;
    html += `<section class="aisle"><h2 class="sign">${esc(cat)}</h2><ul class="rows">${group.map(rowHTML).join("")}</ul></section>`;
  }
  if (!open.length && done.length) html += `<div class="empty"><strong>Everything's in the cart</strong>Clear the checked items when you're done.</div>`;
  if (done.length) {
    html += `<div class="cart-head"><h2>In the cart (${done.length})</h2>
      <button class="link-btn" data-act="clear">Clear checked</button></div>
      <ul class="rows">${done.map(rowHTML).join("")}</ul>`;
  }
  body.innerHTML = html;
}

async function onListClick(e) {
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  const act = btn.dataset.act;
  if (act === "clear") {
    const n = S.items.filter((i) => i.checked).length;
    const out = await attempt(() => api("POST", `api/lists/${S.listId}/clear-checked`));
    if (out) toast(`Cleared ${n} checked ${n === 1 ? "item" : "items"}`);
    return refresh();
  }
  const id = Number(btn.closest("[data-id]").dataset.id);
  const item = S.items.find((i) => i.id === id);
  if (!item) return;
  if (act === "toggle") {
    item.checked = !item.checked;
    item.checked_at = item.checked ? new Date().toISOString() : null;
    item.checked_by = item.checked ? S.me : null;
    S.justDone = item.checked ? id : null;
    paintList();
    clearTimeout(onListClick.settle);
    if (item.checked) onListClick.settle = setTimeout(() => { S.justDone = null; paintList(); }, 900);
    if (navigator.vibrate) navigator.vibrate(10);
    const ok = await attempt(() => api("PATCH", `api/items/${id}`, { checked: item.checked }));
    if (ok === undefined) refresh();
  } else if (act === "edit") {
    openItemSheet(item);
  }
}

function openItemSheet(item) {
  const chips = S.categories
    .map((c) => `<button type="button" class="chip" data-cat="${esc(c)}" aria-pressed="${c === item.category}">${esc(c)}</button>`)
    .join("");
  openSheet(`
    <h2>Edit item</h2>
    <form id="item-form">
      <label class="field"><span>Item</span><input name="name" value="${esc(item.name)}" required maxlength="200"></label>
      <label class="field"><span>Amount</span><input name="qty" value="${esc(item.qty)}" placeholder="2 lb, 1 dozen, 3 cans" maxlength="100"></label>
      <label class="field"><span>Note</span><input name="note" value="${esc(item.note)}" placeholder="Brand, size, store" maxlength="300"></label>
      <div class="field"><span>Section</span><div class="chips" id="cats">${chips}</div>
        <small>The list remembers this the next time you add ${esc(item.name)}.</small></div>
      <div class="actions">
        <button class="btn btn-primary" type="submit">Save item</button>
        <button class="btn btn-danger" type="button" id="del-item">Delete</button>
      </div>
    </form>`, (sheet) => {
    let cat = item.category;
    sheet.querySelector("#cats").addEventListener("click", (e) => {
      const c = e.target.closest("[data-cat]");
      if (!c) return;
      cat = c.dataset.cat;
      sheet.querySelectorAll("[data-cat]").forEach((b) => b.setAttribute("aria-pressed", b === c));
    });
    sheet.querySelector("#item-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      const ok = await attempt(() => api("PATCH", `api/items/${item.id}`, {
        name: f.get("name"), qty: f.get("qty"), note: f.get("note"), category: cat,
      }));
      if (ok) { closeSheet(); refresh(); }
    });
    sheet.querySelector("#del-item").addEventListener("click", async () => {
      const ok = await attempt(() => api("DELETE", `api/items/${item.id}`));
      if (ok) { closeSheet(); toast(`Deleted ${item.name}`); refresh(); }
    });
  });
}

// One line saying whether the Home Assistant Shopping list (and so Reminders) is in step.
function syncNote() {
  const s = S.sync;
  if (!s) return "";
  const name = s.entity_id === "todo.shopping_list" ? "the Home Assistant Shopping list" : esc(s.entity_id);
  const when = s.last_ok ? new Date(s.last_ok * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  const state = s.ok === false ? `<b>Not syncing right now:</b> ${esc(s.error)}. It keeps trying.`
    : s.ok ? `In step${when ? ` as of ${when}` : ""}.` : "Starting…";
  const notes = s.notes === false ? ` This list can't hold notes, so Reminders won't show which meal an item
    is for. A Local To-do list can: see the app's documentation.` : "";
  return `<p class="hint" style="margin-top:12px"><b>${esc(s.list)}</b> syncs with ${name}
    (and Apple Reminders, if your iPhone links them). ${state}${notes}</p>`;
}

function openListMenu() {
  const rows = S.lists.map((l) => `
    <li class="${l.id === S.listId ? "current" : ""}" data-id="${l.id}">
      <button data-act="pick">${esc(l.name)}<span class="remaining">${l.remaining} left</span></button>
      <button class="icon-btn" data-act="rename" aria-label="Rename ${esc(l.name)}">${ICON.edit}</button>
      ${S.lists.length > 1 ? `<button class="icon-btn" data-act="delete" aria-label="Delete ${esc(l.name)}">${ICON.trash}</button>` : ""}
    </li>`).join("");
  openSheet(`
    <h2>Lists</h2>
    <ul class="menu-list" id="lists">${rows}</ul>
    <form class="add-bar" id="new-list" autocomplete="off">
      <label class="visually-hidden" for="new-list-name">New list name</label>
      <input id="new-list-name" name="name" placeholder="New list, like Costco" maxlength="60" required>
      <button class="btn-sticker">Create</button>
    </form>
    ${syncNote()}
    <hr class="divider">
    <p class="hint">Back up your recipes to a file you can import here again later.</p>
    <a class="btn" href="api/export" download style="display:inline-flex;align-items:center;text-decoration:none">Download recipe backup</a>
    <p class="hint" style="margin-top:18px">Kitchen List ${esc(S.version || "")}${S.me ? `, signed in as ${esc(S.me)}` : ""}</p>`,
  (sheet) => {
    sheet.querySelector("#lists").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-act]");
      if (!btn) return;
      const id = Number(btn.closest("[data-id]").dataset.id);
      const list = S.lists.find((l) => l.id === id);
      if (btn.dataset.act === "pick") {
        S.listId = id;
        closeSheet();
        await refresh();
      } else if (btn.dataset.act === "rename") {
        const name = prompt("Rename list", list.name);
        if (name && name.trim()) {
          await attempt(() => api("PATCH", `api/lists/${id}`, { name: name.trim() }));
          await refresh();
          openListMenu();
        }
      } else if (btn.dataset.act === "delete") {
        if (!confirm(`Delete ${list.name} and everything on it?`)) return;
        const ok = await attempt(() => api("DELETE", `api/lists/${id}`));
        if (ok) { toast(`Deleted ${list.name}`); await refresh(); openListMenu(); }
      }
    });
    sheet.querySelector("#new-list").addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = new FormData(e.target).get("name").trim();
      const out = await attempt(() => api("POST", "api/lists", { name }));
      if (out) { S.listId = out.id; closeSheet(); toast(`Created ${name}`); await refresh(); }
    });
  });
}

// ---- recipes ----------------------------------------------------------------
function fmtMinutes(m) {
  if (!m) return "";
  const h = Math.floor(m / 60), mm = m % 60;
  return h ? `${h} hr${mm ? ` ${mm} min` : ""}` : `${mm} min`;
}
const recipeTime = (r) => r.total_time || ((r.prep_time || 0) + (r.cook_time || 0)) || null;

function renderRecipes() {
  $("#view").innerHTML = `
    <header class="top">
      <div class="top-row">
        <h1 class="title">Recipes</h1>
        <button class="btn-sticker" id="add-recipe">Add recipe</button>
      </div>
      <label class="visually-hidden" for="q">Search recipes</label>
      <input class="search" id="q" type="search" placeholder="Search by name or ingredient" value="${esc(S.recipeQuery)}">
      <div class="star-filter" id="star-filter" role="group" aria-label="Show only these ratings"></div>
    </header>
    <div id="recipe-grid"></div>`;
  $("#add-recipe").addEventListener("click", openAddRecipe);
  $("#star-filter").addEventListener("click", (e) => {
    const b = e.target.closest("[data-stars]");
    if (!b) return;
    if (b.dataset.stars === "all") S.ratings.clear();
    else {
      const n = Number(b.dataset.stars);
      S.ratings.has(n) ? S.ratings.delete(n) : S.ratings.add(n);
    }
    paintRecipes();
  });
  let t;
  $("#q").addEventListener("input", (e) => {
    clearTimeout(t);
    t = setTimeout(() => { S.recipeQuery = e.target.value; loadRecipes(); }, 200);
  });
  if (S.recipes) paintRecipes();
  loadRecipes();
}

async function loadRecipes() {
  const out = await attempt(() => api("GET", `api/recipes?q=${encodeURIComponent(S.recipeQuery)}`));
  if (!out) return;
  S.recipes = out.recipes;
  paintRecipes();
}

// One button per rating that's in use, so there's never a filter that finds nothing.
function paintStarFilter() {
  const count = (n) => S.recipes.filter((r) => (r.rating || 0) === n).length;
  const used = [5, 4, 3, 2, 1, 0].filter((n) => count(n) || S.ratings.has(n));
  const box = $("#star-filter");
  box.hidden = !S.ratings.size && !used.some(Boolean);
  const focused = document.activeElement?.dataset?.stars;
  box.innerHTML = `<button class="chip" data-stars="all" aria-pressed="${!S.ratings.size}">All</button>` + used.map((n) => `
    <button class="chip" data-stars="${n}" aria-pressed="${S.ratings.has(n)}"
      aria-label="${n ? `${n} ${n === 1 ? "star" : "stars"}` : "Not rated"}, ${count(n)}">${n ? `${n} ★` : "Not rated"}</button>`).join("");
  if (focused) $(`[data-stars="${focused}"]`, box)?.focus();
}

function paintRecipes() {
  const grid = $("#recipe-grid");
  if (!grid) return;
  paintStarFilter();
  if (!S.recipes.length) {
    grid.innerHTML = S.recipeQuery
      ? `<div class="empty"><strong>No recipes match "${esc(S.recipeQuery)}"</strong>Try another word, or an ingredient.</div>`
      : `<div class="empty"><strong>Your recipe box is empty</strong>Paste a link from any recipe site, or import your Mela or Paprika recipes.</div>`;
    return;
  }
  const card = (r) => `
    <div class="card-wrap">
      <a class="card" href="#/recipe/${r.id}">
        <div class="card-img">${r.image ? `<img src="images/${esc(r.image)}" alt="" loading="lazy">` : esc(r.title.trim()[0] || "?").toUpperCase()}</div>
        <h3>${r.favorite ? `<span class="heart" role="img" aria-label="Favorite">♥</span> ` : ""}${esc(r.title)}</h3>
        ${recipeTime(r) || r.rating ? `<p>${[r.rating && starsText(r.rating), recipeTime(r) && fmtMinutes(recipeTime(r))].filter(Boolean).join(" · ")}</p>` : ""}
      </a>
      <button class="card-plan${r.planned_at ? " on" : ""}" data-plan="${r.id}" aria-pressed="${!!r.planned_at}"
        aria-label="${r.planned_at ? `Take ${esc(r.title)} off Want to cook` : `Want to cook ${esc(r.title)}`}">
        ${r.planned_at ? ICON.check : ICON.plus}</button>
    </div>`;
  const shown = S.ratings.size ? S.recipes.filter((r) => S.ratings.has(r.rating || 0)) : S.recipes;
  if (!shown.length) {
    grid.innerHTML = `<div class="empty"><strong>No recipes with that rating${S.recipeQuery ? ` match "${esc(S.recipeQuery)}"` : ""}</strong>
      Tap All to see the rest.</div>`;
    return;
  }
  // While searching or filtering, show every match in one grid. Otherwise the want-to-cook recipes sit on top.
  const planned = S.recipeQuery || S.ratings.size ? [] : S.recipes.filter((r) => r.planned_at)
    .sort((a, b) => a.planned_at.localeCompare(b.planned_at));
  const rest = shown.filter((r) => !planned.includes(r));
  grid.innerHTML = (planned.length ? `
      <h2 class="section-h">Coming up <a class="link-btn" href="#/coming-up">Shop for these</a></h2>
      <div class="grid" style="margin-top:4px">${planned.map(card).join("")}</div>
      ${rest.length ? `<h2 class="section-h">All recipes</h2>` : ""}` : "")
    + (rest.length ? `<div class="grid"${planned.length ? ' style="margin-top:4px"' : ""}>${rest.map(card).join("")}</div>` : "");
}

// ---- star ratings -----------------------------------------------------------
const starsText = (n) => `<span class="stars" role="img" aria-label="${n} of 5 stars">${"★".repeat(n)}</span>`;
const starPicker = (n) => `<div class="star-pick" role="group" aria-label="Your rating">${[1, 2, 3, 4, 5].map((i) => `
  <button type="button" data-rate="${i}" class="${i <= (n || 0) ? "on" : ""}" aria-pressed="${i === n}"
    aria-label="${i} ${i === 1 ? "star" : "stars"}">${i <= (n || 0) ? "★" : "☆"}</button>`).join("")}</div>`;

// Tapping the rating a recipe already has takes it off.
async function rate(id, stars, current) {
  const rating = stars === current ? null : stars;
  const ok = await attempt(() => api("PATCH", `api/recipes/${id}`, { rating }));
  if (!ok) return undefined;
  S.recipes = null;
  return rating;
}

// After a meal is made: rate it while it's fresh. Recipes that already have a rating aren't asked about again.
function askRating(r) {
  if (r.rating) return;
  openSheet(`<h2>How was ${esc(r.title)}?</h2><p class="hint">It's in your history. Give it a rating?</p>${starPicker(null)}
    <button class="link-btn" id="rate-skip" type="button">Not now</button>`, (sheet) => {
    sheet.querySelector("#rate-skip").addEventListener("click", closeSheet);
    sheet.querySelector(".star-pick").addEventListener("click", async (e) => {
      const b = e.target.closest("[data-rate]");
      if (!b) return;
      if (await rate(r.id, Number(b.dataset.rate), null)) { closeSheet(); toast(`${b.dataset.rate} ${b.dataset.rate === "1" ? "star" : "stars"} for ${r.title}`); }
    });
  });
}

// ---- a meal that's done with: made, or not happening ------------------------------
async function cookedIt(r) {
  const ok = await attempt(() => api("POST", `api/recipes/${r.id}/made`));
  if (!ok) return false;
  if (r.rating) toast("Nice. It's in your history");  // otherwise askRating says so
  S.recipes = null;
  refresh();
  return true;
}
async function takeOff(r) {
  const out = await attempt(() => api("PUT", `api/recipes/${r.id}/planned`, { planned: false, made: false }));
  if (!out) return false;
  toast(out.in_history ? `${r.title} taken off. It's in History if you want it back` : `${r.title} taken off Want to cook`);
  S.recipes = null;
  return true;
}

// ---- import from Safari via the iPhone Shortcut ------------------------------
// A recipe the Shortcut sent says so at the bottom of every page until it's opened or closed.
function paintArrived(a) {
  const box = $("#arrived");
  if (!a || String(a.at) === localStorage.getItem("arrivedSeen")) { box.hidden = true; return; }
  if (box.dataset.at === String(a.at) && !box.hidden) return;
  box.dataset.at = a.at;
  box.className = a.error ? "error" : "";
  box.innerHTML = `<span>${a.error ? esc(a.error) : `<b>${esc(a.title)}</b> ${a.existing ? "is already in your recipes" : "added from Safari"}`}</span>
    ${a.error ? "" : `<a class="btn-sticker" href="#/recipe/${a.id}">Open</a>`}
    <button class="icon-btn" aria-label="Close">${ICON.close}</button>`;
  box.hidden = false;
  if (!a.error && route().name === "recipes") loadRecipes();
}
$("#arrived").addEventListener("click", (e) => {
  if (!e.target.closest("a, button")) return;
  const box = $("#arrived");
  localStorage.setItem("arrivedSeen", box.dataset.at);
  box.hidden = true;
});

async function importPasted(text) {
  text = (text || "").trim();
  let page = null;
  try { page = JSON.parse(text); } catch { /* not from the Shortcut */ }
  if (page && page.input) page = page.input;
  if (page && page.kitchenList && page.url && page.html) {
    return api("POST", "api/recipes/import-page", { url: page.url, html: page.html });
  }
  if (/^https?:\/\//i.test(text)) return api("POST", "api/recipes/import-url", { url: text });
  throw new ApiError("There's no recipe from the Shortcut to paste. In Safari, open the recipe, tap Share, " +
    "then tap Add to Kitchen List. Then come back and paste.");
}

function openShortcutHelp() {
  openSheet(`
    <h2>Send recipes from Safari</h2>
    <p class="hint">Many recipe sites only open in a real browser. This iPhone Shortcut sends the page you have
      open in Safari straight here, with nothing to copy or paste. Set it up once on each iPhone.</p>
    <ol class="howto">
      <li>Copy this script: <button class="btn" id="copy-js" type="button">Copy script</button>
        <textarea class="code" readonly rows="3" aria-label="Shortcut script">${esc(SHORTCUT_JS)}</textarea></li>
      <li>Open the <b>Shortcuts</b> app, tap <b>+</b>, and name the shortcut <b>Add to Kitchen List</b>.
        If you already have it, open that one and replace its script and its Copy to Clipboard action.</li>
      <li>Tap the <b>ⓘ</b> (or the shortcut's name, then <b>Details</b>), turn on <b>Show in Share Sheet</b>. In the <b>Receive</b> step that appears, tap the list of types, clear it, and pick only <b>Safari web pages</b>.</li>
      <li>Add the action <b>Run JavaScript on Web Page</b>. Delete the sample script and paste the one you copied.
        <br>Its top line must say <b>Run JavaScript on Shortcut Input</b>. If it shows a faint <b>Web Page</b>, tap that, then <b>Select Variable</b>, then <b>Shortcut Input</b>.</li>
      <li>Add the Home Assistant action <b>Perform action</b>.
        <br><b>Action:</b> search for <code>addon_stdin</code> and pick <b>Write data to app stdin (legacy)</b>.
        <br><b>Action data:</b> delete the <code>{}</code>, then pick <b>JavaScript Result</b> above the keyboard.</li>
      <li>Add the action <b>Open URLs</b> and type: <code>${esc(HA_APP_URL)}</code></li>
      <li>On the iPhone, go to <b>Settings › Apps › Shortcuts › Advanced</b> (older iPhones: Settings › Shortcuts › Advanced) and turn on <b>Allow Running Scripts</b>.</li>
    </ol>
    <p class="hint"><b>Using it:</b> in Safari, open a recipe, tap <b>Share</b>, then <b>Add to Kitchen List</b>
      (the first time, tap <b>Allow</b>). This app opens and says the recipe was added.</p>
    <p class="hint"><b>If it says a required key is missing at 'addon':</b> the page didn't reach the script. Check the
      <b>Shortcut Input</b> and <b>JavaScript Result</b> parts above, and start it from Safari's Share button.</p>
    <p class="hint"><b>If Perform action is refused:</b> Home Assistant only lets administrators use that action. On that
      person's iPhone, use <b>Copy to Clipboard</b> in its place, then tap Add recipe › <b>Paste recipe from Safari</b> here.</p>`,
  (sheet) => {
    sheet.querySelector("#copy-js").addEventListener("click", async () => {
      const box = sheet.querySelector(".code");
      try { await navigator.clipboard.writeText(SHORTCUT_JS); toast("Script copied"); }
      catch { box.focus(); box.select(); toast("Tap Copy on the highlighted text"); }
    });
  });
}

// The site turned the link away. Say what works instead, with the page one tap away.
function openBlocked(url) {
  let host = url;
  try { host = new URL(url).hostname.replace(/^www\./, ""); } catch { /* show it as typed */ }
  openSheet(`
    <h2>Send this one from Safari</h2>
    <p>${esc(host)} only opens in a real browser, so the link alone isn't enough.</p>
    <ol class="howto">
      <li><a class="btn" id="blocked-open" href="${esc(url)}" target="_blank" rel="noopener">Open the recipe</a></li>
      <li>Tap <b>Share</b>, then <b>Add to Kitchen List</b>. If it opened inside Home Assistant, tap the compass
        first to move it to Safari.</li>
    </ol>
    <p class="hint">First time? <button class="link-btn" id="blocked-help" type="button">Set up the Shortcut</button></p>
    <p class="hint">No iPhone handy? Copy the recipe's words from the page and paste them under
      <button class="link-btn" id="blocked-text" type="button">From text</button></p>`,
  (sheet) => {
    sheet.querySelector("#blocked-help").addEventListener("click", openShortcutHelp);
    sheet.querySelector("#blocked-text").addEventListener("click", () => { openAddRecipe(); $("#text-box").focus(); });
  });
}

function openAddRecipe() {
  openSheet(`
    <h2>Add a recipe</h2>
    <form id="url-form" autocomplete="off">
      <label class="field"><span>From a website</span>
        <div class="add-bar" style="margin:0">
          <input name="url" type="url" inputmode="url" placeholder="Paste a recipe link" required>
          <button class="btn-sticker" id="url-go">Import</button>
        </div>
      </label>
    </form>
    <div class="field"><span>From Safari</span>
      <small style="margin:0 0 8px">Works on every site: in Safari, tap <b>Share</b>, then <b>Add to Kitchen List</b>. The recipe shows up here
        by itself. <button class="link-btn" id="sc-help" type="button" style="padding:4px 0">Set up the Shortcut</button></small>
      <button class="btn btn-wide" id="paste-go" type="button">Paste recipe from Safari</button>
      <textarea id="paste-box" rows="2" hidden aria-label="Paste the recipe here"
        placeholder="Touch and hold here, then tap Paste"></textarea>
    </div>
    <div class="field"><span>From text or a PDF</span>
      <textarea id="text-box" rows="4" aria-label="Recipe text"
        placeholder="Paste a recipe: a video's caption, an email, a note…"></textarea>
      <div class="text-actions">
        <button class="btn btn-primary" id="text-go" type="button">Add from text</button>
        <label class="btn file-btn">Pick a PDF<input type="file" id="pdf" accept=".pdf,application/pdf,.txt,text/plain"></label>
      </div>
      <small>For a cookbook page or recipe card, take a photo, touch and hold the words to copy them,
        then paste them here.</small>
    </div>
    <label class="field"><span>From another app</span>
      <input type="file" id="file" accept=".melarecipes,.melarecipe,.paprikarecipes,.paprikarecipe,.json,.zip">
      <small>Export your recipes from Mela or Paprika, save the file to your phone, then pick it here.</small>
    </label>
    <hr class="divider">
    <a class="btn" href="#/recipe/new" style="display:inline-flex;align-items:center;text-decoration:none">Write a recipe</a>`,
  (sheet) => {
    const pasteBtn = sheet.querySelector("#paste-go");
    const pasteBox = sheet.querySelector("#paste-box");
    const runPaste = async (text) => {
      pasteBtn.disabled = true;
      pasteBtn.textContent = "Importing…";
      const out = await attempt(() => importPasted(text));
      pasteBtn.disabled = false;
      pasteBtn.textContent = "Paste recipe from Safari";
      if (!out) return;
      closeSheet();
      toast(out.existing ? "You already have this recipe" : "Recipe added");
      location.hash = `#/recipe/${out.id}`;
    };
    pasteBtn.addEventListener("click", async () => {
      let text = null;
      try { text = await navigator.clipboard.readText(); } catch { /* not allowed here */ }
      if (text) return runPaste(text);
      // The Home Assistant app (or a plain-http address) may not let pages read the clipboard.
      // A paste into a box always works.
      pasteBox.hidden = false;
      pasteBox.focus();
      toast("Touch and hold the box, then tap Paste");
    });
    pasteBox.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text");
      if (!text) return;
      e.preventDefault();
      pasteBox.value = "";
      runPaste(text);
    });
    sheet.querySelector("#sc-help").addEventListener("click", openShortcutHelp);
    sheet.querySelector("#url-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const go = sheet.querySelector("#url-go");
      go.disabled = true;
      go.textContent = "Importing…";
      const url = new FormData(e.target).get("url");
      const out = await attempt(() => api("POST", "api/recipes/import-url", { url }).catch((err) => {
        if (!err.data?.blocked) throw err;
        openBlocked(url);
      }));
      go.disabled = false;
      go.textContent = "Import";
      if (out) {
        closeSheet();
        if (out.existing) toast("You already have this recipe");
        location.hash = `#/recipe/${out.id}`;
      }
    });
    // Pasted words or a PDF: the recipe opens so it can be checked, since reading plain text is a best guess.
    const opened = (out) => {
      closeSheet();
      toast("Recipe added. Check it over, and tap ✎ to fix anything.");
      location.hash = `#/recipe/${out.id}`;
    };
    sheet.querySelector("#text-go").addEventListener("click", async (e) => {
      const text = sheet.querySelector("#text-box").value;
      if (!text.trim()) { sheet.querySelector("#text-box").focus(); return toast("Paste the recipe's words first", true); }
      e.target.disabled = true;
      e.target.textContent = "Reading…";
      const out = await attempt(() => api("POST", "api/recipes/import-text", { text }));
      e.target.disabled = false;
      e.target.textContent = "Add from text";
      if (out) opened(out);
    });
    sheet.querySelector("#pdf").addEventListener("change", async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const fd = new FormData();
      fd.append("file", file);
      toast("Reading the PDF…");
      const out = await attempt(() => api("POST", "api/recipes/import-file", fd));
      e.target.value = "";
      if (out && out.ids.length) opened({ id: out.ids[0] });
    });
    sheet.querySelector("#file").addEventListener("change", async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const fd = new FormData();
      fd.append("file", file);
      toast("Importing recipes…");
      const out = await attempt(() => api("POST", "api/recipes/import-file", fd));
      e.target.value = "";
      if (!out) return;
      closeSheet();
      const msg = `Imported ${out.imported} ${out.imported === 1 ? "recipe" : "recipes"}`;
      if (out.problems.length) {
        toast(`${msg}. ${out.problems.length} couldn't be read.`, !out.imported);
        console.warn("Import problems:", out.problems);
      } else toast(msg);
      loadRecipes();
    });
  });
}

let wakeLock = null;
async function setWake(on, quiet = false) {
  try {
    if (on) {
      if (wakeLock && !wakeLock.released) return;
      if ("wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen");
      else if (!quiet) toast("This phone won't let the page keep the screen on.", true);
    } else if (wakeLock) { const w = wakeLock; wakeLock = null; await w.release(); }
  } catch {
    if (!quiet) toast("This phone won't let the page keep the screen on.", true);
  }
}

// When to start a recipe that takes `mins` so it's ready at `ready` ("17:00"). `now` is minutes since midnight.
function startBy(ready, mins, now) {
  const say = (m) => { m = ((m % 1440) + 1440) % 1440; const h = Math.floor(m / 60); return `${h % 12 || 12}:${String(m % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; };
  const [h, m] = ready.split(":").map(Number), end = h * 60 + m, start = end - mins, back = Math.ceil(-start / 1440);
  return { at: say(start) + (back > 1 ? `, ${back} days before` : back > 0 ? " the day before" : ""), late: now > start && now < end ? `That's already past. If you start now, it's ready about ${say(now + mins)}${now + mins >= 1440 ? " tomorrow" : ""}.` : "" };
}
const readyBy = { get: () => { const t = localStorage.getItem("readyBy"); return /^\d\d:\d\d$/.test(t) ? t : "17:00"; }, set: (t) => localStorage.setItem("readyBy", t) };  // Kitchen List and Family Panel share this

async function renderRecipe(id) {
  $("#view").innerHTML = `<div class="empty">Loading…</div>`;
  let r;
  try {
    r = await api("GET", `api/recipes/${id}`);
  } catch (e) {
    $("#view").innerHTML = `<button class="back" onclick="location.hash='#/recipes'">${ICON.back} Recipes</button>
      <div class="empty"><strong>Can't open this recipe</strong>${esc(e.message)}</div>`;
    return;
  }
  const selected = new Set(r.ingredients.map((x, i) => (x.startsWith("#") ? null : i)).filter((i) => i !== null));
  const facts = [];
  if (r.servings) facts.push(`<li>Makes <b>${esc(r.servings)}</b></li>`);
  if (r.prep_time) facts.push(`<li>Prep <b>${fmtMinutes(r.prep_time)}</b></li>`);
  if (r.cook_time) facts.push(`<li>Cook <b>${fmtMinutes(r.cook_time)}</b></li>`);
  if (r.total_time) facts.push(`<li>Total <b>${fmtMinutes(r.total_time)}</b></li>`);
  const ings = r.ingredients.map((x, i) => x.startsWith("#")
    ? `<div class="ing-group">${esc(x.replace(/^#+\s*/, ""))}</div>`
    : `<label class="ing"><input type="checkbox" data-i="${i}" checked><span>${esc(x)}</span></label>`).join("");
  const listOpts = S.lists.map((l) => `<option value="${l.id}" ${l.id === S.listId ? "selected" : ""}>${esc(l.name)}</option>`).join("");

  $("#view").innerHTML = `
    <div class="top-row" style="padding-top:6px">
      <button class="back" id="back">${ICON.back} Recipes</button>
      <span style="flex:1"></span>
      <button class="icon-btn" id="fav" aria-label="${r.favorite ? "Remove from favorites" : "Add to favorites"}" aria-pressed="${r.favorite}"><svg viewBox="0 0 24 24"${r.favorite ? ' class="heart-on"' : ""}><path d="M12 20S4 15 4 9.2A4.2 4.2 0 0 1 12 7a4.2 4.2 0 0 1 8 2.2C20 15 12 20 12 20z"/></svg></button>
      <a class="icon-btn" href="#/recipe/${r.id}/edit" aria-label="Edit recipe">${ICON.edit}</a>
    </div>
    <!-- The two things you came to do sit above the photo, so a tall photo never pushes them off screen. -->
    <div class="recipe-actions recipe-actions-top">
      <a class="btn-sticker cook-go" href="#/recipe/${r.id}/cook">${ICON.pot} Start cooking</a>
      <button class="btn plan-btn${r.planned_at ? " btn-primary" : ""}" id="plan" aria-pressed="${!!r.planned_at}">
        ${r.planned_at ? `${ICON.check} Want to cook` : `${ICON.plus} Want to cook`}</button>
    </div>
    ${r.planned_at && r.planned_by && r.planned_by !== S.me ? `<small class="plan-by">Picked by ${esc(r.planned_by)}</small>` : ""}
    ${r.image ? `<div class="recipe-hero"><img src="images/${esc(r.image)}" alt=""></div>` : ""}
    <h1 class="recipe-title">${esc(r.title)}</h1>
    <div class="rate-row"><span id="stars">${starPicker(r.rating)}</span>
      <a href="#/history">${r.made_count ? `Made ${r.made_count === 1 ? "once" : r.made_count === 2 ? "twice" : `${r.made_count} times`}, last ${fmtDay(r.last_made)}` : ""}</a></div>
    ${facts.length ? `<ul class="facts">${facts.join("")}</ul>` : ""}
    ${recipeTime(r) ? `<div class="ready"><label>Ready by <input type="time" id="ready" value="${readyBy.get()}"></label><p role="status" id="start-by"></p></div>`
      : `<p class="recipe-desc">Add prep and cook times to see when to start. <a href="#/recipe/${r.id}/edit">Edit recipe</a></p>`}
    ${r.description ? `<p class="recipe-desc">${esc(r.description)}</p>` : ""}
    ${r.source_url ? `<p class="source">From <a href="${esc(r.source_url)}" target="_blank" rel="noopener">${esc(new URL(r.source_url, location.href).hostname.replace(/^www\./, ""))}</a></p>` : ""}
    ${r.tags.length ? `<div class="tags">${r.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div>` : ""}

    <h2 class="section-h">Ingredients
      ${selected.size ? `<button class="link-btn" id="sel-toggle">Select none</button>` : ""}</h2>
    <div id="ings">${ings || '<p class="recipe-desc">No ingredients yet.</p>'}</div>
    ${selected.size ? `<div class="add-ings">
      <label class="visually-hidden" for="to-list">List</label>
      <select id="to-list">${listOpts}</select>
      <button class="btn-sticker" id="add-ings"></button>
    </div>` : ""}

    ${r.instructions.length ? `<h2 class="section-h">Steps</h2>
      <ol class="steps" id="steps">${r.instructions.map((s) => s.startsWith("#")
        ? `<li class="step-group">${esc(s.replace(/^#+\s*/, ""))}</li>`
        : `<li>${esc(s)}</li>`).join("")}</ol>` : ""}
    ${r.notes ? `<h2 class="section-h">Notes</h2><p class="notes">${esc(r.notes)}</p>` : ""}
    <label class="toggle"><input type="checkbox" id="wake"> Keep the screen on while cooking</label>`;

  const ready = $("#ready");
  const paintStart = () => {
    const d = new Date(), s = ready.value && startBy(ready.value, recipeTime(r), d.getHours() * 60 + d.getMinutes());
    const html = s ? `Start by <b>${s.at}</b>${s.late ? `<small>${s.late}</small>` : ""}` : "Pick a time";
    if ($("#start-by").innerHTML !== html) $("#start-by").innerHTML = html;
  };
  if (ready) {
    paintStart();
    ready.addEventListener("input", () => { if (ready.value) readyBy.set(ready.value); paintStart(); });
    const tick = setInterval(() => (ready.isConnected ? paintStart() : clearInterval(tick)), 20000);
  }

  const paintBtn = () => {
    const b = $("#add-ings");
    if (!b) return;
    const name = $("#to-list").selectedOptions[0]?.textContent || "list";
    b.textContent = selected.size ? `Add ${selected.size} to ${name}` : "Pick ingredients to add";
    b.disabled = !selected.size;
    const t = $("#sel-toggle");
    if (t) t.textContent = selected.size ? "Select none" : "Select all";
  };
  paintBtn();
  $("#back").addEventListener("click", () => (history.length > 1 ? history.back() : (location.hash = "#/recipes")));
  $("#ings").addEventListener("change", (e) => {
    const i = Number(e.target.dataset.i);
    e.target.checked ? selected.add(i) : selected.delete(i);
    e.target.closest(".ing").classList.toggle("off", !e.target.checked);
    paintBtn();
  });
  $("#sel-toggle")?.addEventListener("click", () => {
    const all = !selected.size;
    document.querySelectorAll("#ings input").forEach((cb) => {
      cb.checked = all;
      cb.closest(".ing").classList.toggle("off", !all);
      all ? selected.add(Number(cb.dataset.i)) : selected.delete(Number(cb.dataset.i));
    });
    paintBtn();
  });
  $("#to-list")?.addEventListener("change", paintBtn);
  $("#add-ings")?.addEventListener("click", async () => {
    const listId = Number($("#to-list").value);
    const lines = [...selected].sort((a, b) => a - b).map((i) => r.ingredients[i]);
    const out = await attempt(() => api("POST", `api/recipes/${r.id}/to-list`, { list_id: listId, ingredients: lines }));
    if (!out) return;
    const name = $("#to-list").selectedOptions[0].textContent;
    toast(`Added ${out.added + out.merged} to ${name}${out.merged ? ` (${out.merged} combined with items already there)` : ""}`);
    refresh();
  });
  $("#steps")?.addEventListener("click", (e) => e.target.closest("li:not(.step-group)")?.classList.toggle("done"));
  $("#wake").addEventListener("change", (e) => setWake(e.target.checked));
  $("#stars").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-rate]");
    if (!b) return;
    const now = await rate(r.id, Number(b.dataset.rate), r.rating);
    if (now === undefined) return;
    r.rating = now;
    $("#stars").innerHTML = starPicker(now);
    $(`#stars [data-rate="${b.dataset.rate}"]`).focus();
  });
  $("#fav").addEventListener("click", async () => {
    const ok = await attempt(() => api("PATCH", `api/recipes/${r.id}`, { favorite: !r.favorite }));
    if (ok) renderRecipe(r.id);
  });
  $("#plan").addEventListener("click", async () => {
    const on = !r.planned_at;
    const ok = on ? await attempt(() => api("PUT", `api/recipes/${r.id}/planned`, { planned: true })) : await takeOff(r);
    if (!ok) return;
    if (on) toast("Added to Coming up");
    S.recipes = null;
    renderRecipe(r.id);
    refresh();
  });
}

// ---- coming up: the want-to-cook list, and shopping for it --------------------
async function renderComingUp() {
  $("#view").innerHTML = `<div class="empty">Loading…</div>`;
  let recipes;
  try {
    recipes = (await api("GET", "api/planned")).recipes;
  } catch (e) {
    $("#view").innerHTML = `<div class="empty"><strong>Can't load Coming up</strong>${esc(e.message)}</div>`;
    return;
  }
  if (route().name !== "coming-up") return;
  const back = `<div class="top-row" style="padding-top:6px"><button class="back" id="back">${ICON.back} Cook</button></div>`;
  if (!recipes.length) {
    $("#view").innerHTML = back + `<h1 class="recipe-title">Coming up</h1>
      <div class="empty"><strong>Nothing coming up</strong>Open a recipe and tap Want to cook. It shows up here,
        and you can add everything you need to a list in one go.</div>`;
    $("#back").addEventListener("click", () => (location.hash = "#/cook"));
    return;
  }
  // selected: recipe id -> Set of ingredient indexes. Everything starts ticked; untick what's in the cupboard.
  const selected = new Map(recipes.map((r) => [r.id,
    new Set(r.ingredients.map((x, i) => (x.startsWith("#") ? null : i)).filter((i) => i !== null))]));
  const listOpts = S.lists.map((l) => `<option value="${l.id}" ${l.id === S.listId ? "selected" : ""}>${esc(l.name)}</option>`).join("");
  $("#view").innerHTML = back + `<div id="cu">
    <h1 class="recipe-title">Shop for Coming up</h1>
    <p class="recipe-desc">Untick what you already have, then add the rest to a list.</p>
    ${recipes.map((r) => `
      <section class="plan" data-r="${r.id}">
        <div class="plan-head">
          <h2><a href="#/recipe/${r.id}">${esc(r.title)}</a></h2>
          <button class="link-btn" data-cooked="${r.id}">Cooked it</button>
        </div>
        ${wantNote(r) ? `<small class="plan-by">${wantNote(r)}</small>` : ""}
        ${r.ingredients.map((x, i) => x.startsWith("#")
          ? `<div class="ing-group">${esc(x.replace(/^#+\s*/, ""))}</div>`
          : `<label class="ing"><input type="checkbox" data-r="${r.id}" data-i="${i}" checked><span>${esc(x)}</span></label>`).join("")
          || '<p class="recipe-desc">No ingredients written down.</p>'}
      </section>`).join("")}
    <div class="add-ings">
      <label class="visually-hidden" for="to-list">List</label>
      <select id="to-list">${listOpts}</select>
      <button class="btn-sticker" id="add-ings"></button>
    </div></div>`;

  const total = () => [...selected.values()].reduce((n, s) => n + s.size, 0);
  const paintBtn = () => {
    const b = $("#add-ings");
    const name = $("#to-list").selectedOptions[0]?.textContent || "list";
    b.textContent = total() ? `Add ${total()} to ${name}` : "Pick ingredients to add";
    b.disabled = !total();
  };
  paintBtn();
  $("#back").addEventListener("click", () => (location.hash = "#/cook"));
  $("#to-list").addEventListener("change", paintBtn);
  // Listen on #cu, not #view: #view outlives this page and would pile up listeners.
  $("#cu").addEventListener("change", (e) => {
    const cb = e.target.closest("input[data-r]");
    if (!cb) return;
    const set = selected.get(Number(cb.dataset.r));
    cb.checked ? set.add(Number(cb.dataset.i)) : set.delete(Number(cb.dataset.i));
    cb.closest(".ing").classList.toggle("off", !cb.checked);
    paintBtn();
  });
  $("#cu").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-cooked]");
    if (!b) return;
    const r = recipes.find((x) => x.id === Number(b.dataset.cooked));
    if (await cookedIt(r)) askRating(r);
  });
  $("#add-ings").addEventListener("click", async () => {
    const btn = $("#add-ings");
    btn.disabled = true;
    const listId = Number($("#to-list").value);
    const name = $("#to-list").selectedOptions[0].textContent;
    let added = 0, merged = 0;
    for (const r of recipes) {
      const lines = [...selected.get(r.id)].sort((a, b) => a - b).map((i) => r.ingredients[i]);
      if (!lines.length) continue;
      // One request per recipe, so each item on the list says which meal it's for.
      const out = await attempt(() => api("POST", `api/recipes/${r.id}/to-list`, { list_id: listId, ingredients: lines }));
      if (!out) { btn.disabled = false; refresh(); return; }
      added += out.added; merged += out.merged;
    }
    toast(`Added ${added + merged} to ${name}${merged ? ` (${merged} combined with items already there)` : ""}`);
    location.hash = "#/";
  });
}

// ---- Cook tab: what we want to cook, one tap from cooking it ----------------------
async function renderCookList() {
  if (!$("#cook-list")) {
    $("#view").innerHTML = `
      <header class="top"><div class="top-row"><h1 class="title">Cook</h1><a class="btn top-btn" href="#/history">History</a></div></header>
      <div id="cook-list"><div class="empty">Loading…</div></div>`;
  }
  let recipes;
  try {
    recipes = (await api("GET", "api/planned")).recipes;
  } catch (e) {
    $("#cook-list").innerHTML = `<div class="empty"><strong>Can't load what's coming up</strong>${esc(e.message)}</div>`;
    return;
  }
  const box = $("#cook-list");
  if (!box || route().name !== "cook") return;
  if (!recipes.length) {
    box.innerHTML = `<div class="empty"><strong>Nothing to cook yet</strong>Open a recipe and tap
      <b>Want to cook</b>. It shows up here for everyone in the house.
      <p><a class="btn" href="#/recipes" style="display:inline-flex;align-items:center;text-decoration:none">Go to recipes</a></p></div>`;
    return;
  }
  box.innerHTML = `
    <a class="plan-banner" href="#/coming-up">
      <span><b>${recipes.length} ${recipes.length === 1 ? "meal" : "meals"} coming up.</b> Add what you need to a list.</span>
      <span class="plan-banner-go">Shop for these ›</span></a>
    <ul class="cook-rows">${recipes.map((r) => `
      <li class="cook-row">
        <a class="cook-row-main" href="#/recipe/${r.id}">
          <span class="cook-thumb">${r.image ? `<img src="images/${esc(r.image)}" alt="" loading="lazy">` : esc(r.title.trim()[0] || "?").toUpperCase()}</span>
          <span class="cook-row-text"><b>${esc(r.title)}</b>
            <small>${[recipeTime(r) && fmtMinutes(recipeTime(r)), wantNote(r)].filter(Boolean).join(" · ")}</small></span>
        </a>
        <div class="cook-row-actions">
          <a class="btn-sticker cook-go" href="#/recipe/${r.id}/cook">${ICON.pot} Cook</a>
          <button class="link-btn" data-cooked="${r.id}">Cooked it</button>
          <button class="link-btn quiet" data-off="${r.id}">Not making it</button>
        </div>
      </li>`).join("")}</ul>`;
  box.querySelectorAll("[data-cooked]").forEach((b) => b.addEventListener("click", async () => {
    const r = recipes.find((x) => x.id === Number(b.dataset.cooked));
    if (await cookedIt(r)) { renderCookList(); askRating(r); }
  }));
  box.querySelectorAll("[data-off]").forEach((b) => b.addEventListener("click", async () => {
    if (await takeOff(recipes.find((x) => x.id === Number(b.dataset.off)))) { refresh(); renderCookList(); }
  }));
}

// ---- history: what we made, and what we meant to make ------------------------------
const fmtDay = (iso) => {
  const d = new Date(iso);
  return d.toLocaleDateString([], { month: "short", day: "numeric", ...(d.getFullYear() !== new Date().getFullYear() && { year: "numeric" }) });
};
const wantNote = (r) => [r.planned_by && r.planned_by !== S.me && `Picked by ${esc(r.planned_by)}`,
  r.shopped_at && `Groceries added ${fmtDay(r.shopped_at)}`].filter(Boolean).join(" · ");
const HISTORY = [["all", "All"], ["made", "Made"], ["missed", "Didn't make"]];

async function renderHistory() {
  if (!$("#history")) {
    $("#view").innerHTML = `
      <header class="top"><button class="back" id="back">${ICON.back} Cook</button>
        <h1 class="title">History</h1>
        <div class="star-filter" id="h-show" role="group" aria-label="Show">${HISTORY.map(([k, label]) =>
          `<button class="chip" data-show="${k}" aria-pressed="${k === S.historyShow}">${label}</button>`).join("")}</div></header>
      <div id="history"><div class="empty">Loading…</div></div>`;
    $("#back").addEventListener("click", () => (location.hash = "#/cook"));
    $("#h-show").addEventListener("click", (e) => {
      const b = e.target.closest("[data-show]");
      if (!b) return;
      S.historyShow = b.dataset.show;
      document.querySelectorAll("#h-show .chip").forEach((c) => c.setAttribute("aria-pressed", c === b));
      paintHistory();
    });
    $("#history").addEventListener("click", onHistoryClick);
  }
  const out = await attempt(() => api("GET", "api/history"));
  if (!out || !$("#history")) return;
  S.history = out.entries;
  paintHistory();
}

function paintHistory() {
  const rows = (S.history || []).filter((h) => S.historyShow === "all" || h.made === (S.historyShow === "made"));
  if (!rows.length) {
    $("#history").innerHTML = S.historyShow === "missed"
      ? `<div class="empty"><strong>Nothing you skipped</strong>Meals that come off Want to cook without being made show up here.</div>`
      : `<div class="empty"><strong>Nothing here yet</strong>Tap <b>Cooked it</b> when a meal is done and it's kept here, with the date.</div>`;
    return;
  }
  let month = "", html = "";
  for (const h of rows) {
    const d = new Date(h.ended_at), m = d.toLocaleDateString([], { month: "long", year: "numeric" });
    if (m !== month) { html += `${month ? "</ul>" : ""}<h2 class="section-h">${m}</h2><ul class="cook-rows">`; month = m; }
    const facts = h.made ? [h.rating && starsText(h.rating)]
      : [h.shopped_at ? `<b class="bought">Groceries added ${fmtDay(h.shopped_at)}</b>` : h.wanted_at && `Wanted ${fmtDay(h.wanted_at)}`];
    const main = `<span class="cook-thumb">${h.image ? `<img src="images/${esc(h.image)}" alt="" loading="lazy">` : esc(h.title.trim()[0] || "?").toUpperCase()}</span>
      <span class="cook-row-text"><b>${esc(h.title)}</b>
        <small>${[`${h.made ? "Made" : "Taken off"} ${fmtDay(h.ended_at)}`, ...facts, !h.recipe_id && "Recipe deleted"].filter(Boolean).join(" · ")}</small></span>`;
    html += `<li class="cook-row h-row" data-h="${h.id}">
      ${h.recipe_id ? `<a class="cook-row-main" href="#/recipe/${h.recipe_id}">${main}</a>` : `<div class="cook-row-main">${main}</div>`}
      <div class="cook-row-actions">
        ${h.recipe_id ? `<button class="again${h.planned_at ? " on" : ""}" data-again aria-pressed="${!!h.planned_at}"
          aria-label="Want to cook ${esc(h.title)}">${h.planned_at ? ICON.check : ICON.plus}</button>` : ""}
        <button class="icon-btn" data-fix aria-label="Change ${esc(h.title)}">${ICON.edit}</button>
      </div></li>`;
  }
  $("#history").innerHTML = html + "</ul>";
}

async function onHistoryClick(e) {
  const again = e.target.closest("[data-again]"), fix = e.target.closest("[data-fix]");
  if (!again && !fix) return;
  const h = S.history.find((x) => x.id === Number(e.target.closest("[data-h]").dataset.h));
  if (again) {
    if (h.planned_at) return toast(`${h.title} is already on Want to cook`);
    const ok = await attempt(() => api("PUT", `api/recipes/${h.recipe_id}/planned`, { planned: true }));
    if (ok) { toast(`${h.title} is on Want to cook`); S.recipes = null; refresh(); }
    return;
  }
  const d = new Date(h.ended_at), pad = (n) => String(n).padStart(2, "0");
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  openSheet(`
    <h2>${esc(h.title)}</h2>
    <form id="h-form">
      <div class="field"><span>What happened</span><div class="chips" id="h-made">
        <button type="button" class="chip" data-made="1" aria-pressed="${h.made}">We made it</button>
        <button type="button" class="chip" data-made="0" aria-pressed="${!h.made}">Didn't make it</button></div></div>
      <label class="field"><span>Date</span><input type="date" name="day" value="${day}" required></label>
      <div class="actions"><button class="btn btn-primary" type="submit">Save</button>
        <button class="btn btn-danger" type="button" id="h-del">Remove from history</button></div>
    </form>`, (sheet) => {
    let made = h.made;
    sheet.querySelector("#h-made").addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-made]");
      if (!b) return;
      made = b.dataset.made === "1";
      sheet.querySelectorAll("[data-made]").forEach((c) => c.setAttribute("aria-pressed", c === b));
    });
    sheet.querySelector("#h-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const picked = new FormData(ev.target).get("day");
      const ok = await attempt(() => api("PATCH", `api/history/${h.id}`, { made, ...(picked !== day && { day: picked }) }));
      if (ok) { closeSheet(); refresh(); }
    });
    sheet.querySelector("#h-del").addEventListener("click", async () => {
      const ok = await attempt(() => api("DELETE", `api/history/${h.id}`));
      if (ok) { closeSheet(); toast(`Removed ${h.title} from history`); refresh(); }
    });
  });
}

// ---- cook mode: big ingredients and steps, screen kept on, progress remembered ----
async function renderCooking(id) {
  $("#view").innerHTML = `<div class="empty">Loading…</div>`;
  let r;
  try {
    r = await api("GET", `api/recipes/${id}`);
  } catch (e) {
    $("#view").innerHTML = `<button class="back" onclick="location.hash='#/cook'">${ICON.back} Cook</button>
      <div class="empty"><strong>Can't open this recipe</strong>${esc(e.message)}</div>`;
    return;
  }
  if (route().name !== "cooking" || route().id !== id) return;
  // Ticks survive the screen locking or a trip to another app; they clear when you finish.
  const key = `cook:${id}`;
  const saved = JSON.parse(sessionStorage.getItem(key) || "{}");
  const ingDone = new Set(saved.ings || []), stepDone = new Set(saved.steps || []);
  const save = () => sessionStorage.setItem(key, JSON.stringify({ ings: [...ingDone], steps: [...stepDone] }));
  const facts = [r.servings && `Makes ${esc(r.servings)}`, recipeTime(r) && fmtMinutes(recipeTime(r))].filter(Boolean);
  const head = (x) => esc(x.replace(/^#+\s*/, ""));

  $("#view").innerHTML = `
    <header class="cook-top">
      <button class="icon-btn" id="cook-exit" aria-label="Stop cooking">${ICON.close}</button>
      <div class="cook-top-text"><h1>${esc(r.title)}</h1>${facts.length ? `<small>${facts.join(" · ")}</small>` : ""}</div>
    </header>
    <div class="cook-cols">
      <section class="cook-ings" aria-labelledby="ci-h">
        <h2 id="ci-h" class="cook-h">Ingredients</h2>
        ${r.ingredients.map((x, i) => x.startsWith("#") ? `<div class="ing-group">${head(x)}</div>`
          : `<button class="cook-ing${ingDone.has(i) ? " done" : ""}" data-i="${i}" aria-pressed="${ingDone.has(i)}">${esc(x)}</button>`).join("")
          || '<p class="recipe-desc">No ingredients written down.</p>'}
      </section>
      <section class="cook-steps-wrap" aria-labelledby="cs-h">
        <h2 id="cs-h" class="cook-h">Steps <small>Tap a step when it's done</small></h2>
        <ol class="steps cook-steps" id="cook-steps">${r.instructions.map((s, i) => s.startsWith("#")
          ? `<li class="step-group">${head(s)}</li>`
          : `<li data-i="${i}" class="${stepDone.has(i) ? "done" : ""}">${esc(s)}</li>`).join("")}</ol>
        ${r.instructions.length ? "" : '<p class="recipe-desc">No steps written down.</p>'}
        ${r.notes ? `<h2 class="cook-h">Notes</h2><p class="notes">${esc(r.notes)}</p>` : ""}
        <div class="cook-end">
          <button class="btn-sticker" id="cook-cooked">Cooked it</button>
          <button class="btn" id="cook-finish">Close</button>
          <button class="link-btn" id="cook-reset">Start over</button>
        </div>
      </section>
    </div>`;

  // The next step to do gets the yellow marker, so a glance from the stove finds your place.
  const markNext = () => {
    const lis = [...document.querySelectorAll("#cook-steps li[data-i]")];
    lis.forEach((li) => li.classList.remove("next"));
    lis.find((li) => !li.classList.contains("done"))?.classList.add("next");
  };
  markNext();
  setWake(true, true);  // cook mode always tries; phones that can't just carry on

  const leave = () => (history.length > 1 ? history.back() : (location.hash = `#/recipe/${id}`));
  $("#cook-exit").addEventListener("click", leave);
  $("#cook-finish").addEventListener("click", () => { sessionStorage.removeItem(key); leave(); });
  $("#cook-reset").addEventListener("click", () => { sessionStorage.removeItem(key); renderCooking(id); });
  $("#cook-cooked").addEventListener("click", async () => {
    if (!await cookedIt(r)) return;
    sessionStorage.removeItem(key);
    addEventListener("hashchange", () => askRating(r), { once: true });  // after the Cook tab is drawn
    location.hash = "#/cook";
  });
  document.querySelector(".cook-ings").addEventListener("click", (e) => {
    const b = e.target.closest(".cook-ing");
    if (!b) return;
    const i = Number(b.dataset.i);
    const on = !ingDone.has(i);
    on ? ingDone.add(i) : ingDone.delete(i);
    b.classList.toggle("done", on);
    b.setAttribute("aria-pressed", on);
    save();
  });
  $("#cook-steps").addEventListener("click", (e) => {
    const li = e.target.closest("li[data-i]");
    if (!li) return;
    const i = Number(li.dataset.i);
    const on = !stepDone.has(i);
    on ? stepDone.add(i) : stepDone.delete(i);
    li.classList.toggle("done", on);
    save();
    markNext();
  });
}
// The phone drops the screen-on lock whenever the app is put away; take it again on return.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && route().name === "cooking") setWake(true, true);
});

async function renderEditor(id) {
  let r = { title: "", servings: "", prep_time: null, cook_time: null, total_time: null, ingredients: [],
            instructions: [], notes: "", tags: [], source_url: "", description: "", image: null };
  if (id) {
    try { r = await api("GET", `api/recipes/${id}`); }
    catch (e) { $("#view").innerHTML = `<div class="empty"><strong>Can't open this recipe</strong>${esc(e.message)}</div>`; return; }
  }
  $("#view").innerHTML = `
    <div class="top-row" style="padding-top:6px">
      <button class="back" id="back">${ICON.back} ${id ? "Recipe" : "Recipes"}</button>
    </div>
    <h1 class="recipe-title">${id ? "Edit recipe" : "New recipe"}</h1>
    <form id="editor">
      <label class="field"><span>Name</span><input name="title" value="${esc(r.title)}" required maxlength="200"></label>
      <label class="field"><span>Short description</span><input name="description" value="${esc(r.description)}"></label>
      <label class="field"><span>Makes</span><input name="servings" value="${esc(r.servings)}" placeholder="4 servings"></label>
      <div class="field-row">
        <label class="field"><span>Prep</span><input name="prep_time" value="${esc(fmtMinutes(r.prep_time))}" placeholder="15 min"></label>
        <label class="field"><span>Cook</span><input name="cook_time" value="${esc(fmtMinutes(r.cook_time))}" placeholder="1 hr"></label>
        <label class="field"><span>Total</span><input name="total_time" value="${esc(fmtMinutes(r.total_time))}" placeholder="1 hr 15 min"></label>
      </div>
      <label class="field"><span>Ingredients</span>
        <textarea name="ingredients" rows="8" placeholder="2 cups flour&#10;1 tsp salt&#10;# For the sauce&#10;1 can tomatoes">${esc(r.ingredients.join("\n"))}</textarea>
        <small>One per line. Start a line with # to make a heading, like # For the sauce.</small></label>
      <label class="field"><span>Steps</span>
        <textarea name="instructions" rows="8">${esc(r.instructions.join("\n"))}</textarea>
        <small>One step per line. Start a line with # to make a heading, like # Make the dough.</small></label>
      <label class="field"><span>Notes</span><textarea name="notes" rows="3">${esc(r.notes)}</textarea></label>
      <label class="field"><span>Tags</span><input name="tags" value="${esc(r.tags.join(", "))}" placeholder="Dinner, Chicken, Quick"><small>Separate with commas.</small></label>
      <label class="field"><span>Link to the original</span><input name="source_url" type="url" value="${esc(r.source_url || "")}"></label>
      <label class="field"><span>Photo</span><input name="photo" type="file" accept="image/*"></label>
      <div class="actions">
        <button class="btn btn-primary" type="submit">Save recipe</button>
        ${id ? '<button class="btn btn-danger" type="button" id="del">Delete recipe</button>' : ""}
      </div>
    </form>`;
  $("#back").addEventListener("click", () => history.back());
  $("#editor").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const lines = (k) => String(f.get(k) || "").split("\n").map((s) => s.trim()).filter(Boolean);
    const body = {
      title: f.get("title").trim(), description: f.get("description"), servings: f.get("servings"),
      prep_time: f.get("prep_time") || null, cook_time: f.get("cook_time") || null, total_time: f.get("total_time") || null,
      ingredients: lines("ingredients"), instructions: lines("instructions"), notes: f.get("notes"),
      tags: String(f.get("tags") || "").split(",").map((s) => s.trim()).filter(Boolean),
      source_url: f.get("source_url") || null,
    };
    const save = e.submitter;
    save.disabled = true;
    const out = await attempt(() => id ? api("PATCH", `api/recipes/${id}`, body) : api("POST", "api/recipes", body));
    if (!out) { save.disabled = false; return; }
    const rid = id || out.id;
    const photo = f.get("photo");
    if (photo && photo.size) {
      const fd = new FormData();
      fd.append("file", photo);
      await attempt(() => api("POST", `api/recipes/${rid}/photo`, fd));
    }
    toast("Recipe saved");
    location.replace(`#/recipe/${rid}`);
  });
  $("#del")?.addEventListener("click", async () => {
    if (!confirm(`Delete ${r.title}? This can't be undone.`)) return;
    const ok = await attempt(() => api("DELETE", `api/recipes/${id}`));
    if (ok) { toast(`Deleted ${r.title}`); S.recipes = null; location.replace("#/recipes"); }
  });
}

// ---- back to Family Panel ------------------------------------------------------
// Shown when this Home Assistant has the Family Panel app too. Moves Home Assistant to it, as its sidebar would.
(() => {
  let panel;
  try { panel = Object.keys(parent.document.querySelector("home-assistant").hass.panels).find((p) => /(^|_)family_panel$/.test(p)); } catch { /* opened outside Home Assistant */ }
  if (!panel) return;
  const link = $("#family");
  link.href = `/${panel}`;
  link.hidden = false;
  link.addEventListener("click", (ev) => {
    ev.preventDefault();
    parent.history.pushState(null, "", link.getAttribute("href"));
    parent.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
  });
})();

// ---- start -------------------------------------------------------------------
// Opened from the sidebar or the Shortcut, the address has no page in it: go back to the tab used last,
// so someone who was on Cook or Recipes lands there, and someone shopping lands on the list.
if (!location.hash.replace(/^#\/?/, "")) {
  const last = localStorage.getItem("lastTab");
  if (TABS.includes(last) && last !== "list") history.replaceState(null, "", `#/${last}`);
}
render();
refresh();
sync.connect();

// Quick Want to cook from the recipe grid, without opening the recipe. One listener on the page;
// the grid is repainted often, so buttons don't get their own.
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-plan]");
  if (!b) return;
  e.preventDefault();
  const id = Number(b.dataset.plan);
  const r = S.recipes?.find((x) => x.id === id);
  const on = !(r && r.planned_at);
  b.disabled = true;
  const ok = on ? await attempt(() => api("PUT", `api/recipes/${id}/planned`, { planned: true })) : await takeOff(r || { id, title: "Recipe" });
  b.disabled = false;
  if (!ok) return;
  if (on) toast(`${r ? r.title : "Recipe"} added to Want to cook`);
  loadRecipes();
  refresh();
});

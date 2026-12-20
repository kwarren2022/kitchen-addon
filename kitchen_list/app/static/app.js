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
  justDone: null,
};

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ICON = {
  check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  edit: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg>',
  down: '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
  back: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>',
};

// ---- network ---------------------------------------------------------------
class ApiError extends Error {}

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
    throw new ApiError(msg || `Something went wrong (error ${res.status}). Try again.`);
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
      S.lists = st.lists;
      S.listId = st.list_id;
      S.items = st.items;
      S.categories = st.categories;
      localStorage.setItem("listId", S.listId);
      const r = route();
      if (r.name === "list") paintList();
      if (r.name === "recipes") loadRecipes();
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
  if (h === "recipe/new") return { name: "editor", id: null };
  if ((m = h.match(/^recipe\/(\d+)\/edit$/))) return { name: "editor", id: Number(m[1]) };
  if ((m = h.match(/^recipe\/(\d+)$/))) return { name: "recipe", id: Number(m[1]) };
  return { name: "list" };
}

function render() {
  closeSheet();
  const r = route();
  const tab = r.name === "list" ? "list" : "recipes";
  document.querySelectorAll(".tabs a").forEach((a) =>
    a.dataset.tab === tab ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"));
  window.scrollTo(0, 0);
  if (r.name === "list") renderList();
  else if (r.name === "recipes") renderRecipes();
  else if (r.name === "recipe") renderRecipe(r.id);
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
  if (it.recipe_title && !it.checked) sub.push(`for ${esc(it.recipe_title)}`);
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

  if (!S.items.length) {
    body.innerHTML = `<div class="empty"><strong>Nothing on ${esc(list.name)} yet</strong>
      Type an item above, or open a recipe and add its ingredients.</div>`;
    return;
  }
  let html = "";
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
    </header>
    <div id="recipe-grid"></div>`;
  $("#add-recipe").addEventListener("click", openAddRecipe);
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

function paintRecipes() {
  const grid = $("#recipe-grid");
  if (!grid) return;
  if (!S.recipes.length) {
    grid.innerHTML = S.recipeQuery
      ? `<div class="empty"><strong>No recipes match "${esc(S.recipeQuery)}"</strong>Try another word, or an ingredient.</div>`
      : `<div class="empty"><strong>Your recipe box is empty</strong>Paste a link from any recipe site, or import your Mela or Paprika recipes.</div>`;
    return;
  }
  grid.innerHTML = `<div class="grid">${S.recipes.map((r) => `
    <a class="card" href="#/recipe/${r.id}">
      <div class="card-img">${r.image ? `<img src="images/${esc(r.image)}" alt="" loading="lazy">` : esc(r.title.trim()[0] || "?").toUpperCase()}</div>
      <h3>${r.favorite ? "★ " : ""}${esc(r.title)}</h3>
      ${recipeTime(r) ? `<p>${fmtMinutes(recipeTime(r))}</p>` : ""}
    </a>`).join("")}</div>`;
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
    <label class="field"><span>From another app</span>
      <input type="file" id="file" accept=".melarecipes,.melarecipe,.paprikarecipes,.paprikarecipe,.json,.zip">
      <small>Export your recipes from Mela or Paprika, save the file to your phone, then pick it here.</small>
    </label>
    <hr class="divider">
    <a class="btn" href="#/recipe/new" style="display:inline-flex;align-items:center;text-decoration:none">Write a recipe</a>`,
  (sheet) => {
    sheet.querySelector("#url-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const go = sheet.querySelector("#url-go");
      go.disabled = true;
      go.textContent = "Importing…";
      const out = await attempt(() => api("POST", "api/recipes/import-url", { url: new FormData(e.target).get("url") }));
      go.disabled = false;
      go.textContent = "Import";
      if (out) {
        closeSheet();
        if (out.existing) toast("You already have this recipe");
        location.hash = `#/recipe/${out.id}`;
      }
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
async function setWake(on) {
  try {
    if (on && "wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen");
    else if (wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch {
    toast("This phone won't let the page keep the screen on.", true);
  }
}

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
      <button class="icon-btn" id="fav" aria-label="${r.favorite ? "Remove from favorites" : "Add to favorites"}" aria-pressed="${r.favorite}" style="font-size:24px">${r.favorite ? "★" : "☆"}</button>
      <a class="icon-btn" href="#/recipe/${r.id}/edit" aria-label="Edit recipe">${ICON.edit}</a>
    </div>
    ${r.image ? `<div class="recipe-hero"><img src="images/${esc(r.image)}" alt=""></div>` : ""}
    <h1 class="recipe-title">${esc(r.title)}</h1>
    ${facts.length ? `<ul class="facts">${facts.join("")}</ul>` : ""}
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
  $("#fav").addEventListener("click", async () => {
    const ok = await attempt(() => api("PATCH", `api/recipes/${r.id}`, { favorite: !r.favorite }));
    if (ok) renderRecipe(r.id);
  });
}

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

// ---- start -------------------------------------------------------------------
render();
refresh();
sync.connect();

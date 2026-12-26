// The 3D house. Loaded only when somebody opens that page, because the 3D library is large.
import * as T from "./three-0.188.0.min.js";

const LOW = 50;        // inches: walls cut down, so the rooms show
const DOOR = 80, SILL = 34;
const FLOORS = ["#d9c7a3", "#c3d3c6", "#d5c0b4", "#bccbd6", "#cfc8dd", "#d8d3b0"];
const ICONS = {
  light: "M9 18h6M10 21h4M8.5 15.5a6 6 0 117 0V18h-7z", plug: "M9 3v5M15 3v5M6 8h12v3a6 6 0 01-12 0zM12 17v4",
  fan: "M12 12c-6-1-7-8-2-8 3 0 3 4 2 8zM12 12c6 1 7 8 2 8-3 0-3-4-2-8zM12 12c1-6 8-7 8-2 0 3-4 3-8 2zM12 12c-1 6-8 7-8 2 0-3 4-3 8-2z",
  speaker: "M6 3h12v18H6zM12 7v.01M12 11a3 3 0 100 6 3 3 0 000-6z", temperature: "M10 14V5a2 2 0 014 0v9a4 4 0 11-4 0z",
  supply: "M4 20h16M12 16V4M7 9l5-5 5 5", return: "M4 20h16M12 4v12M7 11l5 5 5-5",
  furnace: "M12 3c1 4 6 6 6 11a6 6 0 01-12 0c0-3 2-4 2-7 2 1 3 2 3 4 1-2 2-4 1-8z",
  thermostat: "M12 4a8 8 0 100 16 8 8 0 000-16zM12 12l3-4",
  camera: "M3 8h12v9H3zM15 11l6-3v9l-6-3z",
};

function inside([x, y], ring) {
  let is = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [a, b] = ring[i], [c, d] = ring[j];
    if (b > y !== d > y && x < (c - a) * (y - b) / (d - b) + a) is = !is;
  }
  return is;
}
const holds = (room, at) => inside(at, room.outer) && !room.holes.some((h) => inside(at, h));

function shapeOf(s) {
  const pts = (r) => r.map(([x, y]) => new T.Vector2(x, y)), shape = new T.Shape(pts(s.outer));
  shape.holes = s.holes.map((h) => new T.Path(pts(h)));
  return shape;
}

const AIR = { good: "#7fc6e6", some: "#ecd07e", poor: "#e08a78", right: "#7fc6e6", high: "#ecd07e", low: "#e08a78", none: "#b5b0a4",
  cold: "#6f9fdc", cool: "#a5c9ea", even: "#a8cf9f", warm: "#ecc27a", hot: "#e08a78" };
const STREAKS = 900, OUTSIDE = 160;

// on: { mark(id), room(ids), place(x, y), move(id, x, y), vent(id), space(room) }. The plan is in inches with z up; the screen has y up.
export function createHouse(on) {
  const host = document.createElement("div"), canvas = document.createElement("canvas"), layer = document.createElement("div");
  host.className = "house3d"; layer.className = "pins";
  canvas.setAttribute("aria-hidden", "true");  // everything it shows can also be reached through the buttons on top
  host.append(canvas, layer);
  const gl = new T.WebGLRenderer({ canvas, antialias: true });  // throws where 3D isn't available
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(28, 1, 1, 3000), plan = new T.Group();
  const controls = new T.OrbitControls(camera, canvas), ray = new T.Raycaster();
  controls.enableDamping = false; controls.maxPolarAngle = 0.95; controls.minDistance = 12; controls.maxDistance = 900;
  controls.screenSpacePanning = false; controls.zoomToCursor = true;
  plan.rotation.x = -Math.PI / 2; plan.scale.setScalar(1 / 12);
  const ground = new T.Mesh(new T.PlaneGeometry(20000, 20000), new T.MeshLambertMaterial());
  ground.position.z = -3; ground.material.depthWrite = false; ground.renderOrder = -2;  // drawn first, so nothing ever flickers against it
  const sky = new T.HemisphereLight("#ffffff", "#8a8a80", 2.1), sun = new T.DirectionalLight("#fff3dd", 1.5);
  sun.position.set(-40, 70, 45);
  scene.add(plan, sky, sun);
  const glowPicture = (() => {
    const c = document.createElement("canvas"); c.width = c.height = 128;
    const g = c.getContext("2d"), r = g.createRadialGradient(64, 64, 4, 64, 64, 64);
    r.addColorStop(0, "#ffcf6bdd"); r.addColorStop(1, "#ffcf6b00"); g.fillStyle = r; g.fillRect(0, 0, 128, 128);
    return new T.CanvasTexture(c);
  })();

  let model = null, floor = null, marks = [], editing = false, tall = false, level = false, dark = null, rooms = [], glows = [], pins = new Map(), names = [], wanted = 0, drag = null, pipes = null, laid = [], wide = false, around = [], lot = null, yard = null, yardKey = "";

  // ---- airflow: streaks that drift the way the air would
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let air = null, shown = null, vents = new Map(), streaks = null, bits = [], last = 0;
  const pick = (list) => list[Math.floor(Math.random() * list.length)];
  function fresh(b) {
    b.life = 1 + Math.random() * 4; b.age = 0;
    if (b.outside) {
      const [x0, y0, x1, y1] = air.around;
      b.x = x0 + Math.random() * (x1 - x0); b.y = y0 + Math.random() * (y1 - y0);
      return;
    }
    if (air.spouts && Math.random() < 0.6) {
      const s = pick(air.spouts), a = Math.random() * 7;
      if (s) { b.x = s[0] + Math.cos(a) * 14; b.y = s[1] + Math.sin(a) * 14; return; }
    }
    const way = Math.random() < 0.5 && air.inlets.length ? pick(air.inlets) : null;
    if (way) enter(b, way, way.rooms[0] < 0 ? 1 : 0); else [b.x, b.y] = air.flow.spot(pick(air.flow.list));
  }
  function enter(b, way, side) {  // just inside the room on that side of an opening
    const [x1, y1, x2, y2] = way.box, across = x2 - x1 > y2 - y1, t = 0.15 + Math.random() * 0.7;
    b.x = across ? x1 + t * (x2 - x1) : way.ends[side][0]; b.y = across ? way.ends[side][1] : y1 + t * (y2 - y1);
  }
  function velocity(b) {  // inches a second on screen: slow air is sped up so it can be seen
    if (b.outside) { const s = Math.min(90, air.wind * 30); return [air.toward[0] * s, air.toward[1] * s]; }
    const c = air.flow.cell(b.x, b.y);
    if (c < 0 || air.flow.room[c] < 0) return null;
    const u = air.flow.u[c], v = air.flow.v[c], s = Math.hypot(u, v);
    if (s < 1e-4) return [0, 0];
    const k = Math.min(110, 130 * Math.sqrt(s)) / s;
    return [u * k, v * k];
  }
  function drift(dt) {
    const at = streaks.geometry.attributes.position, tint = streaks.geometry.attributes.color;
    bits.forEach((b, i) => {
      b.age += dt;
      let v = b.age < b.life ? velocity(b) : null;
      if (v && !b.outside) {
        const c = air.flow.cell(b.x, b.y), way = air.ways[air.flow.way[c]];
        if (way && Math.random() < dt * 12) {  // through the opening, if the air is going that way
          const here = air.flow.room[c], side = way.rooms[0] === here ? 1 : 0, leaving = side ? way.flow > 0 : way.flow < 0;
          if (leaving) { if (way.rooms[side] < 0) v = null; else { enter(b, way, side); v = velocity(b); } }
        }
      }
      if (v) { b.x += v[0] * dt; b.y += v[1] * dt; if (b.outside && air.inside(b.x, b.y)) v = null; }
      if (!v) { fresh(b); v = [0, 0]; }
      const ink = b.outside ? air.ink : [1, 1, 1], reach = still.matches ? 0.9 : b.outside ? 0.35 : 0.6, show = Math.min(1, b.age * 3, (b.life - b.age) * 3) * (Math.hypot(...v) > 2 ? 1 : 0), z = b.outside ? 14 : 34;
      at.setXYZ(i * 2, b.x, b.y, z); at.setXYZ(i * 2 + 1, b.x - v[0] * reach, b.y - v[1] * reach, z);
      tint.setXYZW(i * 2, ...ink, show); tint.setXYZW(i * 2 + 1, ...ink, show * 0.15);
    });
    at.needsUpdate = tint.needsUpdate = true;
  }
  function blow(now) {
    if (!air || !host.isConnected || still.matches) { last = 0; return; }
    requestAnimationFrame(blow);
    if (now - last < 30) return;  // about 30 pictures a second is plenty, and kinder to a wall tablet
    drift(Math.min(0.1, (now - (last || now - 33)) / 1000)); last = now; draw();
  }
  function setAir(next) {
    const was = air;
    air = next && { ...next };
    if (streaks) streaks.visible = Boolean(air);
    if (!air) { for (const el of vents.values()) el.remove(); vents.clear(); return; }
    air.inlets = air.ways.filter((w) => w.outside && w.open && (w.rooms[0] < 0 ? w.flow : -w.flow) > 1e-4);
    const all = floor.walls.flatMap((w) => w.outer), xs = all.map((p) => p[0]), ys = all.map((p) => p[1]);
    air.around = [Math.min(...xs) - 200, Math.min(...ys) - 200, Math.max(...xs) + 200, Math.max(...ys) + 200];
    air.inside = (x, y) => floor.walls.some((w) => inside([x, y], w.outer)) || rooms.some((r) => inside([x, y], r.outer));
    const c = new T.Color(dark ? "#ffffff" : "#0b3a5c"); air.ink = [c.r, c.g, c.b];
    if (!streaks) {
      const g = new T.BufferGeometry(), n = (STREAKS + OUTSIDE) * 2;
      g.setAttribute("position", new T.BufferAttribute(new Float32Array(n * 3), 3)); g.setAttribute("color", new T.BufferAttribute(new Float32Array(n * 4), 4));
      streaks = new T.LineSegments(g, new T.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }));
      streaks.frustumCulled = false; streaks.userData.keep = true;
      bits = Array.from({ length: STREAKS + OUTSIDE }, (_, i) => ({ outside: i >= STREAKS, x: 0, y: 0, age: 0, life: 0 }));
    }
    plan.add(streaks); streaks.visible = true;
    if (!was || was.flow !== air.flow) for (const b of bits) { fresh(b); b.age = Math.random() * b.life; }
    const doors = air.spouts ? [] : air.ways;
    for (const [id, el] of vents) if (!doors.some((w) => w.id === id)) { el.remove(); vents.delete(id); }
    for (const w of doors) {
      if (w.id == null) continue;
      let el = vents.get(w.id);
      if (!el) {
        el = document.createElement("button"); el.dataset.id = w.id; el.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path/></svg>';
        vents.set(w.id, el); layer.append(el);
      }
      el.className = `vent ${w.outside ? "outer" : ""} ${w.open ? "on" : ""}`;
      el.firstChild.firstChild.setAttribute("d", w.open ? "M3 9h11a3 3 0 10-3-3M3 14h15a3 3 0 11-3 3" : "M6 12h12");
      el.setAttribute("aria-label", w.name); el.setAttribute("aria-pressed", w.open); el.title = `${w.name}: ${w.open ? "open" : "closed"}`;
    }
    if (still.matches) { drift(0.01); draw(); } else if (!last) { last = 1; requestAnimationFrame(blow); }
  }

  const paint = () => {
    wanted = 0;
    if (!host.isConnected || !floor) return;
    gl.render(scene, camera);
    const w = host.clientWidth, h = host.clientHeight, v = new T.Vector3();
    const put = (el, x, y) => {
      v.set(x, y, 0); plan.localToWorld(v).project(camera);
      el.style.transform = `translate(${((v.x + 1) * w / 2).toFixed(1)}px,${((1 - v.y) * h / 2).toFixed(1)}px) translate(-50%,-50%)`;
      el.style.visibility = v.z > 1 || Math.abs(v.x) > 1.05 || Math.abs(v.y) > 1.05 ? "hidden" : "";
      return [v.x * w / 2, v.y * h / 2];
    };
    const taken = [];
    const small = w < 520;  // a phone shows only the vents to change, so the temperatures can be read
    layer.classList.toggle("small", small);
    for (const [id, el] of pins) { if (small && el.classList.contains("quiet")) { taken.push([1e6, 1e6]); continue; } const m = drag?.id === id && drag.at ? { x: drag.at[0], y: drag.at[1] } : marks.find((q) => q.id === id); taken.push(put(el, m.x, m.y)); }
    // A name shows only where it doesn't cover another device or another name. The list beside the picture has them all.
    const ball = wide ? 18 : 23, tags = [];
    [...pins.values()].forEach((el, i) => {
      const [x, y] = [taken[i][0], -taken[i][1]], half = el.lastChild.textContent.length * 3.7 + 8, top = y + ball, under = top + 24;
      const free = el.lastChild.textContent && !taken.some(([a, b], k) => k !== i && Math.abs(a - x) < half + ball && -b + ball > top && -b - ball < under) && !tags.some(([a, b, h]) => Math.abs(a - x) < half + h && Math.abs(b - top) < 24);
      if (el.lastChild.hidden === Boolean(free)) el.lastChild.hidden = !free;
      if (free) tags.push([x, top, half]);
    });
    if (air && !air.spouts) for (const w of air.ways) if (w.id != null) put(vents.get(w.id), ...w.at);
    const perInch = h / (2 * Math.tan(camera.fov * Math.PI / 360) * camera.position.distanceTo(controls.target)) / 12;
    // A temperature always shows: with the room's name where there is space, and beside a vent rather than under it.
    const placed = [];
    const told = (n, perInch) => {
      const [x, y] = put(n.el, ...n.at), full = `${n.el.dataset.name} ${n.tag}`, at = n.el.style.transform, ball = wide ? 18 : 16;
      const clear = (text, dy) => { const half = text.length * 4.3; return (text === n.tag || n.wide * perInch > half * 2) && !taken.some(([a, b]) => Math.abs(a - x) < half + ball && Math.abs(-b + y - dy) < ball + 10) && !placed.some(([a, b, h]) => Math.abs(a - x) < half + h && Math.abs(b + y - dy) < 18); };
      const [text, dy] = [[full, 0], [full, 28], [full, -28], [n.tag, 0], [n.tag, 28], [n.tag, -28]].find((t) => clear(...t)) || [];
      n.el.hidden = !text;
      if (!text) return;
      placed.push([x, dy - y, text.length * 4.3]);
      if (n.el.textContent !== text) n.el.textContent = text;
      n.el.style.transform = `${at} translateY(${dy}px)`;
    };
    for (const n of names) {
      if (n.tag) { told(n, perInch); continue; }
      const half = n.el.textContent.length * 3.8, [x, y] = put(n.el, ...n.at);
      n.el.hidden = n.wide * perInch < half * 2 || taken.some(([a, b]) => Math.abs(a - x) < half + 24 && Math.abs(b - 8 - y) < 40);  // a device covers it
    }
  };
  const draw = () => { wanted ||= requestAnimationFrame(paint); };
  controls.addEventListener("change", draw);
  const resize = () => {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    gl.setPixelRatio(Math.min(devicePixelRatio || 1, 2)); gl.setSize(w, h, false);
    const before = camera.aspect; camera.aspect = w / h; camera.updateProjectionMatrix();
    if (floor && Math.abs(before - camera.aspect) > 0.05) home(); else draw();
  };
  new ResizeObserver(resize).observe(host);

  // The house, with the devices just outside it. Or the whole property: every device, and the yard picture.
  function frame() {
    const box = (pts) => [0, 1].flatMap((k) => [Math.min, Math.max].map((f) => f(...pts.map((p) => p[k])))), [x0, x1, y0, y1] = box(floor.walls.flatMap((q) => q.outer));
    const near = ([x, y]) => x > x0 - 180 && x < x1 + 180 && y > y0 - 180 && y < y1 + 180, pad = (list, n) => list.flatMap(([x, y]) => [[x - n, y - n], [x + n, y + n]]);
    if (!wide) return box([[x0, y0], [x1, y1], ...pad(around.filter((p) => near(p) && (p[0] < x0 || p[0] > x1 || p[1] < y0 || p[1] > y1)), 30)]);
    const most = 4800, edge = ([x, y]) => [Math.max(x0 - most, Math.min(x1 + most, x)), Math.max(y0 - most, Math.min(y1 + most, y))];
    if (lot) return box([[x0, y0], [x1, y1], ...pad(lot, 60), ...pad(around.map(edge), 60)]);
    return box([...(yard ? yard.userData.corners.map(edge) : [[x0 - 480, y0 - 480], [x1 + 480, y1 + 480]]), ...pad(around.map(edge), 60)]);
  }
  function home() {
    const [x0, x1, y0, y1] = frame(), long = (x1 - x0) / 12, deep = (y1 - y0) / 12;
    const side = camera.aspect < 0.95 && long > deep, [across, away] = side ? [deep, long] : [long, deep];  // a tall phone sees a wide house from its end
    const half = Math.tan(camera.fov * Math.PI / 360), far = Math.max(across / 2 / (half * camera.aspect), away / 2 / half * 0.85) * 1.12 + away * 0.3;
    plan.updateWorldMatrix(true, false); controls.target.copy(plan.localToWorld(new T.Vector3((x0 + x1) / 2, (y0 + y1) / 2, 0)));
    if (level) {  // straight down, from so far away that the walls don't lean: a floor plan
      const up = Math.max(across / 2 / (half * camera.aspect), away / 2 / half) * 1.1;
      controls.minDistance = 4 / half; controls.maxDistance = Math.max(up * 1.6, 8000);
      camera.position.copy(controls.target).add(new T.Vector3(side ? up * 5e-4 : 0, up, side ? 0 : up * 5e-4));
      controls.update(); return draw();
    }
    camera.position.copy(controls.target).add(new T.Vector3(side ? far * 0.45 : 0, far * (side ? 0.89 : 0.83), side ? 0 : far * 0.56));
    controls.update(); draw();
  }

  // In plan view one finger or the mouse slides the plan; in 3D it turns the house.
  function setLevel(on) {
    level = on;
    camera.fov = on ? 3 : 28; camera.near = on ? 50 : 1; camera.far = on ? 20000 : 3000; camera.updateProjectionMatrix();
    controls.minDistance = 12; controls.maxDistance = on ? Infinity : 900; controls.maxPolarAngle = on ? 0.001 : 0.95; controls.enableRotate = !on;
    controls.mouseButtons.LEFT = on ? 2 : 0; controls.touches.ONE = on ? 1 : 0; controls.touches.TWO = on ? 2 : 3;
  }

  // The yard picture, turned and sized so that its two known spots land where they belong on the plan.
  function spread(next) {
    const key = next?.at ? JSON.stringify(next) : "";
    if (key === yardKey) return false;
    yardKey = key;
    if (yard) { plan.remove(yard); yard.geometry.dispose(); yard.material.map.dispose(); yard.material.dispose(); yard = null; }
    if (!key) return true;
    const [[a, b], [c, d]] = next.at.map(([u, v]) => [u * next.ratio, -v]), [[p, q], [r, s]] = next.to;
    const size = Math.hypot(r - p, s - q) / Math.hypot(c - a, d - b), turn = Math.atan2(s - q, r - p) - Math.atan2(d - b, c - a), cos = Math.cos(turn) * size, sin = Math.sin(turn) * size;
    const put = (x, y) => [p + (x - a) * cos - (y - b) * sin, q + (x - a) * sin + (y - b) * cos], picture = new Image();
    const map = new T.CanvasTexture(picture); map.colorSpace = "srgb"; map.anisotropy = 4; map.needsUpdate = false;
    yard = new T.Mesh(new T.PlaneGeometry(next.ratio * size, size), new T.MeshBasicMaterial({ map, depthWrite: false }));
    yard.position.set(...put(next.ratio / 2, -0.5), -2.5); yard.rotation.z = turn; yard.renderOrder = -1; yard.visible = false;
    yard.userData = { keep: true, corners: [put(0, 0), put(next.ratio, 0), put(next.ratio, -1), put(0, -1)] };
    const mine = yard;
    picture.onload = () => { if (yard === mine) { map.needsUpdate = true; mine.visible = true; draw(); } };
    picture.src = `api/house/yard?v=${next.rev}`;
    plan.add(yard);
    return true;
  }

  function clear() {
    for (const c of [...plan.children]) if (c !== ground && !c.userData.keep) { plan.remove(c); c.geometry?.dispose(); c.material?.dispose(); }
  }
  const add = (geometry, material, z = 0) => { const mesh = new T.Mesh(geometry, material); mesh.position.z = z; plan.add(mesh); return mesh; };
  function block([x1, y1, x2, y2], from, to, material) {
    if (to <= from) return;
    add(new T.BoxGeometry(x2 - x1, y2 - y1, to - from), material).position.set((x1 + x2) / 2, (y1 + y2) / 2, (from + to) / 2);
  }

  function build() {
    clear();
    const top = tall ? floor.height : Math.min(LOW, floor.height), flat = (color, more) => new T.MeshLambertMaterial({ color, ...more });
    const wall = dark ? "#dfe6e0" : level ? "#47534d" : "#f6f2ea", glass = () => flat("#8fc4dd", level ? {} : { transparent: true, opacity: 0.45 });
    scene.background = new T.Color(dark ? "#0f1f19" : "#e4ebe2");
    ground.material.color.set(dark ? "#1b3329" : "#c9d8c2"); yard?.material.color.set(dark ? "#8d9691" : "#ffffff");
    const all = model.floors.flatMap((f) => f.walls.flatMap((q) => q.outer)), xs = all.map((p) => p[0]), ys = all.map((p) => p[1]);
    plan.position.set(-(Math.max(...xs) + Math.min(...xs)) / 24, 0, (Math.max(...ys) + Math.min(...ys)) / 24);
    plan.add(ground);
    rooms = floor.rooms.map((room, i) => {
      const color = room.name ? FLOORS[i % FLOORS.length] : "#b5b0a4", mesh = add(new T.ShapeGeometry(shapeOf(room)), flat(color));
      mesh.userData.color = color;
      return { ...room, mesh };
    });
    for (const w of floor.walls) add(new T.ExtrudeGeometry(shapeOf(w), { depth: top, bevelEnabled: false }), flat(wall));
    for (const { kind, box } of floor.openings) {
      const [x1, y1, x2, y2] = box, across = x2 - x1 > y2 - y1;
      const thin = across ? [x1, (y1 + y2) / 2 - 1, x2, (y1 + y2) / 2 + 1] : [(x1 + x2) / 2 - 1, y1, (x1 + x2) / 2 + 1, y2];
      block(box, -2, kind === "window" ? Math.min(SILL, top) : 0.2, flat(kind === "window" ? wall : "#b9a888"));
      block(box, DOOR, top, flat(wall));
      if (kind === "window") block(thin, SILL, Math.min(DOOR, top), glass());
      if (kind === "glass") block(thin, 0, Math.min(DOOR, top), glass());
      if (kind === "garage" || kind === "door") block(thin, 0, Math.min(DOOR, top), flat(kind === "garage" ? "#d8d8d2" : "#8a5a3c"));
    }
    for (const t of floor.things) block(t.box, 0, t.height, flat(t.kind === "sofa" ? "#8c98a6" : "#eef1f2"));
    layer.querySelectorAll(".roomname").forEach((n) => n.remove());
    names = floor.rooms.filter((r) => r.name).map((r) => {
      const el = document.createElement("span"); el.className = "roomname"; el.textContent = el.dataset.name = r.name; layer.prepend(el);
      const x = r.outer.map((p) => p[0]);
      return { el, room: floor.rooms.indexOf(r), at: r.label, wide: Math.max(...x) - Math.min(...x) };
    });
  }

  // Ducts lie flat and show through the walls, since most of them run under the floor.
  function lay() {
    for (const m of laid) { plan.remove(m); m.geometry.dispose(); m.material.dispose(); }
    laid = [];
    const line = lot && { type: "lot", points: [...lot, lot[0]], wide: 22 };
    for (const { type, points, wide, draft } of [...(pipes || []), ...(line ? [line] : [])]) {
      const material = () => type === "lot" ? new T.MeshBasicMaterial({ color: "#ffe45c" }) : new T.MeshBasicMaterial({ color: type === "supply" ? "#c4551f" : "#1f6f9e", transparent: true, opacity: draft ? 0.9 : wide > 6 ? 0.55 : 0.7, depthTest: false });
      const put = (geometry, x, y, turn = 0) => { const m = add(geometry, material(), 1); m.position.set(x, y, 1); m.rotation.z = turn; m.renderOrder = 1; laid.push(m); };
      for (let i = 1; i < points.length; i++) {
        const [a, b] = points[i - 1], [c, d] = points[i];
        put(new T.PlaneGeometry(Math.hypot(c - a, d - b), wide), (a + c) / 2, (b + d) / 2, Math.atan2(d - b, c - a));
      }
      if (type === "lot") for (const [x, y] of points) put(new T.CircleGeometry(wide / 2, 12), x, y);
      if (draft) for (const [x, y] of points) put(new T.CircleGeometry(9, 20), x, y);
    }
  }

  // A lit room gets a warm floor. A light outside gets a pool of light on the ground.
  function light() {
    for (const g of glows) { plan.remove(g); g.geometry.dispose(); g.material.dispose(); }
    glows = [];
    if (!floor) return;
    for (const n of names) { const tag = air?.tags?.get(n.room); n.tag = tag; n.el.textContent = n.el.dataset.name + (tag ? ` ${tag}` : ""); n.el.classList.toggle("told", Boolean(tag)); }
    if (air) {
      for (const [i, r] of rooms.entries()) {
        const a = air.rooms.find((q) => q.room === i);
        r.mesh.material.color.set(a ? AIR[a.grade] : "#b5b0a4"); r.mesh.material.emissive.set(0);
      }
      sky.intensity = dark ? 1.9 : 2.1; sun.intensity = dark ? 1.3 : 1.5;
      return draw();
    }
    const lit = marks.filter((m) => m.floor === floor.id && m.kind === "light" && m.state === "on"), warm = new T.Color("#ff9d2e");
    for (const r of rooms) {
      const is = lit.some((m) => holds(r, [m.x, m.y]));
      r.mesh.material.color.set(is ? "#ffd27a" : r.mesh.userData.color);
      r.mesh.material.emissive.copy(warm).multiplyScalar(is ? 0.4 : 0);
    }
    for (const m of lit) if (!rooms.some((r) => holds(r, [m.x, m.y]))) {
      const g = add(new T.CircleGeometry(130, 32), new T.MeshBasicMaterial({ map: glowPicture, transparent: true, depthWrite: false }), 0.5);
      g.position.set(m.x, m.y, 0.5); glows.push(g);
    }
    sky.intensity = dark ? 1.9 : 2.1; sun.intensity = dark ? 1.3 : 1.5;
    draw();
  }

  function drawPins() {
    const here = air && !air.spouts ? [] : marks.filter((m) => m.floor === floor?.id);
    for (const [id, el] of pins) if (!here.some((m) => m.id === id)) { el.remove(); pins.delete(id); }
    for (const m of here) {
      let el = pins.get(m.id);
      if (!el) {
        el = document.createElement("button"); el.className = "spot"; el.dataset.id = m.id;
        el.innerHTML = '<span class="ball"></span><span class="tag"></span>';
        pins.set(m.id, el); layer.append(el);
      }
      if (m.kind === "supply" || m.kind === "return" || m.kind === "furnace" || m.id === "thermostat") {
        el.className = `spot ${m.kind}${m.badge ? " todo" : m.quiet ? " quiet" : ""}`; el.setAttribute("aria-label", m.badge ? m.label : `${m.label}, ${m.name}. ${m.quiet ? "See the room" : "Change"}`);
        const icon = m.badge ? `<b>${m.badge}</b>` : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[m.kind]}"/></svg>`;
        if (el.dataset.ball !== icon) { el.firstChild.innerHTML = icon; el.dataset.ball = icon; }
        el.lastChild.textContent = m.quiet ? "" : m.name;
        continue;
      }
      const gone = m.state == null, degrees = m.kind === "temperature" || m.kind === "thermostat";
      const says = gone ? "offline" : degrees ? `${Math.round(m.state)}°` : m.kind === "camera" ? "" : m.kind === "speaker" ? { playing: "playing", paused: "paused" }[m.state] || "off" : m.state === "on" ? "on" : "off";
      el.classList.toggle("on", !gone && !degrees && (m.state === "on" || m.state === "playing"));
      el.classList.toggle("gone", gone);
      el.setAttribute("aria-label", [m.name, says].filter(Boolean).join(", ") + (editing ? ". Change or remove" : ""));
      const ball = degrees && !gone ? `<b>${says}</b>` : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[m.kind]}"/></svg>`;
      if (el.dataset.ball !== ball) { el.firstChild.innerHTML = ball; el.dataset.ball = ball; }
      el.lastChild.textContent = m.name;
    }
    draw();
  }

  function groundAt(e) {
    const r = canvas.getBoundingClientRect();
    ray.setFromCamera(new T.Vector2((e.clientX - r.left) / r.width * 2 - 1, 1 - (e.clientY - r.top) / r.height * 2), camera);
    const o = ray.ray.origin, d = ray.ray.direction;
    if (d.y >= -0.01) return null;
    const p = o.clone().addScaledVector(d, -o.y / d.y); plan.worldToLocal(p);
    return [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10];
  }

  // A press that doesn't move is a tap; anything else turns the house.
  let down = null, fingers = 0;
  canvas.addEventListener("pointerdown", (e) => { down = ++fingers === 1 ? [e.clientX, e.clientY, Date.now()] : null; });
  for (const type of ["pointerup", "pointercancel"]) addEventListener(type, () => { fingers = Math.max(0, fingers - 1); }, true);
  canvas.addEventListener("pointerup", (e) => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 8 || Date.now() - down[2] > 600) return;
    down = null;
    const at = groundAt(e);
    if (!at) return;
    if (editing) return on.place(...at);
    if (air) { const i = rooms.findIndex((r) => holds(r, at)); if (air.rooms.some((r) => r.room === i)) on.space(i); return; }
    const room = rooms.find((r) => holds(r, at));
    if (room) on.room(marks.filter((m) => m.floor === floor.id && m.kind === "light" && m.state != null && holds(room, [m.x, m.y])), room.name);
  });
  layer.addEventListener("wheel", (e) => { e.preventDefault(); canvas.dispatchEvent(new WheelEvent("wheel", e)); }, { passive: false });  // zoom with the mouse over a marker too
  layer.addEventListener("pointerdown", (e) => {
    const el = e.target.closest(".spot");
    if (!el || !editing) return;
    drag = { id: el.dataset.id, from: [e.clientX, e.clientY], at: null };
    el.setPointerCapture(e.pointerId);
  });
  layer.addEventListener("pointermove", (e) => {
    if (!drag || !drag.at && Math.hypot(e.clientX - drag.from[0], e.clientY - drag.from[1]) < 8) return;
    drag.at = groundAt(e) || drag.at; draw();
  });
  layer.addEventListener("pointercancel", () => { drag = null; draw(); });
  layer.addEventListener("click", (e) => {
    const vent = e.target.closest(".vent");
    if (vent) return on.vent(+vent.dataset.id);
    const el = e.target.closest(".spot"), moved = drag?.at;
    if (el && moved) {
      const m = marks.find((q) => q.id === el.dataset.id); [m.x, m.y] = moved;  // stays put while it is being saved
      on.move(m.id, ...moved); light();
    } else if (el) on.mark(el.dataset.id);
    drag = null; draw();
  });

  return {
    host, home,
    show(next) {  // { model, floor, marks, editing, tall, level, air, ducts, wide, around, yard, lot }
      const isDark = matchMedia("(prefers-color-scheme: dark)").matches, was = floor;
      const rebuild = next.model !== model || next.floor !== floor?.id || next.tall !== tall || Boolean(next.level) !== level || isDark !== dark, turned = Boolean(next.level) !== level;
      const zoomed = Boolean(next.wide) !== wide, relined = JSON.stringify(next.lot) !== JSON.stringify(lot);
      ({ model, editing, tall, around, lot = null } = next); wide = Boolean(next.wide); dark = isDark;
      const moved = spread(next.yard);
      if (turned) setLevel(Boolean(next.level));
      if (!drag) marks = next.marks.map((m) => ({ ...m }));
      floor = model.floors.find((f) => f.id === next.floor) || model.floors[0];
      host.classList.toggle("editing", editing); host.classList.toggle("wide", wide);
      if (rebuild || moved) build();
      if (rebuild || moved || next.air !== shown) { shown = next.air; setAir(shown); }
      if (rebuild || moved || relined || next.ducts !== pipes) { pipes = next.ducts; if (rebuild || moved) laid = []; lay(); }
      light();
      drawPins();
      if (!was) resize();
      if (!was || turned || zoomed || (moved || relined && !editing) && wide || level && was.id !== floor.id) home();
    },
  };
}

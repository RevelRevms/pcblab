// Plano de cobre (GND / VCC / la red que se elija) para aislamiento con láser + ácido.
//
// El cobre que no se graba ya se queda en la placa, así que el plano "existe" siempre: solo está flotando.
// Para conectarlo a una red basta con NO aislar esa red y aislar las demás. Este módulo:
//   1. agrupa el cobre en redes (islas de cobre que se tocan),
//   2. genera el contorno solo de las redes no conectadas al plano,
//   3. en huecos más estrechos que 2·offset graba una única línea por el centro (nunca une dos redes),
//   4. dibuja alivios térmicos en los pads conectados, para poder soldarlos,
//   5. comprueba el resultado simulando el grabado (qué cobre queda unido con qué).
// No cambia nada del modo normal (sin plano).

import { shapesBounds, simplifyLoop, contourLoops, dpOpen, polyCells, simplifyTol } from "./geometry.js";

const TOUCH = 1e-3; // mm: por debajo de esto dos formas se consideran unidas

/* ---------- Distancias ---------- */

function distTo(s, px, py) {
  if (s.t === "cap") {
    const dx = s.bx - s.ax, dy = s.by - s.ay, l2 = dx * dx + dy * dy;
    let t = l2 ? ((px - s.ax) * dx + (py - s.ay) * dy) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return Math.hypot(px - s.ax - t * dx, py - s.ay - t * dy) - s.r;
  }
  if (s.t === "box") {
    const qx = Math.abs(px - s.cx) - s.hx, qy = Math.abs(py - s.cy) - s.hy;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0);
  }
  let d2 = Infinity, inside = false;
  for (let i = 0, j = s.pts.length - 1; i < s.pts.length; j = i++) {
    const [ax, ay] = s.pts[j], [bx, by] = s.pts[i];
    d2 = Math.min(d2, ptSeg(px, py, ax, ay, bx, by) ** 2);
    if ((ay > py) !== (by > py) && px < ((bx - ax) * (py - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside ? -Math.sqrt(d2) : Math.sqrt(d2);
}

function ptSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

function segSeg(a, b) {
  const o = (px, py, qx, qy, rx, ry) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const [ax, ay, bx, by] = a, [cx, cy, dx, dy] = b;
  if (o(ax, ay, bx, by, cx, cy) * o(ax, ay, bx, by, dx, dy) < 0 && o(cx, cy, dx, dy, ax, ay) * o(cx, cy, dx, dy, bx, by) < 0) return 0;
  return Math.min(ptSeg(ax, ay, cx, cy, dx, dy), ptSeg(bx, by, cx, cy, dx, dy), ptSeg(cx, cy, ax, ay, bx, by), ptSeg(dx, dy, ax, ay, bx, by));
}

function segsOf(s) {
  if (s.t === "cap") return [[s.ax, s.ay, s.bx, s.by]];
  const p = s.t === "box"
    ? [[s.cx - s.hx, s.cy - s.hy], [s.cx + s.hx, s.cy - s.hy], [s.cx + s.hx, s.cy + s.hy], [s.cx - s.hx, s.cy + s.hy]] : s.pts;
  return p.map((q, i) => [...q, ...p[(i + 1) % p.length]]);
}

function gapBetween(a, b) {
  if (distTo(a.s, b.segs[0][0], b.segs[0][1]) <= 0 || distTo(b.s, a.segs[0][0], a.segs[0][1]) <= 0) return 0;
  let d = Infinity;
  for (const u of a.segs) for (const v of b.segs) d = Math.min(d, segSeg(u, v));
  return d - a.r - b.r;
}

/* ---------- Redes ---------- */

// Agrupa las formas que se tocan. Una red tiene al menos un pad; lo demás (textos en cobre) queda aparte.
// Devuelve {nets:[{shapes,pads,area,x,y}], loose:[formas], gaps:[{a,b,gap,x,y}]} (gaps < 1 mm entre redes).
export function findNets(sh) {
  const it = sh.all.map((s) => ({ s, segs: segsOf(s), r: s.t === "cap" ? s.r : 0, b: shapesBounds([s]) }));
  const par = it.map((_, i) => i);
  const find = (i) => { while (par[i] !== i) i = par[i] = par[par[i]]; return i; };
  const near = [];
  const order = it.map((_, i) => i).sort((i, j) => it[i].b.minX - it[j].b.minX);
  for (let p = 0; p < order.length; p++) {
    const i = order[p], A = it[i];
    for (let q = p + 1; q < order.length; q++) {
      const j = order[q], B = it[j];
      if (B.b.minX > A.b.maxX + 1) break;
      if (B.b.minY > A.b.maxY + 1 || A.b.minY > B.b.maxY + 1) continue;
      if (find(i) === find(j)) continue;
      const g = gapBetween(A, B);
      if (g <= TOUCH) par[find(i)] = find(j);
      else if (g < 1) near.push([i, j, g]);
    }
  }
  const padSet = new Set(sh.pads), by = new Map();
  it.forEach((o, i) => {
    const k = find(i);
    if (!by.has(k)) by.set(k, { shapes: [], pads: [], area: 0 });
    const n = by.get(k);
    n.shapes.push(o.s);
    if (padSet.has(o.s)) n.pads.push(o.s);
    n.area += (o.b.maxX - o.b.minX) * (o.b.maxY - o.b.minY);
  });
  const nets = [], loose = [], idOf = new Map();
  for (const [k, n] of by) {
    if (!n.pads.length) { loose.push(...n.shapes); continue; }
    [n.x, n.y] = padCenter(n.pads[0]);
    n.len = n.shapes.reduce((a, s) => a + (s.t === "cap" ? Math.hypot(s.bx - s.ax, s.by - s.ay) : 0), 0);
    idOf.set(k, nets.length);
    nets.push(n);
  }
  const best = new Map();
  for (const [i, j, gap] of near) {
    let a = idOf.get(find(i)), b = idOf.get(find(j));
    if (a === undefined || b === undefined || a === b) continue;
    if (a > b) [a, b] = [b, a];
    const key = a + "-" + b;
    if (!best.has(key) || best.get(key).gap > gap) best.set(key, { a, b, gap });
  }
  return { nets, loose, gaps: [...best.values()].sort((p, q) => p.gap - q.gap) };
}

const padCenter = (s) => (s.t === "cap" ? [(s.ax + s.bx) / 2, (s.ay + s.by) / 2] : [s.cx, s.cy]);

// Red bajo un punto (mm, Y arriba), con algo de tolerancia para acertar con el ratón. -1 si no hay.
export function netAt(info, x, y, tol = 0.3) {
  let best = -1, d = tol;
  info.nets.forEach((n, i) => { for (const s of n.shapes) { const e = distTo(s, x, y); if (e < d) { d = e; best = i; } } });
  return best;
}

// La red que más aprovecha el plano: la de más pads y, a igualdad, la de pistas más largas (suele ser GND o VCC).
export function bestNet(info) {
  let b = -1;
  info.nets.forEach((n, i) => {
    const m = info.nets[b];
    if (!m || n.pads.length > m.pads.length || (n.pads.length === m.pads.length && n.len > m.len)) b = i;
  });
  return b;
}

/* ---------- Pasadas muy separadas (mm) ---------- */

// Contornos lejanos (separación en mm), recortados a la placa. En vez de medir cada celda contra cada forma,
// se propaga de vecino en vecino cuál es la forma más cercana y se mide solo contra ella.
// Devuelve por offset {closed, open, zone}; zone = lazos cerrados sin recortar (vista previa del plano).
export function widePasses(shapes, offsets, board, cell) {
  cell = Math.max(cell, 0.03);
  const W = board.x1 - board.x0, H = board.y1 - board.y0;
  while ((W / cell) * (H / cell) > 6e6) cell *= 1.05;
  const x0 = board.x0 - 3 * cell, y0 = board.y0 - 3 * cell, nx = Math.ceil(W / cell) + 7, ny = Math.ceil(H / cell) + 7, N = nx * ny;
  const G = { nx, ny, x0, y0, cell }, dist = new Float32Array(N).fill(1e6), who = new Int32Array(N).fill(-1);
  shapes.forEach((s, i) => stamp(G, s, 2 * cell, (n, d) => { if (d < dist[n]) { dist[n] = d; who[n] = i; } }));
  const relax = (n, i, j, m) => {
    const w = who[m];
    if (w < 0 || w === who[n]) return;
    const d = distTo(shapes[w], x0 + i * cell, y0 + j * cell);
    if (d < dist[n]) { dist[n] = d; who[n] = w; }
  };
  for (let round = 0; round < 2; round++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const n = j * nx + i;
        if (i) relax(n, i, j, n - 1);
        if (j) { relax(n, i, j, n - nx); if (i) relax(n, i, j, n - nx - 1); if (i < nx - 1) relax(n, i, j, n - nx + 1); }
      }
      for (let i = nx - 2; i >= 0; i--) relax(j * nx + i, i, j, j * nx + i + 1);
    }
    for (let j = ny - 1; j >= 0; j--) {
      for (let i = nx - 1; i >= 0; i--) {
        const n = j * nx + i;
        if (i < nx - 1) relax(n, i, j, n + 1);
        if (j < ny - 1) { relax(n, i, j, n + nx); if (i) relax(n, i, j, n + nx - 1); if (i < nx - 1) relax(n, i, j, n + nx + 1); }
      }
      for (let i = 1; i < nx; i++) relax(j * nx + i, i, j, j * nx + i - 1);
    }
  }
  // borde "lejano": así todos los lazos se cierran, fuera de la placa
  for (let i = 0; i < nx; i++) dist[i] = dist[N - 1 - i] = 1e6;
  for (let j = 0; j < ny; j++) dist[j * nx] = dist[j * nx + nx - 1] = 1e6;
  const inside = (p) => p[0] >= board.x0 && p[0] <= board.x1 && p[1] >= board.y0 && p[1] <= board.y1;
  return offsets.map((k) => clip(contourLoops({ v: dist, nx, ny, x0, y0 }, cell, k), inside, simplifyTol(cell)));
}

// Deja solo la parte de los lazos que cumple ok(p).
function clip(loops, ok, tol) {
  const closed = [], open = [], zone = [];
  for (const l of loops) {
    const keep = l.map(ok), s = simplifyLoop(l, tol);
    zone.push(s);
    if (!keep.every(Boolean)) open.push(...runs(l, keep, true, tol));
    else if (s.length >= 3) closed.push(s);
  }
  return { closed, open, zone };
}

/* ---------- Geometría del plano ---------- */

// o: {offsets:[k0,k1…], wide (separación en mm), thermalOffsets, kerf, cell, thermal, spoke, board:{x0,y0,x1,y1}}
// Devuelve {passes:[{closed:[lazos], open:[polilíneas]}], thermals:[polilíneas], check}
export function buildPour(info, sel, o) {
  const chosen = new Set(sel);
  const own = [], others = []; // others[i] = formas de la etiqueta i+1
  info.nets.forEach((n, i) => (chosen.has(i) ? own.push(...n.shapes) : others.push(n.shapes)));
  if (info.loose.length) others.push(info.loose);
  const nearOff = o.wide ? o.offsets.slice(0, 1) : o.offsets;
  const maxOff = Math.max(...nearOff, ...o.thermalOffsets);
  const G = grid([...own, ...others.flat()], o.board, maxOff + 0.3, o.cell);
  const { nx, ny, x0, y0, cell } = G, N = nx * ny, big = maxOff + 1;
  const dS = new Float32Array(N).fill(big), d1 = new Float32Array(N).fill(big), d2 = new Float32Array(N).fill(big), lab = new Uint16Array(N);
  const reach = maxOff + 3 * cell;
  for (const s of own) stamp(G, s, reach, (n, d) => { if (d < dS[n]) dS[n] = d; });
  others.forEach((list, i) => {
    const id = i + 1;
    for (const s of list) stamp(G, s, reach, (n, d) => {
      if (lab[n] === id) { if (d < d1[n]) d1[n] = d; }
      else if (d < d1[n]) { d2[n] = d1[n]; d1[n] = d; lab[n] = id; }
      else if (d < d2[n]) d2[n] = d;
    });
  });

  const k0 = o.offsets[0], half = Math.max(o.kerf, 2 * cell) / 2;
  const trace = (v) => contourLoops({ v, nx, ny, x0, y0 }, cell).map((l) => simplifyLoop(l, simplifyTol(cell))).filter((l) => l.length >= 3);
  const v = new Float32Array(N);
  // Pasada 1: contorno a k0, o la línea media si la red del plano está más cerca que 2·k0.
  for (let n = 0; n < N; n++) v[n] = Math.max(d1[n] - k0, d1[n] - dS[n]);
  const passes = [{ closed: trace(v), open: midlines(G, d1, d2, lab, k0) }];
  // Siguientes pasadas: contorno normal, recortado para no invadir el cobre de la red conectada.
  const at = (arr, p) => {
    const i = Math.min(nx - 1, Math.max(0, Math.round((p[0] - x0) / cell))), j = Math.min(ny - 1, Math.max(0, Math.round((p[1] - y0) / cell)));
    return arr[j * nx + i];
  };
  let zone = passes[0].closed; // todo lo que queda dentro de la última pasada: el plano empieza después
  for (const k of nearOff.slice(1)) {
    for (let n = 0; n < N; n++) v[n] = d1[n] - k;
    const c = clip(contourLoops({ v, nx, ny, x0, y0 }, cell), (p) => at(dS, p) > half, simplifyTol(cell));
    passes.push(c);
    zone = c.zone;
  }
  if (o.wide && o.offsets.length > 1) {
    // Separación en mm: mismas líneas que sin plano, pero sin cortar el cobre de la red conectada.
    const free = (p) => at(dS, p) > half;
    for (const w of widePasses(others.flat(), o.offsets.slice(1), o.board, o.cell)) {
      const c = clip(w.closed, free, 0.002);
      for (const l of w.open) c.open.push(...runs(l, l.map(free), false, 0.002));
      passes.push(c);
      zone = w.zone;
    }
  }

  const thermals = o.thermal ? thermalArcs(info, chosen, own, others.flat(), d1, at, o, half) : [];
  return { passes, thermals, zone, cell, check: simulate(G, passes, thermals, half, info, chosen, o.board) };
}

function grid(shapes, board, m, cell) {
  const b = shapesBounds(shapes);
  const X0 = Math.min(b.minX, board.x0) - m, Y0 = Math.min(b.minY, board.y0) - m, X1 = Math.max(b.maxX, board.x1) + m, Y1 = Math.max(b.maxY, board.y1) + m;
  while (((X1 - X0) / cell) * ((Y1 - Y0) / cell) > 24e6) cell *= 1.05; // límite de memoria
  return { x0: X0, y0: Y0, cell, nx: Math.ceil((X1 - X0) / cell) + 2, ny: Math.ceil((Y1 - Y0) / cell) + 2 };
}

function stamp(G, s, reach, put) {
  if (s.t === "poly") return polyCells(G, s.pts, reach, put);
  const { nx, ny, x0, y0, cell } = G;
  const b = shapesBounds([s]);
  const i0 = Math.max(0, Math.floor((b.minX - reach - x0) / cell)), i1 = Math.min(nx - 1, Math.ceil((b.maxX + reach - x0) / cell));
  const j0 = Math.max(0, Math.floor((b.minY - reach - y0) / cell)), j1 = Math.min(ny - 1, Math.ceil((b.maxY + reach - y0) / cell));
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
    const d = distTo(s, x0 + i * cell, y0 + j * cell);
    if (d <= reach) put(j * nx + i, d);
  }
}

// Línea central entre dos redes aisladas que están a menos de 2·k (donde sus contornos se fundirían).
function midlines({ nx, ny, x0, y0, cell }, d1, d2, lab, k) {
  const adj = new Map(), pos = new Map();
  const link = (a, b) => { (adj.get(a) || adj.set(a, []).get(a)).push(b); (adj.get(b) || adj.set(b, []).get(b)).push(a); };
  const cross = (id, n, m) => { // punto de la arista n-m donde las dos redes quedan a igual distancia
    if (!pos.has(id)) {
      const a = d2[n] - d1[n], b = d2[m] - d1[m], t = a + b > 0 ? a / (a + b) : 0.5;
      const i = n % nx, j = (n - i) / nx, h = m === n + 1;
      pos.set(id, [x0 + (i + (h ? t : 0)) * cell, y0 + (j + (h ? 0 : t)) * cell]);
    }
    return id;
  };
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const n = j * nx + i, c = [n, n + 1, n + 1 + nx, n + nx];
    if (lab[c[0]] === lab[c[1]] && lab[c[1]] === lab[c[2]] && lab[c[2]] === lab[c[3]]) continue;
    if (Math.min(d1[c[0]], d1[c[1]], d1[c[2]], d1[c[3]]) >= k) continue;
    if (!lab[c[0]] || !lab[c[1]] || !lab[c[2]] || !lab[c[3]]) continue;
    const e = [];
    if (lab[c[0]] !== lab[c[1]]) e.push(cross("h" + n, n, n + 1));
    if (lab[c[1]] !== lab[c[2]]) e.push(cross("v" + (n + 1), n + 1, n + 1 + nx));
    if (lab[c[3]] !== lab[c[2]]) e.push(cross("h" + (n + nx), n + nx, n + nx + 1));
    if (lab[c[0]] !== lab[c[3]]) e.push(cross("v" + n, n, n + nx));
    if (e.length === 2) link(e[0], e[1]);
    else if (e.length > 2) { // se juntan tres redes
      pos.set("c" + n, [x0 + (i + 0.5) * cell, y0 + (j + 0.5) * cell]);
      for (const q of e) link(q, "c" + n);
    }
  }
  const done = new Set(), out = [], ek = (a, b) => (a < b ? a + "|" + b : b + "|" + a);
  const walk = (s) => {
    for (const first of adj.get(s)) {
      if (done.has(ek(s, first))) continue;
      const line = [pos.get(s)];
      let prev = s, cur = first;
      for (;;) {
        done.add(ek(prev, cur));
        line.push(pos.get(cur));
        if (adj.get(cur).length !== 2) break;
        const nx2 = adj.get(cur).find((q) => !done.has(ek(cur, q)));
        if (nx2 === undefined) break;
        prev = cur; cur = nx2;
      }
      out.push(dpOpen(line, simplifyTol(cell)));
    }
  };
  for (const [id, a] of adj) if (a.length !== 2) walk(id); // primero los extremos, para no partir líneas
  for (const id of adj.keys()) walk(id);
  return out;
}

// Tramos consecutivos que cumplen keep[i]; loop = la lista es cerrada.
function runs(pts, keep, loop, tol) {
  const n = pts.length, out = [];
  let s = 0;
  if (loop) { s = keep.findIndex((k) => !k); if (s < 0) return [dpOpen([...pts, pts[0]], tol)]; }
  let cur = [];
  for (let q = 0; q <= n; q++) {
    const i = (s + q) % n;
    if (q < n && keep[i]) cur.push(pts[i]);
    else { if (cur.length > 1 && lineLen(cur) > 0.08) out.push(dpOpen(cur, tol)); cur = []; }
  }
  return out;
}
const lineLen = (l) => l.reduce((a, p, i) => (i ? a + Math.hypot(p[0] - l[i - 1][0], p[1] - l[i - 1][1]) : 0), 0);

// Contorno exacto de un pad ensanchado `d`, muestreado fino.
function padOutline(s, d) {
  const [cx, cy] = padCenter(s);
  let hx, hy, r;
  if (s.t === "box") { hx = s.hx; hy = s.hy; r = d; }
  else { hx = Math.abs(s.bx - s.ax) / 2; hy = Math.abs(s.by - s.ay) / 2; r = s.r + d; }
  const pts = [], step = 0.03, line = (x0, y0, x1, y1) => {
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / step));
    for (let i = 0; i < n; i++) pts.push([cx + x0 + ((x1 - x0) * i) / n, cy + y0 + ((y1 - y0) * i) / n]);
  };
  const arc = (ax, ay, a0) => {
    const n = Math.max(6, Math.ceil((r * Math.PI) / 2 / step));
    for (let i = 0; i < n; i++) { const a = a0 + (Math.PI / 2) * (i / n); pts.push([cx + ax + r * Math.cos(a), cy + ay + r * Math.sin(a)]); }
  };
  arc(hx, hy, 0); line(hx, hy + r, -hx, hy + r); arc(-hx, hy, Math.PI / 2); line(-hx - r, hy, -hx - r, -hy);
  arc(-hx, -hy, Math.PI); line(-hx, -hy - r, hx, -hy - r); arc(hx, -hy, 1.5 * Math.PI); line(hx + r, -hy, hx + r, hy);
  return pts;
}

// Alivio térmico: anillo alrededor del pad, interrumpido por 4 puentes y por las pistas de la propia red.
function thermalArcs(info, chosen, own, foreign, d1, at, o, half) {
  const out = [], w = o.spoke / 2 + half;
  for (const i of chosen) for (const pad of info.nets[i].pads) {
    const [cx, cy] = padCenter(pad), b = shapesBounds([pad]), m = Math.max(...o.thermalOffsets) + 0.5;
    const near = own.filter((s) => {
      if (s === pad) return false;
      const q = shapesBounds([s]);
      return q.minX < b.maxX + m && q.maxX > b.minX - m && q.minY < b.maxY + m && q.maxY > b.minY - m;
    });
    // un puente solo sirve si fuera del anillo queda cobre del plano (no la franja de otra red)
    const far = Math.max(...o.thermalOffsets) + half + 0.15, clear = Math.max(...o.offsets) + half + 0.15;
    const tips = [[b.maxX + far, cy], [b.minX - far, cy], [cx, b.maxY + far], [cx, b.minY - far]].filter((p) => (o.wide ? foreign.every((s) => distTo(s, p[0], p[1]) > clear) : at(d1, p) > far));
    if (tips.length < 2) continue; // pad encajonado: mejor conexión directa que dejarlo sin conexión
    for (const k of o.thermalOffsets) {
      const pts = padOutline(pad, k);
      const keep = pts.map((p) => Math.abs(p[0] - cx) > w && Math.abs(p[1] - cy) > w && at(d1, p) > o.offsets[0] && near.every((s) => distTo(s, p[0], p[1]) > half));
      out.push(...runs(pts, keep, true, 0.004));
    }
  }
  return out;
}

// Plano para el modo raster: anillos (sin cobre) y puentes de cada pad conectado, y la zona despejada de las demás redes.
// o: {clear (mm desde las otras redes), ring (mm del alivio), kerf, thermal, spoke, board, cell}
export function rasterPlane(info, sel, o) {
  const chosen = new Set(sel), foreign = [...info.loose], rings = [], spokes = [];
  info.nets.forEach((n, i) => { if (!chosen.has(i)) foreign.push(...n.shapes); });
  const zone = foreign.length ? widePasses(foreign, [o.clear], o.board, o.cell)[0].zone : [];
  if (o.thermal) for (const i of chosen) for (const pad of info.nets[i].pads) {
    const [cx, cy] = padCenter(pad), b = shapesBounds([pad]), w = (o.spoke + o.kerf) / 2, far = o.ring + o.kerf + 0.15;
    const free = (x, y) => foreign.every((s) => distTo(s, x, y) > o.clear + 0.15);
    const box = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    const arms = [];
    if (free(b.maxX + far, cy)) arms.push(box(cx, cy - w, b.maxX + far, cy + w));
    if (free(b.minX - far, cy)) arms.push(box(b.minX - far, cy - w, cx, cy + w));
    if (free(cx, b.maxY + far)) arms.push(box(cx - w, cy, cx + w, b.maxY + far));
    if (free(cx, b.minY - far)) arms.push(box(cx - w, b.minY - far, cx + w, cy));
    if (arms.length < 2) continue; // pad encajonado: conexión directa
    rings.push(dpOpen(padOutline(pad, o.ring), 0.004));
    spokes.push(...arms);
  }
  return { zone, rings, spokes };
}

/* ---------- Comprobación: simula el grabado y mira qué cobre queda unido ---------- */

function simulate(G, passes, thermals, half, info, chosen, board) {
  const { nx, ny, x0, y0, cell } = G, N = nx * ny;
  const lbl = new Int32Array(N); // 0 = cobre, -1 = grabado o fuera de la placa, >0 = pieza
  const bi0 = Math.ceil((board.x0 - x0) / cell), bi1 = Math.floor((board.x1 - x0) / cell), bj0 = Math.ceil((board.y0 - y0) / cell), bj1 = Math.floor((board.y1 - y0) / cell);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) if (i < bi0 || i > bi1 || j < bj0 || j > bj1) lbl[j * nx + i] = -1;
  const burn = (a, b) => {
    const i0 = Math.max(0, Math.floor((Math.min(a[0], b[0]) - half - x0) / cell)), i1 = Math.min(nx - 1, Math.ceil((Math.max(a[0], b[0]) + half - x0) / cell));
    const j0 = Math.max(0, Math.floor((Math.min(a[1], b[1]) - half - y0) / cell)), j1 = Math.min(ny - 1, Math.ceil((Math.max(a[1], b[1]) + half - y0) / cell));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (ptSeg(x0 + i * cell, y0 + j * cell, a[0], a[1], b[0], b[1]) <= half) lbl[j * nx + i] = -1;
  };
  const line = (l, close) => { for (let i = 1; i < l.length; i++) burn(l[i - 1], l[i]); if (close) burn(l[l.length - 1], l[0]); };
  for (const p of passes) { for (const l of p.closed) line(l, true); for (const l of p.open) line(l, false); }
  for (const l of thermals) line(l, false);
  const stack = new Int32Array(N), sizes = [0];
  for (let n = 0; n < N; n++) {
    if (lbl[n] !== 0) continue;
    const id = sizes.length;
    let sp = 0, c = 0;
    stack[sp++] = n; lbl[n] = id;
    while (sp) {
      const q = stack[--sp], i = q % nx;
      c++;
      if (i > 0 && lbl[q - 1] === 0) { lbl[q - 1] = id; stack[sp++] = q - 1; }
      if (i < nx - 1 && lbl[q + 1] === 0) { lbl[q + 1] = id; stack[sp++] = q + 1; }
      if (q >= nx && lbl[q - nx] === 0) { lbl[q - nx] = id; stack[sp++] = q - nx; }
      if (q < N - nx && lbl[q + nx] === 0) { lbl[q + nx] = id; stack[sp++] = q + nx; }
    }
    sizes.push(c);
  }
  const piece = (pad) => { const [x, y] = padCenter(pad); return lbl[Math.round((y - y0) / cell) * nx + Math.round((x - x0) / cell)]; };
  const pieces = info.nets.map((n) => new Set(n.pads.map(piece)));
  // pieza principal = la mayor que toca un pad de la red elegida
  let main = 0;
  for (const i of chosen) for (const p of pieces[i]) if (p > 0 && (!main || sizes[p] > sizes[main])) main = p;
  let outPads = 0, pads = 0;
  for (const i of chosen) for (const p of info.nets[i].pads) { pads++; if (piece(p) !== main) outPads++; }
  const broken = [], shorts = [], owner = new Map();
  pieces.forEach((set, i) => {
    if (chosen.has(i)) return;
    if (set.size > 1) broken.push(i);
    for (const p of set) {
      if (p === main || owner.has(p)) shorts.push([i, p === main ? -1 : owner.get(p)]);
      owner.set(p, i);
    }
  });
  const mm2 = cell * cell, boardArea = (board.x1 - board.x0) * (board.y1 - board.y0);
  return { pads, outPads, shorts, broken, planeArea: (sizes[main] || 0) * mm2, planePct: ((sizes[main] || 0) * mm2 * 100) / boardArea };
}

const f3 = (n) => (Math.round(n * 1000) / 1000).toString();
export const linesToPath = (lines) => lines.map((l) => "M" + l.map((p) => f3(p[0]) + "," + f3(-p[1])).join("L")).join("");
export const shapesToPath = (shapes) => shapes.map((s) => { // vista previa: silueta de cada forma
  const l = s.t === "poly" ? s.pts : s.t === "box" ? [[s.cx - s.hx, s.cy - s.hy], [s.cx + s.hx, s.cy - s.hy], [s.cx + s.hx, s.cy + s.hy], [s.cx - s.hx, s.cy + s.hy]] : capPoly(s);
  return linesToPath([l]) + "Z";
}).join("");
function capPoly(s) {
  const a = Math.atan2(s.by - s.ay, s.bx - s.ax), l = [];
  for (let i = 0; i <= 12; i++) { const t = a - Math.PI / 2 + (Math.PI * i) / 12; l.push([s.bx + s.r * Math.cos(t), s.by + s.r * Math.sin(t)]); }
  for (let i = 0; i <= 12; i++) { const t = a + Math.PI / 2 + (Math.PI * i) / 12; l.push([s.ax + s.r * Math.cos(t), s.ay + s.r * Math.sin(t)]); }
  return l;
}

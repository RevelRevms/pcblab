// Unión booleana + offset de cobre sin dependencias externas.
// Cada pad/traza se modela como forma con distancia con signo (capsula, caja o polígono).
// La unión es el mínimo de las distancias, el offset es restar un valor, y el contorno
// se extrae con marching squares (interpolación lineal: precisión mucho menor que la celda).

export function layerShapes(layer) {
  const all = [], pads = [];
  for (const s of layer.strokes) {
    const a = layer.aps[s.ap];
    if (!a) continue;
    const r = Math.max(a.x, 0.001) / 2;
    for (let i = 1; i < s.pts.length; i++) {
      all.push({ t: "cap", ax: s.pts[i - 1][0], ay: s.pts[i - 1][1], bx: s.pts[i][0], by: s.pts[i][1], r });
    }
  }
  for (const f of layer.flashes) {
    const a = layer.aps[f.ap];
    if (!a) continue;
    let shapes;
    if (a.shape === "R") {
      shapes = [{ t: "box", cx: f.x, cy: f.y, hx: a.x / 2, hy: a.y / 2 }];
    } else if (a.shape === "O") {
      if (a.x >= a.y) {
        const h = (a.x - a.y) / 2;
        shapes = [{ t: "cap", ax: f.x - h, ay: f.y, bx: f.x + h, by: f.y, r: a.y / 2 }];
      } else {
        const h = (a.y - a.x) / 2;
        shapes = [{ t: "cap", ax: f.x, ay: f.y - h, bx: f.x, by: f.y + h, r: a.x / 2 }];
      }
    } else {
      shapes = [{ t: "cap", ax: f.x, ay: f.y, bx: f.x, by: f.y, r: a.x / 2 }];
    }
    all.push(...shapes);
    pads.push(...shapes);
  }
  for (const rg of layer.regions || []) all.push({ t: "poly", pts: rg.pts });
  return { all, pads };
}

export function shapesBounds(shapes) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const up = (x0, y0, x1, y1) => {
    if (x0 < minX) minX = x0; if (y0 < minY) minY = y0;
    if (x1 > maxX) maxX = x1; if (y1 > maxY) maxY = y1;
  };
  for (const s of shapes) {
    if (s.t === "cap") up(Math.min(s.ax, s.bx) - s.r, Math.min(s.ay, s.by) - s.r, Math.max(s.ax, s.bx) + s.r, Math.max(s.ay, s.by) + s.r);
    else if (s.t === "box") up(s.cx - s.hx, s.cy - s.hy, s.cx + s.hx, s.cy + s.hy);
    else for (const p of s.pts) up(p[0], p[1], p[0], p[1]);
  }
  return { minX, minY, maxX, maxY };
}

// Polígono relleno: distancia exacta solo cerca del borde y relleno por filas. put(n, d) con d recortada a ±reach.
export function polyCells({ nx, ny, x0, y0, cell }, pts, reach, put) {
  const b = shapesBounds([{ t: "poly", pts }]);
  const i0 = Math.max(0, Math.floor((b.minX - reach - x0) / cell)), i1 = Math.min(nx - 1, Math.ceil((b.maxX + reach - x0) / cell));
  const j0 = Math.max(0, Math.floor((b.minY - reach - y0) / cell)), j1 = Math.min(ny - 1, Math.ceil((b.maxY + reach - y0) / cell));
  const w = i1 - i0 + 1, h = j1 - j0 + 1;
  if (w <= 0 || h <= 0) return;
  const d = new Float32Array(w * h).fill(Infinity);
  for (let q = 0, p = pts.length - 1; q < pts.length; p = q++) {
    const ax = pts[p][0], ay = pts[p][1], bx = pts[q][0], by = pts[q][1], dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const u0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - x0) / cell) - i0), u1 = Math.min(w - 1, Math.ceil((Math.max(ax, bx) + reach - x0) / cell) - i0);
    const v0 = Math.max(0, Math.floor((Math.min(ay, by) - reach - y0) / cell) - j0), v1 = Math.min(h - 1, Math.ceil((Math.max(ay, by) + reach - y0) / cell) - j0);
    for (let v = v0; v <= v1; v++) for (let u = u0; u <= u1; u++) {
      const px = x0 + (i0 + u) * cell, py = y0 + (j0 + v) * cell;
      let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const e = Math.hypot(px - ax - t * dx, py - ay - t * dy);
      if (e < d[v * w + u]) d[v * w + u] = e;
    }
  }
  for (let v = 0; v < h; v++) {
    const py = y0 + (j0 + v) * cell, xs = [];
    for (let q = 0, p = pts.length - 1; q < pts.length; p = q++) {
      const [ax, ay] = pts[p], [bx, by] = pts[q];
      if ((ay > py) !== (by > py)) xs.push(((bx - ax) * (py - ay)) / (by - ay) + ax);
    }
    xs.sort((a, c) => a - c);
    let k = 0;
    for (let u = 0; u < w; u++) {
      const px = x0 + (i0 + u) * cell;
      while (k < xs.length && xs[k] <= px) k++;
      const e = Math.min(d[v * w + u], reach);
      if (k & 1) put((j0 + v) * nx + i0 + u, -e);
      else if (d[v * w + u] <= reach) put((j0 + v) * nx + i0 + u, e);
    }
  }
}

function buildField(shapes, maxOff, cell) {
  const b = shapesBounds(shapes);
  const m = Math.abs(maxOff) + 3 * cell;
  const x0 = b.minX - m, y0 = b.minY - m;
  const nx = Math.ceil((b.maxX - b.minX + 2 * m) / cell) + 2;
  const ny = Math.ceil((b.maxY - b.minY + 2 * m) / cell) + 2;
  const v = new Float32Array(nx * ny).fill(maxOff + 1);
  for (const s of shapes) {
    if (s.t === "poly") { polyCells({ nx, ny, x0, y0, cell }, s.pts, maxOff + 2 * cell, (n, d) => { if (d < v[n]) v[n] = d; }); continue; }
    let bx0, by0, bx1, by1, reach;
    if (s.t === "cap") {
      bx0 = Math.min(s.ax, s.bx); bx1 = Math.max(s.ax, s.bx);
      by0 = Math.min(s.ay, s.by); by1 = Math.max(s.ay, s.by);
      reach = s.r + maxOff;
    } else {
      bx0 = s.cx - s.hx; bx1 = s.cx + s.hx; by0 = s.cy - s.hy; by1 = s.cy + s.hy; reach = maxOff;
    }
    const pad = Math.max(reach, 0) + 2 * cell;
    const i0 = Math.max(0, Math.floor((bx0 - pad - x0) / cell)), i1 = Math.min(nx - 1, Math.ceil((bx1 + pad - x0) / cell));
    const j0 = Math.max(0, Math.floor((by0 - pad - y0) / cell)), j1 = Math.min(ny - 1, Math.ceil((by1 + pad - y0) / cell));
    let dx = 0, dy = 0, l2 = 0;
    if (s.t === "cap") { dx = s.bx - s.ax; dy = s.by - s.ay; l2 = dx * dx + dy * dy; }
    for (let j = j0; j <= j1; j++) {
      const py = y0 + j * cell, row = j * nx;
      for (let i = i0; i <= i1; i++) {
        const px = x0 + i * cell;
        let d;
        if (s.t === "cap") {
          let t = l2 ? ((px - s.ax) * dx + (py - s.ay) * dy) / l2 : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          d = Math.hypot(px - (s.ax + t * dx), py - (s.ay + t * dy)) - s.r;
        } else {
          const qx = Math.abs(px - s.cx) - s.hx, qy = Math.abs(py - s.cy) - s.hy;
          d = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0);
        }
        if (d < v[row + i]) v[row + i] = d;
      }
    }
  }
  return { v, nx, ny, x0, y0 };
}

const SEG = {
  1: [[3, 0]], 2: [[0, 1]], 3: [[3, 1]], 4: [[1, 2]], 6: [[0, 2]], 7: [[3, 2]], 8: [[3, 2]],
  9: [[0, 2]], 11: [[1, 2]], 12: [[3, 1]], 13: [[0, 1]], 14: [[3, 0]],
};

// Desviación máxima al simplificar: como mucho 2 µm (el paso de la K40 es de 25 µm).
export const simplifyTol = (cell) => Math.min(cell * 0.2, 0.002);

function traceContours({ v, nx, ny, x0, y0 }, cell, level = 0) {
  // lados de cada celda: 0 = abajo, 1 = derecha, 2 = arriba, 3 = izquierda
  const adj = new Map();
  const link = (a, b) => {
    (adj.get(a) || adj.set(a, []).get(a)).push(b);
    (adj.get(b) || adj.set(b, []).get(b)).push(a);
  };
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const n = j * nx + i;
      const a = v[n], b = v[n + 1], c = v[n + 1 + nx], d = v[n + nx];
      const idx = (a < level ? 1 : 0) | (b < level ? 2 : 0) | (c < level ? 4 : 0) | (d < level ? 8 : 0);
      if (idx === 0 || idx === 15) continue;
      const e = [2 * n, 2 * (n + 1) + 1, 2 * (n + nx), 2 * n + 1];
      let segs;
      if (idx === 5 || idx === 10) {
        const centerInside = (a + b + c + d) / 4 < level;
        if (idx === 5) segs = centerInside ? [[0, 1], [3, 2]] : [[3, 0], [1, 2]];
        else segs = centerInside ? [[3, 0], [1, 2]] : [[0, 1], [3, 2]];
      } else segs = SEG[idx];
      for (const [p, q] of segs) link(e[p], e[q]);
    }
  }
  const pt = (id) => {
    const e = id & 1, n = id >> 1, j = Math.floor(n / nx), i = n - j * nx;
    if (e === 0) { const t = (v[n] - level) / (v[n] - v[n + 1]); return [x0 + (i + t) * cell, y0 + j * cell]; }
    const t = (v[n] - level) / (v[n] - v[n + nx]);
    return [x0 + i * cell, y0 + (j + t) * cell];
  };
  const used = new Set(), loops = [];
  for (const start of adj.keys()) {
    if (used.has(start)) continue;
    const loop = [];
    let prev = -1, cur = start;
    for (;;) {
      used.add(cur);
      loop.push(pt(cur));
      const nb = adj.get(cur);
      const nxt = nb[0] !== prev && !used.has(nb[0]) ? nb[0] : nb[1] !== prev && !used.has(nb[1]) ? nb[1] : -1;
      if (nxt === -1) break;
      prev = cur; cur = nxt;
    }
    if (loop.length >= 3) loops.push(loop);
  }
  return loops;
}

export function dpOpen(pts, tol) {
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    let maxD = 0, mi = -1;
    const [ax, ay] = pts[s], [bx, by] = pts[e];
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    for (let i = s + 1; i < e; i++) {
      let t = l2 ? ((pts[i][0] - ax) * dx + (pts[i][1] - ay) * dy) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const d = Math.hypot(pts[i][0] - (ax + t * dx), pts[i][1] - (ay + t * dy));
      if (d > maxD) { maxD = d; mi = i; }
    }
    if (maxD > tol && mi > 0) { keep[mi] = 1; stack.push([s, mi], [mi, e]); }
  }
  return pts.filter((_, i) => keep[i]);
}

export function simplifyLoop(pts, tol) {
  if (pts.length < 8) return pts;
  // partir el lazo cerrado en dos tramos por el punto más lejano al primero
  let k = 0, md = -1;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]);
    if (d > md) { md = d; k = i; }
  }
  const a = dpOpen(pts.slice(0, k + 1), tol);
  const b = dpOpen([...pts.slice(k), pts[0]], tol);
  return [...a, ...b.slice(1, -1)];
}

export const contourLoops = traceContours; // lo usa pour.js

// Campo de distancia reutilizable: se calcula una vez y se traza a varios niveles (offsets).
// maxOffset (mm) es el mayor offset que se va a pedir. Devuelve {field, cell}.
export function createField(shapes, maxOffset, cell = 0.02) {
  if (!shapes.length) return null;
  const b = shapesBounds(shapes);
  const m = Math.abs(maxOffset) + 3 * cell;
  const w = b.maxX - b.minX + 2 * m, h = b.maxY - b.minY + 2 * m;
  while ((w / cell) * (h / cell) > 48e6) cell *= 1.05; // límite de memoria
  return { field: buildField(shapes, maxOffset, cell), cell };
}

// Contorno (lazos, Y arriba) del cobre ensanchado `offset` mm. offset <= maxOffset.
export function contoursAt(fc, offset) {
  if (!fc) return [];
  return traceContours(fc.field, fc.cell, offset).map((l) => simplifyLoop(l, simplifyTol(fc.cell))).filter((l) => l.length >= 3);
}

// Atajo para un solo offset: {loops, cell}
export function computeContours(shapes, offset, cell = 0.02) {
  const fc = createField(shapes, Math.max(offset, 0), cell);
  return { loops: contoursAt(fc, offset), cell: fc ? fc.cell : cell };
}

const f3 = (n) => (Math.round(n * 1000) / 1000).toString();

// Convierte lazos (Y arriba) a un path SVG (Y abajo).
export function loopsToPath(loops) {
  let d = "";
  for (const l of loops) {
    d += "M" + f3(l[0][0]) + "," + f3(-l[0][1]);
    for (let i = 1; i < l.length; i++) d += "L" + f3(l[i][0]) + "," + f3(-l[i][1]);
    d += "Z";
  }
  return d;
}

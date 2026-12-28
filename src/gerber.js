// Lectura de Gerber RS-274X (PCB Wizard y estándar), Excellon y el informe .inf.
// Todas las coordenadas salen en milímetros, con Y hacia arriba (convención Gerber).

const IN = 25.4;

/* ---------- Gerber ---------- */

function parseFS(src) {
  // PCB Wizard escribe %FSDAX23Y23*%  (D = sin supresión de ceros, A = absoluto)
  const m = src.match(/%FS([LTD]?)([AI]?)X(\d)(\d)Y(\d)(\d)\*%/i);
  if (!m) return { zero: "L", incremental: false, xi: 2, xd: 3, yi: 2, yd: 3, found: false };
  return {
    zero: (m[1] || "L").toUpperCase(),
    incremental: m[2].toUpperCase() === "I",
    xi: +m[3], xd: +m[4], yi: +m[5], yd: +m[6], found: true,
  };
}

function coordValue(str, fs, axis) {
  const neg = str[0] === "-";
  let d = str.replace(/^[+-]/, "");
  const dec = axis === "x" ? fs.xd : fs.yd;
  const int = axis === "x" ? fs.xi : fs.yi;
  if (fs.zero === "T") d = d.padEnd(int + dec, "0"); // ceros finales omitidos
  const v = Number(d) / 10 ** dec;
  return neg ? -v : v;
}

function parseApertures(src, unit, warnings) {
  const aps = {};
  for (const m of src.matchAll(/%ADD(\d+)([A-Za-z][A-Za-z0-9_.]*)\s*,?\s*([^*%]*)\*%/g)) {
    const shape = m[2].toUpperCase();
    const p = m[3].split(/[Xx]/).map((s) => Number(s));
    if (!["C", "R", "O", "P"].includes(shape)) {
      warnings.push(`Apertura D${m[1]} (${m[2]}) es un macro: no soportado, se ignora.`);
      continue;
    }
    const x = (p[0] || 0) * unit;
    const y = (Number.isFinite(p[1]) && p.length > 1 ? p[1] : p[0] || 0) * unit;
    aps[m[1]] = { shape, x, y };
  }
  return aps;
}

function arcPoints(x0, y0, x1, y1, i, j, cw, multi) {
  let cx, cy;
  if (multi) {
    cx = x0 + i; cy = y0 + j;
  } else {
    // cuadrante simple: I,J sin signo; elegir el centro coherente
    let best = null;
    for (const sx of [1, -1]) for (const sy of [1, -1]) {
      const px = x0 + sx * i, py = y0 + sy * j;
      const err = Math.abs(Math.hypot(x0 - px, y0 - py) - Math.hypot(x1 - px, y1 - py));
      const a0 = Math.atan2(y0 - py, x0 - px), a1 = Math.atan2(y1 - py, x1 - px);
      let sw = cw ? a0 - a1 : a1 - a0;
      while (sw <= 1e-9) sw += 2 * Math.PI;
      if (sw > Math.PI / 2 + 1e-3) continue;
      if (!best || err < best.err) best = { err, px, py };
    }
    if (!best) return [[x1, y1]];
    cx = best.px; cy = best.py;
  }
  const r = (Math.hypot(x0 - cx, y0 - cy) + Math.hypot(x1 - cx, y1 - cy)) / 2;
  if (r < 1e-6) return [[x1, y1]];
  const a0 = Math.atan2(y0 - cy, x0 - cx), a1 = Math.atan2(y1 - cy, x1 - cx);
  let sw = cw ? a0 - a1 : a1 - a0;
  while (sw <= 1e-9) sw += 2 * Math.PI;
  const step = 2 * Math.acos(Math.max(0, 1 - 0.004 / r)) || 0.1;
  const n = Math.max(2, Math.ceil(sw / step));
  const pts = [];
  for (let k = 1; k <= n; k++) {
    const a = cw ? a0 - (sw * k) / n : a0 + (sw * k) / n;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  pts[pts.length - 1] = [x1, y1];
  return pts;
}

export function parseGerber(src) {
  const warnings = [];
  let unit = /%MOMM\*%/i.test(src) ? 1 : IN; // por defecto pulgadas
  const fs = parseFS(src);
  if (fs.incremental) warnings.push("Coordenadas incrementales (I) no soportadas.");
  if (/%LPC\*%/i.test(src)) warnings.push("Polaridad clara (LPC) no soportada: se dibuja como oscura.");
  const aps = parseApertures(src, unit, warnings);

  const body = src.replace(/%[^%]*%/g, " ").replace(/G04[^*]*\*/gi, " ");
  let selected = null, lastOp = null, mode = "lin", multi = true, inRegion = false;
  let x = 0, y = 0, cur = [], rc = [];
  const strokes = [], flashes = [], regions = [];

  const flush = () => { if (cur.length > 1) strokes.push({ ap: selected, pts: cur }); cur = []; };
  const closeRegion = () => { if (rc.length > 2) regions.push({ pts: rc }); rc = []; };

  for (const raw of body.split("*")) {
    let t = raw.replace(/\s+/g, "");
    if (!t) continue;
    t = t.replace(/M0[0-2]/gi, "");
    if (!t) continue;
    for (const g of [...t.matchAll(/G(\d+)/gi)].map((m) => +m[1])) {
      if (g === 1) mode = "lin";
      else if (g === 2) mode = "cw";
      else if (g === 3) mode = "ccw";
      else if (g === 36) { flush(); inRegion = true; rc = []; }
      else if (g === 37) { closeRegion(); inRegion = false; }
      else if (g === 70) unit = IN;
      else if (g === 71) unit = 1;
      else if (g === 74) multi = false;
      else if (g === 75) multi = true;
    }
    t = t.replace(/G\d+/gi, "");
    if (!t) continue;

    const dm = t.match(/D(\d+)$/i);
    const d = dm ? Number(dm[1]) : null;
    if (d !== null && d >= 10) { flush(); selected = String(d); continue; }

    const c = {};
    for (const m of t.matchAll(/([XYIJ])([+-]?\d+)/gi)) {
      const k = m[1].toUpperCase();
      c[k] = coordValue(m[2], fs, k === "Y" || k === "J" ? "y" : "x") * unit;
    }
    let op = d;
    if (op) lastOp = op;
    else if (Object.keys(c).length) op = lastOp;
    if (!op) continue;

    const nx = c.X !== undefined ? c.X : x, ny = c.Y !== undefined ? c.Y : y;
    if (op === 2) {
      if (inRegion) { closeRegion(); rc = [[nx, ny]]; } else flush();
      x = nx; y = ny;
    } else if (op === 1) {
      const target = inRegion ? rc : cur;
      if (!target.length) target.push([x, y]);
      if (mode === "lin") target.push([nx, ny]);
      else target.push(...arcPoints(x, y, nx, ny, c.I || 0, c.J || 0, mode === "cw", multi));
      x = nx; y = ny;
    } else if (op === 3) {
      if (!inRegion) { flush(); flashes.push({ ap: selected, x: nx, y: ny }); }
      x = nx; y = ny;
    }
  }
  flush();
  closeRegion();
  return { aps, strokes, flashes, regions, warnings, unit, fs };
}

/* ---------- Excellon ---------- */

export function parseDrill(src, opts = {}) {
  const metric = /METRIC|M71/i.test(src);
  const unit = metric ? 1 : IN; // sin cabecera: pulgadas (PCB Wizard)
  const ff = src.match(/FILE_FORMAT\s*=\s*(\d):(\d)/i);
  const hasHeaderUnit = /INCH|METRIC|M7[12]/i.test(src);
  const int = ff ? +ff[1] : metric ? 3 : 2;
  const dec = opts.dec ?? (ff ? +ff[2] : metric ? 3 : hasHeaderUnit ? 4 : 3);
  const lz = /,\s*LZ/i.test(src); // LZ = ceros finales omitidos
  const tools = {};
  const num = (s) => {
    if (s.includes(".")) return Number(s) * unit;
    const neg = s[0] === "-";
    let d = s.replace(/^[+-]/, "");
    if (lz) d = d.padEnd(int + dec, "0");
    const v = Number(d) / 10 ** dec;
    return (neg ? -v : v) * unit;
  };
  let tool = null, x = 0, y = 0;
  const holes = [];
  for (const raw of src.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t[0] === ";" || t[0] === "%") continue;
    const td = t.match(/^T(\d+)(?:.*?C([\d.]+))?/i);
    if (td) {
      tool = String(Number(td[1]));
      if (td[2]) tools[tool] = Number(td[2]) * unit;
      continue;
    }
    if (!/^[XY]/i.test(t)) continue;
    const mx = t.match(/X([+-]?[\d.]+)/i), my = t.match(/Y([+-]?[\d.]+)/i);
    if (mx) x = num(mx[1]);
    if (my) y = num(my[1]);
    const d = tools[tool] ?? opts.toolSizes?.[tool] ?? 0.508;
    holes.push({ x, y, d });
  }
  return { holes, dec, unit, tools };
}

/* ---------- Informe .inf de PCB Wizard ---------- */

export function parseInf(text) {
  const roles = {}, toolSizes = {};
  if (!text) return { roles, toolSizes };
  const unit = /millimet|metric/i.test(text) ? 1 : IN;
  for (const m of text.matchAll(/File:\s*"([^"]+)"\s*\r?\n\s*\r?\n\s*([^\r\n]+)/g)) {
    const base = m[1].split(/[\\/]/).pop().toLowerCase();
    const desc = m[2];
    const role = /bottom copper/i.test(desc) ? "bottom" : /top copper/i.test(desc) ? "top"
      : /silk/i.test(desc) ? "silk" : /drill/i.test(desc) ? "drill" : null;
    if (role) roles[base] = role;
  }
  const dsec = text.split(/Drill hole layer/i)[1];
  if (dsec) for (const m of dsec.matchAll(/T(\d+)\s+([\d.]+)/g)) toolSizes[String(Number(m[1]))] = Number(m[2]) * unit;
  return { roles, toolSizes };
}

/* ---------- Clasificación de archivos ---------- */

export function roleOf(name, text, infRoles = {}) {
  const base = name.toLowerCase();
  if (infRoles[base]) return infRoles[base];
  const ext = base.includes(".") ? base.split(".").pop() : "";
  if (["gb1", "gtl"].includes(ext)) return "top";
  if (["gb0", "gbl"].includes(ext)) return "bottom";
  if (["gb2", "gto", "gbo"].includes(ext)) return "silk";
  if (["drl", "xln", "exc", "ncd"].includes(ext)) return "drill";
  if (ext === "txt" && /^\s*M48/m.test(text.slice(0, 400))) return "drill";
  if (["gbr", "ger", "gerber", "pho", "art"].includes(ext)) {
    if (/(^|[^a-z])f[._]cu/.test(base)) return "top"; // nombres de KiCad: x-F_Cu.gbr, x-B_Cu.gbr
    if (/(^|[^a-z])b[._]cu/.test(base)) return "bottom";
    // máscara, pasta, contorno, fabricación e internas no son capas de cobre exterior
    if (/mask|paste|edge[._]?cuts|outline|profile|courtyard|adhes|margin|[fb][._]fab|user[._]|in\d+[._]cu/.test(base)) return null;
    if (/silk|legend|overlay/.test(base)) return "silk";
    if (/bottom|solder|_b\./.test(base)) return "bottom";
    if (/drill/.test(base)) return "drill";
    return "top";
  }
  return null;
}

import "./style.css";
import JSZip from "jszip";
import { parseGerber, parseDrill, parseInf, roleOf } from "./gerber.js";
import { layerShapes, shapesBounds, createField, contoursAt, loopsToPath } from "./geometry.js";
import { findNets, netAt, bestNet, buildPour, widePasses, rasterPlane, linesToPath, shapesToPath } from "./pour.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (n) => Number(n.toFixed(4));
const status = (t) => ($("status").textContent = t);
const APP_VERSION = "1.6";
$("appVersion").textContent = "v" + APP_VERSION; // si en pantalla sigue "v?", main.js no se actualizó o no se cargó

// Aviso emergente: confirma visualmente cada acción (además del texto de estado de la cabecera).
let toastTimer = 0;
function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
}
const notify = (msg) => { status(msg); toast(msg); };

// Ningún error debe pasar en silencio.
window.addEventListener("error", (e) => notify("Error en el script: " + (e.message || "desconocido")));
window.addEventListener("unhandledrejection", (e) => notify("Error: " + (e.reason?.message || e.reason)));

// Colores del láser K40 (K40 Whisperer): rojo = corte, azul = grabado vectorial, negro = raster
const COLOR = { cut: "#ff0000", vector: "#0000ff", raster: "#000000" };
// K40 Whisperer solo lee bien el color de cada elemento si va en `style` (como lo reescribe Inkscape),
// por eso cada trazo lleva el estilo en línea (y también como atributos) en vez de heredarlo del grupo <g>.
const sV = (w) => `fill="none" stroke="${COLOR.vector}" stroke-width="${w}" stroke-linejoin="round" style="fill:none;stroke:${COLOR.vector};stroke-width:${w};stroke-linejoin:round"`;
const sC = (w) => `fill="none" stroke="${COLOR.cut}" stroke-width="${w}" style="fill:none;stroke:${COLOR.cut};stroke-width:${w}"`;
const sR = `fill="${COLOR.raster}" fill-rule="evenodd" stroke="none" style="fill:${COLOR.raster};fill-rule:evenodd;stroke:none"`;
const sW = `fill="#ffffff" fill-rule="evenodd" stroke="none" style="fill:#ffffff;fill-rule:evenodd;stroke:none"`; // "sin quemar" encima de negro
const BASE_BTN = { top: "topBtn", bottom: "bottomBtn" }; // cara de trabajo (define la orientación de todo)
const OVER_BTN = { copper: "copperBtn", silk: "silkBtn", drill: "drillBtn", back: "backBtn" }; // capas on/off que se superponen

let selectedFiles = [], model = null, baseLayer = "top", overlays = { copper: true, silk: false, drill: false, back: false };
let zoom = 1, pan = { x: 0, y: 0 }, drag = null;
let cache = new Map();
let pourSel = { top: [], bottom: [] }; // redes conectadas al plano (modo manual), por cara

/* ---------- Carga de archivos ---------- */

async function readRaw() {
  const raw = [];
  for (const f of selectedFiles) {
    if (/\.zip$/i.test(f.name)) {
      const z = await JSZip.loadAsync(await f.arrayBuffer());
      for (const e of Object.values(z.files)) {
        const base = e.name.split("/").pop();
        if (e.dir || !base || base.startsWith(".") || e.name.startsWith("__MACOSX")) continue;
        raw.push({ name: base, text: new TextDecoder().decode(await e.async("uint8array")) });
      }
    } else raw.push({ name: f.name, text: new TextDecoder().decode(new Uint8Array(await f.arrayBuffer())) });
  }
  return raw;
}

function classify(raw) {
  const inf = raw.find((x) => /\.inf$/i.test(x.name));
  const info = parseInf(inf ? inf.text : "");
  const files = [];
  for (const r of raw) {
    const role = roleOf(r.name, r.text, info.roles);
    if (role) files.push({ ...r, role });
  }
  return { files, info, count: raw.length, raw };
}

function holeMatchScore(holes, flashes) {
  if (!holes.length || !flashes.length) return 0;
  let ok = 0;
  for (const h of holes) if (flashes.some((f) => Math.hypot(f.x - h.x, f.y - h.y) < 0.05)) ok++;
  return ok / holes.length;
}

function buildModel(data) {
  const layers = {}, warnings = [];
  const drills = [];
  for (const f of data.files) {
    if (f.role === "drill") { drills.push(f); continue; }
    if (layers[f.role]) warnings.push(`Hay más de un archivo para la capa ${f.role}; se usa ${f.name}.`);
    const g = parseGerber(f.text);
    g.file = f.name;
    layers[f.role] = g;
    for (const w of g.warnings) warnings.push(`${f.name}: ${w}`);
  }
  if (!Object.keys(layers).length) throw Error("No se encontraron capas Gerber reconocibles.");

  // Puede haber varios archivos de taladros (p. ej. metalizados y no metalizados): se suman.
  const pads = [...(layers.top?.flashes || []), ...(layers.bottom?.flashes || [])];
  const read = drills.map((f) => {
    const opts = { toolSizes: data.info.toolSizes }, base = parseDrill(f.text, opts);
    return { f, opts, dec: base.dec, holes: base.holes, score: holeMatchScore(base.holes, pads), auto: false };
  }).filter((r) => r.holes.length);
  // Los no metalizados no llevan pad: si otro archivo ya encaja con los pads, no se toca su formato.
  if (pads.length && !read.some((r) => r.score >= 0.6)) {
    for (const r of read) {
      for (const dec of [2, 3, 4, 5]) {
        if (dec === r.dec) continue;
        const cand = parseDrill(r.f.text, { ...r.opts, dec }), sc = holeMatchScore(cand.holes, pads);
        if (sc > r.score) Object.assign(r, { score: sc, holes: cand.holes, dec, auto: true });
      }
    }
    if (read.length && !read.some((r) => r.score >= 0.6)) warnings.push("Los taladros no coinciden con los pads: revisa el formato del .drl.");
  }
  const holes = read.flatMap((r) => r.holes);
  const drillNote = [...new Set(read.map((r) => `${r.dec} decimales${r.auto ? " (autodetectado)" : ""}`))].join(" / ");

  const shapes = {};
  const all = [];
  for (const [k, L] of Object.entries(layers)) {
    shapes[k] = layerShapes(L);
    all.push(...shapes[k].all);
  }
  all.push(...holes.map((h) => ({ t: "cap", ax: h.x, ay: h.y, bx: h.x, by: h.y, r: h.d / 2 })));
  const cu = [];
  for (const k of ["top", "bottom"]) if (shapes[k]) cu.push(...shapes[k].all);
  cu.push(...holes.map((h) => ({ t: "cap", ax: h.x, ay: h.y, bx: h.x, by: h.y, r: h.d / 2 })));
  const nTr = (k) => (layers[k] ? layers[k].strokes.length : -1);
  const copperSide = nTr("bottom") >= nTr("top") ? "bottom" : "top"; // la cara con más trazas
  return { layers, shapes, holes, bounds: shapesBounds(all), copperBounds: shapesBounds(cu.length ? cu : all), copperSide, nets: {}, drillNote, warnings, files: data.files.map((f) => `${f.name} → ${f.role}`) };
}

/* ---------- Plano de cobre ---------- */

const netsOf = (side) => (model.shapes[side] ? (model.nets[side] ||= findNets(model.shapes[side])) : null);

// Redes que se conectan al plano en la cara activa: [] = sin plano.
function pourNets() {
  const mode = $("pour").value, info = mode === "off" ? null : netsOf(baseLayer);
  if (!info || !info.nets.length) return [];
  if (mode === "auto") return [bestNet(info)];
  return pourSel[baseLayer].filter((i) => i < info.nets.length);
}

function pourFor(s, offsets) {
  const sel = pourNets();
  if (!sel.length) return null;
  const info = netsOf(baseLayer), rc = boardRect(s);
  const key = "pour|" + JSON.stringify([baseLayer, sel, offsets, s.kerf, s.wide, s.fine, s.thermal, s.spoke, cellSize(), rc]);
  if (!cache.has(key)) {
    for (const k of [...cache.keys()]) if (k.startsWith("pour|")) cache.delete(k);
    cache.set(key, buildPour(info, sel, { offsets, wide: s.wide, thermalOffsets: !s.wide ? offsets : s.fine ? offsets.map((_, i) => offsets[0] + i * s.fine) : offsets.slice(0, 1), kerf: s.kerf, cell: cellSize(), thermal: s.thermal, spoke: s.spoke, board: rc }));
  }
  return { ...cache.get(key), sel, info };
}

// Cobre completo (pads + trazas y, si está activo, el plano) en negro para grabar por raster.
// Normal: negro = cobre que se conserva (se invierte en K40 Whisperer). Negativo: negro = lo que se quema, solo dentro de la placa.
function copperRaster(s, sh, rc, k, clean) {
  // El haz se come medio kerf del borde: el relleno va medio kerf más ancho. Con contorno azul llega hasta esa línea.
  const kf = s.pad === "bothAll" ? k : s.kerf / 2;
  const [loops] = loopsFor(baseLayer + ":fill", sh.all, [kf]);
  const keep = s.neg ? sW : sR, burn = s.neg ? sR : sW;
  const sel = pourNets(), net = netsOf(baseLayer);
  let c = "", info = "relleno negro de pads y trazas";
  if (sel.length) {
    const last = k + (s.step > 1e-9 ? s.passes - 1 : 0) * s.step; // el plano empieza después de la última pasada
    const gap = kf + Math.max(s.kerf, 0.1);
    const o = { clear: Math.max(last, gap), ring: Math.max(k, gap), kerf: s.kerf, thermal: s.thermal, spoke: s.spoke, board: rc, cell: cellSize() };
    const key = "rplane|" + JSON.stringify([baseLayer, sel, o]);
    if (!cache.has(key)) {
      for (const q of [...cache.keys()]) if (q.startsWith("rplane|")) cache.delete(q);
      cache.set(key, rasterPlane(net, sel, o));
    }
    const p = cache.get(key), poly = (l) => l.map((q) => `<path ${l === p.spokes ? keep : burn} d="${linesToPath([q])}Z"/>`).join("");
    // se pinta por capas: plano, anillos térmicos, puentes y zona despejada de las otras redes
    c += `<path ${keep} d="${roundedRectPath(rc)}"/>` + poly(p.rings) + poly(p.spokes) + (p.zone.length ? `<path ${burn} d="${loopsToPath(p.zone)}"/>` : "");
    info += ` + plano conectado a ${sel.map((i) => netName(net, i)).join(" + ")}, a ${o.clear.toFixed(2)} mm de las demás redes`;
  } else if (s.neg) c += `<path ${burn} d="${roundedRectPath(rc)}"/>`;
  c += `<path ${keep} d="${loopsToPath(loops)}"/>`;
  if (!clean && sel.length) c += `<path d="${shapesToPath(sel.flatMap((i) => net.nets[i].shapes))}" fill="#1f9d55" stroke="none"/>`;
  info += s.neg ? " · NEGATIVO: el láser quema lo negro, no inviertas en K40 Whisperer" : " · activa «Invert Raster Color» en K40 Whisperer";
  const tight = net.gaps.filter((g) => g.gap < 2 * kf + 0.03);
  if (tight.length && s.pad === "filledAll") info += ` · ⚠ ${tight.length} par(es) de redes están a solo ${tight[0].gap.toFixed(2)} mm: con este kerf se unirían`;
  return { svg: `<g id="raster-cobre-negro">${c}</g>`, info };
}

const netName = (info, i) => `red ${i + 1} (${info.nets[i].pads.length} pads)`;

function pourReport({ check: c, sel, info }) {
  const out = [`plano conectado a ${sel.map((i) => netName(info, i)).join(" + ")}, ${c.planePct.toFixed(0)} % de la placa`];
  if (c.outPads) out.push(`⚠ ${c.outPads} de ${c.pads} pads de esa red NO quedan unidos al plano`);
  if (c.shorts.length) out.push(`⚠ CORTO: ${c.shorts.map(([a, b]) => `${netName(info, a)} con ${b < 0 ? "el plano" : netName(info, b)}`).join("; ")}`);
  if (c.broken.length) out.push(`⚠ pista cortada en ${c.broken.map((i) => netName(info, i)).join(", ")}`);
  if (out.length === 1) out.push("comprobado: sin cortos ni pads sueltos");
  return out.join(" · ");
}

/* ---------- Geometría derivada (con caché) ---------- */

const cellSize = () => Number($("precision").value);

// El campo de distancia se calcula una vez por capa (con el offset máximo redondeado hacia
// arriba a múltiplos de 0.25 mm) y se reutiliza para todas las pasadas.
function loopsFor(key, shapes, offsets) {
  const cell = cellSize();
  const maxOff = Math.max(0, ...offsets);
  const q = Math.ceil((maxOff + 1e-9) / 0.25) * 0.25;
  const fk = `field|${key}|${cell}|${q}`;
  if (!cache.has(fk)) {
    for (const k of [...cache.keys()]) if (k.startsWith(`field|${key}|`)) cache.delete(k); // un solo campo vivo por capa
    for (const k of [...cache.keys()]) if (k.startsWith(`loops|${key}|`)) cache.delete(k);
    cache.set(fk, createField(shapes, q, cell));
  }
  return offsets.map((o) => {
    const lk = `loops|${key}|${cell}|${q}|${o.toFixed(4)}`;
    if (!cache.has(lk)) cache.set(lk, contoursAt(cache.get(fk), o));
    return cache.get(lk);
  });
}

// Cara de trabajo elegida (la que queda hacia arriba al grabar el cobre). Fija la orientación de todas
// las capas, esté el cobre visible o no.
const workSide = () => baseLayer;

// Todas las capas se ven desde la cara de trabajo elegida: con la cara inferior todo sale espejado y con la
// superior no, así comparten marco y se pueden superponer en un solo archivo (el giro físico de la placa se
// hace en K40 Whisperer). role "back" = trasera y serigrafía; con "Opuesta" (Avanzado) llevan el espejo contrario.
function mirrorFor(role) {
  const m = $("mirror").value;
  if (m !== "auto") return m;
  const bottomUp = workSide() === "bottom";
  const same = role === "copper" || $("backOrient").value === "same";
  return (same ? bottomUp : !bottomUp) ? "horizontal" : "none";
}

function settings() {
  return {
    exp: Number($("expansion").value), kerf: Number($("kerf").value), contour: Number($("contour").value),
    passes: Number($("passes").value), fine: Number($("passStep").value), coarse: Number($("passCoarse").value),
    step: Number($("passStep").value) + Number($("passCoarse").value), // las dos separaciones se suman
    wide: Number($("passStep").value) + Number($("passCoarse").value) > 0.3 + 1e-9, // hasta 0.30 mm se usa el cálculo fino
    pad: $("padMode").value, neg: $("negRaster").checked, holes: ["mark", "cut", "both"].includes($("holeMode").value) ? $("holeMode").value : "mark",
    boardMargin: Number($("boardMargin").value), cornerR: Number($("cornerR").value), minHole: Number($("minHole").value),
    cutKerf: Number($("cutKerf").value), thermal: $("thermal").checked, spoke: Number($("spoke").value),
    outlineCu: $("outlineCu").checked, reg: $("regMarks").checked,
  };
}

// Radio del círculo de corte: el haz se come medio kerf hacia fuera, así que se dibuja más pequeño.
const cutRadius = (d, s) => fmt(Math.max((d - s.cutKerf) / 2, 0.05));

function holesMarkup(mode, s) {
  let out = "";
  if (mode === "cut" || mode === "both") {
    out += `<g id="corte-taladros-rojo">` +
      model.holes.map((q) => `<circle ${sC(0.1)} cx="${fmt(q.x)}" cy="${fmt(-q.y)}" r="${cutRadius(q.d, s)}"/>`).join("") + "</g>";
  }
  if (mode === "mark" || mode === "both") {
    out += `<g id="marcas-taladros-azul"><path ${sV(0.08)} d="${crossPath(model.holes)}"/></g>`;
  }
  return out;
}

function boardRect(s) {
  const b = model.copperBounds, m = s.boardMargin;
  const w = b.maxX - b.minX + 2 * m, h = b.maxY - b.minY + 2 * m;
  return { x0: b.minX - m, y0: b.minY - m, x1: b.maxX + m, y1: b.maxY + m, r: Math.min(s.cornerR, w / 2, h / 2) };
}

// Rectángulo redondeado (coordenadas Gerber, Y arriba) como path SVG (Y abajo); d > 0 lo agranda.
function roundedRectPath(rc, d = 0) {
  const X0 = rc.x0 - d, X1 = rc.x1 + d, Y0 = -(rc.y1 + d), Y1 = -(rc.y0 - d);
  const r = Math.max(0, rc.r + d);
  if (r < 1e-6) return `M${fmt(X0)},${fmt(Y0)}H${fmt(X1)}V${fmt(Y1)}H${fmt(X0)}Z`;
  return `M${fmt(X0 + r)},${fmt(Y0)}H${fmt(X1 - r)}A${fmt(r)},${fmt(r)} 0 0 1 ${fmt(X1)},${fmt(Y0 + r)}V${fmt(Y1 - r)}A${fmt(r)},${fmt(r)} 0 0 1 ${fmt(X1 - r)},${fmt(Y1)}H${fmt(X0 + r)}A${fmt(r)},${fmt(r)} 0 0 1 ${fmt(X0)},${fmt(Y1 - r)}V${fmt(Y0 + r)}A${fmt(r)},${fmt(r)} 0 0 1 ${fmt(X0 + r)},${fmt(Y0)}Z`;
}

const crossPath = (pts, half = 0.3) => pts.map((q) => `M${fmt(q.x - half)},${fmt(-q.y)}L${fmt(q.x + half)},${fmt(-q.y)}M${fmt(q.x)},${fmt(-q.y - half)}L${fmt(q.x)},${fmt(-q.y + half)}`).join("");

// Dos marcas en esquinas opuestas, fuera de la placa; se espejan con el resto del job.
function regMarkup(rc, tag) {
  const pts = [{ x: rc.x0 - 3, y: rc.y0 - 3 }, { x: rc.x1 + 3, y: rc.y1 + 3 }];
  return `<g id="registro-${tag}-azul"><path ${sV(0.08)} d="${crossPath(pts, 1.5)}"/>` +
    pts.map((q) => `<circle ${sV(0.08)} cx="${fmt(q.x)}" cy="${fmt(-q.y)}" r="0.75"/>`).join("") + "</g>";
}

// Cotas del área de corte (solo editor): ancho y alto en cm, junto al contorno ya espejado.
function dimsMarkup(rc, vx, vy, w, h, fs) {
  const m = mirrorFor("copper");
  let X0 = rc.x0, X1 = rc.x1, Y0 = -rc.y1, Y1 = -rc.y0;
  if (m === "horizontal") { const t = 2 * vx + w; [X0, X1] = [t - X1, t - X0]; }
  else if (m === "vertical") { const t = 2 * vy + h; [Y0, Y1] = [t - Y1, t - Y0]; }
  const off = fs * 1.6, tk = fs * 0.45, col = "#5b6b7d", sw = fmt(fs * 0.06);
  const yL = Y1 + off, xL = X1 + off;
  const cm = (mm) => (mm / 10).toFixed(2) + " cm";
  const line = (x1, y1, x2, y2, dash) => `<line x1="${fmt(x1)}" y1="${fmt(y1)}" x2="${fmt(x2)}" y2="${fmt(y2)}" stroke="${col}" stroke-width="${sw}"${dash ? ` stroke-dasharray="${fmt(fs * 0.3)} ${fmt(fs * 0.3)}" opacity=".6"` : ""}/>`;
  const txt = `font-family="Inter,Segoe UI,Arial,sans-serif" font-size="${fmt(fs)}" font-weight="600" fill="#3a4756" text-anchor="middle"`;
  const cx = fmt((X0 + X1) / 2), cy = fmt((Y0 + Y1) / 2), tx = fmt(xL + fs * 1.25);
  return `<g id="cotas-editor" pointer-events="none">` +
    line(X0, Y1, X0, yL + tk, true) + line(X1, Y1, X1, yL + tk, true) + line(X0, yL, X1, yL) + line(X0, yL - tk, X0, yL + tk) + line(X1, yL - tk, X1, yL + tk) +
    `<text x="${cx}" y="${fmt(yL + fs * 1.35)}" ${txt}>${cm(rc.x1 - rc.x0)}</text>` +
    line(X1, Y0, xL + tk, Y0, true) + line(X1, Y1, xL + tk, Y1, true) + line(xL, Y0, xL, Y1) + line(xL - tk, Y0, xL + tk, Y0) + line(xL - tk, Y1, xL + tk, Y1) +
    `<text x="${tx}" y="${cy}" transform="rotate(-90 ${tx} ${cy})" ${txt} dominant-baseline="middle">${cm(rc.y1 - rc.y0)}</text></g>`;
}

function viewBounds(s) {
  const b = model.bounds, r = boardRect(s);
  return { minX: Math.min(b.minX, r.x0), minY: Math.min(b.minY, r.y0), maxX: Math.max(b.maxX, r.x1), maxY: Math.max(b.maxY, r.y1) };
}

const mirrorText = (m) => (m === "none" ? "sin espejo" : m === "horizontal" ? "espejo horizontal" : "espejo vertical");
const MIRROR_TF = (m, vx, vy, w, h) => m === "horizontal" ? ` transform="translate(${fmt(2 * vx + w)} 0) scale(-1 1)"`
  : m === "vertical" ? ` transform="translate(0 ${fmt(2 * vy + h)}) scale(1 -1)"` : "";

// Cada capa activa es un grupo con su propio espejo; todas comparten lienzo y origen, así se pueden
// superponer y exportar en un solo archivo.
function currentSvg(clean = false) {
  const s = settings();
  const k = s.exp + s.kerf / 2;
  const rc = boardRect(s);
  const groups = [];

  if (overlays.copper && model.shapes[baseLayer]) {
    const sh = model.shapes[baseLayer];
    let c = "", info = "";
    if (s.pad !== "filled" && s.pad !== "filledAll") {
      // Pasada i = contorno a k + i·separación. Con separación <= kerf las pasadas se solapan
      // y forman una franja continua de ancho ≈ kerf + (pasadas−1)·separación.
      // Con separación total 0 todas las pasadas caerían en la misma línea: se graba una sola.
      const nP = s.step > 1e-9 ? s.passes : 1;
      const offsets = Array.from({ length: nP }, (_, i) => k + i * s.step);
      const strip = s.step - s.kerf; // cobre que queda entre dos líneas
      const band = nP > 1 && strip > 1e-6 ? `última pasada a ${offsets[nP - 1].toFixed(2)} mm del cobre, quedan tiras de ≈ ${strip.toFixed(2)} mm entre líneas`
        : `franja ≈ ${(s.kerf + (nP - 1) * s.step).toFixed(2)} mm`;
      const outside = (lists) => { // pasadas que caen enteras fuera de la placa
        const z = s.wide ? lists.filter((p) => !p.closed.length && !p.open.length).length : 0;
        return z ? ` · ${z} pasada(s) caen fuera de la placa y no se graban` : "";
      };
      const pour = pourFor(s, offsets);
      if (pour) {
        const paths = pour.passes.map((p) => loopsToPath(p.closed) + linesToPath(p.open));
        const n = pour.passes.reduce((a, p) => a + p.closed.length + p.open.length, 0);
        info = `${n} trazos · ${nP} pasada(s), ${band}${outside(pour.passes)} · ${pourReport(pour)}`;
        const preview = clean ? "" : `<clipPath id="placa-clip"><path d="${roundedRectPath(rc)}"/></clipPath><path clip-path="url(#placa-clip)" d="${roundedRectPath(rc, 1)}${loopsToPath(pour.zone)}" fill="#1f9d5526" fill-rule="evenodd" stroke="none"/>` +
          `<path d="${shapesToPath(pour.sel.flatMap((i) => pour.info.nets[i].shapes))}" fill="#1f9d55" fill-opacity=".45" stroke="none"/>`;
        c += `<g id="grabado-vector-azul">${preview}` +
          paths.map((d, i) => (d ? `<g id="pasada-${i + 1}"><path ${sV(fmt(s.contour))} d="${d}"/></g>` : "")).join("") +
          (pour.thermals.length ? `<g id="alivios-termicos"><path ${sV(fmt(s.contour))} d="${linesToPath(pour.thermals)}"/></g>` : "") + "</g>";
      } else {
      // Pasadas en mm: la primera es la de siempre; las demás se recortan al borde de la placa.
      const wide = s.wide && nP > 1;
      const passLoops = loopsFor(baseLayer + ":all", sh.all, wide ? offsets.slice(0, 1) : offsets);
      let far = [];
      if (wide) {
        const wk = "wide|" + JSON.stringify([baseLayer, offsets, cellSize(), rc]);
        if (!cache.has(wk)) {
          for (const q of [...cache.keys()]) if (q.startsWith("wide|")) cache.delete(q);
          cache.set(wk, widePasses(sh.all, offsets.slice(1), rc, cellSize()));
        }
        far = cache.get(wk);
      }
      const n = passLoops.reduce((a, l) => a + l.length, 0), pts = passLoops.reduce((a, ls) => a + ls.reduce((b, l) => b + l.length, 0), 0);
      info = `${n + far.reduce((a, p) => a + p.closed.length + p.open.length, 0)} lazos, ${pts} vértices · ${nP} pasada(s), ${band}${outside(far)}`;
      const preview = clean ? "" : `<path d="${loopsToPath(passLoops[0])}" fill="#2f6fed1f" fill-rule="evenodd" stroke="none"/>`;
      c += `<g id="grabado-vector-azul">${preview}` +
        passLoops.map((ls, i) => `<g id="pasada-${i + 1}"><path ${sV(fmt(s.contour))} d="${loopsToPath(ls)}"/></g>`).join("") +
        far.map((p, i) => (p.closed.length + p.open.length ? `<g id="pasada-${i + 2}"><path ${sV(fmt(s.contour))} d="${loopsToPath(p.closed)}${linesToPath(p.open)}"/></g>` : "")).join("") + "</g>";
      const tight = netsOf(baseLayer).gaps.filter((g) => g.gap < 2 * k);
      if (tight.length) info += ` · ⚠ ${tight.length} par(es) de redes quedan UNIDOS: están a ${tight[0].gap.toFixed(2)} mm y hace falta distancia + kerf/2 menor que ${(tight[0].gap / 2).toFixed(2)} mm (o usa el plano de cobre, que lo resuelve solo)`;
      }
    }
    if (s.pad === "filledAll" || s.pad === "bothAll") {
      const r = copperRaster(s, sh, rc, k, clean);
      c += r.svg;
      info += (info ? " · " : "") + r.info;
    } else if (s.pad !== "outline" && sh.pads.length) {
      const [loops] = loopsFor(baseLayer + ":pads", sh.pads, [k]);
      c += `<g id="raster-pads-negro"><path ${sR} d="${loopsToPath(loops)}"/></g>`;
      info += (info ? " · " : "") + "relleno de pads";
    }
    if (s.outlineCu) {
      // Franja de pasadas centrada en el contorno de la placa: al atacar el cobre, la placa se separa sola.
      // Con separaciones amplias usa solo la fina: si no, las líneas cruzarían el circuito.
      const bs = s.wide ? s.fine : s.step, nB = bs > 1e-9 ? s.passes : 1;
      const ds = Array.from({ length: nB }, (_, i) => (i - (nB - 1) / 2) * bs);
      c += `<g id="contorno-placa-azul">` +
        ds.map((d, i) => `<g id="placa-pasada-${i + 1}"><path ${sV(fmt(s.contour))} d="${roundedRectPath(rc, d)}"/></g>`).join("") + "</g>";
    }
    if (s.reg) c += regMarkup(rc, "cobre");
    groups.push({ id: "cobre", slug: "cobre-" + (baseLayer === "top" ? "superior" : "inferior"), label: "Cobre " + (baseLayer === "top" ? "superior" : "inferior"), role: "copper", content: c, info });
  }

  if (overlays.drill && model.holes.length) {
    groups.push({ id: "taladros", slug: "taladros", label: "Taladros", role: "copper", content: holesMarkup(s.holes, s), info: `${model.holes.length} agujeros (${s.holes === "mark" ? "marca azul" : s.holes === "cut" ? "corte rojo" : "marca + corte"})` });
  }

  if (overlays.silk && model.shapes.silk) {
    const [loops] = loopsFor("silk:all", model.shapes.silk.all, [0]);
    groups.push({ id: "serigrafia", slug: "serigrafia", label: "Serigrafía", role: "back", content: `<g id="raster-serigrafia-negro"><path ${sR} d="${loopsToPath(loops)}"/></g>`, info: `${loops.length} lazos (raster negro)` });
  }

  if (overlays.back) {
    // Cara de fibra: corte rojo (primero los agujeros y luego el contorno) y marcas azules de los agujeros pequeños.
    const cutH = model.holes.filter((h) => h.d >= s.minHole), markH = model.holes.filter((h) => h.d < s.minHole);
    let c = `<g id="corte-trasera-rojo">` +
      cutH.map((q) => `<circle ${sC(0.1)} cx="${fmt(q.x)}" cy="${fmt(-q.y)}" r="${cutRadius(q.d, s)}"/>`).join("") + `<path ${sC(0.1)} d="${roundedRectPath(rc, s.cutKerf / 2)}"/></g>`;
    if (markH.length) c += `<g id="marcas-trasera-azul"><path ${sV(0.08)} d="${crossPath(markH)}"/></g>`;
    if (s.reg) c += regMarkup(rc, "trasera");
    groups.push({ id: "trasera", slug: "trasera", label: "Trasera (corte)", role: "back", content: c, info: `placa ${fmt(rc.x1 - rc.x0)} × ${fmt(rc.y1 - rc.y0)} mm, ${cutH.length} agujero(s) a cortar, ${markH.length} marca(s) de centro` });
  }

  const notes = [];
  const used = [...cache.entries()].filter(([q]) => q.startsWith("field|" + baseLayer) || q.startsWith("pour|")).map(([, f]) => f?.cell || 0);
  const real = Math.max(0, ...used);
  if (real > cellSize() + 1e-9) notes.push(`⚠ Precisión real ${real.toFixed(3)} mm (pediste ${cellSize()} mm): la placa es muy grande para la memoria del navegador.`);
  if ($("pour").value === "manual" && !pourNets().length) notes.push("Plano de cobre: haz clic en la red (GND, VCC…) que quieres conectar.");
  if (overlays.copper && !model.shapes[baseLayer]) notes.push(`No hay capa de cobre en la cara ${baseLayer === "top" ? "superior" : "inferior"}.`);

  const b = viewBounds(s);
  const fs = Math.max(1.4, Math.max(b.maxX - b.minX, b.maxY - b.minY) / 45); // tamaño del texto de las cotas
  const margin = Math.max(6, fs * 3.6); // depende solo del tamaño de la placa: todos los jobs comparten origen y lienzo
  const vx = b.minX - margin, vy = -b.maxY - margin;
  const w = b.maxX - b.minX + margin * 2, h = b.maxY - b.minY + margin * 2;
  for (const g of groups) g.mirror = mirrorFor(g.role);
  const body = groups.map((g) => `<g id="${g.id}"${MIRROR_TF(g.mirror, vx, vy, w, h)}>${g.content}</g>`).join("");
  const grid = !clean && $("gridToggle").checked
    ? `<defs><pattern id="g" width="5" height="5" patternUnits="userSpaceOnUse"><path d="M5 0H0V5" fill="none" stroke="#dce2e8" stroke-width="0.08"/></pattern></defs><rect x="${fmt(vx)}" y="${fmt(vy)}" width="${fmt(w)}" height="${fmt(h)}" fill="url(#g)"/>` : "";
  const bg = clean ? "" : `<rect x="${fmt(vx)}" y="${fmt(vy)}" width="${fmt(w)}" height="${fmt(h)}" fill="#fff"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(w)}mm" height="${fmt(h)}mm" viewBox="${fmt(vx)} ${fmt(vy)} ${fmt(w)} ${fmt(h)}">${bg}${grid}<g id="diseno">${body}</g>${!clean && $("dimToggle").checked ? dimsMarkup(rc, vx, vy, w, h, fs) : ""}</svg>`;
  return { svg, groups, notes, board: { w: rc.x1 - rc.x0, h: rc.y1 - rc.y0 } };
}

/* ---------- Visor ---------- */

let pendingFrame = 0;
function schedule() {
  if (pendingFrame) return;
  pendingFrame = requestAnimationFrame(() => {
    pendingFrame = 0;
    try { render(); } catch (err) { status("Error de cálculo"); $("report").textContent = "Error al generar la geometría: " + err.message; console.error(err); }
  });
}

function render() {
  if (!model) return;
  const { svg, groups, notes, board } = currentSvg(false);
  $("pcbViewer").innerHTML = svg;
  applyTransform();
  const face = baseLayer === "top" ? "superior" : "inferior";
  $("jobInfo").textContent = `Cara ${face}: ` + (groups.length ? groups.map((g) => g.label).join(" + ") : "ninguna capa activada");
  const size = `${(board.w / 10).toFixed(2)} × ${(board.h / 10).toFixed(2)} cm`;
  $("boardSize").textContent = size;
  const minH = Number($("minHole").value), nCut = model.holes.filter((h) => h.d >= minH).length;
  const sizes = Object.entries(model.holes.reduce((a, h) => { const d = h.d.toFixed(2); a[d] = (a[d] || 0) + 1; return a; }, {})).map(([d, n]) => `${n} de ${d} mm`).join(", ");
  $("holeHint").textContent = `En «Trasera (corte)», los agujeros de este diámetro o mayores se cortan con el láser (círculo rojo); los más pequeños solo llevan una marca de centro azul para taladrarlos a mano. Tu diseño tiene ${sizes || "0 agujeros"}: ahora ${nCut} se cortan y ${model.holes.length - nCut} llevan solo marca.`;
  const lines = [`• Placa necesaria (área de corte, ancho × alto): ${size}  (${board.w.toFixed(1)} × ${board.h.toFixed(1)} mm)`, ...groups.map((g) => `• ${g.label} (${mirrorText(g.mirror)}): ${g.info}`), ...notes.map((n) => "• " + n)];
  $("report").textContent = ($("report").dataset.base || "") + "\n\nCapas en el SVG:\n" + (lines.join("\n") || "• ninguna");
  $("svgBtn").disabled = !groups.length;
}

function applyTransform() {
  const svg = $("pcbViewer").querySelector("svg");
  if (!svg) return;
  svg.style.transformOrigin = "center";
  svg.style.transform = `translate(${pan.x}px,${pan.y}px) scale(${zoom})`;
}

function fit() { zoom = 1; pan = { x: 0, y: 0 }; render(); }

function syncButtons() {
  for (const [k, id] of Object.entries(BASE_BTN)) $(id).classList.toggle("active", k === baseLayer);
  for (const [k, id] of Object.entries(OVER_BTN)) {
    $(id).classList.toggle("on", overlays[k]);
    $(id).setAttribute("aria-pressed", String(overlays[k]));
  }
}
function setBase(layer) { baseLayer = layer; syncButtons(); schedule(); save(); }
function toggleOverlay(key) { overlays[key] = !overlays[key]; syncButtons(); schedule(); save(); }

/* ---------- Eventos ---------- */

$("files").addEventListener("change", (e) => {
  selectedFiles = [...e.target.files];
  $("fileList").innerHTML = selectedFiles.map((f) => "• " + esc(f.name) + " (" + (f.size / 1024).toFixed(1) + " KB)").join("<br>") || "No hay archivos cargados";
  $("loadBtn").disabled = !selectedFiles.length;
  status(selectedFiles.length + " archivo(s) seleccionado(s)");
});

function openProject(data, view) {
  model = buildModel(data);
  cache = new Map();
  const ps = view?.pourSel || {};
  pourSel = { top: Array.isArray(ps.top) ? ps.top : [], bottom: Array.isArray(ps.bottom) ? ps.bottom : [] };
  for (const id of ["svgBtn", "fitBtn", "zoomIn", "zoomOut"]) $(id).disabled = false;
  $("topBtn").disabled = false;
  $("bottomBtn").disabled = false;
  $("copperBtn").disabled = !(model.layers.top || model.layers.bottom);
  $("silkBtn").disabled = !model.layers.silk;
  $("drillBtn").disabled = !model.holes.length;
  $("backBtn").disabled = false;
  // Se conservan la cara y las capas activas de la sesión anterior; si no hay, cara con más trazas.
  const ov = view?.overlays || {};
  baseLayer = view?.face === "top" || view?.face === "bottom" ? view.face : model.copperSide;
  overlays = { copper: ov.copper ?? true, silk: !!ov.silk && !!model.layers.silk, drill: !!ov.drill && model.holes.length > 0, back: !!ov.back };
  const lines = Object.entries(model.layers).map(([k, L]) => `${k}: ${L.strokes.length} trazos, ${L.flashes.length} pads${L.regions.length ? `, ${L.regions.length} regiones` : ""}`);
  let base = `Lectura completada.\nArchivos: ${model.files.join(" · ")}\nCapas: ${lines.join(" | ")}\nAgujeros: ${model.holes.length}${model.drillNote ? " (" + model.drillNote + ")" : ""}\nColores K40: azul = grabado vectorial, negro = raster, rojo = corte.`;
  if (model.warnings.length) base += "\nAdvertencias:\n- " + model.warnings.join("\n- ");
  $("report").dataset.base = base;
  syncButtons();
  fit();
  save();
}

$("loadBtn").addEventListener("click", async () => {
  try {
    status("Leyendo Gerber / Excellon…");
    const raw = await readRaw();
    openProject(classify(raw), model ? { face: baseLayer, overlays: { ...overlays } } : { ...ls.get(SETTINGS_KEY), pourSel: null }); // la red elegida no vale para otro diseño
    status("Diseño cargado");
    const name = selectedFiles.map((f) => f.name).join(", ");
    if (await idbSet("last", { name, savedAt: Date.now(), files: raw })) $("forgetBtn").hidden = false;
  } catch (err) {
    status("Error de lectura");
    $("report").textContent = "No se pudo procesar el diseño: " + err.message;
    console.error(err);
  }
});

for (const [key, id] of Object.entries(BASE_BTN)) $(id).addEventListener("click", () => model && setBase(key));
for (const [key, id] of Object.entries(OVER_BTN)) $(id).addEventListener("click", () => model && toggleOverlay(key));

/* ---------- Ajustes, perfiles y último proyecto (se guardan en este navegador) ---------- */

const RANGES = ["expansion", "kerf", "contour", "passStep", "passCoarse", "boardMargin", "cornerR", "minHole", "spoke", "cutKerf"]; // en mm
const SELECTS = ["padMode", "holeMode", "mirror", "backOrient", "precision", "pour"];
const CHECKS = ["outlineCu", "regMarks", "thermal", "negRaster"];
const VIEW = ["gridToggle", "dimToggle"]; // preferencias de vista: se recuerdan, pero no van en los perfiles
const KNOWN = new Set([...RANGES, "passes", ...SELECTS, ...CHECKS, ...VIEW]); // lista blanca al aplicar datos externos
const SETTINGS_KEY = "pcbToSvgSettings1", PRESETS_KEY = "pcbToSvgPresets1", LEGACY_KEY = "pcbToSvgProfile07";

const ls = {
  get(k) { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
};

function readParams(withView) {
  const o = {};
  for (const id of [...RANGES, "passes", ...SELECTS]) o[id] = $(id).value;
  for (const id of CHECKS) o[id] = $(id).checked;
  if (withView) for (const id of VIEW) o[id] = $(id).checked;
  return o;
}

function updateOutputs() {
  for (const id of RANGES) $(id + "Out").textContent = Number($(id).value).toFixed(2) + " mm";
  $("passesOut").textContent = $("passes").value;
  $("passTotal").textContent = (Number($("passStep").value) + Number($("passCoarse").value)).toFixed(2) + " mm";
}

function applyParams(o) {
  for (const [id, v] of Object.entries(o || {})) {
    if (!KNOWN.has(id)) continue;
    const el = $(id);
    if (el.type === "checkbox") el.checked = !!v;
    else if (el.tagName !== "SELECT" || [...el.options].some((op) => op.value === String(v))) el.value = v;
  }
  updateOutputs();
}

function save() { ls.set(SETTINGS_KEY, { ...readParams(true), face: baseLayer, overlays: { ...overlays }, pourSel }); }

for (const id of [...RANGES, "passes"]) $(id).addEventListener("input", () => { updateOutputs(); schedule(); save(); });
for (const id of [...SELECTS, ...CHECKS, ...VIEW]) $(id).addEventListener("change", () => { schedule(); save(); });

// Perfiles con nombre
function refreshPresets(selected = "") {
  const presets = ls.get(PRESETS_KEY) || {};
  $("presetSel").innerHTML = '<option value="">— Perfiles guardados —</option>' +
    Object.keys(presets).sort().map((n) => `<option value="${esc(n)}"${n === selected ? " selected" : ""}>${esc(n)}</option>`).join("");
}
function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name; a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1000);
}
$("presetSave").addEventListener("click", () => {
  const name = $("presetName").value.trim().slice(0, 60);
  if (!name) { notify("Escribe un nombre para el perfil"); $("presetName").focus(); return; }
  const presets = ls.get(PRESETS_KEY) || {};
  presets[name] = readParams(false);
  ls.set(PRESETS_KEY, presets);
  refreshPresets(name);
  $("presetName").value = "";
  notify(`Perfil «${name}» guardado`);
});
$("presetLoad").addEventListener("click", () => {
  const name = $("presetSel").value, p = (ls.get(PRESETS_KEY) || {})[name];
  if (!p) { notify("Elige un perfil de la lista"); return; }
  applyParams({ passCoarse: "0", negRaster: false, ...p }); schedule(); save(); // los perfiles antiguos no traen la separación en mm
  notify(`Perfil «${name}» aplicado`);
});
$("presetDel").addEventListener("click", () => {
  const name = $("presetSel").value, presets = ls.get(PRESETS_KEY) || {};
  if (!presets[name]) { notify("Elige un perfil de la lista"); return; }
  if (!confirm(`¿Borrar el perfil «${name}»?`)) return;
  delete presets[name];
  ls.set(PRESETS_KEY, presets);
  refreshPresets();
  notify("Perfil borrado");
});
$("presetExport").addEventListener("click", () => {
  const data = { app: "pcb-to-svg", version: 1, current: readParams(false), presets: ls.get(PRESETS_KEY) || {} };
  downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }), "pcb-to-svg-perfiles.json");
  notify("Perfiles exportados: pcb-to-svg-perfiles.json");
});
$("presetImport").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f) return;
  try {
    const d = JSON.parse(await f.text());
    if (d?.app !== "pcb-to-svg") throw Error("el archivo no es de pcb-to-svg");
    const presets = ls.get(PRESETS_KEY) || {};
    let n = 0;
    for (const [k, v] of Object.entries(d.presets || {})) if (v && typeof v === "object") { presets[String(k).slice(0, 60)] = v; n++; }
    if (!n && d.current && typeof d.current === "object") { presets[f.name.replace(/\.json$/i, "").slice(0, 60)] = d.current; n = 1; }
    ls.set(PRESETS_KEY, presets);
    refreshPresets();
    notify(`${n} perfil(es) importado(s)`);
  } catch (err) { notify("No se pudo importar: " + err.message); }
});

// Último proyecto: se guarda en IndexedDB y se restaura solo al volver a abrir la página.
function idbOpen() {
  return new Promise((res, rej) => {
    const r = indexedDB.open("pcb-to-svg", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("projects");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbRun(mode, fn) {
  try {
    const db = await idbOpen();
    return await new Promise((res, rej) => {
      const tx = db.transaction("projects", mode);
      const req = fn(tx.objectStore("projects"));
      tx.oncomplete = () => res(req && "result" in req ? req.result : true);
      tx.onerror = () => rej(tx.error);
    });
  } catch (err) { console.warn("Almacenamiento local no disponible:", err); return null; }
}
const idbSet = (k, v) => idbRun("readwrite", (st) => st.put(v, k));
const idbGet = (k) => idbRun("readonly", (st) => st.get(k));
const idbDel = (k) => idbRun("readwrite", (st) => st.delete(k));

$("forgetBtn").addEventListener("click", async () => {
  await idbDel("last");
  $("forgetBtn").hidden = true;
  notify("Proyecto guardado olvidado");
});

$("svgBtn").addEventListener("click", () => {
  if (!model) return;
  const out = currentSvg(true);
  if (!out.groups.length) return;
  const name = "pcb-k40-" + out.groups.map((g) => g.slug).join("_") + ".svg";
  downloadBlob(new Blob([out.svg], { type: "image/svg+xml" }), name);
  toast("SVG exportado: " + name);
});
$("fitBtn").addEventListener("click", fit);
$("zoomIn").addEventListener("click", () => { zoom = Math.min(zoom * 1.25, 8); applyTransform(); });
$("zoomOut").addEventListener("click", () => { zoom = Math.max(zoom / 1.25, 0.2); applyTransform(); });

const viewer = $("pcbViewer");
viewer.addEventListener("wheel", (e) => {
  if (!model) return;
  e.preventDefault();
  zoom = Math.max(0.2, Math.min(zoom * (e.deltaY < 0 ? 1.12 : 0.89), 8));
  applyTransform();
}, { passive: false });
viewer.addEventListener("pointerdown", (e) => { drag = { x: e.clientX - pan.x, y: e.clientY - pan.y, x0: e.clientX, y0: e.clientY }; viewer.setPointerCapture(e.pointerId); });
viewer.addEventListener("pointermove", (e) => { if (!drag) return; pan = { x: e.clientX - drag.x, y: e.clientY - drag.y }; applyTransform(); });
viewer.addEventListener("pointerup", (e) => {
  const click = drag && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 4;
  drag = null;
  if (click) pickNet(e.clientX, e.clientY);
});

// Modo manual del plano: un clic sobre una pista o pad conecta (o desconecta) esa red.
function pickNet(cx, cy) {
  const g = viewer.querySelector("#cobre");
  if (!model || !g || $("pour").value !== "manual") return;
  const p = new DOMPoint(cx, cy).matrixTransform(g.getScreenCTM().inverse());
  const info = netsOf(baseLayer), i = netAt(info, p.x, -p.y);
  if (i < 0) return;
  const cur = pourSel[baseLayer], on = !cur.includes(i);
  pourSel[baseLayer] = on ? [...cur, i] : cur.filter((q) => q !== i);
  notify(`${on ? "Conectada al plano" : "Desconectada del plano"}: ${netName(info, i)}`);
  schedule(); save();
}
viewer.addEventListener("pointercancel", () => (drag = null));

/* ---------- Tema claro / oscuro ---------- */
// index.html ya puso el tema guardado antes de pintar; claro si no hay ninguno.
function showTheme() {
  const dark = document.documentElement.dataset.theme === "dark";
  $("themeBtn").textContent = dark ? "☀ Claro" : "☾ Oscuro";
  $("themeBtn").title = dark ? "Cambiar a tema claro" : "Cambiar a tema oscuro";
}
$("themeBtn").addEventListener("click", () => {
  const t = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem("pcbToSvgTheme", t); } catch { /* sin almacenamiento: solo esta sesión */ }
  showTheme();
});
showTheme();

/* ---------- Arranque: ajustes guardados y restauración del último proyecto ---------- */
(async function init() {
  const saved = ls.get(SETTINGS_KEY);
  if (saved) applyParams(saved);
  else {
    const o = ls.get(LEGACY_KEY); // migración desde la versión anterior
    if (o) applyParams({ expansion: o.expansion, kerf: o.kerf, contour: o.contour, passes: o.passes, passStep: o.step, padMode: o.pad, holeMode: o.holes, mirror: o.mirror, backOrient: o.backOrient, precision: o.precision, boardMargin: o.boardMargin, cornerR: o.cornerR, minHole: o.minHole, outlineCu: o.outlineCu, regMarks: o.reg });
  }
  updateOutputs();
  refreshPresets();
  const rec = await idbGet("last");
  if (rec && Array.isArray(rec.files) && rec.files.length) {
    try {
      status("Restaurando proyecto…");
      openProject(classify(rec.files), saved);
      $("fileList").innerHTML = `• ${esc(rec.name)}<br><small>Proyecto restaurado (guardado el ${esc(new Date(rec.savedAt).toLocaleString())})</small>`;
      $("forgetBtn").hidden = false;
      status("Proyecto restaurado");
    } catch (err) { console.warn("No se pudo restaurar el proyecto:", err); status("Esperando archivos"); }
  }
})();

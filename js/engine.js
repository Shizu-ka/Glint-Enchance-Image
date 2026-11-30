(() => {
'use strict';

/* =====================================================================
   Glint: a photo enhancer that runs entirely in the browser.
   js/engine.js  the image engine: all pixel work, no interface (this file)
   js/app.js     the studio: everything you see and click
   The engine hands its tools to app.js through window.GlintEngine (last lines of this file).
   Plain scripts, not modules, so the page also works when opened straight from disk.
   ===================================================================== */

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const tick = () => new Promise(r => setTimeout(r, 0));

// iPhones and iPads cap canvas size well below desktop browsers
const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const MAX_PIXELS = IS_IOS ? 16e6 : 40e6;   // largest output the page will build
const MAX_MP = MAX_PIXELS / 1e6;
const FAST_PX = 0.8e6;     // working pixels while dragging a control
const FULL_PX = 9e6;       // working pixels once the control settles (covers a full 4K view at 100%)

/* ---------- canvases ---------- */
// Every working canvas is CPU-backed so pixels can be read without a GPU round trip.
function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, w | 0); c.height = Math.max(1, h | 0);
  c.ctx = c.getContext('2d', { willReadFrequently: true });
  return c;
}

// Half-size copies so zoomed-out views stay fast and clean on any browser.
function buildPyramid(c) {
  const levels = [c];
  let cur = c;
  while (Math.max(cur.width, cur.height) > 640) {
    const n = makeCanvas(Math.round(cur.width / 2), Math.round(cur.height / 2));
    n.ctx.imageSmoothingEnabled = true;
    n.ctx.imageSmoothingQuality = 'high';
    n.ctx.drawImage(cur, 0, 0, n.width, n.height);
    levels.push(n); cur = n;
  }
  return levels;
}
const pyramidOf = c => c.pyr || (c.pyr = buildPyramid(c));
function pickLevel(pyr, scale) {
  let i = 0;
  while (i + 1 < pyr.length && pyr[i + 1].width / pyr[0].width >= scale) i++;
  return pyr[i];
}

// Shrink a canvas to exactly tw x th.
function resizeDown(c, tw, th) {
  let cur = c;
  while (cur.width / 2 > tw) {                    // halve step by step: clean on every browser
    const n = makeCanvas(Math.round(cur.width / 2), Math.round(cur.height / 2));
    n.ctx.imageSmoothingQuality = 'high';
    n.ctx.drawImage(cur, 0, 0, n.width, n.height);
    cur = n;
  }
  const out = makeCanvas(tw, th);
  out.ctx.imageSmoothingQuality = 'high';
  out.ctx.drawImage(cur, 0, 0, tw, th);
  return out;
}
function downscaleTo(c, maxSide) {
  const k = maxSide / Math.max(c.width, c.height);
  if (!(k < 1)) return c;
  return resizeDown(c, Math.max(1, Math.round(c.width * k)), Math.max(1, Math.round(c.height * k)));
}

function canvasToBlob(c, type, quality) {
  return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('encode'))), type, quality));
}

/* ---------- turn, flip, crop ---------- */
// geom: { rot: quarter turns clockwise, flipH, flipV (applied before the turn), crop: {x,y,w,h} in 0..1 or null }
function orient(orig, g) {
  if (!g.rot && !g.flipH && !g.flipV) return orig;
  const sw = orig.width, sh = orig.height, odd = g.rot & 1;
  const c = makeCanvas(odd ? sh : sw, odd ? sw : sh), x = c.ctx;
  x.translate(c.width / 2, c.height / 2);
  x.rotate(g.rot * Math.PI / 2);
  x.scale(g.flipH ? -1 : 1, g.flipV ? -1 : 1);
  x.drawImage(orig, -sw / 2, -sh / 2);
  return c;
}
function cropPixels(c, r) {
  const x = clamp(Math.round(r.x * c.width), 0, c.width - 1), y = clamp(Math.round(r.y * c.height), 0, c.height - 1);
  return { x, y, w: clamp(Math.round(r.w * c.width), 1, c.width - x), h: clamp(Math.round(r.h * c.height), 1, c.height - y) };
}
function cropCanvas(c, r) {
  if (!r) return c;
  const q = cropPixels(c, r);
  if (q.w === c.width && q.h === c.height) return c;
  const out = makeCanvas(q.w, q.h);
  out.ctx.drawImage(c, q.x, q.y, q.w, q.h, 0, 0, q.w, q.h);
  return out;
}
// How a crop rectangle moves when the picture is turned or flipped (as seen on screen).
const turnRect = {
  cw: r => ({ x: 1 - r.y - r.h, y: r.x, w: r.h, h: r.w }),
  ccw: r => ({ x: r.y, y: 1 - r.x - r.w, w: r.h, h: r.w }),
  h: r => ({ x: 1 - r.x - r.w, y: r.y, w: r.w, h: r.h }),
  v: r => ({ x: r.x, y: 1 - r.y - r.h, w: r.w, h: r.h }),
};
function turnGeom(g, how) {
  const n = { ...g, crop: g.crop ? turnRect[how](g.crop) : null };
  if (how === 'cw') n.rot = (g.rot + 1) % 4;
  else if (how === 'ccw') n.rot = (g.rot + 3) % 4;
  else if ((how === 'h') !== !!(g.rot & 1)) n.flipH = !g.flipH;     // a sideways flip of a turned picture is an up-down flip of the original
  else n.flipV = !g.flipV;
  return n;
}

/* =====================================================================
   Image math
   ===================================================================== */

const pool = [];
function fbuf(i, n) {
  let b = pool[i];
  if (!b || b.length < n) b = pool[i] = new Float32Array(Math.ceil(n * 1.1));
  return b.length === n ? b : b.subarray(0, n);
}
let acc = new Float64Array(0);

// Box blur with replicated edges. src and dst may be the same buffer; tmp must differ.
function box(src, dst, tmp, w, h, r) {
  const inv = 1 / (2 * r + 1), wm = w - 1, hm = h - 1;
  for (let y = 0; y < h; y++) {
    const o = y * w;
    let s = src[o] * (r + 1);
    for (let k = 1; k <= r; k++) s += src[o + (k < wm ? k : wm)];
    for (let x = 0; x < w; x++) {
      tmp[o + x] = s * inv;
      const xa = x + r + 1, xb = x - r;
      s += src[o + (xa < wm ? xa : wm)] - src[o + (xb > 0 ? xb : 0)];
    }
  }
  if (acc.length < w) acc = new Float64Array(w);
  for (let x = 0; x < w; x++) acc[x] = tmp[x] * (r + 1);
  for (let k = 1; k <= r; k++) {
    const o = (k < hm ? k : hm) * w;
    for (let x = 0; x < w; x++) acc[x] += tmp[o + x];
  }
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) dst[o + x] = acc[x] * inv;
    const ya = y + r + 1, yb = y - r;
    const oa = (ya < hm ? ya : hm) * w, ob = (yb > 0 ? yb : 0) * w;
    for (let x = 0; x < w; x++) acc[x] += tmp[oa + x] - tmp[ob + x];
  }
}

function boxRadii(sigma) {
  const n = 3, wi = Math.sqrt(12 * sigma * sigma / n + 1);
  let wl = Math.floor(wi);
  if (wl % 2 === 0) wl--;
  const m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
  return [0, 1, 2].map(i => ((i < m ? wl : wl + 2) - 1) / 2);
}

function gaussSmall(src, dst, tmp, w, h, sigma) {
  const R = Math.max(1, Math.ceil(sigma * 2.6));
  const k = new Float32Array(R + 1);
  let sum = 0;
  for (let i = 0; i <= R; i++) { k[i] = Math.exp(-i * i / (2 * sigma * sigma)); sum += i ? 2 * k[i] : k[i]; }
  for (let i = 0; i <= R; i++) k[i] /= sum;
  const wm = w - 1, hm = h - 1, k0 = k[0];
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      let a = src[o + x] * k0;
      for (let i = 1; i <= R; i++) {
        const xl = x - i, xr = x + i;
        a += (src[o + (xl > 0 ? xl : 0)] + src[o + (xr < wm ? xr : wm)]) * k[i];
      }
      tmp[o + x] = a;
    }
  }
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) dst[o + x] = tmp[o + x] * k0;
    for (let i = 1; i <= R; i++) {
      const yu = y - i, yd = y + i, ki = k[i];
      const ou = (yu > 0 ? yu : 0) * w, od = (yd < hm ? yd : hm) * w;
      for (let x = 0; x < w; x++) dst[o + x] += (tmp[ou + x] + tmp[od + x]) * ki;
    }
  }
}

// Gaussian blur of src into scratch buffer 3. Uses buffers 4 and 7 as scratch.
function gauss(src, w, h, sigma) {
  const n = w * h, dst = fbuf(3, n), tmp = fbuf(7, n);
  if (sigma < 1.6) { gaussSmall(src, dst, tmp, w, h, sigma); return dst; }
  const t2 = fbuf(4, n), r = boxRadii(sigma);
  box(src, dst, tmp, w, h, r[0]);
  box(dst, t2, tmp, w, h, r[1]);
  box(t2, dst, tmp, w, h, r[2]);
  return dst;
}

// Edge-preserving denoise (guided filter). Luma guides itself and both chroma planes,
// so flat areas are smoothed while edges and their colors stay put.
function guidedDenoise(Y, Cb, Cr, w, h, r, epsY, epsC) {
  const n = w * h;
  const mI = fbuf(3, n), vI = fbuf(4, n), A = fbuf(5, n), B = fbuf(6, n), T = fbuf(7, n), U = fbuf(8, n);
  box(Y, mI, T, w, h, r);
  for (let i = 0; i < n; i++) U[i] = Y[i] * Y[i];
  box(U, vI, T, w, h, r);
  for (let i = 0; i < n; i++) { const v = vI[i] - mI[i] * mI[i]; vI[i] = v > 0 ? v : 0; }
  for (const C of [Cb, Cr]) {
    box(C, A, T, w, h, r);
    for (let i = 0; i < n; i++) U[i] = Y[i] * C[i];
    box(U, B, T, w, h, r);
    for (let i = 0; i < n; i++) {
      const a = (B[i] - mI[i] * A[i]) / (vI[i] + epsC);
      B[i] = A[i] - a * mI[i];
      U[i] = a;
    }
    box(U, A, T, w, h, r);
    box(B, U, T, w, h, r);
    for (let i = 0; i < n; i++) C[i] = A[i] * Y[i] + U[i];
  }
  for (let i = 0; i < n; i++) {
    const a = vI[i] / (vI[i] + epsY);
    U[i] = a;
    B[i] = mI[i] * (1 - a);
  }
  box(U, A, T, w, h, r);
  box(B, U, T, w, h, r);
  for (let i = 0; i < n; i++) Y[i] = A[i] * Y[i] + U[i];
}

/* ---------- what can be adjusted ---------- */
const PARAMS = [
  { g: 'light',  key: 'brightness', label: 'Brightness',  min: -100, max: 100, def: 0 },
  { g: 'light',  key: 'contrast',   label: 'Contrast',    min: -100, max: 100, def: 0 },
  { g: 'light',  key: 'highlights', label: 'Highlights',  min: -100, max: 100, def: 0 },
  { g: 'light',  key: 'shadows',    label: 'Shadows',     min: -100, max: 100, def: 0 },
  { g: 'light',  key: 'white',      label: 'White point', min: 60,   max: 100, def: 100 },
  { g: 'light',  key: 'black',      label: 'Black point', min: 0,    max: 40,  def: 0 },
  { g: 'color',  key: 'warmth',     label: 'Warmth',      min: -100, max: 100, def: 0 },
  { g: 'color',  key: 'tint',       label: 'Tint',        min: -100, max: 100, def: 0 },
  { g: 'color',  key: 'vibrance',   label: 'Vibrance',    min: -100, max: 100, def: 0 },
  { g: 'color',  key: 'saturation', label: 'Saturation',  min: -100, max: 100, def: 0 },
  { g: 'detail', key: 'deblur',     label: 'Deblur',      min: 0,    max: 100, def: 0 },
  { g: 'detail', key: 'sharpen',    label: 'Sharpen',     min: 0,    max: 100, def: 0 },
  { g: 'detail', key: 'clarity',    label: 'Clarity',     min: 0,    max: 100, def: 0 },
  { g: 'detail', key: 'denoise',    label: 'Denoise',     min: 0,    max: 100, def: 0 },
  { g: 'fx',     key: 'glow',       label: 'Bloom',       min: 0,    max: 100, def: 0 },
  { g: 'fx',     key: 'fade',       label: 'Fade',        min: 0,    max: 100, def: 0 },
  { g: 'fx',     key: 'vignette',   label: 'Vignette',    min: -100, max: 100, def: 0 },
  { g: 'fx',     key: 'grain',      label: 'Grain',       min: 0,    max: 100, def: 0 },
];
const DEFAULTS = Object.fromEntries(PARAMS.map(s => [s.key, s.def]));
const LIMITS = Object.fromEntries(PARAMS.map(s => [s.key, [s.min, s.max]]));
const defaultCurve = () => [[0, 0], [1, 1]];

// A look is a set of nudges added on top of the sliders, scaled by its own amount.
// split: color pushed into shadows (sh) and highlights (hi), as [blue-ish, red-ish] offsets.
const LOOKS = [
  { id: 'none',      name: 'None' },
  { id: 'vivid',     name: 'Vivid',       d: { contrast: 16, vibrance: 42, saturation: 6, clarity: 14 } },
  { id: 'portrait',  name: 'Portrait',    d: { contrast: 4, highlights: -14, shadows: 14, warmth: 6, vibrance: 12, denoise: 14, glow: 14, vignette: 12 } },
  { id: 'landscape', name: 'Landscape',   d: { contrast: 12, highlights: -24, shadows: 20, vibrance: 36, clarity: 30, warmth: -4 } },
  { id: 'lowlight',  name: 'Low light',   d: { brightness: 26, shadows: 42, highlights: -18, contrast: -4, denoise: 32, vibrance: 10 } },
  { id: 'golden',    name: 'Golden hour', d: { warmth: 30, tint: 5, contrast: 8, highlights: -10, vibrance: 18, glow: 20 }, split: { sh: [-0.012, 0.012], hi: [-0.035, 0.03] } },
  { id: 'arctic',    name: 'Arctic',      d: { warmth: -26, contrast: 10, vibrance: 8, highlights: 6 }, split: { sh: [0.035, -0.015], hi: [0.01, -0.01] } },
  { id: 'cinema',    name: 'Cinema',      d: { contrast: 16, saturation: -8, fade: 12, vignette: 24 }, split: { sh: [0.02, -0.045], hi: [-0.04, 0.035] } },
  { id: 'neon',      name: 'Neon',        d: { contrast: 22, vibrance: 50, glow: 42, vignette: 26, black: 3 }, split: { sh: [0.06, 0.01], hi: [0.02, 0.05] } },
  { id: 'matte',     name: 'Matte',       d: { fade: 46, contrast: -8, saturation: -12, vignette: 8 } },
  { id: 'film',      name: 'Film',        d: { fade: 20, grain: 38, warmth: 8, contrast: 6, saturation: -6 }, split: { sh: [-0.012, -0.02], hi: [-0.03, 0.012] } },
  { id: 'noir',      name: 'Noir',        mono: true, d: { contrast: 32, clarity: 24, vignette: 30, grain: 22 } },
  { id: 'silver',    name: 'Silver',      mono: true, d: { contrast: 6, fade: 10, highlights: -8 }, split: { sh: [0.012, -0.006], hi: [0.004, -0.004] } },
  { id: 'sepia',     name: 'Sepia',       mono: true, d: { contrast: 4, fade: 14, vignette: 14 }, split: { sh: [-0.07, 0.05], hi: [-0.085, 0.06] } },
];
const LOOK_BY_ID = Object.fromEntries(LOOKS.map(l => [l.id, l]));

// Sliders plus the chosen look give the values the engine actually uses.
function effectiveParams(p, lookId, lookAmt) {
  const e = { ...p, split: null };
  const L = LOOK_BY_ID[lookId], a = (lookAmt == null ? 100 : lookAmt) / 100;
  if (L && L.id !== 'none' && a > 0) {
    if (L.d) for (const k in L.d) e[k] = clamp(e[k] + L.d[k] * a, LIMITS[k][0], LIMITS[k][1]);
    if (L.mono) { e.saturation += (-100 - e.saturation) * a; e.vibrance *= 1 - a; }
    if (L.split) e.split = [L.split.sh[0] * a, L.split.sh[1] * a, L.split.hi[0] * a, L.split.hi[1] * a];
  }
  return e;
}

const LUT_N = 1024;
const DEBLUR_STEPS = 4;      // measured on test photos: 3 to 4 steps land closest to the true sharp image

// Smooth curve through the points (monotone cubic), sampled into a table over 0..1.
function curveLUT(pts) {
  const n = pts.length, xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const d = [], m = new Array(n);
  for (let i = 0; i < n - 1; i++) d[i] = (ys[i + 1] - ys[i]) / Math.max(1e-6, xs[i + 1] - xs[i]);
  m[0] = d[0]; m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) { m[i] = m[i + 1] = 0; continue; }
    const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
    if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
  }
  const out = new Float32Array(LUT_N + 1);
  let k = 0;
  for (let i = 0; i <= LUT_N; i++) {
    const x = i / LUT_N;
    if (x <= xs[0]) { out[i] = ys[0]; continue; }
    if (x >= xs[n - 1]) { out[i] = ys[n - 1]; continue; }
    while (k < n - 2 && x > xs[k + 1]) k++;
    const h = xs[k + 1] - xs[k], t = (x - xs[k]) / h, t2 = t * t, t3 = t2 * t;
    out[i] = clamp((2 * t3 - 3 * t2 + 1) * ys[k] + (t3 - 2 * t2 + t) * h * m[k] + (-2 * t3 + 3 * t2) * ys[k + 1] + (t3 - t2) * h * m[k + 1], 0, 1);
  }
  return out;
}
const curveIsFlat = pts => pts.every(p => Math.abs(p[0] - p[1]) < 0.002);

// Turn values into lookup tables and filter settings.
// ctx: { W, H: output size, longEdge, detail: output pixels spanned by the finest detail,
//        grain: output pixels spanned by one grain of noise, blur: how much an upscale has stretched the original blur }
// mix: 0..1, how much of the edit is blended over the untouched photo
function compile(e, ctx, curve, mix) {
  const K = { W: ctx.W, H: ctx.H, mix: mix == null ? 1 : mix };
  const bp = e.black / 100, wp = e.white / 100, w = e.warmth / 100, t = e.tint / 100;
  let gr = Math.exp(0.25 * w + 0.10 * t), gg = Math.exp(-0.20 * t), gb = Math.exp(-0.25 * w + 0.10 * t);
  const nrm = 0.2126 * gr + 0.7152 * gg + 0.0722 * gb;
  gr /= nrm; gg /= nrm; gb /= nrm;
  const chan = bp !== 0 || wp !== 1 || w !== 0 || t !== 0;
  K.lr = new Float32Array(256); K.lg = new Float32Array(256); K.lb = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const v = clamp((i / 255 - bp) / (wp - bp), 0, 1);
    K.lr[i] = v * gr; K.lg[i] = v * gg; K.lb[i] = v * gb;
  }

  const b = e.brightness / 100, c = e.contrast / 100, sh = e.shadows / 100, hi = e.highlights / 100;
  const C = curve && !curveIsFlat(curve) ? curveLUT(curve) : null;
  K.tone = null;
  if (b || c || sh || hi || C) {
    const T = K.tone = new Float32Array(LUT_N + 2);
    const gB = Math.pow(2, -b), gS = Math.pow(2, -sh * 0.9), gH = Math.pow(2, hi * 0.9), kC = 1 + 1.2 * c;
    for (let i = 0; i <= LUT_N; i++) {
      let y = Math.pow(i / LUT_N, gB);
      if (sh) { const m = (1 - y) * (1 - y); y += m * (Math.pow(y, gS) - y); }
      if (hi) { let u = 1 - y; const m = (1 - u) * (1 - u); u += m * (Math.pow(u, gH) - u); y = 1 - u; }
      if (c > 0) y = y < 0.5 ? 0.5 * Math.pow(2 * y, kC) : 1 - 0.5 * Math.pow(2 * (1 - y), kC);
      else if (c < 0) y = 0.5 + (y - 0.5) * (1 + 0.7 * c);
      if (C) { const f = clamp(y, 0, 1) * LUT_N, i0 = f | 0; y = C[i0] + (C[i0 < LUT_N ? i0 + 1 : LUT_N] - C[i0]) * (f - i0); }
      T[i] = y;
    }
    T[LUT_N + 1] = T[LUT_N];
  }

  K.dn = e.denoise / 100;
  K.dnR = (2 + 2 * K.dn) * ctx.grain;
  K.epsY = Math.pow(0.008 + 0.06 * K.dn, 2);
  K.epsC = Math.pow(0.03 + 0.10 * K.dn, 2);
  K.db = e.deblur > 0;
  K.dbSigma = e.deblur / 100 * 3 * (ctx.blur || 1);      // the blur radius to undo, in output pixels
  K.cl = e.clarity / 100 * 0.6;
  K.clSigma = clamp(ctx.longEdge * 0.01, 6, 60);
  K.glow = e.glow / 100 * 0.55;
  K.glSigma = clamp(ctx.longEdge * 0.014, 7, 64);
  K.shp = e.sharpen / 100 * 2.2;
  K.shSigma = 0.9 * ctx.detail;
  K.sat = e.saturation / 100;
  K.vib = e.vibrance / 100;
  K.split = e.split && e.split.some(v => v) ? e.split : null;
  K.fade = e.fade / 100;
  K.vig = e.vignette / 100;
  K.grain = e.grain / 100;
  if (K.vig) {                                    // weight by squared distance from the centre: 0 in the middle, 1 in the corners
    K.vigLUT = new Float32Array(258);
    for (let i = 0; i <= 257; i++) { const s = clamp((Math.sqrt(Math.min(i, 256) / 256) - 0.3) / 0.72, 0, 1); K.vigLUT[i] = s * s * (3 - 2 * s); }
  }
  // how far (in output pixels) a pixel can be influenced by its neighbours
  K.pad = (K.dn > 0 ? 2 * Math.ceil(K.dnR) + 2 : 0)
        + (K.db ? DEBLUR_STEPS * (Math.ceil(3 * K.dbSigma) + 4) : 0)
        + (K.cl > 0 ? Math.ceil(3 * K.clSigma) + 4 : 0)
        + (K.glow > 0 ? Math.ceil(3 * K.glSigma) + 4 : 0)
        + (K.shp > 0 ? Math.ceil(3 * K.shSigma) + 4 : 0);
  K.identity = K.mix <= 0 || (!chan && !K.tone && !K.dn && !K.db && !K.cl && !K.glow && !K.shp && !K.sat && !K.vib && !K.split && !K.fade && !K.vig && !K.grain);
  return K;
}

// Repeatable noise from pixel coordinates, so grain looks the same on screen and in the download.
function hash2(x, y) {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h & 0xffff) / 32768 - 1;
}

// Apply the whole pipeline to RGBA pixels in place.
// ws: working pixels per output pixel (1 at full size, smaller for zoomed-out previews).
// ox, oy: where this block sits in the output, in output pixels (needed by vignette and grain).
function processRegion(d, w, h, K, ws, ox, oy) {
  const n = w * h;
  const Y = fbuf(0, n), Cb = fbuf(1, n), Cr = fbuf(2, n);
  const lr = K.lr, lg = K.lg, lb = K.lb;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const r = lr[d[j]], g = lg[d[j + 1]], b = lb[d[j + 2]];
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    Y[i] = y; Cb[i] = b - y; Cr[i] = r - y;
  }

  if (K.dn > 0) {
    const r = Math.round(K.dnR * ws);
    if (r >= 1) { const e = Math.max(ws, 0.25); guidedDenoise(Y, Cb, Cr, w, h, r, K.epsY * e, K.epsC * e); }
  }

  if (K.db) {
    // Undo an assumed Gaussian blur by repeated correction (Van Cittert): blur the current guess,
    // compare with what was observed, add the difference. A handful of steps recovers real detail
    // while keeping the boost of fine noise bounded.
    const s = K.dbSigma * ws;
    if (s >= 0.35) {
      const Y0 = fbuf(5, n);
      Y0.set(Y);
      for (let k = 0; k < DEBLUR_STEPS; k++) {
        const G = gauss(Y, w, h, s);
        for (let i = 0; i < n; i++) Y[i] += Y0[i] - G[i];
      }
      for (let i = 0; i < n; i++) {
        let c = Y[i] - Y0[i];
        const a = c < 0 ? -c : c;
        c *= a / (a + 0.006);                   // leave the faintest differences (noise) alone
        Y[i] = Y0[i] + (c > 0.35 ? 0.35 : c < -0.35 ? -0.35 : c);
      }
    }
  }

  if (K.tone) {
    const T = K.tone;
    for (let i = 0; i < n; i++) {
      const y = Y[i];
      const f = y <= 0 ? 0 : y >= 1 ? LUT_N : y * LUT_N;
      const i0 = f | 0;
      const y2 = T[i0] + (T[i0 + 1] - T[i0]) * (f - i0);
      if (y > 0.004) {
        let q = y2 / y;
        if (q > 4) q = 4;
        q = 1 + (q - 1) * 0.85;
        Cb[i] *= q; Cr[i] *= q;
      }
      Y[i] = y2;
    }
  }

  if (K.cl > 0) {
    const s = K.clSigma * ws;
    if (s >= 0.6) {
      const G = gauss(Y, w, h, s), amt = K.cl;
      for (let i = 0; i < n; i++) {
        const y = Y[i], m = y <= 0 ? 1 : y >= 1 ? 1 : 2 * y - 1;
        Y[i] = y + amt * (y - G[i]) * (1 - 0.6 * m * m);
      }
    }
  }

  if (K.glow > 0) {                               // bloom: blurred highlights added back
    const s = Math.max(K.glSigma * ws, 0.8), S = fbuf(5, n);
    for (let i = 0; i < n; i++) {
      const y = Y[i], t = y <= 0.42 ? 0 : y >= 0.95 ? 1 : (y - 0.42) / 0.53;
      S[i] = t * t * (3 - 2 * t) * y;
    }
    const G = gauss(S, w, h, s), amt = K.glow;
    for (let i = 0; i < n; i++) Y[i] += amt * G[i];
  }

  if (K.shp > 0) {
    const s = K.shSigma * ws;
    if (s >= 0.3) {
      const G = gauss(Y, w, h, s), amt = K.shp;
      for (let i = 0; i < n; i++) {
        let hp = Y[i] - G[i];
        const a = hp < 0 ? -hp : hp;
        hp *= amt * a / (a + 0.006);          // soft threshold: leave faint noise alone
        Y[i] += hp > 0.25 ? 0.25 : hp < -0.25 ? -0.25 : hp;
      }
    }
  }

  const sat = K.sat, vib = K.vib, sp = K.split, fade = K.fade, vig = K.vig, grain = K.grain, mix = K.mix;
  const satF = 1 + sat, inv = 1 / ws;
  const f0 = fade * 0.16, f1 = 1 - 1.35 * f0, fc = f1 * (1 - 0.25 * fade);
  const gAmp = grain * 0.11 * (ws < 1 ? Math.pow(ws, 0.6) : 1);
  let dx2 = null, dy2 = null;
  const VL = K.vigLUT;
  if (vig) {
    dx2 = new Float32Array(w); dy2 = new Float32Array(h);
    for (let x = 0; x < w; x++) { const v = (ox + (x + 0.5) * inv - K.W / 2) / (K.W / 2); dx2[x] = v * v * 128; }
    for (let y = 0; y < h; y++) { const v = (oy + (y + 0.5) * inv - K.H / 2) / (K.H / 2); dy2[y] = v * v * 128; }
  }
  const color = sat !== 0 || vib !== 0;
  for (let yy = 0, i = 0, j = 0; yy < h; yy++) {
    const dyv = vig ? dy2[yy] : 0, Yf = grain ? Math.floor(oy + yy * inv) : 0;
    for (let xx = 0; xx < w; xx++, i++, j += 4) {
      let y = Y[i], cb = Cb[i], cr = Cr[i];
      if (color) {
        let f = satF;
        if (vib > 0) { const m = Math.sqrt(cb * cb + cr * cr) / 0.6; f *= 1 + vib * 1.2 * (m < 1 ? 1 - m : 0); }
        else if (vib < 0) f *= 1 + vib * 0.7;
        cb *= f; cr *= f;
      }
      if (sp) {
        const yc = y < 0 ? 0 : y > 1 ? 1 : y, a = 1 - yc;       // cross-fade from the shadow color to the highlight color
        cb += sp[0] * a + sp[2] * yc; cr += sp[1] * a + sp[3] * yc;
      }
      if (fade) { y = f0 + y * f1; cb *= fc; cr *= fc; }
      if (vig) {
        let t = dx2[xx] + dyv;
        if (t > 256) t = 256;
        const wv = VL[t | 0];
        if (vig > 0) { const m = 1 - vig * 0.78 * wv; y *= m; cb *= m; cr *= m; }
        else { const m = -vig * 0.55 * wv; y += m * (1 - y); cb *= 1 - m * 0.6; cr *= 1 - m * 0.6; }
      }
      if (grain) {
        const Xf = Math.floor(ox + xx * inv);
        const nz = 0.65 * hash2(Xf, Yf) + 0.35 * hash2(Xf >> 1, Yf >> 1);
        const yc = y < 0 ? 0 : y > 1 ? 1 : y, t = 2 * yc - 1;
        y += nz * gAmp * (1 - 0.55 * t * t);
      }
      const r = (y + cr) * 255, g = (y - 0.297260 * cr - 0.100951 * cb) * 255, b = (y + cb) * 255;
      if (mix < 1) { d[j] += (r - d[j]) * mix; d[j + 1] += (g - d[j + 1]) * mix; d[j + 2] += (b - d[j + 2]) * mix; }
      else { d[j] = r; d[j + 1] = g; d[j + 2] = b; }
    }
  }
}

// Process a whole canvas in tiles. Each tile carries a margin so seams cannot show.
async function processFull(base, K, onProgress) {
  const W = base.width, H = base.height, out = makeCanvas(W, H);
  if (K.identity) { out.ctx.drawImage(base, 0, 0); return out; }
  const T = 1280, pad = Math.ceil(K.pad) + 2;
  const total = Math.ceil(W / T) * Math.ceil(H / T);
  let done = 0;
  for (let ty = 0; ty < H; ty += T) for (let tx = 0; tx < W; tx += T) {
    const tw = Math.min(T, W - tx), th = Math.min(T, H - ty);
    const rx0 = Math.max(0, tx - pad), ry0 = Math.max(0, ty - pad);
    const rx1 = Math.min(W, tx + tw + pad), ry1 = Math.min(H, ty + th + pad);
    const id = base.ctx.getImageData(rx0, ry0, rx1 - rx0, ry1 - ry0);
    processRegion(id.data, rx1 - rx0, ry1 - ry0, K, 1, rx0, ry0);
    out.ctx.putImageData(id, rx0, ry0, tx - rx0, ty - ry0, tw, th);
    if (onProgress) onProgress(++done / total);
    await tick();
  }
  return out;
}

/* ---------- analysis for Auto enhance ---------- */
function estimateNoise(src) {
  // Robust noise level of the flattest blocks, in 0..255 luma units.
  // Uses the median step between neighbouring pixels, which survives JPEG compression.
  const S = Math.min(256, src.width, src.height), B = 16;
  if (S < 48) return 0;
  const vals = [], diffs = new Float32Array(2 * B * (B - 1));
  for (const f of [0.5, 0.25, 0.75]) {
    const x0 = Math.round(clamp(src.width * f - S / 2, 0, src.width - S));
    const y0 = Math.round(clamp(src.height * f - S / 2, 0, src.height - S));
    const d = src.ctx.getImageData(x0, y0, S, S).data;
    const L = new Float32Array(S * S);
    for (let i = 0, j = 0; i < S * S; i++, j += 4) L[i] = 0.2126 * d[j] + 0.7152 * d[j + 1] + 0.0722 * d[j + 2];
    for (let by = 0; by + B <= S; by += B) for (let bx = 0; bx + B <= S; bx += B) {
      let mean = 0, k = 0;
      for (let y = by; y < by + B; y++) for (let x = bx; x < bx + B; x++) {
        const o = y * S + x;
        mean += L[o];
        if (x + 1 < bx + B) diffs[k++] = Math.abs(L[o + 1] - L[o]);
        if (y + 1 < by + B) diffs[k++] = Math.abs(L[o + S] - L[o]);
      }
      mean /= B * B;
      if (mean < 8 || mean > 247) continue;      // clipped areas carry no noise information
      diffs.sort();
      vals.push(diffs[k >> 1] / (0.6745 * Math.SQRT2));
    }
  }
  if (vals.length < 8) return 0;
  vals.sort((p, q) => p - q);
  return vals[Math.floor(vals.length * 0.15)];
}

// How soft the sharpest edges are, as a blur radius in pixels (about 0.5 to 0.9 for a crisp photo).
// Blurring the photo a little more barely changes edges that are already soft, so the ratio of
// edge strength before and after a small extra blur tells how blurred the photo is.
// Returns two readings: iso looks at edges of every direction together; max also judges
// left-right and up-down edges on their own and keeps the worst, so a photo smeared in one
// direction (camera shake) is not taken for a sharp one.
const BLUR_SPOTS = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.75], [0.75, 0.25], [0.25, 0.75]];
function estimateBlur(src) {
  const S = Math.min(256, src.width, src.height);
  if (S < 48) return { iso: 0, max: 0 };
  const N = S * S, L = new Float32Array(N), T = new Float32Array(N), Bl = new Float32Array(N);
  const M = (S - 4) * (S - 4), g = new Float32Array(M), gb = new Float32Array(M);
  const acc = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];      // all directions, left-right, up-down: edge strength before, after, count
  for (let c = 0; c < BLUR_SPOTS.length; c++) {
    const x0 = Math.round(clamp(src.width * BLUR_SPOTS[c][0] - S / 2, 0, src.width - S));
    const y0 = Math.round(clamp(src.height * BLUR_SPOTS[c][1] - S / 2, 0, src.height - S));
    const d = src.ctx.getImageData(x0, y0, S, S).data;
    for (let i = 0, j = 0; i < N; i++, j += 4) L[i] = 0.2126 * d[j] + 0.7152 * d[j + 1] + 0.0722 * d[j + 2];
    T.set(L);
    for (let y = 0; y < S; y++) for (let x = 1; x < S - 1; x++) { const o = y * S + x; T[o] = (L[o - 1] + 2 * L[o] + L[o + 1]) / 4; }
    Bl.set(T);
    for (let y = 1; y < S - 1; y++) for (let x = 0; x < S; x++) { const o = y * S + x; Bl[o] = (T[o - S] + 2 * T[o] + T[o + S]) / 4; }
    for (let dir = c < 3 ? 0 : 1; dir < 3; dir++) {     // the all-directions reading keeps to the first three spots
      const ax = dir !== 2, ay = dir !== 1;
      let k = 0;
      for (let y = 2; y < S - 2; y++) for (let x = 2; x < S - 2; x++, k++) {
        const o = y * S + x;
        g[k] = (ax ? Math.abs(L[o + 1] - L[o - 1]) : 0) + (ay ? Math.abs(L[o + S] - L[o - S]) : 0);
        gb[k] = (ax ? Math.abs(Bl[o + 1] - Bl[o - 1]) : 0) + (ay ? Math.abs(Bl[o + S] - Bl[o - S]) : 0);
      }
      const thr = Float32Array.from(gb).sort()[Math.floor(M * 0.96)];      // look only at the strongest edges
      const a = acc[dir];
      for (let i = 0; i < M; i++) if (gb[i] >= thr) { a[0] += g[i]; a[1] += gb[i]; a[2]++; }
    }
  }
  const reading = (a, floor) => {
    if (!a[2] || a[1] / a[2] < floor) return 0;          // no real edges to judge by
    const r = a[0] / a[1];
    return r <= 1.004 ? 7 : 0.65 / Math.sqrt(r * r - 1);
  };
  const iso = reading(acc[0], 6);
  return { iso, max: Math.max(iso, reading(acc[1], 4), reading(acc[2], 4)) };
}

function analyze(src) {
  const pyr = pyramidOf(src), t = pyr[pyr.length - 1];
  const d = t.ctx.getImageData(0, 0, t.width, t.height).data;
  const hist = new Uint32Array(256);
  let n = 0, alpha = false, sr = 0, sg = 0, sb = 0, sn = 0, satSum = 0;
  for (let j = 0; j < d.length; j += 4) {
    const a = d[j + 3];
    if (a < 250) { alpha = true; if (a < 128) continue; }
    const r = d[j], g = d[j + 1], b = d[j + 2];
    const y = (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.5) | 0;
    hist[y]++; n++;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    satSum += mx ? (mx - mn) / mx : 0;
    if (y > 40 && y < 230 && mx - mn < 0.28 * mx) { sr += r; sg += g; sb += b; sn++; }
  }
  const blur = estimateBlur(src);
  return {
    hist, n: Math.max(n, 1), alpha,
    neutral: sn > n * 0.05 ? [sr / sn, sg / sn, sb / sn] : null,
    sat: n ? satSum / n : 0,
    noise: estimateNoise(src),
    blur: blur.iso,          // drives the Deblur slider
    blurMax: blur.max,       // drives AI enhance
  };
}

function percentile(hist, n, q) {
  let s = 0;
  const target = n * q;
  for (let i = 0; i < 256; i++) { s += hist[i]; if (s >= target) return i; }
  return 255;
}

// The four Detail sliders. After AI enhance the blur and noise are already gone, so only a light
// finish is left to do; otherwise Deblur is sized to the blur measured in the photo.
function detailParams(st, ai, range) {
  if (ai) return { deblur: 0, sharpen: AI_FINISH.sharpen, clarity: AI_FINISH.clarity, denoise: 0 };
  const d = { deblur: 0 };
  if (st.blur > 1.0) d.deblur = Math.round(clamp(Math.sqrt(st.blur * st.blur - 0.64) / 0.03, 0, 70));
  d.sharpen = d.deblur ? 8 : 35;                // Deblur already restores edges; more sharpening on top turns gritty
  d.clarity = d.deblur ? 6 : 10;
  d.denoise = Math.round(clamp((st.noise / (range || 1) - 2.2) * 9, 0, 45));   // stretching levels also stretches noise
  return d;
}
const AI_FINISH = { sharpen: 12, clarity: 8 };

// Pick slider values from the photo's own statistics. ai: the photo has been through AI enhance.
function autoParams(st, ai) {
  const p = { ...DEFAULTS };
  // stretch the tonal range most of the way to pure black and white, never all the way
  const lo = percentile(st.hist, st.n, 0.005) / 255, hi = percentile(st.hist, st.n, 0.995) / 255;
  p.black = lo < 0.02 ? 0 : Math.round(clamp(lo * 80, 0, 25));
  p.white = hi > 0.98 ? 100 : Math.round(clamp(100 - (1 - hi) * 80, 62, 100));
  const bp = p.black / 100, wp = p.white / 100;
  const med = clamp((percentile(st.hist, st.n, 0.5) / 255 - bp) / (wp - bp), 0.03, 0.97);
  // lift photos that sit dark, pull back only the very bright ones, leave the rest alone
  const target = med < 0.42 ? med + (0.45 - med) * 0.45 : med > 0.64 ? med - (med - 0.6) * 0.3 : med;
  p.brightness = Math.round(clamp(-Math.log2(Math.log(target) / Math.log(med)) * 100, -20, 22));
  if (st.neutral) {
    const [r, g, b] = st.neutral, avg = (r + g + b) / 3;
    const dr = Math.log(avg / r), dg = Math.log(avg / g), db = Math.log(avg / b);
    p.warmth = Math.round(clamp((dr - db) / 0.5 * 0.6, -0.5, 0.5) * 100);
    p.tint = Math.round(clamp((dr + db - 2 * dg) / 0.6 * 0.6, -0.4, 0.4) * 100);
  }
  p.contrast = 8;
  p.vibrance = st.sat < 0.02 ? 0 : 14;
  Object.assign(p, detailParams(st, ai, (wp - bp)));
  return p;
}

/* =====================================================================
   Upscaling
   ===================================================================== */

function lanczos(x, a) {
  if (x === 0) return 1;
  if (x <= -a || x >= a) return 0;
  const px = Math.PI * x;
  return a * Math.sin(px) * Math.sin(px / a) / (px * px);
}

// Standard upscale: Lanczos-3 resampling by a whole factor F.
async function lanczosUpscale(src, F, onProgress) {
  const w = src.width, h = src.height, W = w * F, H = h * F, TAPS = 6;
  const sd = src.ctx.getImageData(0, 0, w, h).data;
  const off = new Int32Array(F), wt = new Float32Array(F * TAPS);
  for (let p = 0; p < F; p++) {
    const pos = (p + 0.5) / F - 0.5, first = Math.floor(pos) - 2;
    off[p] = first;
    let sum = 0;
    for (let t = 0; t < TAPS; t++) { const v = lanczos(pos - (first + t), 3); wt[p * TAPS + t] = v; sum += v; }
    for (let t = 0; t < TAPS; t++) wt[p * TAPS + t] /= sum;
  }
  const mid = new Uint8ClampedArray(W * h * 4), wm = w - 1, hm = h - 1;
  for (let y = 0; y < h; y++) {
    const so = y * w * 4;
    let mo = y * W * 4;
    for (let i = 0; i < w; i++) for (let p = 0; p < F; p++) {
      let r = 0, g = 0, b = 0, a = 0;
      const wo = p * TAPS, k0 = i + off[p];
      for (let t = 0; t < TAPS; t++) {
        let k = k0 + t;
        k = k < 0 ? 0 : k > wm ? wm : k;
        const j = so + k * 4, c = wt[wo + t];
        r += sd[j] * c; g += sd[j + 1] * c; b += sd[j + 2] * c; a += sd[j + 3] * c;
      }
      mid[mo] = r; mid[mo + 1] = g; mid[mo + 2] = b; mid[mo + 3] = a;
      mo += 4;
    }
    if ((y & 127) === 127) { onProgress(0.45 * y / h); await tick(); }
  }
  const out = makeCanvas(W, H), rowLen = W * 4;
  const SH = Math.max(F, Math.floor(2e6 / W / F) * F);
  for (let Y0 = 0; Y0 < H; Y0 += SH) {
    const rows = Math.min(SH, H - Y0);
    const id = out.ctx.createImageData(W, rows), od = id.data;
    for (let yy = 0; yy < rows; yy++) {
      const Yo = Y0 + yy, i = (Yo / F) | 0, p = Yo - i * F, wo = p * TAPS, k0 = i + off[p];
      const ro = [];
      for (let t = 0; t < TAPS; t++) ro.push(clamp(k0 + t, 0, hm) * rowLen);
      const [r0, r1, r2, r3, r4, r5] = ro;
      const c0 = wt[wo], c1 = wt[wo + 1], c2 = wt[wo + 2], c3 = wt[wo + 3], c4 = wt[wo + 4], c5 = wt[wo + 5];
      const oo = yy * rowLen;
      for (let x = 0; x < rowLen; x++) {
        od[oo + x] = mid[r0 + x] * c0 + mid[r1 + x] * c1 + mid[r2 + x] * c2 + mid[r3 + x] * c3 + mid[r4 + x] * c4 + mid[r5 + x] * c5;
      }
    }
    out.ctx.putImageData(id, 0, Y0);
    onProgress(0.45 + 0.55 * (Y0 + rows) / H);
    await tick();
  }
  return out;
}

/* ---------- AI enhance: restoration networks through TensorFlow.js ----------
   The library (js/vendor/tf.min.js) and the models (assets/models/) ship with the site. Each
   is fetched the first time it is used. Nothing comes from another server and everything
   runs on this device.

   Every model enlarges 4x, and a model restores best when the blur it is shown is about one
   pixel wide. So a blurry photo is first shrunk until its blur is that small, then restored,
   and the result is resampled to the size asked for. When that size is larger than the first
   pass can deliver sharply, a second pass redraws the restored picture at the final size.
   The numbers here were settled by experiment on photos blurred on purpose (out of focus,
   camera shake) and compared with their sharp originals. */
const AI = {
  tf: 'js/vendor/tf.min.js',
  SCALE: 4,
  CORE: 104, PAD: 12,     // tile size in working pixels and the margin each tile carries so seams cannot show
  BLUR_TARGET: 1.1,       // how blurred (px) a picture may be when the network sees it
  SHRINK_MAX: 6,          // the most a very blurry photo is shrunk before the first pass
  WORK_MAX: 3e6,          // most pixels handed to the network in one pass
  nets: {}, backend: '',
};

/* The models the visitor can choose from. To add one: put its files in a folder under
   assets/models/, add a line here, and teach loadNet and runTile its kind if it is a new one.
     dir    folder with model.json and the weights file it names
     copy   text copy of both, for a page opened straight from disk
     kind   which network it is: 'compact' (Real-ESRGAN SRVGGNetCompact) or 'dense' (ESRGAN RRDN)
     mb     download size, for the notes
     does, did, about   the words the interface uses for it */
const MODELS = [
  {
    id: 'photo', name: 'Photo', kind: 'compact', mb: 2.5,
    dir: 'assets/models/realesrgan-general/', copy: 'js/model-fallback-photo.js',
    does: 'removes blur and noise', did: 'removed blur and noise',
    about: 'For real photos. Removes blur, noise and compression marks',
  },
  {
    id: 'illustration', name: 'Illustration', kind: 'compact', mb: 1.3,
    dir: 'assets/models/realesrgan-anime/', copy: 'js/model-fallback-illustration.js',
    does: 'redraws lines and flat color cleanly', did: 'redrew lines and flat color',
    about: 'For drawings, anime, logos and flat graphics. Gives the cleanest lines and flattest color. On photos it looks painted',
  },
  {
    id: 'texture', name: 'Fine texture', kind: 'dense', mb: 4.7,
    dir: 'assets/models/esrgan-texture/', copy: 'js/model-fallback-texture.js',
    does: 'redraws fine texture', did: 'redrew fine texture',
    about: 'For small photos that are already sharp and clean. Keeps the most natural texture, but it does not remove blur, it exaggerates compression marks, and it takes several times longer',
  },
];
const modelOf = id => MODELS.find(m => m.id === id) || MODELS[0];

function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = res;
    s.onerror = () => { s.remove(); rej(new Error('Could not load ' + src)); };
    document.head.appendChild(s);
  });
}
// Read a model: the list of layers (JSON) and the weights (one binary file).
// A page opened straight from disk may not read its own files, so there the text copy is used.
async function readModel(M) {
  if (location.protocol !== 'file:') {
    try {
      const jr = await fetch(M.dir + 'model.json');
      if (!jr.ok) throw new Error('HTTP ' + jr.status + ' for model.json');
      const json = await jr.json();
      const br = await fetch(M.dir + json.weightsManifest[0].paths[0]);
      if (!br.ok) throw new Error('HTTP ' + br.status + ' for the weights');
      return { json, data: await br.arrayBuffer() };
    } catch (e) { console.warn('Model files not readable, trying the text copy.', e); }
  }
  window.GLINT_MODEL = null;
  await loadScript(M.copy);
  const copy = window.GLINT_MODEL;
  window.GLINT_MODEL = null;                      // the text is no longer needed once the numbers are out
  if (!copy || copy.id !== M.id) throw new Error('The text copy of the ' + M.name + ' model is missing');
  const bin = atob(copy.bin), u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return { json: copy.json, data: u8.buffer };
}
// Fetch a model once and lay out its layers for runTile.
async function loadNet(id) {
  const M = modelOf(id);
  if (AI.nets[M.id]) return AI.nets[M.id];
  if (!window.tf) await loadScript(AI.tf);
  const tf = window.tf;
  await tf.ready();
  AI.backend = tf.getBackend();          // 'webgl' when the graphics card does the work
  const { json, data } = await readModel(M);
  const W = tf.io.decodeWeights(data, json.weightsManifest[0].weights);
  const net = { kind: M.kind, layers: [], out: '' };
  if (M.kind === 'compact') {
    // a plain chain of 3 x 3 convolutions, listed in order
    for (const n of json.modelTopology.node) {
      if (n.op !== '_FusedConv2D') continue;
      const [, filter, bias, alpha] = n.input;
      net.layers.push({ filter: W[filter], bias: W[bias], alpha: alpha ? W[alpha] : null });
    }
  } else {
    // a graph of layers that feed one another; each entry names the layers it reads from
    const cfg = json.modelTopology.model_config.config, byName = {}, alias = {};
    const feeds = {};                             // how many layers read each layer
    for (const l of cfg.layers) for (const i of l.inbound_nodes[0] || []) feeds[i[0]] = (feeds[i[0]] || 0) + 1;
    for (const l of cfg.layers) {
      const ins = (l.inbound_nodes[0] || []).map(i => alias[i[0]] || i[0]);
      const L = { name: l.name, op: l.class_name, ins };
      if (L.op === 'Conv2D') { L.filter = W[l.name + '/kernel']; L.bias = W[l.name + '/bias']; }
      else if (L.op === 'MultiplyBeta') L.beta = l.config.beta == null ? 0.2 : l.config.beta;
      else if (L.op === 'Activation' && l.config.activation === 'relu' && byName[ins[0]].op === 'Conv2D' && feeds[ins[0]] === 1) {
        byName[ins[0]].relu = true; alias[l.name] = ins[0];       // fold the activation into its convolution
        continue;
      }
      net.layers.push(L); byName[l.name] = L;
    }
    net.out = alias[cfg.output_layers[0][0]] || cfg.output_layers[0][0];
    for (const L of net.layers) L.uses = 0;
    for (const L of net.layers) for (const n of L.ins) byName[n].uses++;
  }
  if (!net.layers.length) throw new Error('The model file lists no layers');
  return (AI.nets[M.id] = net);
}

class Cancelled extends Error {}

// One square tile through a network. buf holds T x T RGB values from 0 to 1; the result is 4T x 4T.
// Every in-between result is released as soon as nothing needs it, which keeps graphics memory low.
function runTile(tf, net, buf, T) {
  const x = tf.tensor4d(buf, [1, T, T, 3]);
  if (net.kind === 'compact') {
    let y = x;
    try {
      for (const L of net.layers) {
        const z = tf.fused.conv2d({
          x: y, filter: L.filter, strides: 1, pad: 'same', bias: L.bias,
          activation: L.alpha ? 'prelu' : 'linear', preluActivationWeights: L.alpha || undefined,
        });
        if (y !== x) y.dispose();
        y = z;
      }
      // 48 channels become a 4 x 4 block of RGB pixels, added to a plain enlargement of the input
      return tf.tidy(() => tf.depthToSpace(y, AI.SCALE, 'NHWC').add(tf.image.resizeNearestNeighbor(x, [T * AI.SCALE, T * AI.SCALE])));
    } finally { if (y !== x) y.dispose(); x.dispose(); }
  }
  const live = {}, left = {};
  try {
    for (const L of net.layers) {
      const a = L.ins.map(n => live[n]);
      let y;
      switch (L.op) {
        case 'InputLayer': y = x; break;
        case 'Conv2D': y = tf.fused.conv2d({ x: a[0], filter: L.filter, strides: 1, pad: 'same', bias: L.bias, activation: L.relu ? 'relu' : 'linear' }); break;
        case 'Activation': y = tf.relu(a[0]); break;
        case 'Concatenate': y = tf.concat(a, 3); break;
        case 'Add': y = tf.add(a[0], a[1]); break;
        case 'MultiplyBeta': y = tf.mul(a[0], L.beta); break;
        case 'PixelShuffle4x': y = tf.depthToSpace(a[0], AI.SCALE, 'NHWC'); break;
        default: throw new Error('Unknown layer type ' + L.op);
      }
      live[L.name] = y; left[L.name] = L.uses;
      for (const n of L.ins) if (--left[n] === 0) { if (live[n] !== x) live[n].dispose(); delete live[n]; }
    }
    const out = live[net.out];
    delete live[net.out];
    return out;
  } finally {
    for (const n in live) if (live[n] !== x) live[n].dispose();
    x.dispose();
  }
}

// Lanczos-3 weights for resampling n pixels to m: for each new pixel, the first old pixel it
// reads and the weights of the pixels from there on.
function resampleTable(n, m) {
  const ratio = n / m, fs = Math.max(1, ratio), sup = 3 * fs, taps = Math.ceil(sup) * 2 + 1;
  const start = new Int32Array(m), wt = new Float32Array(m * taps);
  for (let X = 0; X < m; X++) {
    const u = (X + 0.5) * ratio - 0.5, s0 = Math.ceil(u - sup);
    start[X] = s0;
    let sum = 0;
    for (let t = 0; t < taps; t++) { const v = lanczos((s0 + t - u) / fs, 3); wt[X * taps + t] = v; sum += v; }
    for (let t = 0; t < taps; t++) wt[X * taps + t] /= sum;
  }
  return { start, wt, taps };
}

// Position i folded back into 0..n-1 as in a mirror standing on each border.
function mirror(i, n) {
  if (n === 1) return 0;
  const p = 2 * (n - 1);
  i = ((i % p) + p) % p;
  return i < n ? i : p - i;
}

// Run the network over a whole canvas, tile by tile, and resample its 4x output to outW x outH.
// Every tile is resampled on the same global pixel grid, so the tiles join without a seam.
async function modelPass(tf, net, inp, outW, outH, step) {
  const w = inp.width, h = inp.height, S = AI.SCALE, CORE = AI.CORE, PAD = AI.PAD, T = CORE + 2 * PAD, TS = T * S;
  const src = inp.ctx.getImageData(0, 0, w, h).data;
  const hx = resampleTable(w * S, outW), vy = resampleTable(h * S, outH);
  const out = makeCanvas(outW, outH);
  const buf = new Float32Array(T * T * 3);
  const tmp = new Float32Array(TS * (Math.ceil(CORE * outW / w) + 2) * 3);
  for (let ty = 0; ty < h; ty += CORE) {
    const chh = Math.min(CORE, h - ty);
    const Ya = Math.round(ty * outH / h), Yb = ty + chh >= h ? outH : Math.round((ty + chh) * outH / h);
    for (let tx = 0; tx < w; tx += CORE) {
      const cw = Math.min(CORE, w - tx);
      const Xa = Math.round(tx * outW / w), Xb = tx + cw >= w ? outW : Math.round((tx + cw) * outW / w);
      // The tile with its margin. Past the photo's border the picture is mirrored: repeating
      // the edge pixels instead makes stripes, which the network then draws as texture.
      for (let y = 0; y < T; y++) {
        const row = mirror(ty - PAD + y, h) * w;
        for (let x = 0, o = y * T * 3; x < T; x++, o += 3) {
          const j = (row + mirror(tx - PAD + x, w)) * 4;
          buf[o] = src[j] / 255; buf[o + 1] = src[j + 1] / 255; buf[o + 2] = src[j + 2] / 255;
        }
      }
      const res = runTile(tf, net, buf, T);
      let px;
      try { px = await res.data(); } finally { res.dispose(); }
      // the network overshoots a little beside hard edges: cut that off first, so it is not smeared into the resampled picture
      for (let i = 0; i < px.length; i++) { const v = px[i]; if (v < 0) px[i] = 0; else if (v > 1) px[i] = 1; }
      const nw = Xb - Xa, nh = Yb - Ya;
      if (nw > 0 && nh > 0) {
        const ox = (tx - PAD) * S, oy = (ty - PAD) * S;            // where this tile's output starts on the 4x grid
        const r0 = vy.start[Ya] - oy, nr = vy.start[Yb - 1] + vy.taps - oy - r0, ht = hx.taps, vt = vy.taps;
        for (let r = 0; r < nr; r++) {                             // across
          const row = (r0 + r) * TS * 3;
          for (let X = 0, o = r * nw * 3; X < nw; X++, o += 3) {
            const wo = (Xa + X) * ht;
            let j = row + (hx.start[Xa + X] - ox) * 3, a = 0, b = 0, c = 0;
            for (let t = 0; t < ht; t++, j += 3) { const k = hx.wt[wo + t]; a += px[j] * k; b += px[j + 1] * k; c += px[j + 2] * k; }
            tmp[o] = a; tmp[o + 1] = b; tmp[o + 2] = c;
          }
        }
        const id = out.ctx.createImageData(nw, nh), od = id.data;
        for (let Y = 0; Y < nh; Y++) {                             // down
          const wo = (Ya + Y) * vt, rr = vy.start[Ya + Y] - oy - r0;
          for (let X = 0, o = Y * nw * 4; X < nw; X++, o += 4) {
            let j = (rr * nw + X) * 3, a = 0, b = 0, c = 0;
            for (let t = 0; t < vt; t++, j += nw * 3) { const k = vy.wt[wo + t]; a += tmp[j] * k; b += tmp[j + 1] * k; c += tmp[j + 2] * k; }
            od[o] = a * 255; od[o + 1] = b * 255; od[o + 2] = c * 255; od[o + 3] = 255;
          }
        }
        out.ctx.putImageData(id, Xa, Ya);
      }
      await step();
    }
  }
  return out;
}

// Decide how a picture of w x h with the given blur is taken to F times its size.
// k: how much it is shrunk before the network sees it. direct: one pass reaches the size.
// last: this is the final pass, so it has to reach the size whatever the blur.
function aiPlan(w, h, F, blur, last) {
  let k = Math.max(clamp((blur || 0) / AI.BLUR_TARGET, 1, AI.SHRINK_MAX), Math.sqrt(w * h / AI.WORK_MAX));
  k = Math.min(k, AI.SHRINK_MAX, Math.max(1, Math.min(w, h) / 24));          // always leave a few dozen pixels to work with
  const direct = !!last || F * k <= 5;                           // a pass delivers 4/k times its input; a little stretch is fine
  if (direct) k = Math.min(k, 4 / F);
  const ww = Math.max(1, Math.round(w / k)), wh = Math.max(1, Math.round(h / k));
  return { k, direct, ww, wh, tiles: Math.ceil(ww / AI.CORE) * Math.ceil(wh / AI.CORE) };
}

// Restore a photo and return it at F times its size (F is 1, 2 or 4).
// blur is the photo's measured blur in pixels (analyze().blurMax). model is an id from MODELS.
async function aiEnhance(src, F, blur, hasAlpha, onProgress, isCancelled, model) {
  const net = await loadNet(model);
  if (isCancelled()) throw new Cancelled();
  const tf = window.tf, w = src.width, h = src.height, P = aiPlan(w, h, F, blur);
  const work = makeCanvas(P.ww, P.wh);
  if (hasAlpha) { work.ctx.fillStyle = '#fff'; work.ctx.fillRect(0, 0, P.ww, P.wh); }   // the network only sees RGB
  work.ctx.drawImage(P.ww < w || P.wh < h ? resizeDown(src, P.ww, P.wh) : src, 0, 0);
  // until the first pass is done the size of a second pass is a guess
  let done = 0, total = P.tiles + (P.direct ? 0 : Math.ceil(P.tiles * 16 / 1.7));
  const t0 = performance.now();
  const step = async () => {
    done++;
    const el = (performance.now() - t0) / 1000;
    onProgress(done / total, done >= 2 ? el / done * (total - done) : null);
    await tick();
    if (isCancelled()) throw new Cancelled();
  };
  onProgress(0, null);
  let out, k2 = 0;
  if (P.direct) out = await modelPass(tf, net, work, w * F, h * F, step);
  else {
    // A very blurry photo comes out of the first pass sharp but still smaller than asked for.
    // Measure how crisp that result is and let a second pass redraw it at the final size.
    const first = await modelPass(tf, net, work, P.ww * AI.SCALE, P.wh * AI.SCALE, step);
    const P2 = aiPlan(first.width, first.height, w * F / first.width, estimateBlur(first).max, true);
    total = done + P2.tiles; k2 = P2.k;
    out = await modelPass(tf, net, P2.ww < first.width ? resizeDown(first, P2.ww, P2.wh) : first, w * F, h * F, step);
  }
  if (hasAlpha) {             // put the original transparency back
    out.ctx.globalCompositeOperation = 'destination-in';
    out.ctx.imageSmoothingQuality = 'high';
    out.ctx.drawImage(src, 0, 0, w * F, h * F);
    out.ctx.globalCompositeOperation = 'source-over';
  }
  return { canvas: out, k: P.k, k2, passes: P.direct ? 1 : 2, model: modelOf(model).id };
}

/* =====================================================================
   ZIP (stored, no compression: photos are already compressed)
   ===================================================================== */
const CRC_T = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(u8) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
// files: [{ name, data: Uint8Array }]
function zipStore(files) {
  const enc = new TextEncoder(), parts = [], central = [];
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
    lh.setUint16(10, time, true); lh.setUint16(12, date, true); lh.setUint32(14, crc, true);
    lh.setUint32(18, size, true); lh.setUint32(22, size, true); lh.setUint16(26, name.length, true);
    parts.push(lh.buffer, name, f.data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
    ch.setUint16(12, time, true); ch.setUint16(14, date, true); ch.setUint32(16, crc, true);
    ch.setUint32(20, size, true); ch.setUint32(24, size, true); ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    central.push(ch.buffer, name);
    offset += 30 + name.length + size;
  }
  let csize = 0;
  for (const c of central) csize += c.byteLength;
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, csize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

// what app.js may use
window.GlintEngine = {
  AI, Cancelled, DEFAULTS, FAST_PX, FULL_PX, LOOKS, LUT_N, MAX_MP, MAX_PIXELS, MODELS, PARAMS, aiEnhance, aiPlan, analyze,
  autoParams, canvasToBlob, clamp, compile, crc32, cropCanvas, cropPixels, curveLUT, defaultCurve, detailParams, downscaleTo, effectiveParams,
  lanczosUpscale, makeCanvas, modelOf, orient, pickLevel, processFull, processRegion, pyramidOf, tick, turnGeom, turnRect, zipStore,
};
})();

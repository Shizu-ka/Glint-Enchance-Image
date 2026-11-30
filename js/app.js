(() => {
'use strict';

/* =====================================================================
   Glint, the studio: everything you see and click. The pixel work is in js/engine.js.
   ===================================================================== */

const {
  AI, Cancelled, DEFAULTS, FAST_PX, FULL_PX, LOOKS, LUT_N, MAX_MP, MAX_PIXELS, MODELS, PARAMS, aiEnhance, aiPlan, analyze,
  autoParams, canvasToBlob, clamp, compile, crc32, cropCanvas, cropPixels, curveLUT, defaultCurve, detailParams, downscaleTo, effectiveParams,
  lanczosUpscale, makeCanvas, modelOf, orient, pickLevel, processFull, processRegion, pyramidOf, tick, turnGeom, turnRect, zipStore,
} = window.GlintEngine;

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/* ---------- sample photo ----------
   "Coffee cup" by Rachel Michetti, courtesy of Pikolo Espresso Bar (CC0, no copyright
   restrictions), 600 x 400 and blurred on purpose so there is something to restore.
   Two image files in assets/:
     sample-photo.jpg   the blurred photo
     sample-ai.jpg      that photo after this page's own AI enhance at 2x, saved ahead of time so
                        the home page and "Try the sample" can show the result without the wait
   A page opened straight from disk is not allowed to read image files, so in that case text
   copies of both (js/sample-fallback.js) are loaded instead. If you swap the photos, the site
   on GitHub uses the new ones right away; the copies only matter when opening index.html from
   a folder. */
const SAMPLE = { photo: 'assets/sample-photo.jpg', ai: 'assets/sample-ai.jpg' };
const SAMPLE_SCALE = 2;
const SAMPLE_MODEL = 'photo';      // the model that made sample-ai.jpg
const sampleBlobs = {};
async function sampleBlob(key) {
  if (sampleBlobs[key]) return sampleBlobs[key];
  let blob = null;
  if (location.protocol !== 'file:') {
    try { const r = await fetch(SAMPLE[key]); if (r.ok) blob = await r.blob(); } catch { blob = null; }
  }
  if (!blob) {
    if (!window.GLINT_SAMPLE) {
      await new Promise((res, rej) => {
        const el = document.createElement('script');
        el.src = 'js/sample-fallback.js'; el.onload = res; el.onerror = () => rej(new Error('sample'));
        document.head.appendChild(el);
      });
    }
    const bin = atob(window.GLINT_SAMPLE[key]), u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    blob = new Blob([u8], { type: 'image/jpeg' });
  }
  return (sampleBlobs[key] = blob);
}
const sampleFile = async () => new File([await sampleBlob('photo')], 'sample-photo.jpg', { type: 'image/jpeg' });
// The saved AI result, or null if it is missing or does not fit the photo.
async function sampleAI(src) {
  try {
    const c = await decode(await sampleBlob('ai'));
    return c.width === src.width * SAMPLE_SCALE && c.height === src.height * SAMPLE_SCALE ? c : null;
  } catch { return null; }
}

const docs = [];          // every opened photo; each keeps its own edits
let uid = 0;
const S = {
  doc: null,              // the photo on screen
  base: null,             // that photo at output size (same as doc.src unless upscaled)
  K: null,                // compiled settings for the engine
  view: { s: 1, cx: 0, cy: 0, fit: true },    // s: screen pixels per output pixel
  split: 0.5, splitOn: true,
  tab: 'enhance', lastTab: 'enhance',
  busy: false, loading: false,
  crop: null,             // set while the Crop tab is open
  exp: { fmt: 'jpg', quality: 92, limit: 0 },
};

const stage = $('#stage'), panel = $('#panel'), rail = $('#rail');
const cvB = $('#cvBefore'), cvA = $('#cvAfter'), histo = $('#histo'), curveCv = $('#curve'), cropbox = $('#cropbox');
const bctx = cvB.getContext('2d'), actx = cvA.getContext('2d');
const work = makeCanvas(1, 1);
const hR = new Uint32Array(256), hG = new Uint32Array(256), hB = new Uint32Array(256), hL = new Uint32Array(256);
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------- photos ---------- */
function newDoc(file) {
  return {
    id: ++uid, file,
    fileName: file.name || 'Pasted photo',
    name: (file.name || 'photo').replace(/\.[^.]+$/, '') || 'photo',
    orig: null, oriented: null, src: null, stats: null, alpha: false,
    thumb: makeCanvas(100, 100),
    geom: { rot: 0, flipH: false, flipV: false, crop: null },
    p: { ...DEFAULTS }, mix: 100, look: 'none', lookAmt: 100, curve: defaultCurve(),
    scale: 1, method: 'standard', std: null,
    model: MODELS[0].id,  // the AI model chosen for this photo
    aiCache: [],          // recent AI results, each made with one model at one size for one crop
    get ai() { return aiHit(this); },     // the result that fits the photo as it is now, or null
    hist: [], hpos: -1,
    fresh: true,          // true until the photo has been given its first Auto adjust
  };
}
const geomKey = d => JSON.stringify(d.geom);
const BLURRY = 1.3;         // measured blur (px) from which a photo is called blurry
// The AI result made with this photo's chosen model, for its current size and crop
const aiHit = d => d.aiCache.find(a => a.model === d.model && a.scale === d.scale && a.key === geomKey(d)) || null;
// true when that result is in use: asked for and at hand
const aiOn = d => d.method === 'ai' && !!aiHit(d);
// Keep a new AI result. Older ones stay too, so switching model or size back needs no second run,
// until together they pass one and a half times the largest picture the page builds.
function aiPut(d, a) {
  d.aiCache = d.aiCache.filter(b => !(b.model === a.model && b.scale === a.scale && b.key === a.key));
  d.aiCache.push(a);
  let px = d.aiCache.reduce((sum, b) => sum + b.canvas.width * b.canvas.height, 0);
  while (d.aiCache.length > 1 && px > MAX_PIXELS * 1.5) { const b = d.aiCache.shift(); px -= b.canvas.width * b.canvas.height; }
}
// The four Detail sliders follow the picture they work on: after AI enhance the blur and noise are
// already gone, without it they are sized to what was measured in the photo.
function setDetail(d) {
  if (d.stats) Object.assign(d.p, detailParams(d.stats, aiOn(d), (d.p.white - d.p.black) / 100));
}

// Read a picture file. createImageBitmap needs no web address at all, so it also works inside
// embedded previews that refuse blob: addresses. The <img> routes cover SVG and older browsers.
async function loadPicture(blob) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch { /* try the next route */ }
  }
  const viaImg = url => new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('decode'));
    img.src = url;
  });
  const url = URL.createObjectURL(blob);
  try { return await viaImg(url); }
  catch {
    const data = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => rej(fr.error); fr.readAsDataURL(blob); });
    return await viaImg(data);
  }
  finally { URL.revokeObjectURL(url); }
}
async function decode(file) {
  const pic = await loadPicture(file);
  let w = pic.naturalWidth || pic.width, h = pic.naturalHeight || pic.height, shrunk = false;
  if (!w || !h) throw new Error('size');
  if (w * h > MAX_PIXELS) { const k = Math.sqrt(MAX_PIXELS / (w * h)); w = Math.floor(w * k); h = Math.floor(h * k); shrunk = true; }
  const c = makeCanvas(w, h);
  c.ctx.imageSmoothingQuality = 'high';
  c.ctx.drawImage(pic, 0, 0, w, h);
  if (pic.close) pic.close();
  c.shrunk = shrunk;
  return c;
}

function drawCover(dst, img) {
  const w = img.width, h = img.height, s = Math.min(w, h);
  dst.ctx.clearRect(0, 0, dst.width, dst.height);
  dst.ctx.imageSmoothingQuality = 'high';
  dst.ctx.drawImage(img, (w - s) / 2, (h - s) / 2, s, s, 0, 0, dst.width, dst.height);
}
async function makeThumb(doc) {
  try {
    let bmp = null;
    if (window.createImageBitmap) { try { bmp = await createImageBitmap(doc.file, { resizeHeight: 160, resizeQuality: 'medium' }); } catch { bmp = null; } }
    if (!bmp) bmp = await decode(doc.file);
    if (doc !== S.doc) drawCover(doc.thumb, bmp);
    if (bmp.close) bmp.close();
  } catch { /* stays an empty tile; opening the photo reports the problem */ }
}

// Rebuild the working photo from the original after a turn, flip or crop.
function buildSource(doc) {
  doc.oriented = orient(doc.orig, doc.geom);
  doc.src = cropCanvas(doc.oriented, doc.geom.crop);
  doc.stats = analyze(doc.src);
  doc.alpha = doc.stats.alpha;
  doc.std = null;
  while (doc.scale > 1 && doc.src.width * doc.src.height * doc.scale * doc.scale > MAX_PIXELS) doc.scale /= 2;
}

function ctxFor(base, doc) {
  const spread = doc.scale === 1 ? 1 : doc.scale === 2 ? 1.5 : 2.2;
  return {
    W: base.width, H: base.height, longEdge: Math.max(base.width, base.height),
    detail: doc.ai && base === doc.ai.canvas ? 1 : spread,       // AI output is already crisp at pixel level
    grain: spread,
    blur: doc.scale,                                             // an upscale stretches the original blur with it
  };
}
function recompile() {
  const d = S.doc;
  if (!d || !S.base) return;
  S.K = compile(effectiveParams(d.p, d.look, d.lookAmt), ctxFor(S.base, d), d.curve, d.mix / 100);
}

function setBase(c) {
  const old = S.base, v = S.view;
  S.base = c;
  if (old && old !== c && !v.fit) { const k = c.width / old.width; v.s /= k; v.cx *= k; v.cy *= k; }
  recompile();
  if (v.fit) fitView(); else { clampView(); updateZoomLabel(); }
}

async function rebuildBase() {
  const doc = S.doc, F = doc.scale, src = doc.src;
  let c = src;
  if (aiOn(doc)) c = doc.ai.canvas;
  else if (F > 1) {
    if (!doc.std || doc.std.scale !== F) {
      setBusy('Resizing');
      try { doc.std = { scale: F, canvas: await lanczosUpscale(src, F, setProgress) }; }
      finally { clearBusy(); }
    }
    c = doc.std.canvas;
  }
  setBase(c);
}

async function activate(i) {
  const doc = docs[i];
  if (!doc || S.busy || S.loading) return;
  if (doc === S.doc && doc.src) return;
  S.loading = true;
  try {
    if (S.crop) await leaveCrop(true);
    const prev = S.doc;
    if (prev && prev !== doc) { prev.orig = prev.oriented = prev.src = prev.std = null; }      // keep memory for the photo on screen
    if (!doc.orig) {
      try { doc.orig = await decode(doc.file); }
      catch {
        toast(`The browser cannot open ${doc.fileName} as an image. Try a JPG, PNG or WebP`, true);
        docs.splice(docs.indexOf(doc), 1);
        S.loading = false;
        if (prev && docs.includes(prev)) { S.doc = null; await activate(docs.indexOf(prev)); }
        else if (docs.length) await activate(0);
        else showLanding();
        renderStrip();
        return;
      }
      if (doc.orig.shrunk) toast(`This photo is larger than ${MAX_MP} megapixels, so it was scaled down to fit`);
    }
    S.doc = doc; S.base = null;
    buildSource(doc);
    const first = doc.fresh;
    if (doc.fresh) { doc.p = autoParams(doc.stats, aiOn(doc)); doc.fresh = false; }
    else if (doc.autoDetail) setDetail(doc);          // edits were copied to it before it was ever looked at
    doc.autoDetail = false;
    if (doc.hpos < 0) commit(doc);
    S.view.fit = true;
    await rebuildBase();
    syncAll();
    if (S.tab === 'crop') enterCrop();
    else { renderNow(); sweep(); }
    // a blurry photo needs more than sliders: say so once, when it is first opened
    if (first && !aiOn(doc) && doc.stats.blurMax > BLURRY && !doc.orig.shrunk) toast('This photo looks blurry. Press AI enhance to restore it');
  } finally { S.loading = false; }
}

// opts (used by the sample): scale opens the new photos at that size factor;
// ai is a ready-made AI enhance result for that size, made with the model named in opts.model
async function addFiles(list, opts) {
  const all = [...list].filter(Boolean);
  const files = all.filter(f => f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(f.name || ''));
  if (!files.length) { if (all.length) toast('None of those files are images the browser can open', true); return; }
  if (S.busy || S.loading) { toast('Wait for the current step to finish, or cancel it, before opening more photos'); return; }
  const first = docs.length;
  for (const f of files) {
    const d = newDoc(f);
    if (opts && opts.scale) d.scale = opts.scale;
    if (opts && opts.ai && MODELS.some(m => m.id === opts.model)) {
      d.method = 'ai'; d.model = opts.model;
      aiPut(d, { model: d.model, scale: opts.scale, canvas: opts.ai, key: geomKey(d), preset: true });
    }
    docs.push(d);
  }
  showApp();
  renderStrip();
  await activate(first);
  for (let i = first + 1; i < docs.length; i++) await makeThumb(docs[i]);
}

async function removeDoc(doc) {
  if (S.busy || S.loading) return;
  const i = docs.indexOf(doc);
  if (i < 0) return;
  docs.splice(i, 1);
  if (!docs.length) { S.doc = null; S.base = null; showLanding(); return; }
  if (doc === S.doc) { if (S.crop) { S.crop = null; stage.classList.remove('cropping'); cropbox.hidden = true; } S.doc = null; await activate(Math.min(i, docs.length - 1)); }
  renderStrip(); syncAll();
}

// The home page and the editor are two views of one page. Going home keeps the photos open.
const isHome = () => document.body.classList.contains('is-empty');
function syncHome() {
  const n = docs.length, label = n ? `Back to editor (${n} photo${n > 1 ? 's' : ''})` : '';
  $('#openLabel').textContent = isHome() ? 'Open photos' : 'Add photos';
  for (const b of [$('#btnBack'), $('#btnBackHero')]) { b.hidden = !n; b.firstElementChild.textContent = label; }
  $('#btnChoose').classList.toggle('primary', !n);
}
function showApp() {
  document.body.classList.remove('is-empty');
  window.scrollTo(0, 0);
  syncHome();
}
function showLanding() {
  document.body.classList.add('is-empty');
  window.scrollTo(0, 0);
  renderStrip();
  syncHome();
}
async function goHome() {
  if (isHome()) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  if (S.busy || S.loading) return;
  if (S.crop) await setTab(S.lastTab);
  showLanding();
}
function backToEditor() {
  if (!docs.length) return;
  showApp();
  renderNow();
}

/* =====================================================================
   Rendering
   Only the part of the photo that is on screen is processed, at the
   resolution it is shown at. Download processes the whole photo in tiles.
   ===================================================================== */

function stageSize() {
  const dpr = window.devicePixelRatio || 1;
  return { cw: Math.max(1, Math.round(stage.clientWidth * dpr)), ch: Math.max(1, Math.round(stage.clientHeight * dpr)), dpr };
}
function sizeCanvases(cw, ch) {
  if (cvB.width !== cw || cvB.height !== ch) { cvB.width = cvA.width = cw; cvB.height = cvA.height = ch; }
}

function histFrom(d, w, n, rgb) {
  if (rgb) { hR.fill(0); hG.fill(0); hB.fill(0); } else hL.fill(0);
  let step = Math.max(1, Math.floor(n / 60000));
  if (step > 1 && w % step === 0) step++;
  for (let j = 0, e = n * 4; j < e; j += step * 4) {
    if (d[j + 3] < 8) continue;
    if (rgb) { hR[d[j]]++; hG[d[j + 1]]++; hB[d[j + 2]]++; }
    else hL[(d[j] * 54 + d[j + 1] * 183 + d[j + 2] * 19) >> 8]++;
  }
}

function sizeViz(c) {
  const dpr = window.devicePixelRatio || 1;
  const cw = Math.round(c.clientWidth * dpr), ch = Math.round(c.clientHeight * dpr);
  if (!cw || !ch) return null;
  if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
  return { g: c.getContext('2d'), cw, ch, dpr };
}
const soften = h => { const o = new Float32Array(256); for (let i = 0; i < 256; i++) o[i] = (h[i ? i - 1 : 0] + 2 * h[i] + h[i < 255 ? i + 1 : 255]) / 4; return o; };

function drawHist() {
  const v = sizeViz(histo);
  if (!v) return;
  const { g, cw, ch, dpr } = v;
  g.clearRect(0, 0, cw, ch);
  const chans = [[soften(hR), 'rgba(255,72,118,.9)'], [soften(hG), 'rgba(52,255,168,.72)'], [soften(hB), 'rgba(84,140,255,.95)']];
  const before = soften(hL);
  let mx = 1, mb = 1;
  for (let i = 2; i < 254; i++) { mx = Math.max(mx, chans[0][0][i], chans[1][0][i], chans[2][0][i]); mb = Math.max(mb, before[i]); }
  const trace = (h, m) => { for (let i = 0; i < 256; i++) g.lineTo(i / 255 * cw, ch - Math.min(1, h[i] / m) * (ch - 5 * dpr)); };
  g.globalCompositeOperation = 'lighter';         // overlapping channels add up towards white
  for (const [h, col] of chans) { g.beginPath(); g.moveTo(0, ch); trace(h, mx); g.lineTo(cw, ch); g.closePath(); g.fillStyle = col; g.fill(); }
  g.globalCompositeOperation = 'source-over';
  g.beginPath(); trace(before, mb);
  g.strokeStyle = 'rgba(255,255,255,.6)'; g.lineWidth = 1.2 * dpr; g.setLineDash([3 * dpr, 3 * dpr]); g.stroke(); g.setLineDash([]);
}

let lastReduced = false;

function render(quality) {
  const d = S.doc, base = S.base;
  if (!d || !base || S.crop) return;
  const { cw, ch } = stageSize();
  sizeCanvases(cw, ch);
  const W = base.width, H = base.height, v = S.view, s = v.s, K = S.K;
  const x0 = v.cx - cw / (2 * s), y0 = v.cy - ch / (2 * s);   // output pixel at the stage's top-left corner
  bctx.clearRect(0, 0, cw, ch); actx.clearRect(0, 0, cw, ch);
  const vx0 = Math.max(0, Math.floor(x0)), vy0 = Math.max(0, Math.floor(y0));
  const vx1 = Math.min(W, Math.ceil(x0 + cw / s)), vy1 = Math.min(H, Math.ceil(y0 + ch / s));
  if (vx1 <= vx0 || vy1 <= vy0) return;

  let ws = Math.min(1, s);                                      // working pixels per output pixel
  const area = (vx1 - vx0) * (vy1 - vy0) * ws * ws;
  const budget = quality === 'fast' ? FAST_PX : FULL_PX;
  lastReduced = false;
  if (!K.identity && area > budget) { ws *= Math.sqrt(budget / area); lastReduced = quality === 'fast'; }

  const pad = K.identity ? 0 : Math.ceil(K.pad + 3 / ws);
  const rx0 = Math.max(0, vx0 - pad), ry0 = Math.max(0, vy0 - pad);
  const rx1 = Math.min(W, vx1 + pad), ry1 = Math.min(H, vy1 + pad);
  const rw = rx1 - rx0, rh = ry1 - ry0;
  const ww = Math.max(1, Math.round(rw * ws)), wh = Math.max(1, Math.round(rh * ws));
  let dx = (rx0 - x0) * s, dy = (ry0 - y0) * s, dw = rw * s, dh = rh * s;
  if (Math.abs(ww - dw) <= 1 && Math.abs(wh - dh) <= 1) { dx = Math.round(dx); dy = Math.round(dy); dw = ww; dh = wh; }   // copy 1:1, no resampling
  if (work.width < ww || work.height < wh) { work.width = Math.max(work.width, ww); work.height = Math.max(work.height, wh); }
  const wctx = work.ctx;

  // F: output pixels per pixel of this layer's source (1 for the output itself)
  const layer = (ctx, c, F, proc) => {
    const pyr = pyramidOf(c), lvl = pickLevel(pyr, ws * F);
    const kx = lvl.width / pyr[0].width / F, ky = lvl.height / pyr[0].height / F;
    wctx.imageSmoothingEnabled = true;
    wctx.imageSmoothingQuality = ws * F > 1 ? 'high' : 'medium';
    wctx.clearRect(0, 0, ww, wh);
    wctx.drawImage(lvl, rx0 * kx, ry0 * ky, rw * kx, rh * ky, 0, 0, ww, wh);
    if (proc) proc();
    ctx.imageSmoothingEnabled = s < 2;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(work, 0, 0, ww, wh, dx, dy, dw, dh);
  };

  layer(bctx, d.src, d.scale, null);
  layer(actx, base, 1, () => {
    const id = wctx.getImageData(0, 0, ww, wh);
    histFrom(id.data, ww, ww * wh, false);
    if (!K.identity) {
      processRegion(id.data, ww, wh, K, ww / rw, rx0, ry0);
      wctx.putImageData(id, 0, 0);
    }
    histFrom(id.data, ww, ww * wh, true);
  });
  drawHist();
  if (S.tab === 'adjust') drawCurve();
}

let rafId = 0, idleId = 0;
function schedule() {
  if (S.crop) return;
  if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; render('fast'); });
  clearTimeout(idleId);
  idleId = setTimeout(() => { if (lastReduced) render('full'); }, 170);
}
function renderNow() {
  cancelAnimationFrame(rafId); rafId = 0; clearTimeout(idleId);
  if (S.crop) layoutCrop(); else render('full');
}

/* ---------- view: zoom and pan ---------- */
const zVal = $('#zVal');
const updateZoomLabel = () => { zVal.textContent = Math.round(S.view.s * 100) + '%'; };

function fitScale() {
  // leave room for the tags above and the zoom bar and photo strip below
  const { cw, ch, dpr } = stageSize(), b = S.base;
  const mx = Math.min(28 * dpr, cw * 0.05), my = Math.min((docs.length > 1 ? 82 : 60) * dpr, ch * 0.16);
  return Math.min((cw - 2 * mx) / b.width, (ch - 2 * my) / b.height, 3);
}
function fitView() {
  const v = S.view, b = S.base;
  v.s = fitScale(); v.cx = b.width / 2; v.cy = b.height / 2; v.fit = true;
  updateZoomLabel();
}
function clampView() {
  const { cw, ch } = stageSize(), v = S.view, b = S.base;
  const hw = cw / (2 * v.s), hh = ch / (2 * v.s);
  v.cx = b.width <= 2 * hw ? b.width / 2 : clamp(v.cx, hw, b.width - hw);
  v.cy = b.height <= 2 * hh ? b.height / 2 : clamp(v.cy, hh, b.height - hh);
}
// Zoom by a factor, keeping the photo point under (px, py) in place. Coordinates are device pixels.
function zoomAt(f, px, py) {
  if (!S.base || S.crop) return;
  const { cw, ch } = stageSize(), v = S.view;
  let s1 = clamp(v.s * f, Math.min(fitScale(), 1) * 0.5, 8);
  if (Math.abs(s1 - 1) < 0.03) s1 = 1;
  if (px == null) { px = cw / 2; py = ch / 2; }
  const ix = v.cx + (px - cw / 2) / v.s, iy = v.cy + (py - ch / 2) / v.s;
  v.s = s1; v.cx = ix - (px - cw / 2) / s1; v.cy = iy - (py - ch / 2) / s1; v.fit = false;
  clampView(); updateZoomLabel(); schedule();
}

/* =====================================================================
   Small UI helpers
   ===================================================================== */

let toastId = 0;
function toast(msg, isError) {
  const t = $('#toast');
  t.textContent = msg; t.classList.toggle('err', !!isError); t.hidden = false;
  clearTimeout(toastId);
  toastId = setTimeout(() => { t.hidden = true; }, isError ? 9000 : 4500);
}

let busyTimer = 0, cancelFlag = false, busyFocus = null;
function setBusy(label, cancellable) {
  S.busy = true; cancelFlag = false;
  const a = document.activeElement;
  busyFocus = a && (panel.contains(a) || rail.contains(a)) ? a : null;      // making the panel inert drops focus
  document.body.classList.add('is-busy'); panel.inert = true; rail.inert = true;
  $('#busyLabel').textContent = label; $('#busyPct').textContent = '';
  $('#busyFill').style.width = '0';
  $('#busyCancel').hidden = !cancellable;
  clearTimeout(busyTimer);
  busyTimer = setTimeout(() => $('#busy').classList.add('on'), cancellable ? 0 : 150);
}
function setProgress(f, eta) {
  $('#busyFill').style.width = (f * 100).toFixed(1) + '%';
  let t = Math.round(f * 100) + '%';
  if (eta != null && eta > 3) t += ' · about ' + (eta >= 90 ? Math.round(eta / 60) + ' min' : Math.round(eta) + ' s') + ' left';
  $('#busyPct').textContent = t;
}
function clearBusy() {
  S.busy = false;
  clearTimeout(busyTimer);
  document.body.classList.remove('is-busy'); panel.inert = false; rail.inert = false;
  $('#busy').classList.remove('on');
  if (busyFocus && busyFocus.isConnected) busyFocus.focus({ preventScroll: true });   // hand focus back
  busyFocus = null;
}

const fmtBytes = n => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

/* ---------- before / after ---------- */
function applySplit(host, v) { host.style.setProperty('--split', (v * 100).toFixed(2) + '%'); }
function setSplit(v) {
  S.split = clamp(v, 0, 1);
  applySplit(stage, S.split);
  $('#divider').setAttribute('aria-valuenow', Math.round(S.split * 100));
  $('#tagBefore').classList.toggle('off', S.split < 0.08);
  $('#tagAfter').classList.toggle('off', S.splitOn && S.split > 0.92);
}
function setSplitOn(on) {
  S.splitOn = on;
  stage.classList.toggle('nosplit', !on);
  $('#btnSplit').setAttribute('aria-pressed', on);
  setSplit(S.split);
}
// The reveal: a glowing line wipes across the photo, leaving the edited version behind it.
let sweepId = 0;
function stopSweep() { sweepId++; stage.classList.remove('sweeping'); applySplit(stage, S.split); }
function sweep() {
  if (reduceMotion || S.crop) return;
  const id = ++sweepId, target = S.splitOn ? S.split : 0, t0 = performance.now(), dur = 800;
  stage.classList.add('sweeping');
  applySplit(stage, 1);
  const step = t => {
    if (id !== sweepId) return;
    const k = clamp((t - t0) / dur, 0, 1), e = 1 - Math.pow(1 - k, 3);
    applySplit(stage, 1 + (target - 1) * e);
    if (k < 1) requestAnimationFrame(step); else stopSweep();
  };
  requestAnimationFrame(step);
}
// Shared by the stage and the landing demo.
function wireDivider(el, host, onSet, onGrab) {
  let on = false;
  el.addEventListener('pointerdown', e => { el.setPointerCapture(e.pointerId); on = true; e.preventDefault(); e.stopPropagation(); if (onGrab) onGrab(); el.focus({ preventScroll: true }); });
  el.addEventListener('pointermove', e => { if (!on) return; const r = host.getBoundingClientRect(); onSet(clamp((e.clientX - r.left) / r.width, 0, 1)); });
  el.addEventListener('pointerup', () => { on = false; });
  el.addEventListener('pointercancel', () => { on = false; });
  el.addEventListener('keydown', e => {
    const cur = parseFloat(host.style.getPropertyValue('--split')) / 100 || 0.5;
    const step = { ArrowLeft: -0.02, ArrowRight: 0.02, ArrowDown: -0.02, ArrowUp: 0.02 }[e.key];
    if (step) { if (onGrab) onGrab(); onSet(clamp(cur + step, 0, 1)); e.preventDefault(); }
    else if (e.key === 'Home') { onSet(0); e.preventDefault(); }
    else if (e.key === 'End') { onSet(1); e.preventDefault(); }
  });
}

/* ---------- history ---------- */
const snapshot = d => JSON.stringify({ p: d.p, mix: d.mix, look: d.look, lookAmt: d.lookAmt, curve: d.curve, geom: d.geom, scale: d.scale, method: d.method, model: d.model });
let lastTag = '', lastCommit = 0;
// tag: quick repeated changes from the same control (arrow keys on a slider) count as one undo step
function commit(doc, tag) {
  const d = doc || S.doc;
  if (!d) return;
  const s = snapshot(d), now = performance.now();
  if (d.hist[d.hpos] !== s) {
    if (tag && d.id + tag === lastTag && now - lastCommit < 900 && d.hpos > 0 && d.hpos === d.hist.length - 1) d.hist[d.hpos] = s;
    else {
      d.hist.length = d.hpos + 1;
      d.hist.push(s);
      if (d.hist.length > 80) d.hist.shift();
      d.hpos = d.hist.length - 1;
    }
  }
  lastTag = tag ? d.id + tag : ''; lastCommit = now;
  if (d === S.doc) { updateUndo(); queueLooks(); }
}
function updateUndo() {
  const d = S.doc;
  $('#btnUndo').disabled = !d || d.hpos <= 0;
  $('#btnRedo').disabled = !d || d.hpos >= d.hist.length - 1;
}
async function stepHistory(dir) {
  const d = S.doc;
  if (!d || S.busy || S.loading) return;
  const to = d.hpos + dir;
  if (to < 0 || to >= d.hist.length) return;
  const wasCropping = !!S.crop;
  if (wasCropping) await leaveCrop(false);
  const o = JSON.parse(d.hist[to]), geomChanged = JSON.stringify(o.geom) !== geomKey(d);
  const sizeChanged = o.scale !== d.scale || o.method !== d.method || o.model !== d.model;
  d.hpos = to;
  Object.assign(d, o);
  if (geomChanged) { buildSource(d); S.view.fit = true; }
  if (geomChanged || sizeChanged) await rebuildBase(); else recompile();
  if (wasCropping && S.tab === 'crop') enterCrop();
  syncAll(); renderNow();
}

/* =====================================================================
   Panel: sliders, looks, curve
   ===================================================================== */

function makeSlider(host, o) {
  const row = document.createElement('label');
  row.className = 'sl';
  row.innerHTML = `<span class="sl-name">${o.label}</span><output class="sl-val"></output><input type="range" min="${o.min}" max="${o.max}" step="1">`;
  row.title = 'Double-click to reset';
  host.appendChild(row);
  const input = row.querySelector('input'), out = row.querySelector('output');
  const from = o.from == null ? o.def : o.from;
  const paint = () => {
    const v = o.get(), t = (v - o.min) / (o.max - o.min), z = (from - o.min) / (o.max - o.min);
    input.value = v;
    input.style.setProperty('--ta', Math.min(t, z));
    input.style.setProperty('--tb', Math.max(t, z));
    input.style.setProperty('--tz', (o.def - o.min) / (o.max - o.min));
    out.textContent = o.fmt ? o.fmt(v) : (o.min < 0 && v > 0 ? '+' : '') + v;
    row.classList.toggle('changed', v !== o.def);
  };
  input.addEventListener('input', () => { o.set(+input.value); paint(); });
  input.addEventListener('change', () => { if (o.commit) o.commit(); });
  row.addEventListener('dblclick', e => { e.preventDefault(); o.set(o.def); paint(); if (o.commit) o.commit(); });
  paint();
  return { paint, row };
}

const sliders = [];
for (const s of PARAMS) {
  sliders.push(makeSlider($('#g-' + s.g), {
    label: s.label, min: s.min, max: s.max, def: s.def,
    get: () => (S.doc ? S.doc.p[s.key] : s.def),
    set: v => { if (!S.doc) return; S.doc.p[s.key] = v; recompile(); schedule(); },
    commit: () => commit(null, s.key),
  }));
}
const pct = v => v + '%';
sliders.push(makeSlider($('#s-mix'), {
  label: 'Overall strength', min: 0, max: 100, def: 100, from: 0, fmt: pct,
  get: () => (S.doc ? S.doc.mix : 100),
  set: v => { if (!S.doc) return; S.doc.mix = v; recompile(); schedule(); },
  commit: () => commit(null, 'mix'),
}));
const lookSlider = makeSlider($('#s-look'), {
  label: 'Look amount', min: 0, max: 100, def: 100, from: 0, fmt: pct,
  get: () => (S.doc ? S.doc.lookAmt : 100),
  set: v => { if (!S.doc) return; S.doc.lookAmt = v; recompile(); schedule(); },
  commit: () => commit(null, 'lookAmt'),
});
sliders.push(lookSlider);
const qualitySlider = makeSlider($('#s-quality'), {
  label: 'Quality', min: 50, max: 100, def: 92, from: 50,
  get: () => S.exp.quality,
  set: v => { S.exp.quality = v; },
});

/* ---------- looks ---------- */
const TW = 132, TH = 99;
for (const L of LOOKS) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'look'; b.setAttribute('aria-pressed', 'false');
  b.innerHTML = `<span class="ph"><canvas width="${TW}" height="${TH}"></canvas></span><span class="nm">${L.name}</span>`;
  $('#looks').appendChild(b);
  L.btn = b; L.cv = b.querySelector('canvas');
  b.addEventListener('click', () => {
    const d = S.doc;
    if (!d) return;
    d.look = L.id;
    recompile(); renderNow(); commit(); syncLooks();
  });
}
function syncLooks() {
  const d = S.doc;
  for (const L of LOOKS) L.btn.setAttribute('aria-pressed', !!d && d.look === L.id);
  lookSlider.row.hidden = !d || d.look === 'none';
  lookSlider.paint();
}
const thumbWork = makeCanvas(TW, TW);
let looksTimer = 0;
function queueLooks() { clearTimeout(looksTimer); looksTimer = setTimeout(refreshLooks, 220); }
// Small previews of every look on the current photo, plus the photo strip tile.
function refreshLooks() {
  const d = S.doc;
  if (!d || !d.src || !S.base) return;
  const src = d.src, pyr = pyramidOf(src), lvl = pyr[pyr.length - 1], k = lvl.width / src.width, F = d.scale;
  const run = (tw, th, look, amt, dst) => {
    let cw = src.width, ch = cw * th / tw;
    if (ch > src.height) { ch = src.height; cw = ch * tw / th; }
    const g = thumbWork.ctx;
    g.clearRect(0, 0, tw, th);
    g.imageSmoothingQuality = 'high';
    g.drawImage(lvl, (src.width - cw) / 2 * k, (src.height - ch) / 2 * k, cw * k, ch * k, 0, 0, tw, th);
    const id = g.getImageData(0, 0, tw, th), ws = tw / (cw * F), c = ctxFor(S.base, d);
    const K = compile(effectiveParams(d.p, look, amt), { ...c, W: cw * F, H: ch * F }, d.curve, d.mix / 100);
    if (!K.identity) processRegion(id.data, tw, th, K, ws, 0, 0);
    dst.putImageData(id, 0, 0);
  };
  for (const L of LOOKS) run(TW, TH, L.id, L.id === d.look ? d.lookAmt : 100, L.cv.getContext('2d'));
  run(d.thumb.width, d.thumb.height, d.look, d.lookAmt, d.thumb.ctx);
}

/* ---------- tone curve ---------- */
const CPAD = 12;
function curveGeo() {
  const v = sizeViz(curveCv);
  if (!v) return null;
  const p = CPAD * v.dpr;
  return { ...v, x0: p, y0: p, w: v.cw - 2 * p, h: v.ch - 2 * p };
}
function drawCurve() {
  const q = curveGeo(), d = S.doc;
  if (!q) return;
  const { g, cw, ch, dpr, x0, y0, w, h } = q;
  g.clearRect(0, 0, cw, ch);
  g.strokeStyle = 'rgba(255,255,255,.07)'; g.lineWidth = dpr;
  g.beginPath();
  for (let i = 0; i <= 4; i++) { g.moveTo(x0 + w * i / 4, y0); g.lineTo(x0 + w * i / 4, y0 + h); g.moveTo(x0, y0 + h * i / 4); g.lineTo(x0 + w, y0 + h * i / 4); }
  g.stroke();
  const hl = soften(hL);                                    // the photo's own tones, as a backdrop
  let m = 1;
  for (let i = 2; i < 254; i++) m = Math.max(m, hl[i]);
  g.beginPath(); g.moveTo(x0, y0 + h);
  for (let i = 0; i < 256; i++) g.lineTo(x0 + w * i / 255, y0 + h - Math.min(1, hl[i] / m) * h * 0.9);
  g.lineTo(x0 + w, y0 + h); g.closePath();
  g.fillStyle = 'rgba(255,255,255,.07)'; g.fill();
  g.setLineDash([4 * dpr, 4 * dpr]); g.strokeStyle = 'rgba(255,255,255,.22)';
  g.beginPath(); g.moveTo(x0, y0 + h); g.lineTo(x0 + w, y0); g.stroke(); g.setLineDash([]);
  const pts = d ? d.curve : defaultCurve(), T = curveLUT(pts);
  const grad = g.createLinearGradient(x0, 0, x0 + w, 0);
  grad.addColorStop(0, '#2BE4FF'); grad.addColorStop(0.52, '#8B6CFF'); grad.addColorStop(1, '#FF3DB5');
  g.beginPath();
  for (let i = 0; i <= 128; i++) { const x = i / 128, y = T[Math.round(x * LUT_N)]; if (i) g.lineTo(x0 + x * w, y0 + (1 - y) * h); else g.moveTo(x0 + x * w, y0 + (1 - y) * h); }
  g.strokeStyle = grad; g.lineWidth = 2.4 * dpr; g.lineJoin = 'round'; g.shadowColor = 'rgba(43,228,255,.75)'; g.shadowBlur = 12 * dpr; g.stroke();
  g.shadowBlur = 0;
  for (const [x, y] of pts) {
    g.beginPath(); g.arc(x0 + x * w, y0 + (1 - y) * h, 5 * dpr, 0, 6.3);
    g.fillStyle = '#0D0D14'; g.fill(); g.lineWidth = 2 * dpr; g.strokeStyle = '#fff'; g.stroke();
  }
}
{
  let drag = -1;
  const at = e => {
    const q = curveGeo(), r = curveCv.getBoundingClientRect();
    return { q, x: ((e.clientX - r.left) * q.dpr - q.x0) / q.w, y: 1 - ((e.clientY - r.top) * q.dpr - q.y0) / q.h, tol: 16 * q.dpr / q.w };
  };
  const nearest = (pts, x, y, tol) => {
    let best = -1, bd = tol;
    pts.forEach((p, i) => { const dd = Math.hypot(p[0] - x, (p[1] - y) * 0.7); if (dd < bd) { bd = dd; best = i; } });
    return best;
  };
  curveCv.addEventListener('pointerdown', e => {
    const d = S.doc;
    if (!d) return;
    const { x, y, tol } = at(e), pts = d.curve;
    drag = nearest(pts, x, y, tol);
    if (drag < 0 && pts.length < 8 && x > 0.03 && x < 0.97) {          // grab the line itself: add a point there
      const nx = clamp(x, 0, 1);
      let i = pts.findIndex(p => p[0] > nx);
      if (i < 0) i = pts.length - 1;
      if (nx - pts[i - 1][0] > 0.04 && pts[i][0] - nx > 0.04) { pts.splice(i, 0, [nx, clamp(y, 0, 1)]); drag = i; }
    }
    if (drag >= 0) { curveCv.setPointerCapture(e.pointerId); move(e); }
  });
  const move = e => {
    const d = S.doc;
    if (drag < 0 || !d) return;
    const { x, y } = at(e), pts = d.curve, last = pts.length - 1;
    const px = drag === 0 ? 0 : drag === last ? 1 : clamp(x, pts[drag - 1][0] + 0.04, pts[drag + 1][0] - 0.04);
    pts[drag] = [px, clamp(y, 0, 1)];
    recompile(); schedule(); drawCurve();
  };
  curveCv.addEventListener('pointermove', move);
  const end = () => { if (drag >= 0) { drag = -1; commit(); } };
  curveCv.addEventListener('pointerup', end);
  curveCv.addEventListener('pointercancel', end);
  curveCv.addEventListener('dblclick', e => {
    const d = S.doc;
    if (!d) return;
    const { x, y, tol } = at(e), i = nearest(d.curve, x, y, tol);
    if (i > 0 && i < d.curve.length - 1) { d.curve.splice(i, 1); recompile(); renderNow(); commit(); }
  });
  $('#btnCurveReset').addEventListener('click', () => { if (!S.doc) return; S.doc.curve = defaultCurve(); recompile(); renderNow(); commit(); });
}

/* =====================================================================
   Crop and rotate
   ===================================================================== */
const ASPECTS = [['free', 'Free', 0], ['orig', 'Original', -1], ['1:1', '1:1', 1], ['4:5', '4:5', 4 / 5], ['3:2', '3:2', 3 / 2], ['16:9', '16:9', 16 / 9], ['9:16', '9:16', 9 / 16]];
for (const [id, label] of ASPECTS) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'chip'; b.dataset.a = id; b.textContent = label; b.setAttribute('aria-pressed', id === 'free');
  b.addEventListener('click', () => setAspect(id, true));
  $('#aspects').appendChild(b);
}
// ratio in the box's own 0..1 units (the photo is rarely square)
function ratioN(id) {
  const a = ASPECTS.find(x => x[0] === id), img = S.doc.oriented;
  if (!a || !a[2]) return 0;
  return a[2] < 0 ? 1 : a[2] * img.height / img.width;
}
function setAspect(id, reshape) {
  const c = S.crop;
  if (!c) return;
  c.aspect = id;
  for (const b of $$('#aspects .chip')) b.setAttribute('aria-pressed', b.dataset.a === id);
  const Rn = ratioN(id);
  if (Rn && reshape) {                                      // largest box of that shape, centred
    let w = 1, h = 1 / Rn;
    if (h > 1) { h = 1; w = Rn; }
    c.rect = { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
    placeCropBox();
  }
}
function enterCrop() {
  const d = S.doc;
  if (!d || !d.oriented) return;
  stopSweep();
  S.crop = { rect: d.geom.crop ? { ...d.geom.crop } : { x: 0, y: 0, w: 1, h: 1 }, aspect: 'free', geo: null, entry: geomKey(d), turned: false };
  stage.classList.add('cropping'); cropbox.hidden = false;
  setAspect('free', false);
  layoutCrop();
}
// Draw the whole (uncropped) photo with its edits and lay the crop box over it.
function layoutCrop() {
  const c = S.crop, d = S.doc;
  if (!c || !d) return;
  const img = d.oriented, { cw, ch, dpr } = stageSize();
  sizeCanvases(cw, ch);
  const m = Math.min(48 * dpr, cw * 0.08), s = Math.min((cw - 2 * m) / img.width, (ch - 2 * m) / img.height);
  const iw = Math.max(1, Math.round(img.width * s)), ih = Math.max(1, Math.round(img.height * s));
  const ix = Math.round((cw - iw) / 2), iy = Math.round((ch - ih) / 2);
  c.geo = { x: ix / dpr, y: iy / dpr, w: iw / dpr, h: ih / dpr };
  const t = makeCanvas(iw, ih);
  t.ctx.imageSmoothingQuality = 'high';
  t.ctx.drawImage(pickLevel(pyramidOf(img), s), 0, 0, iw, ih);
  const e = effectiveParams(d.p, d.look, d.lookAmt);
  e.vignette = 0;                                           // the vignette belongs to the final frame, not the uncropped photo
  const K = compile(e, { W: img.width, H: img.height, longEdge: Math.max(img.width, img.height), detail: 1, grain: 1, blur: 1 }, d.curve, d.mix / 100);
  if (!K.identity) { const id = t.ctx.getImageData(0, 0, iw, ih); processRegion(id.data, iw, ih, K, iw / img.width, 0, 0); t.ctx.putImageData(id, 0, 0); }
  bctx.clearRect(0, 0, cw, ch); actx.clearRect(0, 0, cw, ch);
  bctx.drawImage(t, ix, iy);
  placeCropBox();
}
function placeCropBox() {
  const c = S.crop, g = c.geo, r = c.rect, img = S.doc.oriented;
  cropbox.style.left = g.x + r.x * g.w + 'px'; cropbox.style.top = g.y + r.y * g.h + 'px';
  cropbox.style.width = r.w * g.w + 'px'; cropbox.style.height = r.h * g.h + 'px';
  const q = cropPixels(img, r);
  $('#cropSize').textContent = `${q.w} × ${q.h} px`;
}
// Move or resize the box. Everything is in 0..1 units of the photo.
function dragRect(r0, h, dx, dy, Rn) {
  const MIN = 0.04;
  if (h === 'move') return { x: clamp(r0.x + dx, 0, 1 - r0.w), y: clamp(r0.y + dy, 0, 1 - r0.h), w: r0.w, h: r0.h };
  let l = r0.x, t = r0.y, r = r0.x + r0.w, b = r0.y + r0.h;
  if (h.includes('w')) l = clamp(l + dx, 0, r - MIN);
  if (h.includes('e')) r = clamp(r + dx, l + MIN, 1);
  if (h.includes('n')) t = clamp(t + dy, 0, b - MIN);
  if (h.includes('s')) b = clamp(b + dy, t + MIN, 1);
  if (Rn) {
    let w = r - l, hh = b - t;
    const cx = r0.x + r0.w / 2, cy = r0.y + r0.h / 2;
    const ax = h.includes('w') ? 'r' : h.includes('e') ? 'l' : 'c', ay = h.includes('n') ? 'b' : h.includes('s') ? 't' : 'c';
    if (h === 'n' || h === 's') w = hh * Rn; else hh = w / Rn;
    const maxW = ax === 'l' ? 1 - l : ax === 'r' ? r : 2 * Math.min(cx, 1 - cx);
    const maxH = ay === 't' ? 1 - t : ay === 'b' ? b : 2 * Math.min(cy, 1 - cy);
    if (w > maxW) { w = maxW; hh = w / Rn; }
    if (hh > maxH) { hh = maxH; w = hh * Rn; }
    if (ax === 'l') r = l + w; else if (ax === 'r') l = r - w; else { l = cx - w / 2; r = cx + w / 2; }
    if (ay === 't') b = t + hh; else if (ay === 'b') t = b - hh; else { t = cy - hh / 2; b = cy + hh / 2; }
  }
  return { x: l, y: t, w: r - l, h: b - t };
}
{
  let drag = null;
  cropbox.addEventListener('pointerdown', e => {
    if (!S.crop) return;
    cropbox.setPointerCapture(e.pointerId);
    drag = { h: e.target.dataset.h || 'move', x: e.clientX, y: e.clientY, r: { ...S.crop.rect } };
    e.preventDefault(); e.stopPropagation();
  });
  cropbox.addEventListener('pointermove', e => {
    const c = S.crop;
    if (!drag || !c) return;
    c.rect = dragRect(drag.r, drag.h, (e.clientX - drag.x) / c.geo.w, (e.clientY - drag.y) / c.geo.h, ratioN(c.aspect));
    placeCropBox();
  });
  const end = () => { drag = null; };
  cropbox.addEventListener('pointerup', end);
  cropbox.addEventListener('pointercancel', end);
}
function turn(how) {
  const c = S.crop, d = S.doc;
  if (!c || !d || S.busy) return;
  d.geom = turnGeom(d.geom, how);
  c.rect = turnRect[how](c.rect);
  c.turned = true;
  d.oriented = orient(d.orig, d.geom);
  setAspect('free', false);
  layoutCrop();
}
// Close the crop session. apply: keep the box and any turns. Otherwise put everything back.
async function leaveCrop(apply) {
  const c = S.crop, d = S.doc;
  if (!c) return;
  S.crop = null;
  stage.classList.remove('cropping'); cropbox.hidden = true;
  if (!d) return;
  if (apply) { const r = c.rect; d.geom.crop = r.w > 0.995 && r.h > 0.995 ? null : { x: r.x, y: r.y, w: r.w, h: r.h }; }
  else d.geom = JSON.parse(c.entry);
  const changed = geomKey(d) !== c.entry;
  const hadAI = d.method === 'ai' && d.aiCache.some(a => a.model === d.model && a.scale === d.scale && a.key === c.entry);     // as it was when the crop began
  if (changed || c.turned) { buildSource(d); S.view.fit = true; if (hadAI && !aiOn(d)) setDetail(d); await rebuildBase(); }
  if (changed) commit();
  syncAll(); renderNow();
  if (changed) sweep();
}

/* =====================================================================
   Tabs
   ===================================================================== */
async function setTab(name) {
  if (name === S.tab || S.busy) return;
  const was = S.tab;
  if (was !== 'crop') S.lastTab = was;
  S.tab = name;
  for (const b of $$('#rail button')) b.setAttribute('aria-selected', b.dataset.tab === name);
  for (const t of $$('.tab')) t.hidden = t.id !== 'tab-' + name;
  panel.scrollTop = 0;
  if (was === 'crop') await leaveCrop(true);
  if (name === 'crop') enterCrop();
  if (name === 'adjust') { drawHist(); drawCurve(); }
  if (name === 'export') syncExport();
}

/* =====================================================================
   Upscale
   ===================================================================== */
function syncSize() {
  const d = S.doc;
  if (!d || !d.src) return;
  const src = d.src, px = src.width * src.height;
  let blocked = false;
  for (const r of $$('input[name=scale]')) {
    const F = +r.value;
    r.disabled = px * F * F > MAX_PIXELS;
    r.checked = F === d.scale;
    blocked = blocked || r.disabled;
  }
  const up = d.scale > 1, on = aiOn(d), want = d.method === 'ai', M = modelOf(d.model);
  const soft = !!d.stats && d.stats.blurMax > BLURRY;
  for (const r of $$('input[name=method]')) r.checked = r.value === d.method;
  let text = '';
  if (on) text = d.ai.preset ? 'AI enhance is on. For the sample it was prepared ahead of time, so there is no wait. Every edit still works on top of it' : 'AI enhance is on. Every edit still works on top of it';
  else if (want) {
    const load = AI.nets[M.id] ? '' : `The first run loads the ${M.name} model, ${M.mb} MB${window.tf ? '' : ' plus a 1.5 MB library'}. `;
    text = `AI enhance redraws the picture with a model that runs in your browser. ${load}Small photos take seconds, large ones can take minutes. Until you run it you see the standard picture`;
  }
  else if (up) text = 'Standard resizes smoothly with Lanczos filtering. It cannot add detail the photo never had';
  else text = blocked ? `Sizes that would pass ${MAX_MP} megapixels are switched off for this photo` : 'Standard keeps the photo as it is. AI enhance restores blurry or noisy photos, at this size or larger';
  $('#sizeNote').textContent = text;
  $('#btnAI').hidden = !(want && !on);
  const b = S.base || src, label = hdLabel(b.width, b.height);
  $('#outSize').innerHTML = `Output <b>${b.width} × ${b.height} px</b> (${(b.width * b.height / 1e6).toFixed(1)} MP) · ` + (label ? `<b>${label}</b>` : 'smaller than HD');
  // the model pickers (Enhance tab, and Upscale tab once AI is the method) and what the chosen model is for
  $('#aiModelBox').hidden = !want;
  for (const sel of $$('.ai-model')) sel.value = M.id;
  const about = M.about + (soft && M.id === 'texture' ? '. This photo looks blurry, so the Photo model will suit it better' : '');
  for (const n of $$('.ai-model-note')) n.textContent = about;
  // on the Enhance tab: the AI button and what it will do or has done
  const btn = $('#btnAIEnhance'), note = $('#aiNote');
  btn.disabled = on;
  btn.lastChild.textContent = on ? 'AI enhance is on' : 'AI enhance';
  note.textContent = '';
  if (on) {
    note.append(`AI ${M.did}${d.scale > 1 ? ` and enlarged the photo ${d.scale}×` : ''}. `);
    const off = document.createElement('button');
    off.type = 'button'; off.className = 'linkbtn'; off.textContent = 'Turn off';
    off.addEventListener('click', () => { if (S.doc && !S.busy) { S.doc.method = 'standard'; changeSize(true); } });
    note.append(off);
  } else {
    const F = d.scale > 1 ? d.scale : hdScale(d);
    note.append((soft ? 'This photo looks blurry. ' : '') + `AI enhance ${M.does}${F > 1 ? ` and enlarges the photo ${F}× to ${src.width * F} × ${src.height * F} px` : ''}. It runs on this device`);
  }
  note.classList.toggle('hot', !on && soft);
  // point small photos to the Upscale tab
  const hint = $('#hdHint'), canGrow = px * 4 * d.scale * d.scale <= MAX_PIXELS && d.scale < 4;
  hint.hidden = !!label || !canGrow || !on;
  if (!hint.hidden) {
    hint.textContent = `This photo is smaller than HD (${b.width} × ${b.height} px). `;
    const a = document.createElement('button');
    a.type = 'button'; a.className = 'linkbtn'; a.textContent = 'Make it larger in Upscale';
    a.addEventListener('click', () => setTab('upscale'));
    hint.appendChild(a);
  }
}
// The size that takes a photo to HD (720 px on the short side) without passing the size limit
function hdScale(d) {
  const w = d.src.width, h = d.src.height;
  let F = 1;
  while (F < 4 && Math.min(w, h) * F < 720 && w * h * F * F * 4 <= MAX_PIXELS) F *= 2;
  return F;
}
// HD by the shorter side: 720 is HD, 1080 Full HD, 2160 4K
function hdLabel(w, h) {
  const s = Math.min(w, h);
  return s >= 2160 ? '4K' : s >= 1080 ? 'Full HD' : s >= 720 ? 'HD' : '';
}
// After a change of size or method. The Detail sliders are reset when the picture switches
// between the standard one and the AI one.
async function changeSize(detail) {
  const d = S.doc;
  if (detail) setDetail(d);
  await rebuildBase();
  commit();
  syncAll(); renderNow();
}
async function pickSize(change) {
  const d = S.doc;
  if (!d || S.busy || S.loading) { syncSize(); return; }
  const was = aiOn(d);
  change(d);
  await changeSize(aiOn(d) !== was);
}
async function runAI() {
  const d = S.doc, F = d.scale;
  setBusy('Loading the AI model', true);
  try {
    const r = await aiEnhance(d.src, F, d.stats.blurMax, d.alpha, (f, eta) => {
      // without graphics acceleration the same work runs on the processor, many times slower
      $('#busyLabel').textContent = AI.backend && AI.backend !== 'webgl' ? 'Enhancing with AI. No graphics acceleration here, so this is slow' : 'Enhancing with AI';
      setProgress(f, eta);
    }, () => cancelFlag, d.model);
    aiPut(d, { model: r.model, scale: F, canvas: r.canvas, key: geomKey(d), k: r.k, passes: r.passes });
    d.method = 'ai';
    clearBusy();
    await changeSize(true);
    sweep();
    return true;
  } catch (e) {
    clearBusy();
    if (e instanceof Cancelled) toast('AI enhance cancelled');
    else {
      console.error(e);
      toast('AI enhance did not finish. Check that the assets and js folders are complete, then run it again', true);
    }
    return false;
  }
}
// Choosing another AI model. With AI enhance on, the photo is redone with the new model right
// away (or shown at once if that result is still at hand). Otherwise the choice is only noted.
async function pickModel(id) {
  const d = S.doc;
  if (!d || S.busy || S.loading || id === d.model || !MODELS.some(m => m.id === id)) { syncSize(); return; }
  const prev = d.model, was = aiOn(d);
  d.model = id;
  if (was && !aiOn(d)) {
    if (!await runAI()) { d.model = prev; syncSize(); }     // cancelled or failed: back to the model that was on
    return;
  }
  await changeSize(aiOn(d) !== was);
  if (aiOn(d)) sweep();
}
// The button on the Enhance tab: restore the photo, and enlarge a small one so the result is HD.
async function aiEnhanceClick() {
  const d = S.doc;
  if (!d || !d.stats || S.busy || S.loading || aiOn(d)) return;
  const before = { scale: d.scale, method: d.method };
  if (d.scale === 1) d.scale = hdScale(d);
  d.method = 'ai';
  if (aiOn(d)) { await changeSize(true); sweep(); return; }     // an earlier result still fits: no need to run again
  if (!await runAI()) { Object.assign(d, before); syncSize(); }
}

/* =====================================================================
   Export
   ===================================================================== */
function outDims(doc) {
  const b = doc === S.doc && S.base ? S.base : null;
  if (!b) return null;
  let w = b.width, h = b.height;
  const L = S.exp.limit;
  if (L && Math.max(w, h) > L) { const k = L / Math.max(w, h); w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k)); }
  return [w, h];
}
function syncExport() {
  for (const r of $$('input[name=fmt]')) r.checked = r.value === S.exp.fmt;
  qualitySlider.row.hidden = S.exp.fmt === 'png';
  qualitySlider.paint();
  $('#expLimit').value = String(S.exp.limit);
  const d = S.doc, dm = d && outDims(d);
  let t = dm ? `Saves as <b>${dm[0]} × ${dm[1]} px</b>` : '';
  if (d && d.alpha && S.exp.fmt === 'jpg') t += '. JPG fills transparent areas with white';
  $('#expSize').innerHTML = t;
  $('#batchBox').hidden = docs.length < 2;
  $('#zipLabel').textContent = `Download all ${docs.length} as ZIP`;
}

// Build the finished picture for any photo, on screen or not.
async function renderDoc(doc, onProgress) {
  let base;
  if (doc === S.doc) base = S.base;
  else {
    const orig = await decode(doc.file);
    const src = cropCanvas(orient(orig, doc.geom), doc.geom.crop);
    if (doc.fresh || !doc.stats) {                       // never been on screen: look at it now
      const st = analyze(src);
      doc.alpha = st.alpha;
      if (doc.fresh) { doc.p = autoParams(st); doc.fresh = false; commit(doc); }
      else if (doc.autoDetail) { Object.assign(doc.p, detailParams(st, false, (doc.p.white - doc.p.black) / 100)); commit(doc); }
      doc.autoDetail = false;
    }
    base = src;
    if (aiOn(doc)) base = doc.ai.canvas;
    else if (doc.scale > 1 && src.width * src.height * doc.scale * doc.scale <= MAX_PIXELS) base = await lanczosUpscale(src, doc.scale, () => {});
  }
  const K = compile(effectiveParams(doc.p, doc.look, doc.lookAmt), ctxFor(base, doc), doc.curve, doc.mix / 100);
  let out = await processFull(base, K, onProgress);
  if (S.exp.limit) out = downscaleTo(out, S.exp.limit);
  return out;
}
async function encode(c, doc, forceType) {
  const f = forceType || S.exp.fmt, type = f === 'png' ? 'image/png' : f === 'webp' ? 'image/webp' : 'image/jpeg';
  let src = c;
  if (f === 'jpg' && doc.alpha) {                    // JPG has no transparency: lay the photo on white
    src = makeCanvas(c.width, c.height);
    src.ctx.fillStyle = '#fff'; src.ctx.fillRect(0, 0, c.width, c.height);
    src.ctx.drawImage(c, 0, 0);
  }
  const blob = await canvasToBlob(src, type, S.exp.quality / 100);
  // a browser that cannot write WebP hands back a PNG instead
  return { blob, ext: blob.type === 'image/webp' ? 'webp' : blob.type === 'image/jpeg' ? 'jpg' : 'png' };
}
const outName = (doc, ext) => `${doc.name}-enhanced${doc.scale > 1 ? `-${doc.scale}x` : ''}.${ext}`;

async function download() {
  const d = S.doc;
  if (!d || S.busy || S.loading) return;
  if (S.crop) await setTab(S.lastTab);
  setBusy('Preparing your download');
  try {
    const out = await renderDoc(d, setProgress);
    const { blob, ext } = await encode(out, d);
    const name = outName(d, ext);
    saveBlob(blob, name);
    clearBusy();
    toast(`Downloaded ${name} (${fmtBytes(blob.size)})`);
  } catch (e) {
    console.error(e);
    clearBusy();
    toast('The download could not be built. The photo may be too large for this browser. Try a smaller size', true);
  }
}
async function copyImage() {
  const d = S.doc;
  if (!d || S.busy || S.loading) return;
  if (!navigator.clipboard || !window.ClipboardItem) { toast('This browser cannot copy images. Use Download instead', true); return; }
  if (S.crop) await setTab(S.lastTab);
  setBusy('Copying');
  try {
    const out = await renderDoc(d, setProgress);
    const { blob } = await encode(out, d, 'png');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    clearBusy();
    toast('Copied. Paste it anywhere');
  } catch (e) {
    console.error(e);
    clearBusy();
    toast('The browser blocked the copy. Use Download instead', true);
  }
}
async function downloadAll() {
  if (docs.length < 2 || S.busy || S.loading) return;
  if (S.crop) await setTab(S.lastTab);
  const n = docs.length, files = [], used = new Set();
  let failed = 0;
  setBusy(`Preparing photo 1 of ${n}`, true);
  try {
    for (let i = 0; i < n; i++) {
      $('#busyLabel').textContent = `Preparing photo ${i + 1} of ${n}`;
      setProgress(i / n);
      try {
        const out = await renderDoc(docs[i], f => setProgress((i + f) / n));
        const { blob, ext } = await encode(out, docs[i]);
        let name = outName(docs[i], ext);
        for (let k = 2; used.has(name.toLowerCase()); k++) name = outName(docs[i], ext).replace(/(\.\w+)$/, `-${k}$1`);
        used.add(name.toLowerCase());
        files.push({ name, data: new Uint8Array(await blob.arrayBuffer()) });
      } catch (e) { console.error(e); failed++; }
      if (cancelFlag) throw new Cancelled();
      await tick();
    }
    if (!files.length) throw new Error('nothing to save');
    const zip = zipStore(files);
    saveBlob(zip, 'glint-photos.zip');
    clearBusy();
    toast(`Downloaded glint-photos.zip with ${files.length} photos (${fmtBytes(zip.size)})` + (failed ? `. ${failed} could not be opened and ${failed > 1 ? 'were' : 'was'} left out` : ''), failed > 0);
  } catch (e) {
    clearBusy();
    if (e instanceof Cancelled) toast('ZIP download cancelled');
    else { console.error(e); toast('The ZIP could not be built. Try fewer photos or a smaller size', true); }
  }
  syncAll();
}
function syncEdits() {
  const d = S.doc;
  if (!d || docs.length < 2) return;
  for (const o of docs) {
    if (o === d) continue;
    const own = o.fresh ? null : { deblur: o.p.deblur, sharpen: o.p.sharpen, clarity: o.p.clarity, denoise: o.p.denoise };
    o.p = { ...d.p }; o.mix = d.mix; o.look = d.look; o.lookAmt = d.lookAmt; o.curve = d.curve.map(p => [...p]);
    // Detail values made for an AI-enhanced photo do not suit one that is not, and the other way round
    if (aiOn(o) !== aiOn(d)) { if (own) Object.assign(o.p, own); else o.autoDetail = true; }
    o.fresh = false;
    commit(o);
  }
  toast(`Edits copied to ${docs.length - 1} other photo${docs.length > 2 ? 's' : ''}. Crop, size and AI enhance stay per photo`);
}

/* =====================================================================
   Keeping the interface in step with the photo
   ===================================================================== */
function syncInfo() {
  const d = S.doc;
  if (!d || !d.src) { $('#fileInfo').textContent = ''; return; }
  const s = d.src, b = S.base || s;
  let t = `${d.fileName}  ·  ${s.width} × ${s.height}`;
  if (b !== s) t += `  →  ${b.width} × ${b.height}`;
  if (docs.length > 1) t += `  ·  ${docs.indexOf(d) + 1} of ${docs.length}`;
  $('#fileInfo').textContent = t;
}
function renderStrip() {
  const strip = $('#strip');
  strip.hidden = docs.length < 2;
  strip.textContent = '';
  if (docs.length < 2) return;
  for (const d of docs) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'thumb' + (d === S.doc ? ' on' : '');
    b.setAttribute('aria-label', `Open ${d.fileName}`); b.title = d.fileName;
    b.appendChild(d.thumb);
    const rm = document.createElement('span');
    rm.className = 'rm'; rm.textContent = '×'; rm.title = 'Remove from this session';
    b.appendChild(rm);
    b.addEventListener('click', e => { if (e.target === rm) removeDoc(d); else activate(docs.indexOf(d)).then(renderStrip); });
    strip.appendChild(b);
  }
  const add = document.createElement('button');
  add.type = 'button'; add.className = 'ib'; add.setAttribute('aria-label', 'Add photos'); add.title = 'Add photos';
  add.innerHTML = '<svg><use href="#i-plus"/></svg>';
  add.addEventListener('click', () => fileInput.click());
  strip.appendChild(add);
}
function syncAll() {
  for (const s of sliders) s.paint();
  syncLooks(); updateUndo(); syncInfo(); syncSize(); syncExport();
  for (const b of $$('#strip .thumb')) b.classList.toggle('on', b.firstChild === (S.doc && S.doc.thumb));
  if (S.tab === 'adjust') drawCurve();
  queueLooks();
}

/* =====================================================================
   Events
   ===================================================================== */
const fileInput = $('#file');
const pick = () => fileInput.click();
$('#btnOpen').addEventListener('click', pick);
$('#btnChoose').addEventListener('click', pick);
fileInput.addEventListener('change', () => { addFiles(fileInput.files); fileInput.value = ''; });

$('#btnAuto').addEventListener('click', () => {
  const d = S.doc;
  if (!d || !d.stats) return;
  d.p = autoParams(d.stats, aiOn(d)); d.mix = 100;
  recompile(); renderNow(); commit(); syncAll(); sweep();
});
$('#btnAIEnhance').addEventListener('click', aiEnhanceClick);
// Back to the photo exactly as it was opened: no edits, no crop or turn, original size.
async function resetAll() {
  const d = S.doc;
  if (!d || S.busy || S.loading) return;
  const wasCropping = !!S.crop;
  if (wasCropping) await leaveCrop(false);
  const plain = { rot: 0, flipH: false, flipV: false, crop: null };
  const hadGeom = geomKey(d) !== JSON.stringify(plain), hadSize = d.scale !== 1;
  d.p = { ...DEFAULTS }; d.mix = 100; d.look = 'none'; d.lookAmt = 100; d.curve = defaultCurve();
  d.geom = plain; d.scale = 1; d.method = 'standard';
  if (hadGeom) { buildSource(d); S.view.fit = true; }
  if (hadGeom || hadSize) await rebuildBase(); else recompile();
  commit();
  if (wasCropping && S.tab === 'crop') enterCrop();
  syncAll(); renderNow();
  toast('All edits removed. Undo brings them back');
}
async function closePhoto() {
  const d = S.doc;
  if (!d || S.busy || S.loading) return;
  const name = d.fileName;
  await removeDoc(d);
  toast(`Closed ${name}. The file on your device is untouched`);
}
$('#btnReset').addEventListener('click', resetAll);
$('#btnResetTop').addEventListener('click', resetAll);
$('#btnClose').addEventListener('click', closePhoto);
$('#btnClosePanel').addEventListener('click', closePhoto);
$('#btnLogo').addEventListener('click', goHome);
$('#btnHome').addEventListener('click', goHome);
$('#btnBack').addEventListener('click', backToEditor);
$('#btnBackHero').addEventListener('click', backToEditor);
{
  // the getting-started tip shows until it is closed once (remembered when the browser allows it)
  const tip = $('#tip');
  let seen = false;
  try { seen = localStorage.getItem('glint.tip') === 'seen'; } catch { seen = false; }
  tip.hidden = seen;
  $('#tipClose').addEventListener('click', () => { tip.hidden = true; try { localStorage.setItem('glint.tip', 'seen'); } catch { /* private mode: fine */ } });
}
$('#btnUndo').addEventListener('click', () => stepHistory(-1));
$('#btnRedo').addEventListener('click', () => stepHistory(1));
$('#btnSplit').addEventListener('click', () => { stopSweep(); setSplitOn(!S.splitOn); });
{
  const hold = on => stage.classList.toggle('holding', on);
  const b = $('#btnHold');
  b.addEventListener('pointerdown', e => { b.setPointerCapture(e.pointerId); hold(true); });
  for (const t of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) b.addEventListener(t, () => hold(false));
  b.addEventListener('keydown', e => { if (e.key === ' ' || e.key === 'Enter') { hold(true); e.preventDefault(); } });
  b.addEventListener('keyup', () => hold(false));
  window.addEventListener('keydown', e => { if (e.key === '\\' && !e.repeat && S.doc && !isHome() && !typing(e)) hold(true); });
  window.addEventListener('keyup', e => { if (e.key === '\\') hold(false); });
}
$('#btnKeys').addEventListener('click', () => $('#keys').showModal());
$('#btnDownloadTop').addEventListener('click', download);
$('#btnDownload').addEventListener('click', download);
$('#btnCopy').addEventListener('click', copyImage);
$('#btnZip').addEventListener('click', downloadAll);
$('#btnSync').addEventListener('click', syncEdits);
$('#btnAI').addEventListener('click', () => { if (S.doc && !S.busy && !S.loading) runAI(); });
$('#busyCancel').addEventListener('click', () => { cancelFlag = true; });
for (const b of $$('#rail button')) b.addEventListener('click', () => setTab(b.dataset.tab));
for (const r of $$('input[name=scale]')) r.addEventListener('change', () => pickSize(d => { d.scale = +r.value; }));
for (const r of $$('input[name=method]')) r.addEventListener('change', () => pickSize(d => { d.method = r.value; }));
for (const sel of $$('.ai-model')) {
  for (const m of MODELS) sel.add(new Option(m.name, m.id));
  sel.addEventListener('change', () => pickModel(sel.value));
}
for (const r of $$('input[name=fmt]')) r.addEventListener('change', () => { S.exp.fmt = r.value; syncExport(); });
$('#expLimit').addEventListener('change', e => { S.exp.limit = +e.target.value; syncExport(); });
$('#btnRotL').addEventListener('click', () => turn('ccw'));
$('#btnRotR').addEventListener('click', () => turn('cw'));
$('#btnFlipH').addEventListener('click', () => turn('h'));
$('#btnFlipV').addEventListener('click', () => turn('v'));
$('#btnCropDone').addEventListener('click', () => setTab(S.lastTab));
$('#btnCropReset').addEventListener('click', () => { if (S.crop) { S.crop.rect = { x: 0, y: 0, w: 1, h: 1 }; setAspect('free', false); placeCropBox(); } });

$('#zFit').addEventListener('click', () => { if (S.base) { fitView(); schedule(); } });
$('#z100').addEventListener('click', () => zoomAt(1 / S.view.s));
$('#zIn').addEventListener('click', () => zoomAt(1.25));
$('#zOut').addEventListener('click', () => zoomAt(0.8));

// drop and paste
const hasFiles = e => [...(e.dataTransfer ? e.dataTransfer.types : [])].includes('Files');
let dragDepth = 0;
const dragOff = () => { dragDepth = 0; document.body.classList.remove('dragover'); };
window.addEventListener('dragenter', e => { if (hasFiles(e)) { e.preventDefault(); dragDepth++; document.body.classList.add('dragover'); } });
window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) dragOff(); });
window.addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); dragOff(); addFiles(e.dataTransfer.files); });
window.addEventListener('paste', e => {
  const f = [...(e.clipboardData ? e.clipboardData.files : [])].filter(f => f.type.startsWith('image/'));
  if (f.length) { e.preventDefault(); addFiles(f); }
});

// pan, pinch, wheel
const pts = new Map();
let pinchDist = 0;
const stagePoint = (x, y) => { const r = stage.getBoundingClientRect(), { dpr } = stageSize(); return [(x - r.left) * dpr, (y - r.top) * dpr]; };
const onChrome = e => e.target.closest('.divider, .viewbar, .busy, .strip, .cropbox');
stage.addEventListener('pointerdown', e => {
  if (!S.base || S.crop || e.button > 0 || onChrome(e)) return;
  stage.setPointerCapture(e.pointerId);
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pts.size === 2) { const [a, b] = [...pts.values()]; pinchDist = Math.hypot(a.x - b.x, a.y - b.y); }
  stage.classList.add('grabbing');
});
stage.addEventListener('pointermove', e => {
  const p = pts.get(e.pointerId);
  if (!p) return;
  const v = S.view, { dpr } = stageSize();
  if (pts.size === 1) {
    v.cx -= (e.clientX - p.x) * dpr / v.s; v.cy -= (e.clientY - p.y) * dpr / v.s;
    clampView(); schedule();
  }
  p.x = e.clientX; p.y = e.clientY;
  if (pts.size === 2 && pinchDist) {
    const [a, b] = [...pts.values()], d = Math.hypot(a.x - b.x, a.y - b.y);
    if (d > 0) { zoomAt(d / pinchDist, ...stagePoint((a.x + b.x) / 2, (a.y + b.y) / 2)); pinchDist = d; }
  }
});
const endPointer = e => { pts.delete(e.pointerId); if (pts.size < 2) pinchDist = 0; if (!pts.size) stage.classList.remove('grabbing'); };
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', endPointer);
stage.addEventListener('wheel', e => {
  if (!S.base || S.busy || S.crop || e.target.closest('.strip')) return;
  e.preventDefault();
  const k = e.ctrlKey ? 0.012 : e.deltaMode === 1 ? 0.05 : 0.0018;
  zoomAt(Math.exp(-e.deltaY * k), ...stagePoint(e.clientX, e.clientY));
}, { passive: false });
stage.addEventListener('dblclick', e => {
  if (!S.base || S.crop || onChrome(e)) return;
  if (S.view.fit || S.view.s < 1) zoomAt(1 / S.view.s, ...stagePoint(e.clientX, e.clientY));
  else { fitView(); schedule(); }
});
wireDivider($('#divider'), stage, setSplit, stopSweep);

// keyboard
const typing = e => !!(e.target.closest && e.target.closest('input, select, textarea, dialog'));
window.addEventListener('keydown', e => {
  const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
  if (mod && k === 'o') { e.preventDefault(); pick(); return; }
  if (!S.doc || S.busy || isHome() || $('#keys').open) return;
  if (mod && k === 'z') { e.preventDefault(); stepHistory(e.shiftKey ? 1 : -1); return; }
  if (mod && k === 'y') { e.preventDefault(); stepHistory(1); return; }
  if (mod && k === 's') { e.preventDefault(); download(); return; }
  if (mod || e.altKey || typing(e) || (e.target.closest && e.target.closest('[role=slider]'))) return;
  if (e.key === '?') $('#keys').showModal();
  else if (k === 's') { stopSweep(); setSplitOn(!S.splitOn); }
  else if (e.key === '0') { if (!S.crop) { fitView(); schedule(); } }
  else if (e.key === '1') zoomAt(1 / S.view.s);
  else if (e.key === '+' || e.key === '=') zoomAt(1.25);
  else if (e.key === '-') zoomAt(0.8);
  else if (e.key === '[' || e.key === ']') {
    const i = docs.indexOf(S.doc) + (e.key === ']' ? 1 : -1);
    if (docs[i]) activate(i).then(renderStrip);
  }
});

new ResizeObserver(() => {
  if (!S.base) return;
  if (S.crop) { layoutCrop(); return; }
  if (S.view.fit) fitView(); else { clampView(); updateZoomLabel(); }
  schedule();
}).observe(stage);

/* =====================================================================
   Landing: the demo is real. The blurred sample photo is shown next to what this page makes of
   it: its own AI enhance at 2x (saved ahead of time, see the sample notes at the top) with
   Auto adjust applied on top as the page loads. Without the saved file it falls back to a
   plain 2x resize, and the caption says so.
   ===================================================================== */
{
  const demo = $('#demo'), dB = $('#demoBefore'), dA = $('#demoAfter');
  let touched = false;
  const set = v => { applySplit(demo, v); $('#demoDivider').setAttribute('aria-valuenow', Math.round(v * 100)); };
  wireDivider($('#demoDivider'), demo, set, () => { touched = true; });
  set(reduceMotion ? 0.5 : 0.985);
  (async () => {
    const src = await decode(await sampleFile()), F = SAMPLE_SCALE;
    dB.width = src.width; dB.height = src.height;
    dB.getContext('2d').drawImage(src, 0, 0);
    const ai = await sampleAI(src), up = ai || await lanczosUpscale(src, F, () => {});
    const p = autoParams(analyze(src), !!ai);
    const K = compile(effectiveParams(p, 'none', 100), { W: up.width, H: up.height, longEdge: Math.max(up.width, up.height), detail: ai ? 1 : 1.5, grain: 1.5, blur: F }, null, 1);
    const out = await processFull(up, K);
    dA.width = out.width; dA.height = out.height;
    dA.getContext('2d').drawImage(out, 0, 0);
    $('#demoCap').textContent = ai
      ? `Real result from this page: a ${src.width} × ${src.height} photo, blurred on purpose, after AI enhance at ${F}× (${out.width} × ${out.height} px). The AI step was run ahead of time, so there is no wait`
      : `Live demo. The page adjusted this blurred sample and resized it ${F}× just now. AI enhance does far more`;
    if (reduceMotion) return;
    const t0 = performance.now();
    const step = t => {                                       // the divider slides in once, revealing the result
      if (touched || !document.body.classList.contains('is-empty')) return;
      const k = clamp((t - t0 - 400) / 1500, 0, 1), e = 1 - Math.pow(1 - k, 3);
      set(0.985 + (0.5 - 0.985) * e);
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  })().catch(e => { console.error(e); set(0.5); });
  $('#btnSample').addEventListener('click', async () => {
    try {
      const file = await sampleFile(), src = await decode(file);
      addFiles([file], { scale: SAMPLE_SCALE, ai: await sampleAI(src), model: SAMPLE_MODEL });
    } catch (e) { console.error(e); toast('The sample photo could not be loaded. Check that the assets and js folders sit next to index.html', true); }
  });
}

setSplit(0.5);
syncLooks();
syncExport();

// handle for automated checks; harmless in normal use
window.__glint = { S, docs, PARAMS, DEFAULTS, LOOKS, compile, effectiveParams, processRegion, processFull, renderDoc, ctxFor, zipStore, crc32, addFiles, activate, setTab, recompile, renderNow, commit, syncAll, dragRect, turnGeom, analyze, autoParams, sampleFile, decode, aiOn, aiPlan, hdScale };
})();

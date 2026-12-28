// World 3D: every photo is placed at its real camera pose (Mapillary SfM) in one
// shared metric world. On-device AI depth is scaled to metres by fitting the road
// surface, turned into a world-space mesh, and one camera flies through it — so
// buildings, cars and poles stay put between photos instead of morphing.
import * as THREE from 'three';
import { hav, toFrame } from './geo.js';
import { TRAVEL, bodyMotion } from './travel.js';
import { makeProject, viewsFor, viewToCam, camToView, renderView, median3, sampleDisp, backgroundLayer, flattenThin } from './views.js';
import { offline } from './store.js';
import { ProxyWorld } from './proxy.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

const D2R = Math.PI / 180, MAX_RANGE = 150;
const sd = (a, b) => ((a - b) % 360 + 540) % 360 - 180;

/* ---------- camera models (OpenSfM / Mapillary conventions) ---------- */
function rotMat(rv) {                       // axis-angle → 3x3 world→camera (row-major)
  if (!rv) return null;
  const a = Math.hypot(rv[0], rv[1], rv[2]); if (!a) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const [x, y, z] = rv.map(v => v / a), c = Math.cos(a), s = Math.sin(a), C = 1 - c;
  return [c + x * x * C, x * y * C - z * s, x * z * C + y * s,
          y * x * C + z * s, c + y * y * C, y * z * C - x * s,
          z * x * C - y * s, z * y * C + x * s, c + z * z * C];
}
function rotFromHeading(h) {                // fallback when a photo has no SfM rotation
  const s = Math.sin(h * D2R), c = Math.cos(h * D2R);
  return [c, -s, 0, 0, 0, -1, s, c, 0];       // rows: right, down, forward (ENU world)
}
const camToWorld = (R, v) => [R[0] * v[0] + R[3] * v[1] + R[6] * v[2], R[1] * v[0] + R[4] * v[1] + R[7] * v[2], R[2] * v[0] + R[5] * v[1] + R[8] * v[2]];

// unit ray in camera coords (x right, y down, z forward) for normalised image coords u,v ∈ [0,1]
export function makeRay(f, aspect) {
  const type = f.camType, cp = f.cp || [];
  if (type === 'spherical' || type === 'equirectangular') {
    return (u, v) => { const lng = (u - 0.5) * 2 * Math.PI, lat = (0.5 - v) * Math.PI;
      return [Math.cos(lat) * Math.sin(lng), -Math.sin(lat), Math.cos(lat) * Math.cos(lng)]; };
  }
  const focal = cp[0] || 0.85, k1 = cp[1] || 0, k2 = cp[2] || 0;
  const wN = aspect >= 1 ? 1 : aspect, hN = aspect >= 1 ? 1 / aspect : 1;   // sfm coords are normalised by max(w,h)
  if (type === 'fisheye') {
    return (u, v) => { const x = (u - 0.5) * wN / focal, y = (v - 0.5) * hN / focal, td = Math.hypot(x, y);
      if (td < 1e-6) return [0, 0, 1];
      let th = td; for (let i = 0; i < 8; i++) th = td / (1 + k1 * th * th + k2 * th ** 4);
      const s = Math.sin(th) / td; return [x * s, y * s, Math.cos(th)]; };
  }
  return (u, v) => { const xd = (u - 0.5) * wN / focal, yd = (v - 0.5) * hN / focal, rd = Math.hypot(xd, yd);
    let r = rd; for (let i = 0; i < 8; i++) r = rd / (1 + k1 * r * r + k2 * r ** 4);
    const k = rd > 1e-6 ? r / rd : 1, x = xd * k, y = yd * k, n = Math.hypot(x, y, 1); return [x / n, y / n, 1 / n]; };
}

export class World3D {
  constructor({ canvas, msg, mly, onFrame, onStatus, onEnd, onNeedMore, mobile }) {
    Object.assign(this, { canvas, msgEl: msg, mly, onFrame, onStatus, onEnd, onNeedMore, mobile });
    this.ahead = mobile ? 4 : 6;            // photos built as 3D meshes on the GPU
    this.cacheM = offline.aheadM;            // metres of road kept downloaded + depth-processed ahead (200/400/800)
    this.data = new Map(); this.dataInflight = new Set(); this.cachedM = 0; this._askedMore = false;
    this.track = []; this.cur = 0; this.next = -1; this.t = 0;
    this.playing = false; this.speed = 30; this.dirLabel = '';
    this.yaw = 0; this.pitch = 0; this.aiOn = true; this.travel = TRAVEL.car;
    this.frames = new Map(); this.inflight = new Set(); this.depthWait = new Map(); this.reqId = 0;
    this.backend = 'loading'; this.lastMs = 0; this.running = false; this.origin = null;
    this.phase = 0; this.leanNow = 0; this.hView = null; this._prevView = null;

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: !mobile, stencil: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1));
    this.scene = new THREE.Scene();
    // holes (places no photo saw) fade sky → horizon haze → road grey instead of flashing bright blue
    const bg = document.createElement('canvas'); bg.width = 2; bg.height = 256;
    const bgc = bg.getContext('2d'), gr = bgc.createLinearGradient(0, 0, 0, 256);
    gr.addColorStop(0, '#8fb6dc'); gr.addColorStop(0.48, '#c3cdd4'); gr.addColorStop(0.56, '#7b8085'); gr.addColorStop(1, '#4b4f54');
    bgc.fillStyle = gr; bgc.fillRect(0, 0, 2, 256);
    this.scene.background = new THREE.CanvasTexture(bg); this.scene.background.colorSpace = THREE.SRGBColorSpace;
    this.scene.fog = new THREE.Fog(0xb8c4cd, 80, MAX_RANGE + 20);
    // near plane 1.2 m: never fly through stray geometry right at the lens
    this.cam = new THREE.PerspectiveCamera(70, 1, 1.2, 400); this.cam.up.set(0, 0, 1);

    this.depthNotes = []; this._startDepth();
    this.onStatus && this.onStatus('AI: downloading depth model…', false);
    // gap filling (MI-GAN inpainting), on by default where it is fast enough
    this.fillOn = true; this.fillBackend = 'loading'; this.fillWait = new Map(); this.fillId = 0;
    this.fillWorker = new Worker(new URL('./inpaint.worker.js', import.meta.url), { type: 'module' });
    this.fillWorker.onmessage = e => {
      const m = e.data;
      if (m.type === 'ready') { this.fillBackend = m.backend; if (m.backend !== 'webgpu' && this.mobile) this.fillOn = false; }   // CPU-only phones: too slow
      else if (m.type === 'failed') { this.fillBackend = 'off'; this.fillOn = false; }
      else if (m.type === 'inpaint') { const r = this.fillWait.get(m.id); this.fillWait.delete(m.id); if (m.ok) this.fillMs = m.ms; r && r(m.ok ? m : null); }
    };
    this.fillWorker.postMessage({ type: 'init' });
    this.proxy = new ProxyWorld(this.scene); this.repairOn = true; this.inspect = false;   // live repair from OpenStreetMap
    this._bindLook();
    this._ro = new ResizeObserver(() => this._resize()); this._ro.observe(canvas); this._resize();
  }

  /* ---------- AI depth worker ---------- */
  // DA3 is tried in its own worker; a WebGPU failure poisons that worker's GPU device,
  // so on failure the worker is replaced and DA2 loads in a clean one (remembered per device)
  _startDepth() {
    let noDA3 = false; try { noDA3 = localStorage.getItem('sd_da3') === 'bad'; } catch (e) {}
    this.worker = new Worker(new URL('./depth.worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = e => this._onWorker(e.data);
    this.worker.postMessage({ type: 'init', noDA3 });
  }
  _onWorker(m) {
    const st = (s, on) => this.onStatus && this.onStatus(s, on);
    if (m.type === 'note') {
      this.depthNotes.push(m.msg);
      if (/^DA3/.test(m.msg)) { try { localStorage.setItem('sd_da3', 'bad'); } catch (e) {} this.worker.terminate(); this._startDepth(); }
      return;
    }
    if (m.type === 'progress') st(m.pct >= 0.999 ? 'AI: preparing model (first run ~30 s)…' : `AI: downloading model ${Math.round(m.pct * 100)}%`, false);
    else if (m.type === 'ready') { this.backend = m.backend; st('3D world · ' + m.backend.replace('/', ' · '), true); }
    else if (m.type === 'failed') { this.backend = 'off'; this.aiOn = false; st('3D world · AI unavailable (flat model)', false); for (const r of this.depthWait.values()) r(null); this.depthWait.clear(); }
    else if (m.type === 'depth') {
      const r = this.depthWait.get(m.id); this.depthWait.delete(m.id);
      if (m.ok) { this.lastMs = m.ms; this.msEma = this.msEma ? this.msEma * 0.8 + m.ms * 0.2 : m.ms; this._status(); }
      r && r(m.ok ? m : null);
    }
  }
  _status() { this.onStatus && this.onStatus(`3D world · ${this.backend.replace('/', ' · ')} · ${Math.round(this.photoMs || this.lastMs)} ms/photo${this.fillOn && this.fillBackend !== 'loading' && this.fillBackend !== 'off' ? ' · gap fill' : ''} · cache ${Math.min(this.cacheM, Math.round(this.cachedM))}/${this.cacheM} m`, true); }
  _inpaint(rgba, mask, w, h) {
    if (!this.fillOn || this.fillBackend === 'off') return Promise.resolve(null);
    const id = ++this.fillId;
    return new Promise(res => {
      this.fillWait.set(id, res);
      setTimeout(() => { if (this.fillWait.has(id)) { this.fillWait.delete(id); res(null); } }, 20000);
      this.fillWorker.postMessage({ type: 'inpaint', id, w, h, rgba: rgba.buffer, mask: mask.buffer }, [rgba.buffer, mask.buffer]);
    });
  }
  setFill(on) { this.fillOn = on && this.fillBackend !== 'off'; }

  /* ---------- Mapillary SfM point clouds: real measured 3D points to anchor the AI depth ---------- */
  _cluster(c) {
    if (!c || !c.id || !c.url) return Promise.resolve(null);
    this.clusters = this.clusters || new Map();
    if (this.clusters.has(c.id)) { const v = this.clusters.get(c.id); this.clusters.delete(c.id); this.clusters.set(c.id, v); return v; }   // LRU
    const p = (async () => {
      try {
        const ctl = new AbortController(), tmo = setTimeout(() => ctl.abort(), 20000);
        const raw = await (await fetch(c.url, { signal: ctl.signal })).arrayBuffer(); clearTimeout(tmo);
        const txt = await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate'))).text();
        const j = JSON.parse(txt), rec = Array.isArray(j) ? j[0] : j;
        const ids = Object.keys(rec.points || {}), step = Math.max(1, Math.floor(ids.length / 60000));
        const pts = new Float32Array(Math.ceil(ids.length / step) * 3); let n = 0;
        for (let k = 0; k < ids.length; k += step) { const q = rec.points[ids[k]].coordinates; pts[n++] = q[0]; pts[n++] = q[1]; pts[n++] = q[2]; }
        const shots = {};
        const byTime = [];   // shots are keyed by legacy Mapillary keys, not v4 ids: match photos by capture time
        for (const [id, sh] of Object.entries(rec.shots || {})) { shots[id] = { R: rotMat(sh.rotation), t: sh.translation }; if (sh.capture_time) byTime.push([sh.capture_time * 1000, shots[id]]); }
        shots.__byTime = byTime;
        this.sfmClusters = (this.sfmClusters || 0) + 1;
        return { pts: pts.subarray(0, n), shots };
      } catch (e) { return null; }
    })();
    this.clusters.set(c.id, p);
    while (this.clusters.size > 4) this.clusters.delete(this.clusters.keys().next().value);
    return p;
  }
  // (disparity, true inverse depth) pairs for one view from SfM points seen by this photo
  _anchors(cl, shotId, v, disp, dw, dh, tMs) {
    let sh = cl && cl.shots[shotId];
    if (!sh && cl && tMs) { let best = 150; for (const [ts, s] of cl.shots.__byTime) { const d = Math.abs(ts - tMs); if (d < best) { best = d; sh = s; } } }
    if (!sh || !sh.R || !sh.t) return null;
    const R = sh.R, t = sh.t, P = cl.pts, tx = Math.tan(v.hf * D2R / 2), ty = Math.tan(v.vf * D2R / 2);
    // camera centre in cluster coords: C = -Rᵀt ; only consider points within 90 m
    const Cx = -(R[0] * t[0] + R[3] * t[1] + R[6] * t[2]), Cy = -(R[1] * t[0] + R[4] * t[1] + R[7] * t[2]), Cz = -(R[2] * t[0] + R[5] * t[1] + R[8] * t[2]);
    const out = []; const max = disp.BYTES_PER_ELEMENT === 2 ? 65535 : 255, vd = { disp, dw, dh };
    for (let k = 0; k < P.length; k += 3) {
      const dx = P[k] - Cx, dy = P[k + 1] - Cy, dz = P[k + 2] - Cz; if (dx * dx + dy * dy + dz * dz > 8100) continue;
      const xc = R[0] * dx + R[1] * dy + R[2] * dz, yc = R[3] * dx + R[4] * dy + R[5] * dz, zc = R[6] * dx + R[7] * dy + R[8] * dz;   // camera frame
      const [xv, yv, zv] = camToView(v, xc, yc, zc); if (zv < 1.5) continue;
      const px = xv / zv / (2 * tx) + 0.5, py = yv / zv / (2 * ty) + 0.5; if (px < 0.02 || px > 0.98 || py < 0.02 || py > 0.98) continue;
      out.push(sampleDisp(vd, px, py), 1 / zv);
      if (out.length >= 1200) break;
    }
    return out.length >= 24 ? new Float32Array(out) : null;
  }
  _depth(img) {
    if (!this.aiOn) return Promise.resolve(null);
    const id = ++this.reqId;
    return new Promise(res => {
      this.depthWait.set(id, res);
      setTimeout(() => { if (this.depthWait.has(id)) { this.depthWait.delete(id); this.timeouts = (this.timeouts || 0) + 1; res(null); } }, 6000);
      this.worker.postMessage({ type: 'depth', id, w: img.width, h: img.height, buf: img.data.buffer }, [img.data.buffer]);
    });
  }

  /* ---------- tracks (same interface as the 2.5D glide) ---------- */
  setTrack(track, label) {
    this.stop(); this._clearFrames(); this.data.clear(); this.cachedM = 0;
    this.track = track; this.cur = 0; this.next = -1; this.t = 0; this.dirLabel = label || '';
    this.yaw = 0; this.pitch = 0; this.hView = null; this.origin = null; this.proxy.clear(); this.proxy.origin = null;
    this._pump();
    this.resume();
  }
  async fromSequence(img, forward) {
    const ids = await this.mly.sequenceIds(img.sequenceId || img.seq);
    let i = ids.indexOf(img.id); if (i < 0) i = 0;
    this.setTrack((forward ? ids.slice(i) : ids.slice(0, i + 1).reverse()).map(id => ({ id })), 'sequence');
  }
  get current() { return this.track[this.cur]; }
  append(list) { const have = new Set(this.track.map(f => f.id)); this.track.push(...list.filter(f => !have.has(f.id))); this._pump(); }

  async _ensureMeta(from, to) {
    const need = [];
    for (let i = from; i < Math.min(this.track.length, to); i++) { const f = this.track[i]; if (!f.bad && (f.lat === undefined || (!f.url && !f.offline) || f.rot === undefined)) need.push(f.id); }
    if (!need.length) return;
    let byId;
    try { const recs = await this.mly.imagesById(need); byId = new Map(recs.map(r => [r.id, toFrame(r)])); }
    catch (e) {   // offline: use positions/poses saved with the photos
      const metas = await offline.metaFor(need); if (!metas.length) throw e;
      byId = new Map(metas.map(m => [m.id, { ...m, offline: true }]));
    }
    for (let i = from; i < Math.min(this.track.length, to); i++) {
      if (!need.includes(this.track[i].id)) continue;
      const f = byId.get(this.track[i].id);
      if (f) this.track[i] = { ...f, routeH: this.track[i].routeH }; else this.track[i].bad = true;
    }
  }
  _enu(f) {
    if (!this.origin) { this.origin = { lat: f.lat, lng: f.lng, k: Math.cos(f.lat * D2R) }; this.proxy.setOrigin(this.origin); }
    const o = this.origin;
    return [(f.lng - o.lng) * 111320 * o.k, (f.lat - o.lat) * 110574, this._camH(f)];
  }
  _camH(f) { return f.camType === 'spherical' ? 2.2 : 1.8; }      // typical mount heights (m)
  _spacing() {   // stable spacing: from speed, widened only if the AI can't keep up; 2 m steps so the plan doesn't thrash
    const mps = this.speed / 3.6, aiNeed = this.aiOn ? mps * ((this.photoMs || (this.msEma || 400) * 2) / 1000) * 1.2 : 0;
    return Math.min(40, Math.ceil(Math.max(4, mps * 0.45, aiNeed) / 2) * 2);
  }
  _plan() {   // photos to show next, spaced by distance, out to cacheM metres ahead
    const out = []; let j = this.cur, run = 0; const sp = this._spacing();
    while (run < this.cacheM && out.length < 48) {
      const a = this.track[j]; let k = j + 1;
      while (k < this.track.length && (this.track[k].bad || (this.track[k].lat !== undefined && hav(a, this.track[k]) < sp))) k++;
      if (k >= this.track.length || this.track[k].lat === undefined) break;
      run += hav(this.track[j], this.track[k]); out.push(k); j = k;
    }
    return out;
  }
  async _pump() {
    if (this._pumping) { this._again = true; return; }
    this._pumping = true;
    try {
      await this._ensureMeta(this.cur, this.cur + 80);
      const plan = this._plan();
      const want3d = [this.cur, ...plan.slice(0, this.ahead)];
      if (!(this.t > 0.3 && this.frames.has(this.next))) this.next = plan[0] ?? -1;
      if (this.next >= 0 && !want3d.includes(this.next)) want3d.push(this.next);
      const inPlan = new Set([this.cur, ...plan]);
      // 1) data cache: download + AI depth for everything within cacheM, nearest first
      for (const i of [this.cur, ...plan]) {
        if (this.dataInflight.size >= 3) break;
        if (!this.data.has(i) && !this.dataInflight.has(i)) this._fetchData(i);
      }
      // 2) GPU meshes for the nearest few, built from cached data
      for (const i of want3d) if (!this.frames.has(i) && !this.inflight.has(i) && this.data.has(i)) this._build(i);
      const behind = [...this.frames.keys()].filter(i => i < this.cur).sort((a, b) => b - a).slice(0, 2);
      for (const [i, fr] of this.frames) if (!want3d.includes(i) && !behind.includes(i)) { this._dispose(fr); this.frames.delete(i); }
      const lastPlan = plan.length ? plan[plan.length - 1] : this.cur;
      for (const i of [...this.data.keys()]) if (i < this.cur - 3 || i > lastPlan + 8) this.data.delete(i);   // keep everything inside the window
      // how far ahead is ready
      let m = 0, j = this.cur;
      for (const i of plan) { if (!this.data.has(i)) break; m += hav(this.track[j], this.track[i]); j = i; }
      this.cachedM = m; if (this.backend !== 'loading') this._status();
      // running out of road within the cache radius → ask for the next recorded stretch early
      // remaining road in the track; ask for more while there is still cacheM + 200 m left
      let restM = 0, pj = this.track[this.cur];
      for (let k = this.cur + 1; k < this.track.length; k++) { const q = this.track[k]; if (q.bad) continue; if (q.lat === undefined) { restM = 1e9; break; } restM += hav(pj, q); pj = q; }
      if (restM < this.cacheM + 400 && !this._askedMore && this.onNeedMore) {
        this._askedMore = true;
        Promise.resolve(this.onNeedMore()).catch(() => {}).finally(() => setTimeout(() => { this._askedMore = false; }, 1500));
      }
    } catch (e) { this.onStatus && this.onStatus('3D world: ' + e.message, false); }
    finally {
      this._pumping = false;
      if (this._again) { this._again = false; setTimeout(() => this._pump(), 0); }
    }
  }

  /* ---------- data cache: download + depth (no GPU) ---------- */
  async _fetchData(i) {
    const f = this.track[i]; if (!f) return;
    this.dataInflight.add(i);
    try {
      // 1) permanent storage: already processed on this device → no download, no AI
      const saved = offline.enabled ? await offline.get(f.id) : null;
      if (saved && saved.views.length) { if (this.track[i] === f) this.data.set(i, { blob: saved.blob, aspect: saved.aspect, views: saved.views, disk: true }); this.fromDisk = (this.fromDisk || 0) + 1; return; }
      if (!f.url) throw new Error('no url');
      // 2) download
      const ctl = new AbortController(), tmo = setTimeout(() => ctl.abort(), 12000);   // a stuck download must not block the cache
      const blob = await (await fetch(f.url, { signal: ctl.signal })).blob(); clearTimeout(tmo);
      const bmp = await createImageBitmap(blob);
      const pano = f.camType === 'spherical' || f.camType === 'equirectangular';
      const aspect = bmp.width / bmp.height;
      const clP = this._cluster(f.cluster);     // Mapillary SfM points for depth anchoring (shared by ~75 photos)
      // 3) AI depth on undistorted virtual views (4 for 360°, 1 for normal/fisheye photos)
      const views = [];
      if (this.aiOn) {
        const sw = Math.min(pano ? 1536 : 1024, bmp.width), sh = Math.round(sw / aspect);
        const sc = document.createElement('canvas'); sc.width = sw; sc.height = sh;
        const sg = sc.getContext('2d', { willReadFrequently: true }); sg.drawImage(bmp, 0, 0, sw, sh);
        const src = sg.getImageData(0, 0, sw, sh), project = makeProject(f, aspect), t0 = performance.now();
        for (const v of viewsFor(f, aspect, this.mobile ? 320 : 384)) {
          const img = renderView(src, v, project, pano), rgba = this.fillOn ? new Uint8ClampedArray(img.data) : null;
          const r = await this._depth(img);
          if (!r) continue;
          const vd = { ...v, disp: median3(r.bits === 16 ? new Uint16Array(r.buf) : new Uint8Array(r.buf), r.w, r.h), dw: r.w, dh: r.h };
          const anch = this._anchors(await clP, f.id, v, vd.disp, r.w, r.h, f.t); if (anch) { vd.anch = anch; this.anchoredViews = (this.anchoredViews || 0) + 1; }
          // gap filling: paint the background hidden behind nearby objects (people, poles, building edges)
          if (rgba && r.w === v.W && r.h === v.H && !(pano && v.yaw === 180)) {   // the backward view is rarely seen: skip its fill
            const bl = backgroundLayer(vd.disp, r.w, r.h);
            if (bl.count > r.w * r.h * 0.002) {
              const out = await this._inpaint(rgba, bl.mask, r.w, r.h);
              if (out) {
                const cc = document.createElement('canvas'); cc.width = r.w; cc.height = r.h;
                cc.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(out.buf), r.w, r.h), 0, 0);
                vd.bg = await new Promise(res => cc.toBlob(res, 'image/jpeg', 0.85));
              }
            }
          }
          views.push(vd);
        }
        // time per PHOTO (all its views) drives the spacing, not time per view
        const per = (performance.now() - t0) / Math.max(1, this.dataInflight.size);
        if (views.length) this.photoMs = this.photoMs ? this.photoMs * 0.8 + per * 0.2 : per;
      }
      bmp.close && bmp.close();
      if (this.track[i] === f) this.data.set(i, { blob, aspect, views });
      if (views.length) offline.put(f.id, { id: f.id, lat: f.lat, lng: f.lng, compass: f.compass, pano: f.pano, seq: f.seq, t: f.t, rot: f.rot, cp: f.cp, camType: f.camType }, blob, aspect, views);
    } catch (e) { f.bad = true; if (this.next === i) this.next = -1; }
    finally { this.dataInflight.delete(i); this._pump(); }
  }

  /* ---------- build one photo's world-space mesh ---------- */
  async _build(i) {
    const f = this.track[i], d = this.data.get(i); if (!f || !d) return;
    this.inflight.add(i);
    try {
      const bmp = await createImageBitmap(d.blob);
      const pano = f.camType === 'spherical' || f.camType === 'equirectangular';
      const c = document.createElement('canvas'); const maxW = pano ? 2048 : 1280, s = Math.min(1, maxW / bmp.width);
      c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close && bmp.close();
      const aspect = c.width / c.height;

      // flatten thin structures (branches, wires) onto their background before meshing
      const views = (d.views || []).map(v => (v.flat ? v : Object.assign(v, { disp: flattenThin(v.disp, v.dw, v.dh).disp, flat: true })));
      const R = rotMat(f.rot) || rotFromHeading(f.compass || 0);
      const C = this._enu(f), H = this._camH(f), ray = makeRay(f, aspect);

      // metric scale per view: road pixels must lie on the ground plane H m below the camera.
      // Depth Anything gives affine inverse depth → fit 1/Z = a·disp + b separately for each view.
      const fit = v => {
        const tx = Math.tan(v.hf * D2R / 2), ty = Math.tan(v.vf * D2R / 2), S = [];
        for (let j = 0; j < 16; j++) for (let k = 0; k < 24; k++) {
          const px = (k + 0.5) / 24, py = 0.55 + 0.45 * (j + 0.5) / 16;
          const xv = (px - 0.5) * 2 * tx, yv = (py - 0.5) * 2 * ty, n = Math.hypot(xv, yv, 1);
          const rc = viewToCam(v, xv / n, yv / n, 1 / n), rw = camToWorld(R, rc); if (rw[2] > -0.08) continue;
          const lam = H / -rw[2]; if (lam > 40 || lam < 3.5) continue;     // skip the carrier (car roof / rider) right below the lens
          S.push([sampleDisp(v, px, py), 1 / (lam / n)]);
        }
        // real measured points from Mapillary's reconstruction count double
        if (v.anch) for (let k = 0; k < v.anch.length; k += 2) { const pr = [v.anch[k], v.anch[k + 1]]; S.push(pr, pr); }
        let pts = S, best = null;
        for (let it = 0; it < 3 && pts.length >= 12; it++) {
          let sx = 0, sy = 0, sxx = 0, sxy = 0; const m = pts.length;
          for (const [x, y] of pts) { sx += x; sy += y; sxx += x * x; sxy += x * y; }
          const den = m * sxx - sx * sx; if (Math.abs(den) < 1e-9) break;
          const A = (m * sxy - sx * sy) / den, B = (sy - A * sx) / m; if (!(A > 0.02)) break;
          best = { a: A, b: Math.max(-0.5 * A, B) };      // the model's offset can be negative — don't clamp it to positive
          const res = pts.map(([x, y]) => Math.abs(best.a * x + best.b - y)), med = [...res].sort((p, q) => p - q)[res.length >> 1];
          pts = pts.filter((_, k) => res[k] <= 2.5 * med + 1e-4);
        }
        return best;
      };
      let fits = views.map(fit);
      // reject implausible fits (max range under ~8 m) and views that disagree with the others
      fits = fits.map(g => g && g.b < 0.12 ? g : null);
      const good = fits.filter(Boolean);
      const fallback = good.length ? { a: good.map(g => g.a).sort((p, q) => p - q)[good.length >> 1], b: good.map(g => g.b).sort((p, q) => p - q)[good.length >> 1] } : (this.lastAB || { a: 0.35, b: 1 / 60 });
      if (good.length >= 2) fits = fits.map(g => {
        if (!g) return null;
        for (const d of [0.25, 0.5, 0.8]) { const m = fallback.a * d + fallback.b, x = g.a * d + g.b; if (m > 0.005 && Math.abs(x - m) / m > 0.35) return null; }
        return g;
      });
      this.lastFits = fits.map(g => g ? { a: +g.a.toFixed(3), b: +g.b.toFixed(4) } : null);
      fits = fits.map(g => g || fallback); this.lastAB = fallback;
      const vt = views.map(v => [Math.tan(v.hf * D2R / 2), Math.tan(v.vf * D2R / 2)]);
      // range along a camera ray: blend every view that sees it, favouring view centres
      const rangeAt = (u, v, rc, rw) => {
        let sw = 0, si = 0;
        for (let k = 0; k < views.length; k++) {
          const w0 = camToView(views[k], rc[0], rc[1], rc[2]); if (w0[2] <= 0.05) continue;
          const px = (w0[0] / w0[2]) / (2 * vt[k][0]) + 0.5, py = (w0[1] / w0[2]) / (2 * vt[k][1]) + 0.5;
          if (px < 0 || px > 1 || py < 0 || py > 1) continue;
          const invZ = Math.max(1 / MAX_RANGE, fits[k].a * sampleDisp(views[k], px, py) + fits[k].b);
          const w = w0[2] ** 4 * Math.min(1, Math.min(px, 1 - px, py, 1 - py) * 6) + 1e-6;
          sw += w; si += w * invZ * w0[2];                     // 1/range = (1/Z)·cos
        }
        if (sw > 1e-5) return Math.min(MAX_RANGE, 1 / (si / sw));
        return rw[2] < -0.05 ? Math.min(MAX_RANGE, H / -rw[2]) : MAX_RANGE * 0.8;   // nadir → road, zenith → sky
      };

      // grid → world positions
      const GX = pano ? (this.mobile ? 160 : 224) : (this.mobile ? 112 : 144), GY = Math.round(GX / (pano ? 2 : aspect));
      const pos = new Float32Array((GX + 1) * (GY + 1) * 3), uv = new Float32Array((GX + 1) * (GY + 1) * 2), rng = new Float32Array((GX + 1) * (GY + 1));
      let p = 0;
      for (let y = 0; y <= GY; y++) for (let x = 0; x <= GX; x++, p++) {
        const u = x / GX, v = y / GY, rc = ray(u, v), rw = camToWorld(R, rc);
        let r = rangeAt(u, v, rc, rw);
        rng[p] = r;
        pos[p * 3] = C[0] + rw[0] * r; pos[p * 3 + 1] = C[1] + rw[1] * r; pos[p * 3 + 2] = C[2] + rw[2] * r;
        uv[p * 2] = u; uv[p * 2 + 1] = 1 - v;
      }
      // triangles, skipping "rubber sheets" across depth edges and the camera-car at the nadir
      const idx = [], idxFull = [];   // idxFull: no edge trimming (used when this is the main photo)
      // skip depth edges, and anything within 2 m of the lens (the capture rider/vehicle)
      // keep a triangle unless it's a stretched "rubber sheet": edge-on to the camera ray and not road-like
      const ok = (q) => {
        let mn = 1e9, mx = 0; for (const k of q) { mn = Math.min(mn, rng[k]); mx = Math.max(mx, rng[k]); }
        if (mn <= 2.0) return false;
        const [i0, i1, i2] = q, ax = pos[i1 * 3] - pos[i0 * 3], ay = pos[i1 * 3 + 1] - pos[i0 * 3 + 1], az = pos[i1 * 3 + 2] - pos[i0 * 3 + 2];
        const bx = pos[i2 * 3] - pos[i0 * 3], by = pos[i2 * 3 + 1] - pos[i0 * 3 + 1], bz = pos[i2 * 3 + 2] - pos[i0 * 3 + 2];
        let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx; const nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
        if (Math.abs(nz) > 0.85 && mx / mn < 3) return true;                 // road / ground: always keep (no holes)
        const cx = (pos[i0 * 3] + pos[i1 * 3] + pos[i2 * 3]) / 3 - C[0], cy = (pos[i0 * 3 + 1] + pos[i1 * 3 + 1] + pos[i2 * 3 + 1]) / 3 - C[1], cz = (pos[i0 * 3 + 2] + pos[i1 * 3 + 2] + pos[i2 * 3 + 2]) / 3 - C[2];
        const cl = Math.hypot(cx, cy, cz) || 1, facing = Math.abs((nx * cx + ny * cy + nz * cz) / cl);
        if (facing < 0.12) return false;                                      // edge-on → stretched across a depth jump
        return mx / mn < (mx > 60 ? 1.8 : 1.45);
      };
      // main photo: keep almost everything, drop only extreme stretches (edge-on AND a big depth jump)
      const okFull = (q) => {
        let mn = 1e9, mx = 0; for (const k of q) { mn = Math.min(mn, rng[k]); mx = Math.max(mx, rng[k]); }
        if (mn <= 2.0) return false; if (mx / mn < 2.2) return true;
        const [i0, i1, i2] = q, ax = pos[i1 * 3] - pos[i0 * 3], ay = pos[i1 * 3 + 1] - pos[i0 * 3 + 1], az = pos[i1 * 3 + 2] - pos[i0 * 3 + 2];
        const bx = pos[i2 * 3] - pos[i0 * 3], by = pos[i2 * 3 + 1] - pos[i0 * 3 + 1], bz = pos[i2 * 3 + 2] - pos[i0 * 3 + 2];
        let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx; const nl = Math.hypot(nx, ny, nz) || 1;
        const cx = (pos[i0 * 3] + pos[i1 * 3] + pos[i2 * 3]) / 3 - C[0], cy = (pos[i0 * 3 + 1] + pos[i1 * 3 + 1] + pos[i2 * 3 + 1]) / 3 - C[1], cz = (pos[i0 * 3 + 2] + pos[i1 * 3 + 2] + pos[i2 * 3 + 2]) / 3 - C[2];
        return Math.abs((nx * cx + ny * cy + nz * cz) / nl / (Math.hypot(cx, cy, cz) || 1)) > 0.035;
      };
      const idxIns = [];
      for (let y = 0; y < GY; y++) {
        if (pano && y / GY > 0.76) continue;          // 360° nadir = the camera carrier; neighbouring photos cover that road
        for (let x = 0; x < GX; x++) {
          const i0 = y * (GX + 1) + x, i1 = i0 + 1, i2 = i0 + GX + 1, i3 = i2 + 1;
          const nearQ = q => rng[q[0]] < 45 && rng[q[1]] < 45 && rng[q[2]] < 45;   // Inspect view: no far shells / sky rays
          if (ok([i0, i1, i2])) { idx.push(i0, i2, i1); if (nearQ([i0, i1, i2])) idxIns.push(i0, i2, i1); }
          if (ok([i1, i2, i3])) { idx.push(i1, i2, i3); if (nearQ([i1, i2, i3])) idxIns.push(i1, i2, i3); }
          if (okFull([i0, i1, i2])) idxFull.push(i0, i2, i1);
          if (okFull([i1, i2, i3])) idxFull.push(i1, i2, i3);
        }
      }
      const posA = new THREE.BufferAttribute(pos, 3), uvA = new THREE.BufferAttribute(uv, 2);
      const mk = ix => { const g = new THREE.BufferGeometry(); g.setAttribute('position', posA); g.setAttribute('uv', uvA);
        g.setIndex(ix.length > 65535 ? new THREE.Uint32BufferAttribute(ix, 1) : new THREE.Uint16BufferAttribute(ix, 1)); return g; };
      const geo = mk(idx), geoFull = mk(idxFull), geoIns = mk(idxIns);
      const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace; tex.minFilter = THREE.LinearFilter; tex.generateMipmaps = false;
      if (pano) { tex.wrapS = THREE.RepeatWrapping; }
      const mat = new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide, polygonOffset: true, fog: true });
      const mesh = new THREE.Mesh(geo, mat); mesh.frustumCulled = false;
      this.scene.add(mesh);
      // background layers (inpainted) — sit behind the main photo and show through where objects hide things
      const bgMeshes = [];
      for (let k = 0; k < views.length; k++) {
        const v = views[k]; if (!v.bg) continue;
        try {
          const bl = backgroundLayer(v.disp, v.dw, v.dh), bgd = { disp: bl.bg, dw: v.dw, dh: v.dh };
          const ib = await createImageBitmap(v.bg), cv = document.createElement('canvas'); cv.width = ib.width; cv.height = ib.height;
          cv.getContext('2d').drawImage(ib, 0, 0); ib.close && ib.close();
          const gx = this.mobile ? 64 : 96, gy = Math.max(8, Math.round(gx * v.dh / v.dw)), tx = vt[k][0], ty = vt[k][1];
          const P2 = new Float32Array((gx + 1) * (gy + 1) * 3), U2 = new Float32Array((gx + 1) * (gy + 1) * 2), fill = new Uint8Array((gx + 1) * (gy + 1));
          let q = 0;
          for (let yy = 0; yy <= gy; yy++) for (let xx = 0; xx <= gx; xx++, q++) {
            const px = xx / gx, py = yy / gy, xv = (px - 0.5) * 2 * tx, yv = (py - 0.5) * 2 * ty, n = Math.hypot(xv, yv, 1);
            const rc = viewToCam(v, xv / n, yv / n, 1 / n), rw = camToWorld(R, rc);
            const invZ = Math.max(1 / MAX_RANGE, fits[k].a * sampleDisp(bgd, px, py) + fits[k].b), range = Math.min(MAX_RANGE, n / invZ);
            P2[q * 3] = C[0] + rw[0] * range; P2[q * 3 + 1] = C[1] + rw[1] * range; P2[q * 3 + 2] = C[2] + rw[2] * range;
            U2[q * 2] = px; U2[q * 2 + 1] = 1 - py;
            const mx = Math.min(v.dw - 1, Math.round(px * (v.dw - 1))), my = Math.min(v.dh - 1, Math.round(py * (v.dh - 1)));
            fill[q] = bl.mask[my * v.dw + mx] === 0 ? 1 : 0;
          }
          const I2 = [];
          for (let yy = 0; yy < gy; yy++) for (let xx = 0; xx < gx; xx++) {
            const a0 = yy * (gx + 1) + xx, a1 = a0 + 1, a2 = a0 + gx + 1, a3 = a2 + 1;
            if (fill[a0] || fill[a1] || fill[a2] || fill[a3]) { I2.push(a0, a2, a1, a1, a2, a3); }
          }
          if (!I2.length) continue;
          const g2 = new THREE.BufferGeometry(); g2.setAttribute('position', new THREE.BufferAttribute(P2, 3)); g2.setAttribute('uv', new THREE.BufferAttribute(U2, 2));
          g2.setIndex(new THREE.Uint32BufferAttribute(I2, 1));
          const t2 = new THREE.CanvasTexture(cv); t2.colorSpace = THREE.SRGBColorSpace; t2.minFilter = THREE.LinearFilter; t2.generateMipmaps = false;
          const m2 = new THREE.MeshBasicMaterial({ map: t2, side: THREE.DoubleSide, fog: true, stencilWrite: true });
          const bm = new THREE.Mesh(g2, m2); bm.frustumCulled = false; bm.visible = false; this.scene.add(bm); bgMeshes.push(bm);
        } catch (e) {}
      }
      const fwd = camToWorld(R, [0, 0, 1]);
      this.frames.set(i, { i, f, mesh, mat, tex, C, pano, geoCut: geo, geoFull, geoIns, bgMeshes, R, camType: f.camType, cp: f.cp, aspect, head: (Math.atan2(fwd[0], fwd[1]) / D2R + 360) % 360, depth: views.length > 0 });
    } catch (e) { this.track[i].bad = true; if (this.next === i) this.next = -1; }
    finally { this.inflight.delete(i); }
  }
  _dispose(fr) { this.scene.remove(fr.mesh); fr.geoCut.dispose(); fr.geoFull.dispose(); fr.geoIns && fr.geoIns.dispose(); fr.mat.dispose(); fr.tex.dispose();
    for (const b of fr.bgMeshes || []) { this.scene.remove(b); b.geometry.dispose(); b.material.map.dispose(); b.material.dispose(); } }
  _clearFrames() { for (const f of this.frames.values()) this._dispose(f); this.frames.clear(); }

  /* ---------- control ---------- */
  play() { this.playing = true; }
  stop() { this.playing = false; }
  setSpeed(kmh) { this.speed = kmh; }
  setRepair(on) { this.repairOn = on; this.proxy.on = on; this.proxy.setVisible(on); }
  setInspect(on) {   // Blender-style orbit viewport over the rebuilt world
    this.inspect = on;
    if (on) {
      this.playing = false;
      if (!this.orbit) { this.orbit = new OrbitControls(this.cam, this.canvas); this.orbit.enableDamping = true; this.orbit.maxDistance = 400; }
      const P = this.cam.position.clone(), h = (this.hView || 0) * D2R;
      this.orbit.target.set(P.x + Math.sin(h) * 15, P.y + Math.cos(h) * 15, 0);
      this.cam.up.set(0, 0, 1); this.cam.position.set(P.x - Math.sin(h) * 30, P.y - Math.cos(h) * 30, 35); this.orbit.enabled = true; this.orbit.update();
    } else if (this.orbit) { this.orbit.enabled = false; this.hView = null; }
  }
  setTravel(key) { this.travel = TRAVEL[key] || TRAVEL.car; this._resize(); }
  look(dy, dp) { this.yaw = ((this.yaw + dy + 540) % 360) - 180; this.pitch = Math.max(-40, Math.min(40, this.pitch - dp)); }   // dp>0 = look down (same as glide)
  _bindLook() {
    let id = null, x = 0, y = 0, lastTap = 0; const el = this.canvas;
    el.addEventListener('pointerdown', e => { if (this.inspect) return; id = e.pointerId; x = e.clientX; y = e.clientY; el.setPointerCapture(id);
      const now = performance.now(); if (now - lastTap < 300) { this.yaw = 0; this.pitch = 0; } lastTap = now; });
    el.addEventListener('pointermove', e => { if (e.pointerId !== id) return; const k = 90 / el.clientWidth; this.look((e.clientX - x) * k, (e.clientY - y) * k); x = e.clientX; y = e.clientY; });
    el.addEventListener('pointerup', () => id = null); el.addEventListener('pointercancel', () => id = null);
  }
  _resize() {
    const w = this.canvas.clientWidth || 1, h = this.canvas.clientHeight || 1;
    this.renderer.setSize(w, h, false); this.cam.aspect = w / h;
    const hf = 75 * this.travel.cam.fov / 0.86;                       // horizontal field of view per travel mode
    this.cam.fov = Math.min(80, 2 * Math.atan(Math.tan(hf * D2R / 2) / this.cam.aspect) / D2R);
    this.cam.updateProjectionMatrix();
  }

  /* ---------- frame loop ---------- */
  _loop(now) {
    if (!this.running) return;
    const dt = Math.min(0.1, (now - this._last) / 1000); this._last = now;
    const A = this.frames.get(this.cur), B = this.next >= 0 ? this.frames.get(this.next) : null;
    let waiting = false;
    if (this.playing && A) {
      if (B) {
        const dist = Math.max(0.5, Math.hypot(B.C[0] - A.C[0], B.C[1] - A.C[1]));
        this.t += dt * (this.speed / 3.6) / dist; this._dist = dist; this._dur = dist / Math.max(0.3, this.speed / 3.6);
      } else {
        waiting = true; this.t = Math.min(0.5, this.t + dt * 0.05);
        if (this.next < 0 && !this.inflight.size && !this.dataInflight.size && !this._pumping) {
          if (!this._plan().length && this.cur >= this.track.length - 2) { this.playing = false; this.onEnd && this.onEnd(); } else this._pump();
        }
      }
      if (this.t >= 1 && B) { this.t -= 1; this.cur = this.next; this.next = -1; this.onFrame && this.onFrame(B.f, { dist: this._dist, dur: this._dur }); this._pump(); }
    } else if (!A) { waiting = true; if (!this.inflight.size && !this.dataInflight.size && !this._pumping) this._pump(); }
    this._msg(waiting && this.playing ? 'Building 3D…' : (!A ? 'Loading imagery…' : ''));

    if (A && this.inspect) {
      this.orbit.update();
      const ranked = [...this.frames.values()].sort((p, q) => Math.hypot(p.C[0] - this.orbit.target.x, p.C[1] - this.orbit.target.y) - Math.hypot(q.C[0] - this.orbit.target.x, q.C[1] - this.orbit.target.y));
      ranked.forEach((fr, k) => { fr.mesh.visible = true; fr.mesh.geometry = fr.geoIns || fr.geoCut; fr.mat.stencilWrite = false; for (const b of fr.bgMeshes || []) b.visible = false; fr.mesh.renderOrder = k; });
      if (this.repairOn) { this.proxy.ensure(A.f.lat, A.f.lng); this.proxy.paint(ranked[0]); this.proxy.setVisible(true); }
      this.renderer.render(this.scene, this.cam);
      requestAnimationFrame(t => this._loop(t)); return;
    }
    if (A) {
      // camera position: along the path between photo positions
      const P = B ? A.C.map((v, k) => v + (B.C[k] - v) * this.t) : A.C;
      const travelHead = B && Math.hypot(B.C[0] - A.C[0], B.C[1] - A.C[1]) > 0.5 ? (Math.atan2(B.C[0] - A.C[0], B.C[1] - A.C[1]) / D2R + 360) % 360 : (this.hView ?? A.head);
      if (this.hView == null) this.hView = A.pano ? travelHead : A.head;
      this.hView = (this.hView + sd(travelHead, this.hView) * Math.min(1, dt * 2) + 360) % 360;

      // body motion per travel mode
      const c = this.travel.cam, moving = this.playing && !waiting ? 1 : 0;
      const turn = this._prevView == null ? 0 : sd(this.hView, this._prevView) / Math.max(dt, 1e-3); this._prevView = this.hView;
      this.body = this.body || {};
      const bm = bodyMotion(this.body, this.travel, dt, moving, this.speed);
      this.leanNow += (Math.max(-9, Math.min(9, turn * c.lean)) * moving - this.leanNow) * Math.min(1, dt * 2.5);
      const bob = bm.y;

      const h = (this.hView + this.yaw) * D2R, pt = this.pitch * D2R;
      const dir = new THREE.Vector3(Math.sin(h) * Math.cos(pt), Math.cos(h) * Math.cos(pt), Math.sin(pt));
      const roll = (bm.roll - this.leanNow) * D2R;
      this.cam.up.set(Math.cos(h) * Math.sin(roll), -Math.sin(h) * Math.sin(roll), Math.cos(roll));
      const sx = Math.cos(h) * bm.x, sy = -Math.sin(h) * bm.x;          // sideways sway along the camera's right
      this.cam.position.set(P[0] + sx, P[1] + sy, P[2] + bob);
      this.cam.lookAt(P[0] + sx + dir.x * 50, P[1] + sy + dir.y * 50, P[2] + bob + dir.z * 50);   // gaze fixed far ahead = stabilised view

      // which photo textures win where they overlap: nearest photo the camera is heading towards
      const ranked = [...this.frames.values()].map(fr => {
        const dx = fr.C[0] - P[0], dy = fr.C[1] - P[1], d = Math.hypot(dx, dy);
        const ahead = (dx * dir.x + dy * dir.y) / (d || 1);
        return { fr, score: d + (ahead < -0.2 && d > 1.5 ? 6 : 0) + (fr.pano ? 0 : 2 * (1 - Math.max(0, Math.cos(sd(fr.head, this.hView + this.yaw) * D2R)))) * 4 };
      }).sort((p, q) => p.score - q.score);
      // only the few best photos are drawn: fewer misregistered layers, less clutter
      const maxShow = this.mobile ? 3 : 4;
      // the best photo always wins: it is drawn first and marks its pixels in the stencil buffer;
      // other photos may only fill pixels it left empty, so a neighbour's slightly-off geometry
      // (raised road slabs, shards) can never cover it
      ranked.forEach((r, k) => {
        const m = r.fr.mat; m.polygonOffset = false; m.stencilWrite = true; m.stencilFail = THREE.KeepStencilOp; m.stencilZFail = THREE.KeepStencilOp;
        if (k === 0) { m.stencilFunc = THREE.AlwaysStencilFunc; m.stencilRef = 1; m.stencilZPass = THREE.ReplaceStencilOp; }
        else { m.stencilFunc = THREE.EqualStencilFunc; m.stencilRef = 0; m.stencilZPass = THREE.KeepStencilOp; }
        r.fr.mesh.renderOrder = k;
        const hasBg = r.fr.bgMeshes && r.fr.bgMeshes.length > 0;
        // main photo: with a painted background layer, trim its stretched edges and let the background show;
        // without one, keep the whole surface (no holes)
        r.fr.mesh.geometry = k === 0 ? (hasBg ? r.fr.geoCut : r.fr.geoFull) : r.fr.geoCut;
        r.fr.mesh.visible = k < maxShow && r.score < 60;
        for (const b of r.fr.bgMeshes || []) {
          b.visible = k === 0; b.renderOrder = 0.5;
          const bm = b.material; bm.stencilFunc = THREE.EqualStencilFunc; bm.stencilRef = 0; bm.stencilZPass = THREE.IncrementStencilOp; bm.stencilFail = bm.stencilZFail = THREE.KeepStencilOp;
        }
      });
      // live repair: generated buildings + ground, painted from the best photo, fill what photos left empty
      if (this.repairOn) { this.proxy.ensure(A.f.lat, A.f.lng); this.proxy.paint(ranked[0] && ranked[0].fr); this.proxy.setVisible(true); } else this.proxy.setVisible(false);
      this.renderer.render(this.scene, this.cam);
    } else { this.renderer.render(this.scene, this.cam); }
    requestAnimationFrame(t => this._loop(t));
  }
  _msg(s) { if (this._lastMsg === s) return; this._lastMsg = s; this.msgEl.textContent = s; this.msgEl.style.display = s ? 'block' : 'none'; }
  debug() {
    return { cur: this.cur, next: this.next, t: +this.t.toFixed(2), track: this.track.length, plan: this._plan().length, spacing: this._spacing(),
      data: this.data.size, dataInflight: [...this.dataInflight], meshes: this.frames.size, building: [...this.inflight], depthQueue: this.depthWait.size,
      cachedM: Math.round(this.cachedM), cacheM: this.cacheM, osmBuildings: this.proxy.buildings, osmRoofs: this.proxy.roofs || 0, osmTiles: this.proxy.tiles.size, sfmClusters: this.sfmClusters || 0, anchoredViews: this.anchoredViews || 0, fill: this.fillOn ? this.fillBackend : 'off', fillMs: Math.round(this.fillMs || 0), bgLayers: [...this.frames.values()].reduce((n, f) => n + (f.bgMeshes ? f.bgMeshes.length : 0), 0), photoMs: Math.round(this.photoMs || 0), lastFits: this.lastFits, fromDisk: this.fromDisk || 0, msEma: Math.round(this.msEma || 0), timeouts: this.timeouts || 0, askedMore: this._askedMore, pumping: !!this._pumping };
  }
  pause() { this.running = false; this.playing = false; }
  resume() { if (!this.running) { this.running = true; this._last = performance.now(); requestAnimationFrame(t => this._loop(t)); } }
  dispose() { this.pause(); this._clearFrames(); this.worker.terminate(); this.fillWorker && this.fillWorker.terminate(); this._ro.disconnect(); this.renderer.dispose(); }
}

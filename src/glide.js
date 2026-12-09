// AI Drive: turns each street photo into a 3D surface using on-device depth,
// then glides a camera through it and blends into the next photo.
import * as THREE from 'three';
import { hav, brg, angDiff, toFrame } from './geo.js';
import { TRAVEL } from './travel.js';

const VS = /* glsl */`
uniform sampler2D depthMap; uniform float hasDepth, isPano, tanH, tanV, hfov, vfov, invNear, invFar;
varying vec2 vUv;
void main(){
  vUv = uv;
  float d = hasDepth > 0.5 ? texture2D(depthMap, vec2(uv.x, 1.0 - uv.y)).r : 0.25;
  float Z = 1.0 / mix(invFar, invNear, d);
  vec3 p;
  if (isPano > 0.5) {               // equirectangular strip: angles are linear in uv
    float th = (uv.x - 0.5) * hfov, ph = (uv.y - 0.5) * vfov;
    p = vec3(sin(th) * cos(ph), sin(ph), -cos(th) * cos(ph)) * Z;
  } else {                          // pinhole photo: tan mapping
    p = vec3((uv.x - 0.5) * 2.0 * tanH * Z, (uv.y - 0.5) * 2.0 * tanV * Z, -Z);
  }
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}`;
const FS = /* glsl */`
uniform sampler2D map; uniform float opacity; varying vec2 vUv;
void main(){ gl_FragColor = vec4(texture2D(map, vUv).rgb, opacity); }`;

const PHOTO_HFOV = 66, PANO_HFOV = 120, PANO_VFOV = 80;
const Z_NEAR = 3, Z_FAR = 70;
const sd = (a, b) => ((a - b) % 360 + 540) % 360 - 180;   // signed angle a-b in (-180,180]
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

export class AIDrive {
  constructor({ canvas, msg, mly, onFrame, onStatus, onEnd, mobile }) {
    Object.assign(this, { canvas, msgEl: msg, mly, onFrame, onStatus, onEnd });
    this.ahead = mobile ? 6 : 10;
    this.track = []; this.cur = 0; this.next = -1; this.t = 0;
    this.playing = false; this.speed = 30; this.dirLabel = '';
    this.yaw = 0; this.pitch = 0; this.aiOn = true;
    this.frames = new Map();          // index -> loaded frame {tex, dtex, ...}
    this.inflight = new Set(); this.depthWait = new Map(); this.reqId = 0;
    this.backend = 'loading'; this.lastMs = 0; this.running = false;
    this.travel = TRAVEL.car; this.phase = 0; this.leanNow = 0; this._prevView = null;

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1));
    this.renderer.autoClear = false;
    this.scene = new THREE.Scene();
    this.camA = new THREE.PerspectiveCamera(60, 1, 0.05, 500); this.camA.rotation.order = 'YXZ';
    this.camB = this.camA.clone(); this.camB.rotation.order = 'YXZ';
    this.geo = new THREE.PlaneGeometry(1, 1, mobile ? 128 : 192, mobile ? 96 : 144);
    this.blank = new THREE.DataTexture(new Uint8Array([64]), 1, 1, THREE.RedFormat); this.blank.needsUpdate = true;

    this.worker = new Worker(new URL('./depth.worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = e => this._onWorker(e.data);
    this.worker.postMessage({ type: 'init' });
    this.onStatus && this.onStatus('AI: downloading depth model…', false);

    this._bindLook();
    new ResizeObserver(() => this._resize()).observe(canvas);
    this._resize();
  }

  /* ---------- worker ---------- */
  _onWorker(m) {
    if (m.type === 'progress') this.onStatus && this.onStatus(m.pct >= 0.999 ? 'AI: preparing model (first run ~30 s)…' : `AI: downloading model ${Math.round(m.pct * 100)}%`, false);
    else if (m.type === 'ready') { this.backend = m.backend; this.onStatus && this.onStatus('AI: depth on ' + m.backend.replace('/', ' · '), true); }
    else if (m.type === 'failed') { this.backend = 'off'; this.aiOn = false; this.onStatus && this.onStatus('AI: unavailable — 2D glide', false); for (const r of this.depthWait.values()) r(null); this.depthWait.clear(); }
    else if (m.type === 'depth') {
      const r = this.depthWait.get(m.id); this.depthWait.delete(m.id);
      if (m.ok) { this.lastMs = m.ms; this.onStatus && this.onStatus(`AI: ${this.backend.replace('/', ' · ')} · ${Math.round(m.ms)} ms/frame`, true); }
      r && r(m.ok ? m : null);
    }
  }
  _depth(imageData) {
    if (!this.aiOn) return Promise.resolve(null);
    const id = ++this.reqId;
    return new Promise(res => {
      this.depthWait.set(id, res);
      setTimeout(() => { if (this.depthWait.has(id)) { this.depthWait.delete(id); res(null); } }, 15000);
      this.worker.postMessage({ type: 'depth', id, w: imageData.width, h: imageData.height, buf: imageData.data.buffer }, [imageData.data.buffer]);
    });
  }

  /* ---------- tracks ---------- */
  setTrack(track, label) {
    this.stop(); this._clearFrames();
    this.track = track; this.cur = 0; this.next = -1; this.t = 0; this.dirLabel = label || '';
    this.yaw = 0; this.pitch = 0; this.hView = null;
    this._pump();
    if (!this.running) { this.running = true; this._last = performance.now(); requestAnimationFrame(t => this._loop(t)); }
  }
  async fromSequence(img, forward) {
    const ids = await this.mly.sequenceIds(img.sequenceId || img.seq);
    let i = ids.indexOf(img.id); if (i < 0) i = 0;
    const list = forward ? ids.slice(i) : ids.slice(0, i + 1).reverse();
    this.setTrack(list.map(id => ({ id })), 'sequence');
  }
  get current() { return this.track[this.cur]; }
  append(list) { const have = new Set(this.track.map(f => f.id)); this.track.push(...list.filter(f => !have.has(f.id))); this._pump(); }

  /* ---------- loading ---------- */
  async _ensureMeta(from, to) {
    const need = [];
    for (let i = from; i < Math.min(this.track.length, to); i++) if (this.track[i].lat === undefined || !this.track[i].url) need.push(this.track[i].id);
    if (!need.length) return;
    const recs = await this.mly.imagesById(need);
    const byId = new Map(recs.map(r => [r.id, toFrame(r)]));
    for (let i = from; i < Math.min(this.track.length, to); i++) {
      const f = byId.get(this.track[i].id);
      if (f) this.track[i] = { ...f, routeH: this.track[i].routeH };
      else this.track[i].bad = true;           // no geometry / deleted image → skipped by _plan
    }
  }
  _spacing() { // metres between rendered frames: faster speed or slower AI → wider spacing
    const mps = this.speed / 3.6, aiS = this.aiOn ? Math.max(0.15, (this.lastMs || 400) / 1000) : 0.15;
    return Math.max(4, Math.min(40, mps * aiS * 1.4));
  }
  _plan() {   // indices to show next, spaced by distance
    const out = []; let j = this.cur; const sp = this._spacing();
    while (out.length < this.ahead) {
      const a = this.track[j]; let k = j + 1;
      while (k < this.track.length && (this.track[k].bad || (this.track[k].lat !== undefined && hav(a, this.track[k]) < sp))) k++;
      if (k >= this.track.length || this.track[k].lat === undefined) break;
      out.push(k); j = k;
    }
    return out;
  }
  async _pump() {
    if (this._pumping) return; this._pumping = true;
    try {
      await this._ensureMeta(this.cur, this.cur + 60);
      const want = [this.cur, ...this._plan()];
      // keep the frame we are already blending into; otherwise follow the latest plan
      if (!(this.t > 0.4 && this.frames.has(this.next))) this.next = want[1] ?? -1;
      if (this.next >= 0 && !want.includes(this.next)) want.push(this.next);
      for (const i of want) if (!this.frames.has(i) && !this.inflight.has(i)) this._load(i);
      for (const [i, f] of this.frames) if (i < this.cur - 1 || (!want.includes(i) && i !== this.cur)) { this._dispose(f); this.frames.delete(i); }
    } catch (e) { this.onStatus && this.onStatus('AI: ' + e.message, false); }
    finally { this._pumping = false; }
  }
  async _load(i) {
    const f = this.track[i]; if (!f || !f.url) return;
    this.inflight.add(i);
    try {
      const blob = await (await fetch(f.url)).blob();
      const bmp = await createImageBitmap(blob);
      // heading to look along: route direction, else direction of travel, else camera compass
      // look-ahead point ≥25 m along the track → stable heading despite GPS noise
      let nxt = null;
      for (let j = i + 1; j < Math.min(this.track.length, i + 40); j++) {
        const q = this.track[j]; if (q.lat === undefined) break; if (q.bad) continue;
        nxt = q; if (hav(f, q) >= 25) break;
      }
      let head = nxt && hav(f, nxt) > 3 ? brg(f, nxt) : (f.routeH ?? f.compass);
      if (!f.pano) head = f.compass;          // a normal photo can only look where it was taken
      const c = document.createElement('canvas'); const g = c.getContext('2d');
      let isPano = f.pano;
      if (isPano) {
        const W = bmp.width, H = bmp.height, cw = Math.round(W * PANO_HFOV / 360), ch = Math.round(H * PANO_VFOV / 180);
        c.width = Math.min(cw, 1400); c.height = Math.round(c.width * ch / cw);
        let x0 = Math.round(((0.5 + (head - f.compass) / 360) % 1 + 1) % 1 * W - cw / 2);
        x0 = ((x0 % W) + W) % W; const y0 = Math.round(H / 2 - ch / 2), sx = c.width / cw;
        g.drawImage(bmp, x0, y0, Math.min(cw, W - x0), ch, 0, 0, Math.min(cw, W - x0) * sx, c.height);
        if (x0 + cw > W) g.drawImage(bmp, 0, y0, x0 + cw - W, ch, (W - x0) * sx, 0, (x0 + cw - W) * sx, c.height);
      } else {
        const s = Math.min(1, 1280 / bmp.width); c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
        g.drawImage(bmp, 0, 0, c.width, c.height);
        // photo facing far off the travel direction (e.g. side camera) → not useful for driving
        if (angDiff(f.compass, head) > 70) isPano = false;
      }
      bmp.close && bmp.close();
      const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace; tex.minFilter = THREE.LinearFilter; tex.generateMipmaps = false;
      // depth input: small copy (~384 px wide)
      let dtex = null;
      if (this.aiOn) {
        const dw = 384, dh = Math.round(dw * c.height / c.width);
        const dc = document.createElement('canvas'); dc.width = dw; dc.height = dh;
        const dg = dc.getContext('2d'); dg.drawImage(c, 0, 0, dw, dh);
        const r = await this._depth(dg.getImageData(0, 0, dw, dh));
        if (r) {
          dtex = new THREE.DataTexture(new Uint8Array(r.buf), r.w, r.h, THREE.RedFormat, THREE.UnsignedByteType);
          dtex.minFilter = dtex.magFilter = THREE.LinearFilter; dtex.needsUpdate = true;
        }
      }
      const aspect = c.width / c.height;
      const hf = isPano ? PANO_HFOV : PHOTO_HFOV, vf = isPano ? PANO_VFOV : 2 * Math.atan(Math.tan(hf * Math.PI / 360) / aspect) * 180 / Math.PI;
      const mat = new THREE.ShaderMaterial({
        vertexShader: VS, fragmentShader: FS, transparent: true, depthWrite: true, side: THREE.DoubleSide,
        uniforms: {
          map: { value: tex }, depthMap: { value: dtex || this.blank }, hasDepth: { value: dtex ? 1 : 0 }, isPano: { value: isPano ? 1 : 0 },
          tanH: { value: Math.tan(hf * Math.PI / 360) }, tanV: { value: Math.tan(vf * Math.PI / 360) },
          hfov: { value: hf * Math.PI / 180 }, vfov: { value: vf * Math.PI / 180 },
          invNear: { value: 1 / Z_NEAR }, invFar: { value: 1 / Z_FAR }, opacity: { value: 1 },
        },
      });
      const mesh = new THREE.Mesh(this.geo, mat); mesh.frustumCulled = false; mesh.visible = false;
      this.scene.add(mesh);
      this.frames.set(i, { i, f, mesh, mat, tex, dtex, hf, vf, isPano, head });
    } catch (e) { /* skip bad frame */ this.track[i].bad = true; if (this.next === i) this.next = -1; }
    finally { this.inflight.delete(i); }
  }
  _dispose(fr) { this.scene.remove(fr.mesh); fr.mat.dispose(); fr.tex.dispose(); fr.dtex && fr.dtex.dispose(); }
  _clearFrames() { for (const f of this.frames.values()) this._dispose(f); this.frames.clear(); }

  /* ---------- control ---------- */
  play() { this.playing = true; }
  stop() { this.playing = false; }
  setSpeed(kmh) { this.speed = kmh; }
  setTravel(key) { this.travel = TRAVEL[key] || TRAVEL.car; }
  setAI(on) { this.aiOn = on && this.backend !== 'off'; }
  _bindLook() {
    let id = null, x = 0, y = 0, lastTap = 0;
    const el = this.canvas;
    el.addEventListener('pointerdown', e => { id = e.pointerId; x = e.clientX; y = e.clientY; el.setPointerCapture(id);
      const now = performance.now(); if (now - lastTap < 300) { this.yaw = 0; this.pitch = 0; } lastTap = now; });
    el.addEventListener('pointermove', e => { if (e.pointerId !== id) return;
      const k = 70 / el.clientWidth; this.look((e.clientX - x) * k, (e.clientY - y) * k); x = e.clientX; y = e.clientY; });
    el.addEventListener('pointerup', () => id = null); el.addEventListener('pointercancel', () => id = null);
  }
  look(dyawDeg, dpitchDeg) {
    const fr = this.frames.get(this.cur), lim = fr && fr.isPano ? 30 : 14;
    this.yaw = Math.max(-lim, Math.min(lim, this.yaw + dyawDeg));
    this.pitch = Math.max(-12, Math.min(12, this.pitch + dpitchDeg));
  }
  _resize() {
    const w = this.canvas.clientWidth || 1, h = this.canvas.clientHeight || 1;
    this.renderer.setSize(w, h, false); this.aspect = w / h;
  }
  _fit(cam, fr) {   // "cover" the screen with the photo, leaving room for looking around
    const k = this.travel.cam.fov, a = this.aspect, wantH = fr.isPano ? 90 * k : fr.hf * k;
    let v = 2 * Math.atan(Math.tan(wantH * Math.PI / 360) / a) * 180 / Math.PI;
    v = Math.min(v, fr.vf * Math.min(0.9, k));
    if (cam.fov !== v || cam.aspect !== a) { cam.fov = v; cam.aspect = a; cam.updateProjectionMatrix(); }
  }

  /* ---------- frame loop ---------- */
  _loop(now) {
    if (!this.running) return;
    const dt = Math.min(0.1, (now - this._last) / 1000); this._last = now;
    const A = this.frames.get(this.cur), B = this.next >= 0 ? this.frames.get(this.next) : null;
    let waiting = false;
    if (this.playing && A) {
      if (B) {
        const dist = Math.max(1, hav(A.f, B.f)), dur = Math.max(0.35, dist / Math.max(1, this.speed / 3.6));
        this.t += dt / dur;
        this._dist = dist; this._dur = dur;
      } else {
        waiting = true;
        this.t = Math.min(0.4, this.t + dt * 0.05);   // creep while the next frame is prepared
        if (this.next < 0 && !this.inflight.size && !this._pumping) {
          const more = this._plan(); if (!more.length && this.cur >= this.track.length - 2) { this.playing = false; this.onEnd && this.onEnd(); }
          else this._pump();
        }
      }
      if (this.t >= 1 && B) {
        this.t = 0; this.cur = this.next; this.next = -1;
        this.onFrame && this.onFrame(B.f, { dist: this._dist, dur: this._dur });
        this._pump();
      }
    } else if (!A) { waiting = true; if (!this.inflight.size && !this._pumping) this._pump(); }
    this._msg(waiting && this.playing ? (this.aiOn ? 'Preparing AI depth…' : 'Loading…') : (!A ? 'Loading imagery…' : ''));

    // draw
    const r = this.renderer; r.setClearColor(0x000000, 1); r.clear();
    for (const f of this.frames.values()) f.mesh.visible = false;
    const pitch = -this.pitch * Math.PI / 180;
    if (A) {
      // one world heading for both photos, eased toward the direction of travel
      const target = B ? A.head + sd(B.head, A.head) * smooth(0.2, 1, this.t) : A.head;
      if (this.hView === null || this.hView === undefined) this.hView = A.head;
      this.hView = (this.hView + sd(target, this.hView) * Math.min(1, dt * 3) + 360) % 360;
      // body motion for the travel mode: walking bob/sway, bike lean into turns, car road buzz
      const c = this.travel.cam, moving = this.playing && !waiting ? 1 : 0;
      const turnRate = this._prevView == null ? 0 : sd(this.hView, this._prevView) / Math.max(dt, 1e-3);
      this._prevView = this.hView;
      this.phase += dt * c.bobHz * 2 * Math.PI * moving * Math.min(1.6, Math.max(0.6, this.speed / (this.travel === TRAVEL.walk ? 5 : 18)));
      const leanTarget = Math.max(-9, Math.min(9, turnRate * c.lean * Math.min(1, this.speed / 15))) * moving;
      this.leanNow += (leanTarget - this.leanNow) * Math.min(1, dt * 2.5);
      const bobY = c.bob * Math.abs(Math.sin(this.phase)) * moving + (Math.random() - 0.5) * c.shake * moving;
      const roll = (c.roll * Math.sin(this.phase) * moving - this.leanNow) * Math.PI / 180;
      const camYaw = fr => { const lim = fr.isPano ? 35 : 12; return -Math.max(-lim, Math.min(lim, sd(this.hView, fr.head) + this.yaw)) * Math.PI / 180; };
      const travel = Math.min(2.2, Math.max(0.6, (this._dist || 8) * 0.22));
      const e = this.t;
      this._fit(this.camA, A);
      this.camA.position.set(0, bobY, -travel * e); this.camA.rotation.set(pitch, camYaw(A), roll);
      A.mesh.visible = true; A.mat.uniforms.opacity.value = 1;
      r.render(this.scene, this.camA); A.mesh.visible = false;
      const fade = B ? smooth(A.mat.uniforms.hasDepth.value ? 0.62 : 0.45, 1.0, e) : 0;   // short blend = less ghosting
      if (B && fade > 0) {
        r.clearDepth();
        this._fit(this.camB, B);
        this.camB.position.set(0, bobY, travel * 0.6 * (1 - e)); this.camB.rotation.set(pitch, camYaw(B), roll);
        B.mesh.visible = true; B.mat.uniforms.opacity.value = fade;
        r.render(this.scene, this.camB); B.mesh.visible = false;
      }
    }
    requestAnimationFrame(t => this._loop(t));
  }
  _msg(s) { if (this._lastMsg === s) return; this._lastMsg = s; this.msgEl.textContent = s; this.msgEl.style.display = s ? 'block' : 'none'; }
  pause() { this.running = false; this.playing = false; }
  dispose() { this.pause(); this._clearFrames(); this.worker.terminate(); this.renderer.dispose(); }
  resume() { if (!this.running) { this.running = true; this._last = performance.now(); requestAnimationFrame(t => this._loop(t)); } }
}

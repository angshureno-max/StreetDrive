// Live repair: procedural 3D buildings + ground from OpenStreetMap, textured on the fly by
// projecting the current street photo onto them. They are drawn only where the photo-based 3D
// has nothing (stencil = 0), so they fill holes without covering real imagery.
import * as THREE from 'three';
import { offline } from './store.js';

const TILE = 0.004;                     // ~300–450 m tiles
const OVERPASS = 'https://overpass-api.de/api/interpreter';

const VS = /* glsl */`
varying vec3 vW; varying vec3 vN;
void main(){ vW = position; vN = normal; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const FS = /* glsl */`
uniform sampler2D map; uniform mat3 R; uniform vec3 C; uniform float camType, focal, wN, hN, valid;
varying vec3 vW; varying vec3 vN;
const float PI = 3.14159265;
void main(){
  vec3 d = R * (vW - C);                       // world → camera (x right, y down, z forward)
  vec2 uv = vec2(-1.0); bool ok = valid > 0.5;
  if (camType > 1.5) {                         // 360° equirectangular
    float lng = atan(d.x, d.z), lat = asin(clamp(-d.y / length(d), -1.0, 1.0));
    uv = vec2(lng / (2.0 * PI) + 0.5, 0.5 - lat / PI);
    if (uv.y > 0.86) ok = false;               // nadir = camera carrier
  } else if (camType > 0.5) {                  // fisheye
    float r = length(d.xy), th = atan(r, d.z); float s = r > 1e-5 ? th / r : 0.0;
    uv = vec2(0.5 + d.x * s * focal / wN, 0.5 + d.y * s * focal / hN); if (th > 1.4) ok = false;
  } else {                                     // normal photo
    if (d.z <= 0.05) ok = false; else uv = vec2(0.5 + d.x / d.z * focal / wN, 0.5 + d.y / d.z * focal / hN);
  }
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) ok = false;
  float shade = 0.62 + 0.25 * abs(normalize(vN).z) + 0.08 * normalize(vN).x;
  vec3 base = vec3(0.72, 0.69, 0.64) * shade;  // neutral facade where no photo covers it
  vec3 col = ok ? texture2D(map, vec2(uv.x, 1.0 - uv.y)).rgb : base;
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
}`;

export class ProxyWorld {
  constructor(scene) {
    this.scene = scene; this.group = new THREE.Group(); this.group.renderOrder = 100; scene.add(this.group);
    this.tiles = new Map(); this.origin = null; this.on = true; this.buildings = 0; this.busy = false;
    this.blank = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1); this.blank.needsUpdate = true;
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VS, fragmentShader: FS, side: THREE.DoubleSide,
      uniforms: { map: { value: this.blank }, R: { value: new THREE.Matrix3() }, C: { value: new THREE.Vector3() },
        camType: { value: 0 }, focal: { value: 0.85 }, wN: { value: 1 }, hN: { value: 0.75 }, valid: { value: 0 } },
      // only where photo 3D left a gap
      stencilWrite: true, stencilRef: 0, stencilFunc: THREE.EqualStencilFunc,
      stencilFail: THREE.KeepStencilOp, stencilZFail: THREE.KeepStencilOp, stencilZPass: THREE.KeepStencilOp,
    });
  }
  setOrigin(o) {
    if (this.origin && Math.abs(o.lat - this.origin.lat) < 1e-9 && Math.abs(o.lng - this.origin.lng) < 1e-9) return;
    this.clear(); this.origin = { lat: o.lat, lng: o.lng, k: Math.cos(o.lat * Math.PI / 180) };
  }
  clear() { for (const t of this.tiles.values()) if (t.mesh) { this.group.remove(t.mesh); t.mesh.geometry.dispose(); } this.tiles.clear(); this.buildings = 0; }
  enu(lat, lng) { const o = this.origin; return [(lng - o.lng) * 111320 * o.k, (lat - o.lat) * 110574]; }

  // make sure the 3×3 tiles around a point are loaded (from the device first, else OpenStreetMap)
  ensure(lat, lng) {
    if (!this.on || !this.origin || this.busy) return;
    const ti = Math.floor(lat / TILE), tj = Math.floor(lng / TILE);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
      const k = (ti + a) + ':' + (tj + b);
      if (!this.tiles.has(k)) { this.tiles.set(k, { loading: true }); this.busy = true; this._load(k, ti + a, tj + b).finally(() => { this.busy = false; }); return; }
    }
  }
  async _load(k, ti, tj) {
    try {
      let data = (await offline.getOsm(k))?.data;
      if (data && data.length && !('rs' in data[0])) data = null;   // saved before roof shapes: refresh once
      if (!data) {
        const s = ti * TILE, w = tj * TILE, n = s + TILE, e = w + TILE;
        const q = `[out:json][timeout:25];(way["building"](${s},${w},${n},${e}););out geom tags;`;
        const ctl = new AbortController(), tmo = setTimeout(() => ctl.abort(), 30000);
        const r = await fetch(OVERPASS, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctl.signal });
        clearTimeout(tmo);
        const j = await r.json();
        data = (j.elements || []).filter(x => x.geometry && x.geometry.length >= 4).map(x => ({
          g: x.geometry.map(p => [+p.lat.toFixed(7), +p.lon.toFixed(7)]),
          h: parseH(x.tags), m: parseFloat((x.tags || {}).min_height) || 0, ...roofOf(x.tags || {}),
        }));
        offline.putOsm(k, data);                       // kept forever for offline repair
      }
      this._build(k, data);
    } catch (e) { this.tiles.set(k, { failed: true, ts: Date.now() }); }
  }
  _build(k, data) {
    if (!this.origin) return;
    const pos = [], nor = [];
    const push = (a, b, c, n) => { pos.push(...a, ...b, ...c); nor.push(...n, ...n, ...n); };
    for (const bd of data) {
      let ring = bd.g.map(([la, lo]) => this.enu(la, lo)).slice(0, -1); const H = bd.h, M = bd.m;
      if (ring.length < 3) continue;
      if (area(ring) < 0) ring.reverse();               // counter-clockwise
      const roof = makeRoof(ring, H, bd.rs, bd.rh, bd.ro);
      ring = roof.ring;                                  // may contain ridge crossing points
      const n0 = ring.length;
      for (let i = 0; i < n0; i++) {                     // walls up to the roof line (gable ends follow the slope)
        const [x0, y0] = ring[i], [x1, y1] = ring[(i + 1) % n0]; const ln = Math.hypot(x1 - x0, y1 - y0) || 1, n = [(y1 - y0) / ln, -(x1 - x0) / ln, 0];
        const z0 = roof.eave(x0, y0), z1 = roof.eave(x1, y1);
        push([x0, y0, M], [x1, y1, M], [x1, y1, z1], n); push([x0, y0, M], [x1, y1, z1], [x0, y0, z0], n);
      }
      for (const t of roof.tris) push(t[0], t[1], t[2], triN(t));
      this.buildings++; if (roof.shaped) this.roofs = (this.roofs || 0) + 1;
    }
    // ground for this tile (fills road holes, e.g. under the camera)
    const [ti, tj] = k.split(':').map(Number), [gx0, gy0] = this.enu(ti * TILE, tj * TILE), [gx1, gy1] = this.enu((ti + 1) * TILE, (tj + 1) * TILE);
    push([gx0, gy0, -0.02], [gx1, gy0, -0.02], [gx1, gy1, -0.02], [0, 0, 1]); push([gx0, gy0, -0.02], [gx1, gy1, -0.02], [gx0, gy1, -0.02], [0, 0, 1]);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    const mesh = new THREE.Mesh(geo, this.mat); mesh.frustumCulled = false; mesh.renderOrder = 100;
    this.group.add(mesh); this.tiles.set(k, { mesh, n: data.length });
  }
  // project the current best photo onto the generated geometry
  paint(fr) {
    const u = this.mat.uniforms;
    if (!fr || !fr.R) { u.valid.value = 0; return; }
    const R = fr.R; u.R.value.set(R[0], R[1], R[2], R[3], R[4], R[5], R[6], R[7], R[8]);
    u.C.value.set(fr.C[0], fr.C[1], fr.C[2]); u.map.value = fr.tex;
    u.camType.value = fr.camType === 'spherical' || fr.camType === 'equirectangular' ? 2 : fr.camType === 'fisheye' ? 1 : 0;
    const cp = fr.cp || [], a = fr.aspect || 1.333; u.focal.value = cp[0] || 0.85; u.wN.value = a >= 1 ? 1 : a; u.hN.value = a >= 1 ? 1 / a : 1;
    u.valid.value = 1;
  }
  setVisible(v) { this.group.visible = v && this.on; }
}
function parseH(t = {}) {
  const h = parseFloat(t.height); if (h > 2) return h;
  const l = parseFloat(t['building:levels']); if (l > 0) return l * 3.2 + (parseFloat(t['roof:levels']) || 0) * 2.5 + 1;
  return t.building === 'house' || t.building === 'garage' ? 6 : 10;
}

/* ---------- roof shapes from OSM tags (roof:shape / roof:height / roof:levels / roof:orientation) ---------- */
const HOUSEY = new Set(['house', 'detached', 'semidetached_house', 'terrace', 'farm', 'bungalow', 'cabin', 'church', 'chapel', 'barn']);
function roofOf(t) {
  let rs = (t['roof:shape'] || '').toLowerCase();
  if (!rs && HOUSEY.has(t.building)) rs = 'gabled';            // untagged houses: pitched roof is the common case
  if (!['gabled', 'hipped', 'pyramidal', 'skillion', 'half-hipped', 'gambrel', 'mansard'].includes(rs)) rs = 'flat';
  if (rs === 'half-hipped' || rs === 'gambrel') rs = 'gabled'; if (rs === 'mansard') rs = 'hipped';
  const rh = parseFloat(t['roof:height']) || (parseFloat(t['roof:levels']) > 0 ? parseFloat(t['roof:levels']) * 2.5 : 0);
  return { rs, rh, ro: (t['roof:orientation'] || '').toLowerCase() === 'across' ? 'across' : 'along' };
}
const area = r => { let a = 0; for (let i = 0; i < r.length; i++) { const [x0, y0] = r[i], [x1, y1] = r[(i + 1) % r.length]; a += x0 * y1 - x1 * y0; } return a / 2; };
const triN = ([a, b, c]) => { const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, l = Math.hypot(nx, ny, nz) || 1; return [nx / l, ny / l, nz / l]; };
function triangulate(ring) {
  try { const c = ring.map(([x, y]) => new THREE.Vector2(x, y)); return THREE.ShapeUtils.triangulateShape(c, []).map(t => t.map(i => ring[i])); } catch (e) { return []; }
}
// clip a polygon to the half-plane s(p) >= 0 (s linear)
function clip(ring, s) {
  const out = [];
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length], sp = s(p), sq = s(q);
    if (sp >= 0) out.push(p);
    if ((sp >= 0) !== (sq >= 0)) { const t = sp / (sp - sq); out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]); }
  }
  return out;
}
function makeRoof(ring, H, rs, rh, ro) {
  const flat = { ring, shaped: false, eave: () => H, tris: triangulate(ring).map(t => t.map(([x, y]) => [x, y, H])) };
  if (rs === 'flat' || ring.length < 4 && rs !== 'pyramidal') return flat;
  // principal axes from the longest edge (OSM footprints are mostly rectangles)
  let best = 0, ax = 1, ay = 0;
  for (let i = 0; i < ring.length; i++) { const [x0, y0] = ring[i], [x1, y1] = ring[(i + 1) % ring.length], l = Math.hypot(x1 - x0, y1 - y0); if (l > best) { best = l; ax = (x1 - x0) / l; ay = (y1 - y0) / l; } }
  if (ro === 'across') [ax, ay] = [-ay, ax];
  const bx = -ay, by = ax;
  let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9;
  for (const [x, y] of ring) { const u = x * ax + y * ay, v = x * bx + y * by; u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
  const L = u1 - u0, W = v1 - v0; if (W < 2 || L < 2 || W > 40) return flat;      // tiny or huge (malls, sheds): keep flat
  const R = Math.min(rh || W * 0.45, H * 0.5, 9), base = H - R, vm = (v0 + v1) / 2, um = (u0 + u1) / 2;
  if (R < 0.8) return flat;
  const uv = ([x, y]) => [x * ax + y * ay, x * bx + y * by];
  if (rs === 'skillion') {                                        // single slope across the short side
    const z = (x, y) => base + R * (1 - (uv([x, y])[1] - v0) / W);
    return { ring, shaped: true, eave: z, tris: triangulate(ring).map(t => t.map(([x, y]) => [x, y, z(x, y)])) };
  }
  if (rs === 'gabled') {
    const z = (x, y) => base + R * (1 - Math.abs(uv([x, y])[1] - vm) / (W / 2));
    const side = (sg) => clip(ring, p => sg * (uv(p)[1] - vm));
    // ridge points inserted into the wall ring so gable ends reach the peak
    const r2 = []; for (let i = 0; i < ring.length; i++) { const p = ring[i], q = ring[(i + 1) % ring.length], sp = uv(p)[1] - vm, sq = uv(q)[1] - vm;
      r2.push(p); if (sp * sq < 0) { const t = sp / (sp - sq); r2.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]); } }
    const tris = [];
    for (const sg of [1, -1]) for (const t of triangulate(side(sg))) tris.push(t.map(([x, y]) => [x, y, z(x, y)]));
    return { ring: r2, shaped: true, eave: (x, y) => Math.min(z(x, y), H), tris };
  }
  // hipped / pyramidal: each wall edge slopes up to a ridge segment (a point for pyramidal or square plans)
  const half = rs === 'pyramidal' ? 0 : Math.max(0, (L - W) / 2);
  const ridge = (x, y) => { const [u] = uv([x, y]); const uu = Math.max(um - half, Math.min(um + half, u)); return [uu * ax + vm * bx, uu * ay + vm * by, H]; };
  const tris = [];
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length], P = [p[0], p[1], base], Q = [q[0], q[1], base], rp = ridge(...p), rq = ridge(...q);
    tris.push([P, Q, rq]); if (Math.hypot(rp[0] - rq[0], rp[1] - rq[1]) > 0.05) tris.push([P, rq, rp]);
  }
  return { ring, shaped: true, eave: () => base, tris };
}

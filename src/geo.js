// Geometry + free web APIs (Mapillary Graph, Nominatim, OSRM)
import { captureClass as captureClassOf } from './travel.js';
import { offline } from './store.js';
export const R2D = 180 / Math.PI, D2R = Math.PI / 180;

export function hav(a, b) {
  const R = 6371000, dLa = (b.lat - a.lat) * D2R, dLo = (b.lng - a.lng) * D2R;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * D2R) * Math.cos(b.lat * D2R) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
export function brg(a, b) {
  const y = Math.sin((b.lng - a.lng) * D2R) * Math.cos(b.lat * D2R);
  const x = Math.cos(a.lat * D2R) * Math.sin(b.lat * D2R) - Math.sin(a.lat * D2R) * Math.cos(b.lat * D2R) * Math.cos((b.lng - a.lng) * D2R);
  return (Math.atan2(y, x) * R2D + 360) % 360;
}
export const angDiff = (a, b) => Math.abs(((a - b) % 360 + 540) % 360 - 180);
export function bboxAround(p, meters) {
  const dLat = meters / 111320, dLng = meters / (111320 * Math.cos(p.lat * D2R));
  return [p.lng - dLng, p.lat - dLat, p.lng + dLng, p.lat + dLat];
}

/* ---------------- Mapillary Graph API ---------------- */
const G = 'https://graph.mapillary.com';
export const FRAME_FIELDS = 'id,computed_geometry,geometry,computed_compass_angle,compass_angle,is_pano,thumb_1024_url,thumb_2048_url,sequence,captured_at,computed_rotation,camera_parameters,camera_type,sfm_cluster';

export class Mly {
  static coolUntil = 0;
  constructor(token) { this.token = token; }
  async get(path, params) {
    const u = new URL(G + '/' + path);
    u.searchParams.set('access_token', this.token);
    for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
    // every API call: 15 s timeout, one retry, and a pause when Mapillary throttles us
    let r;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (Mly.coolUntil > Date.now()) await new Promise(res => setTimeout(res, Mly.coolUntil - Date.now()));
      const ctl = new AbortController(), tmo = setTimeout(() => ctl.abort(), 15000);
      try { r = await fetch(u, { signal: ctl.signal }); }
      catch (e) {
        clearTimeout(tmo);
        if (attempt === 0) { Mly.coolUntil = Date.now() + 3000; continue; }
        const err = new Error(e.name === 'AbortError' ? 'Mapillary is not responding (busy or rate-limited) — try again in a minute' : 'Network blocked: ' + e.message); err.net = true; throw err;
      }
      clearTimeout(tmo);
      if (r.status === 429 && attempt === 0) { Mly.coolUntil = Date.now() + 8000; continue; }
      break;
    }
    const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch (e) {}
    if (!r.ok) {
      const msg = (j && j.error && j.error.message) || ('HTTP ' + r.status);
      const err = new Error(msg); err.status = r.status;
      err.badToken = r.status === 401 || r.status === 403 || /token|oauth/i.test(msg);
      throw err;
    }
    return j || {};
  }
  async imagesInBbox(bbox, fields = 'id,geometry,is_pano,sequence', limit = 2000, extra = {}) {
    try { return (await this.get('images', { fields, bbox: bbox.map(v => v.toFixed(6)).join(','), limit, ...extra })).data || []; }
    catch (e) {   // no network: drive on photos saved on this device
      if (e.net) { const saved = await offline.inBbox(bbox); if (saved.length) return saved; }
      throw e;
    }
  }
  async imagesById(ids, fields = FRAME_FIELDS) {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) {
      const j = await this.get('images', { image_ids: ids.slice(i, i + 50).join(','), fields });
      out.push(...(j.data || []));
    }
    const byId = new Map(out.map(x => [x.id, x]));
    return ids.map(id => byId.get(id)).filter(Boolean);
  }
  async sequenceIds(seqId) {
    const j = await this.get('image_ids', { sequence_id: seqId });
    return (j.data || []).map(x => x.id);
  }
  // nearest image to a point, optionally preferring 360°
  async nearest(lat, lng, preferPano) {
    const passes = [];
    if (preferPano) for (const d of [0.0015, 0.004, 0.01, 0.02]) passes.push([d, true]);
    for (const d of [0.0015, 0.004, 0.01, 0.02, 0.04]) passes.push([d, false]);
    let lastErr = null;
    for (const [d, onlyPano] of passes) {
      let data;
      try { data = await this.imagesInBbox([lng - d, lat - d, lng + d, lat + d], 'id,geometry,is_pano', 50, onlyPano ? { is_pano: 'true' } : {}); }
      catch (e) { if (e.badToken || e.net) return { err: e.message, badToken: e.badToken }; lastErr = e.message; continue; }
      const list = data.filter(x => x.geometry && (!onlyPano || x.is_pano)).map(x => {
        const g = x.geometry.coordinates; return { id: x.id, pano: !!x.is_pano, dist: hav({ lat, lng }, { lat: g[1], lng: g[0] }) };
      });
      if (!list.length) continue;
      list.sort((a, b) => a.dist - b.dist);
      const pano = list.find(x => x.pano);
      const pick = (pano && (onlyPano || pano.dist < list[0].dist * 1.8 + 15)) ? pano : list[0];
      return { id: pick.id, pano: pick.pano };
    }
    return { err: lastErr ? 'Mapillary API error: ' + lastErr : 'No street imagery within ~4 km here. Try a nearby city or main road.' };
  }
}

// normalise a Graph API image record into a drive frame
export function toFrame(x) {
  const g = (x.computed_geometry || x.geometry || {}).coordinates;
  if (!g) return null;
  return {
    id: x.id, lat: g[1], lng: g[0], pano: !!x.is_pano,
    compass: x.computed_compass_angle ?? x.compass_angle ?? 0,
    url: x.is_pano ? (x.thumb_2048_url || x.thumb_1024_url) : (x.thumb_1024_url || x.thumb_2048_url),
    seq: x.sequence, t: x.captured_at,
    rot: x.computed_rotation || null, cp: x.camera_parameters || null, cluster: x.sfm_cluster || null, camType: x.camera_type || (x.is_pano ? 'spherical' : 'perspective'),
  };
}

/* ---------------- Geocoding (Nominatim) ---------------- */
export async function geocode(q) {
  const m = q.match(/^\s*(-?\d+(\.\d+)?)\s*[, ]\s*(-?\d+(\.\d+)?)\s*$/);
  if (m) return { lat: +m[1], lng: +m[3], name: q };
  try {
    const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(q));
    const j = await r.json(); if (j[0]) return { lat: +j[0].lat, lng: +j[0].lon, name: j[0].display_name };
  } catch (e) {}
  return null;
}

/* ---------------- Routing (free OSRM servers: foot / bike / car) ---------------- */
export async function route(a, b, profile = 'routed-car') {
  const q = `${a.lng},${a.lat};${b.lng},${b.lat}?overview=full&geometries=geojson`;
  let j;
  try { j = await (await fetch(`https://routing.openstreetmap.de/${profile}/route/v1/driving/${q}`)).json(); }
  catch (e) { j = null; }
  if ((!j || !j.routes) && profile === 'routed-car') j = await (await fetch(`https://router.project-osrm.org/route/v1/driving/${q}`)).json();
  if (!j.routes || !j.routes[0]) throw new Error(j.message || 'No route found');
  const rt = j.routes[0];
  return { pts: rt.geometry.coordinates.map(c => ({ lat: c[1], lng: c[0] })), dist: rt.distance, dur: rt.duration };
}

// resample a polyline every `step` metres, with bearing at each sample
export function resample(pts, step) {
  const out = []; let carry = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1], d = hav(a, b); if (d < 0.01) continue;
    const h = brg(a, b);
    let s = carry ? step - carry : 0;
    while (s <= d) { const f = s / d; out.push({ lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f, h }); s += step; }
    carry = d - (s - step);
  }
  const last = pts[pts.length - 1]; out.push({ ...last, h: out.length ? out[out.length - 1].h : 0 });
  return out;
}

/* Build a drive track along a route: for every sample, the best Mapillary image
   within `tol` m that faces along the route (or is 360°). */
export async function matchRoute(mly, rt, onProgress, mode = 'car') {
  const samples = resample(rt.pts, 12);
  const chunks = [];
  for (let i = 0; i < samples.length; i += 30) chunks.push(samples.slice(i, i + 31));
  const pool = new Map();
  let done = 0;
  const work = chunks.map(ch => async () => {
    let minLat = 90, minLng = 180, maxLat = -90, maxLng = -180;
    for (const p of ch) { minLat = Math.min(minLat, p.lat); maxLat = Math.max(maxLat, p.lat); minLng = Math.min(minLng, p.lng); maxLng = Math.max(maxLng, p.lng); }
    const pad = 0.0003;
    try {
      const data = await mly.imagesInBbox([minLng - pad, minLat - pad, maxLng + pad, maxLat + pad],
        'id,computed_geometry,geometry,computed_compass_angle,compass_angle,is_pano,captured_at,sequence', 2000);
      for (const x of data) { const f = toFrame(x); if (f) pool.set(f.id, f); }
    } catch (e) { if (e.badToken) throw e; }
    done++; onProgress && onProgress(done / chunks.length);
  });
  // 3 requests in flight
  let idx = 0;
  await Promise.all([0, 1, 2].map(async () => { while (idx < work.length) await work[idx++](); }));

  // how each sequence was captured (walking / cycling / driving), from its own speed
  const bySeq = new Map();
  for (const f of pool.values()) if (f.seq && f.t) (bySeq.get(f.seq) || bySeq.set(f.seq, []).get(f.seq)).push(f);
  const seqClass = new Map();
  for (const [sq, arr] of bySeq) {
    arr.sort((a, b) => a.t - b.t); const v = [];
    for (let i = 1; i < arr.length; i++) { const dt = (arr[i].t - arr[i - 1].t) / 1000, d = hav(arr[i], arr[i - 1]); if (dt > 0.2 && dt < 30 && d < 300) v.push(d / dt * 3.6); }
    if (v.length >= 2) { v.sort((a, b) => a - b); seqClass.set(sq, captureClassOf(v[v.length >> 1])); }
  }
  for (const f of pool.values()) f.cap = seqClass.get(f.seq) || null;

  // spatial hash for quick lookup
  const cell = 0.0004, grid = new Map();
  const key = (lat, lng) => Math.floor(lat / cell) + ':' + Math.floor(lng / cell);
  for (const f of pool.values()) { const k = key(f.lat, f.lng); (grid.get(k) || grid.set(k, []).get(k)).push(f); }
  const track = []; let matched = 0;
  for (const s of samples) {
    let best = null, bestScore = 1e9;
    const ci = Math.floor(s.lat / cell), cj = Math.floor(s.lng / cell);
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      for (const f of grid.get((ci + di) + ':' + (cj + dj)) || []) {
        const d = hav(s, f); if (d > 22) continue;
        const ad = f.pano ? 0 : angDiff(f.compass, s.h); if (ad > 55) continue;
        let score = d + ad * 0.3 - (f.pano ? 3 : 0);
        if (f.cap) score += f.cap === mode ? -6 : 8;       // prefer imagery captured the same way
        if (score < bestScore) { bestScore = score; best = f; }
      }
    }
    if (best) { matched++; if (!track.length || track[track.length - 1].id !== best.id) track.push({ ...best, routeH: s.h }); }
  }
  const same = track.filter(f => f.cap === mode).length;
  return { track, coverage: samples.length ? matched / samples.length : 0, samples: samples.length, sameMode: track.length ? same / track.length : 0 };
}

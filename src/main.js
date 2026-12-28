import 'mapillary-js/dist/mapillary.css';
import 'leaflet/dist/leaflet.css';
import './style.css';
import { Viewer, NavigationDirection as ND, TransitionMode } from 'mapillary-js';
import L from 'leaflet';
import { Capacitor } from '@capacitor/core';
import { KeepAwake } from '@capacitor-community/keep-awake';
import { Mly, hav, brg, bboxAround, geocode, route, matchRoute } from './geo.js';
import { AIDrive } from './glide.js';
import { World3D } from './world.js';
import { TRAVEL, captureClass, CAPTURE_LABEL } from './travel.js';
import { offline } from './store.js';

const $ = id => document.getElementById(id);
const store = { get: k => { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} } };
const MOBILE = matchMedia('(pointer:coarse)').matches || innerWidth < 700;
const NATIVE = Capacitor.isNativePlatform();

const CITIES = [
  ['Amsterdam canals', 52.3731, 4.8922], ['Paris, Champs-Élysées', 48.8698, 2.3076], ['Berlin Mitte', 52.52, 13.405],
  ['Copenhagen', 55.6761, 12.5683], ['Helsinki', 60.1699, 24.9384], ['Lisbon', 38.7139, -9.1394],
  ['San Francisco', 37.7793, -122.4193], ['New York, 5th Ave', 40.758, -73.9786], ['Bengaluru, MG Road', 12.9756, 77.605],
  ['Mumbai, Marine Drive', 18.9432, 72.8236], ['Guwahati', 26.1445, 91.7362], ['Singapore', 1.2903, 103.852],
  ['Sydney', -33.8688, 151.2093], ['Cape Town', -33.9249, 18.4241], ['Tokyo, Shibuya', 35.6595, 139.7005], ['Reykjavík', 64.1466, -21.9426],
];

let mly = null, viewer = null, ai = null, mode = 'explore';
let cur = null, isPano = false, lastPos = null, lastT = 0, kmh = 0, trail = [];
let auto = false, dirFwd = true, level = 4, busy = false;
let prefPano = store.get('sd_pano') !== '0';
let planned = null;            // { track, coverage, dist }
let classicTimer = null;
let render3d = store.get('sd_render') !== 'glide';
let fillOn = store.get('sd_fill') !== '0';
let travel = TRAVEL[store.get('sd_travel')] ? store.get('sd_travel') : 'car';
const T = () => TRAVEL[travel];
let prevCap = null;   // last frame seen, for capture-speed estimate

/* ---------------- UI helpers ---------------- */
let toastT;
function toast(msg, ms = 2400) { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), ms); }
function setAwake(on) { if (!NATIVE) return; (on ? KeepAwake.keepAwake() : KeepAwake.allowSleep()).catch(() => {}); }
const aiKmh = () => T().speeds[level - 1];
const speedVal = () => { const [a, b] = T().play; return a + (level - 1) / 9 * (b - a); };
function setLevel(l) {
  level = Math.max(1, Math.min(10, l)); $('spd').value = level;
  $('lvl').textContent = aiKmh() + ' km/h';
  if (ps) ps.setSpeed(speedVal()); if (ai) ai.setSpeed(aiKmh());
}

/* ---------------- Minimap ---------------- */
const map = L.map('map', { zoomControl: false, attributionControl: false }).setView([20, 0], 2);
let tiles = null;
function setTiles() { if (tiles) map.removeLayer(tiles); const t = T().tiles; tiles = L.tileLayer(t.url, { maxZoom: 19, subdomains: 'abc', attribution: t.attr }).addTo(map); }
L.control.attribution({ prefix: false, position: 'bottomleft' }).addTo(map);
setTiles();
const me = L.marker([0, 0], { icon: L.divIcon({ className: 'arrow', html: '<div></div>', iconSize: [22, 22] }) });
const path = L.polyline([], { color: '#ff6a1a', weight: 3, opacity: .8 }).addTo(map);
const routeLine = L.polyline([], { color: '#2fd27a', weight: 4, opacity: .7 }).addTo(map);
map.on('click', e => teleport(e.latlng.lat, e.latlng.lng));
function setHeadingArrow(b) { const el = me.getElement(); if (el) el.firstChild.style.transform = `rotate(${b}deg)`; }

/* ---------------- Shared position/HUD update ---------------- */
function onPosition(p, info) {
  const now = performance.now();
  if (lastPos && (auto || ai?.playing)) {
    const d = info?.dist ?? hav(lastPos, p), dt = info?.dur ?? (now - lastT) / 1000;
    if (dt > 0.05 && d < 300) { const v = d / dt * 3.6; kmh = kmh ? kmh * 0.6 + v * 0.4 : v; }
  }
  if (lastPos && hav(lastPos, p) > 2) setHeadingArrow(brg(lastPos, p));
  lastPos = p; lastT = now;
  me.setLatLng([p.lat, p.lng]); if (!map.hasLayer(me)) me.addTo(map);
  trail.push([p.lat, p.lng]); if (trail.length > 3000) trail.shift(); path.setLatLngs(trail);
  if (!map.getBounds().pad(-0.2).contains([p.lat, p.lng])) map.panTo([p.lat, p.lng], { animate: true });
  showCapture(p);
  const meta = $('meta');
  meta.textContent = `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}` + (p.t ? ' · ' + new Date(p.t).toLocaleDateString() : '');
}
setInterval(() => { const v = (auto || ai?.playing) ? String(Math.round(kmh)) : '0'; $('kmh').firstChild.nodeValue = v; const bc = document.getElementById('bikeCpu'); if (bc) bc.textContent = v; }, 250);
function setKind(pano) { const k = $('kind'); k.textContent = pano ? '360°' : 'Photo · front only'; k.classList.toggle('pano', pano); }


/* ---------- travel modes ---------- */
function showCapture(p) {
  const el = $('capt');
  if (prevCap && p.t && prevCap.t && p.seq && p.seq === prevCap.seq) {
    const dt = Math.abs(p.t - prevCap.t) / 1000, d = hav(prevCap, p);
    if (dt > 0.2 && dt < 30 && d < 300 && d > 0.5) {
      const c = captureClass(d / dt * 3.6);
      el.textContent = 'shot ' + CAPTURE_LABEL[c]; el.classList.toggle('match', c === travel);
    }
  } else if (!p.seq) { el.textContent = '—'; el.classList.remove('match'); }
  prevCap = p;
}
function setTravel(key) {
  if (!TRAVEL[key]) return;
  travel = key; store.set('sd_travel', key);
  document.body.classList.remove('t-walk', 't-bike', 't-car'); document.body.classList.add('t-' + key);
  document.documentElement.style.setProperty('--tc', T().color);
  document.querySelectorAll('#travelSeg button').forEach(b => b.classList.toggle('on', b.dataset.travel === key));
  path.setStyle({ color: T().color }); routeLine.setStyle({ color: T().color });
  setTiles(); ai && ai.setTravel(key); setLevel(level);
  if (planned && planned.travel !== key) { planned = null; routeLine.setLatLngs([]); $('rInfo').textContent = 'Travel mode changed: plan the route again.'; $('rAi').disabled = $('rClassic').disabled = true; }
  $('rTo').placeholder = 'To — ' + ({ walk: 'walking', bike: 'cycling', car: 'driving' })[key] + ' route, e.g. Shillong or lat, lng';
  $('rAi').textContent = T().label + ' (AI)'; $('rClassic').textContent = T().label + ' (classic)';
}

/* ================= EXPLORE MODE (MapillaryJS) ================= */
function makeViewer(id) {
  viewer = new Viewer({ accessToken: mly.token, container: 'mly', imageId: id,
    component: { cover: false, keyboard: false, sequence: false, zoom: false, bearing: false } });
  viewer.on('image', ev => onImage(ev.image));
  viewer.on('pov', async () => { try { setHeadingArrow((await viewer.getPointOfView()).bearing); } catch (e) {} });
  addEventListener('resize', () => viewer.resize());
}
function onImage(img) {
  cur = img; isPano = img.cameraType === 'spherical';
  if (mode !== 'explore') return;
  setKind(isPano);
  const p = { lat: img.lngLat.lat, lng: img.lngLat.lng, t: img.capturedAt, seq: img.sequenceId };
  if (auto && ps && ps.playing) hops = 0;
  onPosition(p); preload(p);
}
async function move(dirs) {
  if (!viewer || busy) return false; busy = true;
  try { for (const d of dirs) { try { await viewer.moveDir(d); return true; } catch (e) {} } return false; }
  finally { busy = false; }
}
const FWD = () => dirFwd ? [ND.Next, ND.StepForward] : [ND.Prev, ND.StepBackward];
const BWD = () => dirFwd ? [ND.Prev, ND.StepBackward] : [ND.Next, ND.StepForward];

async function teleport(lat, lng, label) {
  stopAll(); toast('Finding street imagery near ' + (label || lat.toFixed(4) + ', ' + lng.toFixed(4)) + ' …', 6000);
  const res = await mly.nearest(lat, lng, prefPano);
  if (res.err) { toast(res.err, 7000); if (res.badToken) $('tok').style.display = 'flex'; return; }
  if (prefPano && !res.pano) toast('No 360° imagery nearby — normal photos (front view only)', 3500);
  trail = []; path.setLatLngs([]); lastPos = null;
  if (!viewer) makeViewer(res.id); else viewer.moveTo(res.id).catch(() => {});
  map.setView([lat, lng], 16);
  if (mode === 'ai') setMode('explore');
}

/* ---- continuous player (MapillaryJS internal playService) ---- */
let ps = null, userStop = false, hops = 0;
function playSvc() {
  if (!ps && viewer && viewer._navigator && viewer._navigator.playService) {
    ps = viewer._navigator.playService; ps.playing$.subscribe(p => { if (!p) onPlayerStopped(); });
  }
  return ps;
}
function playNow() { const p = playSvc(); if (!p) return false; p.setDirection(dirFwd ? ND.Next : ND.Prev); p.setSpeed(speedVal()); p.play(); return true; }
async function onPlayerStopped() {
  if (!auto || userStop) return;
  if (hops < 4) { hops++; const ok = await move(dirFwd ? [ND.StepForward, ND.Next, ND.TurnLeft, ND.TurnRight] : [ND.StepBackward, ND.Prev]);
    if (ok && auto) { setTimeout(() => { if (auto && !userStop) playNow(); }, 250); return; } }
  stopAll(); toast('End of the road. Tap ⇄ to reverse, or try AI Drive / Route.', 4000);
}
async function withPause(dirs) {
  if (!auto) return move(dirs);
  userStop = true; if (ps && ps.playing) ps.stop();
  const ok = await move(dirs); userStop = false; hops = 0; if (auto) setTimeout(() => { if (auto) playNow(); }, 200); return ok;
}

/* ---- preload 500 m (explore mode) ---- */
// continuous: re-queried every ~80 m (or 25 s) while moving, centred ahead of the direction of travel
const PRE_R = 500, PRE_MAX = MOBILE ? 90 : 160, PRE_CONC = MOBILE ? 2 : 3, PRE_STEP = 80;
let preOn = store.get('sd_pre') !== '0', preCenter = null, preAt = 0, preBusy = false, preQ = [], preActive = 0, preOk = 0, preTotal = 0, preHere = null;
const preDone = new Map(), preGood = new Map();      // id -> position (attempted / loaded)
function updPre() {
  const el = $('pre'); if (!preOn) { el.textContent = 'Preload: off'; return; }
  // live count: loaded photos within 500 m of where you are now (rolls as you move)
  let near = 0; if (preHere) for (const q of preGood.values()) if (hav(preHere, q) <= PRE_R) near++;
  const want = near + preQ.length + preActive;
  el.textContent = `Preloaded ${near}/${want} · 500 m` + (preActive || preQ.length ? ' …' : '');
  const bar = document.createElement('i'); bar.style.width = Math.max(2, (want ? near / want : 0) * 60) + 'px'; el.appendChild(bar);
}
setInterval(() => { if (preOn && mode === 'explore' && lastPos) preload(lastPos); }, 5000);   // keeps going while held/driving
async function preload(p) {
  if (!preOn || !viewer || mode !== 'explore') return;
  preHere = p; updPre();
  if (preBusy) return;
  if (preCenter && hav(preCenter, p) < PRE_STEP && Date.now() - preAt < 25000) return;
  if (navigator.connection && navigator.connection.saveData) return;
  preBusy = true; preAt = Date.now();
  for (const [id, q] of preDone) if (hav(p, q) > PRE_R + 250) { preDone.delete(id); preGood.delete(id); }
  // look ahead: centre the query up to 200 m along the current heading
  let head0 = null; if (trail.length >= 3) { const a = trail[trail.length - 3], b = trail[trail.length - 1]; head0 = brg({ lat: a[0], lng: a[1] }, { lat: b[0], lng: b[1] }); }
  const moving = auto || held, aheadM = moving && head0 !== null ? 200 : 0, hr = (head0 || 0) * Math.PI / 180;
  const c = { lat: p.lat + aheadM * Math.cos(hr) / 111320, lng: p.lng + aheadM * Math.sin(hr) / (111320 * Math.cos(p.lat * Math.PI / 180)) };
  preCenter = p;
  try {
    const data = await mly.imagesInBbox(bboxAround(c, PRE_R));
    let head = null; if (trail.length >= 3) { const a = trail[trail.length - 3], b = trail[trail.length - 1]; head = brg({ lat: a[0], lng: a[1] }, { lat: b[0], lng: b[1] }); }
    const seq = cur && cur.sequenceId;
    preQ = data.filter(x => x.geometry).map(x => {
      const g = x.geometry.coordinates, q = { lat: g[1], lng: g[0] }, d = hav(p, q); let s = d;
      if (head !== null && d > 5) { const df = Math.abs(((brg(p, q) - head) % 360 + 540) % 360 - 180); s *= df < 60 ? .5 : df < 120 ? 1.4 : 2.5; }
      if (x.sequence === seq) s *= .4; if (prefPano && x.is_pano) s *= .8;
      return { id: x.id, q, d, s };
    }).filter(x => x.d <= PRE_R + aheadM && !preDone.has(x.id)).sort((a, b) => a.s - b.s).slice(0, Math.max(0, PRE_MAX - preActive));
  } catch (e) {} finally { preBusy = false; }
  updPre(); pump();
}
function pump() {
  const gs = viewer && viewer._navigator && viewer._navigator.graphService; if (!gs || !preOn || mode !== 'explore') return;
  while (preActive < PRE_CONC && preQ.length) {
    const it = preQ.shift(); if (preDone.has(it.id)) continue; preDone.set(it.id, it.q); preActive++;
    let fin = false; const done = ok => { if (fin) return; fin = true; clearTimeout(t); preActive--; if (ok) { preOk++; preGood.set(it.id, it.q); } updPre(); setTimeout(pump, 0); };
    const t = setTimeout(() => done(false), 20000);
    try { gs.cacheImage$(it.id).subscribe({ next: i => { if (i && i.assetsCached) done(true); }, error: () => done(false), complete: () => done(true) }); } catch (e) { done(false); }
  }
  updPre();
}

/* ================= AI DRIVE ================= */

/* ---------- free drive: path picked from all imagery within ~200 m ahead ---------- */
const sdeg = (a, b) => ((a - b) % 360 + 540) % 360 - 180;
let aiHead = 0, extending = null;
async function spatialPath(from, head, meters, exclude, onChunk) {
  const out = []; let p = { lat: from.lat, lng: from.lng }, h = head, run = 0, prevSeq = from.seq, sent = 0;
  const step = Math.max(5, Math.min(14, aiKmh() / 3.6 * 0.45));          // metres between picked photos
  let pool = [], poolC = null, poolFrom = null;
  const loadPool = async () => {
    const r = h * Math.PI / 180, k = Math.cos(p.lat * Math.PI / 180);
    poolFrom = { lat: p.lat, lng: p.lng };
    poolC = { lat: p.lat + Math.cos(r) * 80 / 110574, lng: p.lng + Math.sin(r) * 80 / (111320 * k) };
    const data = await mly.imagesInBbox(bboxAround(poolC, 100), 'id,geometry,computed_compass_angle,is_pano,sequence', 600);   // ~1 s query
    pool = data.filter(x => x.geometry).map(x => ({ id: x.id, lat: x.geometry.coordinates[1], lng: x.geometry.coordinates[0], compass: x.computed_compass_angle ?? 0, pano: !!x.is_pano, seq: x.sequence }));
  };
  await loadPool();
  while (run < meters) {
    if (hav(p, poolFrom) > 130) {                      // area search covers ~180 m ahead; refresh after 130 m
      if (onChunk && out.length > sent) { onChunk(out.slice(sent)); sent = out.length; }   // hand finished path to the 3D cache now
      await loadPool();
    }
    let best = null, bs = 1e9;
    for (const [lo, hi, tol] of [[0.6, 2.5, 30], [0.4, 5, 45], [0.3, 8, 60]]) {
      for (const q of pool) {
        if (exclude.has(q.id)) continue;
        const d = hav(p, q); if (d < step * lo || d > step * hi) continue;
        const bd = Math.abs(sdeg(brg(p, q), h)); if (bd > tol) continue;
        const cd = q.pano ? 0 : Math.abs(sdeg(q.compass, h)); if (cd > 55) continue;
        const sc = Math.abs(d - step) + bd * 0.3 + cd * 0.1 + (q.seq !== prevSeq ? 4 : 0) - (q.pano && prefPano ? 2 : 0) + (q.pano ? 0 : 0);
        if (sc < bs) { bs = sc; best = q; }
      }
      if (best) break;
    }
    if (!best) break;
    exclude.add(best.id); out.push(best); run += hav(p, best);
    h = (h + sdeg(brg(p, best), h) * 0.5 + 360) % 360; p = best; prevSeq = best.seq;
  }
  if (onChunk && out.length > sent) onChunk(out.slice(sent));
  return { list: out, head: h };
}
async function startFreeDrive(heading) {
  const start = { id: cur.id, lat: cur.lngLat.lat, lng: cur.lngLat.lng, seq: cur.sequenceId };
  const res = await spatialPath(start, heading, 320, new Set([cur.id]));
  aiHead = res.head;
  ai.setTrack([{ id: cur.id }, ...res.list], 'free');
  return res.list.length;
}
function extendFree() {
  if (extending) return extending;
  extending = (async () => {
    const known = ai.track.filter(x => x.lat !== undefined && !x.bad);
    const last = known[known.length - 1] || ai.track[ai.track.length - 1];
    if (!last || last.lat === undefined) return false;
    const res = await spatialPath(last, aiHead, 450, new Set(ai.track.map(x => x.id)), chunk => ai.append(chunk));
    if (!res.list.length) return false;
    aiHead = res.head; return true;
  })().finally(() => { extending = null; });
  return extending;
}

let aiHops = 0;
async function continueAI(fromEnd) {
  // fromEnd: extend from the far end of the current track (used by the 200 m look-ahead cache)
  let f = ai.current, head = null;
  if (fromEnd) {
    const known = ai.track.filter(x => x.lat !== undefined && !x.bad);
    f = known[known.length - 1];
    for (let k = known.length - 2; k >= 0 && head === null; k--) if (hav(known[k], f) > 4) head = brg(known[k], f);
  }
  if (!f || f.lat === undefined) return false;
  if (head === null) {
    head = f.compass || 0;
    if (trail.length >= 3) { const a = trail[trail.length - 3], b = trail[trail.length - 1]; if (hav({ lat: a[0], lng: a[1] }, { lat: b[0], lng: b[1] }) > 2) head = brg({ lat: a[0], lng: a[1] }, { lat: b[0], lng: b[1] }); }
  }
  const h = head * Math.PI / 180, k = Math.cos(f.lat * Math.PI / 180);
  const ahead = { lat: f.lat + Math.cos(h) * 25 / 110574, lng: f.lng + Math.sin(h) * 25 / (111320 * k) };
  const data = await mly.imagesInBbox(bboxAround(ahead, 35), 'id,geometry,computed_compass_angle,is_pano,sequence', 300);
  const have = new Set(ai.track.map(x => x.id));
  let best = null, bs = 1e9;
  for (const x of data) {
    if (!x.geometry || have.has(x.id) || x.sequence === f.seq) continue;
    const g = x.geometry.coordinates, q = { lat: g[1], lng: g[0] }, d = hav(ahead, q);
    const ad = x.is_pano ? 0 : Math.abs(((x.computed_compass_angle - head) % 360 + 540) % 360 - 180);
    if (ad > 60) continue;
    const sc = d + ad * 0.4 - (x.is_pano ? 4 : 0) + (hav(f, q) < 5 ? 15 : 0);
    if (sc < bs) { bs = sc; best = { ...x, q }; }
  }
  if (!best) return false;
  const ids = await mly.sequenceIds(best.sequence); const i = ids.indexOf(best.id); if (i < 0) return false;
  // pick the sequence direction that leads away from us along our heading
  const fwdIds = ids.slice(i), revIds = ids.slice(0, i + 1).reverse();
  let useFwd = true;
  const probe = await mly.imagesById([ids[Math.min(ids.length - 1, i + 3)], ids[Math.max(0, i - 3)]], 'id,geometry');
  if (probe.length === 2) {
    const pf = probe[0].geometry.coordinates, pr = probe[1].geometry.coordinates;
    const score = p => Math.abs(((brg(best.q, { lat: p[1], lng: p[0] }) - head) % 360 + 540) % 360 - 180);
    useFwd = score(pf) <= score(pr);
  }
  ai.append((useFwd ? fwdIds : revIds).map(id => ({ id })));
  if (!fromEnd) toast('Continuing on the next recorded stretch', 1800);
  return true;
}

function ensureAI() {
  if (ai) return ai;
  document.body.classList.toggle('world', render3d);
  const Renderer = render3d ? World3D : AIDrive;
  ai = new Renderer({
    canvas: $(render3d ? 'worldCanvas' : 'glideCanvas'), msg: $('glideMsg'), mly, mobile: MOBILE,
    onFrame: (f, info) => { setKind(f.pano); onPosition(f, info); aiHops = 0; },
    onNeedMore: () => !ai ? false : ai.dirLabel === 'free' ? extendFree() : ai.dirLabel !== 'route' ? continueAI(true) : false,
    onStatus: (s, on) => { const el = $('ai'); el.textContent = s; el.classList.toggle('on', on); },
    onEnd: async () => {
      // end of this recording: hop onto the next one heading the same way and keep going
      if (ai.dirLabel !== 'route' && aiHops < 5 && auto) {
        aiHops++;
        try { if (await (ai.dirLabel === 'free' ? extendFree() : continueAI())) { ai.play(); return; } } catch (e) {}
      }
      auto = false; ui(); setAwake(false); toast('End of available imagery on this road. Tap ⇄ or search somewhere new.', 3500);
    },
  });
  ai.setSpeed(aiKmh()); ai.setTravel(travel); if (ai.setFill) ai.setFill(fillOn); if (ai.setRepair) ai.setRepair(store.get('sd_repair') !== '0');
  return ai;
}
async function setMode(m) {
  if (m === mode) return;
  stopAll();
  if (m === 'ai') {
    if (!cur && !planned) { toast('Pick a place first'); return; }
    // read the explore view direction BEFORE hiding the viewer (a hidden viewer never answers)
    let povHead = cur ? (cur.computedCompassAngle ?? cur.compassAngle ?? 0) : 0;
    try { if (viewer) povHead = (await Promise.race([viewer.getPointOfView(), new Promise((_, j) => setTimeout(j, 500))])).bearing; } catch (e) {}
    mode = 'ai'; document.body.classList.add('ai'); preQ = []; ensureAI().resume();
    if (!ai.track.length || ai.dirLabel !== 'route') {
      try {
        let head = povHead;
        if (!dirFwd) head = (head + 180) % 360;
        const n = await startFreeDrive(head);
        if (!n) await ai.fromSequence({ id: cur.id, sequenceId: cur.sequenceId }, dirFwd);
      } catch (e) { toast('Could not load this road: ' + e.message, 4000); }
    }
    toast('AI Drive: drag to look · double-tap to re-centre', 3000);
  } else {
    mode = 'explore'; document.body.classList.remove('ai'); ai && ai.pause();
    // jump explore viewer to where the AI drive got to
    const f = ai && ai.current; if (f && f.id && viewer && (!cur || f.id !== cur.id)) viewer.moveTo(f.id).catch(() => {});
    viewer && viewer.resize();
  }
  document.querySelectorAll('#modeSeg button').forEach(b => b.classList.toggle('on', b.dataset.mode === mode));
  setLevel(level); ui();
}

/* ================= ROUTE A → B ================= */
async function planRoute() {
  const from = $('rFrom').value.trim(), to = $('rTo').value.trim();
  if (!to) { toast('Enter a destination'); return; }
  const info = $('rInfo'); info.textContent = 'Finding places…';
  $('rAi').disabled = $('rClassic').disabled = true;
  let A = null;
  if (from) A = await geocode(from); else if (lastPos) A = lastPos; else if (cur) A = { lat: cur.lngLat.lat, lng: cur.lngLat.lng };
  const B = await geocode(to);
  if (!A || !B) { info.textContent = 'Could not find ' + (!A ? 'start' : 'destination') + '.'; return; }
  try {
    info.textContent = 'Routing…';
    info.textContent = `Finding a ${({ walk: 'walking', bike: 'cycling', car: 'driving' })[travel]} route…`;
    const rt = await route(A, B, T().router);
    if (rt.dist > T().maxRouteKm * 1000) { info.textContent = `Route is ${(rt.dist / 1000).toFixed(0)} km — the ${T().label.toLowerCase()} limit is ${T().maxRouteKm} km. Pick a closer destination.`; return; }
    routeLine.setLatLngs(rt.pts.map(p => [p.lat, p.lng])); map.fitBounds(routeLine.getBounds(), { padding: [10, 10] });
    info.textContent = 'Matching street imagery along the route… 0%';
    const res = await matchRoute(mly, rt, f => { info.textContent = `Matching street imagery along the route… ${Math.round(f * 100)}%`; }, travel);
    planned = { ...res, dist: rt.dist, dur: rt.dur, travel };
    const cov = Math.round(res.coverage * 100);
    const mins = Math.round(rt.dur / 60), same = Math.round(res.sameMode * 100);
    info.textContent = `${T().label}: ${(rt.dist / 1000).toFixed(1)} km · ~${mins} min · ${res.track.length} photos · covers ${cov}% · ${same}% shot ${CAPTURE_LABEL[travel]}` + (cov < 50 ? ' (gaps skipped)' : '');
    $('rAi').disabled = $('rClassic').disabled = !res.track.length;
  } catch (e) { info.textContent = 'Route failed: ' + e.message; if (e.badToken) $('tok').style.display = 'flex'; }
}
async function driveRouteAI() {
  if (!planned) return; $('routePanel').classList.add('hide');
  if (mode !== 'ai') { mode = 'ai'; document.body.classList.add('ai'); document.querySelectorAll('#modeSeg button').forEach(b => b.classList.toggle('on', b.dataset.mode === 'ai')); }
  ensureAI().resume(); trail = []; path.setLatLngs([]); lastPos = null;
  ai.setTrack(planned.track.map(f => ({ ...f })), 'route'); setLevel(level);
  auto = true; ai.play(); setAwake(true); ui();
}
function driveRouteClassic() {
  if (!planned || !viewer) return; $('routePanel').classList.add('hide'); setMode('explore');
  const tr = planned.track; let i = 0; stopAll(); auto = true; ui(); setAwake(true);
  const step = async () => {
    if (!auto || i >= tr.length) { stopAll(); if (i >= tr.length) toast('Arrived.'); return; }
    try { await viewer.moveTo(tr[i].id); } catch (e) {}
    i++; classicTimer = setTimeout(step, Math.max(250, 2400 / level));
  };
  step();
}

/* ================= start/stop/ui ================= */
function startAuto() {
  if (mode === 'ai') { if (!ai || !ai.track.length) return; auto = true; ai.play(); }
  else { if (!viewer) return; auto = true; userStop = false; hops = 0; kmh = 0; viewer.setTransitionMode(TransitionMode.Default); if (!playNow()) toast('Player unavailable'); }
  lastT = performance.now(); setAwake(true); ui();
}
function stopAll() {
  auto = false; userStop = true; clearTimeout(classicTimer);
  if (ps && ps.playing) ps.stop(); if (ai) ai.stop(); kmh = 0; setAwake(false); ui();
}
function flipDir() {
  dirFwd = !dirFwd; ui(); toast('Direction: ' + (dirFwd ? 'forward' : 'reverse'));
  if (mode === 'ai' && ai && ai.dirLabel === 'free') {
    const f = ai.current; if (!f || f.lat === undefined) return;
    aiHead = (aiHead + 180) % 360;
    spatialPath(f, aiHead, 320, new Set([f.id])).then(res => { aiHead = res.head; ai.setTrack([{ ...f }, ...res.list], 'free'); if (auto) ai.play(); });
  }
  else if (mode === 'ai' && cur && ai && ai.dirLabel !== 'route') { const f = ai.current; ai.fromSequence({ id: f.id, sequenceId: f.seq || cur.sequenceId }, dirFwd).then(() => { if (auto) ai.play(); }); }
  else if (auto && ps && ps.playing) { userStop = true; ps.stop(); userStop = false; hops = 0; playNow(); }
}
function ui() {
  $('play').textContent = auto ? '❚❚' : '▶'; $('play').classList.toggle('on', auto);
  $('mode').textContent = (mode === 'ai' ? 'AI ' : '') + (auto ? 'DRIVING' : 'MANUAL'); $('mode').classList.toggle('auto', auto);
  $('rev').classList.toggle('on', !dirFwd);
  $('panoBtn').classList.toggle('on', prefPano); $('preBtn').classList.toggle('on', preOn);
}

/* ---------- hold-to-drive pedal ---------- */
let held = false;
const pedal = $('pedal');
pedal.addEventListener('pointerdown', e => { e.preventDefault(); if (auto) return; held = true; pedal.classList.add('on'); startAuto(); });
const release = () => { if (!held) return; held = false; pedal.classList.remove('on'); stopAll(); };
pedal.addEventListener('pointerup', release); pedal.addEventListener('pointercancel', release); pedal.addEventListener('pointerleave', release);

/* ---------- look (keys / mouse-look) ---------- */
const keys = new Set(); let povBusy = false, lastF = performance.now();
function loop(now) {
  const dt = Math.min(0.05, (now - lastF) / 1000); lastF = now;
  let yaw = 0, pit = 0;
  if (keys.has('a') || keys.has('arrowleft')) yaw -= 90 * dt; if (keys.has('d') || keys.has('arrowright')) yaw += 90 * dt;
  if (keys.has('arrowup')) pit -= 54 * dt; if (keys.has('arrowdown')) pit += 54 * dt;
  if (yaw || pit) {
    if (mode === 'ai' && ai) ai.look(yaw, pit);
    else if (viewer && !povBusy) {
      povBusy = true;
      viewer.getCenter().then(c => {
        const sx = isPano ? 1 / 360 : 1 / 80, sy = isPano ? 1 / 180 : 1 / 60;
        let x = c[0] + yaw * sx; const y = Math.max(.02, Math.min(.98, c[1] + pit * sy));
        x = isPano ? ((x % 1) + 1) % 1 : Math.max(0, Math.min(1, x)); viewer.setCenter([x, y]);
      }).catch(() => {}).finally(() => povBusy = false);
    }
  }
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT') return;
  const k = e.key.toLowerCase();
  if (['arrowleft', 'arrowright', 'arrowup', 'arrowdown', ' '].includes(k)) e.preventDefault();
  if (e.repeat) { keys.add(k); return; }
  keys.add(k);
  switch (k) {
    case 'w': if (auto) setLevel(level + 1); else if (mode === 'explore') move(FWD()); break;
    case 's': if (auto) setLevel(level - 1); else if (mode === 'explore') move(BWD()); break;
    case ' ': auto ? stopAll() : startAuto(); break;
    case 'r': flipDir(); break;
    case 'q': mode === 'explore' && withPause([ND.TurnLeft, ND.StepLeft]); break;
    case 'e': mode === 'explore' && withPause([ND.TurnRight, ND.StepRight]); break;
    case 'c': if (mode === 'ai' && ai) { ai.yaw = ai.pitch = 0; } else viewer && viewer.setCenter([.5, .5]); break;
    case 'i': setMode(mode === 'ai' ? 'explore' : 'ai'); break;
    case 'g': toggle3d(); break;
    case '1': setTravel('walk'); break;
    case '2': setTravel('bike'); break;
    case '3': setTravel('car'); break;
    case 'm': $('map').classList.toggle('hide'); break;
    case 'n': toggleMin(); break;
    case 'v': toggleClean(); break;
  }
});
document.addEventListener('keyup', e => keys.delete(e.key.toLowerCase()));
addEventListener('blur', () => keys.clear());

/* ---------- buttons ---------- */
function toggleMin() { const m = document.body.classList.toggle('min'); $('minBtn').textContent = m ? '+' : '–'; store.set('sd_min', m ? '1' : '0'); viewer && viewer.resize(); }
function toggleClean() { document.body.classList.toggle('clean'); viewer && viewer.resize(); }
$('minBtn').onclick = toggleMin; $('cleanBtn').onclick = toggleClean; $('restore').onclick = toggleClean;
$('play').onclick = () => auto ? stopAll() : startAuto();
$('fwd').onclick = () => move(FWD()); $('back').onclick = () => move(BWD());
$('rev').onclick = flipDir;
$('spd').oninput = e => setLevel(+e.target.value);
$('mapBtn').onclick = () => $('map').classList.toggle('hide');
$('r3dBtn').onclick = () => toggle3d();
$('fillBtn').onclick = () => {
  fillOn = !fillOn; store.set('sd_fill', fillOn ? '1' : '0'); $('fillBtn').classList.toggle('on', fillOn);
  if (ai && ai.setFill) ai.setFill(fillOn);
  toast(fillOn ? 'Gap filling on: hidden background is painted in (applies to newly processed photos)' : 'Gap filling off');
};
$('fillBtn').classList.toggle('on', fillOn);
let repairOn = store.get('sd_repair') !== '0', inspectOn = false;
$('repairBtn').classList.toggle('on', repairOn);
$('repairBtn').onclick = () => { repairOn = !repairOn; store.set('sd_repair', repairOn ? '1' : '0'); $('repairBtn').classList.toggle('on', repairOn); if (ai && ai.setRepair) ai.setRepair(repairOn);
  toast(repairOn ? 'Live repair on: missing buildings/ground generated from OpenStreetMap' : 'Live repair off'); };
$('inspBtn').onclick = () => { if (!ai || !ai.setInspect) return; inspectOn = !inspectOn; if (inspectOn) stopAll(); ai.setInspect(inspectOn); $('inspBtn').classList.toggle('on', inspectOn);
  toast(inspectOn ? 'Inspect: drag to orbit, pinch/scroll to zoom, right-drag to pan' : 'Back to driving view'); };
function toggle3d() {
  render3d = !render3d; store.set('sd_render', render3d ? 'world' : 'glide');
  $('r3dBtn').classList.toggle('on', render3d); $('r3dBtn').textContent = render3d ? '3D' : 'Glide';
  toast(render3d ? '3D world: objects stay in place' : '2.5D glide');
  if (!ai) return;
  const rest = ai.track.slice(ai.cur), label = ai.dirLabel, wasAuto = auto;
  ai.dispose(); ai = null;
  if (mode === 'ai') { ensureAI().resume(); if (rest.length) { ai.setTrack(rest, label); if (wasAuto) ai.play(); } }
}
/* ---------- offline storage panel ---------- */
async function refreshOffline() {
  $('offOn').checked = offline.enabled; $('offLim').value = String(offline.limitMB); $('offBtn').classList.toggle('on', offline.enabled);
  const u = await offline.usage();
  let quota = '';
  try { const e = await navigator.storage.estimate(); if (e.quota) quota = ` · device allows ~${(e.quota / 1073741824).toFixed(1)} GB`; } catch (e) {}
  const lim = offline.limitMB, prot = await offline.persisted();
  $('offUse').textContent = `Saved: ${u.n} photos · ${u.mb >= 1024 ? (u.mb / 1024).toFixed(2) + ' GB' : u.mb.toFixed(0) + ' MB'}${lim ? ' of ' + lim / 1024 + ' GB' : ' · kept forever'}${quota}${prot === true ? ' · protected from automatic clean-up' : prot === false ? ' · not yet protected by the system' : ''}`;
  $('offAhead').value = String(offline.aheadM);
  const w = $('offWarn'); if (offline.full) { w.textContent = 'This device is almost out of space: saving is paused (nothing was deleted). Delete an area below to resume.'; w.classList.remove('hide'); } else w.classList.add('hide');
  renderAreas();
}
const areaNames = (() => { try { return JSON.parse(localStorage.getItem('sd_areaNames') || '{}'); } catch (e) { return {}; } })();
let naming = false;
async function nameArea(a) {   // reverse geocode one area at a time (Nominatim fair use), remembered
  if (areaNames[a.k] || naming) return; naming = true;
  try { const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&zoom=16&lat=${a.lat}&lon=${a.lng}`); const j = await r.json();
    const ad = j.address || {}; areaNames[a.k] = [ad.road || ad.neighbourhood || ad.suburb, ad.city || ad.town || ad.village].filter(Boolean).join(', ') || a.k;
    try { localStorage.setItem('sd_areaNames', JSON.stringify(areaNames)); } catch (e) {}
  } catch (e) {} finally { naming = false; }
}
async function renderAreas() {
  const box = $('offAreas'), list = await offline.areas();
  box.textContent = '';
  for (const a of list.slice(0, 40)) {
    if (!areaNames[a.k]) nameArea(a);
    const row = document.createElement('div'); row.className = 'ar';
    const nm = document.createElement('span'); nm.textContent = areaNames[a.k] || `Area ${a.k}`;
    const sm = document.createElement('small'); sm.textContent = `${a.n} · ${a.mb.toFixed(0)} MB`;
    const go = document.createElement('button'); go.textContent = 'Go'; go.onclick = () => { $('offPanel').classList.add('hide'); teleport(a.lat, a.lng, nm.textContent); };
    const del = document.createElement('button'); del.textContent = 'Delete';
    del.onclick = async () => { if (!del.classList.contains('arm')) { del.classList.add('arm'); del.textContent = 'Sure?'; setTimeout(() => { del.classList.remove('arm'); del.textContent = 'Delete'; }, 3000); return; }
      await offline.deleteArea(a.k); toast('Deleted saved streets: ' + nm.textContent); refreshOffline(); };
    row.append(nm, sm, go, del); box.append(row);
  }
}
$('offBtn').onclick = () => { $('offPanel').classList.toggle('hide'); $('routePanel').classList.add('hide'); refreshOffline(); };
$('offClose').onclick = () => $('offPanel').classList.add('hide');
$('offOn').onchange = e => { offline.enabled = e.target.checked; refreshOffline(); toast(offline.enabled ? 'Saving 3D photos on this device' : 'Not saving new photos (saved ones are kept)'); };
$('offLim').onchange = e => { offline.limitMB = +e.target.value; offline.evict().then(refreshOffline); toast(+e.target.value ? 'Size cap set: oldest-used streets are removed above it' : 'Keeping saved streets forever'); };
$('offAhead').onchange = e => { offline.aheadM = +e.target.value; if (ai) ai.cacheM = offline.aheadM; toast('Look-ahead: ' + e.target.value + ' m'); };
offline.onFull = () => toast('Device almost full: saving paused (nothing deleted). See Offline.', 5000);
let clearArm = null;
$('offClear').onclick = async () => {
  const b = $('offClear');
  if (!clearArm) { b.classList.add('arm'); b.textContent = 'Tap again to delete ALL saved streets'; clearArm = setTimeout(() => { clearArm = null; b.classList.remove('arm'); b.textContent = 'Delete all saved streets'; }, 4000); return; }
  clearTimeout(clearArm); clearArm = null; b.classList.remove('arm'); b.textContent = 'Delete all saved streets';
  await offline.clear(); refreshOffline(); toast('All saved streets deleted');
};
setInterval(() => { if (!$('offPanel').classList.contains('hide')) refreshOffline(); }, 3000);
if (offline.enabled) offline.persist();
$('panoBtn').onclick = () => { prefPano = !prefPano; store.set('sd_pano', prefPano ? '1' : '0'); ui(); toast(prefPano ? 'Preferring 360° imagery' : 'Using any imagery'); };
$('preBtn').onclick = () => { preOn = !preOn; store.set('sd_pre', preOn ? '1' : '0'); ui(); if (!preOn) { preQ = []; updPre(); } else { preCenter = null; lastPos && preload(lastPos); } };
document.querySelectorAll('#modeSeg button').forEach(b => b.onclick = () => setMode(b.dataset.mode));
document.querySelectorAll('#travelSeg button').forEach(b => b.onclick = () => { setTravel(b.dataset.travel); toast(T().label + ' view'); });
$('routeBtn').onclick = () => { $('routePanel').classList.toggle('hide'); $('offPanel').classList.add('hide'); };
$('rpClose').onclick = () => $('routePanel').classList.add('hide');
$('rPlan').onclick = planRoute; $('rAi').onclick = driveRouteAI; $('rClassic').onclick = driveRouteClassic;
async function search() { const q = $('q').value.trim(); if (!q) return; $('q').blur(); const g = await geocode(q); if (!g) { toast('Place not found'); return; } teleport(g.lat, g.lng, q); }
$('go').onclick = search; $('q').addEventListener('keydown', e => { if (e.key === 'Enter') search(); });
$('rnd').onclick = () => { const c = CITIES[Math.floor(Math.random() * CITIES.length)]; $('q').value = c[0]; teleport(c[1], c[2], c[0]); };

/* ---------- token gate & start ---------- */
function begin(t) {
  mly = new Mly(t.trim()); store.set('sd_token', mly.token); $('tok').style.display = 'none';
  const c = CITIES[0]; $('q').value = c[0]; teleport(c[1], c[2], c[0]); setLevel(level);
}
$('tokGo').onclick = () => { const v = $('tokIn').value.trim(); if (!/^MLY\|/.test(v)) { toast('Token should start with MLY|'); return; } begin(v); };
{ const s = store.get('sd_token'); if (s) { $('tokIn').value = s; begin(s); } }
{ const sm = store.get('sd_min'); if (sm === '1' || (sm === null && MOBILE)) { document.body.classList.add('min'); $('minBtn').textContent = '+'; } }
document.addEventListener('visibilitychange', () => { if (document.hidden) stopAll(); });
setTravel(travel); setLevel(level); ui(); updPre(); refreshOffline();
window.__sd = { ai: () => ai && ai.debug ? ai.debug() : null, extending: () => !!extending };   // diagnostics
$('r3dBtn').classList.toggle('on', render3d); $('r3dBtn').textContent = render3d ? '3D' : 'Glide';
if (!NATIVE && 'serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('./sw.js').catch(() => {});

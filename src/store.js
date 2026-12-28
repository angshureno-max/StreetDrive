// Permanent on-device storage (IndexedDB) for processed 3D photos:
// image + AI depth views + position. Revisited streets load instantly and work offline.
const DB = 'streetdrive', VER = 2;
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('frames')) { const s = d.createObjectStore('frames', { keyPath: 'id' }); s.createIndex('ts', 'ts'); }
      if (!d.objectStoreNames.contains('osm')) d.createObjectStore('osm', { keyPath: 'k' });     // building/road data per tile, kept forever
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  return dbp;
}
const tx = async (mode, fn, store = 'frames') => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction(store, mode); const out = fn(t.objectStore(store)); t.oncomplete = () => res(out && out.result !== undefined ? out.result : out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); }); };

const ls = { get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch (e) { return d; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} } };

async function gz(u8) {
  if (typeof CompressionStream === 'undefined') return { z: false, b: u8 };
  const s = new Blob([u8]).stream().pipeThrough(new CompressionStream('gzip'));
  return { z: true, b: new Uint8Array(await new Response(s).arrayBuffer()) };
}
async function gunz(o) {
  if (!o.z) return o.b;
  const s = new Blob([o.b]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

export const offline = {
  get enabled() { return ls.get('sd_keep', '1') === '1'; },
  set enabled(v) { ls.set('sd_keep', v ? '1' : '0'); if (v) this.persist(); },
  get limitMB() { return +ls.get('sd_keepMB2', '0'); },          // 0 = keep forever (no automatic deletion)
  set limitMB(v) { ls.set('sd_keepMB2', String(v)); },
  get aheadM() { return +ls.get('sd_aheadM', String(matchMedia('(pointer:coarse)').matches ? 200 : 400)); },
  set aheadM(v) { ls.set('sd_aheadM', String(v)); },
  full: false,
  persist() { try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {} },

  async get(id) {
    try {
      const r = await tx('readonly', s => s.get(id)); if (!r) return null;
      const views = [];
      for (const v of r.views) { const u8 = await gunz(v.d); views.push({ ...v.p, disp: v.p.bits === 16 ? new Uint16Array(u8.buffer, u8.byteOffset, u8.byteLength >> 1) : u8 }); }
      tx('readwrite', s => { r.ts = Date.now(); s.put(r); }).catch(() => {});   // LRU touch
      return { meta: r.meta, blob: r.blob, aspect: r.aspect, views };
    } catch (e) { return null; }
  },
  async put(id, meta, blob, aspect, views) {
    if (!this.enabled || this.full) return;
    try {
      const vs = []; let bytes = blob.size;
      for (const v of views) { const { disp, _t, ...p } = v; p.bits = disp.BYTES_PER_ELEMENT * 8; const d = await gz(new Uint8Array(disp.buffer, disp.byteOffset, disp.byteLength)); bytes += d.b.byteLength; vs.push({ p, d }); }
      await tx('readwrite', s => s.put({ id, meta, blob, aspect, views: vs, bytes, ts: Date.now(), lat: meta.lat, lng: meta.lng }));
      this._since = (this._since || 0) + 1;
      if (this._since >= 25) { this._since = 0; this.evict(); this.checkQuota(); }
    } catch (e) { if (e && e.name === 'QuotaExceededError') { this.full = true; this.onFull && this.onFull(); } }
  },
  // smart cache: never delete silently; if the device itself is nearly full, stop saving and warn
  async checkQuota() {
    try { const e = await navigator.storage.estimate(); if (e.quota && e.usage / e.quota > 0.92) { this.full = true; this.onFull && this.onFull(); } else this.full = false; } catch (e) {}
  },
  async persisted() { try { return await navigator.storage.persisted(); } catch (e) { return null; } },
  areaKey: (lat, lng) => (Math.round(lat * 100) / 100).toFixed(2) + ',' + (Math.round(lng * 100) / 100).toFixed(2),   // ~1 km tiles
  async areas() {
    const m = new Map();
    try { await tx('readonly', s => { const c = s.openCursor(); c.onsuccess = () => { const cur = c.result; if (!cur) return; const v = cur.value, k = this.areaKey(v.lat, v.lng);
      const a = m.get(k) || { k, n: 0, bytes: 0, ts: 0, lat: 0, lng: 0 }; a.n++; a.bytes += v.bytes || 0; a.ts = Math.max(a.ts, v.ts || 0); a.lat += v.lat; a.lng += v.lng; m.set(k, a); cur.continue(); }; }); } catch (e) {}
    return [...m.values()].map(a => ({ ...a, lat: a.lat / a.n, lng: a.lng / a.n, mb: a.bytes / 1048576 })).sort((p, q) => q.ts - p.ts);
  },
  async deleteArea(k) {
    try { await tx('readwrite', s => { const c = s.openCursor(); c.onsuccess = () => { const cur = c.result; if (!cur) return; if (this.areaKey(cur.value.lat, cur.value.lng) === k) cur.delete(); cur.continue(); }; }); } catch (e) {}
    this.full = false;
  },
  async getOsm(k) { try { return await tx('readonly', s => s.get(k), 'osm'); } catch (e) { return null; } },
  async putOsm(k, data) { try { await tx('readwrite', s => s.put({ k, data, ts: Date.now() }), 'osm'); } catch (e) {} },
  async usage() {
    let n = 0, bytes = 0;
    try { await tx('readonly', s => { const c = s.openCursor(); c.onsuccess = () => { const cur = c.result; if (cur) { n++; bytes += cur.value.bytes || 0; cur.continue(); } }; }); } catch (e) {}
    return { n, mb: bytes / 1048576 };
  },
  async evict() {   // only when the user set a size cap: oldest-used first, down to 90% of the cap
    const lim = this.limitMB; if (!lim) return;
    const { mb } = await this.usage(); if (mb <= lim) return;
    let toFree = (mb - lim * 0.9) * 1048576;
    try { await tx('readwrite', s => { const c = s.index('ts').openCursor(); c.onsuccess = () => { const cur = c.result; if (cur && toFree > 0) { toFree -= cur.value.bytes || 0; cur.delete(); cur.continue(); } }; }); } catch (e) {}
  },
  async clear() { try { await tx('readwrite', s => s.clear()); await tx('readwrite', s => s.clear(), 'osm'); } catch (e) {} this.full = false; },
  // offline fallback for area searches: saved photos inside a bbox, shaped like Graph API records
  async inBbox([w, s_, e, n]) {
    const out = [];
    try { await tx('readonly', s => { const c = s.openCursor(); c.onsuccess = () => { const cur = c.result; if (!cur) return; const v = cur.value;
      if (v.lng >= w && v.lng <= e && v.lat >= s_ && v.lat <= n) out.push({ id: v.id, geometry: { coordinates: [v.lng, v.lat] }, computed_compass_angle: v.meta.compass, is_pano: v.meta.pano, sequence: v.meta.seq, _meta: v.meta });
      cur.continue(); }; }); } catch (e) {}
    return out;
  },
  async metaFor(ids) {
    const out = [];
    for (const id of ids) { try { const r = await tx('readonly', s => s.get(id)); if (r) out.push(r.meta); } catch (e) {} }
    return out;
  },
};

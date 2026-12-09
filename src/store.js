// Permanent on-device storage (IndexedDB) for processed 3D photos:
// image + AI depth views + position. Revisited streets load instantly and work offline.
const DB = 'streetdrive', VER = 1;
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('frames')) { const s = d.createObjectStore('frames', { keyPath: 'id' }); s.createIndex('ts', 'ts'); }
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  return dbp;
}
const tx = async (mode, fn) => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction('frames', mode); const out = fn(t.objectStore('frames')); t.oncomplete = () => res(out && out.result !== undefined ? out.result : out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); }); };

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
  get limitMB() { return +ls.get('sd_keepMB', '1024'); },
  set limitMB(v) { ls.set('sd_keepMB', String(v)); },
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
    if (!this.enabled) return;
    try {
      const vs = []; let bytes = blob.size;
      for (const v of views) { const { disp, _t, ...p } = v; p.bits = disp.BYTES_PER_ELEMENT * 8; const d = await gz(new Uint8Array(disp.buffer, disp.byteOffset, disp.byteLength)); bytes += d.b.byteLength; vs.push({ p, d }); }
      await tx('readwrite', s => s.put({ id, meta, blob, aspect, views: vs, bytes, ts: Date.now(), lat: meta.lat, lng: meta.lng }));
      this._since = (this._since || 0) + 1;
      if (this._since >= 25) { this._since = 0; this.evict(); }
    } catch (e) {}
  },
  async usage() {
    let n = 0, bytes = 0;
    try { await tx('readonly', s => { const c = s.openCursor(); c.onsuccess = () => { const cur = c.result; if (cur) { n++; bytes += cur.value.bytes || 0; cur.continue(); } }; }); } catch (e) {}
    return { n, mb: bytes / 1048576 };
  },
  async evict() {   // oldest-used first, down to 90% of the limit
    const { mb } = await this.usage(); const lim = this.limitMB; if (mb <= lim) return;
    let toFree = (mb - lim * 0.9) * 1048576;
    try { await tx('readwrite', s => { const c = s.index('ts').openCursor(); c.onsuccess = () => { const cur = c.result; if (cur && toFree > 0) { toFree -= cur.value.bytes || 0; cur.delete(); cur.continue(); } }; }); } catch (e) {}
  },
  async clear() { try { await tx('readwrite', s => s.clear()); } catch (e) {} },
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

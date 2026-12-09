// On-device gap filling: MI-GAN (Picsart AI Research, 29.5 MB ONNX pipeline) via ONNX Runtime Web.
// Input: RGBA view + mask (255 = keep, 0 = fill). Output: RGBA with the masked area painted in.
import * as ort from 'onnxruntime-web/webgpu';

const URL_ = 'https://huggingface.co/andraniksargsyan/migan/resolve/main/migan.onnx';
let sess = null, backend = 'none', loading = null, fixed512 = false;

async function modelBytes() {
  try {   // keep the model in the browser cache so it downloads once
    const c = await caches.open('streetdrive-models');
    let r = await c.match(URL_);
    if (!r) { r = await fetch(URL_); if (!r.ok) throw new Error('HTTP ' + r.status); await c.put(URL_, r.clone()); }
    return await r.arrayBuffer();
  } catch (e) { const r = await fetch(URL_); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.arrayBuffer(); }
}
async function load() {
  try {
    const buf = await modelBytes();
    for (const ep of (self.navigator && navigator.gpu ? ['webgpu', 'wasm'] : ['wasm'])) {
      try { sess = await ort.InferenceSession.create(buf, { executionProviders: [ep] }); backend = ep; break; } catch (e) {}
    }
    if (!sess) throw new Error('no backend');
    postMessage({ type: 'ready', backend, inputs: sess.inputNames, outputs: sess.outputNames });
  } catch (e) { postMessage({ type: 'failed', error: String(e.message || e) }); }
}

function toTensors(rgba, mask, w, h) {
  const img = new Uint8Array(3 * w * h), n = w * h;
  for (let i = 0; i < n; i++) { img[i] = rgba[i * 4]; img[n + i] = rgba[i * 4 + 1]; img[2 * n + i] = rgba[i * 4 + 2]; }
  return { image: new ort.Tensor('uint8', img, [1, 3, h, w]), mask: new ort.Tensor('uint8', mask, [1, 1, h, w]) };
}
function resize(src, sw, sh, ch, dw, dh) {   // nearest (mask) / bilinear-ish via nearest for speed
  const out = new Uint8Array(dw * dh * ch);
  for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) {
    const sx = Math.min(sw - 1, Math.floor((x + 0.5) * sw / dw)), sy = Math.min(sh - 1, Math.floor((y + 0.5) * sh / dh));
    for (let c = 0; c < ch; c++) out[(y * dw + x) * ch + c] = src[(sy * sw + sx) * ch + c];
  }
  return out;
}
async function run(rgba, mask, w, h) {
  let W = w, H = h, im = rgba, mk = mask;
  if (fixed512) { W = H = 512; im = resize(rgba, w, h, 4, 512, 512); mk = resize(mask, w, h, 1, 512, 512); }
  const t = toTensors(im, mk, W, H), feeds = {};
  feeds[sess.inputNames[0]] = t.image; feeds[sess.inputNames[1]] = t.mask;
  const res = await sess.run(feeds), o = res[sess.outputNames[0]], d = o.data, n = W * H;
  // output is [1,3,H,W] uint8 (or float 0..255)
  let out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) { out[i * 4] = d[i]; out[i * 4 + 1] = d[n + i]; out[i * 4 + 2] = d[2 * n + i]; out[i * 4 + 3] = 255; }
  if (fixed512) out = new Uint8ClampedArray(resize(out, 512, 512, 4, w, h));
  return out;
}

// one inference at a time: ONNX Runtime (WebGPU) can't run the same session concurrently
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  if (data.type === 'init') { loading = loading || load(); return; }
  if (data.type === 'inpaint') queue = queue.then(() => handle(data)).catch(() => {});
};
async function handle(data) {
  {
    if (loading) await loading;
    if (!sess) { postMessage({ type: 'inpaint', id: data.id, ok: false }); return; }
    const t0 = performance.now();
    try {
      let out;
      try { out = await run(new Uint8Array(data.rgba), new Uint8Array(data.mask), data.w, data.h); }
      catch (e) { if (fixed512) throw e; fixed512 = true; out = await run(new Uint8Array(data.rgba), new Uint8Array(data.mask), data.w, data.h); }   // model wants 512×512
      postMessage({ type: 'inpaint', id: data.id, ok: true, w: data.w, h: data.h, buf: out.buffer, ms: performance.now() - t0 }, [out.buffer]);
    } catch (e) { postMessage({ type: 'inpaint', id: data.id, ok: false, error: String(e.message || e) }); }
  }
}

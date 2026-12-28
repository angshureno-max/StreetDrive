// On-device monocular depth: Depth Anything V2 Small via Transformers.js.
// Tries WebGPU (fast) first, then falls back to WASM/CPU (quantised q8).
import { pipeline, env, RawImage } from '@huggingface/transformers';

env.allowLocalModels = false;
env.useBrowserCache = true;          // model downloads once (~25–50 MB), then cached on the phone

// Depth Anything 3 (newer, better) with automatic fallback to Depth Anything 2
const MODELS = [['en970/depth-anything-v3-small-onnx', 'DA3'], ['onnx-community/depth-anything-v2-small', 'DA2']];   // DA3: single-file fp16 (51 MB) / 8-bit (28 MB) builds
// some models output depth (far = high), others inverse depth (near = high): detect it from the
// image itself (the road at the bottom of a street view is nearer than the top), majority over 5 images
let votes = 0, nVotes = 0, decided = null;
let est = null, backend = 'none', loading = null;

async function load() {
  const tries = [];
  if (self.navigator && navigator.gpu) tries.push({ device: 'webgpu', dtype: 'fp16' }, { device: 'webgpu', dtype: 'fp32' });
  tries.push({ device: 'wasm', dtype: 'q8' }, { device: 'wasm', dtype: 'fp32' });
  let lastErr;
  // DA3 Small ships as fp32 with external weights (~100 MB, cached): GPU devices only; CPU-only phones use quantised DA2
  const plan = [];
  if (self.navigator && navigator.gpu) plan.push([MODELS[0][0], MODELS[0][1], { device: 'webgpu', dtype: 'fp16' }]);
  plan.push([MODELS[0][0], MODELS[0][1], { device: 'wasm', dtype: 'q8' }]);
  for (const t of tries) plan.push([MODELS[1][0], MODELS[1][1], t]);
  for (const [MODEL, name, t] of plan) {
    try {
      est = await pipeline('depth-estimation', MODEL, {
        ...t,
        progress_callback: p => { if (p.status === 'progress' && p.total) postMessage({ type: 'progress', file: p.file, pct: p.loaded / p.total }); },
      });
      backend = name + ' ' + t.device + '/' + t.dtype;
      // warm-up so the first real frame is not slow
      await est(new RawImage(new Uint8ClampedArray(64 * 48 * 4).fill(128), 64, 48, 4));
      postMessage({ type: 'ready', backend });
      return;
    } catch (e) { lastErr = e; est = null; postMessage({ type: 'note', msg: `${name} ${t.device}/${t.dtype} failed: ${String(e && e.message || e).slice(0, 160)}` }); }
  }
  postMessage({ type: 'failed', error: String(lastErr && lastErr.message || lastErr) });
}

// one inference at a time (WebGPU sessions don't like concurrent runs)
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  if (data.type === 'init') { loading = loading || load(); return; }
  if (data.type === 'depth') queue = queue.then(() => handle(data)).catch(() => {});
};
async function handle(data) {
  {
    if (loading) await loading;
    if (!est) { postMessage({ type: 'depth', id: data.id, ok: false }); return; }
    try {
      const t0 = performance.now();
      const img = new RawImage(new Uint8ClampedArray(data.buf), data.w, data.h, 4);
      // full-precision model output (not the 8-bit preview): 16-bit, near = high
      const { predicted_depth: pd } = await est(img);
      const [h, w] = pd.dims.slice(-2); let src = pd.data;
      // orientation: inverse depth must be HIGH for the near road at the bottom
      const band = Math.max(1, Math.floor(h * 0.15)); let top = 0, bot = 0;
      for (let y = 0; y < band; y++) for (let x = 0; x < w; x++) { top += src[y * w + x]; bot += src[(h - 1 - y) * w + x]; }
      const isDepth = decided ? decided === 'depth' : bot < top;
      if (!decided) { votes += bot < top ? -1 : 1; if (++nVotes >= 5) decided = votes >= 0 ? 'disp' : 'depth'; }
      if (isDepth) {
        let mxd = 0; for (let k = 0; k < src.length; k++) if (src[k] > mxd) mxd = src[k];
        const eps = Math.max(1e-6, mxd * 1e-3), inv = new Float32Array(src.length);
        for (let k = 0; k < src.length; k++) inv[k] = 1 / Math.max(eps, src[k]);
        src = inv;
      }
      let mn = Infinity, mx = -Infinity; for (let k = 0; k < src.length; k++) { const v = src[k]; if (v < mn) mn = v; if (v > mx) mx = v; }
      const out = new Uint16Array(src.length), sc = 65535 / Math.max(1e-9, mx - mn);
      for (let k = 0; k < src.length; k++) out[k] = Math.round((src[k] - mn) * sc);
      postMessage({ type: 'depth', id: data.id, ok: true, w, h, bits: 16, buf: out.buffer, ms: performance.now() - t0 }, [out.buffer]);
    } catch (e) {
      postMessage({ type: 'depth', id: data.id, ok: false, error: String(e.message || e) });
    }
  }
}

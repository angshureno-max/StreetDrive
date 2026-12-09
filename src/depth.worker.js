// On-device monocular depth: Depth Anything V2 Small via Transformers.js.
// Tries WebGPU (fast) first, then falls back to WASM/CPU (quantised q8).
import { pipeline, env, RawImage } from '@huggingface/transformers';

env.allowLocalModels = false;
env.useBrowserCache = true;          // model downloads once (~25–50 MB), then cached on the phone

const MODEL = 'onnx-community/depth-anything-v2-small';
let est = null, backend = 'none', loading = null;

async function load() {
  const tries = [];
  if (self.navigator && navigator.gpu) tries.push({ device: 'webgpu', dtype: 'fp16' }, { device: 'webgpu', dtype: 'fp32' });
  tries.push({ device: 'wasm', dtype: 'q8' }, { device: 'wasm', dtype: 'fp32' });
  let lastErr;
  for (const t of tries) {
    try {
      est = await pipeline('depth-estimation', MODEL, {
        ...t,
        progress_callback: p => { if (p.status === 'progress' && p.total) postMessage({ type: 'progress', file: p.file, pct: p.loaded / p.total }); },
      });
      backend = t.device + '/' + t.dtype;
      // warm-up so the first real frame is not slow
      await est(new RawImage(new Uint8ClampedArray(64 * 48 * 4).fill(128), 64, 48, 4));
      postMessage({ type: 'ready', backend });
      return;
    } catch (e) { lastErr = e; est = null; }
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
      const [h, w] = pd.dims.slice(-2), src = pd.data;
      let mn = Infinity, mx = -Infinity; for (let k = 0; k < src.length; k++) { const v = src[k]; if (v < mn) mn = v; if (v > mx) mx = v; }
      const out = new Uint16Array(src.length), sc = 65535 / Math.max(1e-9, mx - mn);
      for (let k = 0; k < src.length; k++) out[k] = Math.round((src[k] - mn) * sc);
      postMessage({ type: 'depth', id: data.id, ok: true, w, h, bits: 16, buf: out.buffer, ms: performance.now() - t0 }, [out.buffer]);
    } catch (e) {
      postMessage({ type: 'depth', id: data.id, ok: false, error: String(e.message || e) });
    }
  }
}

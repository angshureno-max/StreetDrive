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

self.onmessage = async ({ data }) => {
  if (data.type === 'init') { loading = loading || load(); return; }
  if (data.type === 'depth') {
    if (loading) await loading;
    if (!est) { postMessage({ type: 'depth', id: data.id, ok: false }); return; }
    try {
      const t0 = performance.now();
      const img = new RawImage(new Uint8ClampedArray(data.buf), data.w, data.h, 4);
      const { depth } = await est(img);           // 1-channel uint8, near = bright
      const out = depth.channels === 1 ? depth.data : depth.grayscale().data;
      const copy = new Uint8Array(out);           // own buffer so it can be transferred
      postMessage({ type: 'depth', id: data.id, ok: true, w: depth.width, h: depth.height, buf: copy.buffer, ms: performance.now() - t0 }, [copy.buffer]);
    } catch (e) {
      postMessage({ type: 'depth', id: data.id, ok: false, error: String(e.message || e) });
    }
  }
};

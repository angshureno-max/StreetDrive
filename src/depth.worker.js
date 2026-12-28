// On-device monocular depth: Depth Anything V2 Small via Transformers.js.
// Tries WebGPU (fast) first, then falls back to WASM/CPU (quantised q8).
import { pipeline, env, RawImage, AutoModelForDepthEstimation, Tensor } from '@huggingface/transformers';

env.allowLocalModels = false;
env.useBrowserCache = true;          // model downloads once (~25–50 MB), then cached on the phone

// Depth Anything 3 (newer, better) with automatic fallback to Depth Anything 2
const MODELS = [['en970/depth-anything-v3-small-onnx', 'DA3'], ['onnx-community/depth-anything-v2-small', 'DA2']];   // DA3: single-file fp16 (51 MB) / 8-bit (28 MB) builds
// some models output depth (far = high), others inverse depth (near = high): detect it from the
// image itself (the road at the bottom of a street view is nearer than the top), majority over 5 images
let votes = 0, nVotes = 0, decided = null;
let est = null, backend = 'none', loading = null;

async function load(noDA3) {
  const tries = [];
  if (self.navigator && navigator.gpu) tries.push({ device: 'webgpu', dtype: 'fp16' }, { device: 'webgpu', dtype: 'fp32' });
  tries.push({ device: 'wasm', dtype: 'q8' }, { device: 'wasm', dtype: 'fp32' });
  let lastErr;
  // DA3 Small ships as fp32 with external weights (~100 MB, cached): GPU devices only; CPU-only phones use quantised DA2
  const plan = [];
  // DA3 only on GPU (too slow on CPU); the main thread restarts this worker without it if it fails
  if (!noDA3 && self.navigator && navigator.gpu) plan.push([MODELS[0][0], MODELS[0][1], { device: 'webgpu', dtype: 'fp16' }]);
  for (const t of tries) plan.push([MODELS[1][0], MODELS[1][1], t]);
  for (const [MODEL, name, t] of plan) {
    try {
      if (name === 'DA3') {                       // this build ships no preprocessor config: run the model directly
        est = await manualDepth(MODEL, t);
        backend = name + ' ' + t.device + '/' + t.dtype;
        await est(new RawImage(new Uint8ClampedArray(518 * 392 * 4).fill(128), 518, 392, 4));   // full-size test
        await est(new RawImage(new Uint8ClampedArray(64 * 48 * 4).fill(128), 64, 48, 4));
        postMessage({ type: 'ready', backend });
        return;
      }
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
// DA3 without a pipeline: resize to a multiple of 14 (≈504 px), ImageNet-normalise, run, resize back
async function manualDepth(id, t) {
  const model = await AutoModelForDepthEstimation.from_pretrained(id, {
    ...t, progress_callback: p => { if (p.status === 'progress' && p.total) postMessage({ type: 'progress', file: p.file, pct: p.loaded / p.total }); },
  });
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
  let rank5 = true;   // DA3 takes [batch, views, 3, H, W]
  return async (img) => {
    const s = 504 / Math.max(img.width, img.height);
    const W = Math.max(14, Math.round(img.width * s / 14) * 14), H = Math.max(14, Math.round(img.height * s / 14) * 14);
    const r = (await img.resize(W, H)).rgb(), d = r.data, n = W * H, px = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) px[c * n + i] = (d[i * 3 + c] / 255 - mean[c]) / std[c];
    let out; try { out = await model({ pixel_values: new Tensor('float32', px, rank5 ? [1, 1, 3, H, W] : [1, 3, H, W]) }); } catch (e) { if (!/rank/i.test(String(e && e.message))) throw e; rank5 = !rank5; out = await model({ pixel_values: new Tensor('float32', px, rank5 ? [1, 1, 3, H, W] : [1, 3, H, W]) }); }
    const pd = out.predicted_depth || Object.values(out)[0];
    const [h, w] = pd.dims.slice(-2), src = pd.data, OW = img.width, OH = img.height, res = new Float32Array(OW * OH);
    for (let y = 0; y < OH; y++) for (let x = 0; x < OW; x++) {      // bilinear back to the view size
      const fx = Math.min(w - 1.001, Math.max(0, (x + 0.5) * w / OW - 0.5)), fy = Math.min(h - 1.001, Math.max(0, (y + 0.5) * h / OH - 0.5));
      const x0 = Math.floor(fx), y0 = Math.floor(fy), ax = fx - x0, ay = fy - y0;
      res[y * OW + x] = (src[y0 * w + x0] * (1 - ax) + src[y0 * w + x0 + 1] * ax) * (1 - ay) + (src[(y0 + 1) * w + x0] * (1 - ax) + src[(y0 + 1) * w + x0 + 1] * ax) * ay;
    }
    return { predicted_depth: { dims: [1, OH, OW], data: res } };
  };
}

self.onmessage = ({ data }) => {
  if (data.type === 'init') { loading = loading || load(!!data.noDA3); return; }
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

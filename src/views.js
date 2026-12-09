// Undistorted "virtual pinhole views" cut from any Mapillary camera (360°, fisheye, normal).
// The depth model was trained on ordinary photos, so it gives far straighter, more
// consistent geometry on these views than on stretched panoramas or curved fisheye images.
const D2R = Math.PI / 180;

// camera ray (x right, y down, z forward) → source image coords u,v ∈ [0,1] (null if not visible)
export function makeProject(f, aspect) {
  const type = f.camType, cp = f.cp || [];
  if (type === 'spherical' || type === 'equirectangular') {
    return (x, y, z) => { const lng = Math.atan2(x, z), lat = Math.asin(Math.max(-1, Math.min(1, -y)));
      return [lng / (2 * Math.PI) + 0.5, 0.5 - lat / Math.PI]; };
  }
  const focal = cp[0] || 0.85, k1 = cp[1] || 0, k2 = cp[2] || 0;
  const wN = aspect >= 1 ? 1 : aspect, hN = aspect >= 1 ? 1 / aspect : 1;
  if (type === 'fisheye') {
    return (x, y, z) => { const r = Math.hypot(x, y); if (r < 1e-9) return [0.5, 0.5];
      const th = Math.atan2(r, z); if (th > 1.45) return null;
      const td = th * (1 + k1 * th * th + k2 * th ** 4), s = td / r;
      const u = 0.5 + x * s * focal / wN, v = 0.5 + y * s * focal / hN;
      return u < 0 || u > 1 || v < 0 || v > 1 ? null : [u, v]; };
  }
  return (x, y, z) => { if (z <= 0.05) return null;
    const xn = x / z, yn = y / z, r2 = xn * xn + yn * yn, d = 1 + k1 * r2 + k2 * r2 * r2;
    const u = 0.5 + xn * d * focal / wN, v = 0.5 + yn * d * focal / hN;
    return u < 0 || u > 1 || v < 0 || v > 1 ? null : [u, v]; };
}

// which virtual views to cut
export function viewsFor(f, aspect, size) {
  const type = f.camType, cp = f.cp || [];
  if (type === 'spherical' || type === 'equirectangular')
    return [0, 90, 180, 270].map(yaw => ({ yaw, pitch: -6, hf: 100, vf: 100, W: size, H: size }));
  const focal = cp[0] || 0.85, wN = aspect >= 1 ? 1 : aspect, hN = aspect >= 1 ? 1 / aspect : 1;
  let hf, vf;
  if (type === 'fisheye') { hf = Math.min(120, 2 * (0.5 * wN / focal) / D2R * 0.95); vf = Math.min(100, 2 * (0.5 * hN / focal) / D2R * 0.95); }
  else { hf = 2 * Math.atan(0.5 * wN / focal) / D2R * 0.97; vf = 2 * Math.atan(0.5 * hN / focal) / D2R * 0.97; }
  const W = size, H = Math.max(64, Math.round(size * Math.tan(vf * D2R / 2) / Math.tan(hf * D2R / 2)));
  return [{ yaw: 0, pitch: 0, hf, vf, W, H }];
}

// view ray ↔ camera ray (yaw about the camera's down axis, pitch about its right axis; +pitch looks up)
const trig = v => v._t || (v._t = [Math.cos(v.pitch * D2R), Math.sin(v.pitch * D2R), Math.cos(v.yaw * D2R), Math.sin(v.yaw * D2R)]);
export function viewToCam(v, x, y, z) {
  const [cp, sp, cq, sq] = trig(v);
  const y1 = y * cp - z * sp, z1 = y * sp + z * cp;
  return [x * cq + z1 * sq, y1, -x * sq + z1 * cq];
}
export function camToView(v, x, y, z) {
  const [cp, sp, cq, sq] = trig(v);            // inverse rotation: yaw back, then pitch back
  const x1 = x * cq - z * sq, z1 = x * sq + z * cq;
  return [x1, y * cp + z1 * sp, -y * sp + z1 * cp];
}

// render one virtual view from the source pixels (bilinear)
export function renderView(src, v, project, pano) {
  const { W, H } = v, out = new ImageData(W, H), o = out.data, s = src.data, sw = src.width, sh = src.height;
  const tx = Math.tan(v.hf * D2R / 2), ty = Math.tan(v.vf * D2R / 2);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const xv = ((i + 0.5) / W - 0.5) * 2 * tx, yv = ((j + 0.5) / H - 0.5) * 2 * ty, n = Math.hypot(xv, yv, 1);
    const [x, y, z] = viewToCam(v, xv / n, yv / n, 1 / n), uv = project(x, y, z), k = (j * W + i) * 4;
    if (!uv) { o[k] = o[k + 1] = o[k + 2] = 120; o[k + 3] = 255; continue; }
    let fx = uv[0] * sw - 0.5, fy = uv[1] * sh - 0.5;
    if (pano) fx = ((fx % sw) + sw) % sw;
    const x0 = Math.floor(fx), y0 = Math.max(0, Math.min(sh - 2, Math.floor(fy))), ax = fx - x0, ay = Math.max(0, Math.min(1, fy - y0));
    const x0c = pano ? ((x0 % sw) + sw) % sw : Math.max(0, Math.min(sw - 1, x0)), x1c = pano ? (x0c + 1) % sw : Math.min(sw - 1, x0c + 1);
    for (let c = 0; c < 3; c++) {
      const a = s[(y0 * sw + x0c) * 4 + c], b = s[(y0 * sw + x1c) * 4 + c], d = s[((y0 + 1) * sw + x0c) * 4 + c], e = s[((y0 + 1) * sw + x1c) * 4 + c];
      o[k + c] = (a * (1 - ax) + b * ax) * (1 - ay) + (d * (1 - ax) + e * ax) * ay;
    }
    o[k + 3] = 255;
  }
  return out;
}

// 3×3 median: removes speckle that makes walls look wavy, keeps object edges
export function median3(d, w, h) {
  const o = new d.constructor(d.length), win = new Array(9);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const yy = Math.min(h - 1, Math.max(0, y + dy)), xx = Math.min(w - 1, Math.max(0, x + dx)); win[n++] = d[yy * w + xx];
    }
    win.sort((a, b) => a - b); o[y * w + x] = win[4];
  }
  return o;
}

// bilinear sample of a disparity map at view coords px,py ∈ [0,1]
export function sampleDisp(vd, px, py) {
  const { disp, dw, dh } = vd, fx = px * dw - 0.5, fy = py * dh - 0.5;
  const x0 = Math.max(0, Math.min(dw - 2, Math.floor(fx))), y0 = Math.max(0, Math.min(dh - 2, Math.floor(fy)));
  const ax = Math.max(0, Math.min(1, fx - x0)), ay = Math.max(0, Math.min(1, fy - y0));
  const a = disp[y0 * dw + x0], b = disp[y0 * dw + x0 + 1], c = disp[(y0 + 1) * dw + x0], d = disp[(y0 + 1) * dw + x0 + 1];
  return ((a * (1 - ax) + b * ax) * (1 - ay) + (c * (1 - ax) + d * ax) * ay) / (vd.disp.BYTES_PER_ELEMENT === 2 ? 65535 : 255);
}

// Background layer for gap filling ("3D photo" layering).
// bg  = local background disparity (min over a window: farther surfaces spread into nearby objects)
// mask= pixels belonging to objects standing in front of a farther background (to be painted over)
export function backgroundLayer(disp, w, h, r = 8, thrFrac = 0.06) {
  const max = disp.BYTES_PER_ELEMENT === 2 ? 65535 : 255, thr = thrFrac * max;
  const tmp = new disp.constructor(w * h), bg = new disp.constructor(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {          // separable min filter
    let m = max; for (let k = -r; k <= r; k++) { const xx = Math.min(w - 1, Math.max(0, x + k)); const v = disp[y * w + xx]; if (v < m) m = v; } tmp[y * w + x] = m;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = max; for (let k = -r; k <= r; k++) { const yy = Math.min(h - 1, Math.max(0, y + k)); const v = tmp[yy * w + x]; if (v < m) m = v; } bg[y * w + x] = m;
  }
  const fg = new Uint8Array(w * h); let n = 0;
  for (let i = 0; i < w * h; i++) if (disp[i] - bg[i] > thr) { fg[i] = 1; n++; }
  // grow the mask 2 px so object halos are painted over too; 255 = keep, 0 = fill (MI-GAN convention)
  const mask = new Uint8Array(w * h).fill(255);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (fg[y * w + x])
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && yy < h && xx >= 0 && xx < w) mask[yy * w + xx] = 0; }
  return { bg, mask, count: n };
}

// Thin structures (bare branches, wires, railings) can't be meshed as 3D slivers without
// shattering into shards; flatten them onto the background behind them. Thick objects
// (trunks, people, poles, cars) survive a morphological opening and stay 3D.
export function flattenThin(disp, w, h, r = 8, thrFrac = 0.06, open = 2) {
  const { bg } = backgroundLayer(disp, w, h, r, thrFrac);
  const max = disp.BYTES_PER_ELEMENT === 2 ? 65535 : 255, thr = thrFrac * max;
  const fg = new Uint8Array(w * h); for (let i = 0; i < w * h; i++) fg[i] = disp[i] - bg[i] > thr ? 1 : 0;
  const morph = (src, keepIfAll) => {          // square erode (keepIfAll) / dilate
    const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let v = keepIfAll ? 1 : 0;
      for (let k = -open; k <= open; k++) { const s = src[y * w + Math.min(w - 1, Math.max(0, x + k))]; if (keepIfAll ? !s : s) { v = keepIfAll ? 0 : 1; break; } }
      tmp[y * w + x] = v;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let v = keepIfAll ? 1 : 0;
      for (let k = -open; k <= open; k++) { const s = tmp[Math.min(h - 1, Math.max(0, y + k)) * w + x]; if (keepIfAll ? !s : s) { v = keepIfAll ? 0 : 1; break; } }
      out[y * w + x] = v;
    }
    return out;
  };
  const opened = morph(morph(fg, true), false);
  const out = new disp.constructor(disp);
  let n = 0; for (let i = 0; i < w * h; i++) if (fg[i] && !opened[i]) { out[i] = bg[i]; n++; }
  return { disp: out, thin: n };
}

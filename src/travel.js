// Travel modes: how each one routes, moves, looks and which imagery suits it.
export const TRAVEL = {
  walk: {
    label: 'Walk', color: '#2fd27a',
    router: 'routed-foot', maxRouteKm: 15,
    speeds: [2, 3, 4, 5, 6, 7, 8, 10, 12, 15],          // km/h per slider level
    play: [0.03, 0.35],                                   // MapillaryJS player speed range
    capture: 'walk',
    tiles: { url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', attr: '© OpenStreetMap' },
    cam: { bob: 0.015, sway: 0.010, roll: 0.15, stepHz: 1.8, lean: 0, shake: 0, fov: 0.80 },   // natural gait, eyes stabilised
  },
  bike: {
    label: 'Bike', color: '#3aa0ff',
    router: 'routed-bike', maxRouteKm: 40,
    speeds: [8, 10, 12, 15, 18, 20, 25, 30, 35, 40],
    play: [0.08, 0.6],
    capture: 'bike',
    tiles: { url: 'https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png', attr: '© CyclOSM, OpenStreetMap' },
    cam: { bob: 0.004, sway: 0.002, roll: 0.08, stepHz: 1.3, lean: 0.5, shake: 0.0015, fov: 0.86 },
  },
  car: {
    label: 'Car', color: '#ff6a1a',
    router: 'routed-car', maxRouteKm: 60,
    speeds: [10, 20, 30, 40, 50, 60, 80, 100, 120, 140],
    play: [0.12, 0.9],
    capture: 'car',
    tiles: { url: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', attr: '© CARTO, OpenStreetMap' },
    cam: { bob: 0, sway: 0, roll: 0, stepHz: 0, lean: -0.15, shake: 0.002, fov: 0.92 },
  },
};

// How the imagery was captured, judged from speed between consecutive photos.
export function captureClass(kmh) {
  if (kmh == null || !isFinite(kmh)) return null;
  if (kmh < 8) return 'walk';
  if (kmh < 28) return 'bike';
  return 'car';
}
export const CAPTURE_LABEL = { walk: 'walking', bike: 'cycling', car: 'driving' };

/* Smooth body motion for the camera (metres / degrees).
   Walking: one rounded rise-and-fall per step (no jolt at the bottom), a slow side sway once
   per stride as weight shifts, a tiny roll; everything fades in/out over ~0.5 s.
   Road texture for bike/car is a smooth mix of sines, not per-frame random jitter. */
export function bodyMotion(st, travel, dt, moving, kmh) {
  const c = travel.cam;
  st.amp = (st.amp || 0) + ((moving ? 1 : 0) - (st.amp || 0)) * Math.min(1, dt / 0.45);
  st.t = (st.t || 0) + dt;
  const walk = travel === TRAVEL.walk;
  const hz = c.stepHz ? c.stepHz * Math.max(0.8, Math.min(1.25, Math.sqrt(Math.max(0.5, kmh) / (walk ? 5 : 18)))) : 0;
  st.phase = (st.phase || 0) + dt * hz * 2 * Math.PI * (st.amp > 0.02 ? 1 : 0);
  const a = st.amp, p = st.phase;
  const y = a * c.bob * 0.5 * (1 - Math.cos(p))                                     // one smooth bump per step
          + a * c.shake * (Math.sin(st.t * 2 * Math.PI * 7.3) * 0.6 + Math.sin(st.t * 2 * Math.PI * 11.9) * 0.4);
  const x = a * c.sway * Math.sin(p / 2);                                            // weight shift, once per stride
  const roll = a * c.roll * Math.sin(p / 2);
  return { y, x, roll };
}

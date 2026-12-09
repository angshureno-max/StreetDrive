// Travel modes: how each one routes, moves, looks and which imagery suits it.
export const TRAVEL = {
  walk: {
    label: 'Walk', color: '#2fd27a',
    router: 'routed-foot', maxRouteKm: 15,
    speeds: [2, 3, 4, 5, 6, 7, 8, 10, 12, 15],          // km/h per slider level
    play: [0.03, 0.35],                                   // MapillaryJS player speed range
    capture: 'walk',
    tiles: { url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', attr: '© OpenStreetMap' },
    cam: { bob: 0.035, bobHz: 1.9, roll: 0.7, lean: 0, shake: 0, fov: 0.80 },
  },
  bike: {
    label: 'Bike', color: '#3aa0ff',
    router: 'routed-bike', maxRouteKm: 40,
    speeds: [8, 10, 12, 15, 18, 20, 25, 30, 35, 40],
    play: [0.08, 0.6],
    capture: 'bike',
    tiles: { url: 'https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png', attr: '© CyclOSM, OpenStreetMap' },
    cam: { bob: 0.012, bobHz: 1.3, roll: 0.25, lean: 0.5, shake: 0.002, fov: 0.86 },
  },
  car: {
    label: 'Car', color: '#ff6a1a',
    router: 'routed-car', maxRouteKm: 60,
    speeds: [10, 20, 30, 40, 50, 60, 80, 100, 120, 140],
    play: [0.12, 0.9],
    capture: 'car',
    tiles: { url: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', attr: '© CARTO, OpenStreetMap' },
    cam: { bob: 0, bobHz: 0, roll: 0, lean: -0.15, shake: 0.004, fov: 0.92 },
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

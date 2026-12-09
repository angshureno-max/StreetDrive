# StreetDrive — pilot (iOS + Android)

Drive anywhere on free, open street-level imagery (Mapillary), with an on-device AI mode that turns flat photos into a 3D glide.

## Features in this pilot
- **Explore**: Mapillary viewer, smooth continuous auto-drive, hold-to-drive pedal, 360° preference, 500 m preload, minimap, minimise / full-view panels.
- **AI Drive**: Depth Anything V2 Small runs on the phone (WebGPU if available, else CPU). Each photo becomes a depth mesh; the camera glides into it and blends into the next photo. Drag to look, double-tap to re-centre. Frame spacing adapts automatically to speed and to how fast the phone runs the model.
- **Route A → B**: OSRM route (free), matched to street imagery that faces along the road (≤ 60 km in the pilot). Drive it in AI mode or in classic mode.

## Requirements
- Node.js **24 or newer** (Capacitor 9 CLI requirement): `brew install node`
- Android: Android Studio (latest) with an SDK installed.
- iOS: Xcode 16+ on your Mac, and an Apple ID for running on your own iPhone.
- A free Mapillary Client Token (`MLY|…`): mapillary.com/dashboard/developers → Register application.


## Get a ready-to-install app without installing anything (recommended)
GitHub builds the APK for you, free.

1. On github.com (sign in or create a free account) → **New repository** → name it `streetdrive` → **Public** → Create.
2. On the new repository page click **uploading an existing file** and drag in **everything inside this folder**
   (including the hidden `.github` folder — on a Mac press Cmd+Shift+. in Finder to see it) → **Commit changes**.
3. Open the **Actions** tab and wait about 5–8 minutes for "Build StreetDrive" to turn green.
4. On your Android phone open `github.com/<your-name>/streetdrive/releases/latest`, tap **StreetDrive.apk**, open it, and allow
   "Install unknown apps" for your browser when asked.
5. Optional (iPhone, or any phone without installing an APK): repository **Settings → Pages → Source: GitHub Actions**, then re-run
   the workflow (Actions → Build StreetDrive → Run workflow). The app is then at `https://<your-name>.github.io/streetdrive/`.
   On iPhone open it in Safari → Share → **Add to Home Screen**; on Android Chrome → menu → **Install app**.

Every later change you upload builds a new APK automatically.

## Build and run yourself (Android Studio / Xcode)
```bash
npm install
npm run build
npx cap add android        # first time only
npx cap add ios            # first time only (Mac)
npm run android            # builds, syncs, opens Android Studio → press Run
npm run ios                # builds, syncs, opens Xcode → pick your iPhone → Run
```
After changing code: `npm run sync`, then Run again.

Quick test in a desktop browser: `npm run dev` and open the address it prints (also works from your phone's browser on the same Wi-Fi).

## Notes
- First AI Drive downloads the depth model (~25–50 MB) once; it is cached on the device.
- Mobile data: turn off **500 m** preload on cellular. AI Drive downloads 1–2 photos per second of driving.
- WebGPU inside the app's web view depends on the OS version; if it is not available the model runs on the CPU (slower, so frames are spaced further apart). The AI status line under the speed dial shows which one is in use and the time per frame.
- The smooth player and the larger cache use undocumented parts of MapillaryJS 4.1.2 — keep that exact version pinned.
- Imagery: Mapillary (CC BY-SA). Map: © OpenStreetMap contributors. Routing: OSRM demo server (fair-use; for a public release, host your own OSRM or use another router).

## Files
- `src/main.js` — app, Explore mode, controls, routes UI
- `src/glide.js` — AI Drive renderer (three.js depth-mesh glide)
- `src/depth.worker.js` — on-device depth model (Transformers.js)
- `src/geo.js` — Mapillary / Nominatim / OSRM helpers and route-to-imagery matching

# UCDFS Live

Live car telemetry for drive tests without the Nextion dash.

```
Teensy --USB--> Android (Chrome, bridge mode) --LTE/hotspot--> relay (homeserver)
                                                                 ├──> iPhone on the dash (driver mode)
                                                                 └──> trackside laptops/phones (trackside mode)
```

- `index.html` + `js/`: the web app. Mode is picked on first load (or `?mode=driver|trackside|bridge`), and the car key is entered once per device.
  - `js/common.js`: settings, transport, helpers, fault explainer text
  - `js/lap.js`: GPS lap engine, shared by the relay (live driver delta) and the browser (trackside/replay)
  - `js/driver.js`, `js/trackside.js`, `js/bridge.js`: the three modes
- `server/`: the relay. It serves `index.html`, relays bridge → viewers over WebSocket at `/ws`, and records every session to `/mnt/seagate/ucdfs-live/sessions/*.jsonl` (the USB drive, 50 GB cap).

## Features

**Driver (iPhone)**
- A bring-up checklist until drive is enabled.
- Three pages, cycled by holding AUX1: DRIVE, PACK and TEMPS.
- Live **lap delta** against the best lap (green ahead, red behind).
- A torque bar with a 2 s peak hold.
- LAP and STINT timers, plus the current **test-plan step** in the footer.
- Full-screen **pit messages** that also beep the car's speaker. Tap to dismiss.
- **Sunlight mode**: tap the top strip.
- Warnings override everything.
- Nothing needs a tap while driving (gloves don't work on the iPhone): trackside can do it all remotely, see *Driver dash* below.
- **Optional: phone on the steering wheel.** Tap the **WHEEL** pill, turn it on, then calibrate with the car stopped:
  1. Wheel straight, hands off: tap CENTRE.
  2. Tap START, turn to full left lock, then full right lock, then back to straight, and tap DONE.

  The phone then sends steering angle (left +) at 25 Hz. *Keep dash level* counter-rotates the dash as the wheel turns.
  - Re-centre before each run, or trackside does it remotely.
  - On iPhone, motion access needs one tap after every page load (WHEEL → Allow motion sensors).
  - Accuracy is a few degrees; see `test/steer.test.mjs`.

**Trackside**
- Live, or **replay** any recorded session with a timeline and 1–10× playback.
- **Video sync**: load a GoPro or phone clip. The MP4 creation time aligns it automatically. Fine-tune with the nudge buttons, or pause on an event and use *Align video to selected event*. The video then drives the cursor.
- **Track map**: coloured by speed, throttle or brake, with a live car dot and the best-lap ghost. Set the start/finish line and sector lines by clicking the trail. Lines are stored on the server.
- **Laps and sectors**: purple bests, theoretical best, and a live delta. Click two laps for the **lap overlay**: speed, throttle and brake against distance, plus a delta trace.
- **Whole-pack heatmap**: every cell and temp sensor, shown as deviation from the mean, absolute volts, or sag against rest (finds weak cells under load).
- **G-G friction circle** with a session envelope. Lateral G = speed × phone yaw rate; longitudinal G = wheel-speed derivative.
- Time graphs, an event log (laps, markers, pit messages, faults; click an event to jump to it), and a fault explainer in plain English.
- Pit messages (BOX / SLOW / PUSH / STOP NOW / CHECK DASH / custom) and the test-plan editor.
- **Driver dash**: a live mirror of exactly what the driver's screen shows, including bring-up step, banner, page, pit overlay, and whether the dash is actually on screen. It is logged at 1 Hz, so replay shows it too.
  - Remote control:
    - set the page, or follow AUX1;
    - build a CUSTOM page from any fields, including steering;
    - choose dark or sunlight;
    - ignore screen touches;
    - dismiss a pit message;
    - re-centre steering;
    - reload the dash.
  - The driver's AUX1 hold still changes the page and takes it back.
  - A new session clears any page override and touch lock.
- **Driver camera**: the dash iPhone's front camera, streamed as JPEG frames through the relay.
  - Turn it on, set the quality and control recording from trackside, or tap **CAM** on the dash. iOS may need one tap on the dash after a reload to grant the camera.
  - Quality presets: Low 480p at 10 fps (~1–2 Mb/s), Medium 640p at 15 fps (~3–5 Mb/s), High 960p at 20 fps (~8–12 Mb/s of LTE uplink). Frames are dropped, not queued, when the uplink is behind.
  - Recorded with the session as `<session>.cam` on the USB drive, roughly 2 GB/hour at Medium; this counts towards the 50 GB cap. In replay, the frame at the cursor is shown, so it is synced to the data.
  - *Level with steering* rotates the image by the steering angle for a wheel-mounted phone. Use *reversed* if it turns the wrong way.
- **Traction monitor (log only)**: the Teensy compares rear wheel speed (motor rpm) with a car-speed estimate from its own IMU and flags wheelspin, plus the torque cut a traction controller *would* apply. **Torque is never changed.**
  - Shown as a tile, a chart, wheelspin events and in G-G; logged at 100 Hz in `hr_NNNN.csv`.
  - The car frame is learned automatically: park still for a second for "up", then a few straight accelerations and brakings for "forward". It is stored in EEPROM.
  - Send `TC_RESET` over USB serial if the IMU is remounted.
- **Steering** (when the phone is on the wheel):
  - a graph, a tile, a lane in the lap overlay, and steering in the map and overlay tooltips;
  - **understeer/oversteer**: measured steering minus *neutral steer* = ratio × atan(wheelbase × yaw rate ÷ speed). The map can be coloured by it. Set the steering ratio and wheelbase in the Steering card; they are stored on the server.

**Bridge (Android)**
- Teensy USB, phone GPS, motion sensors and phone battery.
- An offline buffer: up to about 30 min is queued while LTE is down and uploaded to the server log afterwards.
- Relays pit messages to the Teensy as `PIT_BEEP`.

**Teensy**
- A 2 Hz whole-pack line for the heatmap.
- `hr_NNNN.csv`: 100 Hz pedals, brakes, IMU, rpm and torque on the SD card.
- AUX1: tap for an event marker, hold for the next dash page.
- `PIT_BEEP` serial command.

### Keys

- `CAR_KEY` in `server/.env`: full access (trackside, replay, downloads, everything).
- `DRIVER_KEYS` (optional, comma-separated): short keys for the phones in
  the car. They work for the driver dash, the bridge and the spare camera
  phone. They're refused for trackside controls, pit messages and session
  downloads. Anyone with one can watch the live feed (including GPS) and
  publish as the bridge, so treat them as low-security.

### Cameras

- Two views: **driver** (front/selfie camera, id 0) and **forward** (rear
  camera, id 1). Each is streamed to trackside and recorded with the session
  as `<session>.cam` / `<session>.cam1`, and replayed with the cursor.
- Trackside picks what the dash phone runs: driver view, forward view, or
  both. iOS Safari has so far run only one camera at a time. If the phone
  stops the front camera when the rear one opens, "both" falls back to the
  forward view and trackside says so.
- For both views at once, use a spare phone: open the site, pick **Camera**
  mode, tap START. It streams the forward view (or the driver view) whenever
  trackside has cameras on.
- Forward view: picks the ultrawide lens. On iOS that's "Back Ultra Wide
  Camera", which also stops lens hopping; on Android it uses zoom < 1 if
  that's the only route. Focus is locked far where the browser allows it
  (Chrome on Android). iOS Safari gives web pages no focus control.
  Trackside shows the lens and focus each camera actually got.

### Latency and smoothness

- The bridge forwards every Teensy line as it arrives (Teensy sends 50 Hz).
  It doesn't use a timer, so Chrome slowing a background tab doesn't throttle it.
- Under weak signal, late live samples are skipped rather than queued: bridge
  socket over 16 kB, viewer socket over 64 kB on the server. The bridge keeps
  them and backfills the recording later.
- The trackside `SERVER UP · 85 ms (max 140) · 50 Hz` pill shows the measured
  car-phone → laptop delay (typical / worst of the last 5 s) and the rate.
- `SMOOTH +N ms` (click to toggle): trackside draws slightly behind real time.
  The buffer N is sized automatically to cover 90% of the arrival jitter, so
  bunched samples play out evenly. The G-G dot and map car move every frame,
  and charts redraw at 20 Hz. `NEWEST SAMPLE` mode shows each sample on
  arrival: lowest delay, but jumpier.

## Session logs and video sync

Each line in a session `.jsonl` carries three clocks:

- `tt`: Teensy `millis()` of the sample. This is the same clock as the SD-card CSV `t_ms`.
- `ts` / `utc`: the bridge phone's network-synced UTC when that line arrived over USB.
- `rx`: the relay's UTC when it received the line.

`utc - tt` stays constant for one Teensy power-on. Use it to put both the live log and the SD-card log on real time, then line up video by its UTC clock. GPS (`gps`), phone G-forces/yaw (`imu`) and the phone's battery/network (`dev`) come along in the same lines.

The relay only records while `/mnt/seagate/ucdfs-live/.ucdfs-live-volume` exists, so an unmounted drive never fills the system disk. If the drive isn't mounted, the container won't start at all.

## Deploy (homeserver)

```sh
cd server
mkdir -p /mnt/seagate/ucdfs-live && touch /mnt/seagate/ucdfs-live/.ucdfs-live-volume
echo "CAR_KEY=$(openssl rand -hex 12)" > .env   # share this key with the team, never commit it
docker compose up -d --build
```

In nginx-proxy-manager, add a proxy host `live.shane-whelan.ie` → `<homeserver LAN IP>:8787`, with **Websockets Support** on and a Let's Encrypt SSL certificate. HTTPS is required: Chrome only allows WebUSB on secure pages.

## Testing without the car

`tools/emulate.mjs` is a fake bridge: it drives laps of a made-up ~1 km loop and sends 50 Hz samples (pedals, rpm, DC bus, temperatures, BMS, shadow TC), 5 Hz GPS and the 2 Hz whole-pack line, and sets start/finish and sector lines so lap timing works.

```sh
cd server && npm ci && cd ..
# a throwaway local relay; no USB marker in DATA_DIR, so it relays without recording
CAR_KEY=localtestkey123 DATA_DIR=/tmp/ucdfs-live PORT=8787 node server/server.mjs &
CAR_KEY=localtestkey123 node tools/emulate.mjs ws://127.0.0.1:8787/ws
```

Then open `http://127.0.0.1:8787/?mode=driver` or `?mode=trackside` with the same key. The emulator refuses non-local relays so test data never reaches the real one.

## Use

- **Bridge**: an Android phone with Chrome, connected to the Teensy with a USB-C to micro-USB cable. Open the site, choose *Bridge*, tap *Connect Teensy* and pick the Teensy, then tap *Enable GPS + motion sensors* and allow location. Keep the screen on with the tab in front. It reconnects on its own after a cable drop. Mount the phone solidly to the chassis so the G readings mean something.
- **Driver**: on the iPhone, open the site in Safari and choose *Driver*, then *Add to Home Screen*. The screen stays on.
  - Until drive is enabled, it shows a bring-up checklist: BMS → Inverter → Precharge (AUX2, then wait for the bus voltage to settle) → hold brake + RTD for 2 s with the throttle off. Each live condition shows ✓ or ✗, and a voided RTD hold says so.
  - A red "SD LOG ✗" chip means the Teensy isn't recording to its SD card.
  - **AUX1 on the car:** tap = event marker (screen shows "MARK n"; logged with UTC in the SD log, the server session and the trackside events). Hold 1 s = next page: DRIVE (min cell + speed) → PACK (min/max cell, spread, pack V, cell temps, BMS) → TEMPS (motor, inverter, cell, rpm, inverter current).
  - Amber border: Teensy pack level WARN (head back to the pits).
  - Flashing red: STOP.
  - Grey: no data.
- **Trackside**: open the site on a laptop or phone and choose *Trackside*. Shows live tiles, 2-minute graphs, an event log, a CSV of what this device received, and the full recorded sessions from the server.

Fallback: `?transport=supabase` uses Supabase Realtime on ucdfs-prod instead of the relay, at 5 Hz. The free plan's 2M messages per month are shared with the prod app.

The Teensy's beeps and SD log don't depend on any of this. If the phones or the internet drop, the car keeps running and logging.

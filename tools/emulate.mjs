// emulate.mjs - a fake bridge for testing the relay and views without the car.
//
//   CAR_KEY=... node tools/emulate.mjs [ws://127.0.0.1:8787/ws]
//
// Drives laps of a made-up ~900 m loop: 50 Hz Teensy-style samples with
// speed, pedals, rpm, DC bus sag, temperatures, BMS and shadow-TC values,
// 5 Hz phone GPS, and a 2 Hz whole-pack line (75 cells, 15 temp sensors).
// It also sets start/finish and two sector lines so lap timing works.
// Never point it at the real relay: it would show up on the team's screens
// and be recorded as a session.
import { WebSocket } from '../server/node_modules/ws/wrapper.mjs';
import { lineAcross } from '../js/lap.js';
const RPM_TO_KPH = 0.01775;   // keep in sync with js/common.js (browser-only, can't import here)

const URL_BASE = process.argv[2] || 'ws://127.0.0.1:8787/ws';
const KEY = process.env.CAR_KEY;
if (!KEY) { console.error('set CAR_KEY to the relay\'s key'); process.exit(1); }
if (!/127\.0\.0\.1|localhost/.test(URL_BASE) && !process.env.EMULATE_ANYWHERE) {
  console.error('refusing to emulate against a non-local relay (set EMULATE_ANYWHERE=1 to override)');
  process.exit(1);
}

// ── Track: a rounded rectangle with a chicane, in local metres ──────────────
const ORIGIN = [53.3070, -6.2235];
const M_LAT = 1 / 111320, M_LON = 1 / (111320 * Math.cos(ORIGIN[0] * Math.PI / 180));
const pts = [];
const shape = t => {                       // t in [0,1) -> [x, y] metres
  const a = t * Math.PI * 2;
  const sx = Math.sign(Math.cos(a)) * Math.pow(Math.abs(Math.cos(a)), 0.45);
  const sy = Math.sign(Math.sin(a)) * Math.pow(Math.abs(Math.sin(a)), 0.45);
  const chicane = Math.exp(-Math.pow((t - 0.62) / 0.025, 2)) * 22;
  return [sx * 190, sy * 95 + chicane];
};
for (let i = 0; i < 720; i++) pts.push(shape(i / 720));
const cum = [0];
for (let i = 1; i <= pts.length; i++) {
  const p = pts[i % pts.length], q = pts[i - 1];
  cum.push(cum[i - 1] + Math.hypot(p[0] - q[0], p[1] - q[1]));
}
const LAP_M = cum[pts.length];
const toLL = ([x, y]) => [ORIGIN[0] + y * M_LAT, ORIGIN[1] + x * M_LON];
const latlon = pts.map(toLL);
const curvature = i => {                   // turning per metre around point i
  const n = pts.length, a = pts[(i - 3 + n) % n], b = pts[i], c = pts[(i + 3) % n];
  const h1 = Math.atan2(b[1] - a[1], b[0] - a[0]), h2 = Math.atan2(c[1] - b[1], c[0] - b[0]);
  let d = h2 - h1; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
  return Math.abs(d) / (Math.hypot(c[0] - a[0], c[1] - a[1]) || 1);
};
// Target speed from curvature (lateral grip ~1.4 g), then smooth braking zones.
const vMax = pts.map((_, i) => Math.min(26.5, Math.sqrt(1.4 * 9.81 / Math.max(curvature(i), 1e-3))));
for (let k = 0; k < 3; k++) for (let i = pts.length * 2; i >= 0; i--) {
  const j = i % pts.length, nx = (j + 1) % pts.length;
  const ds = cum[j + 1] - cum[j];
  vMax[j] = Math.min(vMax[j], Math.sqrt(vMax[nx] ** 2 + 2 * 11 * ds));   // ~1.1 g braking
}
const track = {
  name: 'Emulator loop',
  start: lineAcross(latlon, 0, 20),
  sectors: [lineAcross(latlon, 240, 20), lineAcross(latlon, 480, 20)],
};

// ── Car state ────────────────────────────────────────────────────────────────
const t0 = Date.now();
let s = 0, v = 4, invT = 38, motT = 46, cellMv = 3905, lapNoise = 1, tcEvents = 0, wasSpin = false;
const idxAt = d => { d = ((d % LAP_M) + LAP_M) % LAP_M; let i = 0; while (cum[i + 1] < d) i++; return i; };

function step(dt) {
  const i = idxAt(s), target = vMax[i] * lapNoise;
  const accel = target > v ? Math.min(8.5, (target - v) * 3) : Math.max(-11, (target - v) * 4);
  v = Math.max(3, v + accel * dt);
  s += v * dt;
  return { i, accel };
}

function sample(now) {
  const { i, accel } = step(0.02);
  const throttle = accel > 0.3 ? Math.min(100, 25 + accel * 9) : 0;
  const brake = accel < -1 ? Math.min(100, -accel * 8) : 0;
  const torque = throttle * 0.95;
  invT += (30 + torque * 0.4 - invT) * 0.0006;
  motT += (35 + torque * 0.55 - motT) * 0.0004;
  cellMv -= torque * 0.00009;
  const sag = torque * 0.32;
  const yaw = v * curvature(i);
  const slip = throttle > 85 && v < 12 ? 0.06 + Math.random() * 0.04 : Math.random() * 0.01;
  const spin = slip > 0.08;
  if (spin && !wasSpin) tcEvents++;
  wasSpin = spin;
  const rpm = Math.round(v * 3.6 * (1 + slip) / RPM_TO_KPH);   // the app's own rpm -> km/h factor
  return {
    type: 'tel', ts: now, tt: now - t0,
    s: {
      t: now - t0, phase: 'DRIVE', driveEn: true, rtd: false, precharge: true, ts: 'ACTIVE',
      bamOnline: true, errDesc: 'OK', packWarn: 0, appsFault: false, bspdFault: false,
      apps: Math.round(throttle), torquePct: Math.round(torque), brake: brake > 2,
      brakeFBar: +(brake * 0.42).toFixed(1), brakeRBar: +(brake * 0.31).toFixed(1),
      rpm, dcBus: +(Math.round(cellMv * 75 / 100) / 10 - sag).toFixed(1), invIRaw: Math.round(torque * 2.1),
      invTemp: +invT.toFixed(1), motorTemp: +motT.toFixed(1),
      bms: { online: true, state: 'DISCHARGE', cellMinMv: Math.round(cellMv - 9 - sag), cellMaxMv: Math.round(cellMv + 11 - sag * 0.6),
             tempMinC: +(24 + (invT - 38) * 0.2).toFixed(1), tempMaxC: +(29 + (invT - 38) * 0.35).toFixed(1), activeFaults: 0, faultDesc: '' },
      tc: { align: 2, vw: +(v * (1 + slip)).toFixed(2), vref: +v.toFixed(2), slip: +slip.toFixed(3), spin, n: tcEvents,
            cut: spin ? 15 : 0, ax: +accel.toFixed(2), ay: +(v * yaw).toFixed(2), yaw: +yaw.toFixed(3) },
      sd: true, imuCal: true, appsCal: true,
    },
  };
}

const gps = now => {
  const [lat, lon] = toLL(pts[idxAt(s)]);
  const n = () => (Math.random() - 0.5) * 2.2 * M_LAT;
  return { lat: lat + n(), lon: lon + n(), acc: 3.5, alt: 52, spd: v, hdg: null, at: now, age: 40 };
};

function pack(now) {
  const c = Array.from({ length: 75 }, (_, k) => Math.round(cellMv + Math.sin(k * 1.7) * 6 + (k === 41 ? -18 : 0) + (Math.random() - 0.5) * 3));
  const T = Array.from({ length: 15 }, (_, k) => +(27 + (invT - 38) * 0.3 + Math.sin(k) * 1.5).toFixed(1));
  return { type: 'pack', ts: now, tt: now - t0, c, T };
}

// ── Connections ──────────────────────────────────────────────────────────────
const sep = URL_BASE.includes('?') ? '&' : '?';
const viewer = new WebSocket(`${URL_BASE}${sep}key=${encodeURIComponent(KEY)}`);
viewer.on('open', () => { viewer.send(JSON.stringify({ type: 'track', track })); console.log('track set:', track.name, Math.round(LAP_M), 'm'); });
viewer.on('error', e => console.error('viewer', e.message));

const bridge = new WebSocket(`${URL_BASE}${sep}key=${encodeURIComponent(KEY)}&role=bridge`);
bridge.on('error', e => { console.error('bridge', e.message); process.exit(1); });
bridge.on('open', () => {
  console.log('bridge connected, driving laps (Ctrl-C to stop)');
  let n = 0, lastGps = null, lap = 0;
  setInterval(() => {
    const now = Date.now();
    const m = sample(now);
    if (n % 10 === 0) lastGps = gps(now);
    m.gps = lastGps;
    bridge.send(JSON.stringify(m));
    if (n % 25 === 0) bridge.send(JSON.stringify(pack(now)));
    const l = Math.floor(s / LAP_M);
    if (l !== lap) { lap = l; lapNoise = 0.95 + Math.random() * 0.07; console.log('lap', lap); }
    n++;
  }, 20);
});

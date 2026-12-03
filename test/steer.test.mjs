// Synthetic test for js/steer.js: a phone on a tilted steering wheel in a car
// lapping with braking, acceleration and cornering, gyro bias + noise and
// vibration. Run: node dashboard/live/test/steer.test.mjs
import { SteerCal, SteerEstimator } from '../js/steer.js';

const D2R = Math.PI / 180, R2D = 180 / Math.PI, G = 9.81;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => { const n = Math.hypot(...a); return a.map(x => x / n); };
const rot = (v, k, th) => { const c = Math.cos(th), s = Math.sin(th), kv = dot(k, v), kx = cross(k, v); return v.map((x, i) => x * c + kx[i] * s + k[i] * kv * (1 - c)); };
const Rz = (v, p) => [v[0] * Math.cos(p) - v[1] * Math.sin(p), v[0] * Math.sin(p) + v[1] * Math.cos(p), v[2]];
let seed = 7; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());

function run({ tilt = 25, skew = 12, hasA = true, biasDps = 0.3, label }) {
  // World: x forward, y left, z up. Column axis points out of the wheel face toward the driver.
  const axis = unit([-Math.cos(tilt * D2R), 0, Math.sin(tilt * D2R)]);
  let zph = axis, yph = unit([0, 0, 1].map((x, i) => x - axis[i] * axis[2])), xph = cross(yph, zph);
  // Phone not quite flat on the wheel face.
  [xph, yph, zph] = [xph, yph, zph].map(v => rot(v, xph, skew * D2R));
  const toPhone = (vw, psi, delta) => {   // world vector -> phone frame
    const v = rot(Rz(vw, -psi), axis, -delta);
    return [dot(v, xph), dot(v, yph), dot(v, zph)];
  };
  const bias = [biasDps * D2R, -0.6 * biasDps * D2R, 0.4 * biasDps * D2R];
  const reading = (psi, delta, dDelta, r, aLong, aLat) => {
    const wW = [0, 0, r].map((x, i) => x + dDelta * Rz(axis, psi)[i]);
    const w = toPhone(wW, psi, delta).map((x, i) => x + bias[i] + gauss() * 0.4 * D2R);
    const lin = Rz([aLong, aLat, gauss() * 1.0], psi);
    const ag = toPhone(lin.map((x, i) => x + (i === 2 ? G : 0)), psi, delta).map(x => x + gauss() * 0.5);
    if (!hasA) return { w, g: ag, agMag: Math.hypot(...ag), lin: null };
    const eps = 0.3;   // imperfect gravity/linear separation inside the phone
    const g = toPhone(lin.map((x, i) => x * eps + (i === 2 ? G : 0)), psi, delta).map(x => x + gauss() * 0.15);
    const la = Math.hypot(...lin) * (1 - eps) + Math.abs(gauss()) * 0.2;
    return { w, g, agMag: Math.hypot(...ag), lin: la };
  };
  const dt = 1 / 60;
  let t = 0, psi = 0;
  const cal = new SteerCal();
  // 1 s still, centred
  for (let i = 0; i < 60; i++, t += dt) cal.addStill(reading(0, 0, 0, 0, 0, 0));
  const st = cal.still(); if (st.error) throw new Error(st.error);
  // 4 s sweep: 0 -> +110 -> -110 -> 0
  let d = 0;
  for (let i = 0; i < 240; i++, t += dt) {
    const f = i / 240, target = (f < 0.25 ? f / 0.25 : f < 0.75 ? 1 - (f - 0.25) / 0.25 : -1 + (f - 0.75) / 0.25) * 110 * D2R;
    const dd = (target - d) / dt; d = target;
    cal.addSweep(reading(0, d, dd, 0, 0, 0), t * 1000);
  }
  const ax = cal.axis(st.g0); if (ax.error) throw new Error(ax.error);
  const est = new SteerEstimator({ k: ax.k, g0: st.g0 });
  // Drive: repeating straight (accel) -> brake -> corner, 180 s.
  const ratio = 5, wb = 1.55;
  let v = 0, delta = d, err = [], yawErr = [], worst = 0;
  const corners = [70, -95, 45, 110, -60, 85, -40];
  for (let ci = 0; t < 185; ci++) {
    const A = corners[ci % corners.length] * D2R;
    const phases = [['acc', 5], ['brk', 1.4], ['corner', 3.2]];
    for (const [ph, dur] of phases) {
      for (let s = 0; s < dur; s += dt, t += dt) {
        let aLong = 0, target = 0;
        if (ph === 'acc') aLong = v < 25 ? 4.0 : 0;
        else if (ph === 'brk') aLong = v > 9 ? -9 : 0;
        else { target = A * Math.sin(Math.PI * s / dur) ** 2; aLong = 0.8; }
        v = Math.max(0, v + aLong * dt);
        const dd = (target - delta) / dt; delta = target;
        const r = v * Math.tan(delta / ratio) / wb / (1 + 0.002 * v * v);
        psi += r * dt;
        const m = reading(psi, delta, dd, r, aLong, v * r);
        const deg = est.update(m, t * 1000, v + gauss() * 0.2);
        if (t > 15) { const e = deg - delta * R2D; err.push(e); worst = Math.max(worst, Math.abs(e)); if (est.yawDeg !== null) yawErr.push(est.yawDeg - r * R2D); }
      }
    }
  }
  const rms = (a) => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length);
  const p95 = err.map(Math.abs).sort((a, b) => a - b)[Math.floor(err.length * 0.95)];
  console.log(`${label}: axis err ${(Math.acos(Math.min(1, Math.abs(dot(ax.k, toPhone(axis, 0, 0))))) * R2D).toFixed(2)}°  lock L ${ax.lockL}° R ${ax.lockR}°  ` +
    `steer RMS ${rms(err).toFixed(2)}°  p95 ${p95.toFixed(2)}°  max ${worst.toFixed(1)}°  yaw RMS ${rms(yawErr).toFixed(2)}°/s`);
  return { rms: rms(err), p95, worst, lockL: ax.lockL };
}

const cases = [
  run({ label: 'typical (25° column, phone skewed 12°)' }),
  run({ label: 'steep column 40°, no fused gravity', tilt: 40, hasA: false }),
  run({ label: 'shallow column 12°, 1°/s gyro bias', tilt: 12, biasDps: 1.0 }),
];
let ok = true;
for (const c of cases) if (!(c.rms < 4 && c.p95 < 8 && Math.abs(c.lockL - 110) < 6)) ok = false;
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);

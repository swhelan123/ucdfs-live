// steer.js - steering-wheel angle from a phone mounted on the steering wheel.
//
// The gyro sees wheel rotation (about the column axis k) plus the car's own
// rotation (mostly yaw about "up"). The column is tilted, so k and up are
// not parallel and the two can be separated:  w = steerRate*k + yawRate*up.
// "up" in the phone frame is the calibrated gravity direction rotated back by
// the current wheel angle. Integrating steerRate gives the angle; gyro drift
// is pulled out with gravity whenever the car is not accelerating (gravity
// then gives the absolute wheel angle), and toward 0 on straights at speed.
//
// Calibration (car stopped): wheel straight and still -> gravity reference;
// then turn to full LEFT lock, right lock and back -> column axis from the
// gyro. Left is positive. No magnetometer (motor and HV cables).
//
// Pure maths, no DOM: unit-tested in Node (test/steer.test.mjs).
const D2R = Math.PI / 180, R2D = 180 / Math.PI, G = 9.81;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => Math.hypot(a[0], a[1], a[2]);
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const unit = (a) => scale(a, 1 / (norm(a) || 1));
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
// Rodrigues: rotate v about unit axis k by th (rad).
function rotate(v, k, th) {
  const c = Math.cos(th), s = Math.sin(th), kv = dot(k, v), kx = cross(k, v);
  return [v[0] * c + kx[0] * s + k[0] * kv * (1 - c), v[1] * c + kx[1] * s + k[1] * kv * (1 - c), v[2] * c + kx[2] * s + k[2] * kv * (1 - c)];
}

// DeviceMotionEvent -> { w (rad/s), g (gravity, m/s^2), agMag, lin } in the phone frame.
// rotationRate: alpha = about z, beta = about x, gamma = about y (deg/s).
export function readMotion(e) {
  const r = e.rotationRate, ag = e.accelerationIncludingGravity, a = e.acceleration;
  if (!r || !ag || r.alpha === null || ag.x === null) return null;
  const w = [r.beta * D2R, r.gamma * D2R, r.alpha * D2R];
  const hasA = a && a.x !== null;
  // Fused gravity (accel incl. gravity minus linear accel) is cleaner than raw.
  const g = hasA ? [ag.x - a.x, ag.y - a.y, ag.z - a.z] : [ag.x, ag.y, ag.z];
  return { w, g, agMag: Math.hypot(ag.x, ag.y, ag.z), lin: hasA ? Math.hypot(a.x, a.y, a.z) : null };
}

// ── Calibration ─────────────────────────────────────────────────────────────
export class SteerCal {
  constructor() { this.reset(); }
  reset() { this.gSum = [0, 0, 0]; this.nStill = 0; this.maxW = 0; this.C = [0, 0, 0, 0, 0, 0, 0, 0, 0]; this.sweep = []; this.lastT = null; }
  addStill(m) {
    this.gSum = [this.gSum[0] + m.g[0], this.gSum[1] + m.g[1], this.gSum[2] + m.g[2]]; this.nStill++;
    this.maxW = Math.max(this.maxW, norm(m.w));
  }
  // -> { g0 } or { error }
  still() {
    if (this.nStill < 10) return { error: 'No motion data. Allow motion sensors and try again.' };
    if (this.maxW > 0.06) return { error: 'Phone moved. Hands off the wheel, car still, then tap again.' };
    return { g0: unit(this.gSum) };
  }
  addSweep(m, tMs) {
    const dt = this.lastT === null ? 0 : Math.min(0.1, Math.max(0, (tMs - this.lastT) / 1000)); this.lastT = tMs;
    const w = m.w; this.sweep.push([w, dt]);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) this.C[i * 3 + j] += w[i] * w[j];
  }
  // Column axis = principal direction of the sweep's rotation; sign so the
  // first big excursion (the LEFT turn) is positive. -> { k, lockL, lockR } or { error }
  axis(g0) {
    if (this.sweep.length < 30) return { error: 'Sweep too short. Turn full left, full right, back to centre.' };
    let k = [0.3, 0.5, 0.8];
    for (let it = 0; it < 60; it++) {
      const C = this.C; k = unit([C[0] * k[0] + C[1] * k[1] + C[2] * k[2], C[3] * k[0] + C[4] * k[1] + C[5] * k[2], C[6] * k[0] + C[7] * k[1] + C[8] * k[2]]);
    }
    let ang = 0, first = 0, mn = 0, mx = 0;
    for (const [w, dt] of this.sweep) { ang += dot(w, k) * dt; if (!first && Math.abs(ang) > 15 * D2R) first = Math.sign(ang); mn = Math.min(mn, ang); mx = Math.max(mx, ang); }
    if (!first || mx - mn < 40 * D2R) return { error: 'Turn further: full left lock, full right lock, then centre.' };
    if (first < 0) { k = scale(k, -1); [mn, mx] = [-mx, -mn]; }
    const c = Math.abs(dot(k, g0));
    if (c > 0.97) return { error: 'Column looks vertical to the phone - mount the phone flat on the wheel face.' };
    return { k, lockL: +(mx * R2D).toFixed(0), lockR: +(mn * R2D).toFixed(0) };
  }
}

// ── Running estimate ────────────────────────────────────────────────────────
const TAU_GRAV = 1.0;      // s: pull toward the gravity angle when quasi-static
const TAU_STRAIGHT = 4.0;  // s: pull toward 0 on straights at speed
export class SteerEstimator {
  // cal: { k, g0 } (unit vectors, phone frame)
  constructor(cal) {
    this.k = unit(cal.k); this.g0 = unit(cal.g0); this.c0 = dot(this.k, this.g0);
    this.q = sub(this.g0, scale(this.k, this.c0));       // gravity reference in the wheel plane
    this.inPlane = norm(this.q) > 0.3;
    this.delta = 0; this.rate = 0; this.yaw = null; this.bias = [0, 0, 0];
    this.lastT = null; this.lastFix = -Infinity; this.snapped = false;
  }
  gravityAngle(g) {
    if (!this.inPlane) return null;
    const p = sub(g, scale(this.k, dot(this.k, g)));
    if (norm(p) < 0.3 * norm(g)) return null;
    // World vectors appear rotated by -delta in the phone frame.
    return -Math.atan2(dot(this.k, cross(this.q, p)), dot(this.q, p));
  }
  // m from readMotion(); v = car speed m/s (null if unknown). Returns degrees.
  update(m, tMs, v) {
    let dt = this.lastT === null ? 0 : (tMs - this.lastT) / 1000; this.lastT = tMs;
    if (!(dt > 0 && dt < 0.2)) dt = 0;
    const w = sub(m.w, this.bias), k = this.k;
    const u = rotate(this.g0, k, -this.delta), c = dot(k, u);
    const wk = dot(w, k), wu = dot(w, u);
    let a, r = null;
    if (Math.abs(c) < 0.95) { const d = 1 - c * c; a = (wk - c * wu) / d; r = (wu - c * wk) / d; } else a = wk;
    this.delta += a * dt; this.rate = a; this.yaw = r;
    // Standstill: learn gyro bias (car stopped, wheel not moving).
    const stopped = v !== null ? v < 0.3 : (m.lin !== null && m.lin < 0.15);
    if (stopped && norm(m.w) < 0.03 && dt) this.bias = this.bias.map((b, i) => b + (m.w[i] - b) * Math.min(1, dt / 3));
    // Quasi-static: gravity is the only acceleration -> absolute wheel angle.
    const quiet = Math.abs(m.agMag - G) < 0.35 && (m.lin === null || m.lin < 0.6) &&
      (r === null || (Math.abs(r) < 0.05 && (v === null || Math.abs(r * v) < 0.4)));
    const ga = quiet || !this.snapped ? this.gravityAngle(m.g) : null;
    if (ga !== null && !this.snapped && quiet) { this.delta = ga; this.snapped = true; }
    else if (ga !== null && quiet && dt) { this.delta += wrap(ga - this.delta) * Math.min(1, dt / TAU_GRAV); this.lastFix = tMs; }
    else if (dt && v !== null && v > 8 && r !== null && Math.abs(r) < 1.5 * D2R && Math.abs(this.delta) < 30 * D2R) {
      this.delta += (0 - this.delta) * Math.min(1, dt / TAU_STRAIGHT);   // straight at speed: wheel ~ centred
    }
    return this.delta * R2D;
  }
  get deg() { return this.delta * R2D; }
  get rateDeg() { return this.rate * R2D; }
  get yawDeg() { return this.yaw === null ? null : this.yaw * R2D; }
}

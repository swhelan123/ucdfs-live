// lap.js - GPS lap timing, shared by the relay (Node) and the browser.
//
// Track definition: { name, start: Line, sectors: [Line, ...] } where
// Line = { a: [lat, lon], b: [lat, lon], dir: +1|-1 }. `dir` is the side the
// car must cross towards, so driving the wrong way over a line never counts.
// Build lines with lineAcross(points, index) from a recorded GPS trace.
//
// Feed GPS fixes in time order with update({lat, lon, at, spd}); `at` is UTC
// ms. Crossing times are interpolated between fixes, so 1 Hz phone GPS still
// gives sub-fix lap times (accuracy is limited by GPS position error).

const R = 6371000;
const MIN_LAP_MS = 10000;   // ignore re-crossings within 10 s (GPS jitter at the line)

// Local planar metres around a reference point (equirectangular - fine at track scale).
function toXY(ref, p) {
  const k = Math.cos(ref[0] * Math.PI / 180);
  return [(p[1] - ref[1]) * Math.PI / 180 * R * k, (p[0] - ref[0]) * Math.PI / 180 * R];
}
export function distM(p, q) {
  const [x, y] = toXY(p, q);
  return Math.hypot(x, y);
}

// Line across the track at points[i], perpendicular to the direction of
// travel there, halfWidth metres each side. points: [[lat, lon], ...].
export function lineAcross(points, i, halfWidth = 25) {
  const p = points[i], a = points[Math.max(0, i - 2)], b = points[Math.min(points.length - 1, i + 2)];
  const [dx, dy] = toXY(a, b);
  const n = Math.hypot(dx, dy) || 1;
  const ux = dx / n, uy = dy / n;              // travel direction
  const px = -uy * halfWidth, py = ux * halfWidth;  // perpendicular
  const k = Math.cos(p[0] * Math.PI / 180);
  const off = (x, y) => [p[0] + (y / R) * 180 / Math.PI, p[1] + (x / (R * k)) * 180 / Math.PI];
  const A = off(px, py), B = off(-px, -py);
  // dir: sign of cross(AB, travel) - crossing must go this way.
  const [abx, aby] = toXY(A, B);
  return { a: A, b: B, dir: Math.sign(abx * uy - aby * ux) || 1 };
}

// Fraction f in [0,1] along p->q where it crosses line (with the right
// direction), else null.
function crossing(line, p, q) {
  const ref = line.a;
  const [ax, ay] = [0, 0], [bx, by] = toXY(ref, line.b);
  const [px, py] = toXY(ref, p), [qx, qy] = toXY(ref, q);
  const rx = qx - px, ry = qy - py, sx = bx - ax, sy = by - ay;
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-9) return null;
  const t = ((ax - px) * sy - (ay - py) * sx) / den;   // along p->q
  const u = ((ax - px) * ry - (ay - py) * rx) / den;   // along a->b
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  if (Math.sign(sx * ry - sy * rx) !== line.dir) return null;   // wrong way
  return t;
}

export class LapEngine {
  constructor(track) { this.setTrack(track); }

  setTrack(track) {
    this.track = track && track.start ? track : null;
    this.reset();
  }

  reset() {
    this.prev = null;          // previous fix
    this.lapStart = null;      // UTC ms of current lap start (null = not started)
    this.dist = 0;             // metres since lap start
    this.trace = [];           // current lap: [dist, tMs, lat, lon, kph]
    this.sector = 0;           // next sector line index
    this.sectorStart = null;
    this.curSectors = [];
    this.laps = [];            // { n, time, sectors: [ms], startUtc, trace }
    this.best = null;          // fastest lap object
    this.bestSectors = [];     // per-sector best (theoretical best)
  }

  // Returns true if a lap completed on this fix.
  update(fix) {
    if (!this.track || !fix || typeof fix.lat !== 'number') return false;
    const p = this.prev, q = [fix.lat, fix.lon];
    this.prev = { ll: q, at: fix.at, spd: fix.spd };
    if (!p || fix.at <= p.at) return false;
    const pp = p.ll, seg = distM(pp, q);
    if (seg > 200) return false;                // GPS jump - skip, don't integrate
    let completed = false;

    const f = crossing(this.track.start, pp, q);
    if (f !== null) {
      const tCross = p.at + f * (fix.at - p.at);
      if (this.lapStart !== null && tCross - this.lapStart >= MIN_LAP_MS) {
        this.dist += seg * f;
        this.trace.push([this.dist, tCross - this.lapStart, null, null, null]);
        this.closeLap(tCross);
        completed = true;
      }
      if (this.lapStart === null || completed) {
        this.lapStart = tCross; this.dist = seg * (1 - f); this.trace = [];
        this.sector = 0; this.sectorStart = tCross; this.curSectors = [];
      } else {
        this.dist += seg;   // jitter re-crossing inside MIN_LAP_MS: just keep integrating
      }
    } else if (this.lapStart !== null) {
      this.dist += seg;
      const sl = this.track.sectors || [];
      if (this.sector < sl.length) {
        const g = crossing(sl[this.sector], pp, q);
        if (g !== null) {
          const ts = p.at + g * (fix.at - p.at);
          this.curSectors.push(ts - this.sectorStart);
          this.sectorStart = ts; this.sector++;
        }
      }
    }
    if (this.lapStart !== null)
      this.trace.push([this.dist, fix.at - this.lapStart, q[0], q[1], fix.spd == null ? null : fix.spd * 3.6]);
    return completed;
  }

  closeLap(tEnd) {
    const time = tEnd - this.lapStart;
    const sectors = this.curSectors.concat([tEnd - this.sectorStart]);
    const lap = { n: this.laps.length + 1, time, sectors, startUtc: this.lapStart, dist: this.dist, trace: this.trace };
    this.laps.push(lap);
    if (!this.best || time < this.best.time) this.best = lap;
    sectors.forEach((s, i) => { if (this.bestSectors[i] === undefined || s < this.bestSectors[i]) this.bestSectors[i] = s; });
  }

  // Elapsed ms on the best lap when it was `d` metres in.
  static timeAtDist(lap, d) {
    const tr = lap.trace;
    if (!tr.length || d > tr[tr.length - 1][0]) return null;
    let lo = 0, hi = tr.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (tr[m][0] < d) lo = m; else hi = m; }
    const [d0, t0] = tr[lo], [d1, t1] = tr[hi];
    return d1 === d0 ? t0 : t0 + (d - d0) / (d1 - d0) * (t1 - t0);
  }

  // Lat/lon of the best lap at elapsed ms (ghost car).
  static posAtTime(lap, t) {
    const tr = lap.trace.filter(r => r[2] !== null);
    if (tr.length < 2 || t > tr[tr.length - 1][1]) return null;
    let i = 1; while (i < tr.length - 1 && tr[i][1] < t) i++;
    const a = tr[i - 1], b = tr[i], f = b[1] === a[1] ? 0 : Math.min(1, Math.max(0, (t - a[1]) / (b[1] - a[1])));
    return [a[2] + f * (b[2] - a[2]), a[3] + f * (b[3] - a[3])];
  }

  // Compact live state for the driver dash (no traces).
  state(nowUtc) {
    const inLap = this.lapStart !== null;
    const elapsed = inLap ? nowUtc - this.lapStart : null;
    let delta = null;
    const gpsFresh = this.prev && nowUtc - this.prev.at < 3000;   // no delta on stale GPS
    if (inLap && this.best && gpsFresh) {
      const tb = LapEngine.timeAtDist(this.best, this.dist);
      if (tb !== null && this.dist > 50) delta = (elapsed - tb) / 1000;
    }
    const last = this.laps[this.laps.length - 1];
    const theo = this.bestSectors.length ? this.bestSectors.reduce((a, b) => a + b, 0) : null;
    return {
      n: this.laps.length + (inLap ? 1 : 0), inLap, elapsed, dist: Math.round(this.dist), sector: this.sector + 1,
      delta, last: last ? last.time : null, best: this.best ? this.best.time : null, theo,
      lastSectors: last ? last.sectors : null,
    };
  }

  // Lap list without traces (for tables / network).
  summary() {
    return this.laps.map(l => ({ n: l.n, time: l.time, sectors: l.sectors, startUtc: l.startUtc, dist: Math.round(l.dist) }));
  }
}

export const fmtLap = (ms) => {
  if (ms == null) return '—';
  const s = ms / 1000, m = Math.floor(s / 60);
  return (m ? m + ':' + (s - m * 60).toFixed(2).padStart(5, '0') : s.toFixed(2));
};

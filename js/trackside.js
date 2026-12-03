// trackside.js - engineering view. One data store fed either live (relay,
// back-filled with the current session from the server) or from a recorded
// session (replay). Everything renders "as of" a cursor time, so replay,
// video sync and live share the same code.
//
// Rendering is layered for speed: static layers (map trail, G-G rings and
// envelope, lap overlay) are drawn once to offscreen canvases and only
// redrawn when their inputs change; the per-frame work is a blit plus the
// moving parts (car dot, ghost, G trail). A requestAnimationFrame loop drives
// motion; text panels refresh at 10 Hz and only touch the DOM on change.
import { $, openFeed, httpBase, settings, store, STALE_MS, num, speedOf, bmsOn, cellMinOf, cellClass, setPill,
  warnText, tsLabel, bmsFaultList, INV_FAULTS, lastAtOrBefore, TRANSPORT, DASH_FIELDS, DASH_PAGES } from './common.js';
import { LapEngine, lineAcross, fmtLap } from './lap.js';
import { plot, showTip, hideTip, swatch, tipHtml, fmtV, openDetail, initDetail, refreshDetail } from './charts.js';
import { MapView, ATTRIBUTION } from './mapview.js';

// ── Store ───────────────────────────────────────────────────────────────────
const S = {
  samples: [], packs: [], events: [], rests: [], fixes: [], track: null, plan: { steps: [], idx: 0 },
  mode: 'live', cursor: null, bridges: null, usbUp: null, lastRx: 0,
  mapColor: 'speed', heat: 'dev', flipLat: false, sel: [], selEvent: null,
  pick: null,                          // 'start' | 'sector' while choosing a line on the map
  env: new Float32Array(36), envVer: 0, lapRange: {}, trackVer: 0,
  steer: [], dashStates: [], pits: new Map(), dash: null, dashRx: 0, dashCtl: null, car: { ratio: null, wheelbase: null },
};
let lastSteerAt = 0;
let engine = new LapEngine(null), lastFixAt = 0, lastTelAt = 0, gLongEma = 0;
const G_TAU_MS = 150;   // G-G smoothing time constant (car IMU)
let feed = null;
const pending = [];     // live messages that arrive while the current session is downloading
let backfilling = false;

const at = (m) => (typeof m.ts === 'number' ? m.ts : typeof m.rx === 'number' ? m.rx : Date.now());
const cursorTime = () => S.mode === 'live' ? liveCursor() : S.cursor;

// ── Live playout clock ──────────────────────────────────────────────────────
// Samples reach this laptop bunched up (phone network jitter). Drawing at
// the newest sample makes the G-G dot, map car and numbers jump. Smooth mode
// draws "as of" a moment D ms behind real time instead, D = the delay that
// 90% of recent samples beat (so it includes any phone/laptop clock offset),
// and moves that moment forward steadily every frame. Off = newest sample.
const play = { smooth: store.get('tsSmooth') !== '0', offs: [], D: null, last: -Infinity, buf: 0 };
function notePlayout(m) {
  const now = Date.now();
  play.offs.push([now, now - m.ts]);
  while (play.offs.length && now - play.offs[0][0] > 10000) play.offs.shift();
}
setInterval(() => {
  if (play.offs.length < 10) return;
  const o = play.offs.map(x => x[1]).sort((a, b) => a - b);
  const lo = o[Math.floor(o.length * 0.1)], p90 = o[Math.floor(o.length * 0.9)];
  const target = Math.min(p90, lo + 600) + 15;          // never buffer more than 0.6 s of jitter
  // Grow fast (avoid running dry), shrink slowly (avoid visible time jumps).
  play.D = play.D === null ? target : target > play.D ? play.D + (target - play.D) * 0.5 : play.D + (target - play.D) * 0.05;
  play.buf = Math.max(0, Math.round(play.D - lo));       // extra delay smoothing adds
}, 250);
function liveCursor() {
  const n = S.samples.length;
  if (!n) return Date.now();
  const newest = S.samples[n - 1].at;
  if (!play.smooth || play.D === null) return newest;
  let t = Math.min(newest, Date.now() - play.D);
  if (t < play.last && play.last - t < 2000) t = play.last;   // never run backwards (small D changes)
  if (newest - t > 3000) t = newest;                          // way behind (stall, clock jump): resync
  play.last = t;
  return t;
}
const sampleAt = (t) => { const i = lastAtOrBefore(S.samples, t); return i >= 0 ? S.samples[i] : null; };
const addEvent = (t, text, kind = '') => S.events.push({ at: t, text, kind });

// ── Ingest ──────────────────────────────────────────────────────────────────
function ingest(m) {
  if (m.type === 'tel' && m.s) return ingestTel(m);
  if (m.type === 'pack' && Array.isArray(m.c)) {
    const p = { at: at(m), c: m.c, T: m.T || [] };
    S.packs.push(p);
    const last = S.samples[S.samples.length - 1];
    if (last && Math.abs(last.s.torquePct || 0) < 2 && speedOf(last.s) < 1) S.rests.push({ at: p.at, c: p.c.slice() });   // sag reference
    return;
  }
  if (m.type === 'pit') { S.pits.set(m.id, { text: m.text, at: m.at || at(m), stage: 'sent', ms: null }); return addEvent(m.at || at(m), '📣 PIT: ' + m.text, 'pit'); }
  if (m.type === 'pitAck') return onPitAck(m);
  if (m.type === 'track') { S.track = m.track || null; S.trackVer++; recomputeLaps(); return; }
  if (m.type === 'plan') { S.plan = { steps: m.steps || [], idx: m.idx | 0 }; planDirty = true; return; }
  if (m.type === 'relay') { S.bridges = m.bridges; if (!m.bridges) S.usbUp = null; return; }
  if (m.type === 'bridge') { S.usbUp = m.usb; return; }
  if (m.type === 'resetLaps') { recomputeLaps(at(m)); return; }
  if (m.type === 'steer' && Array.isArray(m.p)) {
    for (const r of m.p) if (r[0] > lastSteerAt) { S.steer.push({ at: r[0], deg: r[1], rate: r[2], yaw: r[3] }); lastSteerAt = r[0]; }
    return;
  }
  if (m.type === 'camState') { S.camPhone = { ...m, rxLocal: Date.now() }; return; }
  if (m.type === 'dashState') { const d = { ...m, at: at(m) }; S.dashStates.push(d); S.dash = d; S.dashRx = Date.now(); return; }
  if (m.type === 'dash') { S.dashCtl = m; dashCtlDirty = true; return; }
  if (m.type === 'car') { S.car = { ratio: m.ratio ?? null, wheelbase: m.wheelbase ?? null }; steerSignCache.n = -1; trail.sig = ''; carDirty = true; return; }
}

function ingestTel(m) {
  const t = at(m);
  if (t <= lastTelAt) return;            // duplicates (live overlap with the downloaded session)
  lastTelAt = t;
  const prev = S.samples[S.samples.length - 1];
  const x = { at: t, s: m.s, gps: m.gps || null, imu: m.imu || null, dev: m.dev || null, tt: m.tt };
  annotate(x, prev, true, S.samples.length);
  S.samples.push(x);
  S.lastRx = Date.now();
  if (!prev) { addEvent(t, 'first sample: ' + m.s.phase); return; }
  const s = m.s, p = prev.s;
  if (s.phase !== p.phase) addEvent(t, 'phase ' + p.phase + ' → ' + s.phase);
  if (s.driveEn !== p.driveEn) addEvent(t, 'drive ' + (s.driveEn ? 'ENABLED' : 'disabled'));
  if (s.precharge !== p.precharge) addEvent(t, 'precharge ' + (s.precharge ? 'on' : 'off'));
  if (s.packWarn !== p.packWarn) addEvent(t, 'pack level ' + p.packWarn + ' → ' + s.packWarn + ' ' + warnText(s), s.packWarn ? 'warn' : '');
  if (s.errDesc !== p.errDesc) addEvent(t, 'inverter ' + p.errDesc + ' → ' + s.errDesc, s.errDesc !== 'OK' ? 'fault' : '');
  if (s.bspdFault !== p.bspdFault) addEvent(t, 'BSPD ' + (s.bspdFault ? 'FAULT' : 'cleared'), s.bspdFault ? 'fault' : '');
  if (s.ts !== p.ts && s.ts) addEvent(t, 'Tractive system ' + (p.ts || '—') + ' → ' + s.ts + ' (' + num(s.dcBus) + ' V)', s.ts === 'HV_STUCK' ? 'fault' : s.ts === 'DISCHARGING' || s.ts === 'UNKNOWN' ? 'warn' : '');
  if (s.tc && p.tc && s.tc.spin && !p.tc.spin) addEvent(t, '🌀 Wheelspin (shadow TC): ' + Math.round(s.tc.vw * 3.6) + ' km/h wheel vs ' + Math.round(s.tc.vref * 3.6) + ' km/h car, would cut ' + s.tc.cut + '%', 'warn');
  if (s.tc && p.tc && s.tc.align === 2 && p.tc.align !== 2) addEvent(t, 'Car IMU frame ready (traction monitor live)');
  if (!!s.bench !== !!p.bench) addEvent(t, s.bench ? '⚠ BENCH: BMS data is FAKED by the Teensy (until reboot / HV)' : 'Bench BMS fake off - real BMS data', 'warn');
  if (!!s.appsFault !== !!p.appsFault) addEvent(t, 'Throttle sensors ' + (s.appsFault ? 'FAULT (torque cut)' : 'OK'), s.appsFault ? 'fault' : '');
  if (typeof s.mark === 'number' && typeof p.mark === 'number' && s.mark > p.mark) addEvent(t, '★ MARK ' + s.mark + ' (driver)', 'mark');
  const b = s.bms || {}, pb = p.bms || {};
  if (b.online !== pb.online) addEvent(t, 'BMS ' + (b.online ? 'online' : 'OFFLINE'), b.online ? '' : 'fault');
  if (b.state !== pb.state) addEvent(t, 'BMS state ' + pb.state + ' → ' + b.state);
  if (b.activeFaults !== pb.activeFaults) addEvent(t, 'BMS faults 0x' + (b.activeFaults >>> 0).toString(16) + ' (' + b.faultDesc + ')', b.activeFaults ? 'fault' : '');
}

// Lap engine, track fixes, lap ranges, derived G and G envelope for one sample.
function annotate(x, prev, live, idx) {
  const g = x.gps;
  if (g && typeof g.lat === 'number' && g.at > lastFixAt) {
    lastFixAt = g.at;
    if (engine.update(g) && live) {
      const l = engine.laps[engine.laps.length - 1];
      addEvent(l.startUtc + l.time, '🏁 LAP ' + l.n + '  ' + fmtLap(l.time) + (engine.best === l ? '  (best)' : ''), 'lap');
    }
    if (live && g.acc < 30) S.fixes.push({ at: g.at, lat: g.lat, lon: g.lon, v: speedOf(x.s), thr: x.s.torquePct || 0, brk: x.s.brakeFBar || 0, drive: !!x.s.driveEn });
  }
  const inLap = engine.lapStart !== null;
  x.lapN = inLap ? engine.laps.length + 1 : 0;
  x.lapEl = inLap ? x.at - engine.lapStart : null;
  // Between 1 Hz fixes, extrapolate with wheel speed - at most 2 s past the fix.
  x.ld = inLap ? engine.dist + (g ? speedOf(x.s) / 3.6 * Math.min(2000, Math.max(0, x.at - g.at)) / 1000 : 0) : null;
  if (x.lapN) { const r = S.lapRange[x.lapN]; if (r) r[1] = idx; else S.lapRange[x.lapN] = [idx, idx]; }
  // G-G: longitudinal from wheel-speed derivative, lateral from speed x yaw rate.
  x.gLong = null; x.gLat = null;
  if (prev) {
    const dt = (x.at - prev.at) / 1000;
    if (dt > 0.005 && dt < 1) {
      const a = (speedOf(x.s) - speedOf(prev.s)) / 3.6 / dt / 9.81;
      gLongEma = gLongEma + 0.35 * (Math.max(-3, Math.min(3, a)) - gLongEma);
      x.gLong = gLongEma;
    }
  }
  if (x.imu && typeof x.imu.yaw === 'number') x.gLat = speedOf(x.s) / 3.6 * (x.imu.yaw * Math.PI / 180) / 9.81;
  // Car IMU (Teensy MPU6050, car frame learned automatically) beats the derived values when available.
  const tc = x.s.tc;
  if (tc && tc.align === 2) {
    // Low-pass (~1 Hz): at standstill the MPU6050 reads +-0.07 g of noise and
    // vibration, which made the dot (and the session envelope) twitch. The
    // car's real cornering/braking G changes more slowly than this.
    let gl = tc.ax / 9.81, gt = tc.ay / 9.81;
    const dms = prev ? x.at - prev.at : 0;
    if (prev && prev.gImu && dms > 0 && dms < 500) {
      const k = 1 - Math.exp(-dms / G_TAU_MS);
      gl = prev.gLong + (gl - prev.gLong) * k; gt = prev.gLat + (gt - prev.gLat) * k;
    }
    x.gLong = gl; x.gLat = gt; x.gImu = true;
  }
  if (x.gLat !== null && x.gLong !== null) {
    const r = Math.hypot(x.gLat, x.gLong);
    if (r < 3) {
      const b = ((Math.round(Math.atan2(x.gLong, x.gLat) / (Math.PI / 18)) % 36) + 36) % 36;
      if (r > S.env[b]) { S.env[b] = r; S.envVer++; }
    }
  }
}

function recomputeLaps(resetAt) {
  engine = new LapEngine(S.track); lastFixAt = 0; gLongEma = 0; S.lapRange = {};
  S.events = S.events.filter(e => e.kind !== 'lap');
  let prev = null;
  S.samples.forEach((x, i) => {
    if (resetAt && x.at < resetAt) { prev = x; return; }
    annotate(x, prev, false, i); prev = x;
  });
  for (const l of engine.laps) addEvent(l.startUtc + l.time, '🏁 LAP ' + l.n + '  ' + fmtLap(l.time) + (engine.best === l ? '  (best)' : ''), 'lap');
  S.events.sort((a, b) => a.at - b.at);
  lapsSig = ''; ovlSig = '';
}

function parseSession(text) {
  const msgs = [];
  for (const line of text.split('\n')) { if (!line) continue; try { msgs.push(JSON.parse(line)); } catch {} }
  msgs.sort((a, b) => at(a) - at(b));     // backfilled lines arrive out of order
  return msgs;
}

function resetStore() {
  S.samples = []; S.packs = []; S.events = []; S.rests = []; S.fixes = []; S.sel = []; S.lapRange = {};
  S.steer = []; S.dashStates = []; S.dash = null; S.pits = new Map(); lastSteerAt = 0; steerSignCache.n = -1;
  for (const v of camV) { v.ts = 0; v.reqT = null; v.missing = false; v.inflight = false; }
  S.env = new Float32Array(36); S.envVer++;
  engine = new LapEngine(S.track); lastFixAt = 0; lastTelAt = 0; gLongEma = 0;
  lapsSig = ''; ovlSig = ''; trail.sig = ''; trail.drawn = 0; trail.refitAt = 0; packBuilt = 0; view.fitted = false; mapUserMoved = false;
}

// ── Live ────────────────────────────────────────────────────────────────────
export function initTrackside() {
  buildUi();
  feed = openFeed('viewer', (m) => {
    if (m.type === 'tel' && typeof m.ts === 'number') { noteLag(Date.now() - m.ts); notePlayout(m); }
    if (backfilling) pending.push(m); else ingestLive(m);
  }, (st) => {
    linkState = st; lag.n = 0; lag.worst = 0;
    setPill($('tCloud'), 'SERVER ' + st, st === 'UP' ? 'ok' : 'stop');
    if (st === 'UP') feed.send({ type: 'camSub', on: true });
    if (st === 'BAD KEY') alert('Wrong car key');
    if (st === 'UP' && !S.samples.length && TRANSPORT === 'relay' && S.mode === 'live') loadCurrentSession();
  }, (buf) => onCamFrame(buf));
  $('tSmooth').onclick = () => { play.smooth = !play.smooth; play.last = -Infinity; store.set('tsSmooth', play.smooth ? '1' : '0'); renderSmoothBtn(); };
  renderSmoothBtn();
  requestAnimationFrame(frame);
}

// End-to-end delay: Teensy line reaching the car phone (its clock) -> here
// (this laptop's clock). Both clocks are NTP-synced, so expect ±20 ms error.
// Shown in the server pill as typical / worst of the last 5 s, plus rate.
let linkState = 'DOWN';
const lag = { ema: 0, n: 0, worst: 0, worstAt: 0, count: 0, hz: 0, since: Date.now() };
function noteLag(ms) {
  lag.ema = lag.n++ ? lag.ema + (ms - lag.ema) * 0.1 : ms;
  const now = Date.now();
  if (ms > lag.worst || now - lag.worstAt > 5000) { lag.worst = ms; lag.worstAt = now; }
  lag.count++;
}
setInterval(() => {
  const now = Date.now();
  lag.hz = Math.round(lag.count * 1000 / Math.max(1, now - lag.since)); lag.count = 0; lag.since = now;
  if (linkState !== 'UP' || !lag.n || S.mode !== 'live') return;
  const ms = Math.round(lag.ema), w = Math.round(lag.worst);
  // Negative = the bridge phone's clock runs ahead of this laptop's; the
  // absolute delay is then unknown, only its spread (worst - typical).
  const txt = ms >= 0 ? `${ms} ms (max ${w})` : `clocks off ${-ms} ms · spread ${w - ms} ms`;
  setPill($('tCloud'), `SERVER UP · ${txt} · ${lag.hz} Hz`, ms > 500 || !lag.hz ? 'warn' : 'ok');
  renderSmoothBtn();
}, 1000);

function renderSmoothBtn() {
  const b = $('tSmooth'); if (!b) return;
  b.textContent = play.smooth ? 'SMOOTH' + (play.D !== null ? ' +' + play.buf + ' ms' : '') : 'NEWEST SAMPLE';
  b.className = 'pill' + (play.smooth ? ' info' : '');
  b.title = play.smooth ? 'Drawing slightly behind real time so bunched-up samples play out evenly. Click: show the newest sample immediately (lowest delay, jumpier).'
    : 'Showing each sample as soon as it arrives. Click: smooth playback (adds a small automatic buffer).';
}
function ingestLive(m) {
  if (S.mode !== 'live' && ['tel', 'pack', 'track', 'steer', 'dashState'].includes(m.type)) return;
  ingest(m);
}

// History for the session in progress, so a laptop that joins mid-run still
// gets the full trail, laps and graphs.
async function loadCurrentSession() {
  backfilling = true;
  try {
    const r = await fetch(httpBase() + '/sessions/current?key=' + encodeURIComponent(settings.key));
    if (r.ok) for (const m of parseSession(await r.text())) ingest(m);
  } catch {}
  backfilling = false;
  for (const m of pending.splice(0)) ingestLive(m);
}

// ── Replay ──────────────────────────────────────────────────────────────────
let playing = false, playSpeed = 1;
async function listSessions() {
  const sel = $('rSession'); sel.innerHTML = '<option>loading…</option>';
  try {
    const list = await (await fetch(httpBase() + '/sessions?key=' + encodeURIComponent(settings.key))).json();
    sel.innerHTML = '';
    for (const f of list) {
      const o = document.createElement('option'); o.value = f.name;
      o.textContent = f.name.replace(/\.jsonl$/, '').replace('T', ' ').replace(/-(\d\d)-(\d\d)-\d+Z$/, ':$1:$2') + '  ' + (f.bytes / 1e6).toFixed(1) + ' MB' + (f.current ? '  (live)' : '');
      sel.appendChild(o);
    }
  } catch (e) { sel.innerHTML = '<option>' + e.message + '</option>'; }
}
async function loadReplay() {
  const name = $('rSession').value; if (!name) return;
  $('rStatus').textContent = 'downloading…';
  const r = await fetch(httpBase() + '/sessions/' + name + '?key=' + encodeURIComponent(settings.key));
  const text = await r.text();
  $('rStatus').textContent = 'processing…';
  await new Promise(res => setTimeout(res));            // let the status paint
  const msgs = parseSession(text);
  S.mode = 'replay'; playing = false;
  const keepTrack = S.track; resetStore();
  S.track = keepTrack;   // a 'track' line in the file overrides this
  engine = new LapEngine(S.track);
  for (const m of msgs) ingest(m);
  if (!S.samples.length) { $('rStatus').textContent = 'no samples in that session'; return; }
  S.cursor = S.samples[0].at;
  const tl = $('rTimeline'); tl.min = S.samples[0].at; tl.max = S.samples[S.samples.length - 1].at; tl.value = S.cursor;
  $('rStatus').textContent = S.samples.length + ' samples, ' + engine.laps.length + ' laps';
  document.body.classList.add('replay');
}
function backToLive() {
  S.mode = 'live'; playing = false; document.body.classList.remove('replay');
  resetStore(); loadCurrentSession();
}
function clampCursor(t) { return Math.max(S.samples[0].at, Math.min(S.samples[S.samples.length - 1].at, t)); }
function seek(t) {
  if (S.mode !== 'replay' || !S.samples.length) return;
  S.cursor = clampCursor(t);
  const v = $('rVideo');
  if (video.start !== null && v.duration) {
    const vt = (S.cursor - video.start - video.offset) / 1000;
    if (vt >= 0 && vt <= v.duration && Math.abs(v.currentTime - vt) > 0.3) v.currentTime = vt;
  }
}

// ── Video sync ──────────────────────────────────────────────────────────────
const video = { start: null, offset: 0 };
// MP4 'mvhd' creation time (UTC seconds since 1904). GoPro sometimes writes
// local time as UTC - the ±1 h buttons fix that.
async function mp4CreationTime(file) {
  const scan = async (blob) => {
    const b = new Uint8Array(await blob.arrayBuffer());
    for (let i = 0; i < b.length - 24; i++) {
      if (b[i] === 0x6d && b[i + 1] === 0x76 && b[i + 2] === 0x68 && b[i + 3] === 0x64) {   // 'mvhd'
        const dv = new DataView(b.buffer, b.byteOffset + i + 4);
        const secs = dv.getUint8(0) === 1 ? Number(dv.getBigUint64(4)) : dv.getUint32(4);
        if (secs > 2082844800) return (secs - 2082844800) * 1000;
      }
    }
    return null;
  };
  const MB = 8 * 1024 * 1024;
  return (await scan(file.slice(0, MB))) ?? (await scan(file.slice(Math.max(0, file.size - MB))));
}
let videoHooked = false;
async function loadVideo(file) {
  const v = $('rVideo'); v.src = URL.createObjectURL(file); v.classList.remove('hidden');
  if (!videoHooked) {
    // Scrubbing the paused video moves the data cursor (playback is followed every frame).
    v.addEventListener('seeked', () => { if (S.mode === 'replay' && video.start !== null && v.paused) S.cursor = clampCursor(video.start + video.offset + v.currentTime * 1000); });
    videoHooked = true;
  }
  video.start = (await mp4CreationTime(file)) ?? (S.samples.length ? S.samples[0].at : Date.now());
  video.offset = 0; updateVideoLabel();
}
function updateVideoLabel() {
  $('rVidInfo').textContent = video.start === null ? 'no video' :
    'video starts ' + new Date(video.start + video.offset).toISOString().slice(11, 23) + ' UTC (offset ' + (video.offset / 1000).toFixed(1) + ' s)';
}

// ── UI wiring ───────────────────────────────────────────────────────────────
function buildUi() {
  $('tMapColor').onchange = (e) => { S.mapColor = e.target.value; };
  $('tHeat').onchange = (e) => { S.heat = e.target.value; };
  $('tFlip').onclick = () => { S.flipLat = !S.flipLat; gg.sig = ''; };
  $('tSetStart').onclick = () => { S.pick = 'start'; $('tMapHint').textContent = 'Click the trail where the start/finish line is'; };
  $('tAddSector').onclick = () => { if (!S.track) return alert('Set the start line first'); S.pick = 'sector'; $('tMapHint').textContent = 'Click the trail where the next sector line is'; };
  $('tClearTrack').onclick = () => confirmTrack(null);
  $('tResetLaps').onclick = () => { if (S.mode === 'live') feed.send({ type: 'resetLaps' }); recomputeLaps(cursorTime()); };
  initMapInput(); initOverlayInput(); initDetail(); initDashUi(); initCamUi();
  $('tGG').addEventListener('click', () => openMetrics('G-forces', ['gLat', 'gLong', 'gH', 'yaw'], 'Lateral G = wheel speed × phone yaw rate. Longitudinal G = rate of change of wheel speed (wheelspin reads as extra acceleration).'));
  $('tPack').addEventListener('mousemove', onPackHover);
  $('tPack').addEventListener('mouseleave', hideTip);
  $('tPack').addEventListener('click', onPackClick);
  $('tTiles').addEventListener('click', (e) => { const el = e.target.closest('[data-tile]'); if (!el) return; const tdef = TILES[+el.dataset.tile]; if (tdef[3]) openMetrics(tdef[0], tdef[3], tdef[4] || ''); });
  for (const b of document.querySelectorAll('[data-pit]')) b.onclick = () => sendPit(b.dataset.pit);
  $('tPitSend').onclick = () => { const v = $('tPitText').value.trim(); if (v) { sendPit(v); $('tPitText').value = ''; } };
  $('tPlanSend').onclick = () => sendPlan(S.plan.idx);
  $('tPlanPrev').onclick = () => sendPlan(Math.max(0, S.plan.idx - 1));
  $('tPlanNext').onclick = () => sendPlan(S.plan.idx + 1);
  $('rList').onclick = listSessions;
  $('rLoad').onclick = loadReplay;
  $('rLive').onclick = backToLive;
  $('rPlay').onclick = () => {
    const v = $('rVideo');
    if (video.start !== null) { if (v.paused) v.play(); else v.pause(); playing = false; }
    else playing = !playing;
  };
  $('rSpeed').onchange = (e) => { playSpeed = +e.target.value; $('rVideo').playbackRate = Math.min(4, playSpeed); };
  $('rTimeline').oninput = (e) => seek(+e.target.value);
  $('rVideoFile').onchange = (e) => e.target.files[0] && loadVideo(e.target.files[0]);
  for (const b of document.querySelectorAll('[data-nudge]')) b.onclick = () => { video.offset += +b.dataset.nudge; updateVideoLabel(); seek(S.cursor); };
  $('rAlign').onclick = () => {
    const e = S.selEvent, v = $('rVideo');
    if (!e || video.start === null) return alert('Load a video, pause it on the moment of an event, then click that event in the list and press this again.');
    video.offset = e.at - video.start - v.currentTime * 1000; updateVideoLabel();
  };
  $('tEvents').addEventListener('click', (ev) => {
    const row = ev.target.closest('[data-at]'); if (!row) return;
    S.selEvent = { at: +row.dataset.at };
    for (const r of $('tEvents').children) r.classList.toggle('sel', r === row);
    seek(+row.dataset.at - 2000);
  });
  $('tLaps').addEventListener('click', (ev) => {
    const row = ev.target.closest('[data-lap]'); if (!row) return;
    const n = +row.dataset.lap;
    S.sel = S.sel.includes(n) ? S.sel.filter(x => x !== n) : S.sel.concat([n]).slice(-2);
    const l = engine.laps[n - 1]; if (l) seek(l.startUtc);
  });
  // Canvas sizes come from a ResizeObserver, so drawing never forces a layout.
  const ro = new ResizeObserver((entries) => { for (const e of entries) sizes.set(e.target, { w: e.contentRect.width, h: e.contentRect.height }); trail.sig = ''; gg.sig = ''; ovlSig = ''; });
  for (const cv of document.querySelectorAll('#trackside canvas')) ro.observe(cv);
}

// Pit message delivery: 'shown' on the dash, then ack (driver AUX1 tap), tapped
// away, cleared from trackside, or timeout (30 s, no response).
const PIT_STAGE = { shown: 'on dash', ack: 'ACKNOWLEDGED', tapped: 'tapped away on screen', cleared: 'cleared from trackside', timeout: 'NO ACK (30 s)' };
function onPitAck(m) {
  const t = at(m), p = S.pits.get(m.id) || { text: m.text, at: t - (m.ms || 0) };
  const rank = { sent: 0, shown: 1, cleared: 2, tapped: 2, timeout: 2, ack: 3 };
  if ((rank[m.stage] || 0) >= (rank[p.stage] || 0)) { p.stage = m.stage; if (m.stage !== 'shown') p.ms = m.ms; }
  if (m.stage === 'shown') p.shownMs = m.ms;
  S.pits.set(m.id, p);
  if (m.stage === 'shown') return;
  const text = m.stage === 'ack' ? '✓ Driver acknowledged "' + m.text + '" in ' + (m.ms / 1000).toFixed(1) + ' s (AUX1)'
    : m.stage === 'timeout' ? '✗ No ack for "' + m.text + '" in 30 s' : '· "' + m.text + '" ' + PIT_STAGE[m.stage];
  if (m.stage === 'ack' && m.mark !== null) {
    // The ack is an AUX1 tap, which the Teensy also counted as a marker: turn that marker into the ack.
    for (let i = S.events.length - 1; i >= 0 && i > S.events.length - 50; i--) {
      const e = S.events[i];
      if (e.kind === 'mark' && e.text.includes('MARK ' + m.mark + ' ')) { e.text = text; e.kind = 'pit'; eventsShown = -2; return; }
    }
  }
  addEvent(t, text, m.stage === 'timeout' ? 'warn' : 'pit');
  S.events.sort((a, b) => a.at - b.at); eventsShown = -2;
}
let pitStatusHtml = '';
function renderPitStatus() {
  let last = null; for (const p of S.pits.values()) if (!last || p.at > last.at) last = p;
  let html = '';
  if (last) {
    const age = Math.round((Date.now() - last.at) / 1000);
    const st = last.stage === 'ack' ? `<b style="color:var(--ok)">✓ acknowledged by driver in ${(last.ms / 1000).toFixed(1)} s</b>`
      : last.stage === 'timeout' ? '<b style="color:var(--stop)">✗ no acknowledgement</b>'
      : last.stage === 'shown' ? '<b style="color:var(--warn)">on the dash, waiting for AUX1 ack…</b>'
      : last.stage === 'sent' ? '<b style="color:var(--warn)">sent, not yet on the dash</b>'
      : PIT_STAGE[last.stage];
    html = `Last: <b>${esc(last.text)}</b> ${new Date(last.at).toLocaleTimeString()} (${age} s ago) · ${st}`;
  }
  if (html !== pitStatusHtml) { $('tPitStatus').innerHTML = html; pitStatusHtml = html; }
}
function sendPit(text) {
  if (S.mode !== 'live') return alert('Pit messages are live only');
  feed.send({ type: 'pit', text, from: 'trackside' });
}
function sendPlan(idx) {
  const steps = $('tPlanText').value.split('\n').map(s => s.trim()).filter(Boolean);
  feed.send({ type: 'plan', steps, idx: Math.min(idx, Math.max(0, steps.length - 1)) });
}
let planDirty = true;
function renderPlanEditor() {
  if (!planDirty) return; planDirty = false;
  if (document.activeElement !== $('tPlanText')) $('tPlanText').value = (S.plan.steps || []).join('\n');
  $('tPlanCur').textContent = S.plan.steps.length ? 'Driver sees step ' + (S.plan.idx + 1) + '/' + S.plan.steps.length + ': ' + S.plan.steps[S.plan.idx] : 'No plan';
}
function confirmTrack(track) {
  if (S.mode === 'live') feed.send({ type: 'track', track });
  else { S.track = track; S.trackVer++; recomputeLaps(); }
}

// ── Canvas helpers ──────────────────────────────────────────────────────────
const sizes = new WeakMap();
function canvas2d(cv) {
  const sz = sizes.get(cv) || { w: 300, h: 150 }, dpr = devicePixelRatio || 1;
  const W = Math.round(sz.w * dpr), H = Math.round(sz.h * dpr);
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, sz.w, sz.h);
  return { g, w: sz.w, h: sz.h, dpr };
}
function offscreen(layer, w, h, dpr) {
  if (!layer.cv) layer.cv = document.createElement('canvas');
  const W = Math.round(w * dpr), H = Math.round(h * dpr);
  if (layer.cv.width !== W || layer.cv.height !== H) { layer.cv.width = W; layer.cv.height = H; }
  const g = layer.cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return g;
}
function ramp(v, lo, hi, stops) {
  const f = Math.max(0, Math.min(1, (v - lo) / ((hi - lo) || 1))) * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(f)), k = f - i;
  const a = stops[i], b = stops[i + 1];
  return `rgb(${Math.round(a[0] + (b[0] - a[0]) * k)},${Math.round(a[1] + (b[1] - a[1]) * k)},${Math.round(a[2] + (b[2] - a[2]) * k)})`;
}
const SPEED_RAMP = [[40, 80, 255], [0, 200, 255], [40, 220, 90], [255, 220, 0], [255, 60, 40]];
const blit = (g, layer, w, h) => { if (layer.cv) g.drawImage(layer.cv, 0, 0, w, h); };

// ── Map (satellite + cached trail layer + per-frame car/ghost) ──────────────
const view = new MapView(() => { trail.sig = ''; });
const trail = { cv: null, sig: '', drawn: 0, viewVer: -1, refitAt: 0 };
let mapHover = null, mapDrag = null, mapUserMoved = false;
function segColor(f, lo, hi, maxB) {
  return S.mapColor === 'speed' ? ramp(f.v, lo, hi, SPEED_RAMP)
    : S.mapColor === 'throttle' ? ramp(f.thr, 0, 100, [[60, 60, 60], [40, 230, 90]])
    : S.mapColor === 'under' ? underColor(f.at)
    : ramp(f.brk, 0, maxB, [[60, 60, 60], [255, 60, 40]]);
}
function updateTrail(w, h, dpr) {
  const n = S.fixes.length;
  // Auto-fit until the user zooms/pans; refit as the trail grows.
  if (!mapUserMoved && (!view.fitted || n > trail.refitAt)) { view.fit(S.fixes); trail.refitAt = Math.ceil(n * 1.15) + 5; }
  const base = `${S.mapColor}|${w}x${h}|${S.trackVer}|${S.mode}|${view.ver}|${view.satellite}` + (S.mapColor === 'under' ? '|' + Math.floor(S.steer.length / 500) : '');
  if (trail.sig === base && n === trail.drawn) return;
  const g = offscreen(trail, w, h, dpr);
  const incremental = trail.sig === base && n > trail.drawn;
  let lo = Infinity, hi = 1, maxB = 1;
  for (const f of S.fixes) { if (f.drive && f.v > 2 && f.v < lo) lo = f.v; if (f.v > hi) hi = f.v; if (f.brk > maxB) maxB = f.brk; }
  if (!Number.isFinite(lo) || hi - lo < 5) lo = Math.max(0, hi - 5);
  let from = trail.drawn;
  if (!incremental) {
    g.fillStyle = '#0b0b0c'; g.fillRect(0, 0, w, h);
    view.drawTiles(g); from = 1;
    if (S.track) {
      const line = (l, col, label) => {
        g.strokeStyle = col; g.lineWidth = 3; g.beginPath(); g.moveTo(view.X(l.a[1]), view.Y(l.a[0])); g.lineTo(view.X(l.b[1]), view.Y(l.b[0])); g.stroke();
        g.fillStyle = col; g.font = 'bold 12px system-ui';
        g.fillText(label, Math.min(w - 30, Math.max(2, view.X(l.b[1]) + 4)), Math.min(h - 4, Math.max(12, view.Y(l.b[0]))));
      };
      line(S.track.start, '#fff', 'S/F'); (S.track.sectors || []).forEach((l, i) => line(l, '#ffd166', 'S' + (i + 1)));
    }
  }
  g.lineWidth = Math.max(2, Math.min(6, view.s / 2 ** 17 * 4)); g.lineCap = 'round';
  for (let i = Math.max(1, from); i < n; i++) {
    const a = S.fixes[i - 1], b = S.fixes[i];
    if (b.at - a.at > 5000) continue;       // gap: don't join
    g.strokeStyle = segColor(b, lo, hi, maxB);
    g.beginPath(); g.moveTo(view.X(a.lon), view.Y(a.lat)); g.lineTo(view.X(b.lon), view.Y(b.lat)); g.stroke();
  }
  trail.drawn = n; trail.sig = base;
  trail.legend = S.mapColor === 'speed' ? [lo, hi] : S.mapColor === 'under' ? 'under' : null;
}
// Car position at time t: interpolated between fixes (replay), or dead-
// reckoned from the last fix along its heading at wheel speed (live, <=1.5 s).
function carPos(t) {
  const i = lastAtOrBefore(S.fixes, t);
  if (i < 0) return null;
  const a = S.fixes[i], b = S.fixes[i + 1];
  if (b && b.at > a.at) { const f = Math.min(1, (t - a.at) / (b.at - a.at)); return [a.lat + (b.lat - a.lat) * f, a.lon + (b.lon - a.lon) * f]; }
  const p = S.fixes[i - 1];
  if (!p || a.at === p.at) return [a.lat, a.lon];
  const dt = Math.min(1500, t - a.at) / (a.at - p.at);
  return [a.lat + (a.lat - p.lat) * dt, a.lon + (a.lon - p.lon) * dt];
}
function drawMap(t) {
  const cv = $('tMap'), { g, w, h, dpr } = canvas2d(cv);
  view.setSize(w, h);
  if (S.fixes.length < 2) { g.fillStyle = '#666'; g.font = '14px system-ui'; g.fillText('Waiting for GPS (bridge: Enable GPS)', 12, 24); return; }
  const p = carPos(t);
  if (view.follow && p) view.keepInView(p[0], p[1]);
  updateTrail(w, h, dpr);
  blit(g, trail, w, h);
  const cur = sampleAt(t), bb = bestBefore(t);
  if (cur && bb && cur.lapEl !== null) {
    const gp = LapEngine.posAtTime(bb, cur.lapEl + (t - cur.at));
    if (gp) { g.strokeStyle = '#c792ea'; g.lineWidth = 3; g.beginPath(); g.arc(view.X(gp[1]), view.Y(gp[0]), 8, 0, 7); g.stroke(); }
  }
  if (p) { g.fillStyle = '#ff3b30'; g.beginPath(); g.arc(view.X(p[1]), view.Y(p[0]), 7, 0, 7); g.fill(); g.strokeStyle = '#fff'; g.lineWidth = 2; g.stroke(); }
  if (mapHover) { g.strokeStyle = '#fff'; g.lineWidth = 2; g.beginPath(); g.arc(view.X(mapHover.lon), view.Y(mapHover.lat), 6, 0, 7); g.stroke(); }
  // speed legend + attribution
  g.font = '10px system-ui'; g.textBaseline = 'alphabetic';
  if (trail.legend === 'under') {
    const lw = 160, lx = 10, ly = h - 26;
    for (let i = 0; i < lw; i++) { const e = (i / lw - 0.5) * 24; g.fillStyle = underRamp(e); g.fillRect(lx + i, ly, 1, 8); }
    g.fillStyle = '#ddd'; g.textAlign = 'left'; g.fillText('oversteer', lx, ly + 20); g.textAlign = 'right'; g.fillText('understeer', lx + lw, ly + 20);
    if (!S.car.ratio || !S.car.wheelbase) { g.textAlign = 'left'; g.fillStyle = '#ffb020'; g.fillText('set steering ratio + wheelbase (Steering card)', lx, ly - 6); }
  } else if (trail.legend) {
    const [lo, hi] = trail.legend, lw = 120, lx = 10, ly = h - 26;
    for (let i = 0; i < lw; i++) { g.fillStyle = ramp(i / lw, 0, 1, SPEED_RAMP); g.fillRect(lx + i, ly, 1, 8); }
    g.fillStyle = '#ddd'; g.textAlign = 'left'; g.fillText(Math.round(lo) + ' km/h', lx, ly + 20); g.textAlign = 'right'; g.fillText(Math.round(hi) + ' km/h', lx + lw, ly + 20);
  }
  if (view.satellite) { g.textAlign = 'right'; g.fillStyle = 'rgba(255,255,255,.7)'; g.fillText(ATTRIBUTION, w - 6, h - 6); }
  g.textAlign = 'left';
}
function nearestFix(mx, my, maxPx = 14) {
  let best = null, bd = maxPx;
  const t = cursorTime();
  for (const f of S.fixes) {
    if (S.mode === 'live' && f.at > t) break;
    const d = Math.hypot(view.X(f.lon) - mx, view.Y(f.lat) - my);
    if (d < bd) { bd = d; best = f; }
  }
  return best;
}
function initMapInput() {
  const cv = $('tMap');
  const pos = (e) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  cv.addEventListener('wheel', (e) => { e.preventDefault(); const [x, y] = pos(e); view.zoomAt(x, y, Math.exp(-e.deltaY * 0.0015)); mapUserMoved = true; }, { passive: false });
  cv.addEventListener('mousedown', (e) => { mapDrag = { p: pos(e), moved: false }; });
  window.addEventListener('mouseup', () => { setTimeout(() => { mapDrag = null; }, 0); });
  cv.addEventListener('mousemove', (e) => {
    const [x, y] = pos(e);
    if (mapDrag && (e.buttons & 1)) {
      const dx = x - mapDrag.p[0], dy = y - mapDrag.p[1];
      if (mapDrag.moved || Math.hypot(dx, dy) > 3) { view.pan(dx, dy); mapDrag.p = [x, y]; mapDrag.moved = true; mapUserMoved = true; hideTip(); return; }
    }
    const f = nearestFix(x, y);
    mapHover = f;
    if (!f) { hideTip(); return; }
    const s = sampleAt(f.at);
    showTip(e.clientX, e.clientY, `<b>${new Date(f.at).toISOString().slice(11, 23)} UTC</b>` +
      (s && s.lapN ? `<div>Lap ${s.lapN}, ${fmtLap(s.lapEl)} in · ${Math.round(s.ld)} m</div>` : '') +
      `<div>Speed <b>${f.v.toFixed(1)}</b> km/h</div><div>Torque <b>${f.thr.toFixed(0)}</b> %</div><div>Brake front <b>${f.brk.toFixed(1)}</b> bar</div>` + steerTip(f.at) +
      (S.mode === 'replay' ? '<div class="muted">click to jump here</div>' : ''));
  });
  cv.addEventListener('mouseleave', () => { mapHover = null; hideTip(); });
  cv.addEventListener('dblclick', () => { mapUserMoved = false; view.fit(S.fixes); });
  cv.addEventListener('click', (e) => {
    if (mapDrag && mapDrag.moved) return;
    if (S.pick) return onMapPick(e);
    const [x, y] = pos(e), f = nearestFix(x, y);
    if (f && S.mode === 'replay') seek(f.at);
  });
  $('tFit').onclick = () => { mapUserMoved = false; view.follow = false; $('tFollow').classList.remove('on'); view.fit(S.fixes); };
  $('tFollow').onclick = () => { view.follow = !view.follow; $('tFollow').classList.toggle('on', view.follow); if (view.follow) { mapUserMoved = true; if (view.s < 2 ** 17) view.zoomAt(view.w / 2, view.h / 2, 2 ** 17.5 / view.s); } };
  $('tSat').onclick = () => { view.satellite = !view.satellite; view.ver++; $('tSat').classList.toggle('on', view.satellite); };
  $('tSat').classList.add('on');
}
function onMapPick(ev) {
  const r = ev.target.getBoundingClientRect(), mx = ev.clientX - r.left, my = ev.clientY - r.top;
  const t = cursorTime(), fx = S.fixes.filter(f => f.at <= t), pts = fx.map(f => [f.lat, f.lon]);
  let best = -1, bd = 1e9;
  pts.forEach((p, i) => { const d = Math.hypot(view.X(p[1]) - mx, view.Y(p[0]) - my); if (d < bd) { bd = d; best = i; } });
  if (best < 0 || bd > 30) { $('tMapHint').textContent = 'Click closer to the trail'; return; }
  const line = lineAcross(pts, best);
  const track = S.pick === 'start' ? { name: 'track', start: line, sectors: [] } : { ...S.track, sectors: (S.track.sectors || []).concat([line]) };
  S.pick = null; $('tMapHint').textContent = '';
  confirmTrack(track);
}

// ── Laps ────────────────────────────────────────────────────────────────────
// Fastest lap completed before time t (what the driver could have known then).
function bestBefore(t) {
  let b = null;
  for (const l of engine.laps) if (l.startUtc + l.time <= t && (!b || l.time < b.time)) b = l;
  return b;
}
let lapsSig = '';
function renderLapNow(t) {
  const cur = sampleAt(t), bb = bestBefore(t);
  const inLap = cur && cur.lapEl !== null;
  const gpsFresh = cur && cur.gps && cur.at - cur.gps.at < 3000;
  let delta = null;
  if (inLap && gpsFresh && bb) {
    const tb = LapEngine.timeAtDist(bb, cur.ld);
    if (tb !== null && cur.ld > 50) delta = (cur.lapEl - tb) / 1000;
  }
  setText('tLapNow', inLap ? 'Lap ' + cur.lapN + '  ' + fmtLap(cur.lapEl + (t - cur.at)) : S.track ? 'Waiting for S/F crossing' : 'Set a start line on the map');
  setText('tDelta', delta === null ? '' : (delta >= 0 ? '+' : '−') + Math.abs(delta).toFixed(2));
  $('tDelta').style.color = delta === null ? '' : delta <= 0 ? 'var(--ok)' : 'var(--stop)';
}
function renderLapTable(t) {
  const laps = engine.laps.filter(l => l.startUtc + l.time <= t);
  const sig = laps.length + '|' + S.sel.join(',');
  if (sig === lapsSig) return;
  lapsSig = sig;
  const nSec = Math.max(0, ...laps.map(l => l.sectors.length));
  const best = laps.reduce((b, l) => !b || l.time < b.time ? l : b, null);
  const bestSec = []; laps.forEach(l => l.sectors.forEach((s, i) => { if (bestSec[i] === undefined || s < bestSec[i]) bestSec[i] = s; }));
  let html = '<tr><th>Lap</th><th>Time</th>' + Array.from({ length: nSec }, (_, i) => '<th>S' + (i + 1) + '</th>').join('') + '<th>Δ best</th></tr>';
  for (const l of laps.slice().reverse()) {
    const cls = (S.sel.includes(l.n) ? ' sel' : '') + (best === l ? ' best' : '');
    html += `<tr data-lap="${l.n}" class="${cls}"><td>${l.n}${S.sel.indexOf(l.n) === 0 ? ' A' : S.sel.indexOf(l.n) === 1 ? ' B' : ''}</td><td>${fmtLap(l.time)}</td>` +
      l.sectors.map((s, i) => `<td class="${s === bestSec[i] ? 'purple' : ''}">${(s / 1000).toFixed(2)}</td>`).join('') +
      `<td>${best && l !== best ? '+' + ((l.time - best.time) / 1000).toFixed(2) : ''}</td></tr>`;
  }
  if (bestSec.length) html += `<tr class="theo"><td>Theo</td><td>${fmtLap(bestSec.reduce((a, b) => a + b, 0))}</td><td colspan="${nSec + 1}"></td></tr>`;
  $('tLaps').innerHTML = html;
}

// ── Pack heatmap (DOM built once, cells updated in place) ───────────────────
let packBuilt = 0, packCells = [], packTemps = [];
function buildPack(n) {
  const segs = Math.ceil(n / 15);
  let html = '';
  for (let sgi = 0; sgi < segs; sgi++) {
    html += `<div class="seg"><div class="segl">Seg ${sgi + 1}</div><div class="cells">`;
    for (let k = sgi * 15; k < Math.min(n, sgi * 15 + 15); k++) html += `<div class="cell"><b>${k + 1}</b><span></span></div>`;
    html += `</div><div class="temps"></div></div>`;
  }
  $('tPack').innerHTML = html;
  packCells = [...$('tPack').querySelectorAll('.cell')].map(el => ({ el, txt: el.lastChild, bg: '', t: '' }));
  packTemps = [...$('tPack').querySelectorAll('.temps')].map(el => ({ el, html: '' }));
  packBuilt = n;
}
function packAtCursor() { const i = lastAtOrBefore(S.packs, cursorTime()); return i >= 0 ? S.packs[i] : null; }
function onPackHover(e) {
  const el = e.target.closest('.cell'); if (!el) return hideTip();
  const k = packCells.findIndex(c => c.el === el), p = packAtCursor(); if (k < 0 || !p) return;
  const v = p.c[k], valid = p.c.filter(x => x > 0), mean = valid.reduce((a, b) => a + b, 0) / valid.length;
  const ri = lastAtOrBefore(S.rests, cursorTime()), rest = ri >= 0 ? S.rests[ri].c[k] : null;
  const seg = Math.floor(k / 15), temps = (p.T || []).slice(seg * 15, seg * 15 + 15).filter(x => x !== null && x !== undefined);
  showTip(e.clientX, e.clientY, `<b>Cell ${k + 1}</b> (segment ${seg + 1}, position ${k % 15 + 1})` +
    `<div>Voltage <b>${v > 0 ? (v / 1000).toFixed(3) + ' V' : 'invalid'}</b></div>` +
    (v > 0 ? `<div>vs pack mean <b>${v - mean >= 0 ? '+' : ''}${Math.round(v - mean)} mV</b></div>` : '') +
    (rest && v > 0 ? `<div>sag vs rest <b>${Math.round(rest - v)} mV</b></div>` : '') +
    (temps.length ? `<div>segment temp <b>${(Math.max(...temps) / 10).toFixed(1)} °C</b></div>` : '') +
    '<div class="muted">click for this cell over time</div>');
}
function onPackClick(e) {
  const el = e.target.closest('.cell'); if (!el) return;
  const k = packCells.findIndex(c => c.el === el); if (k < 0) return;
  openSeries('Cell ' + (k + 1) + ' (segment ' + (Math.floor(k / 15) + 1) + ')', [
    packSeries('Cell ' + (k + 1), '#ff6b6b', 'V', 3, p => p.c[k] > 0 ? p.c[k] / 1000 : null),
    packSeries('Pack mean', '#4aa3ff', 'V', 3, packMean),
    packSeries('Pack min', '#777', 'V', 3, p => { const v = p.c.filter(x => x > 0); return v.length ? Math.min(...v) / 1000 : null; }),
  ], 'A cell that dips further below the mean under load and recovers slower has higher internal resistance (weak cell).', 0.05);
}
function renderPack(t) {
  const i = lastAtOrBefore(S.packs, t), p = i >= 0 ? S.packs[i] : null;
  if (!p) { if (packBuilt !== -1) { $('tPack').innerHTML = '<div class="muted">No pack data yet (needs Teensy firmware with the pack line)</div>'; packBuilt = -1; } return; }
  if (packBuilt !== p.c.length) buildPack(p.c.length);
  const ri = lastAtOrBefore(S.rests, t), rest = ri >= 0 ? S.rests[ri].c : null;
  const c = p.c, valid = c.filter(v => v > 0);
  const mean = valid.reduce((a, b) => a + b, 0) / (valid.length || 1), mn = Math.min(...valid), mx = Math.max(...valid);
  setText('tPackHead', `min ${(mn / 1000).toFixed(3)}  max ${(mx / 1000).toFixed(3)}  spread ${mx - mn} mV  avg ${(mean / 1000).toFixed(3)} V` +
    (S.heat === 'sag' ? (rest ? '  sag vs rest at ' + new Date(S.rests[ri].at).toLocaleTimeString() : '  (sag needs a rest reading: car stopped, throttle off)') : ''));
  for (let k = 0; k < c.length; k++) {
    const v = c[k], cell = packCells[k];
    let bg = '#222', txt = '—';
    if (v > 0) {
      if (S.heat === 'abs') { bg = ramp(v, 3000, 4200, [[255, 60, 40], [255, 200, 0], [40, 200, 90], [40, 140, 255]]); txt = (v / 1000).toFixed(2); }
      else if (S.heat === 'dev') { const d = v - mean; bg = d < 0 ? ramp(-d, 0, 60, [[30, 30, 30], [255, 60, 40]]) : ramp(d, 0, 60, [[30, 30, 30], [40, 140, 255]]); txt = (d >= 0 ? '+' : '') + Math.round(d); }
      else { const r = rest && rest[k] > 0 ? rest[k] - v : null; bg = r === null ? '#333' : ramp(r, 0, 150, [[30, 30, 30], [255, 160, 0], [255, 40, 40]]); txt = r === null ? '?' : String(Math.round(r)); }
    }
    if (cell.bg !== bg) { cell.el.style.background = bg; cell.bg = bg; }
    if (cell.t !== txt) { cell.txt.textContent = txt; cell.t = txt; }
  }
  packTemps.forEach((pt, sgi) => {
    const temps = (p.T || []).slice(sgi * 15, sgi * 15 + 15).map((x, j) => x === null || x === undefined ? null : [j + sgi * 15 + 1, x / 10]).filter(Boolean);
    const html = temps.map(([n, v]) => `<span style="background:${ramp(v, 15, 60, [[40, 140, 255], [40, 200, 90], [255, 200, 0], [255, 60, 40]])}">T${n} ${v.toFixed(1)}°</span>`).join('') || '<span class="muted">no temps</span>';
    if (pt.html !== html) { pt.el.innerHTML = html; pt.html = html; }
  });
}

// ── G-G (cached rings + envelope, per-frame trail) ──────────────────────────
const gg = { cv: null, sig: '', textAt: 0 };
function drawGG(t) {
  const cv = $('tGG'), { g, w, h, dpr } = canvas2d(cv);
  const cx = w / 2, cy = h / 2, R = Math.min(w, h) / 2 - 18, sc = R / 1.5, fl = S.flipLat ? -1 : 1;
  const sig = `${w}x${h}|${S.flipLat}|${S.envVer}`;
  if (gg.sig !== sig) {
    const b = offscreen(gg, w, h, dpr); b.clearRect(0, 0, w, h);
    b.strokeStyle = '#2a2a2a'; b.fillStyle = '#777'; b.font = '11px system-ui'; b.lineWidth = 1;
    for (const r of [0.5, 1.0, 1.5]) { b.beginPath(); b.arc(cx, cy, r * sc, 0, 7); b.stroke(); b.fillText(r + 'g', cx + r * sc + 2, cy - 2); }
    b.beginPath(); b.moveTo(cx - R, cy); b.lineTo(cx + R, cy); b.moveTo(cx, cy - R); b.lineTo(cx, cy + R); b.stroke();
    b.fillText('accel', cx + 4, cy - R + 10); b.fillText('brake', cx + 4, cy + R - 2); b.fillText('lat', cx + R - 18, cy - 4);
    b.strokeStyle = '#c792ea'; b.lineWidth = 1.5;       // session envelope: join neighbouring bins with data
    for (let k = 0; k < 36; k++) {
      const r0 = S.env[k], r1 = S.env[(k + 1) % 36];
      if (!r0 || !r1) continue;
      const a0 = k * Math.PI / 18, a1 = (k + 1) * Math.PI / 18;
      b.beginPath(); b.moveTo(cx + fl * Math.cos(a0) * r0 * sc, cy - Math.sin(a0) * r0 * sc); b.lineTo(cx + fl * Math.cos(a1) * r1 * sc, cy - Math.sin(a1) * r1 * sc); b.stroke();
    }
    gg.sig = sig;
  }
  blit(g, gg, w, h);
  const i1 = lastAtOrBefore(S.samples, t), i0 = Math.max(0, lastAtOrBefore(S.samples, t - 20000) + 1);
  for (let i = i0; i <= i1; i++) {
    const x = S.samples[i]; if (x.gLat === null || x.gLong === null) continue;
    g.fillStyle = `rgba(74,163,255,${0.15 + 0.6 * (x.at - (t - 20000)) / 20000})`;
    g.fillRect(cx + fl * x.gLat * sc - 2, cy - x.gLong * sc - 2, 4, 4);
  }
  const cur = i1 >= 0 ? S.samples[i1] : null;
  if (cur && cur.gLat !== null && cur.gLong !== null) {
    // Interpolate toward the next sample so the dot moves every frame.
    let gl = cur.gLat, gn = cur.gLong;
    const nx = S.samples[i1 + 1];
    if (nx && nx.gLat !== null && nx.gLong !== null && nx.at > cur.at && nx.at - cur.at < 500) {
      const f = Math.min(1, Math.max(0, (t - cur.at) / (nx.at - cur.at)));
      gl += (nx.gLat - gl) * f; gn += (nx.gLong - gn) * f;
    }
    g.fillStyle = '#ff3b30'; g.beginPath(); g.arc(cx + fl * gl * sc, cy - gn * sc, 6, 0, 7); g.fill();
    const nowMs = performance.now();
    if (!(nowMs - gg.textAt < 100)) { gg.textAt = nowMs; setText('tGGval', `lat ${gl.toFixed(2)}  long ${gn.toFixed(2)}  total ${Math.hypot(gl, gn).toFixed(2)} g`); }
  }
}

// ── Metrics, series and time charts ─────────────────────────────────────────
// Every plotted/clickable number is a metric: label, unit, decimals, colour, fn(sample).
const gpsKph = (x) => x.gps && x.gps.spd !== null && x.gps.spd !== undefined && x.gps.age < 3000 ? x.gps.spd * 3.6 : null;
const M = {
  cellMin:  ['Min cell', 'V', 3, '#ff6b6b', x => cellMinOf(x.s) === null ? null : cellMinOf(x.s) / 1000],
  cellMax:  ['Max cell', 'V', 3, '#4aa3ff', x => bmsOn(x.s) ? x.s.bms.cellMaxMv / 1000 : null],
  spread:   ['Cell spread', 'mV', 0, '#ffd166', x => cellMinOf(x.s) === null ? null : x.s.bms.cellMaxMv - x.s.bms.cellMinMv],
  dcBus:    ['Pack voltage (DC bus)', 'V', 1, '#ffd166', x => x.s.dcBus ?? null],
  speed:    ['Wheel speed (motor rpm)', 'km/h', 1, '#2ecc71', x => speedOf(x.s)],
  gpsSpeed: ['GPS speed', 'km/h', 1, '#ffffff', gpsKph],
  slip:     ['Wheel slip (approx)', '%', 0, '#ff9f43', x => { const g = gpsKph(x); return g === null || g < 5 ? null : (speedOf(x.s) - g) / g * 100; }],
  rpm:      ['Motor speed', 'rpm', 0, '#2ecc71', x => x.s.rpm ?? null],
  torque:   ['Torque command', '%', 1, '#c792ea', x => x.s.torquePct ?? null],
  brakeF:   ['Brake front', 'bar', 1, '#ff6b6b', x => x.s.brakeFBar ?? null],
  brakeR:   ['Brake rear', 'bar', 1, '#b04545', x => x.s.brakeRBar ?? null],
  apps1:    ['Throttle sensor 1', '%', 1, '#2ecc71', x => x.s.apps1Pct ?? null],
  apps2:    ['Throttle sensor 2', '%', 1, '#1f7a4a', x => x.s.apps2Pct ?? null],
  cellTmax: ['Cell temp max', '°C', 1, '#ff9f43', x => bmsOn(x.s) ? x.s.bms.tempMaxC : null],
  cellTmin: ['Cell temp min', '°C', 1, '#4aa3ff', x => bmsOn(x.s) ? x.s.bms.tempMinC : null],
  motorT:   ['Motor temp', '°C', 0, '#4aa3ff', x => x.s.motorTemp ?? null],
  invT:     ['Inverter temp', '°C', 1, '#2ecc71', x => x.s.invTemp ?? null],
  invI:     ['Inverter current (raw)', '', 0, '#ff9f43', x => x.s.invIRaw ?? null],
  gLat:     ['Lateral G', 'g', 2, '#4aa3ff', x => x.gLat],
  gLong:    ['Longitudinal G', 'g', 2, '#ff6b6b', x => x.gLong],
  gH:       ['Phone horizontal G (peak)', 'g', 2, '#ff9f43', x => x.imu ? x.imu.hMax : null],
  gV:       ['Phone vertical G', 'g', 2, '#c792ea', x => x.imu ? x.imu.v : null],
  yaw:      ['Yaw rate', '°/s', 1, '#ffd166', x => x.imu ? x.imu.yaw : null],
  tcSlip:   ['Wheelspin slip (shadow TC)', '%', 0, '#ff6b6b', x => x.s.tc && x.s.tc.align === 2 ? x.s.tc.slip * 100 : null],
  tcVw:     ['Rear wheel speed', 'km/h', 1, '#2ecc71', x => x.s.tc ? x.s.tc.vw * 3.6 : null],
  tcVref:   ['Car speed estimate (IMU)', 'km/h', 1, '#4aa3ff', x => x.s.tc && x.s.tc.align === 2 ? x.s.tc.vref * 3.6 : null],
  tcCut:    ['Shadow TC torque cut (not applied)', '%', 0, '#c792ea', x => x.s.tc ? x.s.tc.cut : null],
  tcAx:     ['Car IMU longitudinal', 'g', 2, '#ff9f43', x => x.s.tc && x.s.tc.align === 2 ? x.s.tc.ax / 9.81 : null],
  tcAy:     ['Car IMU lateral', 'g', 2, '#4aa3ff', x => x.s.tc && x.s.tc.align === 2 ? x.s.tc.ay / 9.81 : null],
  tcYaw:    ['Car IMU yaw rate', '°/s', 1, '#ffd166', x => x.s.tc && x.s.tc.align >= 1 ? x.s.tc.yaw : null],
  phoneBatt:['Bridge phone battery', '%', 0, '#2ecc71', x => x.dev ? x.dev.batt : null],
  netRtt:   ['Bridge network round-trip', 'ms', 0, '#4aa3ff', x => x.dev ? x.dev.rtt : null],
};
function sampleSeries(id) {
  const [label, unit, d, color, f] = M[id];
  return {
    label, unit, d, color,
    valueAt: (t) => { const x = sampleAt(t); if (!x) return null; const v = f(x); return v === undefined || Number.isNaN(v) ? null : v; },
    points: (t0, t1, max) => {
      const i0 = Math.max(0, lastAtOrBefore(S.samples, t0)), i1 = lastAtOrBefore(S.samples, t1);
      const out = [], step = Math.max(1, Math.floor((i1 - i0 + 1) / (max || 1)));
      for (let i = i0; i <= i1; i += step) {
        // keep peaks when decimating: take the most extreme value in the stride
        let x = S.samples[i], v = f(x);
        if (step > 1) for (let k = i + 1; k < Math.min(i1 + 1, i + step); k++) { const w = f(S.samples[k]); if (w !== null && (v === null || Math.abs(w) > Math.abs(v))) { v = w; x = S.samples[k]; } }
        out.push([x.at, v === undefined || Number.isNaN(v) ? null : v]);
      }
      return out;
    },
  };
}
function packSeries(label, color, unit, d, fv) {   // series over the 2 Hz pack lines
  return {
    label, unit, d, color,
    valueAt: (t) => { const i = lastAtOrBefore(S.packs, t); return i >= 0 ? fv(S.packs[i]) : null; },
    points: (t0, t1) => { const out = []; const i0 = Math.max(0, lastAtOrBefore(S.packs, t0)), i1 = lastAtOrBefore(S.packs, t1); for (let i = i0; i <= i1; i++) out.push([S.packs[i].at, fv(S.packs[i])]); return out; },
  };
}
const packMean = (p) => { const v = p.c.filter(x => x > 0); return v.length ? v.reduce((a, b) => a + b, 0) / v.length / 1000 : null; };

// ── Steering (optional: driver phone on the steering wheel) ─────────────────
// Points { at, deg (left +), rate, yaw (chassis yaw from the wheel phone) } at 25 Hz.
const D2R = Math.PI / 180, R2D = 180 / Math.PI;
const steerIdx = (t) => lastAtOrBefore(S.steer, t);
function steerAt(t) { const i = steerIdx(t); if (i < 0) return null; const p = S.steer[i]; return t - p.at < 300 ? p : null; }
const lr = (d) => (d >= 0 ? 'L ' : 'R ') + Math.abs(d).toFixed(0) + '°';
// Chassis yaw for a steering point: the wheel phone's own estimate, else the bridge phone's.
function yawOf(p) {
  if (p.yaw !== null && p.yaw !== undefined) return [p.yaw, 'w'];
  const x = sampleAt(p.at); return x && x.imu && typeof x.imu.yaw === 'number' ? [x.imu.yaw, 'b'] : [null, null];
}
// Yaw sign depends on how each phone sits, so match it to the steering sign
// from the data: in normal cornering, steering and yaw rate share a sign.
const steerSignCache = { n: -1, at: 0, w: 1, b: 1 };
function steerSign() {
  const c = steerSignCache;
  if (c.n >= 0 && (S.steer.length - c.n < 250 || Date.now() - c.at < 3000)) return c;
  const sum = { w: 0, b: 0 };
  for (let i = 0; i < S.steer.length; i += 4) {
    const p = S.steer[i]; if (Math.abs(p.deg) < 8) continue;
    const x = sampleAt(p.at); if (!x || speedOf(x.s) < 15) continue;
    const [y, src] = yawOf(p); if (y !== null) sum[src] += p.deg * y;
  }
  c.w = sum.w < 0 ? -1 : 1; c.b = sum.b < 0 ? -1 : 1; c.n = S.steer.length; c.at = Date.now(); c.sum = sum;
  return c;
}
// Neutral steer: the steering-wheel angle a car with no understeer would need
// for this yaw rate at this speed = ratio x atan(wheelbase x yaw / speed).
function neutralOf(p) {
  const { ratio, wheelbase } = S.car; if (!ratio || !wheelbase) return null;
  const x = sampleAt(p.at); if (!x) return null;
  const v = speedOf(x.s) / 3.6; if (v < 4) return null;
  const [yaw, src] = yawOf(p); if (yaw === null) return null;
  return steerSign()[src] * ratio * Math.atan(wheelbase * yaw * D2R / v) * R2D;
}
// + = more lock than neutral (understeer), − = less or opposite lock (oversteer).
function excessOf(p) { const n = neutralOf(p); return n === null || Math.abs(n) < 3 ? null : (p.deg - n) * Math.sign(n); }
const TC_NOTE = 'LOG ONLY - nothing here changes torque. Rear wheel speed (motor rpm) against a car-speed estimate integrated from the Teensy IMU. ' +
  'Wheelspin = wheels more than 12% and 1 m/s ahead, or accelerating 4 m/s² faster than the car. "Would cut" is what a traction controller would remove. ' +
  'The car frame is learned automatically: park still for a second (up), then a few straight accelerations/brakings (forward). Only the rear axle is sensed.';
const STEER_NOTE = 'Steering from the driver\'s phone on the wheel (left +). Neutral steer = steering ratio × atan(wheelbase × yaw rate ÷ speed): ' +
  'what a car with no understeer would need. Above neutral = understeer, below or opposite lock = oversteer. Speed is rear wheel speed, so wheelspin reads as understeer. ' +
  'Accuracy a few degrees; re-centre before each run.';
function steerSeries(label, unit, d, color, fv) {
  return {
    label, unit, d, color,
    valueAt: (t) => { const p = steerAt(t); if (!p) return null; const v = fv(p); return v === undefined ? null : v; },
    points: (t0, t1, max) => {
      const i0 = Math.max(0, steerIdx(t0)), i1 = steerIdx(t1), out = [];
      if (i1 < 0) return out;
      const step = Math.max(1, Math.floor((i1 - i0 + 1) / (max || 1)));
      for (let i = i0; i <= i1; i += step) {
        let p = S.steer[i], v = fv(p);
        if (step > 1) for (let k = i + 1; k < Math.min(i1 + 1, i + step); k++) { const w = fv(S.steer[k]); if (w !== null && w !== undefined && (v === null || v === undefined || Math.abs(w) > Math.abs(v))) { v = w; p = S.steer[k]; } }
        out.push([p.at, v === undefined ? null : v]);
      }
      return out;
    },
  };
}
const STEER = {
  steer:     () => steerSeries('Steering angle (left +)', '°', 0, '#ff9f43', p => p.deg),
  steerN:    () => steerSeries('Neutral steer', '°', 0, '#9a9aa0', neutralOf),
  steerX:    () => steerSeries('Understeer + / oversteer −', '°', 0, '#c792ea', excessOf),
  steerRate: () => steerSeries('Steering rate', '°/s', 0, '#4aa3ff', p => p.rate),
  steerYaw:  () => steerSeries('Yaw rate (wheel phone)', '°/s', 1, '#ffd166', p => p.yaw),
};
const seriesOf = (id) => STEER[id] ? STEER[id]() : sampleSeries(id);
const underRamp = (e) => e < 0 ? ramp(-e, 0, 12, [[90, 90, 90], [40, 160, 255]]) : ramp(e, 0, 12, [[90, 90, 90], [255, 150, 0]]);
function underColor(t) { const p = steerAt(t), e = p ? excessOf(p) : null; return e === null ? '#4a4a4a' : underRamp(e); }
function steerTip(t) {
  const p = steerAt(t); if (!p) return '';
  const e = excessOf(p);
  return `<div>Steering <b>${lr(p.deg)}</b>` + (e === null ? '' : ` · <b>${e >= 0 ? 'understeer' : 'oversteer'} ${Math.abs(e).toFixed(0)}°</b>`) + '</div>';
}

const RANGES = [['30s', '30 s'], ['2m', '2 min'], ['10m', '10 min'], ['lap', 'This lap'], ['all', 'Session']];
function rangeOf(k) {
  const end = cursorTime(), first = S.samples.length ? S.samples[0].at : end;
  if (k === 'all') return [first, S.mode === 'live' ? end : S.samples[S.samples.length - 1].at];
  if (k === 'lap') { const x = sampleAt(end), r = x && S.lapRange[x.lapN]; if (r) return [S.samples[r[0]].at, S.samples[r[1]].at]; }
  const span = { '30s': 30000, '2m': 120000, '10m': 600000, lap: 120000 }[k];
  return [Math.max(first, end - span), end];
}
function openSeries(title, series, note, minSpan) {
  openDetail({ title, series, note, ranges: RANGES, defaultRange: '2m', rangeOf, cursor: cursorTime, minSpan, live: true,
    seek: (t) => { if (S.mode === 'replay') seek(t); } });
}
const openMetrics = (title, ids, note) => openSeries(title, ids.map(seriesOf), note, 0);

const CHARTS = [
  ['Cell voltage', ['cellMin', 'cellMax'], 0.2],
  ['Pack voltage', ['dcBus'], 10],
  ['Speed', ['speed', 'gpsSpeed'], 10],
  ['Driver inputs', ['torque', 'brakeF'], 10],
  ['Temperatures', ['cellTmax', 'motorT', 'invT'], 10],
  ['G-forces (derived)', ['gLat', 'gLong'], 1],
  ['Traction (shadow, log only)', ['tcVw', 'tcVref'], 10, () => S.samples.length && !!S.samples[S.samples.length - 1].s.tc, ['tcVw', 'tcVref', 'tcSlip', 'tcCut'], TC_NOTE],
  ['Steering', ['steer', 'steerN'], 20, () => S.steer.length > 0, ['steer', 'steerN', 'steerX'], STEER_NOTE],
];
const WINDOW = 120000;
let chartEls = null;
function initCharts() {
  chartEls = CHARTS.map(([title, ids, minSpan, cond, detailIds, note], i) => {
    const el = $('tChart' + i), cv = el.querySelector('canvas'), series = ids.map(seriesOf);
    const c = { el, cv, series, title, minSpan, cond, legend: el.querySelector('.h span'), hoverT: null, layout: null };
    el.querySelector('.h .mono').textContent = 'click to expand';
    cv.addEventListener('mousemove', (e) => {
      if (!c.layout) return;
      const r = cv.getBoundingClientRect(), t = c.layout.tAtX(e.clientX - r.left);
      c.hoverT = t >= c.layout.t0 && t <= c.layout.t1 ? t : null;
      if (c.hoverT === null) return hideTip();
      drawChart(c, cursorTime());
      showTip(e.clientX, e.clientY, tipHtml(c.hoverT, c.series, '<div class="muted">click to expand</div>'));
    });
    cv.addEventListener('mouseleave', () => { c.hoverT = null; hideTip(); });
    el.addEventListener('click', () => openSeries(title, (detailIds || ids).map(seriesOf), note || '', minSpan));
    return c;
  });
}
function drawChart(c, t) {
  const { g, w, h } = canvas2d(c.cv);
  c.layout = plot(g, w, h, c.series, { t0: t - WINDOW, t1: t, axes: true, minSpan: c.minSpan, hoverT: c.hoverT, relTo: t });
  const html = `<b>${c.title}</b> ` + c.series.map(s => `<span class="lg">${swatch(s.color)}${s.label} <b>${fmtV(s.valueAt(t), s.d)}</b> ${s.unit}</span>`).join('');
  if (c.legendHtml !== html) { c.legend.innerHTML = html; c.legendHtml = html; }
}
function drawCharts(t) {
  if (!chartEls) initCharts();
  for (const c of chartEls) {
    const on = !c.cond || c.cond();
    if (c.on !== on) { c.el.classList.toggle('hidden', !on); c.on = on; }
    if (on) drawChart(c, t);
  }
}

// ── Lap overlay (static layer; hover crosshair with both laps' values) ──────
let ovlSig = '';
const ovl = { cv: null, A: [], B: [], a: null, b: null, Lb: null, maxD: 1, hoverD: null };
function lapSamples(n) { const r = S.lapRange[n]; return r ? S.samples.slice(r[0], r[1] + 1).filter(x => x.ld !== null) : []; }
// Lanes: speed, throttle/brake, steering (when present), time gap.
const LANES_3 = [[0, 0.45], [0.47, 0.72], null, [0.74, 1]], LANES_4 = [[0, 0.36], [0.38, 0.58], [0.60, 0.80], [0.82, 1]];
function drawOverlay(force) {
  let [a, b] = S.sel;
  if (a && !b && engine.best && engine.best.n !== a) b = engine.best.n;
  const cv = $('tOverlay'), sz = sizes.get(cv) || { w: 300, h: 150 };
  const sig = `${a}|${b}|${engine.laps.length}|${sz.w}x${sz.h}|${S.steer.length > 0}`;
  if (sig !== ovlSig) {
    ovlSig = sig;
    const dpr = devicePixelRatio || 1, w = sz.w, h = sz.h, g = offscreen(ovl, w, h, dpr);
    g.clearRect(0, 0, w, h);
    ovl.a = a; ovl.b = b; ovl.A = a ? lapSamples(a) : []; ovl.B = b ? lapSamples(b) : [];
    const L = a ? engine.laps[a - 1] : null; ovl.Lb = b ? engine.laps[b - 1] : null;
    if (!a) { g.fillStyle = '#666'; g.font = '14px system-ui'; g.fillText('Click one or two laps in the lap table (one = compare with best)', 12, 24); setText('tOvlKey', ''); }
    else {
      ovl.maxD = Math.max(L ? L.dist : 0, ovl.Lb ? ovl.Lb.dist : 0, ...ovl.A.map(x => x.ld), 1);
      const X = d => d / ovl.maxD * w;
      const hasSteer = S.steer.length > 0 && ovl.A.some(x => steerAt(x.at));
      const OVL_LANES = hasSteer ? LANES_4 : LANES_3;
      const lane = (k, v, lo, hi) => h * OVL_LANES[k][1] - (v - lo) / ((hi - lo) || 1) * h * (OVL_LANES[k][1] - OVL_LANES[k][0]);
      let vmax = 1; for (const x of ovl.A.concat(ovl.B)) vmax = Math.max(vmax, speedOf(x.s));
      ovl.vmax = vmax;
      const plotL = (arr, f, k, lo, hi, col) => { g.strokeStyle = col; g.lineWidth = 1.8; g.beginPath(); arr.forEach((x, i) => { const Y = lane(k, f(x), lo, hi); i ? g.lineTo(X(x.ld), Y) : g.moveTo(X(x.ld), Y); }); g.stroke(); };
      g.strokeStyle = '#222'; for (const ln of OVL_LANES) { if (!ln) continue; g.beginPath(); g.moveTo(0, ln[1] * h); g.lineTo(w, ln[1] * h); g.stroke(); }
      // distance ticks
      g.fillStyle = '#666'; g.font = '10px system-ui';
      for (let d = 100; d < ovl.maxD; d += 100) { const x = X(d); g.fillRect(x, h - 4, 1, 4); g.fillText(d + ' m', x + 2, h - 6); }
      plotL(ovl.A, x => speedOf(x.s), 0, 0, vmax, '#ffffff'); if (ovl.B.length) plotL(ovl.B, x => speedOf(x.s), 0, 0, vmax, '#4aa3ff');
      plotL(ovl.A, x => x.s.torquePct || 0, 1, 0, 100, '#2ecc71'); if (ovl.B.length) plotL(ovl.B, x => x.s.torquePct || 0, 1, 0, 100, '#1f7a4a');
      plotL(ovl.A, x => (x.s.brakeFBar || 0) * 3, 1, 0, 100, '#ff6b6b'); if (ovl.B.length) plotL(ovl.B, x => (x.s.brakeFBar || 0) * 3, 1, 0, 100, '#8a3030');
      ovl.dm = null;
      if (ovl.B.length && ovl.Lb) {
        const del = ovl.A.map(x => { const tb = LapEngine.timeAtDist(ovl.Lb, x.ld); return tb === null ? null : [x.ld, (x.lapEl - tb) / 1000]; }).filter(Boolean);
        const m = Math.max(0.5, ...del.map(d => Math.abs(d[1]))); ovl.dm = m;
        g.strokeStyle = '#444'; g.beginPath(); g.moveTo(0, lane(3, 0, -m, m)); g.lineTo(w, lane(3, 0, -m, m)); g.stroke();
        g.strokeStyle = '#ffd166'; g.lineWidth = 2; g.beginPath(); del.forEach(([d, v], i) => i ? g.lineTo(X(d), lane(3, v, -m, m)) : g.moveTo(X(d), lane(3, v, -m, m))); g.stroke();
        g.fillStyle = '#ffd166'; g.font = '11px system-ui'; g.fillText('time gap ±' + m.toFixed(1) + ' s (up = A slower)', 4, h * OVL_LANES[3][0] + 12);
      }
      if (hasSteer) {
        let sm = 30; for (const x of ovl.A.concat(ovl.B)) { const p = steerAt(x.at); if (p) sm = Math.max(sm, Math.abs(p.deg)); }
        g.strokeStyle = '#333'; g.beginPath(); g.moveTo(0, lane(2, 0, -sm, sm)); g.lineTo(w, lane(2, 0, -sm, sm)); g.stroke();
        const plotS = (arr, col) => { g.strokeStyle = col; g.lineWidth = 1.8; g.beginPath(); let pen = false;
          for (const x of arr) { const p = steerAt(x.at); if (!p) { pen = false; continue; } const Y = lane(2, p.deg, -sm, sm); if (pen) g.lineTo(X(x.ld), Y); else { g.moveTo(X(x.ld), Y); pen = true; } } g.stroke(); };
        plotS(ovl.A, '#ff9f43'); if (ovl.B.length) plotS(ovl.B, '#8a5a2a');
        g.fillStyle = '#ff9f43'; g.font = '11px system-ui'; g.fillText('steering ±' + Math.round(sm) + '° (up = left)', 4, h * OVL_LANES[2][0] + 12);
      }
      g.fillStyle = '#888'; g.font = '11px system-ui'; g.fillText('speed (0–' + Math.round(vmax) + ' km/h)', 4, 12); g.fillText('throttle % / brake', 4, h * OVL_LANES[1][0] + 12);
      setText('tOvlKey', `A = lap ${a} ${L ? fmtLap(L.time) : '(in progress)'} (white)` + (b ? `   B = lap ${b} ${ovl.Lb ? fmtLap(ovl.Lb.time) : ''} (blue)` : '') + '  · hover for values');
    }
    force = true;
  }
  if (!force) return;
  const { g, w, h } = canvas2d(cv);
  blit(g, ovl, w, h);
  if (ovl.hoverD !== null && ovl.a) {
    const x = ovl.hoverD / ovl.maxD * w;
    g.strokeStyle = 'rgba(255,255,255,.8)'; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke();
  }
}
const nearestByDist = (arr, d) => { let lo = 0, hi = arr.length - 1; if (hi < 0) return null; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (arr[m].ld < d) lo = m; else hi = m; } return Math.abs(arr[lo].ld - d) < Math.abs(arr[hi].ld - d) ? arr[lo] : arr[hi]; };
function initOverlayInput() {
  const cv = $('tOverlay');
  cv.addEventListener('mousemove', (e) => {
    if (!ovl.a || !ovl.A.length) return;
    const r = cv.getBoundingClientRect(), d = (e.clientX - r.left) / r.width * ovl.maxD;
    ovl.hoverD = d; drawOverlay(true);
    const a = nearestByDist(ovl.A, d), b = ovl.B.length ? nearestByDist(ovl.B, d) : null;
    const st = (x) => { const p = steerAt(x.at); return p ? ` · steer <b>${lr(p.deg)}</b>` : ''; };
    const row = (x) => x ? `<b>${speedOf(x.s).toFixed(1)}</b> km/h · thr <b>${(x.s.torquePct || 0).toFixed(0)}</b>% · brk <b>${(x.s.brakeFBar || 0).toFixed(1)}</b> bar${st(x)} · t <b>${(x.lapEl / 1000).toFixed(2)}</b> s` : '—';
    let gap = '';
    if (a && ovl.Lb) { const tb = LapEngine.timeAtDist(ovl.Lb, a.ld); if (tb !== null) { const dt = (a.lapEl - tb) / 1000; gap = `<div>Gap A−B: <b style="color:${dt > 0 ? 'var(--stop)' : 'var(--ok)'}">${dt >= 0 ? '+' : '−'}${Math.abs(dt).toFixed(2)} s</b></div>`; } }
    showTip(e.clientX, e.clientY, `<b>${Math.round(d)} m into the lap</b><div>${swatch('#fff')}A (lap ${ovl.a}): ${row(a)}</div>` + (ovl.b ? `<div>${swatch('#4aa3ff')}B (lap ${ovl.b}): ${row(b)}</div>` : '') + gap);
  });
  cv.addEventListener('mouseleave', () => { ovl.hoverD = null; drawOverlay(true); hideTip(); });
}

// ── Tiles, faults, events ───────────────────────────────────────────────────
// [label, fn(sample), class fn, metrics to chart on click, note]
const TILES = [
  ['Min cell V', x => cellMinOf(x.s) === null ? '—' : (cellMinOf(x.s) / 1000).toFixed(3), x => cellClass(cellMinOf(x.s)), ['cellMin', 'cellMax'], 'Lowest and highest cell in the pack. The dash warns below 3.00 V and calls STOP below 2.85 V (both sustained); the BMS opens the shutdown loop at 2.60 V. VTC6 minimum is 2.50 V.'],
  ['Spread mV', x => cellMinOf(x.s) === null ? '—' : String(x.s.bms.cellMaxMv - x.s.bms.cellMinMv), null, ['spread'], 'Highest minus lowest cell. Growing spread under load points at a weak cell - check the pack heatmap in sag mode.'],
  ['Tractive system', x => tsLabel(x.s)[0], x => ({ stop: 'stop', warn: 'warn' })[tsLabel(x.s)[1]] || '', ['dcBus'],
    'From the inverter\'s DC-link reading: SAFE = below 60 V with precharge off; HV_STUCK = still above 60 V 5 s after precharge went off (stuck AIR or discharge fault). Supplementary only - the TSAL and a meter are the authority, and the accumulator is always live.'],
  ['Pack V', x => num(x.s.dcBus, 1), null, ['dcBus']],
  ['Speed km/h', x => num(speedOf(x.s), 1), null, ['speed', 'gpsSpeed']],
  ['GPS km/h', x => gpsKph(x) === null ? '—' : num(gpsKph(x), 1), x => !x.gps || x.gps.age > 3000 ? 'warn' : '', ['gpsSpeed', 'speed']],
  ['Slip % (approx)', x => { const v = M.slip[4](x); return v === null ? '—' : v.toFixed(0); }, null, ['slip'], 'Rear wheel speed vs GPS speed. GPS is 1 Hz and lags, so trust trends rather than single values.'],
  ['Torque %', x => num(x.s.torquePct, 1), null, ['torque', 'brakeF', 'brakeR']],
  ['Motor / Inv °C', x => num(x.s.motorTemp) + ' / ' + num(x.s.invTemp), null, ['motorT', 'invT']],
  ['Cell °C max', x => bmsOn(x.s) ? num(x.s.bms.tempMaxC, 1) : '—', null, ['cellTmax', 'cellTmin'], 'BMS limits: 60 °C discharge, 45 °C charge, 70 °C absolute.'],
  ['BMS', x => bmsOn(x.s) ? x.s.bms.state : 'OFFLINE', x => bmsOn(x.s) && x.s.bms.state === 'DISCHARGE' ? '' : 'stop'],
  ['Inverter', x => x.s.errDesc || '—', x => x.s.errDesc && x.s.errDesc !== 'OK' ? 'stop' : ''],
  ['Drive', x => (x.s.precharge ? 'PRE' : '—') + ' / ' + (x.s.driveEn ? 'ON' : 'OFF') + (x.s.bspdFault ? ' / BSPD' : '')],
  ['Markers', x => typeof x.s.mark === 'number' ? String(x.s.mark) : '—'],
  ['Bridge phone', x => x.dev ? (x.dev.batt ?? '—') + '%' + (x.dev.chg ? '⚡' : '') + ' ' + (x.dev.net || '') : '—', x => x.dev && x.dev.batt < 20 ? 'warn' : '', ['phoneBatt', 'netRtt']],
  ['SD log', x => x.s.sd === 0 ? 'NOT RECORDING' : 'OK', x => x.s.sd === 0 ? 'stop' : ''],
  ['Steering', x => { const p = steerAt(x.at); if (!p) return '—'; const e = excessOf(p); return lr(p.deg) + (e === null ? '' : (e >= 0 ? ' · US ' : ' · OS ') + Math.abs(e).toFixed(0) + '°'); },
    null, ['steer', 'steerN', 'steerX'], STEER_NOTE],
  ['Wheelspin (shadow TC)', x => { const t = x.s.tc; if (!t) return '—'; if (t.align < 2) return t.align ? 'learning (drive straight)' : 'learning (park still)';
    return (t.spin ? 'SPIN ' : '') + Math.round(t.slip * 100) + '% · ' + t.n + ' events'; }, x => x.s.tc && x.s.tc.spin ? 'warn' : '', ['tcVw', 'tcVref', 'tcSlip', 'tcCut'], TC_NOTE],
  ['UTC', x => new Date(x.at).toISOString().slice(11, 23)],
];
let tileEls = null;
function renderTiles(x) {
  if (!tileEls) {
    $('tTiles').innerHTML = TILES.map(([l, , , m], i) => `<div class="tile${m ? ' click' : ''}" data-tile="${i}" title="${m ? 'Click for the graph and stats' : ''}"><div class="l">${l}</div><div class="v">—</div></div>`).join('');
    tileEls = [...$('tTiles').children].map(el => ({ el, v: el.lastChild, txt: '', cls: '' }));
  }
  TILES.forEach(([, f, c], i) => {
    const te = tileEls[i], txt = f(x), cls = 'tile' + (TILES[i][3] ? ' click' : '') + (c ? ' ' + c(x) : '');
    if (te.txt !== txt) { te.v.textContent = txt; te.txt = txt; }
    if (te.cls !== cls) { te.el.className = cls; te.cls = cls; }
  });
}
let faultsHtml = '';
function renderFaults(x) {
  const list = bmsFaultList(x.s.bms ? x.s.bms.activeFaults : 0);
  const inv = x.s.errDesc && x.s.errDesc !== 'OK' ? x.s.errDesc : null;
  let html = '';
  for (const f of list) html += `<div class="fault ${f.warnOnly ? 'w' : ''}"><b>BMS ${f.name}</b> ${f.warnOnly ? '(warning)' : ''}<div>${f.what}</div><div class="fix">→ ${f.fix}</div></div>`;
  if (inv) { const e = INV_FAULTS[inv] || ['Unknown inverter error.', 'Check NDrive.']; html += `<div class="fault"><b>Inverter ${inv}</b><div>${e[0]}</div><div class="fix">→ ${e[1]}</div></div>`; }
  if (x.s.ts === 'HV_STUCK') html += '<div class="fault"><b>HV still present</b><div>Precharge is off but the DC link is still above 60 V more than 5 s later: an AIR may be stuck closed, or the discharge circuit is not working.</div><div class="fix">→ Do not touch HV. Open the shutdown loop (e-stop / TSMS), check the TSAL, measure with a rated meter before anyone works on the car.</div></div>';
  if (x.s.appsFault) html += '<div class="fault"><b>Throttle sensors (APPS)</b><div>The two throttle sensors disagree by over 10%, or a signal is outside its calibrated range (unplugged, broken wire or short). Torque is cut.</div><div class="fix">→ Check the pedal-box connector and wiring; release the pedal to clear once both read normally.</div></div>';
  if (x.s.bspdFault) html += '<div class="fault"><b>BSPD</b><div>Brake and throttle pressed together for over 0.5 s; torque cut.</div><div class="fix">→ Lift the throttle below 5% to reset.</div></div>';
  html = html || '<div class="muted">No active faults</div>';
  if (html !== faultsHtml) { $('tFaults').innerHTML = html; faultsHtml = html; }
}
let eventsShown = -1, eventsSel = null;
function renderEvents(t) {
  const upto = lastAtOrBefore(S.events, t);
  const selAt = S.selEvent ? S.selEvent.at : null;
  if (upto === eventsShown && selAt === eventsSel) return;
  eventsShown = upto; eventsSel = selAt;
  const rows = S.events.slice(Math.max(0, upto - 299), upto + 1).reverse();
  $('tEvents').innerHTML = rows.map(e => `<div data-at="${e.at}" class="${e.kind}${selAt === e.at ? ' sel' : ''}">${new Date(e.at).toLocaleTimeString()}  ${e.text}</div>`).join('');
}
const textCache = new Map();
function setText(id, txt) { if (textCache.get(id) !== txt) { $(id).textContent = txt; textCache.set(id, txt); } }
const pillCache = new Map();
function pill(id, txt, cls) { const k = txt + '|' + cls; if (pillCache.get(id) !== k) { setPill($(id), txt, cls); pillCache.set(id, k); } }

// ── Driver dash: mirror of the driver's screen + remote control ─────────────
// The driver wears gloves and the iPhone is capacitive, so everything the
// driver could tap can also be done from here. AUX1 hold still works and
// takes the page back.
let dashCtlDirty = true, carDirty = true, mirrorHtml = '', steerHtml = '';
const esc = (x) => String(x ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function dashSet(set) { if (S.mode !== 'live') return alert('Dash control is live only'); feed.send({ type: 'dash', set }); }
function dashCmd(cmd) { if (S.mode !== 'live') return alert('Dash control is live only'); feed.send({ type: 'dashCmd', cmd }); }
function initDashUi() {
  const opts = Object.entries(DASH_FIELDS).map(([id, [l]]) => `<option value="${id}">${esc(l)}</option>`).join('');
  $('tCustom').innerHTML = ['Big 1', 'Big 2', 'Row 1', 'Row 2', 'Row 3', 'Row 4', 'Row 5'].map((l, i) => `<label title="${l}">${i < 2 ? '<b>' + l + '</b>' : l} <select data-slot="${i}">${opts}</select></label>`).join(' ');
  const def = DASH_PAGES[3]; [...def.big, ...def.row].forEach((id, i) => { $('tCustom').querySelector(`[data-slot="${i}"]`).value = id; });
  for (const b of document.querySelectorAll('[data-dpage]')) b.onclick = () => dashSet({ page: b.dataset.dpage === 'aux' ? null : +b.dataset.dpage });
  $('tCustomSend').onclick = () => {
    const v = [...$('tCustom').querySelectorAll('select')].map(x => x.value);
    dashSet({ custom: { big: v.slice(0, 2), row: v.slice(2) }, page: 3 });
  };
  $('tDashDark').onclick = () => dashSet({ sun: false });
  $('tDashSun').onclick = () => dashSet({ sun: true });
  $('tDashLock').onclick = () => dashSet({ lock: !(S.dashCtl && S.dashCtl.lock) });
  $('tDashDismiss').onclick = () => dashCmd('dismissPit');
  $('tDashRecentre').onclick = () => { if (confirm('Re-centre steering now? Car must be stopped with the wheel dead straight and hands off.')) dashCmd('recentre'); };
  $('tDashReload').onclick = () => { if (confirm('Reload the driver dash? On iPhone, steering stops until someone taps WHEEL → Allow motion sensors.')) dashCmd('reload'); };
  $('tCarSave').onclick = () => {
    const ratio = parseFloat($('tRatio').value), wheelbase = parseFloat($('tWheelbase').value);
    const car = { ratio: Number.isFinite(ratio) ? ratio : null, wheelbase: Number.isFinite(wheelbase) ? wheelbase : null };
    feed.send({ type: 'car', ...car });
    S.car = car; steerSignCache.n = -1; trail.sig = ''; ovlSig = '';
  };
}
function renderDashCtl() {
  if (!dashCtlDirty) return; dashCtlDirty = false;
  const c = S.dashCtl || {};
  for (const b of document.querySelectorAll('[data-dpage]')) b.classList.toggle('on', b.dataset.dpage === 'aux' ? c.page === null || c.page === undefined : +b.dataset.dpage === c.page);
  $('tDashDark').classList.toggle('on', c.sun === false); $('tDashSun').classList.toggle('on', c.sun === true);
  $('tDashLock').classList.toggle('on', !!c.lock); $('tDashLock').textContent = c.lock ? 'Screen touches IGNORED' : 'Ignore screen touches';
  if (c.custom) [...c.custom.big, ...c.custom.row].forEach((id, i) => { const el = $('tCustom').querySelector(`[data-slot="${i}"]`); if (el && document.activeElement !== el) el.value = id; });
}
function renderMirror(t) {
  let d = null, age = null;
  if (S.mode === 'live') { d = S.dash; age = S.dashRx ? Date.now() - S.dashRx : null; }
  else { const i = lastAtOrBefore(S.dashStates, t); if (i >= 0) { d = S.dashStates[i]; age = t - d.at; } }
  setText('tDashAge', d ? (age > 3000 ? 'dash phone silent ' + Math.round(age / 1000) + ' s' : 'live from the dash phone') : '');
  let html;
  if (!d) html = '<div class="muted">The driver dash has not reported yet (it reports when open on the iPhone).</div>';
  else {
    const stale = age > 3000;
    const flags = [d.vis === 'hidden' ? '<span class="pill stop">DASH NOT ON SCREEN</span>' : '',
      d.wake && !d.wake.ok ? `<span class="pill stop" title="${esc(d.wake.err)}">SCREEN MAY SLEEP · tap the dash</span>` : d.wake ? `<span class="pill ok">screen held (${d.wake.lock ? 'wake lock' : 'video'})</span>` : '', d.lock ? '<span class="pill info">touch locked</span>' : '',
      d.sun ? '<span class="pill">sunlight</span>' : '', d.wheel ? `<span class="pill ${d.wheel.stage === 'run' && d.wheel.motion ? 'ok' : 'warn'}">wheel ${d.wheel.stage === 'run' && d.wheel.deg !== null ? lr(d.wheel.deg) : d.wheel.motion ? d.wheel.stage : 'no motion'}</span>` : ''].join('');
    const pills = (d.pills || []).map(p => `<span class="pill">${esc(p)}</span>`).join('') + (d.page ? `<span class="pill ${d.src === 'trackside' ? 'info' : ''}">${esc(d.page)}${d.src === 'trackside' ? ' (trackside)' : ' (AUX1)'}</span>` : '');
    let body = '';
    if (d.mode === 'offline') body = `<div class="mwhat" style="color:var(--stop)">${esc(d.what)}</div><div class="mhow">${esc(d.how)}</div>`;
    else if (d.mode === 'bringup') body = `<div class="msteps">${(d.steps || []).map(([n, ok]) => `<span class="${ok ? 'ok' : ''}">${ok ? '✓' : '○'} ${esc(n)}</span>`).join('')}</div>` +
      `<div class="mwhat">${esc(d.what)}</div><div class="mhow">${esc(d.how)}</div><div class="msteps">${(d.checks || []).map(([l, ok]) => `<span class="${ok ? 'ok' : 'bad'}">${ok ? '✓' : '✗'} ${esc(l)}</span>`).join('')}</div>`;
    else body = `<div class="mbig">${(d.big || []).map(([l, v, c]) => `<div><b style="color:${c ? 'var(--' + c + ')' : 'inherit'}">${esc(v)}</b><span>${esc(l)}</span></div>`).join('')}</div>` +
      `<div class="mrow">${(d.row || []).map(([l, v]) => `<div><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join('')}</div>`;
    html = `<div class="mscreen${d.sun ? ' msun' : ''}${d.lvl === 2 ? ' mstop' : d.lvl === 1 ? ' mwarn' : ''}${stale ? ' mstale' : ''}">` +
      `<div class="mstrip">${pills}</div>` + (d.banner ? `<div class="mbanner" style="color:var(--${d.bannerKind || 'warn'})">${esc(d.banner)}</div>` : '') + body +
      (d.plan ? `<div class="mplan">${esc(d.plan)}</div>` : '') + (d.pit ? `<div class="mpit">${esc(d.pit)}</div>` : '') + `</div><div class="mflags">${flags}</div>` +
      (d.wheel && d.wheel.msg ? `<div class="muted" style="font-size:12px">Wheel: ${esc(d.wheel.msg)}</div>` : '');
  }
  if (html !== mirrorHtml) { $('tMirror').innerHTML = html; mirrorHtml = html; }
}
function renderSteerCard(t) {
  if (carDirty) {
    carDirty = false;
    if (document.activeElement !== $('tRatio')) $('tRatio').value = S.car.ratio ?? '';
    if (document.activeElement !== $('tWheelbase')) $('tWheelbase').value = S.car.wheelbase ?? '';
  }
  let html;
  if (!S.steer.length) html = 'No steering data. To use it: phone on the wheel, driver dash → tap the <b>WHEEL</b> pill → turn on and calibrate (car stopped).';
  else {
    const p = steerAt(t), last = S.steer[S.steer.length - 1], sg = steerSign();
    const src = p ? (p.yaw !== null && p.yaw !== undefined ? 'wheel phone' : 'bridge phone') : '—';
    html = `Now <b>${p ? lr(p.deg) : '—'}</b>` + (p ? ` · rate ${Math.round(p.rate)}°/s` : '') +
      (S.mode === 'live' ? ` · last sample ${((Date.now() - last.at) / 1000).toFixed(1)} s ago` : '') +
      `<br>Yaw source: ${src}, sign auto-matched to steering (${sg.sum && Math.abs(sg.sum.w) + Math.abs(sg.sum.b) > 0 ? 'checked' : 'needs some cornering first'})` +
      (!S.car.ratio || !S.car.wheelbase ? '<br><span style="color:var(--warn)">Set steering ratio and wheelbase for understeer/oversteer.</span>' : '');
  }
  if (html !== steerHtml) { $('tSteerStatus').innerHTML = html; steerHtml = html; }
}

// ── Cameras ─────────────────────────────────────────────────────────────────
// Live: binary frames [float64 UTC ms][uint8 camera id][JPEG] from the relay
// (0 = driver view, 1 = forward view). Replay: the recorded frame nearest the
// cursor, per camera, fetched from the server.
const CAM_LABEL = ['Driver', 'Forward'];
const mkCamV = () => ({ url: null, ts: 0, frames: 0, bytes: 0, fps: 0, kbps: 0, inflight: false, reqT: null, missing: false, w: 0, h: 0, seen: 0 });
const camV = [mkCamV(), mkCamV()];
let camStatAt = 0;
// Decode off-screen first, then swap: the visible image never blanks or
// shows a half-drawn frame, and a frame that finishes decoding after a
// newer one has arrived is thrown away instead of shown out of order.
function showFrame(id, blob, ts) {
  const v = camV[id], url = URL.createObjectURL(blob), seq = (v.seq = (v.seq || 0) + 1);
  const pre = new Image(); pre.src = url;
  (pre.decode ? pre.decode() : new Promise((ok, no) => { pre.onload = ok; pre.onerror = no; })).then(() => {
    if (seq < (v.shown || 0)) { URL.revokeObjectURL(url); return; }   // a newer frame is already up
    v.shown = seq;
    const img = $('cImg' + id), old = v.url;
    v.url = url; v.ts = ts; v.w = pre.naturalWidth; v.h = pre.naturalHeight;
    img.src = url; img.classList.remove('hidden'); $('cNone' + id).classList.add('hidden');
    if (old) setTimeout(() => URL.revokeObjectURL(old), 1000);
  }, () => URL.revokeObjectURL(url));
}
function onCamFrame(buf) {
  if (S.mode !== 'live' || buf.byteLength < 12) return;
  const dv = new DataView(buf), ts = dv.getFloat64(0, true), id = dv.getUint8(8);
  if (id > 1) return;
  const v = camV[id]; v.frames++; v.bytes += buf.byteLength; v.seen = Date.now();
  showFrame(id, new Blob([new Uint8Array(buf, 9)], { type: 'image/jpeg' }), ts);
}
async function fetchCamFrame(id, t) {
  const v = camV[id], name = $('rSession').value; if (!name || v.inflight) return;
  v.inflight = true; v.reqT = t;
  try {
    const r = await fetch(httpBase() + '/sessions/' + name + '/cam?cam=' + id + '&t=' + Math.round(t) + '&key=' + encodeURIComponent(settings.key));
    if (r.ok) { v.missing = false; v.seen = Date.now(); const ts = Number(r.headers.get('x-ts')); if (ts !== v.ts) showFrame(id, await r.blob(), ts); }
    else v.missing = true;
  } catch { v.missing = true; }
  v.inflight = false;
}
function initCamUi() {
  $('cOn').onclick = () => dashSet({ cam: !(S.dashCtl && S.dashCtl.cam) });
  $('cQ').onchange = (e) => dashSet({ camQ: e.target.value });
  $('cSrc').onchange = (e) => dashSet({ camSrc: e.target.value });
  $('cRec').onclick = () => dashSet({ camRec: !(S.dashCtl && S.dashCtl.camRec !== false) });
  $('cLevel').onchange = (e) => dashSet({ camLevel: +e.target.value });
  const full = () => { const el = $('cPair'); (el.requestFullscreen || el.webkitRequestFullscreen).call(el); };
  $('cFull').onclick = full; $('cFullR').onclick = full;
  for (const id of [0, 1]) $('cImg' + id).parentElement.ondblclick = (e) => { const el = e.currentTarget; (el.requestFullscreen || el.webkitRequestFullscreen).call(el); };
}
function camOff(id, text) { $('cImg' + id).classList.add('hidden'); $('cNone' + id).classList.remove('hidden'); setText('cNone' + id, text); }
// Status of the phone feeding camera `id`: the dash phone (dashState) or a
// spare phone in camera mode (camState).
function camSource(id) {
  const dc = S.dash && S.dash.cam, cp = S.camPhone && Date.now() - S.camPhone.rxLocal < 5000 ? S.camPhone : null;
  if (cp && cp.cam && cp.cam.id === id) return { who: 'spare phone', st: cp.cam, want: cp.want };
  if (dc && Array.isArray(dc.cams)) {
    const k = id === 0 ? 'front' : 'rear';
    if ((dc.run || []).includes(k) || dc.cams[id].on) return { who: 'dash phone', st: dc.cams[id], want: dc.want, both: dc.both, src: dc.src };
  } else if (dc && id === 0) return { who: 'dash phone', st: dc, want: dc.want };
  return null;
}
function renderCam(t) {
  const c = S.dashCtl || {}, now = Date.now();
  if (now - camStatAt >= 1000) { for (const v of camV) { v.fps = v.frames; v.kbps = Math.round(v.bytes * 8 / 1000); v.frames = 0; v.bytes = 0; } camStatAt = now; }
  setText('cOn', c.cam ? 'Camera ON' : 'Camera off'); $('cOn').classList.toggle('on', !!c.cam);
  setText('cRec', c.camRec === false ? 'Not recording' : 'Recording'); $('cRec').classList.toggle('on', c.camRec !== false);
  if (document.activeElement !== $('cQ') && c.camQ) $('cQ').value = c.camQ;
  if (document.activeElement !== $('cSrc')) $('cSrc').value = c.camSrc || 'front';
  if (document.activeElement !== $('cLevel')) $('cLevel').value = String(c.camLevel || 0);
  const live = S.mode === 'live', dc = S.dash && S.dash.cam;
  // Show the forward view when it's expected or has had frames recently.
  const fwdExpected = live ? (c.camSrc === 'rear' || c.camSrc === 'both' || !!camSource(1) || now - camV[1].seen < 10000)
    : !camV[1].missing || now - camV[1].seen < 3000;
  const drvExpected = live ? (c.camSrc !== 'rear' || !!(camSource(0) && camSource(0).who === 'spare phone') || now - camV[0].seen < 10000) : true;
  $('cView1').classList.toggle('hidden', !fwdExpected);
  $('cView0').classList.toggle('hidden', !drvExpected);
  $('cPair').classList.toggle('two', fwdExpected && drvExpected);
  const stats = [];
  for (const id of [0, 1]) {
    const v = camV[id], src = camSource(id), st = src && src.st;
    let sub = '';
    if (live) {
      const age = v.ts ? now - v.ts : null;
      const rate = v.kbps > 999 ? (v.kbps / 1000).toFixed(1) + ' Mb/s' : v.kbps + ' kb/s';
      if (age !== null && age < 3000) stats.push(`${CAM_LABEL[id]} ${v.fps} fps · ${rate} · delay ${(age / 1000).toFixed(1)} s`);
      if (age === null || age > 3000) {
        let msg = c.cam ? (age ? 'No frames for ' + Math.round(age / 1000) + ' s' : 'Waiting for the phone…') : 'Camera off. Turn it on below (or the CAM pill on the dash).';
        if (c.cam && st && !st.on) msg = src.who + ': camera not started' + (st.err ? ' (' + st.err + ')' : '') + (src.who === 'dash phone' ? ' - tap the dash' : ' - tap Start on that phone');
        camOff(id, msg);
      }
      if (st) sub = src.who + (st.label ? ' · ' + st.label : '') + (st.lens ? ' · lens: ' + st.lens : '') + (id === 1 && st.focus ? ' · focus: ' + st.focus : '') + (v.w ? ' · ' + v.w + '×' + v.h : '') + (st.jq ? ' · jpeg ' + Math.round(st.jq * 100) + (st.scale < 1 ? ' @' + Math.round(st.scale * 100) + '% size' : '') : '') + (v.fps ? ' · ' + Math.round(v.kbps / 8 / Math.max(1, v.fps)) + ' kB/frame' : '');
      if (id === 1 && src && src.src === 'both' && src.both === false) sub += ' · this phone runs one camera at a time - driver view off (use a spare phone for it)';
      if (id === 0 && dc && dc.src === 'both' && dc.both === false && (!src || src.who === 'dash phone')) camOff(0, 'The dash phone can only run one camera at a time, so it is sending the forward view. For both, put a spare phone in Camera mode.');
    } else {
      if (v.reqT === null || Math.abs(t - v.reqT) > 40) fetchCamFrame(id, t);
      sub = v.missing ? 'no recorded frame here' : v.ts ? 'frame ' + new Date(v.ts).toISOString().slice(11, 23) + ' UTC (' + ((v.ts - t) / 1000).toFixed(2) + ' s)' : '';
      if (v.missing) camOff(id, 'No ' + CAM_LABEL[id].toLowerCase() + ' camera recorded at this point of the session.');
    }
    setText('cSub' + id, sub);
  }
  setText('cStat', live ? (stats.join('  |  ') + (stats.length && c.camRec !== false ? ' · ● REC' : '') || (c.cam ? 'waiting for frames…' : 'off')) : '');
}

// ── Frame loop ──────────────────────────────────────────────────────────────
let lastFrame = 0, lastMed = 0, lastSlow = 0, lastTlUpdate = 0, lastChart = 0;
function frame(now) {
  requestAnimationFrame(frame);
  const dt = lastFrame ? now - lastFrame : 0; lastFrame = now;
  if (document.hidden) return;
  // Replay cursor: follow the video while it plays, else play at speed.
  if (S.mode === 'replay' && S.samples.length) {
    const v = $('rVideo');
    if (video.start !== null && !v.paused) S.cursor = clampCursor(video.start + video.offset + v.currentTime * 1000);
    else if (playing) { S.cursor = clampCursor(S.cursor + dt * playSpeed); if (S.cursor >= S.samples[S.samples.length - 1].at) playing = false; }
    if (now - lastTlUpdate > 100 && document.activeElement !== $('rTimeline')) { $('rTimeline').value = S.cursor; lastTlUpdate = now; }
  }
  const t = cursorTime();
  if (t === null || t === undefined) return;
  // Live, newest-sample mode: the car glides between samples - advance the
  // map time by how long ago the newest sample arrived (capped). Smooth mode
  // already moves t every frame.
  drawMap(S.mode === 'live' && !play.smooth ? t + sinceNewest(now) : t);
  drawGG(t);
  if (now - lastChart > 50) { lastChart = now; drawCharts(t); }
  if (now - lastMed > 100) { lastMed = now; medium(t); }
  if (now - lastSlow > 400) { lastSlow = now; renderLapTable(t); drawOverlay(); renderPlanEditor(); }
}
let seenCount = 0, seenAt = 0;
function sinceNewest(now) {
  if (S.samples.length !== seenCount) { seenCount = S.samples.length; seenAt = now; }
  return Math.min(250, now - seenAt);
}
function medium(t) {
  const live = S.mode === 'live';
  const age = S.lastRx ? Date.now() - S.lastRx : Infinity;
  const stale = live && (age > STALE_MS || !S.samples.length);
  pill('tLink', !live ? 'REPLAY' : stale ? (S.bridges === 0 ? 'CAR OFFLINE' : 'NO DATA') : 'LIVE', !live ? 'info' : stale ? 'stop' : 'ok');
  if (!live) pill('tUsb', 'RECORDED', '');
  else pill('tUsb', S.bridges === 0 ? 'BRIDGE OFF' : S.usbUp === false ? 'USB DOWN' : S.usbUp ? 'USB UP' : 'USB —', S.usbUp ? 'ok' : S.usbUp === false || S.bridges === 0 ? 'stop' : '');
  setText('tAge', live ? (S.lastRx ? 'updated ' + (age / 1000).toFixed(1) + ' s ago' : '') : new Date(t).toISOString().replace('T', ' ').slice(0, 23) + ' UTC');
  const x = sampleAt(t);
  if (!x) return;
  const w = warnText(x.s);
  pill('tPhase', x.s.phase + (x.s.driveEn ? ' · ON' : ''), x.s.phase === 'ERROR' ? 'stop' : x.s.phase === 'DRIVE' ? 'ok' : '');
  { const [tt, tc] = tsLabel(x.s); pill('tTs', tt, tc); }
if (x.s.bench) pill('tWarn', 'BENCH: FAKE BMS DATA', 'stop'); else pill('tWarn', w || 'PACK OK', x.s.packWarn === 2 ? 'stop' : x.s.packWarn === 1 ? 'warn' : 'ok');
  renderTiles(x); renderFaults(x); renderLapNow(t); renderEvents(t); renderPack(t);
  refreshDetail(); renderPitStatus(); renderMirror(t); renderDashCtl(); renderSteerCard(t); renderCam(t);
}

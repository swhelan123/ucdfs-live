// driver.js - the mounted iPhone. Bring-up checklist until drive is enabled,
// then pages (AUX1 hold cycles). Warnings and pit messages override all.
import { $, openFeed, STALE_MS, store, num, speedOf, bmsOn, cellMinOf, cellClass, cellV, COLOR, setPill,
  warnText, tsLabel, dischargeEta, fmtClock, BMS_WARNING_ONLY, RTD_HOLD_S, PEDAL_REST_PCT, DASH_FIELDS, DASH_PAGES, TEENSY_PAGES, wake } from './common.js';
import { fmtLap } from './lap.js';
import { readMotion, SteerCal, SteerEstimator } from './steer.js';
import { DriverCam } from './cam.js';

let last = null, lastRx = 0, usbUp = null, bridges = null, plan = { steps: [], idx: 0 };
const recent = [];                     // {at, dcBus} last few seconds, for "bus settled"
let lastMark = null, markToastUntil = 0;
let pit = null, pitUntil = 0, pitShownAt = 0, ackToastUntil = 0;
const PIT_SHOW_MS = 30000;   // a pit message stays up until acknowledged, at most this long
let stintStart = 0, wasDriving = false;
let peakTorque = 0, peakAt = 0;
let rtdSince = 0, rtdAborted = false;
let lastTs = null, safeSince = 0;


let feed = null;
// Trackside remote control (gloves can't work an iPhone screen). The relay
// keeps the state; each field carries a sequence number so a broadcast of one
// field never undoes a local change to another (e.g. the driver's own tap).
let ctl = { page: null, sun: null, custom: null, lock: false, cam: false, camQ: 'med', camLevel: 0, camSrc: 'front', seq: {} };
let cams = null;          // { front: driver view (id 0), rear: forward view (id 1) }
let camBoth = null;       // can this phone run both at once? null = not tried yet
const applied = {};
let pageOverride = null;               // { page, teensyPage } until AUX1 changes the Teensy page
const view = {};                       // what is on screen, reported to trackside

export function initDriver() {
  feed = openFeed('viewer', (m) => {
    if (m.type === 'tel') onSample(m);
    else if (m.type === 'bridge') { usbUp = m.usb; render(); }
    else if (m.type === 'relay') { bridges = m.bridges; if (!bridges) { usbUp = null; last = null; lastRx = 0; } render(); }
    else if (m.type === 'pit') {
      pit = m; pitShownAt = Date.now(); pitUntil = pitShownAt + PIT_SHOW_MS;
      pitAck('shown'); render();
    }
    else if (m.type === 'plan') { plan = m; render(); }
    else if (m.type === 'dash') applyCtl(m);
    else if (m.type === 'dashCmd') runCmd(m.cmd);
  }, (st) => { if (st === 'BAD KEY') alert('Wrong car key'); });
  initCam();
  // Sunlight mode: tap the top strip (before driving) to toggle.
  if (store.get('sun') === '1') document.body.classList.add('sun');
  $('dStrip').addEventListener('click', () => {
    if (ctl.lock) return;
    const on = document.body.classList.toggle('sun'); store.set('sun', on ? '1' : '0'); report();
  });
  $('dPit').addEventListener('click', () => { if (ctl.lock) return; pitAck('tapped'); pitUntil = 0; render(); });   // tap to dismiss
  setInterval(() => { if (pit && pitUntil && Date.now() >= pitUntil) { pitAck('timeout'); pitUntil = 0; render(); } }, 500);
  initWheel();
  setInterval(render, 200);
  setInterval(report, 500);
}

function applyCtl(m) {
  ctl = { page: m.page ?? null, sun: m.sun ?? null, custom: m.custom || null, lock: !!m.lock,
    cam: !!m.cam, camQ: m.camQ || 'med', camLevel: m.camLevel | 0, camSrc: m.camSrc || 'front', seq: m.seq || {} };
  const fresh = (k) => ctl.seq[k] !== undefined && ctl.seq[k] !== applied[k] && ((applied[k] = ctl.seq[k]), true);
  if (fresh('page')) pageOverride = ctl.page === null ? null : { page: ctl.page, teensyPage: last ? last.page : null };
  if (fresh('sun') && ctl.sun !== null) { document.body.classList.toggle('sun', !!ctl.sun); store.set('sun', ctl.sun ? '1' : '0'); }
  fresh('custom'); fresh('lock');
  if (fresh('cam') | fresh('camQ') | fresh('camSrc')) syncCam();
  document.body.classList.toggle('locked', ctl.lock);
  render(); report();
}
function runCmd(cmd) {
  if (cmd === 'dismissPit') { if (pit && Date.now() < pitUntil) pitAck('cleared'); pitUntil = 0; render(); }
  else if (cmd === 'recentre') recentre(true);
  else if (cmd === 'reload') location.reload();
  report();
}
// Pit message delivery/ack back to trackside: shown | ack (AUX1) | tapped | cleared (trackside) | timeout.
function pitAck(stage, mark) {
  if (!pit || !feed) return;
  feed.send({ type: 'pitAck', id: pit.id, text: pit.text, stage, mark: mark ?? null, ms: Date.now() - pitShownAt, ts: Date.now() });
}
function currentPage(s) {
  if (pageOverride && pageOverride.teensyPage === null && s) pageOverride.teensyPage = s.page;
  if (pageOverride && s && s.page !== pageOverride.teensyPage) pageOverride = null;   // AUX1 pressed: driver takes over
  if (pageOverride) return { i: pageOverride.page, src: 'trackside' };
  return { i: ((s && s.page) | 0) % TEENSY_PAGES, src: 'aux1' };
}
function pageDef(i) {
  if (i === 3 && ctl.custom) return { name: 'CUSTOM', big: ctl.custom.big, row: ctl.custom.row };
  return DASH_PAGES[i] || DASH_PAGES[0];
}

// Mirror of the screen for trackside ("what the driver sees").
function report() {
  if (!feed) return;
  const w = wheel.on ? { stage: wheel.stage, deg: wheel.est ? +wheel.est.deg.toFixed(1) : null, msg: wheel.msg,
    motion: Date.now() - wheel.lastMotion < 2000, level: wheel.level } : null;
  feed.send({ type: 'dashState', ts: Date.now(), vis: document.visibilityState, sun: document.body.classList.contains('sun'),
    lock: ctl.lock, wheel: w, cam: cams ? { want: ctl.cam, src: ctl.camSrc, both: camBoth, run: camWanted(),
      on: cams.front.on || cams.rear.on, err: cams.front.err || cams.rear.err,
      cams: [cams.front.status(), cams.rear.status()] } : null, wake: { ok: wake.ok, lock: wake.lock, video: wake.video, err: wake.err }, ...view });
}

// ── Cameras (-> trackside, recorded by the relay) ───────────────────────────
// Front camera = driver view (id 0), rear camera = forward view (id 1, the
// ultrawide lens when exposed). Trackside turns them on/off and picks
// front / rear / both. iOS Safari has so far only run one camera at a time:
// "both" is tried once, and if the phone stops the front camera when the
// rear one opens, this falls back to the rear one and says so. iOS may need
// one tap to grant the camera after a page load (the yellow bar says so).
function initCam() {
  // Image levelling for a wheel-mounted phone: rotate by the steering angle.
  const roll = () => ctl.camLevel && wheel.est && wheel.stage === 'run' ? ctl.camLevel * wheel.est.deg : 0;
  const send = (b) => feed.sendBin(b), buf = () => feed.buffered();
  cams = { front: new DriverCam(send, buf, roll, { id: 0, facing: 'user' }),
           rear: new DriverCam(send, buf, roll, { id: 1, facing: 'environment', ultrawide: true }) };
  $('dCam').addEventListener('click', (e) => {
    e.stopPropagation(); if (ctl.lock) return;
    const want = !(ctl.cam && anyCamOn());
    ctl.cam = want; syncCam();                     // start now, inside the tap (iOS permission)
    feed.send({ type: 'dash', set: { cam: want } });
  });
  $('dCamTap').addEventListener('click', () => syncCam());
  document.addEventListener('visibilitychange', syncCam);
}
const anyCamOn = () => cams && (cams.front.on || cams.rear.on);
function camWanted() {
  if (!ctl.cam) return [];
  if (ctl.camSrc === 'rear') return ['rear'];
  if (ctl.camSrc === 'both') return camBoth === false ? ['rear'] : ['front', 'rear'];
  return ['front'];
}
let camSyncing = false, camResync = false;
async function syncCam() {
  if (!cams) return;
  if (camSyncing) { camResync = true; return; }
  camSyncing = true;
  try {
    const want = document.visibilityState === 'visible' ? camWanted() : [];
    for (const k of ['front', 'rear']) if (!want.includes(k)) cams[k].stop();
    for (const k of want) await cams[k].start(ctl.camQ);   // one after the other (permission prompt)
    if (want.length === 2 && camBoth === null) setTimeout(checkBoth, 2500);
  } finally { camSyncing = false; }
  if (camResync) { camResync = false; return syncCam(); }
  renderCamPill(); report();
}
// Both cameras requested: are both still delivering pictures?
function checkBoth() {
  if (!(ctl.cam && ctl.camSrc === 'both') || camBoth !== null) return;
  if (cams.front.alive() && cams.rear.alive()) { camBoth = true; return report(); }
  camBoth = false;
  cams.front.stop(); cams.front.err = 'phone runs one camera at a time';
  syncCam();
}
function renderCamPill() {
  if (!cams) return;
  const el = $('dCam'), run = camWanted();
  const on = run.filter(k => cams[k].on);
  if (!ctl.cam) setPill(el, 'CAM off', '');
  else if (on.length) setPill(el, 'CAM ● ' + on.map(k => (k === 'front' ? 'D ' : 'F ') + cams[k].stats.fps).join(' · '), 'stop');
  else setPill(el, 'CAM tap', 'warn');
  const missing = ctl.cam && run.some(k => !cams[k].on);
  show('dCamTap', missing);
  if (missing) { const e = run.map(k => cams[k].err).find(Boolean); $('dCamTap').textContent = 'TAP HERE TO START THE CAMERA' + (e ? ' (' + e + ')' : ''); }
}

// ── Phone on the steering wheel (optional) ──────────────────────────────────
const wheel = {
  on: store.get('wheel') === '1', level: store.get('wheelLevel') === '1',
  cal: (() => { try { return JSON.parse(store.get('wheelCal') || 'null'); } catch { return null; } })(),
  stage: 'off', msg: '', est: null, cal0: new SteerCal(), g0: null, recentreOnly: false,
  lastMotion: 0, listening: false, buf: [], lastPush: 0, shownDeg: null,
};
const r1 = (x) => Math.round(x * 10) / 10;
function initWheel() {
  $('dWheel').addEventListener('click', (e) => { e.stopPropagation(); if (!ctl.lock) openCal(); });
  $('dCalClose').onclick = () => show('dCal', false);
  $('dCalGo').onclick = calGo;
  $('dCalRecentre').onclick = () => recentre(false);
  $('dCalLevel').onclick = () => { wheel.level = !wheel.level; store.set('wheelLevel', wheel.level ? '1' : '0'); calRender(); };
  $('dCalOff').onclick = () => {
    wheel.on = false; store.set('wheel', '0'); wheel.est = null; wheel.stage = 'off'; wheel.msg = '';
    $('driver').style.transform = ''; calRender();
  };
  if (wheel.on) {
    listen();
    if (wheel.cal) { wheel.est = new SteerEstimator(wheel.cal); wheel.stage = 'run'; } else wheel.stage = 'centre';
  }
  // Batched to the relay at 5 Hz (samples at 25 Hz). Kept for 60 s if the link drops.
  setInterval(() => {
    if (wheel.buf.length && feed.send({ type: 'steer', ts: wheel.buf[0][0], p: wheel.buf })) wheel.buf = [];
  }, 200);
  requestAnimationFrame(levelLoop);
}
async function askMotion() {
  if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
    try { return (await DeviceMotionEvent.requestPermission()) === 'granted'; } catch { return false; }
  }
  return true;
}
function listen() { if (!wheel.listening) { window.addEventListener('devicemotion', onMotion); wheel.listening = true; } }
function onMotion(e) {
  const m = readMotion(e); if (!m) return;
  const tp = performance.now(), now = Date.now();
  wheel.lastMotion = now;
  if (wheel.stage === 'still') wheel.cal0.addStill(m);
  else if (wheel.stage === 'sweep') wheel.cal0.addSweep(m, tp);
  const est = wheel.est; if (!est) return;
  const v = last && now - lastRx < 1000 ? speedOf(last) / 3.6 : null;
  est.update(m, tp, v);
  if (now - wheel.lastPush >= 40) {
    wheel.lastPush = now;
    wheel.buf.push([now, r1(est.deg), r1(est.rateDeg), est.yawDeg === null ? null : r1(est.yawDeg)]);
    if (wheel.buf.length > 1500) wheel.buf.splice(0, wheel.buf.length - 1500);
  }
}
// Capture the gravity reference over 0.7 s (car stopped, wheel straight, hands off).
function captureStill(done) {
  wheel.cal0.reset(); wheel.stage = 'still'; wheel.msg = 'Hold still…'; calRender();
  setTimeout(() => { const r = wheel.cal0.still(); done(r); calRender(); report(); }, 700);
}
function recentre(remote) {
  if (!wheel.on || !wheel.cal) { wheel.msg = 'Steering not calibrated'; return; }
  const before = wheel.stage;
  captureStill((r) => {
    if (r.error) { wheel.msg = (remote ? 'Remote re-centre failed: ' : '') + r.error; wheel.stage = before === 'still' ? 'run' : before; return; }
    wheel.cal = { ...wheel.cal, g0: r.g0, at: Date.now() }; store.set('wheelCal', JSON.stringify(wheel.cal));
    wheel.est = new SteerEstimator(wheel.cal); wheel.stage = 'run';
    wheel.msg = (remote ? 'Re-centred from trackside ' : 'Re-centred ') + new Date().toLocaleTimeString();
  });
}
async function calGo() {
  const st = wheel.stage;
  if (!wheel.on || Date.now() - wheel.lastMotion > 2000) {
    // Needs this tap: iOS only grants motion sensors from a user gesture.
    if (!(await askMotion())) { wheel.msg = 'Motion sensors refused. Settings → Safari → Motion & Orientation Access.'; return calRender(); }
    listen(); wheel.on = true; store.set('wheel', '1');
    if (wheel.cal && st === 'run') { wheel.msg = 'Motion sensors on'; return calRender(); }
    if (wheel.cal && !wheel.est) { wheel.est = new SteerEstimator(wheel.cal); wheel.stage = 'run'; return calRender(); }
    if (!wheel.cal) { wheel.stage = 'centre'; wheel.msg = ''; return calRender(); }
  }
  if (st === 'run' || st === 'off') { wheel.stage = 'centre'; wheel.msg = ''; }
  else if (st === 'centre') {
    captureStill((r) => {
      if (r.error) { wheel.msg = r.error; wheel.stage = 'centre'; return; }
      wheel.g0 = r.g0; wheel.stage = 'sweepWait'; wheel.msg = '';
    });
    return;
  } else if (st === 'sweepWait') { wheel.cal0.reset(); wheel.stage = 'sweep'; wheel.msg = ''; }
  else if (st === 'sweep') {
    const r = wheel.cal0.axis(wheel.g0);
    if (r.error) { wheel.msg = r.error; wheel.stage = 'sweepWait'; }
    else {
      wheel.cal = { k: r.k, g0: wheel.g0, lockL: r.lockL, lockR: r.lockR, at: Date.now() };
      store.set('wheelCal', JSON.stringify(wheel.cal));
      wheel.est = new SteerEstimator(wheel.cal); wheel.stage = 'run';
      wheel.msg = `Calibrated: lock ${r.lockL}° left, ${-r.lockR}° right`;
    }
  }
  calRender(); report();
}
const CAL_TEXT = {
  off: ['Phone on the steering wheel?', 'Turn this on only if the phone is mounted on the wheel. It sends steering angle to trackside.', 'TURN ON'],
  centre: ['1/2  Centre', 'Car stopped. Wheel dead straight, hands off the wheel. Then tap CENTRE.', 'CENTRE'],
  still: ['Hold still…', '', '…'],
  sweepWait: ['2/2  Sweep', 'Tap START, then turn to full LEFT lock, full RIGHT lock, and back to straight.', 'START'],
  sweep: ['Sweeping…', 'Full LEFT, full RIGHT, back to straight. Then tap DONE.', 'DONE'],
  run: ['Steering', 'Tap Re-centre with the wheel straight before each run. Trackside can also re-centre remotely.', 'FULL RECALIBRATE'],
};
function openCal() { show('dCal', true); calRender(); }
function calRender() {
  if ($('dCal').classList.contains('hidden')) return;
  const noMotion = wheel.on && Date.now() - wheel.lastMotion > 2000;
  const [title, how, go] = CAL_TEXT[wheel.on ? wheel.stage : 'off'];
  $('dCalTitle').textContent = title;
  $('dCalHow').textContent = noMotion ? 'No motion data. Tap the button to allow motion sensors.' : how;
  $('dCalMsg').textContent = wheel.msg;
  $('dCalGo').textContent = noMotion ? 'ALLOW MOTION SENSORS' : go;
  $('dCalGo').disabled = wheel.stage === 'still';
  show('dCalRecentre', wheel.on && wheel.stage === 'run'); show('dCalOff', wheel.on); show('dCalLevel', wheel.on && wheel.stage === 'run');
  $('dCalLevel').textContent = 'Keep dash level: ' + (wheel.level ? 'ON' : 'OFF');
}
// Live angle in the setup screen; optional counter-rotation of the dash.
function levelLoop() {
  requestAnimationFrame(levelLoop);
  const deg = wheel.est && wheel.stage !== 'off' ? wheel.est.deg : null;
  if (!$('dCal').classList.contains('hidden')) $('dCalDeg').textContent = deg === null ? '—' : (deg >= 0 ? 'L ' : 'R ') + Math.abs(deg).toFixed(0) + '°';
  const want = wheel.on && wheel.level && deg !== null ? deg : 0;
  if (wheel.shownDeg !== null && Math.abs(want - wheel.shownDeg) < 0.3) return;
  wheel.shownDeg = want;
  if (!want) { $('driver').style.transform = ''; return; }
  // Wheel left (anticlockwise to the driver) -> rotate the content clockwise by the same angle,
  // scaled so the rotated dash still fits the screen.
  const W = innerWidth, H = innerHeight, th = want * Math.PI / 180, c = Math.abs(Math.cos(th)), sn = Math.abs(Math.sin(th));
  const k = Math.min(W / (W * c + H * sn), H / (W * sn + H * c));
  $('driver').style.transform = `rotate(${want.toFixed(1)}deg) scale(${k.toFixed(3)})`;
}

function onSample(m) {
  last = m.s; last._lap = m.lap || null; lastRx = Date.now(); usbUp = true;
  recent.push({ at: lastRx, bus: last.dcBus });
  while (recent.length && lastRx - recent[0].at > 2000) recent.shift();
  const tq = Math.abs(last.torquePct || 0);
  if (tq >= peakTorque || lastRx - peakAt > 2000) { peakTorque = tq; peakAt = lastRx; }
  const driving = !!last.driveEn;
  if (driving && !wasDriving) stintStart = lastRx;
  if (!driving) stintStart = 0;
  wasDriving = driving;
  render();
}

function busSettled() {
  const v = recent.filter(r => Date.now() - r.at < 1500).map(r => r.bus).filter(x => typeof x === 'number');
  return v.length >= 3 && Math.max(...v) - Math.min(...v) < 2 && v[v.length - 1] > 30;
}

function bringUpSteps(s) {
  const b = s.bms || {};
  const bmsBlocking = (b.activeFaults >>> 0) & ~BMS_WARNING_ONLY;
  const bmsOk = b.online && b.state === 'DISCHARGE' && b.dischargeOk && !bmsBlocking;
  const invUp = s.bamOnline && s.phase !== 'WAIT_BAMOCAR';
  const invOk = invUp && (!s.errDesc || s.errDesc === 'OK');
  const tsKnown = typeof s.ts === 'string' && s.ts !== 'UNKNOWN';
  const preOk = s.precharge && (tsKnown ? s.ts === 'ACTIVE' : busSettled());
  // Mirror the Teensy: losing brake/throttle-off/precharge mid-hold voids the
  // attempt until RTD is released and pressed again.
  const condsOk = !!s.brake && (s.torquePct ?? 100) < PEDAL_REST_PCT && !!s.precharge;
  if (s.rtd) { if (!rtdSince) { rtdSince = Date.now(); rtdAborted = false; } if (!condsOk) rtdAborted = true; }
  else { rtdSince = 0; rtdAborted = false; }
  const held = rtdSince && !rtdAborted ? (Date.now() - rtdSince) / 1000 : 0;
  return [
    { name: 'BMS', ok: bmsOk,
      what: !b.online ? 'BMS OFFLINE' : bmsBlocking ? 'BMS: ' + b.faultDesc : 'BMS ' + (b.state || '—'),
      how: !b.online ? 'Check BMS power and CAN' : bmsBlocking ? 'Fix, then clear faults in the BMS tool' : 'Waiting for BMS to allow discharge' },
    { name: 'Inverter', ok: invOk,
      what: !invUp ? 'WAITING FOR INVERTER' : 'INVERTER: ' + s.errDesc,
      how: !invUp ? 'Check inverter LV power and CAN' : 'Tap RTD to clear the error' },
    { name: 'Precharge', ok: preOk,
      what: s.ts === 'HV_STUCK' ? 'HV STILL PRESENT' : !s.precharge ? 'PRESS PRECHARGE' : s.ts === 'UNKNOWN' ? 'HV UNKNOWN' : 'PRECHARGING ' + num(s.dcBus) + ' V',
      how: s.ts === 'HV_STUCK' ? 'Do not precharge. Open the shutdown loop, check the TSAL, get it measured'
        : !s.precharge ? 'Tap AUX2 (shutdown loop must be closed)' : s.ts === 'UNKNOWN' ? 'Inverter offline - check the TSAL'
        : 'Wait until the voltage stops rising' },
    { name: 'Ready to drive', ok: !!s.driveEn,
      what: rtdAborted ? 'RELEASE RTD' : 'HOLD BRAKE + RTD',
      how: rtdAborted ? 'Hold voided. Fix the red item, then press RTD again' : 'Foot off the throttle, hold ' + RTD_HOLD_S.toFixed(0) + ' s',
      checks: [['Brake', !!s.brake], ['Throttle off', (s.torquePct ?? 100) < PEDAL_REST_PCT], ['Precharge', !!s.precharge],
               ['RTD ' + Math.min(held, RTD_HOLD_S).toFixed(1) + ' s', held >= RTD_HOLD_S]] },
  ];
}

function show(id, on) { $(id).classList.toggle('hidden', !on); }
function renderWheelPill() {
  const el = $('dWheel');
  if (!wheel.on) return setPill(el, 'WHEEL off', '');
  if (Date.now() - wheel.lastMotion > 2000) return setPill(el, 'WHEEL tap', 'warn');
  if (wheel.stage !== 'run' || !wheel.est) return setPill(el, 'WHEEL setup', 'warn');
  const d = wheel.est.deg; setPill(el, 'WHEEL ' + (d >= 0 ? 'L' : 'R') + Math.abs(d).toFixed(0) + '°', 'ok');
}

function render() {
  const root = $('driver');
  const age = lastRx ? Date.now() - lastRx : Infinity;
  const stale = age > STALE_MS || !last;
  setPill($('dLink'), stale ? 'NO DATA' : 'LIVE', stale ? 'stop' : 'ok');
  $('dAge').textContent = lastRx ? (age / 1000).toFixed(1) + ' s' : '';

  // Pit message overlay beats everything except "no data" (driver must still see it after a dropout).
  const pitOn = pit && Date.now() < pitUntil;
  show('dPit', pitOn);
  if (pitOn) $('dPitText').textContent = pit.text;
  view.pit = pitOn ? pit.text : null;
  renderWheelPill(); calRender();
  show('dWake', !wake.ok);
  renderCamPill();

  // Test plan footer.
  const step = plan.steps && plan.steps.length ? plan.steps[Math.min(plan.idx, plan.steps.length - 1)] : null;
  show('dPlan', !!step);
  if (step) $('dPlan').textContent = 'STEP ' + (plan.idx + 1) + '/' + plan.steps.length + ' · ' + step;
  view.plan = step ? $('dPlan').textContent : null;

  const off = stale || bridges === 0;
  show('dOffline', off);
  if (off) {
    for (const id of ['dSteps', 'dMain', 'dRow', 'dBarWrap']) show(id, false);
    root.classList.remove('lvl-warn', 'lvl-stop');
    $('dBanner').textContent = '';
    const carGone = bridges === 0 || (bridges === null && !last);
    $('dOffWhat').textContent = carGone ? 'CAR OFFLINE' : usbUp === false ? 'CAR LINK DOWN' : 'NO DATA';
    $('dOffHow').textContent = carGone ? 'Waiting for the bridge phone (live.shane-whelan.ie → Bridge)'
      : usbUp === false ? 'Bridge phone has lost the Teensy USB cable' : 'Signal lost. Last update ' + (lastRx ? Math.round(age / 1000) + ' s ago' : 'never');
    for (const id of ['dPhase', 'dBms', 'dPage', 'dLap', 'dStint']) setPill($(id), '—');
    setPill($('dTs'), 'HV ?', 'warn');
    Object.assign(view, { mode: 'offline', what: $('dOffWhat').textContent, how: $('dOffHow').textContent, banner: '', lvl: 0, pills: [] });
    return;
  }
  const s = last;
  const lvl = s.packWarn;
  root.classList.toggle('lvl-warn', lvl === 1);
  root.classList.toggle('lvl-stop', lvl === 2);

  setPill($('dPhase'), s.phase + (s.driveEn ? ' · ON' : ''), s.phase === 'DRIVE' ? 'ok' : s.phase === 'ERROR' ? 'stop' : '');
  setPill($('dBms'), 'BMS ' + (bmsOn(s) ? s.bms.state : 'OFFLINE'), bmsOn(s) && s.bms.state === 'DISCHARGE' ? 'ok' : 'stop');
  if (s.bench) setPill($('dBms'), 'BENCH: FAKE BMS', 'stop');
  show('dSd', s.sd === 0);
  const L = s._lap;
  setPill($('dLap'), L && L.inLap ? 'LAP ' + L.n + ' ' + fmtLap(L.elapsed) : L && L.best ? 'BEST ' + fmtLap(L.best) : 'LAP —');
  setPill($('dStint'), stintStart ? 'STINT ' + fmtClock(Date.now() - stintStart) : 'STINT —');

  // Torque bar with 2 s peak hold.
  show('dBarWrap', !!s.driveEn);
  $('dBar').style.width = Math.min(100, Math.abs(s.torquePct || 0)) + '%';
  $('dBarPeak').style.left = Math.min(100, peakTorque) + '%';

  // Banner priority: warning > marker toast > lap delta.
  if (typeof s.mark === 'number') {
    if (lastMark !== null && s.mark > lastMark) {
      // AUX1 tap while a pit message is up = the driver acknowledging it.
      if (pit && Date.now() < pitUntil) { pitAck('ack', s.mark); pitUntil = 0; ackToastUntil = Date.now() + 2500; }
      else markToastUntil = Date.now() + 2500;
    }
    lastMark = s.mark;
  }
  // Tractive-system banner: HV stuck always; discharging / just-safe when not driving.
  const ts = s.ts || null, nowMs = Date.now();
  if (ts !== lastTs) { if (ts === 'SAFE' && lastTs && lastTs !== 'UNKNOWN') safeSince = nowMs; lastTs = ts; }
  let tsBan = '', tsKind = '';
  if (ts === 'HV_STUCK') { tsBan = 'HV STILL ON ' + num(s.dcBus) + ' V · DO NOT TOUCH'; tsKind = 'stop'; }
  else if (!s.driveEn && ts === 'DISCHARGING') {
    const eta = dischargeEta(recent.filter(r => nowMs - r.at < 1000 && typeof r.bus === 'number').map(r => [r.at, r.bus]));
    tsBan = 'DISCHARGING ' + num(s.dcBus) + ' V' + (eta !== null ? ' · ~' + eta.toFixed(1) + ' s' : ''); tsKind = 'warn';
  } else if (!s.driveEn && ts === 'SAFE' && nowMs - safeSince < 15000) { tsBan = 'BUS BELOW 60 V · CHECK TSAL'; tsKind = 'ok'; }
  const [tsText, tsCls] = tsLabel(s); setPill($('dTs'), tsText, tsCls);
  const warn = warnText(s) || tsBan;
  const ackToast = !warn && Date.now() < ackToastUntil;
  const toast = !warn && (ackToast || Date.now() < markToastUntil);
  const delta = !warn && !toast && L && typeof L.delta === 'number' ? L.delta : null;
  $('dBanner').textContent = warn || (toast ? (ackToast ? 'ACK ✓ ' + (pit ? pit.text : '') : 'MARK ' + s.mark) : delta !== null ? (delta >= 0 ? '+' : '−') + Math.abs(delta).toFixed(2) : '');
  $('dBanner').style.color = !warnText(s) && tsBan ? 'var(--' + tsKind + ')' : lvl === 2 ? 'var(--stop)' : toast ? 'var(--info)' : delta !== null ? (delta <= 0 ? 'var(--ok)' : 'var(--stop)') : 'var(--warn)';
  $('dBanner').classList.toggle('delta', delta !== null);
  view.banner = $('dBanner').textContent; view.bannerKind = !warnText(s) && tsBan ? tsKind : warn ? (lvl === 2 ? 'stop' : 'warn') : toast ? 'info' : delta !== null ? (delta <= 0 ? 'ok' : 'stop') : '';
  view.lvl = lvl | 0; view.pills = ['dTs', 'dPhase', 'dBms', 'dLap', 'dStint'].map(id => $(id).textContent);

  // Bring-up checklist until drive is enabled, then the selected page.
  const bring = !s.driveEn;
  show('dSteps', bring); show('dMain', !bring); show('dRow', !bring);
  if (bring) {
    const steps = bringUpSteps(s);
    const cur = steps.findIndex(st => !st.ok);
    $('dStepList').innerHTML = '';
    steps.forEach((st, i) => {
      const li = document.createElement('li');
      li.className = st.ok && (cur === -1 || i < cur) ? 'done' : i === cur ? 'now' : '';
      li.textContent = (li.className === 'done' ? '✓ ' : i === cur ? '▶ ' : '○ ') + st.name;
      $('dStepList').appendChild(li);
    });
    const st = steps[cur === -1 ? steps.length - 1 : cur];
    $('dWhat').textContent = st.what; $('dHow').textContent = st.how;
    $('dChecks').innerHTML = '';
    for (const [label, ok] of st.checks || []) {
      const sp = document.createElement('span'); sp.className = ok ? 'ok' : ''; sp.textContent = (ok ? '✓ ' : '✗ ') + label;
      $('dChecks').appendChild(sp);
    }
    setPill($('dPage'), 'BRING-UP');
    Object.assign(view, { mode: 'bringup', what: st.what, how: st.how, steps: steps.map(x => [x.name, !!x.ok]), checks: (st.checks || []).map(([l, ok]) => [l, !!ok]) });
    return;
  }
  const cp = currentPage(s), pg = pageDef(cp.i), ctx = { steer: wheel.est ? wheel.est.deg : null };
  const fld = (id) => DASH_FIELDS[id] || DASH_FIELDS.cellMin;
  setPill($('dPage'), pg.name + (cp.src === 'trackside' ? ' ⇄' : ' ' + (cp.i + 1) + '/' + TEENSY_PAGES), cp.src === 'trackside' ? 'info' : '');
  view.mode = 'page'; view.page = pg.name; view.src = cp.src; view.big = []; view.row = [];
  pg.big.forEach((id, i) => {
    const [label, f, c] = fld(id), v = f(s, ctx), cls = c ? c(s) : '';
    $('dB' + i).textContent = v; $('dB' + i + 'l').textContent = label; $('dB' + i).style.color = COLOR[cls];
    view.big.push([label, v, cls]);
  });
  pg.row.forEach((id, i) => { const [label, f] = fld(id), v = f(s, ctx); $('dR' + i).textContent = v; $('dR' + i + 'l').textContent = label; view.row.push([label, v]); });
}

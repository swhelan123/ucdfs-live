// bridge.js - Android Chrome in the car: Teensy USB serial -> relay.
// Also: phone GPS + motion sensors, offline buffer while LTE is down, and
// pit messages -> "PIT_BEEP" to the Teensy (car speaker).
import { $, openFeed, PUBLISH_HZ, TRANSPORT, LIVE_MAX_BUFFERED, wake } from './common.js';

let feed = null, cloudUp = false, publishing = true;
let latest = null, latestAt = 0, latestFresh = false, latestPack = null;
let rxCount = 0, txCount = 0, dropCount = 0, usbConnected = false, usbWriter = null;
let lastPubAt = 0, lastLineShown = 0;
const backlog = [];                 // messages not delivered while the link was down
const BACKLOG_MAX = 20000;          // ~30 min at 10 Hz + pack lines

// ── Phone sensors ───────────────────────────────────────────────────────────
// GPS ~1 Hz. Motion ~60 Hz reduced to latest + peak since the last publish.
// Gravity is removed so the phone can sit at any angle: h = horizontal G
// (cornering+braking+accel combined), v = vertical G (bumps), yaw = signed
// rotation rate about the vertical (deg/s; sign depends on mounting).
const sensors = { gps: null, imu: null, hMax: 0, dev: {} };
function startSensors() {
  if ('geolocation' in navigator) {
    navigator.geolocation.watchPosition((p) => {
      const c = p.coords;
      sensors.gps = { lat: c.latitude, lon: c.longitude, acc: c.accuracy, alt: c.altitude, spd: c.speed, hdg: c.heading, at: p.timestamp };
      $('bGps').textContent = '±' + Math.round(c.accuracy) + ' m';
    }, (e) => { $('bGps').textContent = e.code === 1 ? 'DENIED' : 'NO FIX'; },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
  }
  window.addEventListener('devicemotion', (e) => {
    const a = e.acceleration, ag = e.accelerationIncludingGravity, r = e.rotationRate;
    if (!a || !ag || a.x === null || ag.x === null) return;
    const gx = ag.x - a.x, gy = ag.y - a.y, gz = ag.z - a.z;
    const gn = Math.hypot(gx, gy, gz) || 9.81, ux = gx / gn, uy = gy / gn, uz = gz / gn;
    const along = a.x * ux + a.y * uy + a.z * uz;
    const h = Math.hypot(a.x - along * ux, a.y - along * uy, a.z - along * uz) / 9.81;
    const yaw = r && r.alpha !== null ? (r.beta * ux + r.gamma * uy + r.alpha * uz) : null;
    sensors.imu = { h, v: -along / 9.81, yaw };
    if (h > sensors.hMax) sensors.hMax = h;
  });
  if (navigator.getBattery) navigator.getBattery().then((b) => {
    const upd = () => { sensors.dev.batt = Math.round(b.level * 100); sensors.dev.chg = b.charging;
      $('bBatt').textContent = sensors.dev.batt + '%' + (b.charging ? ' ⚡' : ''); };
    b.onlevelchange = upd; b.onchargingchange = upd; upd();
  });
  $('sensBtn').classList.add('hidden');
}
function sensorSnapshot() {
  const c = navigator.connection;
  if (c) { sensors.dev.net = c.effectiveType; sensors.dev.rtt = c.rtt; $('bNet').textContent = (c.effectiveType || '?') + ' ' + (c.rtt ?? '?') + 'ms'; }
  const gps = sensors.gps ? { ...sensors.gps, age: Date.now() - sensors.gps.at } : null;
  const imu = sensors.imu ? { h: +sensors.imu.h.toFixed(3), v: +sensors.imu.v.toFixed(3),
    yaw: sensors.imu.yaw === null ? null : +sensors.imu.yaw.toFixed(1), hMax: +sensors.hMax.toFixed(3) } : null;
  if (imu) $('bG').textContent = imu.h.toFixed(2) + ' / ' + imu.hMax.toFixed(2);
  sensors.hMax = 0;
  return { gps, imu, dev: { ...sensors.dev } };
}

// ── Link ────────────────────────────────────────────────────────────────────
function deliver(msg) {
  if (!publishing) return;
  if (feed.send(msg, LIVE_MAX_BUFFERED)) { txCount++; return; }
  if (cloudUp) dropCount++;          // link up but backed up: skip live, record via backfill
  backlog.push(msg);
  if (backlog.length > BACKLOG_MAX) backlog.shift();
}
function flushBacklog() {
  // Only into an idle socket, in small chunks, so catching up never delays live data.
  if (!cloudUp || !backlog.length || TRANSPORT !== 'relay' || feed.buffered() > 0) return;
  const items = backlog.splice(0, 40);
  if (!feed.send({ type: 'backfill', items }, 0)) backlog.unshift(...items);
}

export function initBridge() {
  $('bChan').textContent = TRANSPORT === 'relay' ? location.host : 'supabase';
  $('bRate').textContent = TRANSPORT === 'relay' ? 'every line (max ' + PUBLISH_HZ + ')' : PUBLISH_HZ;
  feed = openFeed('bridge', onServerMsg, (st) => { cloudUp = st === 'UP'; $('bCloud').textContent = st; });
  $('usbBtn').onclick = () => connectUsb(true);
  $('sensBtn').onclick = startSensors;   // needs a tap: browsers prompt for location
  $('pubBtn').onclick = () => { publishing = !publishing; $('pubBtn').textContent = publishing ? 'Pause publishing' : 'Resume publishing'; };
  if (TRANSPORT !== 'relay') setInterval(publishTick, 1000 / PUBLISH_HZ);   // relay: publishNow() per line
  setInterval(flushBacklog, 50);
  setInterval(() => {
    $('bRx').textContent = rxCount; rxCount = 0; $('bTx').textContent = txCount + (dropCount ? ' (' + dropCount + ' late → backfill)' : '');
    $('bBack').textContent = backlog.length ? backlog.length + ' queued' : 'none';
    $('bWake').textContent = wake.ok ? (wake.lock ? 'HELD' : 'HELD (video)') : 'NOT HELD - tap';
  }, 1000);
  // Car-link heartbeat so viewers can tell "bridge alive, USB down" from "bridge gone".
  setInterval(() => { if (cloudUp && publishing && !usbConnected) feed.send({ type: 'bridge', usb: false }); }, 2000);
  setInterval(() => { if (!usbConnected) connectUsb(false); }, 3000);   // auto-reconnect a previously granted port
  connectUsb(false);
}

function onServerMsg(m) {
  if (m.type === 'pit') {
    $('bPit').textContent = new Date(m.at).toLocaleTimeString() + '  ' + m.text;
    writeTeensy('PIT_BEEP');
  }
}

// Relay: called for every Teensy line the moment it arrives (no polling delay).
function publishNow() {
  const now = performance.now();
  if (now - lastPubAt < 1000 / PUBLISH_HZ - 2) return;   // rate cap; next line carries the state
  lastPubAt = now;
  publishTick();
}
function publishTick() {
  if (latest && latestFresh) {
    latestFresh = false;
    // ts = phone UTC when this Teensy line arrived over USB; tt = Teensy millis.
    deliver({ type: 'tel', ts: latestAt, tt: latest.t, s: latest, ...sensorSnapshot() });
  }
  if (latestPack) { deliver(latestPack); latestPack = null; }
}

// ── USB serial to the Teensy ────────────────────────────────────────────────
async function getSerialApi() {
  // Android Chrome has no USB Web Serial: use the WebUSB-backed polyfill
  // (CDC-ACM, which the Teensy's USB serial is). Desktop Chrome: native.
  if (navigator.serial && !/Android/i.test(navigator.userAgent)) return navigator.serial;
  if (!navigator.usb) throw new Error('This browser has no WebUSB. Use Chrome on Android.');
  const m = await import('https://cdn.jsdelivr.net/npm/web-serial-polyfill@1.0.15/+esm');
  return m.serial;
}

async function writeTeensy(cmd) {
  try { if (usbWriter) await usbWriter.write(new TextEncoder().encode(cmd + '\n')); } catch {}
}

let connecting = false;
async function connectUsb(userGesture) {
  if (connecting || usbConnected) return;
  connecting = true;
  try {
    const api = await getSerialApi();
    let port = (await api.getPorts())[0];
    if (!port && userGesture) port = await api.requestPort();
    if (!port) return;
    await port.open({ baudRate: 115200 });
    usbConnected = true; $('bUsb').textContent = 'UP'; $('usbBtn').textContent = 'Connected';
    try { usbWriter = port.writable.getWriter(); } catch { usbWriter = null; }
    readLoop(port);
  } catch (e) {
    $('bUsb').textContent = 'DOWN';
    if (userGesture) $('bLast').textContent = 'USB error: ' + e.message;
  } finally { connecting = false; }
}

async function readLoop(port) {
  const reader = port.readable.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (line[0] !== '{') continue;            // skip Nextion/log lines
        let s; try { s = JSON.parse(line); } catch { continue; }   // partial or truncated line
        if (s.pack) {                             // 2 Hz whole-pack line
          latestPack = { type: 'pack', ts: Date.now(), tt: s.t, c: s.pack.c, T: s.pack.T };
          if (TRANSPORT === 'relay') { deliver(latestPack); latestPack = null; }
          continue;
        }
        delete s.imuCal; delete s.appsCal;        // calibration-wizard state, not needed live
        latest = s; latestAt = Date.now(); latestFresh = true; rxCount++;
        if (latestAt - lastLineShown > 250) { lastLineShown = latestAt; $('bLast').textContent = line.slice(0, 400); }
      }
      // One read can hold several lines: publish once, with the newest.
      if (TRANSPORT === 'relay' && latestFresh) publishNow();
      if (buf.length > 16384) buf = '';           // garbage guard
    }
  } catch (e) {
    $('bLast').textContent = 'USB read error: ' + e.message;
  } finally {
    try { reader.releaseLock(); } catch {}
    try { if (usbWriter) usbWriter.releaseLock(); } catch {}
    usbWriter = null;
    try { await port.close(); } catch {}
    usbConnected = false; $('bUsb').textContent = 'DOWN'; $('usbBtn').textContent = 'Connect Teensy (USB)';
  }
}

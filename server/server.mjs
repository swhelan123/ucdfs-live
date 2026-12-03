// ucdfs-live relay: serves the dashboard and relays car telemetry.
//
//   bridge (Android in the car) --ws--> relay --ws--> driver dash / trackside
//                                <--ws-- pit messages, test plan, track setup
//
// One car, one shared key (CAR_KEY env). Every bridge message is fanned out to
// all viewers and appended to a per-session JSONL log on the USB drive. The
// relay also runs the GPS lap engine (web/js/lap.js, same code as the
// browser) so the driver dash gets a live lap delta without keeping history.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 8787);
const CAR_KEY = process.env.CAR_KEY || '';
const DATA_DIR = process.env.DATA_DIR || '/data';
const LIVE_MAX_BUFFERED = 64 * 1024;   // per viewer: skip live samples beyond this backlog
const MAX_LOG_BYTES = Number(process.env.MAX_LOG_BYTES || 50 * 1024 ** 3); // all sessions together (USB drive)
// DATA_DIR must be the USB drive. If the drive is not mounted, the bind mount
// path would silently fall back to the (nearly full) system disk, so logging
// only runs while this marker file - created once on the drive - is present.
const VOLUME_MARKER = '.ucdfs-live-volume';
const SESSION_GAP_MS = 5 * 60 * 1000;   // bridge silent this long -> next data starts a new session
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = fs.existsSync(path.join(HERE, 'web', 'index.html')) ? path.join(HERE, 'web') : path.join(HERE, '..');
const { LapEngine } = await import(pathToFileURL(path.join(WEB, 'js', 'lap.js')).href);

if (CAR_KEY.length < 8) { console.error('CAR_KEY env must be set (>= 8 chars)'); process.exit(1); }
const SESS_DIR = path.join(DATA_DIR, 'sessions');
const volumeOk = () => fs.existsSync(path.join(DATA_DIR, VOLUME_MARKER));
if (!volumeOk()) console.error(`WARNING: ${DATA_DIR}/${VOLUME_MARKER} missing - relaying only, NOT recording`);
else fs.mkdirSync(SESS_DIR, { recursive: true });

const same = (k, ref) => typeof k === 'string' && k.length === ref.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(ref));
const keyOk = (k) => same(k, CAR_KEY);
// DRIVER_KEYS (comma-separated, optional): short keys for the phones in the
// car - driver dash, bridge, spare camera. They can publish as the bridge,
// watch the live feed and send what the dash/camera pages send (screen
// state, pit acks, steering, camera frames/status, camera on/off) - not
// trackside controls, pit messages or session downloads.
const DRIVER_KEYS = (process.env.DRIVER_KEYS || '').split(',').map(k => k.trim()).filter(Boolean);
const isDriverKey = (k) => DRIVER_KEYS.some(d => same(k, d));

// ── Persistent settings (track lines, test plan) ────────────────────────────
function loadJson(name, dflt) {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), 'utf8')); } catch { return dflt; }
}
function saveJson(name, obj) {
  if (!volumeOk()) return;
  try { fs.writeFileSync(path.join(DATA_DIR, name), JSON.stringify(obj)); } catch (e) { console.error('save', name, e.message); }
}
let track = loadJson('track.json', null);
let plan = loadJson('plan.json', { steps: [], idx: 0 });
// Car geometry for the understeer estimate, and the trackside-controlled
// driver dash state (each field has a sequence number - see driver.js).
let car = loadJson('car.json', { ratio: null, wheelbase: null });
let dash = { cam: false, camQ: 'med', camRec: true, camLevel: 0, camSrc: 'front',
  ...loadJson('dash.json', { page: null, sun: null, custom: null, lock: false, seq: {} }) };
let lastDashLog = 0;
const DASH_FIELD_RE = /^[a-zA-Z]{1,20}$/;
const laps = new LapEngine(track);
let lastFixAt = 0;

// ── Session logging ──────────────────────────────────────────────────────────
let logStream = null, logName = null, lastBridgeMsg = 0, logBytes = dirBytes();
function dirBytes() {
  if (!fs.existsSync(SESS_DIR)) return 0;
  return fs.readdirSync(SESS_DIR).reduce((n, f) => n + fs.statSync(path.join(SESS_DIR, f)).size, 0);
}
// Each line carries three clocks, so the log can be lined up with video:
//   tt  - Teensy millis() of the sample (same clock as the SD-card CSV t_ms)
//   ts  - bridge phone wall clock (network-synced) when that line arrived on USB
//   rx  - this server's wall clock (NTP) on receipt
// plus utc = ISO form of ts (falls back to rx). utc - tt is constant for one
// Teensy power-on, which also maps the SD-card log onto real time.
function ensureSession(now) {
  if (logStream && now - lastBridgeMsg <= SESSION_GAP_MS) return;
  if (logStream) logStream.end();
  laps.reset(); lastFixAt = 0;
  if (!volumeOk()) { logStream = null; return; }
  fs.mkdirSync(SESS_DIR, { recursive: true });
  logName = new Date(now).toISOString().replace(/[:.]/g, '-') + '.jsonl';
  logStream = fs.createWriteStream(path.join(SESS_DIR, logName), { flags: 'a' });
  writeRaw({ type: 'session', rx: now, utc: new Date(now).toISOString(),
    clocks: 'tt=Teensy millis (SD log t_ms), ts=bridge phone UTC ms at USB receipt, rx=server UTC ms' });
  if (track) writeRaw({ type: 'track', rx: now, track });
  writeRaw({ type: 'car', rx: now, ...car });
  // A new session starts with the driver in charge: drop any trackside page
  // override or touch lock left over from last time (sunlight mode is kept).
  if (dash.page !== null || dash.lock) {
    const seq = { ...dash.seq }; if (dash.page !== null) seq.page = (seq.page || 0) + 1; if (dash.lock) seq.lock = (seq.lock || 0) + 1;
    dash = { ...dash, page: null, lock: false, seq }; saveJson('dash.json', dash); toAll({ type: 'dash', ...dash });
  }
  writeRaw({ type: 'dash', rx: now, ...dash });
  console.log('session', logName);
}
function writeRaw(obj) {
  if (!logStream || logBytes > MAX_LOG_BYTES || !volumeOk()) return;   // disk guard: keep relaying, stop recording
  const line = JSON.stringify(obj) + '\n';
  logBytes += line.length;
  logStream.write(line);
}
function logLine(obj, now = Date.now()) {
  const utc = new Date(typeof obj.ts === 'number' ? obj.ts : now).toISOString();
  writeRaw({ rx: now, utc, ...obj });
}

// ── HTTP: page + modules, health, session downloads (key required) ───────────
const STATIC = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  if (p === '/index.html' || /^\/js\/[a-z0-9_-]+\.js$/.test(p)) {
    const file = path.join(WEB, p);
    if (!fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': STATIC[path.extname(p)], 'cache-control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
    return;
  }
  if (p === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, recording: volumeOk(), bridges: count('bridge'), viewers: count('viewer'),
      session: logName, laps: laps.laps.length, logMB: +(logBytes / 1e6).toFixed(1) }));
    return;
  }
  if (p === '/sessions' || p.startsWith('/sessions/')) {
    if (!keyOk(url.searchParams.get('key'))) { res.writeHead(403); res.end('bad key'); return; }
    if (p === '/sessions') {
      const list = !fs.existsSync(SESS_DIR) ? [] : fs.readdirSync(SESS_DIR).filter(f => f.endsWith('.jsonl')).sort().reverse()
        .map(f => { const sz = (id) => { const cf = camFile(f, id); return fs.existsSync(cf) ? fs.statSync(cf).size : 0; };
          return { name: f, bytes: fs.statSync(path.join(SESS_DIR, f)).size, current: f === logName, cam: sz(0) + sz(1), cams: [sz(0), sz(1)] }; });
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(list)); return;
    }
    const camM = p.match(/^\/sessions\/(current|[A-Za-z0-9_.-]+\.jsonl)\/cam$/);
    if (camM) return serveCamFrame(res, camM[1] === 'current' ? logName : camM[1], url.searchParams);
    const name = p === '/sessions/current' ? logName : path.basename(p);
    const file = name && path.join(SESS_DIR, name);
    if (!name || !name.endsWith('.jsonl') || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'x-session': name,
      'content-disposition': `${url.searchParams.get('dl') ? 'attachment' : 'inline'}; filename="${name}"` });
    fs.createReadStream(file).pipe(res);
    return;
  }
  res.writeHead(404); res.end();
});

// ── WebSocket relay ──────────────────────────────────────────────────────────
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4 * 1024 * 1024 });
// Most recent sample, replayed to a viewer on connect so the dash isn't blank
// for up to 100 ms - but only while a bridge is live and the sample is fresh.
let lastSample = null, lastSampleAt = 0, lastPack = null;
const REPLAY_MAX_AGE_MS = 2000;
const count = (role) => [...wss.clients].filter(c => c.role === role).length;
const send = (c, obj) => { if (c.readyState === 1) c.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); };
const toViewers = (obj, except) => { const t = JSON.stringify(obj); for (const c of wss.clients) if (c !== except && c.role === 'viewer') send(c, t); };
const toAll = (obj) => { const t = JSON.stringify(obj); for (const c of wss.clients) send(c, t); };
const lapsMsg = () => ({ type: 'laps', laps: laps.summary(),
  best: laps.best ? { n: laps.best.n, trace: laps.best.trace.filter(r => r[2] !== null).map(r => [Math.round(r[0]), r[1], r[2], r[3]]) } : null });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const key = url.searchParams.get('key'), full = keyOk(key);
  if (!full && !isDriverKey(key)) { ws.close(4003, 'bad key'); return; }
  ws.role = url.searchParams.get('role') === 'bridge' ? 'bridge' : 'viewer';
  ws.driverOnly = !full;
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  console.log('connect', ws.role, req.headers['x-real-ip'] || req.socket.remoteAddress);
  send(ws, { type: 'track', track });
  send(ws, { type: 'plan', ...plan });
  send(ws, { type: 'car', ...car });
  send(ws, { type: 'dash', ...dash });
  if (ws.role === 'viewer') {
    send(ws, lapsMsg());
    if (lastSample && count('bridge') > 0 && Date.now() - lastSampleAt < REPLAY_MAX_AGE_MS) send(ws, lastSample);
    if (lastPack && count('bridge') > 0) send(ws, lastPack);
  }
  broadcastStatus();

  ws.on('message', (data, isBinary) => {
    const now = Date.now();
    if (isBinary) { if (ws.role === 'viewer') onCamFrame(ws, data, now); return; }
    let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
    if (ws.role === 'bridge') onBridge(ws, msg, now);
    else onViewer(ws, msg, now);
  });
  ws.on('close', () => {
    console.log('disconnect', ws.role);
    if (ws.role === 'bridge' && count('bridge') === 0) { lastSample = null; lastPack = null; }
    broadcastStatus();
  });
});

function onBridge(ws, msg, now) {
  ensureSession(now);
  lastBridgeMsg = now;
  if (msg.type === 'backfill' && Array.isArray(msg.items)) {
    // Buffered on the phone while the link was down: record, don't replay live.
    for (const it of msg.items) logLine({ ...it, bf: 1 }, now);
    return;
  }
  if (msg.type === 'tel') {
    const g = msg.gps;
    if (g && typeof g.lat === 'number' && g.at > lastFixAt) {
      lastFixAt = g.at;
      if (laps.update(g)) {
        const l = laps.laps[laps.laps.length - 1];
        writeRaw({ type: 'lap', rx: now, n: l.n, time: l.time, sectors: l.sectors, startUtc: l.startUtc });
        toViewers(lapsMsg());
      }
    }
    if (track) msg.lap = laps.state(typeof msg.ts === 'number' ? msg.ts : now);
    const text = JSON.stringify(msg);
    lastSample = text; lastSampleAt = now;
    logLine(msg, now);
    // A viewer whose socket is backed up skips this sample rather than
    // queueing it: live views want the newest value, not a growing delay.
    for (const c of wss.clients) if (c !== ws && c.role === 'viewer' && c.bufferedAmount < LIVE_MAX_BUFFERED) send(c, text);
    return;
  }
  if (msg.type === 'pack') lastPack = JSON.stringify(msg);
  logLine(msg, now);
  toViewers(msg, ws);
}

// ── Cameras ──────────────────────────────────────────────────────────────────
// Binary frames from a phone: [float64 LE UTC ms][uint8 camera id][JPEG]
// (older dash builds: [float64][JPEG] = camera 0). Ids: 0 driver view,
// 1 forward view. Fanned out to viewers that asked (camSub) as
// [float64][uint8 id][JPEG], skipped for a backed-up socket, and recorded per
// camera next to the session log: <session>.cam (id 0), <session>.cam1
// (id 1) = repeated [uint32 LE length][float64][JPEG]. Replay fetches single
// frames by time.
const CAM_IDS = 2;
const camFile = (session, id) => path.join(SESS_DIR, path.basename(session).replace(/\.jsonl$/, id ? '.cam' + id : '.cam'));
const camOut = [null, null], camOutName = [null, null];
function onCamFrame(ws, buf, now) {
  if (!Buffer.isBuffer(buf) || buf.length < 12 || buf.length > 2 * 1024 * 1024) return;
  let id = 0, jpg;
  if (buf[8] === 0xff && buf[9] === 0xd8) jpg = buf.subarray(8);
  else if (buf[8] < CAM_IDS && buf[9] === 0xff && buf[10] === 0xd8) { id = buf[8]; jpg = buf.subarray(9); }
  else return;
  const ts = buf.subarray(0, 8);
  const fwd = Buffer.concat([ts, Buffer.from([id]), jpg]);
  for (const c of wss.clients) if (c !== ws && c.camSub && c.readyState === 1 && c.bufferedAmount < 256 * 1024) c.send(fwd, { binary: true });
  if (dash.camRec && logStream && now - lastBridgeMsg <= SESSION_GAP_MS && logBytes <= MAX_LOG_BYTES && volumeOk()) {
    const file = camFile(logName, id);
    if (camOutName[id] !== file) { if (camOut[id]) camOut[id].end(); camOutName[id] = file; camOut[id] = fs.createWriteStream(file, { flags: 'a' }); }
    const hdr = Buffer.alloc(4); hdr.writeUInt32LE(8 + jpg.length, 0);
    camOut[id].write(hdr); camOut[id].write(ts); camOut[id].write(jpg); logBytes += 12 + jpg.length;
  }
}
const camIdx = new Map();   // file -> { pos, ts[], off[], len[] }, extended as the file grows
function camIndex(file) {
  let size; try { size = fs.statSync(file).size; } catch { return null; }
  let ix = camIdx.get(file);
  if (!ix) { if (camIdx.size > 20) camIdx.delete(camIdx.keys().next().value); ix = { pos: 0, ts: [], off: [], len: [] }; camIdx.set(file, ix); }
  if (size > ix.pos) {
    const fd = fs.openSync(file, 'r'), h = Buffer.alloc(12);
    try {
      while (ix.pos + 12 <= size) {
        fs.readSync(fd, h, 0, 12, ix.pos);
        const len = h.readUInt32LE(0);
        if (len < 12 || ix.pos + 4 + len > size) break;
        ix.ts.push(h.readDoubleLE(4)); ix.off.push(ix.pos + 12); ix.len.push(len - 8);
        ix.pos += 4 + len;
      }
    } finally { fs.closeSync(fd); }
  }
  return ix;
}
function serveCamFrame(res, name, q) {
  const id = Math.max(0, Math.min(CAM_IDS - 1, Number(q.get('cam')) || 0));
  const file = name && camFile(name, id);
  const ix = file && camIndex(file);
  if (!ix || !ix.ts.length) { res.writeHead(404); res.end(); return; }
  if (q.get('info')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ frames: ix.ts.length, t0: ix.ts[0], t1: ix.ts[ix.ts.length - 1] })); return;
  }
  const t = Number(q.get('t'));
  let lo = 0, hi = ix.ts.length - 1, k = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (ix.ts[m] <= t) { k = m; lo = m + 1; } else hi = m - 1; }
  if (k < 0 || t - ix.ts[k] > 3000) { res.writeHead(404); res.end(); return; }
  const fd = fs.openSync(file, 'r'), b = Buffer.alloc(ix.len[k]);
  try { fs.readSync(fd, b, 0, b.length, ix.off[k]); } finally { fs.closeSync(fd); }
  res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-ts': String(ix.ts[k]), 'access-control-expose-headers': 'x-ts' });
  res.end(b);
}

// Viewers may only send the trackside control messages below.
const DRIVER_MSGS = new Set(['dashState', 'pitAck', 'steer', 'camState']);
function onViewer(ws, msg, now) {
  if (ws.driverOnly) {
    const camToggle = msg.type === 'dash' && msg.set && typeof msg.set === 'object' && Object.keys(msg.set).length === 1 && typeof msg.set.cam === 'boolean';
    if (!DRIVER_MSGS.has(msg.type) && !camToggle) return;
  }
  if (msg.type === 'pit' && typeof msg.text === 'string') {
    const pit = { type: 'pit', text: msg.text.slice(0, 40), from: String(msg.from || '').slice(0, 20), id: now, at: now };
    writeRaw({ rx: now, ...pit });
    toAll(pit);   // bridge gets it too -> beeps the car's speaker
  } else if (msg.type === 'track') {
    track = msg.track && msg.track.start ? msg.track : null;
    saveJson('track.json', track);
    laps.setTrack(track); lastFixAt = 0;
    writeRaw({ type: 'track', rx: now, track });
    toAll({ type: 'track', track });
    toViewers(lapsMsg());
  } else if (msg.type === 'plan' && Array.isArray(msg.steps)) {
    plan = { steps: msg.steps.map(s => String(s).slice(0, 60)).slice(0, 30), idx: Math.max(0, Math.min(msg.idx | 0, 29)) };
    saveJson('plan.json', plan);
    writeRaw({ type: 'plan', rx: now, ...plan });
    toAll({ type: 'plan', ...plan });
  } else if (msg.type === 'steer' && Array.isArray(msg.p)) {
    // Driver phone on the steering wheel: [utcMs, deg, deg/s, chassis yaw deg/s|null] at 25 Hz.
    const n = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
    const p = msg.p.slice(0, 2000).filter(r => Array.isArray(r) && n(r[0]) !== null && n(r[1]) !== null).map(r => [r[0], r[1], n(r[2]), n(r[3])]);
    if (!p.length) return;
    const out = { type: 'steer', ts: p[0][0], p };
    if (now - lastBridgeMsg <= SESSION_GAP_MS) logLine(out, now);
    toViewers(out, ws);
  } else if (msg.type === 'car') {
    const pos = (x, lo, hi) => (typeof x === 'number' && x >= lo && x <= hi ? x : null);
    car = { ratio: pos(msg.ratio, 1, 40), wheelbase: pos(msg.wheelbase, 0.5, 5) };
    saveJson('car.json', car);
    writeRaw({ type: 'car', rx: now, ...car });
    toAll({ type: 'car', ...car });
  } else if (msg.type === 'dash' && msg.set && typeof msg.set === 'object') {
    const v = msg.set, ok = {};
    if ('page' in v && (v.page === null || (Number.isInteger(v.page) && v.page >= 0 && v.page <= 3))) ok.page = v.page;
    if ('sun' in v && (v.sun === null || typeof v.sun === 'boolean')) ok.sun = v.sun;
    if ('lock' in v && typeof v.lock === 'boolean') ok.lock = v.lock;
    if ('cam' in v && typeof v.cam === 'boolean') ok.cam = v.cam;
    if ('camRec' in v && typeof v.camRec === 'boolean') ok.camRec = v.camRec;
    if ('camQ' in v && ['low', 'med', 'high'].includes(v.camQ)) ok.camQ = v.camQ;
    if ('camLevel' in v && [-1, 0, 1].includes(v.camLevel)) ok.camLevel = v.camLevel;
    if ('camSrc' in v && ['front', 'rear', 'both'].includes(v.camSrc)) ok.camSrc = v.camSrc;
    if ('custom' in v && v.custom && Array.isArray(v.custom.big) && Array.isArray(v.custom.row) && v.custom.big.length === 2 && v.custom.row.length === 5 &&
        [...v.custom.big, ...v.custom.row].every(f => typeof f === 'string' && DASH_FIELD_RE.test(f))) ok.custom = { big: v.custom.big, row: v.custom.row };
    if (!Object.keys(ok).length) return;
    const seq = { ...dash.seq };
    for (const k of Object.keys(ok)) seq[k] = (seq[k] || 0) + 1;
    dash = { ...dash, ...ok, seq };
    saveJson('dash.json', dash);
    writeRaw({ type: 'dash', rx: now, ...dash });
    toAll({ type: 'dash', ...dash });
  } else if (msg.type === 'dashCmd' && ['recentre', 'reload', 'dismissPit'].includes(msg.cmd)) {
    writeRaw({ type: 'dashCmd', rx: now, cmd: msg.cmd });
    toViewers({ type: 'dashCmd', cmd: msg.cmd, id: now }, ws);
  } else if (msg.type === 'dashState') {
    // What the driver's screen shows, ~2 Hz. Forwarded live; logged at 1 Hz.
    const text = JSON.stringify(msg);
    if (text.length > 6000) return;
    toViewers(msg, ws);
    if (now - lastDashLog >= 1000 && now - lastBridgeMsg <= SESSION_GAP_MS) { lastDashLog = now; logLine(msg, now); }
  } else if (msg.type === 'pitAck' && ['shown', 'ack', 'tapped', 'cleared', 'timeout'].includes(msg.stage)) {
    const out = { type: 'pitAck', id: Number(msg.id) || 0, text: String(msg.text || '').slice(0, 40), stage: msg.stage,
      mark: Number.isInteger(msg.mark) ? msg.mark : null, ms: Math.max(0, Math.min(600000, Number(msg.ms) || 0)), ts: now };
    writeRaw({ rx: now, ...out });
    toViewers(out, ws);
  } else if (msg.type === 'camState') {
    // A spare phone in camera mode reports its status (~1 Hz). Forwarded only.
    if (JSON.stringify(msg).length > 2000) return;
    toViewers({ ...msg, rx: now }, ws);
  } else if (msg.type === 'camSub') {
    ws.camSub = !!msg.on;
  } else if (msg.type === 'resetLaps') {
    laps.reset(); lastFixAt = 0;
    writeRaw({ type: 'resetLaps', rx: now });
    toViewers(lapsMsg());
  }
}

// Tell viewers whether a bridge (the car) is connected at all.
function broadcastStatus() { toViewers({ type: 'relay', bridges: count('bridge') }); }

// Drop dead sockets (phones that lost signal) so bridge/viewer counts stay honest.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
  broadcastStatus();
}, 5000);

server.listen(PORT, () => console.log(`ucdfs-live relay on :${PORT}, web ${WEB}, logging to ${SESS_DIR}`));

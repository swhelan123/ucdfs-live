// common.js - config, settings, transport and shared helpers for all modes.

export const qs = new URLSearchParams(location.search);
export const $ = (id) => document.getElementById(id);

// ── Config ──────────────────────────────────────────────────────────────────
// Transport: the homeserver relay (same origin as this page) by default.
// ?transport=supabase falls back to Supabase Realtime on ucdfs-prod - live
// telemetry only (no laps, pit messages, plan, replay).
export const TRANSPORT = qs.get('transport') === 'supabase' ? 'supabase' : 'relay';
const SUPABASE_URL = 'https://lyemruiomdyoqwwmdqda.supabase.co';
const SUPABASE_KEY = 'sb_publishable__IBOLj5L15-9_Cb5nNFp7Q_3q4OHGad';
// Relay: the bridge forwards every Teensy line as it arrives (PUBLISH_HZ is
// only a safety cap). Supabase: fixed 5 Hz tick (its broadcast rate limit).
export const PUBLISH_HZ = TRANSPORT === 'relay' ? 100 : 5;
// Live data is dropped (never queued) once this much is waiting in the
// socket: under weak LTE a queue only makes every later sample late.
// The bridge keeps dropped samples for backfill, so nothing is lost.
export const LIVE_MAX_BUFFERED = 16 * 1024;
export const STALE_MS = 1500;
export const RPM_TO_KPH = 0.01775;     // Teensy rpmToKph()
// Teensy config.h thresholds (colouring only - the Teensy owns the logic).
export const CELL_WARN_MV = 3000, CELL_STOP_MV = 2850;
export const BMS_WARNING_ONLY = (1 << 2) | (1 << 3) | (1 << 19) | (1 << 22);
export const RTD_HOLD_S = 2.0, PEDAL_REST_PCT = 3;

// ── Settings (per device) ───────────────────────────────────────────────────
export const store = {
  get(k) { try { return localStorage.getItem('ucdfs.' + k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem('ucdfs.' + k, v); } catch {} },
};
export const settings = {
  key: qs.get('key') || store.get('key') || '',
  mode: qs.get('mode') || store.get('mode') || '',
};

// ── Transport ───────────────────────────────────────────────────────────────
// openFeed(role, onMsg, onState, onBin) -> { send(obj) -> bool, sendBin(buf) -> bool, buffered() }
// onBin(ArrayBuffer) receives binary frames (driver camera).
function relayUrl(role) {
  const base = qs.get('relay') || ((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  return base + '?role=' + role + '&key=' + encodeURIComponent(settings.key);
}
export function httpBase() {
  return qs.get('relay') ? new URL(qs.get('relay').replace(/^ws/, 'http')).origin : '';
}

export function openFeed(role, onMsg, onState, onBin) {
  return TRANSPORT === 'relay' ? openRelay(role, onMsg, onState, onBin) : openSupabase(role, onMsg, onState);
}

function openRelay(role, onMsg, onState, onBin) {
  let ws = null, delay = 1000;
  const connect = () => {
    ws = new WebSocket(relayUrl(role));
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => { delay = 1000; onState('UP'); };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') { if (onBin) onBin(e.data); return; }
      try { onMsg(JSON.parse(e.data)); } catch {}
    };
    ws.onclose = (e) => {
      onState(e.code === 4003 ? 'BAD KEY' : 'DOWN');
      if (e.code !== 4003) setTimeout(connect, delay);
      delay = Math.min(delay * 2, 5000);
    };
  };
  connect();
  return {
    // maxBuffered: refuse (return false) when this much is already queued.
    send(obj, maxBuffered = 512 * 1024) {
      if (!ws || ws.readyState !== 1 || ws.bufferedAmount > maxBuffered) return false;
      ws.send(JSON.stringify(obj)); return true;
    },
    // Binary (camera frames): dropped rather than queued when the link is slow.
    sendBin(buf) {
      if (!ws || ws.readyState !== 1 || ws.bufferedAmount > 256 * 1024) return false;
      ws.send(buf); return true;
    },
    buffered: () => (ws ? ws.bufferedAmount : 0),
  };
}

function openSupabase(role, onMsg, onState) {
  let ch = null, up = false;
  import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.118.0/+esm').then(({ createClient }) => {
    const sb = createClient(SUPABASE_URL, SUPABASE_KEY, { realtime: { params: { eventsPerSecond: 20 } } });
    ch = sb.channel('ucdfs-car-' + settings.key, { config: { broadcast: { self: false } } });
    for (const ev of ['tel', 'bridge', 'pack']) ch.on('broadcast', { event: ev }, ({ payload }) => onMsg({ type: ev, ...payload }));
    ch.subscribe((st) => { up = st === 'SUBSCRIBED'; onState(up ? 'UP' : st); });
  });
  return { send(obj) { if (!up) return false; const { type, ...rest } = obj; ch.send({ type: 'broadcast', event: type, payload: rest }); return true; },
    sendBin: () => false, buffered: () => 0 };
}

// Keep the screen on. Screen Wake Lock (Safari 16.4+, Chrome) first, plus a
// muted looping inline video as a fallback. iOS only reliably grants either
// from a user tap, and drops the lock when the page is hidden, so: retry on
// every tap, on return to the page, and every 10 s. wake.ok says whether the
// screen is being held (shown on the dash and mirrored to trackside).
export const wake = { ok: false, lock: false, video: false, err: '' };
export function keepAwake() {
  let lock = null, vid = null;
  const update = () => { wake.lock = !!(lock && !lock.released); wake.video = !!(vid && !vid.paused); wake.ok = wake.lock || wake.video; };
  const getLock = async () => {
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible' || (lock && !lock.released)) return update();
    try { lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', update); wake.err = ''; }
    catch (e) { wake.err = e.name; }
    update();
  };
  const playVideo = async () => {
    if (!vid) {
      const { NOSLEEP_MP4 } = await import('./nosleep.js');
      vid = document.createElement('video');
      vid.muted = true; vid.loop = true; vid.playsInline = true;
      vid.setAttribute('muted', ''); vid.setAttribute('playsinline', ''); vid.setAttribute('aria-hidden', 'true');
      vid.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0.01;pointer-events:none';
      vid.src = NOSLEEP_MP4; document.body.appendChild(vid);
      vid.addEventListener('pause', update); vid.addEventListener('playing', update);
    }
    if (vid.paused && document.visibilityState === 'visible') { try { await vid.play(); } catch {} }
    update();
  };
  const tryAll = () => { getLock(); playVideo(); };
  for (const ev of ['pointerdown', 'touchend', 'click']) document.addEventListener(ev, tryAll, { capture: true, passive: true });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') tryAll(); else update(); });
  setInterval(tryAll, 10000);
  tryAll();
}

// ── Formatting / derived values ─────────────────────────────────────────────
export const num = (v, d = 0) => (v === undefined || v === null || Number.isNaN(v)) ? '—' : Number(v).toFixed(d);
// s.rpm is real motor rpm (Teensy scales BAMOCAR 0x30 by N-100% = 7000 rpm
// and median-filters resolver-dropout spikes). Above 6500 it can only be
// garbage (EMRAX 208 tops out ~6000): shown as 0.
export const RPM_PLAUSIBLE = 6500;
export const speedOf = (s) => { const r = Math.abs((s && s.rpm) || 0); return r > RPM_PLAUSIBLE ? 0 : r * RPM_TO_KPH; };
export const bmsOn = (s) => !!(s && s.bms && s.bms.online);
export const cellMinOf = (s) => (bmsOn(s) && s.bms.cellMinMv > 0) ? s.bms.cellMinMv : null;
export const cellClass = (mv) => mv === null ? '' : mv < CELL_STOP_MV ? 'stop' : mv < CELL_WARN_MV ? 'warn' : 'ok';
export const cellV = (mv) => mv === null || mv === undefined ? '—' : (mv / 1000).toFixed(2);
export const COLOR = { ok: 'var(--ok)', warn: 'var(--warn)', stop: 'var(--stop)', '': 'var(--text)' };
export function setPill(el, text, cls) { el.textContent = text; el.className = 'pill' + (cls ? ' ' + cls : ''); }
export const fmtClock = (ms) => { if (ms == null) return '—'; const s = Math.floor(ms / 1000); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };

// ── Driver dash fields and pages ────────────────────────────────────────────
// [label, fn(sample, ctx) -> text, colour class fn]. ctx = { steer: deg|null }.
// Pages 0-2 follow the Teensy (AUX1 hold); page 3 (CUSTOM) is set by trackside.
export const DASH_FIELDS = {
  cellMin: ['Min cell V', s => cellV(cellMinOf(s)), s => cellClass(cellMinOf(s))],
  cellMax: ['Max cell V', s => bmsOn(s) ? cellV(s.bms.cellMaxMv) : '—'],
  spread:  ['Spread mV', s => cellMinOf(s) === null ? '—' : String(s.bms.cellMaxMv - s.bms.cellMinMv)],
  speed:   ['km/h', s => num(speedOf(s))],
  packV:   ['Pack V', s => num(s.dcBus)],
  torque:  ['Torque %', s => num(s.torquePct)],
  brake:   ['Brake bar', s => num(s.brakeFBar, 1)],
  cellT:   ['Cell °C', s => bmsOn(s) ? num(s.bms.tempMaxC) : '—'],
  cellTmin:['Cell °C min', s => bmsOn(s) ? num(s.bms.tempMinC) : '—'],
  motorT:  ['Motor °C', s => num(s.motorTemp)],
  invT:    ['Inv °C', s => num(s.invTemp)],
  rpm:     ['RPM', s => num(s.rpm)],
  invI:    ['Inv I raw', s => num(s.invIRaw)],
  bms:     ['BMS', s => bmsOn(s) ? s.bms.state : 'OFF'],
  steer:   ['Steer °', (s, c) => c && c.steer !== null && c.steer !== undefined ? num(c.steer) : '—'],
};
export const DASH_PAGES = [
  { name: 'DRIVE', big: ['cellMin', 'speed'], row: ['packV', 'torque', 'cellT', 'motorT', 'invT'] },
  { name: 'PACK', big: ['cellMin', 'cellMax'], row: ['spread', 'packV', 'cellT', 'cellTmin', 'bms'] },
  { name: 'TEMPS', big: ['motorT', 'invT'], row: ['cellT', 'rpm', 'invI', 'torque', 'cellMin'] },
  { name: 'CUSTOM', big: ['cellMin', 'speed'], row: ['packV', 'torque', 'cellT', 'motorT', 'invT'] },
];
export const TEENSY_PAGES = 3;          // config.h DASH_PAGE_COUNT

// Tractive-system state from the Teensy (inverter DC-link reading). Supplementary:
// the TSAL and a meter are the authority, and the accumulator is always live.
export function tsLabel(s) {
  const v = typeof s.dcBus === 'number' ? Math.round(s.dcBus) + ' V' : '';
  switch (s.ts) {
    case 'SAFE': return ['HV OFF <60 V', 'ok'];
    case 'PRECHARGING': return ['PRECHARGING ' + v, 'warn'];
    case 'ACTIVE': return ['HV ON ' + v, 'stop'];
    case 'DISCHARGING': return ['DISCHARGING ' + v, 'warn'];
    case 'HV_STUCK': return ['HV STUCK ' + v, 'stop'];
    case 'UNKNOWN': return ['HV ? (inverter offline)', 'warn'];
    default: return ['HV —', ''];
  }
}
// Seconds until the link falls below 60 V, from an exponential fit of two
// readings [[atMs, volts], ...] (oldest first). null if not discharging.
export function dischargeEta(pts) {
  if (pts.length < 2) return null;
  const [t0, v0] = pts[0], [t1, v1] = pts[pts.length - 1];
  if (!(v1 > 60 && v0 > v1 + 1 && t1 > t0)) return null;
  const tau = (t1 - t0) / 1000 / Math.log(v0 / v1);
  return tau * Math.log(v1 / 60);
}

export function warnText(s) {
  if (s.packWarn === 2) {
    if (!bmsOn(s)) return 'STOP — BMS OFFLINE';
    if (s.bms.faultDesc && s.bms.faultDesc !== 'OK') return 'STOP — ' + s.bms.faultDesc;
    return 'STOP — CELL LOW';
  }
  if (s.packWarn === 1) return 'PIT — CELLS LOW';
  if (s.errDesc && s.errDesc !== 'OK') return 'INVERTER: ' + s.errDesc;
  if (s.bspdFault) return 'BSPD — LIFT THROTTLE';
  if (s.appsFault) return 'THROTTLE SENSOR FAULT';
  return '';
}

// ── Fault explainer ─────────────────────────────────────────────────────────
// BMS bits: protocol/fault_bits.yaml order (BMS_Firmware_KR bms_types.h).
export const BMS_FAULTS = [
  ['CELL_OV', 'A cell is above the hard over-voltage limit (4.20 V).', 'Stop charging. Check charger setpoint and termination; DMM the cell.'],
  ['CELL_UV', 'A cell is below the hard under-voltage limit (2.60 V; cell minimum 2.50 V). The BMS opens the shutdown loop.', 'Stop driving and charge. If the voltage looks wrong, DMM that cell group.'],
  ['CELL_OV_SOFT', 'Warning: a cell is above 4.15 V.', 'Normal at the end of a charge. No action while driving.'],
  ['CELL_UV_SOFT', 'Warning: a cell is below 2.90 V.', 'Pack nearly empty. Ease off and head in.'],
  ['CELL_INVALID', 'Cell readings missing or stale (isoSPI/PEC errors).', 'Check isoSPI cables and the daisy-chain crimps; check slave LEDs.'],
  ['CELL_OPENWIRE', 'A cell tap wire is open (open-wire test).', 'Check tap connectors J4/J5 and tap fuses on that segment.'],
  ['TEMP_OVER_CHG', 'A cell temperature is above the charge limit (45 °C).', 'Stop charging, let the pack cool.'],
  ['TEMP_OVER_DISCHG', 'A cell temperature is above the discharge limit (60 °C).', 'Stop driving, let the pack cool.'],
  ['TEMP_OVER_ABS', 'A cell temperature is above the absolute limit (70 °C).', 'Stop immediately. Inspect the pack.'],
  ['TEMP_INVALID', 'Temperature readings missing or stale.', 'Check the temp-chain isoSPI cables.'],
  ['TEMP_COVERAGE', 'A required temperature sensor is not reading.', 'Check that segment\'s temp-0 sensor is plugged in.'],
  ['VBAT_INVALID', 'Battery-voltage measurement failed.', 'Master power-monitor fault (ISL28022).'],
  ['VPACK_INVALID', 'Pack-voltage measurement failed.', 'Master ADC fault.'],
  ['ISOSPI_CELL', 'No communication with a cell chip.', 'Check the cell isoSPI chain: master → B, A → next B, + to +.'],
  ['ISOSPI_TEMP', 'No communication with a temperature chip.', 'Check the temp isoSPI chain: master → A, B → next A.'],
  ['I2C_ISL28022', 'Power-monitor chip not answering.', 'Master board fault.'],
  ['WATCHDOG', 'The BMS firmware reset itself (watchdog).', 'Note when it happened and report it; clear latched faults.'],
  ['CONFIG_INVALID', 'Stored BMS config invalid.', 'Re-store the config with the BMS tool.'],
  ['OVERCURRENT', 'Pack current above the hard limit.', 'Current sensor is out of service - check the master board.'],
  ['BAL_TEMP_VIOL', 'Balancing stopped: too hot.', 'Informational.'],
  ['TEMP_CHAIN_BAL_ATTEMPT', 'Firmware tried to balance the temperature chain (bug).', 'Report it - firmware fault.'],
  ['TEMP_COLD_CHG', 'Too cold to charge (< 0 °C).', 'Warm the pack before charging.'],
  ['TEMP_COLD_DISCHG', 'Warning: very cold (< −20 °C).', 'Informational.'],
];
export const INV_FAULTS = {
  'BADPARAS': ['Inverter parameters damaged.', 'Reload BAMOCAR parameters with NDrive.'],
  'POWERFAULT': ['Inverter hardware error.', 'Power-cycle LV; if it persists, check the inverter.'],
  'RFE': ['Inverter safety circuit (RFE) faulty.', 'Check the RFE/enable wiring and the shutdown circuit.'],
  'BUS TIMEOUT': ['Inverter lost CAN messages from the Teensy.', 'Check CAN wiring; tap RTD to clear.'],
  'FEEDBACK': ['Motor position encoder signal bad.', 'Check the resolver/encoder connector.'],
  'POWERVOLTAGE': ['No HV at the inverter.', 'Check precharge/AIRs and the shutdown loop.'],
  'MOTORTEMP': ['Motor too hot.', 'Stop and let it cool; check motor cooling.'],
  'DEVICETEMP': ['Inverter too hot.', 'Stop and let it cool; check inverter cooling.'],
  'OVERVOLTAGE': ['DC bus over-voltage.', 'Check regen settings and pack voltage.'],
  'I_PEAK': ['Inverter overcurrent.', 'Reduce torque; check motor phase wiring.'],
  'RACEAWAY': ['Motor speed ran away.', 'Check encoder and speed limits.'],
  'USER': ['User-defined inverter error.', 'See NDrive configuration.'],
  'HW_ERR': ['Inverter current measurement error.', 'Inverter fault - check with NDrive.'],
  'BALLAST': ['Ballast circuit overloaded.', 'Reduce regen.'],
};
export function bmsFaultList(bits) {
  const out = [];
  for (let b = 0; b < BMS_FAULTS.length; b++) if ((bits >>> 0) & (1 << b)) out.push({ bit: b, name: BMS_FAULTS[b][0], what: BMS_FAULTS[b][1], fix: BMS_FAULTS[b][2], warnOnly: !!(BMS_WARNING_ONLY & (1 << b)) });
  return out;
}

// Binary search: index of last element with key(e) <= t (or -1).
export function lastAtOrBefore(arr, t, key = (e) => e.at) {
  let lo = 0, hi = arr.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (key(arr[m]) <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}

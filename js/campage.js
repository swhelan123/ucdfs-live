// campage.js - a spare phone as an extra car camera. Streams one camera
// (forward view by default: rear ultrawide, focus far where the browser
// allows) whenever trackside has cameras on, at trackside's quality. Status
// goes to trackside as 'camState' about once a second.
import { $, openFeed, store, wake } from './common.js';
import { DriverCam, CAM_NAMES, listCameras } from './cam.js';

let feed = null, cam = null, ctl = { cam: false, camQ: 'med' }, ctlSeen = false, tapped = false;
const pref = {
  id: store.get('camId') === '0' ? 0 : 1,           // 1 = forward view, 0 = driver view
  device: store.get('camDevice') || '',             // '' = automatic (rear ultrawide / front)
};

export function initCamPage() {
  feed = openFeed('viewer', (m) => {
    if (m.type === 'dash') { ctl = { cam: !!m.cam, camQ: m.camQ || 'med' }; ctlSeen = true; sync(); }
  }, (st) => { $('kLink').textContent = st; });
  $('kStart').onclick = () => { tapped = true; sync(true); };
  $('kId').value = String(pref.id);
  $('kId').onchange = (e) => { pref.id = +e.target.value; store.set('camId', String(pref.id)); rebuild(); };
  $('kDev').onchange = (e) => { pref.device = e.target.value; store.set('camDevice', pref.device); rebuild(); };
  document.addEventListener('visibilitychange', () => sync());
  rebuild(false);
  setInterval(report, 1000);
  setInterval(render, 500);
}

function rebuild(restart = true) {
  if (cam) cam.stop();
  cam = new DriverCam((b) => feed.sendBin(b), () => feed.buffered(), null, pref.device
    ? { id: pref.id, deviceId: pref.device, facing: pref.id === 1 ? 'environment' : 'user' }
    : { id: pref.id, facing: pref.id === 1 ? 'environment' : 'user', ultrawide: pref.id === 1 });
  if (restart) sync(true);
}

async function sync(fromTap) {
  if (!cam) return;
  const want = ctl.cam && document.visibilityState === 'visible' && (tapped || fromTap || cam.on);
  if (want) {
    const ok = await cam.start(ctl.camQ);
    if (ok) { preview(); await fillDevices(); }
  } else cam.stop();
  render(); report();
}

// Show the camera full-width so it can be aimed.
function preview() {
  const v = cam.video; if (!v) return;
  v.style.cssText = 'width:100%;max-height:60vh;object-fit:contain;background:#000;border-radius:10px;display:block';
  $('kPrev').replaceChildren(v);
}

async function fillDevices() {
  const sel = $('kDev'), devs = await listCameras();
  const opts = [['', 'Automatic (' + (pref.id === 1 ? 'rear ultrawide' : 'front') + ')'], ...devs.map((d, i) => [d.deviceId, d.label || 'Camera ' + (i + 1)])];
  const sig = opts.map(o => o[0] + o[1]).join('|');
  if (sel.dataset.sig === sig) return;
  sel.dataset.sig = sig;
  sel.replaceChildren(...opts.map(([v, l]) => Object.assign(document.createElement('option'), { value: v, textContent: l })));
  sel.value = pref.device;
}

function report() {
  if (!feed || !cam) return;
  feed.send({ type: 'camState', want: ctl.cam, cam: cam.status(), wake: { ok: wake.ok } });
}

function render() {
  if (!cam) return;
  const s = cam.stats;
  let st;
  if (!ctlSeen) st = 'Connecting…';
  else if (!ctl.cam) st = 'Trackside has cameras OFF - this phone will start streaming when they turn them on.';
  else if (cam.on) st = `● Streaming ${CAM_NAMES[pref.id]} view · ${s.fps} fps · ${s.kbps} kb/s` + (s.dropped ? ` · ${s.dropped} skipped (slow uplink)` : '');
  else st = 'Tap START to begin' + (cam.err ? ' (' + cam.err + ')' : '');
  $('kStat').textContent = st;
  $('kStart').classList.toggle('hidden', !!cam.on || !ctl.cam);
  $('kInfo').textContent = cam.on ? [cam.label, cam.lens && 'lens: ' + cam.lens, pref.id === 1 && cam.focus && 'focus: ' + cam.focus, s.w && s.w + '×' + s.h].filter(Boolean).join(' · ') : '';
  $('kWake').textContent = wake.ok ? '' : 'Screen may sleep - tap anywhere once.';
}

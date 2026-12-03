// app.js - entry: pick the mode (driver / trackside / bridge) and start it.
import { $, settings, store, keepAwake } from './common.js';

const MODES = ['driver', 'trackside', 'bridge', 'cam'];
const show = (id) => { for (const s of ['setup', ...MODES]) $(s).classList.toggle('hidden', s !== id); };

async function start() {
  if (!settings.key || !MODES.includes(settings.mode)) {
    $('keyInput').value = settings.key;
    show('setup');
    return;
  }
  store.set('key', settings.key); store.set('mode', settings.mode);
  document.body.dataset.mode = settings.mode;
  show(settings.mode);
  if (settings.mode === 'driver') (await import('./driver.js')).initDriver();
  else if (settings.mode === 'trackside') (await import('./trackside.js')).initTrackside();
  else if (settings.mode === 'cam') (await import('./campage.js')).initCamPage();
  else (await import('./bridge.js')).initBridge();
  if (settings.mode !== 'trackside') keepAwake();
}

for (const b of document.querySelectorAll('#setup .modes button')) {
  b.addEventListener('click', () => {
    const k = $('keyInput').value.trim();
    if (k.length < 4) { $('keyInput').focus(); $('keyInput').placeholder = 'at least 4 characters'; return; }
    settings.key = k; settings.mode = b.dataset.mode;
    history.replaceState(null, '', location.pathname + '?mode=' + settings.mode);
    start();
  });
}
// Switch mode without retyping the key: ?mode=... or the "mode" link.
for (const a of document.querySelectorAll('[data-switch]')) a.addEventListener('click', (e) => {
  e.preventDefault(); store.set('mode', ''); location.href = location.pathname;
});

start();

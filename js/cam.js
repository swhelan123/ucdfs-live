// cam.js - phone camera -> JPEG frames over the relay WebSocket.
// Frame = [float64 LE UTC ms][uint8 camera id][JPEG bytes]. Frames are
// skipped (never queued) when the uplink is behind, so the view stays live.
// The relay fans frames out to trackside and records each camera id with
// the session (<session>.cam for id 0, <session>.cam1 for id 1).
//
// Camera ids: 0 = driver view (front/selfie camera), 1 = forward view (rear
// camera, ultrawide lens when the phone exposes it, focus set far when the
// browser allows - otherwise it may focus on the nosecone).
// kB = target JPEG size per frame. Quality (and if the browser ignores the
// quality argument - iOS Safari encoded "0.55" at ~q85, 30 kB per 480p
// frame - then resolution) is adjusted frame by frame to hit it.
export const CAM_Q = {
  low:  { w: 480, fps: 10, q: 0.55, kB: 10 },
  med:  { w: 640, fps: 15, q: 0.6, kB: 18 },
  high: { w: 960, fps: 20, q: 0.7, kB: 35 },
};
export const CAM_NAMES = ['Driver', 'Forward'];

const ULTRA_RE = /ultra\s*-?\s*wide|0[.,]5x|uw\b/i;
const FRONT_RE = /front|user|face|selfie/i;

export class DriverCam {
  // opts: { id, facing: 'user'|'environment', ultrawide, deviceId }
  // sendBin(ArrayBuffer) -> bool, buffered() -> bytes queued, roll() -> degrees to rotate the image
  constructor(sendBin, buffered, roll, opts = {}) {
    this.sendBin = sendBin; this.buffered = buffered; this.roll = roll || (() => 0);
    this.id = opts.id ?? 0; this.facing = opts.facing || 'user'; this.ultrawide = !!opts.ultrawide; this.deviceId = opts.deviceId || null;
    this.stream = null; this.on = false; this.err = ''; this.q = CAM_Q.med; this.qName = 'med';
    this.lens = ''; this.focus = ''; this.label = '';
    this.qa = null; this.scale = 1; this.lastQName = null;   // adaptive quality / resolution
    this.busy = false; this.timer = null; this.frames = 0; this.bytes = 0; this.dropped = 0;
    this.stats = { fps: 0, kbps: 0, w: 0, h: 0, dropped: 0 };
    setInterval(() => {
      this.stats = { fps: this.frames, kbps: Math.round(this.bytes * 8 / 1000), w: this.cv ? this.cv.width : 0, h: this.cv ? this.cv.height : 0, dropped: this.dropped };
      this.frames = 0; this.bytes = 0; this.dropped = 0;
    }, 1000);
  }
  // True while the camera is really delivering pictures (iOS silently ends or
  // mutes one camera when another is opened).
  alive() {
    const t = this.stream && this.stream.getVideoTracks()[0];
    return !!(t && t.readyState === 'live' && !t.muted && this.video && this.video.videoWidth);
  }
  status() {
    return { id: this.id, on: this.on, err: this.err, q: this.qName, lens: this.lens, focus: this.focus, label: this.label,
      jq: this.qa === null ? null : +this.qa.toFixed(2), scale: +this.scale.toFixed(2), ...this.stats };
  }
  async open(video) {
    return navigator.mediaDevices.getUserMedia({ audio: false,
      video: { ...video, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } });
  }
  async start(qName) {
    this.qName = CAM_Q[qName] ? qName : 'med'; this.q = CAM_Q[this.qName];
    if (this.lastQName !== this.qName) { this.qa = this.q.q; this.scale = 1; this.lastQName = this.qName; }
    if (this.stream) { this.restartTimer(); return true; }
    if (this.starting) return false;
    this.starting = true; this.lens = '';
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw Object.assign(new Error('no camera API'), { name: 'NoCamera' });
      if (this.deviceId) {
        this.stream = await this.open({ deviceId: { exact: this.deviceId } });
      } else {
        this.stream = await this.open({ facingMode: this.facing });
        if (this.facing === 'environment' && this.ultrawide) await this.pickUltrawide();
      }
    } catch (e) { this.err = e.name || 'Error'; this.starting = false; this.stopTracks(); return false; }
    this.starting = false;
    const track = this.stream.getVideoTracks()[0];
    this.label = track ? track.label : '';
    if (!this.lens) this.lens = ULTRA_RE.test(this.label) ? 'ultrawide' : this.facing === 'user' ? 'front' : 'main';
    await this.tune(track);
    const v = this.video = document.createElement('video');
    v.muted = true; v.playsInline = true; v.autoplay = true;
    v.setAttribute('playsinline', ''); v.setAttribute('muted', '');
    v.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none';
    v.srcObject = this.stream; document.body.appendChild(v);
    try { await v.play(); } catch {}
    this.cv = this.cv || document.createElement('canvas'); this.g = this.cv.getContext('2d');
    for (const t of this.stream.getTracks()) t.addEventListener('ended', () => { this.stop(); this.err = 'camera ended'; });
    this.err = ''; this.on = true; this.restartTimer();
    return true;
  }
  // Rear camera: switch to the ultrawide lens. Device labels are only
  // readable after permission, hence open first, then look. iOS names it
  // "Back Ultra Wide Camera"; picking that physical lens also stops iOS
  // hopping lenses (e.g. to macro because the nosecone is close).
  // Android often hides the ultrawide but reaches it via zoom < 1 instead.
  async pickUltrawide() {
    let devs = [];
    try { devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput'); } catch {}
    const cur = this.stream.getVideoTracks()[0], curId = cur && cur.getSettings ? cur.getSettings().deviceId : null;
    const uw = devs.find(d => ULTRA_RE.test(d.label) && !FRONT_RE.test(d.label));
    if (uw && uw.deviceId !== curId) {
      this.stopTracks();
      this.stream = await this.open({ deviceId: { exact: uw.deviceId } });
      this.lens = 'ultrawide';
      return;
    }
    if (uw) { this.lens = 'ultrawide'; return; }
    const caps = cur && cur.getCapabilities ? cur.getCapabilities() : {};
    if (caps.zoom && caps.zoom.min < 1) {
      try { await cur.applyConstraints({ advanced: [{ zoom: caps.zoom.min }] }); this.lens = 'ultrawide (zoom ' + caps.zoom.min + 'x)'; return; } catch {}
    }
    this.lens = 'main (no ultrawide exposed)';
  }
  // Focus far (rear camera). Only some browsers (Chrome on Android) expose
  // focus control; iOS Safari does not - there the ultrawide's huge depth
  // of field keeps the distance mostly sharp anyway.
  async tune(track) {
    this.focus = 'auto';
    if (!track || !track.getCapabilities || this.facing === 'user') return;
    let caps = {}; try { caps = track.getCapabilities(); } catch {}
    const modes = caps.focusMode || [];
    if (modes.includes('manual') && caps.focusDistance && caps.focusDistance.max > 0) {
      try {
        await track.applyConstraints({ advanced: [{ focusMode: 'manual', focusDistance: caps.focusDistance.max }] });
        this.focus = 'far (locked)'; return;
      } catch {}
    }
    this.focus = modes.length ? 'auto (no manual focus)' : 'auto (browser has no focus control)';
  }
  restartTimer() { clearInterval(this.timer); this.timer = setInterval(() => this.tick(), 1000 / this.q.fps); }
  stopTracks() { if (this.stream) for (const t of this.stream.getTracks()) t.stop(); this.stream = null; }
  stop() {
    clearInterval(this.timer); this.timer = null;
    this.stopTracks();
    if (this.video) { this.video.srcObject = null; this.video.remove(); this.video = null; }
    this.on = false; this.busy = false;
  }
  tick() {
    const v = this.video;
    if (!v || !v.videoWidth || this.busy) return;
    if (this.buffered() > 256 * 1024) { this.dropped++; return; }   // uplink behind: skip this frame
    const vw = v.videoWidth, vh = v.videoHeight, s = Math.min(1, this.q.w * this.scale / Math.max(vw, vh));
    const w = Math.round(vw * s), h = Math.round(vh * s), cv = this.cv, g = this.g;
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    const roll = this.roll() || 0;
    if (Math.abs(roll) > 0.5) {
      g.fillStyle = '#000'; g.fillRect(0, 0, w, h);
      g.save(); g.translate(w / 2, h / 2); g.rotate(roll * Math.PI / 180); g.drawImage(v, -w / 2, -h / 2, w, h); g.restore();
    } else g.drawImage(v, 0, 0, w, h);
    const ts = Date.now(); this.busy = true;
    cv.toBlob(async (b) => {
      try {
        if (!b) return;
        const jpg = new Uint8Array(await b.arrayBuffer()), out = new Uint8Array(9 + jpg.length);
        this.adapt(jpg.length);
        new DataView(out.buffer).setFloat64(0, ts, true); out[8] = this.id; out.set(jpg, 9);
        if (this.sendBin(out.buffer)) { this.frames++; this.bytes += out.length; } else this.dropped++;
      } finally { this.busy = false; }
    }, 'image/jpeg', this.qa ?? this.q.q);
  }
  // Steer the frame size toward the preset's target: quality first; if the
  // size doesn't respond (browser ignores quality), shrink the resolution.
  adapt(bytes) {
    const target = this.q.kB * 1024;
    if (this.qa === null) this.qa = this.q.q;
    if (bytes > target * 1.25) {
      if (this.qa > 0.3) this.qa = Math.max(0.3, this.qa - 0.05);
      else this.scale = Math.max(0.5, this.scale * 0.93);
    } else if (bytes < target * 0.7) {
      if (this.scale < 1) this.scale = Math.min(1, this.scale * 1.03);
      else this.qa = Math.min(this.q.q + 0.2, this.qa + 0.02);
    }
  }
}

// Lists cameras for a picker (labels appear once permission was granted).
export async function listCameras() {
  try { return (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput'); } catch { return []; }
}

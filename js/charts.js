// charts.js - shared time-series plotting with axes, legend, hover tooltip
// and a full-screen detail view. A "series" is:
//   { label, unit, d (decimals), color, points(t0, t1, maxPts) -> [[at, v]], valueAt(t) -> v|null }

const $ = (id) => document.getElementById(id);
export const fmtV = (v, d) => (v === null || v === undefined || Number.isNaN(v)) ? '—' : Number(v).toFixed(d);
const fmtTime = (ms) => new Date(ms).toISOString().slice(11, 19);
const fmtRel = (ms) => { const s = Math.round(ms / 1000); return (s < 0 ? '−' : '') + Math.floor(Math.abs(s) / 60) + ':' + String(Math.abs(s) % 60).padStart(2, '0'); };

// ── Tooltip ─────────────────────────────────────────────────────────────────
export function showTip(x, y, html) {
  const tip = $('tip'); tip.innerHTML = html; tip.classList.remove('hidden');
  const r = tip.getBoundingClientRect();
  tip.style.left = Math.min(window.innerWidth - r.width - 8, x + 14) + 'px';
  tip.style.top = Math.max(8, Math.min(window.innerHeight - r.height - 8, y + 14)) + 'px';
}
export function hideTip() { $('tip').classList.add('hidden'); }
export const swatch = (c) => `<i style="background:${c}"></i>`;

// ── Plot ────────────────────────────────────────────────────────────────────
// Draws series on a 2D context of size w x h. Returns the layout used, so
// hover handlers can map pixels back to time/value. opts: { t0, t1, axes,
// minSpan, cursor (time line), hoverT (crosshair time), relTo (x labels as
// time relative to this) }.
export function plot(g, w, h, series, opts) {
  const { t0, t1, axes = true, minSpan = 0 } = opts;
  const padL = axes ? 46 : 4, padR = 8, padT = axes ? 6 : 4, padB = axes ? 18 : 4;
  const pw = Math.max(10, w - padL - padR), ph = Math.max(10, h - padT - padB);
  const maxPts = Math.round(pw * 2);
  const data = series.map(s => s.points(t0, t1, maxPts));
  let lo = Infinity, hi = -Infinity;
  for (const d of data) for (const p of d) { if (p[1] < lo) lo = p[1]; if (p[1] > hi) hi = p[1]; }
  if (!Number.isFinite(lo)) { lo = 0; hi = 1; }
  if (hi - lo < minSpan) { const m = (hi + lo) / 2; lo = m - minSpan / 2; hi = m + minSpan / 2; }
  if (hi - lo < 1e-9) { lo -= 0.5; hi += 0.5; }
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
  const X = (t) => padL + (t - t0) / (t1 - t0 || 1) * pw, Y = (v) => padT + ph - (v - lo) / (hi - lo) * ph;
  // grid + axes
  g.font = '10px system-ui'; g.textBaseline = 'middle';
  if (axes) {
    const ticks = niceTicks(lo, hi, Math.max(2, Math.floor(ph / 28)));
    g.strokeStyle = '#1f1f22'; g.fillStyle = '#7a7a80'; g.lineWidth = 1; g.textAlign = 'right';
    for (const v of ticks) { const y = Math.round(Y(v)) + 0.5; g.beginPath(); g.moveTo(padL, y); g.lineTo(padL + pw, y); g.stroke(); g.fillText(trimNum(v), padL - 4, y); }
    g.textAlign = 'center'; g.textBaseline = 'top';
    const nx = Math.max(2, Math.floor(pw / 90));
    for (let i = 0; i <= nx; i++) {
      const t = t0 + (t1 - t0) * i / nx, x = X(t);
      g.fillText(opts.relTo !== undefined ? fmtRel(t - opts.relTo) : fmtTime(t), Math.min(w - 22, Math.max(padL + 14, x)), padT + ph + 4);
    }
  }
  // series
  data.forEach((d, si) => {
    g.strokeStyle = series[si].color; g.lineWidth = 1.8; g.beginPath(); let pen = false, lt = -Infinity;
    for (const [t, v] of d) {
      if (v === null) { pen = false; continue; }
      if (pen && t - lt > 3000) pen = false;   // data gap
      if (!pen) { g.moveTo(X(t), Y(v)); pen = true; } else g.lineTo(X(t), Y(v));
      lt = t;
    }
    g.stroke();
  });
  if (opts.cursor !== undefined && opts.cursor >= t0 && opts.cursor <= t1) {
    g.strokeStyle = 'rgba(255,255,255,.35)'; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(X(opts.cursor), padT); g.lineTo(X(opts.cursor), padT + ph); g.stroke(); g.setLineDash([]);
  }
  if (opts.hoverT !== undefined && opts.hoverT !== null) {
    const x = X(opts.hoverT);
    g.strokeStyle = 'rgba(255,255,255,.8)'; g.beginPath(); g.moveTo(x, padT); g.lineTo(x, padT + ph); g.stroke();
    series.forEach(s => { const v = s.valueAt(opts.hoverT); if (v !== null && v !== undefined) { g.fillStyle = s.color; g.beginPath(); g.arc(x, Y(v), 3.5, 0, 7); g.fill(); } });
  }
  return { t0, t1, padL, padR, pw, lo, hi, X, Y, tAtX: (px) => t0 + (px - padL) / pw * (t1 - t0) };
}
function niceTicks(lo, hi, n) {
  const span = hi - lo, step0 = span / n, mag = 10 ** Math.floor(Math.log10(step0)), r = step0 / mag;
  const step = (r < 1.5 ? 1 : r < 3 ? 2 : r < 7 ? 5 : 10) * mag;
  const out = []; for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}
const trimNum = (v) => Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1).replace(/\.0$/, '') : v.toFixed(2).replace(/0$/, '').replace(/\.0$/, '');

export function tipHtml(t, series, extra = '') {
  return `<b>${new Date(t).toISOString().slice(11, 23)} UTC</b>` + series.map(s =>
    `<div>${swatch(s.color)}${s.label}: <b>${fmtV(s.valueAt(t), s.d)}</b> ${s.unit}</div>`).join('') + extra;
}

// Stats over [t0, t1] from full-resolution points.
export function stats(s, t0, t1) {
  const p = s.points(t0, t1, Infinity).filter(q => q[1] !== null);
  if (!p.length) return null;
  let mn = Infinity, mx = -Infinity, sum = 0, tmn = 0, tmx = 0;
  for (const [t, v] of p) { if (v < mn) { mn = v; tmn = t; } if (v > mx) { mx = v; tmx = t; } sum += v; }
  return { min: mn, max: mx, avg: sum / p.length, tmn, tmx, n: p.length };
}

// ── Detail view (modal) ─────────────────────────────────────────────────────
// open({ title, series, note, ranges, now(), cursor(), seek(t), minSpan })
let D = null;
export function openDetail(cfg) {
  D = { ...cfg, range: cfg.defaultRange || '2m', hoverT: null };
  $('dtTitle').textContent = cfg.title;
  $('dtNote').innerHTML = cfg.note || '';
  const rb = $('dtRanges'); rb.innerHTML = '';
  for (const [k, label] of cfg.ranges) {
    const b = document.createElement('button'); b.textContent = label; b.dataset.r = k;
    b.onclick = () => { D.range = k; drawDetail(); }; rb.appendChild(b);
  }
  $('detail').classList.remove('hidden');
  drawDetail();
}
export function closeDetail() { D = null; $('detail').classList.add('hidden'); hideTip(); }
export const detailOpen = () => !!D;
export function refreshDetail() { if (D && D.live) drawDetail(); }

function detailRange() {
  const [t0, t1] = D.rangeOf(D.range);
  return [t0, Math.max(t1, t0 + 1000)];
}
function drawDetail() {
  if (!D) return;
  for (const b of $('dtRanges').children) b.classList.toggle('on', b.dataset.r === D.range);
  const cv = $('dtCanvas'), r = cv.getBoundingClientRect(), dpr = devicePixelRatio || 1;
  if (cv.width !== Math.round(r.width * dpr) || cv.height !== Math.round(r.height * dpr)) { cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr); }
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, r.width, r.height);
  const [t0, t1] = detailRange();
  D.layout = plot(g, r.width, r.height, D.series, { t0, t1, axes: true, minSpan: D.minSpan || 0, cursor: D.cursor(), hoverT: D.hoverT });
  // legend + stats table
  let html = '<tr><th></th><th>now</th><th>min</th><th>max</th><th>avg</th></tr>';
  const cur = D.cursor();
  for (const s of D.series) {
    const st = stats(s, t0, t1);
    html += `<tr><td>${swatch(s.color)}${s.label} <span class="muted">${s.unit}</span></td><td><b>${fmtV(s.valueAt(cur), s.d)}</b></td>` +
      (st ? `<td data-t="${st.tmn}" class="jump">${fmtV(st.min, s.d)}</td><td data-t="${st.tmx}" class="jump">${fmtV(st.max, s.d)}</td><td>${fmtV(st.avg, s.d)}</td>` : '<td>—</td><td>—</td><td>—</td>') + '</tr>';
  }
  $('dtStats').innerHTML = html;
}

export function initDetail() {
  const cv = $('dtCanvas');
  cv.addEventListener('mousemove', (e) => {
    if (!D || !D.layout) return;
    const r = cv.getBoundingClientRect(), t = D.layout.tAtX(e.clientX - r.left);
    if (t < D.layout.t0 || t > D.layout.t1) { D.hoverT = null; hideTip(); drawDetail(); return; }
    D.hoverT = t; drawDetail();
    showTip(e.clientX, e.clientY, tipHtml(t, D.series, D.seek ? '<div class="muted">click to jump here</div>' : ''));
  });
  cv.addEventListener('mouseleave', () => { if (D) { D.hoverT = null; drawDetail(); } hideTip(); });
  cv.addEventListener('click', (e) => {
    if (!D || !D.layout || !D.seek) return;
    const r = cv.getBoundingClientRect(); D.seek(D.layout.tAtX(e.clientX - r.left)); drawDetail();
  });
  $('dtStats').addEventListener('click', (e) => { const td = e.target.closest('[data-t]'); if (td && D && D.seek) { D.seek(+td.dataset.t); drawDetail(); } });
  $('dtClose').onclick = closeDetail;
  $('detail').addEventListener('click', (e) => { if (e.target.id === 'detail') closeDetail(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDetail(); });
  window.addEventListener('resize', () => D && drawDetail());
}

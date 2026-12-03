// mapview.js - Web Mercator view with satellite tiles, zoom/pan/fit/follow.
// Imagery: Esri World Imagery (free with attribution). Google tiles are not
// used: their terms only allow them inside Google's own Maps API.
const TILE = 256;
const TILE_URL = (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
export const ATTRIBUTION = 'Imagery © Esri, Maxar, Earthstar Geographics, GIS User Community';
const MAX_Z = 19;

// World coordinates at zoom 0 (0..256).
export const wx = (lon) => (lon + 180) / 360 * TILE;
export const wy = (lat) => { const s = Math.sin(lat * Math.PI / 180); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * TILE; };

export class MapView {
  constructor(onChange) {
    this.cx = 0; this.cy = 0; this.s = 1;   // centre (world units) and pixels per world unit
    this.w = 1; this.h = 1; this.fitted = false; this.follow = false; this.satellite = true;
    this.tiles = new Map(); this.loaded = 0; this.onChange = onChange; this.ver = 0;
  }
  X(lon) { return (wx(lon) - this.cx) * this.s + this.w / 2; }
  Y(lat) { return (wy(lat) - this.cy) * this.s + this.h / 2; }
  lonAt(px) { return ((px - this.w / 2) / this.s + this.cx) / TILE * 360 - 180; }
  latAt(py) { const y = (py - this.h / 2) / this.s + this.cy, n = Math.PI - 2 * Math.PI * y / TILE; return 180 / Math.PI * Math.atan(Math.sinh(n)); }
  setSize(w, h) { if (w !== this.w || h !== this.h) { this.w = w; this.h = h; this.ver++; } }
  fit(points) {   // points: [{lat, lon}]
    if (!points.length) return;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of points) { const x = wx(p.lon), y = wy(p.lat); if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    this.cx = (x0 + x1) / 2; this.cy = (y0 + y1) / 2;
    this.s = Math.min(this.w * 0.88 / Math.max(x1 - x0, 1e-7), this.h * 0.88 / Math.max(y1 - y0, 1e-7), TILE * 2 ** MAX_Z / TILE);
    this.fitted = true; this.ver++;
  }
  zoomAt(px, py, f) {
    const mx = (px - this.w / 2) / this.s + this.cx, my = (py - this.h / 2) / this.s + this.cy;
    this.s = Math.min(Math.max(this.s * f, 0.5), 2 ** (MAX_Z + 1));
    this.cx = mx - (px - this.w / 2) / this.s; this.cy = my - (py - this.h / 2) / this.s;
    this.ver++;
  }
  pan(dx, dy) { this.cx -= dx / this.s; this.cy -= dy / this.s; this.ver++; }
  // Keep (lat, lon) inside the middle 60% of the view.
  keepInView(lat, lon) {
    const x = this.X(lon), y = this.Y(lat), mx = this.w * 0.2, my = this.h * 0.2;
    if (x < mx || x > this.w - mx || y < my || y > this.h - my) { this.cx = wx(lon); this.cy = wy(lat); this.ver++; }
  }
  drawTiles(g) {
    if (!this.satellite) return;
    const z = Math.max(0, Math.min(MAX_Z, Math.round(Math.log2(this.s))));
    const n = 2 ** z, ts = TILE * this.s / n;               // tile size on screen
    const wl = this.cx - this.w / 2 / this.s, wt = this.cy - this.h / 2 / this.s;
    const x0 = Math.floor(wl * n / TILE), y0 = Math.floor(wt * n / TILE);
    const x1 = Math.floor((wl + this.w / this.s) * n / TILE), y1 = Math.floor((wt + this.h / this.s) * n / TILE);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 80) return;          // safety: absurd zoom-out
    for (let ty = Math.max(0, y0); ty <= Math.min(n - 1, y1); ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const txw = ((tx % n) + n) % n, key = `${z}/${txw}/${ty}`;
        let img = this.tiles.get(key);
        if (!img) {
          img = new Image(); img.crossOrigin = 'anonymous';
          img.onload = () => { this.loaded++; this.ver++; this.onChange && this.onChange(); };
          img.src = TILE_URL(z, txw, ty); this.tiles.set(key, img);
          if (this.tiles.size > 600) this.tiles.delete(this.tiles.keys().next().value);
        }
        const sx = (tx * TILE / n - this.cx) * this.s + this.w / 2, sy = (ty * TILE / n - this.cy) * this.s + this.h / 2;
        if (img.complete && img.naturalWidth) g.drawImage(img, sx, sy, ts + 0.5, ts + 0.5);
      }
    }
    g.fillStyle = 'rgba(0,0,0,0.35)'; g.fillRect(0, 0, this.w, this.h);   // dim so the trail colours stand out
  }
}

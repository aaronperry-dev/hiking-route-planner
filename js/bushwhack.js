// Off-trail travel surface: a regular lat/lon grid sampled from the DEM.
// Water and cliffs block cells; wetlands cost extra. Slope limits are applied
// per move in the router so they follow the user's setting.
import { toRad } from './geo.js';
import { isClosed } from './graph.js';

export class OffTrailGrid {
  constructor(b, spacing, elevAt, features = {}) {
    const mid = (b.s + b.n) / 2;
    this.spacing = spacing;
    this.dLat = spacing / 111320;
    this.dLon = spacing / (111320 * Math.cos(toRad(mid)));
    this.lat0 = b.s;
    this.lon0 = b.w;
    this.rows = Math.floor((b.n - b.s) / this.dLat) + 1;
    this.cols = Math.floor((b.e - b.w) / this.dLon) + 1;
    this.size = this.rows * this.cols;
    this.dy = this.dLat * 111320;
    this.dx = this.dLon * 111320 * Math.cos(toRad(mid));
    this.dd = Math.hypot(this.dx, this.dy);
    this.elev = new Float32Array(this.size);
    this.blocked = new Uint8Array(this.size);
    this.mult = new Float32Array(this.size).fill(1);

    for (let r = 0; r < this.rows; r++)
      for (let c = 0; c < this.cols; c++) {
        const i = r * this.cols + c;
        const z = elevAt(this.lat(r), this.lon(c));
        if (Number.isFinite(z)) this.elev[i] = z;
        else this.blocked[i] = 1;
      }
    // vegetation difficulty (LANDFIRE): mean of 5 samples per cell; water blocks the cell;
    // thick growth near treeline (krummholz) is much harder still
    this.veg = new Float32Array(this.size).fill(1);
    this.vegKnown = 0;
    if (features.veg) {
      const qLat = this.dLat / 4, qLon = this.dLon / 4;
      const KRUMM = features.krummholzElev ?? 1340;
      for (let r = 0; r < this.rows; r++)
        for (let c = 0; c < this.cols; c++) {
          const i = r * this.cols + c, la = this.lat(r), lo = this.lon(c);
          const center = features.veg.at(la, lo);
          if (center === Infinity) { this.blocked[i] = 1; continue; }
          let sum = 0, k = 0;
          for (const [a, b] of [[0, 0], [qLat, qLon], [-qLat, qLon], [qLat, -qLon], [-qLat, -qLon]]) {
            const v = features.veg.at(la + a, lo + b);
            if (v != null && v !== Infinity) { sum += v; k++; }
          }
          if (!k) continue;
          let v = sum / k;
          if (this.elev[i] > KRUMM && v > 1.8) v *= 1.6;
          this.veg[i] = v;
          this.mult[i] = v;
          this.vegKnown++;
        }
    }
    for (const ring of features.water || []) {
      this._line(ring, (i) => (this.blocked[i] = 1));
      if (isClosed(ring)) this._fill(ring, (i) => (this.blocked[i] = 1));
    }
    for (const line of features.cliffs || []) this._line(line, (i) => (this.blocked[i] = 1));
    for (const ring of features.wetland || [])
      if (isClosed(ring)) this._fill(ring, (i) => (this.mult[i] = Math.max(this.mult[i], 2.5)));
  }

  lat(r) { return this.lat0 + r * this.dLat; }
  lon(c) { return this.lon0 + c * this.dLon; }
  latOf(i) { return this.lat(Math.floor(i / this.cols)); }
  lonOf(i) { return this.lon(i % this.cols); }

  cellOf(lat, lon) {
    const r = Math.round((lat - this.lat0) / this.dLat);
    const c = Math.round((lon - this.lon0) / this.dLon);
    if (r < 0 || c < 0 || r >= this.rows || c >= this.cols) return -1;
    return r * this.cols + c;
  }

  _line(pts, fn) {
    for (let k = 0; k + 1 < pts.length; k++) {
      const [a0, a1] = pts[k], [b0, b1] = pts[k + 1];
      const n = Math.max(1, Math.ceil(Math.max(Math.abs(b0 - a0) / this.dLat, Math.abs(b1 - a1) / this.dLon) * 2));
      for (let s = 0; s <= n; s++) {
        const t = s / n;
        const i = this.cellOf(a0 + (b0 - a0) * t, a1 + (b1 - a1) * t);
        if (i >= 0) fn(i);
      }
    }
  }

  // Scanline polygon fill on cell centres
  _fill(ring, fn) {
    let mn = Infinity, mx = -Infinity;
    for (const p of ring) { mn = Math.min(mn, p[0]); mx = Math.max(mx, p[0]); }
    const r0 = Math.max(0, Math.ceil((mn - this.lat0) / this.dLat));
    const r1 = Math.min(this.rows - 1, Math.floor((mx - this.lat0) / this.dLat));
    for (let r = r0; r <= r1; r++) {
      const y = this.lat(r);
      const xs = [];
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [yi, xi] = ring[i], [yj, xj] = ring[j];
        if ((yi > y) !== (yj > y)) xs.push(xi + ((y - yi) * (xj - xi)) / (yj - yi));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const c0 = Math.max(0, Math.ceil((xs[k] - this.lon0) / this.dLon));
        const c1 = Math.min(this.cols - 1, Math.floor((xs[k + 1] - this.lon0) / this.dLon));
        for (let c = c0; c <= c1; c++) fn(r * this.cols + c);
      }
    }
  }
}

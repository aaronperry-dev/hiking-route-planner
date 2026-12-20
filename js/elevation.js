// Terrain elevation from AWS Open Data "Terrain Tiles" (Terrarium PNG encoding).
// In the US these are built from USGS 3DEP; zoom 13 is ~14 m/pixel at 44°N.
const TILE_URL = (z, x, y) =>
  `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;

export const lon2tx = (lon, z) => ((lon + 180) / 360) * 2 ** z;
export const lat2ty = (lat, z) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z;
};

export class TerrariumDEM {
  constructor(z = 13) {
    this.z = z;
    this.tiles = new Map();
  }

  async load(b, onProgress = () => {}) {
    const z = this.z;
    const x0 = Math.floor(lon2tx(b.w, z)), x1 = Math.floor(lon2tx(b.e, z));
    const y0 = Math.floor(lat2ty(b.n, z)), y1 = Math.floor(lat2ty(b.s, z));
    const jobs = [];
    for (let x = x0; x <= x1; x++)
      for (let y = y0; y <= y1; y++)
        if (!this.tiles.has(`${x}/${y}`)) jobs.push([x, y]);
    const total = jobs.length;
    let done = 0;
    const worker = async () => {
      while (jobs.length) {
        const [x, y] = jobs.pop();
        this.tiles.set(`${x}/${y}`, await this.fetchTile(x, y));
        onProgress(++done, total);
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
  }

  async fetchTile(x, y) {
    const r = await fetch(TILE_URL(this.z, x, y), { mode: 'cors' });
    if (!r.ok) throw new Error(`Terrain tile ${this.z}/${x}/${y}: HTTP ${r.status}`);
    const bmp = await createImageBitmap(await r.blob(), {
      colorSpaceConversion: 'none',
      premultiplyAlpha: 'none',
    });
    const c = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(256, 256)
      : Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, 256, 256).data;
    const out = new Float32Array(65536);
    for (let i = 0; i < 65536; i++) {
      const k = i * 4;
      out[i] = d[k] * 256 + d[k + 1] + d[k + 2] / 256 - 32768;
    }
    return out;
  }

  px(ix, iy) {
    const t = this.tiles.get(`${ix >> 8}/${iy >> 8}`);
    return t ? t[(iy & 255) * 256 + (ix & 255)] : NaN;
  }

  // Bilinear elevation in metres
  elevAt(lat, lon) {
    const fx = lon2tx(lon, this.z) * 256 - 0.5;
    const fy = lat2ty(lat, this.z) * 256 - 0.5;
    const ix = Math.floor(fx), iy = Math.floor(fy);
    const ax = fx - ix, ay = fy - iy;
    const a = this.px(ix, iy), b = this.px(ix + 1, iy);
    const c = this.px(ix, iy + 1), d = this.px(ix + 1, iy + 1);
    return (a * (1 - ax) + b * ax) * (1 - ay) + (c * (1 - ax) + d * ax) * ay;
  }
}

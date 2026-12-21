// Bushwhack difficulty from LANDFIRE 2024 vegetation (see scripts/build_vegetation.py).
// Tiles: data/veg/t/<i>_<j>.png, 8-bit gray, 0 = no data, 255 = water, else m = 1 + (v-1)/40.
let manifestP = null;
const cache = new Map();

export function loadVegManifest() {
  if (!manifestP)
    manifestP = fetch('data/veg/manifest.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  return manifestP;
}

async function decode(url, px) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const bmp = await createImageBitmap(await r.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(px, px)
    : Object.assign(document.createElement('canvas'), { width: px, height: px });
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  const d = ctx.getImageData(0, 0, px, px).data;
  const out = new Uint8Array(px * px);
  for (let i = 0; i < out.length; i++) out[i] = d[i * 4];
  return out;
}

/** Load tiles covering bbox; returns a sampler or null when no vegetation data is published. */
export async function loadVegetation(b) {
  const m = await loadVegManifest();
  if (!m?.tiles?.length) return null;
  const per = Math.round(1 / m.tile_deg), px = m.tile_px, have = new Set(m.tiles);
  const tiles = new Map();
  const jobs = [];
  for (let i = Math.floor(b.s * per); i <= Math.floor(b.n * per); i++)
    for (let j = Math.floor(b.w * per); j <= Math.floor(b.e * per); j++) {
      const k = `${i}_${j}`;
      if (!have.has(k)) continue;
      if (!cache.has(k)) cache.set(k, decode(`data/veg/t/${k}.png`, px).catch(() => { cache.delete(k); return null; }));
      jobs.push(cache.get(k).then((a) => a && tiles.set(k, a)));
    }
  await Promise.all(jobs);
  if (!tiles.size) return null;
  const raw = (lat, lon) => {
    const i = Math.floor(lat * per), j = Math.floor(lon * per);
    const t = tiles.get(`${i}_${j}`);
    if (!t) return 0;
    const row = Math.min(px - 1, Math.floor(((i + 1) / per - lat) * per * px));
    const col = Math.min(px - 1, Math.floor((lon - j / per) * per * px));
    return t[row * px + col];
  };
  return {
    manifest: m,
    raw,
    /** multiplier at a point: null = no data, Infinity = water */
    at(lat, lon) {
      const v = raw(lat, lon);
      return v === 0 ? null : v === 255 ? Infinity : 1 + (v - 1) / 40;
    },
  };
}

export const vegLabel = (m) => (m < 1.35 ? 'open woods / meadow' : m < 2 ? 'moderate (mixed forest)' : m < 3 ? 'thick (conifer or scrub)' : 'very thick (dense spruce-fir / krummholz)');
export const vegColor = (m) => (m < 1.35 ? '#2e7d32' : m < 2 ? '#c0ca33' : m < 3 ? '#fb8c00' : '#c62828');

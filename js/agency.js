// Loaders for the data the GitHub Action publishes in /data:
//   data/gis/manifest.json + data/gis/tiles/<i>_<j>.json   (agency trails & USFS roads)
//   data/road_status.json                                  (official WMNF gate status)
const tileCache = new Map();
let manifestP = null;

export function loadManifest() {
  if (!manifestP)
    manifestP = fetch('data/gis/manifest.json', { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
  return manifestP;
}

export async function loadAgencyFeatures(b) {
  const m = await loadManifest();
  if (!m?.tiles?.length) return { manifest: m, features: [] };
  const per = Math.round(1 / m.tile_deg);
  const have = new Set(m.tiles);
  const keys = [];
  for (let i = Math.floor(b.s * per); i <= Math.floor(b.n * per); i++)
    for (let j = Math.floor(b.w * per); j <= Math.floor(b.e * per); j++)
      if (have.has(`${i}_${j}`)) keys.push(`${i}_${j}`);
  const lists = await Promise.all(keys.map((k) => {
    if (!tileCache.has(k))
      tileCache.set(k, fetch(`data/gis/tiles/${k}.json`).then((r) => (r.ok ? r.json() : [])).catch(() => []));
    return tileCache.get(k);
  }));
  // de-duplicate features that span tiles (same source + same geometry ends)
  const seen = new Set(), features = [];
  for (const list of lists)
    for (const f of list) {
      const c = f[2], key = `${f[0]}|${c[0]}|${c[c.length - 1]}|${c.length}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const xs = c.map((p) => p[0]), ys = c.map((p) => p[1]);
      if (Math.max(...ys) < b.s || Math.min(...ys) > b.n || Math.max(...xs) < b.w || Math.min(...xs) > b.e) continue;
      features.push(f);
    }
  return { manifest: m, features };
}

let statusP = null;
export function loadRoadStatus() {
  if (!statusP)
    statusP = fetch('data/road_status.json', { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
  return statusP;
}

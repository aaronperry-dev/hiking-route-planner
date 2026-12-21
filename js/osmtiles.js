// Pre-built OSM routing tiles (built daily by GitHub Actions from Geofabrik extracts).
// Decodes the compact tile format into Overpass-style elements so the rest of the app is unchanged.
let manifestP = null;
const tileCache = new Map();

export function loadOsmManifest() {
  if (!manifestP)
    manifestP = fetch('data/osm/manifest.json', { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
  return manifestP;
}

function fetchTile(k) {
  if (!tileCache.has(k))
    tileCache.set(k, fetch(`data/osm/t/${k}.json`).then((r) => {
      if (!r.ok) throw new Error(`tile ${k}: HTTP ${r.status}`);
      return r.json();
    }).catch((e) => { tileCache.delete(k); throw e; }));
  return tileCache.get(k);
}

/** Tile keys covering a bbox (only those the manifest says exist). */
export function tilesFor(m, b) {
  const per = Math.round(1 / m.tile_deg), have = new Set(m.tiles), keys = [];
  for (let i = Math.floor(b.s * per); i <= Math.floor(b.n * per); i++)
    for (let j = Math.floor(b.w * per); j <= Math.floor(b.e * per); j++)
      if (have.has(`${i}_${j}`)) keys.push(`${i}_${j}`);
  return keys;
}

/**
 * @returns {Promise<{elements:Array, manifest:object, tiles:number}|null>} null when no prebuilt data exists
 */
export async function loadOsmTiles(b, onProgress = () => {}) {
  const m = await loadOsmManifest();
  if (!m?.tiles?.length) return null;
  const keys = tilesFor(m, b);
  if (!keys.length) return null;          // outside NH/ME coverage → caller falls back to Overpass
  let done = 0;
  const docs = await Promise.all(keys.map((k) => fetchTile(k).then((d) => { onProgress(++done, keys.length); return d; })));
  const nodes = new Map(), ways = new Map(), rels = new Map();
  for (const d of docs) {
    const n = d.n;
    for (let i = 0; i < n.length; i += 3)
      if (!nodes.has(n[i])) nodes.set(n[i], { type: 'node', id: n[i], lat: n[i + 1] / 1e6, lon: n[i + 2] / 1e6 });
    for (const [id, tags] of Object.entries(d.t)) {
      const nd = nodes.get(+id);
      if (nd) nd.tags = tags;
    }
    for (const [id, nds, tags, date] of d.w)
      if (!ways.has(id)) {
        const w = { type: 'way', id, nodes: nds };
        if (tags && Object.keys(tags).length) w.tags = tags;
        if (date) w.timestamp = date + 'T00:00:00Z';
        ways.set(id, w);
      }
    for (const [id, tags, members] of d.r)
      if (!rels.has(id)) rels.set(id, { type: 'relation', id, tags, members: members.map((ref) => ({ type: 'way', ref, role: '' })) });
  }
  return { elements: [...nodes.values(), ...ways.values(), ...rels.values()], manifest: m, tiles: keys.length };
}

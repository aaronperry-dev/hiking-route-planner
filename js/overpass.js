// OpenStreetMap data via the Overpass API (tries several public mirrors).
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

export async function overpass(query, signal) {
  let lastErr;
  for (const url of ENDPOINTS) {
    try {
      const r = await fetch(url, {
        method: 'POST',
        body: new URLSearchParams({ data: query }),
        signal,
      });
      if (!r.ok) throw new Error(`${new URL(url).host} returned HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      if (signal?.aborted) throw e;
      lastErr = e;
    }
  }
  throw lastErr || new Error('All Overpass servers failed');
}

// Everything the router needs inside the bounding box:
//  - every highway (trails, herd paths, woods roads, roads)
//  - lifecycle-prefixed ways = abandoned / disused / removed trails
//  - trailheads, parking, peaks
//  - water, wetland and cliffs (constraints for the bushwhack grid)
export function areaQuery(b) {
  const bb = `${b.s.toFixed(5)},${b.w.toFixed(5)},${b.n.toFixed(5)},${b.e.toFixed(5)}`;
  return `[out:json][timeout:150][maxsize:536870912];
(
  way["highway"](${bb});
  way["abandoned:highway"](${bb});
  way["disused:highway"](${bb});
  way["was:highway"](${bb});
  way["razed:highway"](${bb});
  node["highway"="trailhead"](${bb});
  node["amenity"="parking"](${bb});
  way["amenity"="parking"](${bb});
  node["natural"~"^(peak|volcano)$"](${bb});
  way["natural"~"^(water|wetland|cliff)$"](${bb});
  way["waterway"="riverbank"](${bb});
  relation["natural"~"^(water|wetland)$"](${bb});
);
out body;
>;
out skel qt;`;
}

export const fetchArea = (b, signal) => overpass(areaQuery(b), signal);

// Live peak search (fallback when data/peaks.json has not been built yet)
export async function searchPeaksLive(q, signal) {
  const clean = q.replace(/[^\p{L}\p{N} '\-]/gu, '').trim();
  if (clean.length < 3) return [];
  const query = `[out:json][timeout:60];
area["ISO3166-2"~"^US-(NH|ME)$"]["admin_level"="4"]->.a;
node["natural"~"^(peak|volcano)$"]["name"~"${clean}",i](area.a);
out body 200;`;
  const j = await overpass(query, signal);
  return j.elements.map((el) => ({
    n: el.tags.name,
    lat: el.lat,
    lon: el.lon,
    e: parseEle(el.tags.ele),
    s: '',
  }));
}

export function parseEle(v) {
  if (!v) return null;
  const m = String(v).replace(',', '.').match(/-?\d+(\.\d+)?/);
  if (!m) return null;
  let x = parseFloat(m[0]);
  if (/ft|'/.test(v)) x *= 0.3048;
  return Math.round(x * 10) / 10;
}

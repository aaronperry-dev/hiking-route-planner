// Synthetic-mountain test for the routing core:  node test/test_router.mjs
import { buildGraph, CLS } from '../js/graph.js';
import { OffTrailGrid } from '../js/bushwhack.js';
import { Router, planRoutes } from '../js/router.js';
import { bboxAround, haversine } from '../js/geo.js';

const PK = { lat: 44.27, lon: -71.3 };
// cone mountain + a lower subsidiary ridge
const elevAt = (la, lo) => {
  const d = haversine(la, lo, PK.lat, PK.lon);
  return 300 + Math.max(0, 1200 - d * 0.35) + 80 * Math.sin(la * 900);
};

let id = 1;
const els = [];
const node = (lat, lon, tags) => { const n = { type: 'node', id: id++, lat, lon }; if (tags) n.tags = tags; els.push(n); return n.id; };
const line = (a, b, n) => Array.from({ length: n + 1 }, (_, k) => [a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
const way = (pts, tags, ids) => { const nodes = ids || pts.map(([la, lo]) => node(la, lo)); els.push({ type: 'way', id: id++, nodes, tags }); return nodes; };

// Roads: E-W road 5 km south, N-S road 5 km east
const sRoad = way(line([PK.lat - 0.045, PK.lon - 0.07], [PK.lat - 0.045, PK.lon + 0.07], 40), { highway: 'secondary', name: 'Notch Road' });
const eRoad = way(line([PK.lat - 0.04, PK.lon + 0.065], [PK.lat + 0.04, PK.lon + 0.065], 40), { highway: 'unclassified', name: 'East Road' });
const summitId = node(PK.lat, PK.lon, { natural: 'peak', name: 'Test Mountain', ele: '1500' });
// Maintained trail from south road (node index 20) straight to summit
const sTH = sRoad[20];
const sTrailPts = line([PK.lat - 0.045, PK.lon], [PK.lat, PK.lon], 30).slice(1, -1);
way(null, { highway: 'path', name: 'South Trail' }, [sTH, ...sTrailPts.map(([a, b]) => node(a, b)), summitId]);
// Herd path from east road to summit
const eTH = eRoad[20];
way(null, { highway: 'path', informal: 'yes', name: 'East Herd Path' }, [eTH, ...line([PK.lat, PK.lon + 0.065], [PK.lat, PK.lon], 30).slice(1, -1).map(([a, b]) => node(a, b)), summitId]);
// Abandoned trail from south road (further west) to midway on South Trail
const wTH = sRoad[8];
const midSouth = els.find((x) => x.type === 'way' && x.tags?.name === 'South Trail').nodes[15];
way(null, { 'abandoned:highway': 'path', 'abandoned:name': 'Old West Trail' },
  [wTH, ...line([PK.lat - 0.045, PK.lon - 0.042], [PK.lat - 0.0225, PK.lon], 20).slice(1, -1).map(([a, b]) => node(a, b)), midSouth]);
node(PK.lat - 0.0452, PK.lon + 0.0004, { amenity: 'parking', name: 'South Trail Parking' });
// pond NW
const pond = line([PK.lat + 0.01, PK.lon - 0.03], [PK.lat + 0.01, PK.lon - 0.01], 6)
  .concat(line([PK.lat + 0.02, PK.lon - 0.01], [PK.lat + 0.02, PK.lon - 0.03], 6));
const pn = pond.map(([a, b]) => node(a, b)); pn.push(pn[0]);
els.push({ type: 'way', id: id++, nodes: pn, tags: { natural: 'water' } });

const osm = { elements: els };
const b = bboxAround(PK.lat, PK.lon, 6000);
const fmt = (r) => `${r.start.name} → ${r.end.name}: ${(r.stats.total.dist / 1609.344).toFixed(2)} mi, +${Math.round(r.stats.total.gain * 3.28084)} ft, book ${(r.stats.total.book / 3600).toFixed(2)} h, offtrail ${(r.stats.total.byCls[CLS.OFFTRAIL] / 1609.344).toFixed(2)} mi, overlap ${(r.stats.overlap * 100).toFixed(0)}%\n   up: ${r.upCues.map((c) => c.label).join(' > ')}\n   down: ${r.downCues.map((c) => c.label).join(' > ')}`;

const MULT = [1, 1.15, 1.6, 1.05, 1.1, 3, 1.5];
async function run(label, gopts, ropts, popts) {
  const t0 = performance.now();
  const g = buildGraph(osm, { elevAt, peak: { lat: PK.lat, lon: PK.lon, osmId: summitId }, ...gopts });
  const grid = gopts.bushwhack ? new OffTrailGrid(b, 60, elevAt, g) : null;
  const router = new Router(g, grid, { mult: MULT, maxSlopeDeg: 40, ...ropts });
  const routes = await planRoutes(router, g.summit, g.trailheads, { topN: 3, reusePenalty: 6, minSep: 400, ...popts });
  console.log(`\n== ${label}  (${g.n} nodes, ${g.trailheads.length} starts, grid ${grid ? grid.rows + 'x' + grid.cols : '-'}, ${(performance.now() - t0).toFixed(0)} ms)`);
  routes.forEach((r, i) => console.log(` ${i + 1}. ${fmt(r)}`));
  return { routes, grid };
}

const assert = (c, m) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok -', m); };

const a = await run('distance, trails only', { includeHerd: false, includeAbandoned: false }, { objective: 'distance' }, { shape: 'best' });
assert(a.routes[0].upCues.every((c) => c.label === 'South Trail' || c.label === 'Notch Road'), 'trails-only uses South Trail');
const b2 = await run('time, herd+abandoned, loop', { includeHerd: true, includeAbandoned: true }, { objective: 'time' }, { shape: 'loop' });
assert(b2.routes[0].stats.overlap < 0.6, 'loop descent mostly differs from ascent');
const c = await run('gain, bushwhack on', { includeHerd: true, includeAbandoned: true, bushwhack: true, roadside: true }, { objective: 'gain' }, { shape: 'best' });
const d = await run('distance, bushwhack, offtrail mult 1', { includeHerd: false, includeAbandoned: false, bushwhack: true, roadside: true }, { objective: 'distance', mult: [1, 1, 1, 1, 1, 1, 1] }, { shape: 'best' });
assert(d.routes.some((r) => r.stats.total.byCls[CLS.OFFTRAIL] > 100), 'cheap bushwhack produces off-trail travel');
// pond cells must never be on a path
const pondCellsHit = d.routes.some((r) => [...r.ascent.pts, ...r.descent.pts].some(([la, lo]) => la > PK.lat + 0.0105 && la < PK.lat + 0.0195 && lo > PK.lon - 0.0295 && lo < PK.lon - 0.0105));
assert(!pondCellsHit, 'routes avoid the pond');
const e = await run('traverse', { includeHerd: true, includeAbandoned: true }, { objective: 'distance' }, { shape: 'traverse' });
assert(e.routes[0].start.node !== e.routes[0].end.node, 'traverse ends at a different trailhead');
// trailless summit, no bushwhack -> should throw helpful error
try {
  buildGraph({ elements: els.filter((x) => !(x.type === 'way' && x.tags && (x.tags.name || '').match(/South Trail|East Herd/))) },
    { elevAt, peak: { lat: PK.lat, lon: PK.lon }, includeHerd: true, includeAbandoned: true });
  assert(false, 'trailless summit throws');
} catch (err) { assert(/bushwhack/.test(err.message), 'trailless summit throws helpful error'); }


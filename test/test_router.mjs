// Synthetic-mountain test for the routing core:  node test/test_router.mjs
import { buildGraph, CLS } from '../js/graph.js';
import { conflate } from '../js/conflate.js';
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
way(null, { highway: 'unclassified', name: 'East Road' }, [sRoad[sRoad.length - 1], eRoad[0]]);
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

const MULT = [1, 1.15, 1.6, 1.05, 1.1, 3, 1.5, 1.3, 1];
async function run(label, gopts, ropts, popts, data = osm) {
  const t0 = performance.now();
  const g = buildGraph(data, { elevAt, peak: { lat: PK.lat, lon: PK.lon, osmId: summitId }, bbox: b, ...gopts });
  const grid = gopts.bushwhack ? new OffTrailGrid(b, 60, elevAt, g) : null;
  const router = new Router(g, grid, { mult: MULT, maxSlopeDeg: 40, ...ropts });
  const routes = await planRoutes(router, g.summit, g.trailheads, { topN: 3, reusePenalty: 6, minSep: 400, ...popts });
  console.log(`\n== ${label}  (${g.n} nodes, ${g.trailheads.length} starts, grid ${grid ? grid.rows + 'x' + grid.cols : '-'}, ${(performance.now() - t0).toFixed(0)} ms)`);
  routes.forEach((r, i) => console.log(` ${i + 1}. ${fmt(r)}`));
  return { routes, grid, g };
}

const assert = (c, m) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok -', m); };

const a = await run('distance, trails only', { includeHerd: false, includeAbandoned: false }, { objective: 'distance' }, { shape: 'best' });
assert(a.routes[0].upCues.every((c) => c.cls === CLS.APPROACH || c.label === 'South Trail' || c.label === 'Notch Road'), 'trails-only uses South Trail');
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


// ================= gates + agency conflation =================
// A gated forest road (ref FR 16) runs north from Notch Road to a trailhead lot; a trail goes on to the summit.
const gateNode = sRoad[30];
const gRoadIds = way(line([PK.lat - 0.045, PK.lon + 0.0144], [PK.lat - 0.02, PK.lon + 0.0144], 10), { highway: 'unclassified', name: 'Gate Brook Road', ref: 'FR 16' });
way(null, { highway: 'unclassified', name: 'Gate Brook Road', ref: 'FR 16' }, [gateNode, gRoadIds[0]]);
node(PK.lat - 0.0199, PK.lon + 0.0145, { amenity: 'parking', name: 'Gate Brook Trailhead' });
way(null, { highway: 'path', name: 'Gate Brook Trail' }, [gRoadIds[gRoadIds.length - 1],
  ...line([PK.lat - 0.02, PK.lon + 0.0144], [PK.lat, PK.lon], 12).slice(1, -1).map(([a, c]) => node(a, c)), summitId]);
const status = { roads: [{ name: 'Gate Brook Rd', fr: ['16'], keys: ['gate brook road'], status: 'closed', updated: '2026-12-07', trailsnh: 'x' }] };
const osm2 = structuredClone({ elements: els });
// agency: USFS knows South Trail as "SOUTH RIDGE TRAIL"; NH GRANIT has a west trail OSM lacks
const ag = { features: [
  ['fs', { n: 'SOUTH RIDGE TRAIL', no: '42' }, line([PK.lat - 0.045, PK.lon + 0.00005], [PK.lat, PK.lon + 0.00005], 40).map(([a, c]) => [c, a])],
  ['nh', { n: 'Western Slide Path' }, line([PK.lat, PK.lon - 0.045], [PK.lat, PK.lon], 40).map(([a, c]) => [c, a])],
  ['fr', { r: '16', n: 'GATE BROOK' }, line([PK.lat - 0.045, PK.lon + 0.0144], [PK.lat - 0.02, PK.lon + 0.0144], 5).map(([a, c]) => [c, a])],
] };
// west end needs a road so the agency trail is reachable
way(line([PK.lat - 0.02, PK.lon - 0.0451], [PK.lat + 0.02, PK.lon - 0.0451], 8), { highway: 'secondary', name: 'West Road' });
const osm3 = structuredClone({ elements: els });
const rep3 = conflate(osm3, ag, status, b);
console.log('\nconflate report:', { confirmed: rep3.confirmed, renamed: rep3.renamed, added: rep3.added, gated: [...rep3.gated.keys()] });
assert(rep3.renamed.some((r) => r.agency === 'South Ridge Trail'), 'USFS name difference detected and smart-cased');
assert(rep3.added.some((a) => a.name === 'Western Slide Path' && a.m > 2000), 'agency-only trail added');
assert(rep3.gated.has(0), 'FR 16 road matched to WMNF status entry');

const cur = await run('current gates, conflated', { includeHerd: false, includeAbandoned: false, roadStatus: status, roadMode: 'current' }, { objective: 'distance' }, { shape: 'best', topN: 6 }, osm3);
const starts = cur.g.trailheads.map((t) => t.kind + ':' + t.name);
console.log(' starts:', starts.join(' | '));
assert(!starts.some((s) => s.includes('Gate Brook Trailhead')), 'trailhead behind closed gate is not offered');
assert(starts.some((s) => s.startsWith('gate:Gate: Gate Brook Road')), 'gate is offered as a start');
const viaGate = cur.routes.find((r) => r.start.kind === 'gate');
assert(viaGate && viaGate.gates[0].closed && viaGate.gates[0].walk > 2000, 'gate route walks the closed road');
assert(cur.routes.some((r) => r.upCues.some((c) => c.label === 'South Ridge Trail' && c.official.startsWith('USFS'))), 'route uses USFS trail name');
assert(cur.routes.some((r) => r.upCues.some((c) => c.cls === CLS.AGENCY)), 'agency-only trail is routable');
const sum = await run('summer: all gates open', { includeHerd: false, includeAbandoned: false, roadStatus: status, roadMode: 'summer' }, { objective: 'distance' }, { shape: 'best', topN: 6 }, structuredClone(osm3));
assert(sum.g.trailheads.some((t) => t.name === 'Gate Brook Trailhead'), 'summer mode offers the trailhead past the gate');
const noAg = await run('agency trails off', { includeHerd: false, includeAbandoned: false, includeAgency: false, roadStatus: status }, { objective: 'distance' }, { shape: 'best', topN: 6 }, structuredClone(osm3));
assert(!noAg.routes.some((r) => r.upCues.some((c) => c.cls === CLS.AGENCY)), 'agency toggle removes agency-only trails');


// ================= parking =================
// Gravel FR (grade2, car OK) to "Pond Lot"; beyond it a grade4 track (4×4 only) to "High Lot".
const pondRd = way(line([PK.lat - 0.045, PK.lon - 0.0222], [PK.lat - 0.028, PK.lon - 0.0222], 8), { highway: 'track', tracktype: 'grade2', surface: 'gravel', name: 'Pond Road' });
way(null, { highway: 'track', tracktype: 'grade2', surface: 'gravel', name: 'Pond Road' }, [sRoad[12], pondRd[0]]);
const highRd = way(null, { highway: 'track', tracktype: 'grade4', name: 'High Road' },
  [pondRd[pondRd.length - 1], ...line([PK.lat - 0.028, PK.lon - 0.0222], [PK.lat - 0.018, PK.lon - 0.0222], 5).slice(1).map(([a, c]) => node(a, c))]);
node(PK.lat - 0.0281, PK.lon - 0.0224, { amenity: 'parking', name: 'Pond Lot', capacity: '12', fee: 'no' });
node(PK.lat - 0.0179, PK.lon - 0.0224, { amenity: 'parking', name: 'High Lot' });
way(null, { highway: 'path', name: 'High Trail' }, [highRd[highRd.length - 1],
  ...line([PK.lat - 0.018, PK.lon - 0.0222], [PK.lat, PK.lon], 10).slice(1, -1).map(([a, c]) => node(a, c)), summitId]);
const osm4 = structuredClone({ elements: els });
conflate(osm4, ag, status, b);
const pk = (veh) => buildGraph(structuredClone(osm4), { elevAt, peak: { lat: PK.lat, lon: PK.lon, osmId: summitId }, bbox: b,
  includeHerd: false, includeAbandoned: false, roadStatus: status, vehicle: veh });
const gCar = pk('car'), g4 = pk('4x4');
const names = (g) => g.trailheads.map((t) => `${t.kind}:${t.name}:${t.score}`);
console.log('\ncar starts:', names(gCar).join(' | '));
console.log('4x4 starts:', names(g4).join(' | '));
assert(gCar.trailheads.some((t) => t.name === 'Pond Lot' && t.facts.some((f) => /unpaved/.test(f))), 'car reaches Pond Lot on gravel (unpaved drive reported)');
assert(!gCar.trailheads.some((t) => t.name === 'High Lot'), 'car cannot reach High Lot (grade4 track)');
assert(gCar.trailheads.some((t) => t.name === 'Pond Lot' && t.facts.some((f) => /4×4/.test(f))), 'car is told the road past Pond Lot needs a 4x4');
assert(g4.trailheads.some((t) => t.name === 'High Lot'), '4x4 reaches High Lot');
assert(!gCar.trailheads.some((t) => t.kind === 'crossing' && /South Ridge Trail @ Notch/.test(t.name)), 'trail crossing next to a lot is folded into the lot');
const lot = gCar.trailheads.find((t) => t.name === 'South Trail Parking');
assert(lot && lot.kind === 'lot' && lot.score >= 80, 'mapped lot scores Easy');

// trade-off: with parking ignored the short crossing wins; valuing easy parking moves #1 to a lot
const runPk = async (w) => {
  const g = pk('car');
  const r = new Router(g, null, { objective: 'distance', mult: MULT, maxSlopeDeg: 40 });
  return planRoutes(r, g.summit, g.trailheads, { shape: 'best', topN: 4, reusePenalty: 6, minSep: 400, parkWeightM: w });
};
const r0 = await runPk(0), r5 = await runPk(5 * 1609);
console.log(' parkW=0 :', r0.map((r) => `${r.start.kind}:${r.start.name}(${r.start.score}) ${(r.stats.total.dist / 1609).toFixed(2)}mi`).join(' | '));
console.log(' parkW=5 :', r5.map((r) => `${r.start.kind}:${r.start.name}(${r.start.score}) ${(r.stats.total.dist / 1609).toFixed(2)}mi`).join(' | '));
const rankOf = (rs) => rs.findIndex((r) => r.start.kind === 'crossing');
assert(rankOf(r0) >= 0 && rankOf(r5) > rankOf(r0), 'valuing easy parking ranks a tough roadside crossing lower');


// ================= vegetation-aware bushwhacking =================
// A wall of dense spruce (×4) east of the summit, with open hardwoods north and south of it.
const wall = { at: (la, lo) => (Math.abs(la - PK.lat) < 0.004 && lo > PK.lon + 0.012 && lo < PK.lon + 0.05 ? 4 : 1.05) };
const runVeg = async (veg) => {
  const g = buildGraph(structuredClone(osm4), { elevAt, peak: { lat: PK.lat, lon: PK.lon, osmId: summitId }, bbox: b,
    includeHerd: false, includeAbandoned: false, includeAgency: false, bushwhack: true, parkingMode: 'roadside', vehicle: 'awd' });
  const grid = new OffTrailGrid(b, 60, elevAt, { water: g.water, wetland: g.wetland, cliffs: g.cliffs, veg });
  const r = new Router(g, grid, { objective: 'time', mult: [1, 1, 1, 1, 1, 1.2, 1, 1, 1], maxSlopeDeg: 40 });
  const fixed = g.trailheads.find((t) => t.kind === 'roadside' && Math.abs(t.lat - PK.lat) < 0.003 && t.lon > PK.lon + 0.06);
  return planRoutes(r, g.summit, g.trailheads, { shape: 'best', topN: 1, reusePenalty: 6, minSep: 400, fixedStart: fixed, parkWeightM: 0 });
};
const [noVeg] = await runVeg(null), [withVeg] = await runVeg(wall);
const thickShare = (rt) => { const vb = rt.stats.total.vegBands; return vb ? vb[3] / vb.reduce((a, c) => a + c, 0) : null; };
const inWall = (rt) => rt.ascent.pts.filter(([la, lo]) => Math.abs(la - PK.lat) < 0.004 && lo > PK.lon + 0.012 && lo < PK.lon + 0.05).length;
console.log(`\nbushwhack E side — no veg: ${(noVeg.stats.total.dist / 1609).toFixed(2)} mi, ${inWall(noVeg)} pts in spruce wall | with veg: ${(withVeg.stats.total.dist / 1609).toFixed(2)} mi, ${inWall(withVeg)} pts in wall, very-thick share ${(100 * thickShare(withVeg)).toFixed(0)}%`);
console.log('  veg cues:', withVeg.upCues.filter((c) => c.veg).map((c) => `${c.label} ${(c.d / 1609).toFixed(2)}mi veg×${c.veg.toFixed(2)}`).join(' | '));
assert(inWall(noVeg) > 10, 'without vegetation the bushwhack goes straight through the spruce');
assert(inWall(withVeg) < inWall(noVeg) / 3, 'vegetation-aware bushwhack detours around dense spruce');
assert(withVeg.stats.total.dist < noVeg.stats.total.dist * 1.6, 'detour stays reasonably direct');

if (process.env.DUMP) {
  const fs = await import('node:fs');
  fs.writeFileSync(process.env.DUMP + '/osm.json', JSON.stringify({ elements: els }));
  fs.writeFileSync(process.env.DUMP + '/agency.json', JSON.stringify(ag.features));
  fs.writeFileSync(process.env.DUMP + '/status.json', JSON.stringify(status));
}

if (process.env.DUMP) {
  const fs = await import('node:fs');
  fs.writeFileSync(process.env.DUMP + '/osm.json', JSON.stringify({ elements: els }));
}

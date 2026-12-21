// Builds a walkable graph from Overpass JSON: one graph node per OSM node,
// one undirected edge per way segment, with direction-dependent climb/descent.
import { haversine, toRad } from './geo.js';
import { driveLevel, pavedOf, vehicleNeed, findStarts } from './parking.js';

export const CLS = { TRAIL: 0, HERD: 1, ABANDONED: 2, TRACK: 3, ROAD: 4, OFFTRAIL: 5, SPUR: 6, AGENCY: 7, APPROACH: 8 };
export const isFoot = (c) => c <= CLS.ABANDONED || c === CLS.AGENCY;
export const CLS_LABEL = [
  'Maintained trail', 'Herd path / informal', 'Abandoned / disused trail',
  'Woods road / track', 'Road', 'Bushwhack (off-trail)', 'Summit spur', 'Agency-mapped trail (not in OSM)', 'Walk from parking',
];
export const CLS_COLOR = ['#1b7f3b', '#e08a00', '#c0392b', '#8d6e63', '#607d8b', '#8e44ad', '#34495e', '#00838f', '#546e7a'];

const FOOT = new Set(['path', 'footway', 'bridleway', 'steps', 'pedestrian', 'cycleway']);
const ROAD = new Set([
  'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'living_street',
  'service', 'road', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
]);
const DENY = new Set(['no', 'private']);
const FOOT_OK = new Set(['yes', 'designated', 'permissive', 'official']);
const LIFECYCLE = ['abandoned:highway', 'disused:highway', 'was:highway', 'razed:highway', 'demolished:highway'];

export function classifyWay(t = {}) {
  if (t._agency_only) return CLS.AGENCY;
  if (DENY.has(t.foot)) return -1;
  if (DENY.has(t.access) && !FOOT_OK.has(t.foot)) return -1;
  if (['proposed', 'construction', 'platform', 'motorway', 'motorway_link'].includes(t.highway)) return -1;
  if (!t.highway) return LIFECYCLE.some((k) => t[k]) ? CLS.ABANDONED : -1;
  if (t.highway === 'abandoned' || t.highway === 'disused' || t.abandoned === 'yes' || t.disused === 'yes')
    return CLS.ABANDONED;
  if (FOOT.has(t.highway)) {
    if (t.informal === 'yes' || ['bad', 'horrible', 'no'].includes(t.trail_visibility)) return CLS.HERD;
    return CLS.TRAIL;
  }
  if (t.highway === 'track') return CLS.TRACK;
  if (ROAD.has(t.highway)) return CLS.ROAD;
  return -1;
}

const wayName = (t) =>
  t._name || t.name || t['abandoned:name'] || t['disused:name'] || t.old_name || t.official_name || t.ref || '';

const isClosed = (r) =>
  r.length > 3 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1];

/** Find the OSM peak node nearest a chosen point (prefers a matching name). */
export function findPeakNode(osm, lat, lon, name = '', maxD = 400) {
  let best = null;
  const nm = name.toLowerCase();
  for (const el of osm.elements) {
    if (el.type !== 'node' || !el.tags || !/^(peak|volcano)$/.test(el.tags.natural || '')) continue;
    let d = haversine(lat, lon, el.lat, el.lon);
    if (nm && (el.tags.name || '').toLowerCase() === nm) d *= 0.3;
    if (d <= maxD && (!best || d < best.d)) best = { d, el };
  }
  return best?.el || null;
}

/**
 * @param osm  Overpass JSON
 * @param o    { elevAt(lat,lon), peak:{lat,lon,osmId?}, includeHerd, includeAbandoned, bushwhack, roadside }
 */
export function buildGraph(osm, o) {
  const { elevAt, peak } = o;
  const coords = new Map(), ntags = new Map(), wayMap = new Map(), rels = [];
  for (const el of osm.elements) {
    if (el.type === 'node') {
      coords.set(el.id, [el.lat, el.lon]);
      if (el.tags) ntags.set(el.id, el.tags);
    } else if (el.type === 'way') {
      const ex = wayMap.get(el.id);
      if (!ex || (!ex.tags && el.tags)) wayMap.set(el.id, el);
    } else if (el.type === 'relation') rels.push(el);
  }

  const index = new Map();
  const LAT = [], LON = [];
  const nodeOf = (id) => {
    let i = index.get(id);
    if (i !== undefined) return i;
    const c = coords.get(id);
    if (!c) return -1;
    i = LAT.length;
    index.set(id, i);
    LAT.push(c[0]); LON.push(c[1]);
    return i;
  };

  const eU = [], eV = [], eD = [], eC = [], eW = [];
  const ways = [];
  const nodeWays = new Map();
  const water = [], wetland = [], cliffs = [], parking = [];
  const ringOf = (w) => w.nodes.map((id) => coords.get(id)).filter(Boolean);

  for (const w of wayMap.values()) {
    const t = w.tags || {};
    if (t.natural === 'water' || t.waterway === 'riverbank') water.push(ringOf(w));
    else if (t.natural === 'wetland') wetland.push(ringOf(w));
    else if (t.natural === 'cliff') cliffs.push(ringOf(w));
    if (t.amenity === 'parking') {
      const r = ringOf(w);
      if (r.length)
        parking.push({
          lat: r.reduce((s, p) => s + p[0], 0) / r.length,
          lon: r.reduce((s, p) => s + p[1], 0) / r.length,
          name: t.name || '', tags: t,
        });
    }
    const cls = classifyWay(t);
    if (cls < 0) continue;
    if (cls === CLS.HERD && !o.includeHerd) continue;
    if (cls === CLS.ABANDONED && !o.includeAbandoned) continue;
    if (cls === CLS.AGENCY && o.includeAgency === false) continue;
    const wi = ways.length;
    const gate = t._gate ?? null;
    const gs = gate !== null ? o.roadStatus?.roads?.[gate] : null;
    const mode = o.roadMode || 'current';
    const closed = !!gs && (mode === 'winter' || (mode === 'current' && gs.status === 'closed'));
    const way = {
      id: w.id, cls, name: wayName(t), hw: t.highway || '', tags: t, nodes: [],
      official: t._official || '', officialSrc: t._officialSrc || '', altName: t._altName || '',
      ts: w.timestamp ? w.timestamp.slice(0, 10) : '', gate, closed,
      drive: driveLevel(t, cls), paved: pavedOf(t, cls),
    };
    ways.push(way);
    let prev = -1;
    for (const id of w.nodes) {
      const i = nodeOf(id);
      if (i < 0) { prev = -1; continue; }
      way.nodes.push(i);
      let a = nodeWays.get(i);
      if (!a) nodeWays.set(i, (a = []));
      if (a[a.length - 1] !== wi) a.push(wi);
      if (prev >= 0 && prev !== i) {
        eU.push(prev); eV.push(i);
        eD.push(haversine(LAT[prev], LON[prev], LAT[i], LON[i]));
        eC.push(cls); eW.push(wi);
      }
      prev = i;
    }
  }
  for (const r of rels) {
    const t = r.tags || {};
    const target = t.natural === 'water' || t.waterway === 'riverbank' ? water
      : t.natural === 'wetland' ? wetland : null;
    if (!target) continue;
    for (const m of r.members || [])
      if (m.type === 'way') { const w = wayMap.get(m.ref); if (w) target.push(ringOf(w)); }
  }
  for (const [id, t] of ntags)
    if (t.amenity === 'parking') { const c = coords.get(id); parking.push({ lat: c[0], lon: c[1], name: t.name || '', tags: t }); }
  // trailhead nodes: merge into a lot within 80 m, else they become their own spot
  for (const [id, t] of ntags) {
    if (t.highway !== 'trailhead') continue;
    const c = coords.get(id);
    const lot = parking.find((p) => haversine(p.lat, p.lon, c[0], c[1]) < 80);
    if (lot) { if (!lot.name && t.name) lot.name = t.name; lot.isTrailhead = true; }
    else parking.push({ lat: c[0], lon: c[1], name: t.name || '', tags: t, trailheadOnly: true, osmId: id });
  }

  // ---- spatial index over graph nodes
  const BIN = 0.004;
  const bins = new Map();
  const binKey = (la, lo) => `${Math.floor(la / BIN)}:${Math.floor(lo / BIN)}`;
  const addBin = (i) => {
    const k = binKey(LAT[i], LON[i]);
    let a = bins.get(k);
    if (!a) bins.set(k, (a = []));
    a.push(i);
  };
  for (let i = 0; i < LAT.length; i++) addBin(i);
  const nearestAll = (lat, lon, maxD, filter = () => true) => {
    const rLat = Math.ceil(maxD / (BIN * 111320));
    const rLon = Math.ceil(maxD / (BIN * 111320 * Math.cos(toRad(lat))));
    const bi = Math.floor(lat / BIN), bj = Math.floor(lon / BIN);
    const out = [];
    for (let a = bi - rLat; a <= bi + rLat; a++)
      for (let b = bj - rLon; b <= bj + rLon; b++)
        for (const i of bins.get(`${a}:${b}`) || []) {
          if (!filter(i)) continue;
          const d = haversine(lat, lon, LAT[i], LON[i]);
          if (d <= maxD) out.push({ i, d });
        }
    return out.sort((x, y) => x.d - y.d);
  };

  // ---- summit node
  let summit = peak.osmId != null && index.has(peak.osmId) ? index.get(peak.osmId) : -1;
  const spurs = [];
  if (summit < 0) {
    const near = nearestAll(peak.lat, peak.lon, 250);
    summit = LAT.length;
    LAT.push(peak.lat); LON.push(peak.lon);
    const usedWays = new Set();
    for (const { i, d } of near) {
      const ws = nodeWays.get(i) || [];
      if (ws.some((w) => usedWays.has(w))) continue;
      ws.forEach((w) => usedWays.add(w));
      spurs.push({ i, d });
      if (spurs.length >= 4) break;
    }
    for (const s of spurs) {
      eU.push(summit); eV.push(s.i); eD.push(s.d); eC.push(CLS.SPUR); eW.push(-1);
    }
    if (!spurs.length && !o.bushwhack)
      throw new Error('No mapped trail comes within 250 m of this summit. Turn on bushwhack routing to reach it off-trail.');
  }

  // ---- parking spots become graph nodes joined to the nearest road (and trail) by a short walk
  const lots = [];
  {
    const clsAt = (i, pred) => (nodeWays.get(i) || []).some((w) => pred(ways[w]));
    const isDrive = (w) => w.cls === CLS.ROAD || w.cls === CLS.TRACK;
    const isTrail = (w) => w.cls !== CLS.ROAD && w.cls !== CLS.TRACK;
    for (const p of parking) {
      const t = p.tags || {};
      if (['private', 'no'].includes(t.access)) continue;
      const kind = p.trailheadOnly ? 'trailhead'
        : (['layby', 'street_side', 'lane', 'on_street'].includes(t.parking) || (parseInt(t.capacity, 10) > 0 && parseInt(t.capacity, 10) <= 4)) ? 'pullout'
        : 'lot';
      const near = nearestAll(p.lat, p.lon, 250);
      const road = near.find(({ i }) => clsAt(i, isDrive));
      if (!road) continue;           // a lot with no road nearby can't be driven to
      const node = LAT.length;
      LAT.push(p.lat); LON.push(p.lon);
      eU.push(node); eV.push(road.i); eD.push(Math.max(5, road.d)); eC.push(CLS.APPROACH); eW.push(-1);
      const trail = near.find(({ i, d }) => d <= 200 && i !== road.i && clsAt(i, isTrail));
      if (trail) { eU.push(node); eV.push(trail.i); eD.push(Math.max(5, trail.d)); eC.push(CLS.APPROACH); eW.push(-1); }
      lots.push({ node, kind: kind === 'lot' && p.isTrailhead ? 'lot' : kind, name: p.name, tags: t, road: road.i });
    }
  }

  // ---- elevations and direction-dependent climb per edge
  const n = LAT.length, E = eU.length;
  const lat = Float64Array.from(LAT), lon = Float64Array.from(LON);
  const elev = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const z = elevAt(lat[i], lon[i]);
    elev[i] = Number.isFinite(z) ? z : 0;
  }
  const eGF = new Float32Array(E), eGR = new Float32Array(E);
  for (let e = 0; e < E; e++) {
    const u = eU[e], v = eV[e], d = eD[e];
    const steps = Math.max(1, Math.ceil(d / 30));
    let zPrev = elev[u], gF = 0, gR = 0;
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      let z = k === steps ? elev[v] : elevAt(lat[u] + (lat[v] - lat[u]) * t, lon[u] + (lon[v] - lon[u]) * t);
      if (!Number.isFinite(z)) z = zPrev;
      const dz = z - zPrev;
      if (dz > 0) gF += dz; else gR -= dz;
      zPrev = z;
    }
    eGF[e] = gF; eGR[e] = gR;
  }

  // ---- CSR adjacency
  const deg = new Int32Array(n + 1);
  for (let e = 0; e < E; e++) { deg[eU[e] + 1]++; deg[eV[e] + 1]++; }
  for (let i = 0; i < n; i++) deg[i + 1] += deg[i];
  const off = deg.slice();
  const adjE = new Int32Array(2 * E), adjN = new Int32Array(2 * E);
  const fill = off.slice();
  for (let e = 0; e < E; e++) {
    adjE[fill[eU[e]]] = e; adjN[fill[eU[e]]++] = eV[e];
    adjE[fill[eV[e]]] = e; adjN[fill[eV[e]]++] = eU[e];
  }

  // ---- node masks
  // road / track masks hold only OPEN (drivable) ways; closed gated ways go to `gated`
  const foot = new Uint8Array(n), road = new Uint8Array(n), track = new Uint8Array(n), gated = new Uint8Array(n);
  for (let e = 0; e < E; e++) {
    const wi = eW[e], closed = wi >= 0 && ways[wi].closed;
    const m = isFoot(eC[e]) ? foot : closed ? gated : eC[e] === CLS.ROAD ? road : eC[e] === CLS.TRACK ? track : null;
    if (m) { m[eU[e]] = 1; m[eV[e]] = 1; }
  }

  // ---- car reachability for the chosen vehicle: flood over open, passable roads from the
  //      edge of the area and from major roads
  const need = vehicleNeed(o.vehicle);
  const drivable = (e) => {
    const wi = eW[e];
    return wi >= 0 && !ways[wi].closed && (eC[e] === CLS.ROAD || eC[e] === CLS.TRACK) && ways[wi].drive >= need;
  };
  const carReach = new Uint8Array(n);
  const roughBeyond = new Uint8Array(n);   // 1 + drive level of the road you can't continue on
  const unpavedDrive = new Float64Array(n).fill(Infinity);
  {
    const MAJOR = new Set(['trunk', 'primary', 'secondary', 'trunk_link', 'primary_link', 'secondary_link']);
    const bb = o.bbox;
    const nearEdge = (i) => !bb || Math.min(
      (lat[i] - bb.s) * 111320, (bb.n - lat[i]) * 111320,
      (lon[i] - bb.w) * 111320 * Math.cos(toRad(lat[i])), (bb.e - lon[i]) * 111320 * Math.cos(toRad(lat[i]))) < 400;
    // Dijkstra where only unpaved driving costs anything → reach + "miles of dirt road" in one pass
    const heap = [];
    const push = (d, v) => { heap.push([d, v]); let i = heap.length - 1; while (i) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
    const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { let c = 2 * i + 1; if (c >= heap.length) break; if (c + 1 < heap.length && heap[c + 1][0] < heap[c][0]) c++; if (heap[c][0] >= heap[i][0]) break; [heap[c], heap[i]] = [heap[i], heap[c]]; i = c; } } return top; };
    for (let e = 0; e < E; e++) {
      if (!drivable(e)) continue;
      const w = ways[eW[e]];
      for (const v of [eU[e], eV[e]])
        if ((MAJOR.has(w.hw) || nearEdge(v)) && unpavedDrive[v] > 0) { unpavedDrive[v] = 0; push(0, v); }
    }
    while (heap.length) {
      const [d, x] = pop();
      if (d > unpavedDrive[x]) continue;
      carReach[x] = 1;
      for (let k = off[x]; k < off[x + 1]; k++) {
        const e = adjE[k], y = adjN[k];
        if (!drivable(e)) {
          const wi = eW[e];
          // skip private driveways (no-motor roads) — only rough tracks / restricted forest roads count
          if (wi >= 0 && !ways[wi].closed && (eC[e] === CLS.TRACK || (eC[e] === CLS.ROAD && ways[wi].drive > 0)) && ways[wi].drive < need)
            roughBeyond[x] = Math.max(roughBeyond[x], ways[wi].drive + 1);
          continue;
        }
        const nd = d + (ways[eW[e]].paved === false ? eD[e] : 0);
        if (nd < unpavedDrive[y]) { unpavedDrive[y] = nd; push(nd, y); }
      }
    }
    // a rough spur is only a "road end" if you can't also drive on from that node
    for (let i = 0; i < n; i++) if (roughBeyond[i] && !carReach[i]) roughBeyond[i] = 0;
    // parking spots are reachable if the road node they hang off is
    for (const l of lots) if (carReach[l.road]) { carReach[l.node] = 1; unpavedDrive[l.node] = unpavedDrive[l.road]; }
  }

  const g = {
    n, E, lat, lon, elev,
    eU: Int32Array.from(eU), eV: Int32Array.from(eV), eD: Float32Array.from(eD),
    eGF, eGR, eC: Uint8Array.from(eC), eW: Int32Array.from(eW),
    off, adjE, adjN, ways, nodeWays, summit, spurs,
    water, wetland, cliffs, foot, road, track, gated, carReach, roughBeyond, unpavedDrive, lots,
    nearest: (la, lo, maxD, filter) => nearestAll(la, lo, maxD, filter)[0] || null,
  };
  g.trailheads = findStarts(g, o);
  return g;
}

export { isClosed };

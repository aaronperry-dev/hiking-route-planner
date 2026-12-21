// Builds a walkable graph from Overpass JSON: one graph node per OSM node,
// one undirected edge per way segment, with direction-dependent climb/descent.
import { haversine, toRad } from './geo.js';

export const CLS = { TRAIL: 0, HERD: 1, ABANDONED: 2, TRACK: 3, ROAD: 4, OFFTRAIL: 5, SPUR: 6, AGENCY: 7 };
export const isFoot = (c) => c <= CLS.ABANDONED || c === CLS.AGENCY;
export const CLS_LABEL = [
  'Maintained trail', 'Herd path / informal', 'Abandoned / disused trail',
  'Woods road / track', 'Road', 'Bushwhack (off-trail)', 'Summit spur', 'Agency-mapped trail (not in OSM)',
];
export const CLS_COLOR = ['#1b7f3b', '#e08a00', '#c0392b', '#8d6e63', '#607d8b', '#8e44ad', '#34495e', '#00838f'];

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
          name: t.name || '',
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
    if (t.amenity === 'parking') { const c = coords.get(id); parking.push({ lat: c[0], lon: c[1], name: t.name || '' }); }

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

  // ---- car reachability: flood over open roads/tracks from the edge of the area and major roads
  const carReach = new Uint8Array(n);
  {
    const MAJOR = new Set(['trunk', 'primary', 'secondary', 'trunk_link', 'primary_link', 'secondary_link']);
    const bb = o.bbox;
    const nearEdge = (i) => !bb || Math.min(
      (lat[i] - bb.s) * 111320, (bb.n - lat[i]) * 111320,
      (lon[i] - bb.w) * 111320 * Math.cos(toRad(lat[i])), (bb.e - lon[i]) * 111320 * Math.cos(toRad(lat[i]))) < 400;
    const queue = [];
    for (let e = 0; e < E; e++) {
      const wi = eW[e];
      if (wi < 0 || ways[wi].closed || (eC[e] !== CLS.ROAD && eC[e] !== CLS.TRACK)) continue;
      for (const v of [eU[e], eV[e]])
        if (!carReach[v] && (MAJOR.has(ways[wi].hw) || nearEdge(v))) { carReach[v] = 1; queue.push(v); }
    }
    while (queue.length) {
      const x = queue.pop();
      for (let k = off[x]; k < off[x + 1]; k++) {
        const e = adjE[k], y = adjN[k], wi = eW[e];
        if (carReach[y] || wi < 0 || ways[wi].closed || (eC[e] !== CLS.ROAD && eC[e] !== CLS.TRACK)) continue;
        carReach[y] = 1; queue.push(y);
      }
    }
  }

  const g = {
    n, E, lat, lon, elev,
    eU: Int32Array.from(eU), eV: Int32Array.from(eV), eD: Float32Array.from(eD),
    eGF, eGR, eC: Uint8Array.from(eC), eW: Int32Array.from(eW),
    off, adjE, adjN, ways, nodeWays, summit, spurs,
    water, wetland, cliffs, foot, road, track, gated, carReach,
    nearest: (la, lo, maxD, filter) => nearestAll(la, lo, maxD, filter)[0] || null,
  };
  g.trailheads = findTrailheads(g, ntags, coords, index, parking, o);
  return g;
}

function namesAt(g, i, pred) {
  const s = new Set();
  for (const w of g.nodeWays.get(i) || []) if (pred(g.ways[w]) && g.ways[w].name) s.add(g.ways[w].name);
  return [...s];
}

// Start points must be reachable by car. Anything behind a closed gate is dropped;
// the gate itself (closed road meets an open road) becomes a start, so routes include the road walk.
function findTrailheads(g, ntags, coords, index, parking, o) {
  const out = new Map();
  const add = (node, name, kind, extra = {}) => {
    if (node == null || node < 0 || node === g.summit) return;
    if (!out.has(node)) out.set(node, { node, name, kind, ...extra });
  };
  const access = (i) => g.foot[i] || g.road[i] || g.track[i] || g.gated[i];
  const reachableNear = (i, d = 200) => g.carReach[i] || !!g.nearest(g.lat[i], g.lon[i], d, (j) => g.carReach[j]);
  const footName = (i) => namesAt(g, i, (w) => isFoot(w.cls))[0] || 'Trail';

  for (const [id, t] of ntags) {
    if (t.highway !== 'trailhead') continue;
    let i = index.get(id);
    if (i === undefined || !access(i)) {
      const c = coords.get(id);
      i = g.nearest(c[0], c[1], 150, access)?.i;
    }
    if (i != null && reachableNear(i)) add(i, t.name || 'Trailhead', 'trailhead');
  }
  for (const p of parking) {
    const hit = g.nearest(p.lat, p.lon, 200, access);
    if (hit && reachableNear(hit.i)) add(hit.i, p.name || 'Parking area', 'parking');
  }
  for (let i = 0; i < g.n; i++) {
    if (!g.carReach[i]) continue;
    if (g.foot[i]) {
      const isRoad = g.road[i];
      const rd = namesAt(g, i, (w) => !w.closed && w.cls === (isRoad ? CLS.ROAD : CLS.TRACK))[0] || (isRoad ? 'road' : 'woods road');
      add(i, `${footName(i)} @ ${rd}${isRoad ? '' : ' (check if drivable)'}`, 'junction');
    }
    if (g.gated[i]) {
      for (const wi of g.nodeWays.get(i) || []) {
        const w = g.ways[wi];
        if (!w.closed) continue;
        const st = o.roadStatus?.roads?.[w.gate];
        const when = st?.updated ? ` since ${st.updated}` : '';
        add(i, `Gate: ${w.name || st?.name || 'gated road'} (closed${when})`, 'gate', { gate: w.gate });
        break;
      }
    }
  }
  if (o.roadside)
    for (let i = 0; i < g.n; i++)
      if (g.road[i] && g.carReach[i])
        add(i, `Roadside on ${namesAt(g, i, (w) => w.cls === CLS.ROAD && !w.closed)[0] || 'road'} (verify legal parking)`, 'roadside');
  return [...out.values()];
}

export { isClosed };

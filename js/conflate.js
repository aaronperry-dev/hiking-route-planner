// Fuses agency GIS (USFS / USGS / NH GRANIT / AT) and official gate status into the
// OpenStreetMap data before the routing graph is built. It works by adding private
// "_" tags to OSM ways and by appending synthetic ways, so graph.js stays source-agnostic.
import { classifyWay, CLS } from './graph.js';

export const SRC_LABEL = { fs: 'USFS', at: 'AT centerline (NPS/ATC)', nh: 'NH GRANIT', us: 'USGS', fr: 'USFS roads' };
const SRC_RANK = ['fs', 'at', 'nh', 'us'];
// Rough White Mountain NF envelope: name-only gate matches must fall inside it
const WMNF = { s: 43.6, n: 44.75, w: -72.1, e: -70.75 };

const normName = (s) => String(s || '').toLowerCase()
  .replace(/[’']/g, '').replace(/\brd\b/g, 'road').replace(/\bmtn\b/g, 'mountain').replace(/\bmt\b/g, 'mount')
  .replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const coreName = (s) => normName(s).replace(/\b(trail|path|tr|the)\b/g, '').replace(/\s+/g, ' ').trim();
const frNorm = (s) => String(s || '').toUpperCase().replace(/^0+/, '');

function smartCase(s) {
  if (!s || s !== s.toUpperCase()) return s;
  return s.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/\b(Of|And|To|The)\b/g, (m) => m.toLowerCase());
}

class Proj {
  constructor(lat0, lon0) {
    this.lat0 = lat0; this.lon0 = lon0;
    this.kx = 111320 * Math.cos((lat0 * Math.PI) / 180); this.ky = 110540;
  }
  xy(lat, lon) { return [(lon - this.lon0) * this.kx, (lat - this.lat0) * this.ky]; }
}

class SegIndex {
  constructor(cell = 60) { this.cell = cell; this.map = new Map(); this.segs = []; }
  add(owner, a, b, k = -1) {
    const i = this.segs.length;
    this.segs.push([a[0], a[1], b[0], b[1], owner, k]);
    const c = this.cell;
    for (let x = Math.floor(Math.min(a[0], b[0]) / c); x <= Math.floor(Math.max(a[0], b[0]) / c); x++)
      for (let y = Math.floor(Math.min(a[1], b[1]) / c); y <= Math.floor(Math.max(a[1], b[1]) / c); y++) {
        const k = `${x},${y}`;
        let l = this.map.get(k);
        if (!l) this.map.set(k, (l = []));
        l.push(i);
      }
  }
  addLine(owner, pts) { for (let i = 0; i + 1 < pts.length; i++) this.add(owner, pts[i], pts[i + 1], i); }
  /** nearest owner within r (r ≤ cell) → {owner, d} or null */
  nearest(x, y, r) {
    const c = this.cell, cx = Math.floor(x / c), cy = Math.floor(y / c);
    let best = null;
    for (let i = cx - 1; i <= cx + 1; i++)
      for (let j = cy - 1; j <= cy + 1; j++)
        for (const s of this.map.get(`${i},${j}`) || []) {
          const [ax, ay, bx, by, owner, k] = this.segs[s];
          const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1e-9;
          const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2));
          const d = Math.hypot(x - ax - t * dx, y - ay - t * dy);
          if (d <= r && (!best || d < best.d)) best = { owner, d, k, t, px: ax + t * dx, py: ay + t * dy };
        }
    return best;
  }
}

function sample(pts, step) {
  const out = [pts[0]];
  let carry = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
    const L = Math.hypot(bx - ax, by - ay);
    let t = step - carry;
    while (t < L) { out.push([ax + ((bx - ax) * t) / L, ay + ((by - ay) * t) / L]); t += step; }
    carry = L - (t - step);
  }
  const last = pts[pts.length - 1];
  if (out.length === 1 || Math.hypot(out[out.length - 1][0] - last[0], out[out.length - 1][1] - last[1]) > step / 3) out.push(last);
  return out;
}

/**
 * @param osm      Overpass JSON (mutated in place)
 * @param agency   { features: [[src, props, [[lon,lat],..]], ...] }
 * @param status   road_status.json content or null
 * @param b        bbox {s,w,n,e}
 */
export function conflate(osm, agency, status, b) {
  const proj = new Proj((b.s + b.n) / 2, (b.w + b.e) / 2);
  const report = { named: 0, renamed: [], confirmed: 0, added: [], gated: new Map(), statusInArea: [] };
  const nodes = new Map();
  for (const el of osm.elements) if (el.type === 'node') nodes.set(el.id, el);
  const ways = osm.elements.filter((e) => e.type === 'way' && e.tags);
  const wayXY = (w) => w.nodes.map((id) => nodes.get(id)).filter(Boolean).map((n) => proj.xy(n.lat, n.lon));

  // ---- agency indexes
  const feats = (agency?.features || []).map((f, i) => ({
    i, src: f[0], p: f[1], xy: f[2].map(([lon, lat]) => proj.xy(lat, lon)), ll: f[2],
  }));
  const trailIdx = new SegIndex(), roadIdx = new SegIndex();
  for (const f of feats) (f.src === 'fr' ? roadIdx : trailIdx).addLine(f.i, f.xy);

  // ---- OSM walkable index (for "missing from OSM" detection) and node snapping
  const osmIdx = new SegIndex();
  const nodeGrid = new Map();
  const NODE_CELL = 50;
  const addNode = (n) => {
    const [x, y] = proj.xy(n.lat, n.lon);
    const k = `${Math.floor(x / NODE_CELL)},${Math.floor(y / NODE_CELL)}`;
    let l = nodeGrid.get(k);
    if (!l) nodeGrid.set(k, (l = []));
    l.push([x, y, n.id]);
  };
  const nearestNode = (x, y, r) => {
    let best = null;
    const cx = Math.floor(x / NODE_CELL), cy = Math.floor(y / NODE_CELL), R = Math.ceil(r / NODE_CELL);
    for (let i = cx - R; i <= cx + R; i++) for (let j = cy - R; j <= cy + R; j++)
      for (const [nx, ny, id] of nodeGrid.get(`${i},${j}`) || []) {
        const d = Math.hypot(nx - x, ny - y);
        if (d <= r && (!best || d < best.d)) best = { id, d };
      }
    return best;
  };
  const wayById = new Map(ways.map((w) => [w.id, w]));
  // Insert a junction node into an OSM way where an agency trail meets it mid-segment
  // (pre-built tiles simplify long straight roads to few nodes, so there may be no node nearby).
  const splitAt = (hit) => {
    const w = wayById.get(hit.owner);
    if (!w) return null;
    // nearest segment on the way's *current* node list (earlier splits shift indices)
    let best = null;
    for (let k = 0; k + 1 < w.nodes.length; k++) {
      const A = nodes.get(w.nodes[k]), B = nodes.get(w.nodes[k + 1]);
      if (!A || !B) continue;
      const [ax, ay] = proj.xy(A.lat, A.lon), [bx, by] = proj.xy(B.lat, B.lon);
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1e-9;
      const t = Math.max(0, Math.min(1, ((hit.px - ax) * dx + (hit.py - ay) * dy) / L2));
      const d = Math.hypot(hit.px - ax - t * dx, hit.py - ay - t * dy);
      if (!best || d < best.d) best = { k, t, d, L: Math.sqrt(L2), px: ax + t * dx, py: ay + t * dy };
    }
    if (!best || best.d > 5) return null;
    if (best.t * best.L < 10) return w.nodes[best.k];
    if ((1 - best.t) * best.L < 10) return w.nodes[best.k + 1];
    const [lat, lon] = toLL(best.px, best.py);
    const id = nextId--;
    const n = { type: 'node', id, lat, lon };
    osm.elements.push(n); nodes.set(id, n); addNode(n);
    w.nodes.splice(best.k + 1, 0, id);
    return id;
  };
  const footWays = [], roadWays = [];
  for (const w of ways) {
    const cls = classifyWay(w.tags);
    if (cls < 0) continue;
    const xy = wayXY(w);
    if (xy.length < 2) continue;
    osmIdx.addLine(w.id, xy);
    w.nodes.forEach((id) => { const n = nodes.get(id); if (n) addNode(n); });
    if (cls <= CLS.ABANDONED) footWays.push({ w, xy });
    else if (cls === CLS.ROAD || cls === CLS.TRACK) roadWays.push({ w, xy });
  }

  // ---- 1. official names / confirmation for OSM trails
  for (const { w, xy } of footWays) {
    const pts = sample(xy, 20);
    const tally = new Map();
    for (const [x, y] of pts) {
      const hit = trailIdx.nearest(x, y, 25);
      if (hit) tally.set(hit.owner, (tally.get(hit.owner) || 0) + 1);
    }
    let pick = null;
    for (const src of SRC_RANK) {
      let best = null;
      for (const [fi, c] of tally) if (feats[fi].src === src && c / pts.length >= 0.5 && (!best || c > best.c)) best = { fi, c };
      if (best) { pick = feats[best.fi]; break; }
    }
    if (!pick) continue;
    const agencyName = smartCase(pick.p.n || '');
    w.tags._official = `${SRC_LABEL[pick.src]}${agencyName ? ': ' + agencyName : ''}${pick.p.no ? ' (#' + pick.p.no + ')' : ''}`;
    w.tags._officialSrc = pick.src;
    if (pick.p.d) w.tags._officialDate = pick.p.d;
    report.confirmed++;
    const osmName = w.tags.name || '';
    if (agencyName) {
      if (!osmName) { w.tags._name = agencyName; report.named++; }
      else if (coreName(osmName) !== coreName(agencyName)) {
        // USFS is authoritative for names of National Forest System trails
        if (pick.src === 'fs') { w.tags._name = agencyName; w.tags._altName = osmName; }
        else w.tags._altName = agencyName;
        report.renamed.push({ osm: osmName, agency: agencyName, src: pick.src });
      }
    }
  }

  // ---- 2. agency trails missing from OSM → synthetic ways (only uncovered stretches)
  let nextId = -1;
  const inBox = (lat, lon) => lat >= b.s && lat <= b.n && lon >= b.w && lon <= b.e;
  const toLL = (x, y) => [proj.lat0 + y / proj.ky, proj.lon0 + x / proj.kx];
  const order = feats.filter((f) => f.src !== 'fr').sort((a, c) => SRC_RANK.indexOf(a.src) - SRC_RANK.indexOf(c.src));
  for (const f of order) {
    const pts = sample(f.xy, 20);
    const cov = pts.map(([x, y]) => !!osmIdx.nearest(x, y, 25));
    let i = 0;
    while (i < pts.length) {
      if (cov[i]) { i++; continue; }
      let j = i;
      while (j + 1 < pts.length && !cov[j + 1]) j++;
      const a = Math.max(0, i - 1), z = Math.min(pts.length - 1, j + 1);
      const run = pts.slice(a, z + 1).filter(([x, y]) => inBox(...toLL(x, y)));
      const len = (run.length - 1) * 20;
      if (run.length >= 2 && len >= 120) {
        const fresh = [];
        const ids = run.map(([x, y], k) => {
          if (k === 0 || k === run.length - 1) {
            // ends join the network: nearest node within 40 m, else (the run ends on a covered
            // stretch of sparsely-noded OSM way) the nearest node within 250 m
            const hit = nearestNode(x, y, 40);
            if (hit) return hit.id;
            const seg = osmIdx.nearest(x, y, 45);
            const split = seg && splitAt(seg);
            if (split) return split;
            const far = nearestNode(x, y, 250);
            if (far) return far.id;
          }
          const [lat, lon] = toLL(x, y);
          const id = nextId--;
          const n = { type: 'node', id, lat, lon };
          osm.elements.push(n); nodes.set(id, n); fresh.push(n);
          return id;
        });
        fresh.forEach(addNode);   // only now, so this trail's own ends can't snap onto itself
        const name = smartCase(f.p.n || '') || 'Unnamed agency trail';
        const way = {
          type: 'way', id: nextId--, nodes: ids,
          tags: { highway: 'path', name, _agency_only: f.src, _official: `${SRC_LABEL[f.src]}: ${name}`, _officialSrc: f.src, ...(f.p.d ? { _officialDate: f.p.d } : {}) },
        };
        osm.elements.push(way);
        osmIdx.addLine(way.id, run);
        report.added.push({ src: f.src, name, m: len });
      }
      i = j + 1;
    }
  }

  // ---- 3. gate status on roads
  const roads = status?.roads || [];
  const byFr = new Map(), byKey = new Map();
  roads.forEach((r, k) => {
    (r.fr || []).forEach((f) => byFr.set(frNorm(f), k));
    (r.keys || []).forEach((key) => byKey.set(normName(key), k));
  });
  const frNear = new Map(); // fr id -> true if a USFS road with that id is in this area
  for (const f of feats) if (f.src === 'fr' && f.p.r) frNear.set(frNorm(f.p.r), true);
  for (const { w, xy } of roadWays) {
    const t = w.tags;
    let k;
    // a) OSM ref like "FR 16", "FR16", "NF 304", "FS 304"
    for (const ref of String(t.ref || '').split(';')) {
      const m = ref.trim().match(/^(?:FR|NF|FS|USFS|FDR|FH)\s*-?\s*([A-Z]{0,2}\d+[A-Z]?)$/i);
      if (m && byFr.has(frNorm(m[1]))) { k = byFr.get(frNorm(m[1])); break; }
    }
    // b) geometry: OSM road lies on a USFS road whose id is in the status table
    if (k === undefined && roadIdx.segs.length) {
      const pts = sample(xy, 25), tally = new Map();
      for (const [x, y] of pts) { const h = roadIdx.nearest(x, y, 30); if (h) tally.set(h.owner, (tally.get(h.owner) || 0) + 1); }
      for (const [fi, c] of tally)
        if (c / pts.length >= 0.5 && byFr.has(frNorm(feats[fi].p.r))) { k = byFr.get(frNorm(feats[fi].p.r)); break; }
    }
    // c) name, guarded: inside the WMNF envelope, and (when USFS road data is loaded)
    //    the matched entry's FR number must exist nearby
    if (k === undefined) {
      const key = normName(t.name || t.official_name || '');
      const kk = byKey.get(key) ?? byKey.get(key.replace(/ road$/, ''));
      if (kk !== undefined) {
        const n0 = nodes.get(w.nodes[0]);
        const inWmnf = n0 && n0.lat >= WMNF.s && n0.lat <= WMNF.n && n0.lon >= WMNF.w && n0.lon <= WMNF.e;
        const frs = roads[kk].fr || [];
        const frOk = !frs.length || !roadIdx.segs.length || frs.some((f) => frNear.has(frNorm(f)));
        if (inWmnf && frOk) k = kk;
      }
    }
    if (k === undefined) continue;
    t._gate = k;
    report.gated.set(k, roads[k]);
  }
  report.statusInArea = [...report.gated.entries()].map(([k, r]) => ({ k, ...r }));
  return report;
}

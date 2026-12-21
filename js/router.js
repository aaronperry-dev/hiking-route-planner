// Dijkstra routing over the trail graph plus (optionally) the implicit
// off-trail grid, with selectable objectives and round-trip shapes.
import { CLS, CLS_LABEL } from './graph.js';
const NCLS = CLS_LABEL.length;
import { haversine, bearing, compass } from './geo.js';

const FT_PER_M = 3.28084;
// AMC "book time": 30 min per mile + 30 min per 1,000 ft of climb
const BOOK_SPEED = 1609.344 / 1800;    // m/s (2 mph)
const BOOK_CLIMB = 1800 / 304.8;       // s per metre of climb
// Realistic pace factors on the flat part of book time, per class
const PACE = [1, 1.15, 1.4, 1, 0.9, 2.0, 1.5, 1.25, 1];

export const OBJECTIVES = {
  distance: 'Shortest distance',
  gain: 'Least elevation gain',
  time: 'Fastest (AMC book time)',
  gentle: 'Least steep',
  balanced: 'Balanced (time + steepness)',
};

export function makeCost(objective, mult) {
  return (d, gain, loss, cls, m) => {
    const md = d * mult[cls] * m;
    switch (objective) {
      case 'distance': return md;
      case 'gain': return gain + 0.02 * md;      // tie-break: 1 m of climb ≈ 50 m of walking
      case 'time': return md / BOOK_SPEED + gain * BOOK_CLIMB;
      case 'gentle': {
        const gr = (gain + loss) / Math.max(d, 1);
        return md * (1 + (gr / 0.12) ** 2);
      }
      case 'balanced':
      default: {
        const gr = (gain + loss) / Math.max(d, 1);
        return (md / BOOK_SPEED + gain * BOOK_CLIMB) * (1 + 0.5 * (gr / 0.2) ** 2);
      }
    }
  };
}

class Heap {
  constructor(cap = 1024) { this.k = new Float64Array(cap); this.v = new Int32Array(cap); this.n = 0; }
  push(key, val) {
    if (this.n === this.k.length) {
      const k = new Float64Array(this.n * 2); k.set(this.k); this.k = k;
      const v = new Int32Array(this.n * 2); v.set(this.v); this.v = v;
    }
    let i = this.n++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.k[p] <= key) break;
      this.k[i] = this.k[p]; this.v[i] = this.v[p]; i = p;
    }
    this.k[i] = key; this.v[i] = val;
  }
  pop() {
    const topK = this.k[0], topV = this.v[0];
    const lk = this.k[--this.n], lv = this.v[this.n];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= this.n) break;
      if (c + 1 < this.n && this.k[c + 1] < this.k[c]) c++;
      if (this.k[c] >= lk) break;
      this.k[i] = this.k[c]; this.v[i] = this.v[c]; i = c;
    }
    this.k[i] = lk; this.v[i] = lv;
    this.lastKey = topK;
    return topV;
  }
}

export class Router {
  /**
   * @param g     graph from buildGraph
   * @param grid  OffTrailGrid or null
   * @param opt   { objective, mult:[7], maxSlopeDeg }
   */
  constructor(g, grid, opt) {
    this.g = g; this.grid = grid; this.opt = opt;
    this.T = g.n;
    this.N = g.n + (grid ? grid.size : 0);
    this.cost = makeCost(opt.objective, opt.mult);
    this.tanMax = Math.tan(((opt.maxSlopeDeg ?? 40) * Math.PI) / 180);
    if (grid) this._link();
  }

  _link() {
    const { g, grid } = this;
    this.link = new Int32Array(g.n).fill(-1);
    const cnt = new Int32Array(grid.size + 1);
    for (let i = 0; i < g.n; i++) {
      const c = grid.cellOf(g.lat[i], g.lon[i]);
      if (c >= 0 && !grid.blocked[c]) { this.link[i] = c; cnt[c + 1]++; }
    }
    for (let c = 0; c < grid.size; c++) cnt[c + 1] += cnt[c];
    this.cellOff = cnt.slice();
    this.cellNodes = new Int32Array(cnt[grid.size]);
    const f = cnt.slice();
    for (let i = 0; i < g.n; i++) if (this.link[i] >= 0) this.cellNodes[f[this.link[i]]++] = i;
  }

  edgeKey(a, b) {
    return this.g.E + Math.min(a, b) * this.N + Math.max(a, b);
  }

  // cb(y, key, d, gainXY, gainYX, cls, mult)
  forEachNeighbor(x, cb) {
    const { g, grid, T } = this;
    if (x < T) {
      for (let k = g.off[x]; k < g.off[x + 1]; k++) {
        const e = g.adjE[k], y = g.adjN[k];
        const fwd = g.eU[e] === x;
        cb(y, e, g.eD[e], fwd ? g.eGF[e] : g.eGR[e], fwd ? g.eGR[e] : g.eGF[e], g.eC[e], 1);
      }
      if (grid) {
        const c = this.link[x];
        if (c >= 0) this._linkCb(x, T + c, c, cb, true);
      }
      return;
    }
    const c = x - T;
    const cols = grid.cols, r = (c / cols) | 0, k0 = c - r * cols;
    const za = grid.elev[c];
    for (let dr = -1; dr <= 1; dr++) {
      const rr = r + dr;
      if (rr < 0 || rr >= grid.rows) continue;
      for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const kk = k0 + dc;
        if (kk < 0 || kk >= cols) continue;
        const c2 = rr * cols + kk;
        if (grid.blocked[c2]) continue;
        const d = dr && dc ? grid.dd : dr ? grid.dy : grid.dx;
        const dz = grid.elev[c2] - za;
        if (Math.abs(dz) > d * this.tanMax) continue;
        // vegetation/wetland difficulty × steepness: a 35% grade doubles off-trail effort,
        // so bushwhacks favor open woods and gentler lines (on top of the objective's climb cost)
        const sl = Math.abs(dz) / d;
        cb(T + c2, this.edgeKey(x, T + c2), d, dz > 0 ? dz : 0, dz < 0 ? -dz : 0, CLS.OFFTRAIL,
          (grid.mult[c] + grid.mult[c2]) * 0.5 * (1 + (sl / 0.35) ** 2));
      }
    }
    for (let k = this.cellOff[c]; k < this.cellOff[c + 1]; k++) this._linkCb(this.cellNodes[k], x, c, cb, false);
  }

  _linkCb(i, cellNode, c, cb, fromTrail) {
    const { g, grid } = this;
    const d = Math.max(1, haversine(g.lat[i], g.lon[i], grid.latOf(c), grid.lonOf(c)));
    const dz = grid.elev[c] - g.elev[i]; // trail -> cell
    const up = dz > 0 ? dz : 0, dn = dz < 0 ? -dz : 0;
    if (fromTrail) cb(cellNode, this.edgeKey(i, cellNode), d, up, dn, CLS.OFFTRAIL, 1);
    else cb(i, this.edgeKey(i, cellNode), d, dn, up, CLS.OFFTRAIL, 1);
  }

  /** reverse=true → dist[v] is the cost of travelling v → src. */
  run(src, reverse = false, penalty = null) {
    const N = this.N;
    const dist = new Float64Array(N).fill(Infinity);
    const prev = new Int32Array(N).fill(-1);
    const heap = new Heap(4096);
    const cost = this.cost;
    dist[src] = 0;
    heap.push(0, src);
    let dx = 0, x = 0;
    const relax = (y, key, d, gXY, gYX, cls, m) => {
      let c = reverse ? cost(d, gYX, gXY, cls, m) : cost(d, gXY, gYX, cls, m);
      if (penalty && (penalty.keys.has(key) || (y >= this.T && penalty.cells.has(y)))) c *= penalty.factor;
      const nd = dx + c;
      if (nd < dist[y]) { dist[y] = nd; prev[y] = x; heap.push(nd, y); }
    };
    while (heap.n) {
      x = heap.pop();
      dx = heap.lastKey;
      if (dx > dist[x]) continue;
      this.forEachNeighbor(x, relax);
    }
    return { dist, prev, src };
  }

  pathToSource(tree, h) {         // reverse tree: h → … → src
    const out = [h];
    let x = h;
    while (x !== tree.src) { x = tree.prev[x]; if (x < 0) return null; out.push(x); }
    return out;
  }
  pathFromSource(tree, h) {       // forward tree: src → … → h
    const p = this.pathToSource(tree, h);
    return p && p.reverse();
  }

  point(x) {
    if (x < this.T) return [this.g.lat[x], this.g.lon[x], this.g.elev[x]];
    const c = x - this.T;
    return [this.grid.latOf(c), this.grid.lonOf(c), this.grid.elev[c]];
  }

  edgeBetween(x, y) {
    let best = null;
    this.forEachNeighbor(x, (yy, key, d, gXY, gYX, cls) => {
      if (yy === y && (!best || d < best.d))
        best = {
          key, d, gain: gXY, loss: gYX, cls, way: key < this.g.E ? this.g.eW[key] : -1,
          veg: x >= this.T && y >= this.T ? (this.grid.veg[x - this.T] + this.grid.veg[y - this.T]) / 2 : null,
        };
    });
    return best;
  }

  /** Turn a node list into a leg: points, per-step info, edge keys. */
  describe(nodes) {
    const pts = nodes.map((x) => this.point(x));
    const steps = [];
    const keys = new Set();
    for (let i = 0; i + 1 < nodes.length; i++) {
      const e = this.edgeBetween(nodes[i], nodes[i + 1]);
      if (!e) throw new Error('Internal: broken path');
      steps.push(e);
      keys.add(e.key);
    }
    return { nodes, pts, steps, keys };
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/**
 * @param o { shape:'best'|'loop'|'traverse', topN, reusePenalty, minSep, fixedStart,
 *            parkWeightM: metres of walking you'd trade for perfect parking (0 = ignore parking ease) }
 */
export async function planRoutes(router, S, starts, o, onStatus = () => {}) {
  // Parking ease → cost: a start scoring 0 costs as much as walking parkWeightM extra on a flat trail
  const unit = router.cost(1, 0, 0, CLS.TRAIL, 1);
  const pen = (s) => ((100 - (s.score ?? 70)) / 100) * (o.parkWeightM ?? 1609) * unit;
  const g = router.g;
  onStatus('Routing every trailhead to the summit…'); await tick();
  const up = router.run(S, true);
  onStatus('Routing summit back down…'); await tick();
  const down = router.run(S, false);

  const P = (x) => router.point(x);
  const sep = (a, b) => { const p = P(a.node), q = P(b.node); return haversine(p[0], p[1], q[0], q[1]); };
  const ok = (s) => s.node !== S && Number.isFinite(up.dist[s.node]) && Number.isFinite(down.dist[s.node]);
  const pool = o.fixedStart ? [o.fixedStart] : starts;
  const valid = pool.filter(ok);
  if (!valid.length) throw new Error('No start point can reach the summit with these settings. Try a bigger search radius, or turn on herd paths, abandoned trails, or bushwhacking.');

  const results = [];
  if (o.shape === 'traverse') {
    const A = [...valid].sort((a, b) => up.dist[a.node] - up.dist[b.node]).slice(0, 40);
    const B = starts.filter(ok).sort((a, b) => down.dist[a.node] - down.dist[b.node]).slice(0, 40);
    const pairs = [];
    for (const a of A) for (const b of B)
      if (sep(a, b) >= 1500) pairs.push({ a, b, c: up.dist[a.node] + down.dist[b.node] + pen(a) + pen(b) });
    pairs.sort((x, y) => x.c - y.c);
    for (const p of pairs) {
      if (results.length >= o.topN) break;
      if (results.some((q) => sep(q.start, p.a) < o.minSep && sep(q.end, p.b) < o.minSep)) continue;
      const r = buildRoute(router, p.a, p.b,
        router.describe(router.pathToSource(up, p.a.node)),
        router.describe(router.pathFromSource(down, p.b.node)), p.c);
      if (r.stats.overlap > 0.5) continue; // just walking back past the start isn't a traverse
      results.push(r);
    }
    if (!results.length) throw new Error('No pair of trailheads at least 1.5 km apart gives a real traverse here.');
  } else {
    const ranked = valid
      .map((s) => ({ s, c: up.dist[s.node] + down.dist[s.node] + pen(s) }))
      .sort((a, b) => a.c - b.c);
    const want = o.shape === 'loop' ? o.topN * 2 : o.topN;
    const chosen = [];
    for (const r of ranked) {
      if (chosen.length >= want) break;
      if (!chosen.every((q) => sep(q.s, r.s) >= o.minSep)) continue;
      const asc = router.describe(router.pathToSource(up, r.s.node));
      // A roadside start only earns a slot if it is the jumping-off point for a bushwhack;
      // otherwise the nearby trailhead / junction already represents it.
      if (r.s.kind === 'roadside' && !asc.steps.slice(0, 15).some((st) => st.cls === CLS.OFFTRAIL)) continue;
      chosen.push({ ...r, asc });
    }
    let k = 0;
    for (const { s, c, asc } of chosen) {
      if (o.shape === 'loop') {
        onStatus(`Finding a different way down (${++k}/${chosen.length})…`); await tick();
        const d2 = router.run(S, false, corridorPenalty(router, asc, o.reusePenalty));
        if (!Number.isFinite(d2.dist[s.node])) continue;
        const desc = router.describe(router.pathFromSource(d2, s.node));
        results.push(buildRoute(router, s, s, asc, desc, up.dist[s.node] + d2.dist[s.node] + pen(s)));
      } else {
        results.push(buildRoute(router, s, s, asc, router.describe(router.pathFromSource(down, s.node)), c));
      }
    }
    if (o.shape === 'loop') {
      // true loops first; out-and-backs only if nothing better exists
      const isLoop = (r) => r.stats.overlap < 0.8;
      results.forEach((r) => (r.noLoop = !isLoop(r)));
      results.sort((a, b) => (a.noLoop - b.noLoop) || (a.cost - b.cost));
    } else results.sort((a, b) => a.cost - b.cost);
    results.splice(o.topN);
  }
  return results;
}

// Penalise reusing the ascent: its exact edges, plus off-trail grid cells within
// ~150 m of it, so the descent can't just bushwhack alongside the same trail.
function corridorPenalty(router, leg, factor) {
  const cells = new Set();
  const grid = router.grid;
  if (grid) {
    const R = Math.max(1, Math.round(150 / grid.spacing));
    for (const [la, lo] of leg.pts) {
      const c = grid.cellOf(la, lo);
      if (c < 0) continue;
      const r0 = Math.floor(c / grid.cols), k0 = c % grid.cols;
      for (let dr = -R; dr <= R; dr++) for (let dk = -R; dk <= R; dk++) {
        const r = r0 + dr, k = k0 + dk;
        if (r >= 0 && k >= 0 && r < grid.rows && k < grid.cols) cells.add(router.T + r * grid.cols + k);
      }
    }
  }
  return { keys: leg.keys, cells, factor };
}

function gatesOnRoute(router, legs, start, end) {
  const g = router.g, used = new Map();
  for (const leg of legs)
    for (const st of leg.steps) {
      if (st.way < 0) continue;
      const w = g.ways[st.way];
      if (w.gate === null) continue;
      const u = used.get(w.gate) || { gate: w.gate, closed: w.closed, walk: 0 };
      if (w.closed) u.walk += st.d;
      used.set(w.gate, u);
    }
  for (const s of [start, end]) if (s.gate != null && !used.has(s.gate)) used.set(s.gate, { gate: s.gate, closed: true, walk: 0 });
  return [...used.values()];
}

function buildRoute(router, start, end, ascent, descent, cost) {
  const stats = summarize([ascent, descent]);
  let shared = 0;
  descent.steps.forEach((s) => { if (ascent.keys.has(s.key)) shared += s.d; });
  stats.overlap = shared / Math.max(1, stats.descent.dist);
  return {
    start, end, ascent, descent, cost, stats, gates: gatesOnRoute(router, [ascent, descent], start, end),
    upCues: cueSheet(router, ascent), downCues: cueSheet(router, descent),
  };
}

export function legStats(leg) {
  const s = { dist: 0, gain: 0, loss: 0, book: 0, byCls: new Array(NCLS).fill(0) };
  for (const st of leg.steps) {
    s.dist += st.d; s.gain += st.gain; s.loss += st.loss;
    s.byCls[st.cls] += st.d;
    s.book += (st.d / BOOK_SPEED) * PACE[st.cls] * (st.veg ? Math.min(2.5, 0.7 + 0.3 * st.veg) : 1) + st.gain * BOOK_CLIMB;
    if (st.veg != null) {
      const band = st.veg < 1.35 ? 0 : st.veg < 2 ? 1 : st.veg < 3 ? 2 : 3;
      (s.vegBands ||= [0, 0, 0, 0])[band] += st.d;
    }
  }
  // steepest sustained grade over ≥ 400 m (≈ quarter mile)
  const cum = [0];
  for (const st of leg.steps) cum.push(cum[cum.length - 1] + st.d);
  let maxGrade = 0, j = 0;
  for (let i = 0; i < cum.length; i++) {
    while (j < cum.length && cum[j] - cum[i] < 400) j++;
    if (j >= cum.length) break;
    maxGrade = Math.max(maxGrade, Math.abs(leg.pts[j][2] - leg.pts[i][2]) / (cum[j] - cum[i]));
  }
  s.maxGrade = maxGrade;
  return s;
}

export function summarize(legs) {
  const [a, d] = legs.map(legStats);
  const vb = a.vegBands || d.vegBands ? [0, 1, 2, 3].map((k) => (a.vegBands?.[k] || 0) + (d.vegBands?.[k] || 0)) : null;
  const tot = {
    vegBands: vb,
    dist: a.dist + d.dist, gain: a.gain + d.gain, loss: a.loss + d.loss, book: a.book + d.book,
    byCls: a.byCls.map((v, i) => v + d.byCls[i]), maxGrade: Math.max(a.maxGrade, d.maxGrade),
  };
  return { ascent: a, descent: d, total: tot };
}

export function cueSheet(router, leg) {
  const g = router.g;
  const cues = [];
  let cur = null;
  leg.steps.forEach((st, i) => {
    const name = st.way >= 0 ? g.ways[st.way].name : '';
    const label = st.cls === CLS.OFFTRAIL ? 'Bushwhack'
      : st.cls === CLS.SPUR ? 'Summit spur'
      : name || CLS_LABEL[st.cls];
    const key = `${st.cls}|${label}|${st.way >= 0 ? g.ways[st.way].closed : ''}`;
    if (!cur || cur.key !== key) {
      const w = st.way >= 0 ? g.ways[st.way] : null;
      cur = {
        key, label, cls: st.cls, d: 0, gain: 0, loss: 0, i0: i, i1: i + 1,
        official: w?.official || '', altName: w?.altName || '', ts: w?.ts || '',
        gate: w && w.gate !== null ? w.gate : null, closed: !!w?.closed,
      };
      cues.push(cur);
    }
    cur.d += st.d; cur.gain += st.gain; cur.loss += st.loss; cur.i1 = i + 1;
    if (st.veg != null) { cur.vegD = (cur.vegD || 0) + st.d; cur.vegSum = (cur.vegSum || 0) + st.veg * st.d; }
  });
  // merge tiny fragments (< 60 m) into the previous cue
  const merged = [];
  for (const c of cues) {
    const p = merged[merged.length - 1];
    if (p && c.d < 60 && c.cls !== CLS.OFFTRAIL) {
      p.d += c.d; p.gain += c.gain; p.loss += c.loss; p.i1 = c.i1;
    } else merged.push(c);
  }
  for (const c of merged) {
    const a = leg.pts[c.i0], b = leg.pts[c.i1];
    c.bearing = compass(bearing(a[0], a[1], b[0], b[1]));
    if (c.vegD) c.veg = c.vegSum / c.vegD;
  }
  return merged;
}

export { FT_PER_M };

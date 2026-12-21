// Where can you actually leave the car? Turns OSM parking, trailheads, pull-offs, gates,
// trail crossings and legal road shoulders into scored start points, and decides which
// roads your vehicle can drive.
import { CLS } from './graph.js';

export const VEHICLES = { car: 'Car (low clearance)', awd: 'AWD / SUV', '4x4': 'High-clearance 4×4' };
const NEED = { car: 3, awd: 2, '4x4': 1 };
export const vehicleNeed = (v) => NEED[v] ?? 3;

const UNPAVED = new Set(['unpaved', 'gravel', 'fine_gravel', 'compacted', 'dirt', 'earth', 'ground', 'grass', 'sand', 'mud', 'rock', 'pebblestone', 'woodchips']);
const PAVED = new Set(['paved', 'asphalt', 'concrete', 'chipseal', 'paving_stones', 'sett', 'concrete:plates']);
const NO_MOTOR = new Set(['no', 'private', 'forestry', 'agricultural', 'delivery', 'emergency']);
const SMOOTH = { excellent: 3, good: 3, intermediate: 3, bad: 2, very_bad: 2, horrible: 1, very_horrible: 1, impassable: 0 };
const TRACKTYPE = { grade1: 3, grade2: 3, grade3: 2, grade4: 1, grade5: 1 };

/** 3 = any car, 2 = AWD, 1 = 4×4 only, 0 = no motor vehicles */
export function driveLevel(t, cls) {
  if (cls !== CLS.ROAD && cls !== CLS.TRACK) return 0;
  if (NO_MOTOR.has(t.motor_vehicle) || NO_MOTOR.has(t.motorcar) || NO_MOTOR.has(t.vehicle)) return 0;
  let lvl = cls === CLS.TRACK ? (TRACKTYPE[t.tracktype] ?? 2) : 3;
  if (t['4wd_only'] === 'yes') lvl = Math.min(lvl, 1);
  if (t.smoothness in SMOOTH) lvl = Math.min(lvl, SMOOTH[t.smoothness]);
  return lvl;
}

export function pavedOf(t, cls) {
  if (UNPAVED.has(t.surface)) return false;
  if (PAVED.has(t.surface)) return true;
  if (cls === CLS.TRACK) return false;
  return null; // unknown
}

/** True where stopping on the shoulder is plainly not OK. */
export function roadsideBanned(t) {
  if (['trunk', 'primary', 'trunk_link', 'primary_link', 'motorway', 'motorway_link'].includes(t.highway)) return true;
  if (t.bridge && t.bridge !== 'no') return true;
  if (t.tunnel && t.tunnel !== 'no') return true;
  for (const [k, v] of Object.entries(t))
    if (/^parking(:lane|:condition)?:(both|left|right)$/.test(k) && /^(no|no_parking|no_stopping|separate)$/.test(v)) return true;
  return false;
}

const BASE = { lot: 85, trailhead: 72, pullout: 66, gate: 60, crossing: 52, roadend: 45, roadside: 42, custom: 60 };
export const KIND_LABEL = {
  lot: 'Parking lot', trailhead: 'Trailhead', pullout: 'Pull-off', gate: 'At closed gate',
  crossing: 'Roadside at trail crossing', roadend: 'End of drivable road', roadside: 'Roadside shoulder', custom: 'Your start point',
};

export function easeLabel(score) {
  return score >= 80 ? 'Easy' : score >= 62 ? 'Good' : score >= 45 ? 'Fair' : 'Tough';
}

/** Score 0–100 for how easy it is to park here, with human-readable facts. */
export function parkingEase(spot, ctx) {
  const t = spot.tags || {};
  const facts = [];
  let s = BASE[spot.kind] ?? 50;
  if (spot.roadHw && ['secondary', 'tertiary', 'secondary_link', 'tertiary_link'].includes(spot.roadHw) && (spot.kind === 'roadside' || spot.kind === 'crossing')) {
    s -= 15; facts.push('busier road shoulder');
  }
  if (t.fee === 'yes') { s -= 8; facts.push('fee / pass required'); } else if (t.fee === 'no') { s += 2; facts.push('free'); }
  const cap = parseInt(t.capacity, 10);
  if (cap > 0) {
    facts.push(`~${cap} spaces`);
    if (cap < 5) s -= 10; else if (cap >= 20) s += 5;
  }
  if (['customers', 'permit', 'destination', 'permissive'].includes(t.access)) {
    s -= t.access === 'permissive' ? 5 : 20;
    facts.push(t.access === 'permissive' ? 'landowner permission (permissive)' : `restricted (${t.access})`);
  }
  if (t.surface) facts.push(`${t.surface.replace(/_/g, ' ')} lot`);
  if (ctx.winter) {
    if (t.winter_service === 'no' || t['parking:winter'] === 'no') { s -= 25; facts.push('not plowed in winter'); }
    else if (t.winter_service === 'yes') { s += 8; facts.push('plowed in winter'); }
  }
  const um = spot.unpavedDrive || 0;
  if (um > 50) { s -= Math.min(20, (8 * um) / 1609.344); facts.push(`${ctx.fmtDist(um)} on unpaved road`); }
  if (spot.kind === 'gate') facts.push('park outside the gate; do not block it');
  if (spot.beyond && spot.kind !== 'roadend') facts.push(`road continues but ${spot.beyond === 1 ? 'is closed to motor vehicles' : spot.beyond === 2 ? 'needs a 4×4' : 'needs AWD'} — park here`);
  if (spot.kind === 'roadend') facts.push(`road beyond ${spot.beyond === 1 ? "is closed to motor vehicles" : spot.beyond === 2 ? "needs a 4×4" : "needs AWD"}`);
  if (spot.kind === 'roadside' || spot.kind === 'crossing') facts.push('verify shoulder parking is legal');
  return { score: Math.max(5, Math.min(98, Math.round(s))), facts };
}

/**
 * Build the list of start points. Every one is somewhere a car can reach with the chosen
 * vehicle and current gate settings.
 * @param o { parkingMode: 'auto'|'lots'|'crossings'|'roadside', bushwhack, winter, fmtDist, roadStatus }
 */
export function findStarts(g, o) {
  const mode = o.parkingMode || 'auto';
  const allowCross = mode !== 'lots';
  const allowRoadside = mode === 'roadside' || (mode === 'auto' && o.bushwhack);
  const out = new Map();
  const ctx = { winter: o.winter, fmtDist: o.fmtDist || ((m) => `${(m / 1609.344).toFixed(1)} mi`) };
  const roadNameAt = (i) => {
    for (const w of g.nodeWays.get(i) || []) if (g.ways[w].cls === CLS.ROAD || g.ways[w].cls === CLS.TRACK) return g.ways[w];
    return null;
  };
  const footName = (i) => {
    for (const w of g.nodeWays.get(i) || []) { const W = g.ways[w]; if (W.name && W.cls !== CLS.ROAD && W.cls !== CLS.TRACK) return W.name; }
    return 'trail';
  };
  const add = (spot) => {
    if (spot.node == null || spot.node < 0 || spot.node === g.summit) return;
    const prev = out.get(spot.node);
    spot.unpavedDrive = g.unpavedDrive[spot.node] ?? 0;
    Object.assign(spot, parkingEase(spot, ctx));
    if (!prev || spot.score > prev.score) out.set(spot.node, spot);
  };

  // 1. mapped parking lots, pull-offs and trailheads (virtual lot nodes, see buildGraph)
  for (const lot of g.lots) {
    if (!g.carReach[lot.node]) continue;
    if (lot.kind === 'pullout' && !allowCross) continue;
    const label = lot.name || (lot.kind === 'trailhead' ? 'Trailhead' : lot.kind === 'pullout' ? 'Pull-off' : 'Parking area');
    const beyond = g.roughBeyond[lot.road] || 0;
    add({ node: lot.node, kind: lot.kind, name: label, tags: lot.tags, beyond, lat: g.lat[lot.node], lon: g.lon[lot.node] });
  }
  const lotNodes = [...out.values()];
  const nearLot = (i, d) => lotNodes.some((l) => Math.abs(g.lat[l.node] - g.lat[i]) < 0.01 &&
    Math.hypot((g.lat[l.node] - g.lat[i]) * 111320, (g.lon[l.node] - g.lon[i]) * 111320 * Math.cos(g.lat[i] * Math.PI / 180)) < d);

  for (let i = 0; i < g.n; i++) {
    if (!g.carReach[i]) continue;
    const rw = roadNameAt(i);
    // 2. closed gates: park at the gate and walk the road
    if (g.gated[i]) {
      for (const wi of g.nodeWays.get(i) || []) {
        const w = g.ways[wi];
        if (!w.closed) continue;
        const st = o.roadStatus?.roads?.[w.gate];
        add({ node: i, kind: 'gate', gate: w.gate, name: `Gate: ${w.name || st?.name || 'gated road'} (closed${st?.updated ? ' since ' + st.updated : ''})`, tags: {}, lat: g.lat[i], lon: g.lon[i] });
        break;
      }
    }
    // 3. end of what your vehicle can drive (rough road continues)
    if (allowCross && g.roughBeyond[i] && !nearLot(i, 200)) {
      add({ node: i, kind: 'roadend', beyond: g.roughBeyond[i], name: `End of drivable road${rw?.name ? ' on ' + rw.name : ''}`, tags: {}, roadHw: rw?.hw, lat: g.lat[i], lon: g.lon[i] });
    }
    // 4. trail meets a drivable road and there's no lot within 300 m
    if (allowCross && g.foot[i] && (g.road[i] || g.track[i]) && !nearLot(i, 300) && !(rw && roadsideBanned(rw.tags))) {
      add({ node: i, kind: 'crossing', name: `${footName(i)} @ ${rw?.name || (g.road[i] ? 'road' : 'woods road')}`, tags: {}, roadHw: rw?.hw, lat: g.lat[i], lon: g.lon[i] });
    }
    // 5. roadside shoulder (for bushwhacks), only where stopping is plausible
    if (allowRoadside && g.road[i] && rw && !roadsideBanned(rw.tags) && !nearLot(i, 150)) {
      add({ node: i, kind: 'roadside', name: `Roadside on ${rw.name || 'road'}`, tags: {}, roadHw: rw.hw, lat: g.lat[i], lon: g.lon[i] });
    }
  }
  return [...out.values()];
}

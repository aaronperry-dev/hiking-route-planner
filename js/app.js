import { bboxAround, haversine } from './geo.js';
import { TerrariumDEM } from './elevation.js';
import { fetchArea, searchPeaksLive } from './overpass.js';
import { buildGraph, findPeakNode, CLS, CLS_LABEL, CLS_COLOR, isFoot } from './graph.js';
import { conflate, SRC_LABEL } from './conflate.js';
import { loadAgencyFeatures, loadManifest, loadRoadStatus } from './agency.js';
import { OffTrailGrid } from './bushwhack.js';
import { Router, planRoutes } from './router.js';
import { profileData, drawProfile, attachProfileHover } from './profile.js';
import { toGPX, download } from './gpx.js';

const $ = (s) => document.querySelector(s);
const state = {
  peaks: null, peak: null, start: null,
  osm: null, osmKey: '', dem: new TerrariumDEM(13),
  routes: [], sel: -1, graph: null, profile: null,
};

// ---------- formatting
const fmt = {
  dist: (m) => $('#units').value === 'metric' ? `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km` : `${(m / 1609.344).toFixed(1)} mi`,
  elev: (m) => $('#units').value === 'metric' ? `${Math.round(m).toLocaleString()} m` : `${Math.round(m * 3.28084).toLocaleString()} ft`,
  time: (s) => { const m = Math.round(s / 60); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; },
  pct: (x) => `${Math.round(x * 100)}%`,
};
const escapeHTML = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const tick = () => new Promise((r) => setTimeout(r, 0));
function status(msg, err = false) { const el = $('#status'); el.textContent = msg; el.classList.toggle('err', err); }

// ---------- map
const map = L.map('map', { zoomControl: true, preferCanvas: true }).setView([44.3, -70.9], 8);
map.attributionControl.setPrefix('Aaron Perry · <a href="https://leafletjs.com">Leaflet</a>');
const base = {
  'OpenTopoMap': L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxZoom: 17, attribution: '© OpenStreetMap contributors, SRTM | © OpenTopoMap (CC-BY-SA)' }),
  'USGS Topo': L.tileLayer('https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}', { maxZoom: 18, maxNativeZoom: 16, attribution: 'USGS The National Map' }),
  'Imagery': L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Esri, Maxar, Earthstar Geographics' }),
  'OpenStreetMap': L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors' }),
};
base['OpenTopoMap'].addTo(map);
const renderer = L.canvas({ padding: 0.3 });
const layers = {
  network: L.layerGroup().addTo(map),
  trailheads: L.layerGroup().addTo(map),
  route: L.layerGroup().addTo(map),
  marks: L.layerGroup().addTo(map),
};
L.control.layers(base, {
  'Trail network': layers.network, 'Start points': layers.trailheads, 'Selected route': layers.route,
}, { collapsed: true }).addTo(map);
const hoverMarker = L.circleMarker([0, 0], { radius: 6, color: '#000', weight: 2, fillColor: '#ffeb3b', fillOpacity: 1 });

const DASH = { [CLS.HERD]: '8 5', [CLS.ABANDONED]: '3 6', [CLS.OFFTRAIL]: '1 7', [CLS.SPUR]: '2 4', [CLS.AGENCY]: '10 3 2 3' };
const WMNF_URL = 'https://www.fs.usda.gov/r09/whitemountain/alerts/forest-roads-status';

map.on('click', (e) => {
  const div = document.createElement('div');
  div.className = 'map-pop';
  const b1 = Object.assign(document.createElement('button'), { textContent: '⛰ Use as summit' });
  const b2 = Object.assign(document.createElement('button'), { textContent: '🚗 Start from here' });
  div.append(b1, b2);
  if (state.start) {
    const b3 = Object.assign(document.createElement('button'), { textContent: '✕ Clear custom start' });
    b3.onclick = () => { state.start = null; drawMarks(); map.closePopup(); };
    div.append(b3);
  }
  b1.onclick = () => { setPeak({ n: 'Map point', lat: e.latlng.lat, lon: e.latlng.lng, e: null, s: '', fromMap: true }); map.closePopup(); };
  b2.onclick = () => { state.start = { lat: e.latlng.lat, lon: e.latlng.lng }; drawMarks(); map.closePopup(); };
  L.popup().setLatLng(e.latlng).setContent(div).openOn(map);
});

function drawMarks() {
  layers.marks.clearLayers();
  if (state.peak)
    L.marker([state.peak.lat, state.peak.lon], {
      title: state.peak.n,
      icon: L.divIcon({ className: 'peak-icon', html: '▲', iconSize: [22, 22], iconAnchor: [11, 14] }),
    }).bindTooltip(escapeHTML(state.peak.n)).addTo(layers.marks);
  if (state.start)
    L.circleMarker([state.start.lat, state.start.lon], { radius: 8, color: '#fff', weight: 2, fillColor: '#2e7d32', fillOpacity: 1 })
      .bindTooltip('Custom start').addTo(layers.marks);
}

// ---------- peak search
const norm = (s) => s.toLowerCase()
  .replace(/\bmt\.?\s/g, 'mount ').replace(/\bmtn\.?\b/g, 'mountain')
  .replace(/[’']/g, "'").replace(/[^a-z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim();

fetch('data/peaks.json').then((r) => (r.ok ? r.json() : null)).then((j) => {
  if (j?.length) { state.peaks = j.map((p) => ({ ...p, k: norm(p.n) })); }
}).catch(() => {});

let liveTimer = null, liveAbort = null;
$('#peakSearch').addEventListener('input', (ev) => {
  const q = norm(ev.target.value);
  const ul = $('#peakResults');
  if (q.length < 2) { ul.hidden = true; return; }
  if (state.peaks) {
    const words = q.split(' ');
    const hits = state.peaks.filter((p) => words.every((w) => p.k.includes(w)))
      .sort((a, b) => (b.k.startsWith(q) - a.k.startsWith(q)) || ((b.e ?? 0) - (a.e ?? 0)))
      .slice(0, 15);
    showResults(hits);
  } else {
    clearTimeout(liveTimer);
    liveTimer = setTimeout(async () => {
      liveAbort?.abort(); liveAbort = new AbortController();
      ul.hidden = false; ul.innerHTML = '<li><small>Searching OpenStreetMap…</small></li>';
      try {
        const hits = (await searchPeaksLive(ev.target.value, liveAbort.signal)).sort((a, b) => (b.e ?? 0) - (a.e ?? 0)).slice(0, 15);
        showResults(hits);
      } catch (e) { if (e.name !== 'AbortError') ul.innerHTML = `<li><small>Search failed: ${escapeHTML(e.message)}</small></li>`; }
    }, 600);
  }
});
function showResults(hits) {
  const ul = $('#peakResults');
  ul.innerHTML = '';
  if (!hits.length) { ul.innerHTML = '<li><small>No matching peaks</small></li>'; ul.hidden = false; return; }
  for (const p of hits) {
    const li = document.createElement('li');
    li.innerHTML = `${escapeHTML(p.n)} <small>${p.e != null ? fmt.elev(p.e) : ''}${p.s ? ' · ' + p.s : ''}</small>`;
    li.onclick = () => { setPeak(p); ul.hidden = true; $('#peakSearch').value = p.n; };
    ul.append(li);
  }
  ul.hidden = false;
}
document.addEventListener('click', (e) => { if (!e.target.closest('.search')) $('#peakResults').hidden = true; });

function setPeak(p) {
  state.peak = p;
  state.osmKey = '';
  const box = $('#peakChosen');
  box.hidden = false;
  box.innerHTML = `<button id="clearPeak" aria-label="Clear">✕</button><strong>${escapeHTML(p.n)}</strong><br><small>${p.e != null ? fmt.elev(p.e) + ' · ' : ''}${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}</small>`;
  $('#clearPeak').onclick = () => { state.peak = null; box.hidden = true; drawMarks(); };
  drawMarks();
  map.setView([p.lat, p.lon], 13);
  writeHash();
}

// ---------- sliders
const sliderFmt = {
  radius: (v) => `${v} km`, mHerd: (v) => `×${(+v).toFixed(2)}`, mAband: (v) => `×${(+v).toFixed(1)}`,
  mOff: (v) => `×${(+v).toFixed(2)}`, mAgency: (v) => `×${(+v).toFixed(1)}`, mRoad: (v) => `×${(+v).toFixed(1)}`, maxSlope: (v) => `${v}°`,
  spacing: (v) => `${v} m`, reuse: (v) => `×${v}`,
};
for (const id of Object.keys(sliderFmt)) {
  const el = document.getElementById(id);
  const out = el.parentElement.querySelector('output');
  const upd = () => (out.textContent = sliderFmt[id](el.value));
  el.addEventListener('input', upd); upd();
}
$('#units').addEventListener('change', () => { renderResults(); if (state.sel >= 0) selectRoute(state.sel); });
$('#collapse').onclick = () => {
  $('#panel').classList.toggle('collapsed');
  $('#collapse').textContent = $('#panel').classList.contains('collapsed') ? '▸' : '▾';
};

function readOptions() {
  const v = (id) => +document.getElementById(id).value;
  return {
    objective: $('#objective').value, shape: $('#shape').value,
    includeHerd: $('#incHerd').checked, includeAbandoned: $('#incAband').checked, bushwhack: $('#incBush').checked,
    includeAgency: $('#incAgency').checked, roadMode: $('#roadMode').value,
    radiusKm: v('radius'), spacing: v('spacing'), maxSlopeDeg: v('maxSlope'), reusePenalty: v('reuse'),
    topN: Math.max(1, Math.min(10, v('topN') || 5)),
    mult: [1, v('mHerd'), v('mAband'), 1.05, v('mRoad'), v('mOff'), 1.5, v('mAgency')],
  };
}

// ---------- legend
$('#legend').innerHTML = [CLS.TRAIL, CLS.HERD, CLS.ABANDONED, CLS.AGENCY, CLS.TRACK, CLS.OFFTRAIL]
  .map((c) => `<span><span class="dot" style="background:${CLS_COLOR[c]}"></span>${CLS_LABEL[c]}</span>`).join('')
  + `<span><span class="dot" style="background:var(--up)"></span>Ascent</span><span><span class="dot" style="background:var(--down)"></span>Descent</span>`;

// ---------- run
$('#go').addEventListener('click', run);
async function run() {
  if (!state.peak) { status('Pick a mountain first (search, or tap the map).', true); return; }
  const o = readOptions();
  const btn = $('#go');
  btn.disabled = true;
  writeHash();
  try {
    const peak = state.peak;
    const b = bboxAround(peak.lat, peak.lon, o.radiusKm * 1000);
    const key = `${peak.lat.toFixed(5)},${peak.lon.toFixed(5)},${o.radiusKm}`;
    if (state.osmKey !== key) {
      status('Downloading trails from OpenStreetMap (can take ~10–40 s)…');
      state.osm = await fetchArea(b);
      state.osmKey = key;
    }
    status('Loading terrain, agency trail data and gate status…');
    const [, agency, roadStatus] = await Promise.all([
      state.dem.load(b, (d, t) => status(`Loading terrain tiles ${d}/${t}…`)),
      loadAgencyFeatures(b),
      loadRoadStatus(),
    ]);
    const osm = structuredClone(state.osm);   // conflation adds tags/ways; keep the download pristine
    status('Merging agency trails and gate status…'); await tick();
    state.report = conflate(osm, agency, roadStatus, b);
    state.roadStatus = roadStatus;
    const elevAt = (la, lo) => state.dem.elevAt(la, lo);

    // snap to the mapped summit point if there is one nearby
    const pk = findPeakNode(osm, peak.lat, peak.lon, peak.fromMap ? '' : peak.n, peak.fromMap ? 300 : 400);
    const peakPt = pk ? { lat: pk.lat, lon: pk.lon, osmId: pk.id } : { lat: peak.lat, lon: peak.lon };
    if (pk && peak.fromMap && pk.tags?.name) { peak.n = pk.tags.name; }

    status('Building trail graph…'); await tick();
    const g = buildGraph(osm, {
      elevAt, peak: peakPt, includeHerd: o.includeHerd, includeAbandoned: o.includeAbandoned,
      includeAgency: o.includeAgency, bushwhack: o.bushwhack, roadside: o.bushwhack,
      roadStatus, roadMode: o.roadMode, bbox: b,
    });
    state.graph = g;
    let grid = null;
    if (o.bushwhack) { status('Building off-trail terrain grid…'); await tick(); grid = new OffTrailGrid(b, o.spacing, elevAt, g); }
    const router = new Router(g, grid, { objective: o.objective, mult: o.mult, maxSlopeDeg: o.maxSlopeDeg });

    let fixedStart = null;
    if (state.start) {
      const hit = g.nearest(state.start.lat, state.start.lon, grid ? 150 : 1000);
      let node = hit?.i;
      if (node == null && grid) { const c = grid.cellOf(state.start.lat, state.start.lon); if (c >= 0) node = g.n + c; }
      if (node == null) throw new Error('Custom start is not near any trail or road. Move it, or turn on bushwhack routing.');
      fixedStart = { node, name: 'Your start point', kind: 'custom' };
    }
    const t0 = performance.now();
    state.routes = await planRoutes(router, g.summit, g.trailheads, {
      shape: o.shape, topN: o.topN, reusePenalty: o.reusePenalty, minSep: 400, fixedStart,
    }, status);
    state.router = router;
    drawNetwork(g);
    renderResults();
    selectRoute(0);
    const rp = state.report, closedHere = g.ways.filter((w) => w.closed).length;
    status(`Found ${state.routes.length} option${state.routes.length === 1 ? '' : 's'} from ${g.trailheads.length} start points in ${((performance.now() - t0) / 1000).toFixed(1)} s. `
      + `Agency data: ${rp.confirmed} OSM trails confirmed, ${rp.renamed.length} name differences, ${rp.added.length} missing segments added. `
      + `${rp.statusInArea.length} WMNF-listed road${rp.statusInArea.length === 1 ? '' : 's'} in area${closedHere ? ' (closed sections routed as walk-in)' : ''}.`);
    renderSources(agency.manifest, roadStatus, rp);
  } catch (e) {
    console.error(e);
    status(e.message || String(e), true);
  } finally {
    btn.disabled = false;
  }
}

function drawNetwork(g) {
  layers.network.clearLayers();
  layers.trailheads.clearLayers();
  for (const w of g.ways) {
    if (w.nodes.length < 2) continue;
    const ll = w.nodes.map((i) => [g.lat[i], g.lon[i]]);
    if (w.gate !== null) {
      const st = state.roadStatus?.roads?.[w.gate];
      L.polyline(ll, { renderer, color: w.closed ? '#c0392b' : '#2e7d32', weight: 4, opacity: 0.55, dashArray: w.closed ? '6 4' : null })
        .bindTooltip(`${escapeHTML(w.name || st?.name || 'Road')} — ${w.closed ? 'CLOSED to vehicles' : 'open'}${st?.updated ? ` (WMNF ${st.updated})` : ''}`, { sticky: true })
        .addTo(layers.network);
      continue;
    }
    if (!isFoot(w.cls) && w.cls !== CLS.TRACK) continue;
    const tip = `${escapeHTML(w.name || '(unnamed)')} — ${CLS_LABEL[w.cls]}${w.official ? `<br><small>${escapeHTML(w.official)}</small>` : ''}`;
    L.polyline(ll, {
      renderer, color: CLS_COLOR[w.cls], weight: w.cls === CLS.TRAIL ? 2 : 1.8, opacity: 0.75, dashArray: DASH[w.cls],
    }).bindTooltip(tip, { sticky: true }).addTo(layers.network);
  }
  for (const t of g.trailheads) {
    if (t.kind === 'roadside') continue;
    L.circleMarker([g.lat[t.node], g.lon[t.node]], { renderer, radius: t.kind === 'gate' ? 6 : 4, color: '#fff', weight: 1, fillColor: t.kind === 'gate' ? '#c0392b' : '#37474f', fillOpacity: 0.9 })
      .bindTooltip(escapeHTML(t.name)).addTo(layers.trailheads);
  }
}

const viaNames = (cues) => {
  const by = new Map();
  for (const c of cues) if (c.cls !== CLS.ROAD && c.cls !== CLS.SPUR) by.set(c.label, (by.get(c.label) || 0) + c.d);
  return [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map((x) => x[0]).join(', ') || 'road';
};

function renderResults() {
  const ol = $('#routeList');
  ol.innerHTML = '';
  $('#results').hidden = !state.routes.length;
  state.routes.forEach((r, i) => {
    const t = r.stats.total;
    const li = document.createElement('li');
    const bar = t.byCls.map((d, c) => (d > 0 ? `<span style="flex:${d};background:${CLS_COLOR[c]}" title="${CLS_LABEL[c]} ${fmt.dist(d)}"></span>` : '')).join('');
    const offPct = (t.byCls[CLS.OFFTRAIL] + t.byCls[CLS.ABANDONED]) / t.dist;
    const notes = [];
    if (r.noLoop) notes.push('No separate descent found — same way down.');
    if (r.start.kind === 'roadside') notes.push('Roadside start — confirm legal parking and landowner access.');
    if (r.start.name.includes('check if drivable')) notes.push('Starts on a woods road that may be gated.');
    if (offPct > 0.05) notes.push(`${fmt.pct(offPct)} on abandoned trail or off-trail.`);
    const gateNotes = (r.gates || []).map((u) => {
      const st = state.roadStatus?.roads?.[u.gate];
      if (!st) return '';
      return u.closed
        ? `<div class="rt-gate closed">⛔ ${escapeHTML(st.name)} closed to vehicles${st.updated ? ` (WMNF ${st.updated})` : ''}${u.walk > 30 ? ` · ${fmt.dist(u.walk)} road walk` : ''}</div>`
        : `<div class="rt-gate open">✓ ${escapeHTML(st.name)} open${st.updated ? ` (WMNF ${st.updated})` : ''}</div>`;
    }).join('');
    li.innerHTML = `
      <div class="rt-head"><span><span class="rt-rank">#${i + 1}</span> ${escapeHTML(r.start.name)}${r.end !== r.start ? ' → ' + escapeHTML(r.end.name) : ''}</span></div>
      <div class="rt-via">↑ ${escapeHTML(viaNames(r.upCues))}<br>↓ ${escapeHTML(viaNames(r.downCues))}</div>
      <div class="rt-stats">
        <span>${fmt.dist(t.dist)}</span><span>+${fmt.elev(t.gain)}</span>
        <span>book ${fmt.time(t.book)}</span><span>steepest ${fmt.pct(t.maxGrade)}</span>
      </div>
      <div class="rt-bar">${bar}</div>
      ${gateNotes}
      ${notes.map((n) => `<div class="rt-note">${escapeHTML(n)}</div>`).join('')}`;
    li.onclick = () => selectRoute(i);
    ol.append(li);
  });
}

function selectRoute(i) {
  const r = state.routes[i];
  if (!r) return;
  state.sel = i;
  [...$('#routeList').children].forEach((li, k) => li.classList.toggle('sel', k === i));
  layers.route.clearLayers();
  const drawLeg = (leg, color) => {
    L.polyline(leg.pts.map((p) => [p[0], p[1]]), { color: '#fff', weight: 8, opacity: 0.85 }).addTo(layers.route);
    let k = 0;
    while (k < leg.steps.length) {
      const cls = leg.steps[k].cls;
      let j = k;
      while (j < leg.steps.length && leg.steps[j].cls === cls) j++;
      L.polyline(leg.pts.slice(k, j + 1).map((p) => [p[0], p[1]]), { color, weight: 4.5, opacity: 0.95, dashArray: DASH[cls] }).addTo(layers.route);
      k = j;
    }
  };
  const css = getComputedStyle(document.documentElement);
  drawLeg(r.descent, css.getPropertyValue('--down').trim());
  drawLeg(r.ascent, css.getPropertyValue('--up').trim());
  const s = r.ascent.pts[0], e = r.descent.pts[r.descent.pts.length - 1];
  L.circleMarker([s[0], s[1]], { radius: 8, color: '#fff', weight: 2, fillColor: '#2e7d32', fillOpacity: 1 }).bindTooltip(escapeHTML(r.start.name)).addTo(layers.route);
  if (r.end !== r.start)
    L.circleMarker([e[0], e[1]], { radius: 8, color: '#fff', weight: 2, fillColor: '#b71c1c', fillOpacity: 1 }).bindTooltip(escapeHTML(r.end.name)).addTo(layers.route);
  map.fitBounds(L.latLngBounds([...r.ascent.pts, ...r.descent.pts].map((p) => [p[0], p[1]])), { padding: [30, 30] });

  $('#detail').hidden = false;
  const t = r.stats.total;
  $('#detailTitle').textContent = `#${i + 1}: ${fmt.dist(t.dist)}, +${fmt.elev(t.gain)}, ${fmt.time(t.book)}`;
  state.profile = profileData(r);
  drawProfile($('#profile'), state.profile, fmt);
  $('#cues').innerHTML = cueTable('Ascent', 'up', r.upCues, r.stats.ascent) + cueTable('Descent', 'down', r.downCues, r.stats.descent);
  $('#access').innerHTML = (r.gates || []).map((u) => {
    const st = state.roadStatus?.roads?.[u.gate];
    if (!st) return '';
    const mode = $('#roadMode').value;
    const basis = mode === 'current' ? `WMNF says <b>${st.status.toUpperCase()}</b>${st.updated ? ` (updated ${st.updated})` : ''}`
      : mode === 'winter' ? 'Treated as closed (winter assumption)' : 'Treated as open (summer assumption)';
    return `<div class="gate ${u.closed ? '' : 'open'}"><b>${escapeHTML(st.name)}</b>${st.fr?.length ? ` · FR ${escapeHTML(st.fr.join(', '))}` : ''}<br>
      ${basis}${u.closed && u.walk > 30 ? ` — this route walks ${fmt.dist(u.walk)} of it` : ''}${st.notes ? `<br><small>${escapeHTML(st.notes)}</small>` : ''}<br>
      <a href="${WMNF_URL}" target="_blank" rel="noopener">WMNF road status</a> · <a href="${escapeHTML(st.trailsnh || 'https://trailsnh.com/roads/')}" target="_blank" rel="noopener">Latest hiker reports on TrailsNH</a></div>`;
  }).join('');
}

function cueTable(title, cls, cues, s) {
  const rows = cues.map((c) => `<tr>
    <td><span class="dot" style="background:${CLS_COLOR[c.cls]}"></span>${escapeHTML(c.label)}${c.cls === CLS.OFFTRAIL ? ` <small>(head ${c.bearing})</small>` : ''}
      ${c.closed ? '<span class="badge" style="color:#c0392b">closed to cars</span>' : ''}
      ${c.official ? `<span class="badge" title="${escapeHTML(c.official)}">${escapeHTML(c.official.split(':')[0])} ✓</span>` : ''}
      ${c.cls !== CLS.TRAIL && c.cls !== CLS.OFFTRAIL ? `<br><small>${CLS_LABEL[c.cls]}</small>` : ''}
      ${c.altName ? `<br><small>also mapped as “${escapeHTML(c.altName)}”</small>` : ''}
      ${c.ts ? `<br><small>OSM edited ${c.ts}</small>` : ''}</td>
    <td class="num">${fmt.dist(c.d)}</td><td class="num">+${fmt.elev(c.gain)}<br>−${fmt.elev(c.loss)}</td></tr>`).join('');
  return `<h3 class="${cls}">${title} · ${fmt.dist(s.dist)} · +${fmt.elev(s.gain)} · book ${fmt.time(s.book)}</h3><table>${rows}</table>`;
}

attachProfileHover($('#profile'), () => state.profile, fmt, (idx) => {
  if (idx < 0 || !state.profile) { hoverMarker.remove(); return; }
  const p = state.profile.pts[idx];
  hoverMarker.setLatLng([p[0], p[1]]).addTo(map);
});
window.addEventListener('resize', () => { if (state.profile) drawProfile($('#profile'), state.profile, fmt); });

$('#gpx').onclick = () => {
  const r = state.routes[state.sel];
  if (!r) return;
  const nm = (state.peak?.n || 'summit').replace(/[^A-Za-z0-9 _.-]/g, '').trim().replace(/\s+/g, '_');
  download(`${nm}_route${state.sel + 1}.gpx`, toGPX(r, state.peak?.n || 'Summit'));
};

// ---------- shareable URL hash
function writeHash() {
  if (!state.peak) return;
  const o = readOptions();
  const h = new URLSearchParams({
    peak: state.peak.n, lat: state.peak.lat.toFixed(5), lon: state.peak.lon.toFixed(5),
    obj: o.objective, shape: o.shape, herd: +o.includeHerd, aband: +o.includeAbandoned, bush: +o.bushwhack, roads: o.roadMode,
  });
  history.replaceState(null, '', '#' + h.toString());
}
(function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (!h.has('lat')) return;
  if (h.get('obj')) $('#objective').value = h.get('obj');
  if (h.get('shape')) $('#shape').value = h.get('shape');
  if (h.has('herd')) $('#incHerd').checked = h.get('herd') === '1';
  if (h.has('aband')) $('#incAband').checked = h.get('aband') === '1';
  if (h.has('bush')) $('#incBush').checked = h.get('bush') === '1';
  if (h.get('roads')) $('#roadMode').value = h.get('roads');
  const p = { n: h.get('peak') || 'Summit', lat: +h.get('lat'), lon: +h.get('lon'), e: null, s: '' };
  if (Number.isFinite(p.lat) && Number.isFinite(p.lon)) { setPeak(p); $('#peakSearch').value = p.n; }
})();

// ---------- data sources & freshness
function renderSources(manifest, rs, report) {
  const rows = [];
  rows.push(`<tr><td>OpenStreetMap (Overpass)</td><td>live, downloaded ${new Date().toLocaleString()}</td></tr>`);
  if (rs) rows.push(`<tr><td><a href="${rs.source.url}" target="_blank" rel="noopener">WMNF Forest Roads Status</a></td><td>page updated ${rs.source.page_updated || "?"}; last change pulled ${rs.generated}</td></tr>`);
  else rows.push('<tr><td>WMNF Forest Roads Status</td><td>not built yet — run the “Update road status and trail GIS” workflow</td></tr>');
  if (manifest?.sources)
    for (const [code, m] of Object.entries(manifest.sources))
      rows.push(`<tr><td><a href="${m.url}" target="_blank" rel="noopener">${escapeHTML(m.name)}</a>${m.stale ? ' <span class="badge">stale</span>' : ''}</td>
        <td>${m.features.toLocaleString()} features${m.newest_edit ? `, newest edit ${m.newest_edit}` : ''}; fetched ${m.fetched}<br><small>${escapeHTML(m.license)}</small></td></tr>`);
  else rows.push('<tr><td>Agency trail GIS</td><td>not built yet — run the workflow with “rebuild GIS” checked</td></tr>');
  let extra = '';
  if (report) {
    const added = report.added.slice(0, 8).map((a) => `${escapeHTML(a.name)} (${SRC_LABEL[a.src]}, ${fmt.dist(a.m)})`).join('; ');
    const ren = report.renamed.slice(0, 8).map((x) => `“${escapeHTML(x.osm)}” vs ${SRC_LABEL[x.src]} “${escapeHTML(x.agency)}”`).join('; ');
    extra = `<p><b>This area:</b> ${report.confirmed} OSM trails matched agency data, ${report.named} unnamed OSM trails named from agency data.</p>`
      + (report.renamed.length ? `<p><b>Name differences</b> (USFS names are used on National Forest trails): ${ren}${report.renamed.length > 8 ? '…' : ''}</p>` : '')
      + (report.added.length ? `<p><b>Agency trails missing from OSM</b> (added as routable, shown teal): ${added}${report.added.length > 8 ? '…' : ''}</p>` : '');
  }
  $('#sourcesBody').innerHTML = `<table>${rows.join('')}</table>${extra}
    <p><small>Gaia GPS and similar apps don't offer public data APIs. Their trail layers are built on these same public sources (OSM, USFS, USGS), which this planner pulls directly. GPX downloads import into Gaia, CalTopo and most other apps.</small></p>`;
}
Promise.all([loadManifest(), loadRoadStatus()]).then(([m, rs]) => {
  renderSources(m, rs, null);
  if (rs) {
    const closed = rs.roads.filter((r) => r.status === 'closed').length;
    $('#gateInfo').innerHTML = `WMNF: ${closed}/${rs.roads.length} listed roads closed · updated ${rs.source.page_updated || rs.generated.slice(0, 10)}`;
  } else $('#gateInfo').textContent = 'Gate status not built yet';
});

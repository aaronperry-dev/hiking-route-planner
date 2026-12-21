#!/usr/bin/env python3
"""Pre-build the OpenStreetMap routing network for NH + ME as small static tiles.

Replaces the slow per-search Overpass query: the viewer fetches 4–9 tiles (a few hundred KB,
gzip-served by GitHub Pages) instead of asking a busy public server for tens of MB.

Input : Geofabrik extracts (new-hampshire-latest.osm.pbf, maine-latest.osm.pbf), or any .osm/.pbf given as args
Output: <out>/manifest.json and <out>/t/<i>_<j>.json, tiles of 1/8°, i=floor(lat*8), j=floor(lon*8)

Tile format (compact, decoded by js/osmtiles.js into Overpass-style elements):
  {"n": [id, lat_e6, lon_e6, ...],          flat node triples
   "t": {"<id>": {tags}},                    tagged nodes (parking, trailheads, peaks)
   "w": [[id, [node ids], {tags}, "YYYY-MM-DD"], ...],
   "r": [[id, {tags}, [way ids]], ...]}      water/wetland multipolygons
Requires: pip install osmium
"""
import datetime as dt
import json
import math
import sys
import urllib.request
from collections import defaultdict
from pathlib import Path

import osmium

EXTRACTS = [
    "https://download.geofabrik.de/north-america/us/new-hampshire-latest.osm.pbf",
    "https://download.geofabrik.de/north-america/us/maine-latest.osm.pbf",
]
PER_DEG = 8
UA = "hiking-route-planner/1.0 (+https://github.com/aaronperry-dev/hiking-route-planner)"

KEEP_TAGS = {
    "highway", "name", "ref", "access", "foot", "motor_vehicle", "motorcar", "vehicle", "tracktype",
    "smoothness", "surface", "4wd_only", "informal", "trail_visibility", "sac_scale", "bridge", "tunnel",
    "abandoned:highway", "disused:highway", "was:highway", "razed:highway", "demolished:highway",
    "abandoned", "disused", "abandoned:name", "disused:name", "old_name", "official_name",
    "amenity", "parking", "capacity", "fee", "winter_service", "parking:winter", "natural", "waterway",
    "ele", "operator", "service", "area",
}
SKIP_HW = {"motorway", "motorway_link", "proposed", "construction", "platform", "corridor", "elevator",
           "bus_stop", "raceway", "bus_guideway", "escape", "rest_area", "services"}
LIFECYCLE = ("abandoned:highway", "disused:highway", "was:highway", "razed:highway", "demolished:highway")
FOOTISH = {"path", "footway", "bridleway", "steps", "pedestrian", "cycleway", "track"}


def log(*a):
    print(*a, flush=True)


def keep_way(t):
    """Same feature set the old Overpass query fetched, minus urban noise."""
    hw = t.get("highway")
    if hw:
        if hw in SKIP_HW:
            return False
        if hw == "footway" and t.get("footway") in ("sidewalk", "crossing", "access_aisle", "traffic_island"):
            return False
        if hw == "service" and t.get("service") in ("driveway", "drive-through", "emergency_access"):
            return False
        return True
    if any(k in t for k in LIFECYCLE):
        return True
    if t.get("amenity") == "parking":
        return True
    if t.get("natural") in ("water", "wetland", "cliff") or t.get("waterway") == "riverbank":
        return True
    return False


def keep_node(t):
    return (t.get("highway") == "trailhead" or t.get("amenity") == "parking"
            or t.get("natural") in ("peak", "volcano"))


def slim(tags):
    out = {}
    for k, v in tags.items():
        if k in KEEP_TAGS or k.startswith("parking:"):
            out[k] = v
    return out


class RelPass(osmium.SimpleHandler):
    """Pass 1: water/wetland multipolygons and the ids of their member ways."""
    def __init__(self):
        super().__init__()
        self.rels, self.member_ways = [], set()

    def relation(self, r):
        nat = r.tags.get("natural")
        if nat not in ("water", "wetland") and r.tags.get("waterway") != "riverbank":
            return
        ids = [m.ref for m in r.members if m.type == "w"]
        if ids:
            self.rels.append((r.id, slim({t.k: t.v for t in r.tags}), ids))
            self.member_ways.update(ids)


class WayPass(osmium.SimpleHandler):
    """Pass 2 (with node locations): kept ways and tagged nodes."""
    def __init__(self, member_ways):
        super().__init__()
        self.member_ways = member_ways
        self.ways = []            # (id, [(nid, lat, lon)], tags, date)
        self.nodes = {}           # tagged nodes: id -> (lat, lon, tags)
        self.newest = ""

    def node(self, n):
        if not n.tags or not n.location.valid():
            return
        t = {x.k: x.v for x in n.tags}
        if keep_node(t):
            self.nodes[n.id] = (n.location.lat, n.location.lon, slim(t))

    def way(self, w):
        t = {x.k: x.v for x in w.tags}
        member = w.id in self.member_ways
        if not member and not keep_way(t):
            return
        pts = []
        for nr in w.nodes:
            if nr.location.valid():
                pts.append((nr.ref, nr.location.lat, nr.location.lon))
        if len(pts) < 2:
            return
        date = w.timestamp.strftime("%Y-%m-%d") if w.timestamp else ""
        self.newest = max(self.newest, date)
        self.ways.append((w.id, pts, slim(t) if not member or keep_way(t) else {}, date))


def simplify_keep(pts, keep, tol_m):
    """Douglas–Peucker that never drops nodes in `keep` (junctions, ends)."""
    if len(pts) <= 2:
        return pts
    lat0 = math.radians(pts[0][1])
    kx, ky = 111320 * math.cos(lat0), 110540
    mark = [False] * len(pts)
    mark[0] = mark[-1] = True
    for i, p in enumerate(pts):
        if p[0] in keep:
            mark[i] = True
    anchors = [i for i, m in enumerate(mark) if m]
    for a, b in zip(anchors, anchors[1:]):
        stack = [(a, b)]
        while stack:
            s, e = stack.pop()
            if e - s < 2:
                continue
            ax, ay = pts[s][2] * kx, pts[s][1] * ky
            bx, by = pts[e][2] * kx, pts[e][1] * ky
            dx, dy = bx - ax, by - ay
            L2 = dx * dx + dy * dy or 1e-9
            best, bi = -1.0, -1
            for i in range(s + 1, e):
                px, py = pts[i][2] * kx, pts[i][1] * ky
                tt = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / L2))
                d = math.hypot(px - ax - tt * dx, py - ay - tt * dy)
                if d > best:
                    best, bi = d, i
            if best > tol_m:
                mark[bi] = True
                stack += [(s, bi), (bi, e)]
    return [p for p, m in zip(pts, mark) if m]


def tile_of(lat, lon):
    return f"{math.floor(lat * PER_DEG)}_{math.floor(lon * PER_DEG)}"


def download(url, dest: Path):
    if dest.exists() and dest.stat().st_size > 1_000_000:
        return dest
    log(f"Downloading {url}")
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=600) as r, open(dest, "wb") as f:
        while chunk := r.read(1 << 20):
            f.write(chunk)
    log(f"  {dest.stat().st_size / 1e6:.0f} MB")
    return dest


def main():
    args = sys.argv[1:]
    out = Path(args[0]) if args else Path("osm_tiles")
    inputs = [Path(a) for a in args[1:]]
    if not inputs:
        cache = Path("osm_cache")
        cache.mkdir(exist_ok=True)
        inputs = [download(u, cache / u.rsplit("/", 1)[1]) for u in EXTRACTS]

    osm_ts = ""
    rels, ways, nodes, newest = [], [], {}, ""
    for path in inputs:
        log(f"Reading {path.name}")
        try:
            hdr = osmium.io.Reader(str(path)).header()
            osm_ts = max(osm_ts, hdr.get("osmosis_replication_timestamp") or "")
        except Exception:  # noqa: BLE001
            pass
        rp = RelPass()
        rp.apply_file(str(path))
        wp = WayPass(rp.member_ways)
        wp.apply_file(str(path), locations=True, idx="flex_mem")
        log(f"  {len(wp.ways)} ways, {len(wp.nodes)} tagged nodes, {len(rp.rels)} water relations")
        rels += rp.rels
        ways += wp.ways
        nodes.update(wp.nodes)
        newest = max(newest, wp.newest)

    # de-duplicate ways present in both extracts (border)
    seen, uniq = set(), []
    for w in ways:
        if w[0] not in seen:
            seen.add(w[0])
            uniq.append(w)
    ways = uniq

    # node use count → junctions must survive simplification
    use = defaultdict(int)
    for _, pts, _, _ in ways:
        for nid, _, _ in pts:
            use[nid] += 1
    keep = {nid for nid, c in use.items() if c > 1} | set(nodes)

    tiles = defaultdict(lambda: {"n": {}, "t": {}, "w": [], "r": []})
    way_tiles = defaultdict(set)
    kept_pts = 0
    for wid, pts, tags, date in ways:
        hw = tags.get("highway", "")
        if not tags:                       # untagged multipolygon member: geometry only
            tol = 8.0
        elif hw in FOOTISH or any(k in tags for k in LIFECYCLE):
            tol = 1.5                      # trails: keep shape (elevation gain depends on it)
        else:
            tol = 5.0
        pts = simplify_keep(pts, keep, tol)
        kept_pts += len(pts)
        ts = set()
        for (_, la1, lo1), (_, la2, lo2) in zip(pts, pts[1:]):
            steps = max(1, math.ceil(max(abs(la2 - la1), abs(lo2 - lo1)) * PER_DEG * 4))
            for k in range(steps + 1):
                ts.add(tile_of(la1 + (la2 - la1) * k / steps, lo1 + (lo2 - lo1) * k / steps))
        for k in ts:
            tl = tiles[k]
            for nid, lat, lon in pts:
                tl["n"][nid] = (round(lat * 1e6), round(lon * 1e6))
            tl["w"].append([wid, [p[0] for p in pts], tags, date])
            way_tiles[wid].add(k)
    for nid, (lat, lon, tags) in nodes.items():
        tl = tiles[tile_of(lat, lon)]
        tl["n"][nid] = (round(lat * 1e6), round(lon * 1e6))
        tl["t"][str(nid)] = tags
    for rid, tags, member_ids in rels:
        for k in {k for m in member_ids for k in way_tiles.get(m, ())}:
            tiles[k]["r"].append([rid, tags, member_ids])

    tdir = out / "t"
    tdir.mkdir(parents=True, exist_ok=True)
    for old in tdir.glob("*.json"):
        old.unlink()
    total = 0
    for k, tl in tiles.items():
        flat = []
        for nid, (la, lo) in tl["n"].items():
            flat += [nid, la, lo]
        doc = {"n": flat, "t": tl["t"], "w": tl["w"], "r": tl["r"]}
        p = tdir / f"{k}.json"
        p.write_text(json.dumps(doc, separators=(",", ":"), ensure_ascii=False))
        total += p.stat().st_size
    manifest = {
        "built": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
        "osm_timestamp": osm_ts or None, "newest_edit": newest or None,
        "source": "OpenStreetMap via Geofabrik extracts (NH, ME)", "license": "ODbL",
        "tile_deg": 1 / PER_DEG, "tiles": sorted(tiles),
        "ways": len(ways), "points": kept_pts,
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=1))
    log(f"Wrote {len(tiles)} tiles, {total / 1e6:.1f} MB raw ({kept_pts:,} points kept), OSM data as of {osm_ts or '?'}")


if __name__ == "__main__":
    main()

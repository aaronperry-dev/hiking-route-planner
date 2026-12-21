#!/usr/bin/env python3
"""Pull public agency trail/road GIS layers for NH + ME and write compact 0.25° tiles.

Output:
  data/gis/manifest.json             sources, counts, newest edit dates, tile list
  data/gis/tiles/<i>_<j>.json        features whose bbox touches tile (i=floor(lat*4), j=floor(lon*4))

Each feature: [src, props, coords] with coords = [[lon, lat], ...] (5 dp, Douglas-Peucker ~3 m).
Standard library only; every source is an ArcGIS REST layer queried with outSR=4326.
"""
import datetime as dt
import json
import math
import shutil
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "gis"
BBOX = (-72.60, 42.65, -66.85, 47.50)   # xmin, ymin, xmax, ymax  (NH + ME)
TILE = 4                                 # tiles per degree (0.25°)
UA = "hiking-route-planner/1.0 (+https://github.com/aaronperry-dev/hiking-route-planner)"


def log(*a):
    print(*a, flush=True)


SOURCES = [
    {
        "code": "fs", "name": "USFS National Forest System Trails",
        "url": "https://apps.fs.usda.gov/arcx/rest/services/EDW/EDW_TrailNFSPublish_01/MapServer/0",
        "fields": "objectid,trail_name,trail_no,trail_type,trail_class,managing_org,hiker_pedestrian_managed,hiker_pedestrian_accpt,hiker_pedestrian_restricted",
        "license": "Public domain (CC0)", "kind": "trail",
        "props": lambda a: {
            "n": a.get("trail_name") or "", "no": a.get("trail_no") or "",
            "c": a.get("trail_class") or "", "o": a.get("managing_org") or "",
            "foot": not (a.get("hiker_pedestrian_restricted") or "").strip()
                    and (a.get("trail_type") or "TERRA").upper().startswith("TERRA"),
        },
    },
    {
        "code": "fr", "name": "USFS National Forest System Roads",
        "url": "https://apps.fs.usda.gov/arcx/rest/services/EDW/EDW_RoadBasic_01/MapServer/0",
        "fields": "objectid,id,name,oper_maint_level,openforuseto,admin_org",
        "license": "Public domain (CC0)", "kind": "road",
        "props": lambda a: {
            "r": (str(a.get("id") or "").upper().lstrip("0")), "n": a.get("name") or "",
            "ml": a.get("oper_maint_level") or "", "use": a.get("openforuseto") or "",
        },
    },
    {
        "code": "us", "name": "USGS National Digital Trails",
        "url": "https://partnerships.nationalmap.gov/arcgis/rest/services/USGSTrails/MapServer/0",
        "fields": "objectid,name,namealternate,trailnumber,trailtype,hikerpedestrian,sourceoriginator,primarytrailmaintainer,sourceeditdate,loaddate",
        "license": "Public domain (USGS)", "kind": "trail",
        "props": lambda a: {
            "n": a.get("name") or "", "alt": a.get("namealternate") or "", "no": a.get("trailnumber") or "",
            "o": a.get("sourceoriginator") or a.get("primarytrailmaintainer") or "",
            "d": ms_date(a.get("sourceeditdate") or a.get("loaddate")),
            "foot": str(a.get("hikerpedestrian") or "Y").upper() not in ("N", "NO")
                    and "WATER" not in str(a.get("trailtype") or "").upper(),
        },
    },
    {
        "code": "nh", "name": "NH GRANIT Recreational Trails (NH Fish & Game)",
        "url": "https://nhgeodata.unh.edu/hosting/rest/services/Hosted/CSD_RecreationResources/FeatureServer/2",
        "fields": "objectid,trailname,alias1,trailsyste,maintained,hiking,ohrv,snowmachin,seasonal,source",
        "license": "Free, planning use only (NH GRANIT)", "kind": "trail",
        "props": lambda a: {
            "n": a.get("trailname") or "", "alt": a.get("alias1") or "", "sys": a.get("trailsyste") or "",
            "o": a.get("maintained") or "", "src": a.get("source") or "",
            "foot": str(a.get("hiking") or "").strip().lower() not in ("n", "no", "0"),
        },
    },
    {
        "code": "at", "name": "Appalachian Trail official centerline (NPS / ATC)",
        "url": "https://services1.arcgis.com/fBc8EJBxQRMcHlei/ArcGIS/rest/services/ANST_Centerline/FeatureServer/0",
        "fields": "*",
        "license": "NPS / ATC public data", "kind": "trail",
        "props": lambda a: {"n": "Appalachian Trail", "foot": True},
    },
]


def ms_date(v):
    try:
        return dt.datetime.fromtimestamp(int(v) / 1000, dt.timezone.utc).date().isoformat()
    except (TypeError, ValueError, OverflowError, OSError):
        return ""


def request(url, params, tries=5):
    data = urllib.parse.urlencode(params).encode()
    last = None
    for k in range(tries):
        try:
            req = urllib.request.Request(url, data=data, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=180) as r:
                j = json.load(r)
            if "error" in j:
                raise RuntimeError(j["error"])
            return j
        except Exception as e:  # noqa: BLE001
            last = e
            log(f"    retry {k + 1}: {str(e)[:160]}")
            time.sleep(5 * 2 ** k)
    raise RuntimeError(f"{url}: {last}")


def pull(src):
    base = src["url"] + "/query"
    geo = {"geometry": ",".join(map(str, BBOX)), "geometryType": "esriGeometryEnvelope",
           "inSR": 4326, "spatialRel": "esriSpatialRelIntersects", "where": "1=1", "f": "json"}
    ids = request(base, {**geo, "returnIdsOnly": "true"}).get("objectIds") or []
    ids.sort()
    log(f"  {src['code']}: {len(ids)} features")
    feats, newest = [], ""
    for i in range(0, len(ids), 200):
        chunk = ids[i:i + 200]
        j = request(base, {"objectIds": ",".join(map(str, chunk)), "outFields": src["fields"],
                           "outSR": 4326, "returnGeometry": "true", "geometryPrecision": 6, "f": "json"})
        for f in j.get("features", []):
            a = {k.lower(): v for k, v in (f.get("attributes") or {}).items()}
            props = {k: v for k, v in src["props"](a).items() if v not in ("", None)}
            if src["kind"] == "trail" and props.get("foot") is False:
                continue
            props.pop("foot", None)
            newest = max(newest, props.get("d", ""))
            for path in (f.get("geometry") or {}).get("paths", []):
                pts = simplify([(round(x, 5), round(y, 5)) for x, y in path], 3.0)
                if len(pts) >= 2:
                    feats.append([src["code"], props, pts])
        if i and i % 2000 == 0:
            log(f"    {i}/{len(ids)}")
    return feats, newest


def simplify(pts, tol_m):
    """Douglas–Peucker in local metres."""
    if len(pts) < 3:
        return pts
    lat0 = math.radians(pts[0][1])
    kx, ky = 111320 * math.cos(lat0), 110540
    xy = [(x * kx, y * ky) for x, y in pts]
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        (ax, ay), (bx, by) = xy[a], xy[b]
        dx, dy = bx - ax, by - ay
        L2 = dx * dx + dy * dy or 1e-9
        best, bi = -1.0, -1
        for i in range(a + 1, b):
            px, py = xy[i]
            t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / L2))
            d = math.hypot(px - ax - t * dx, py - ay - t * dy)
            if d > best:
                best, bi = d, i
        if best > tol_m:
            keep[bi] = True
            stack += [(a, bi), (bi, b)]
    return [list(p) for p, k in zip(pts, keep) if k]


def main():
    only = set(sys.argv[1:])
    tiles, manifest = {}, {"generated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
                           "tile_deg": 1 / TILE, "bbox": BBOX, "sources": {}}
    prev = {}
    mpath = OUT / "manifest.json"
    if mpath.exists():
        prev = json.loads(mpath.read_text()).get("sources", {})
    failed = []
    for src in SOURCES:
        if only and src["code"] not in only:
            continue
        log(f"Fetching {src['name']}…")
        try:
            feats, newest = pull(src)
        except Exception as e:  # noqa: BLE001
            log(f"  !! {src['code']} failed: {e}")
            failed.append(src["code"])
            continue
        manifest["sources"][src["code"]] = {
            "name": src["name"], "url": src["url"], "license": src["license"], "kind": src["kind"],
            "features": len(feats), "newest_edit": newest or None, "fetched": manifest["generated"],
        }
        for f in feats:
            xs = [p[0] for p in f[2]]
            ys = [p[1] for p in f[2]]
            for ti in range(math.floor(min(ys) * TILE), math.floor(max(ys) * TILE) + 1):
                for tj in range(math.floor(min(xs) * TILE), math.floor(max(xs) * TILE) + 1):
                    tiles.setdefault(f"{ti}_{tj}", []).append(f)
    if failed and not manifest["sources"]:
        raise SystemExit("Every source failed; keeping the previous tiles.")
    # keep previous tiles' features for sources that failed this run
    tdir = OUT / "tiles"
    if failed and tdir.exists():
        for p in tdir.glob("*.json"):
            for f in json.loads(p.read_text()):
                if f[0] in failed:
                    tiles.setdefault(p.stem, []).append(f)
        for code in failed:
            if code in prev:
                manifest["sources"][code] = {**prev[code], "stale": True}
    tmp = OUT / "tiles.new"
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    for k, fs in tiles.items():
        (tmp / f"{k}.json").write_text(json.dumps(fs, separators=(",", ":"), ensure_ascii=False))
    shutil.rmtree(tdir, ignore_errors=True)
    tmp.rename(tdir)
    manifest["tiles"] = sorted(tiles)
    mpath.write_text(json.dumps(manifest, indent=1))
    size = sum(p.stat().st_size for p in tdir.glob("*.json"))
    log(f"Wrote {len(tiles)} tiles ({size / 1e6:.1f} MB). Failed: {failed or 'none'}")


if __name__ == "__main__":
    main()

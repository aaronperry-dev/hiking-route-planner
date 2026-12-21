#!/usr/bin/env python3
"""Bushwhack-difficulty tiles for NH + ME from LANDFIRE 2024 (USGS, public domain).

Why these layers: dense spruce/fir is hard to push through because the canopy is thick AND the
branches reach the ground. LANDFIRE maps exactly that at 30 m from Landsat imagery + field plots:
  CBD  canopy bulk density  (kg/m³ × 100)   high in dense conifer, low in open hardwoods
  CBH  canopy base height   (m × 10)        low = branches near the ground
  EVC  existing veg. cover  (lifeform×100 + cover %: 1xx tree, 2xx shrub, 3xx herb; <100 non-veg)

Output: <out>/manifest.json and <out>/t/<i>_<j>.png — 8-bit grayscale, 250×250 px per 1/8° tile
(north-up, ~50 m pixels). Pixel value v: 0 = no data, 255 = water (impassable),
otherwise difficulty multiplier m = 1 + (v - 1) / 40   (v=1 → ×1.0 open … v=201 → ×6.0).
Requires: pip install numpy rasterio
"""
import datetime as dt
import io
import json
import math
import struct
import sys
import time
import urllib.parse
import urllib.request
import zlib
from pathlib import Path

import numpy as np

BASE = "https://lfps.usgs.gov/arcgis/rest/services/Landfire_LF2024/LF2024_{}_CONUS/ImageServer/exportImage"
PER_DEG = 8            # tile grid shared with OSM tiles
TILE_PX = 250          # pixels per tile edge
BLOCK = 4              # tiles per request edge (0.5° blocks)
UA = "hiking-route-planner/1.0 (+https://github.com/aaronperry-dev/hiking-route-planner)"


def log(*a):
    print(*a, flush=True)


def fetch_layer(layer, w, s, e, n, px):
    import rasterio
    q = {
        "bbox": f"{w},{s},{e},{n}", "bboxSR": 4326, "imageSR": 4326, "size": f"{px},{px}",
        "format": "tiff", "pixelType": "S16", "interpolation": "RSP_NearestNeighbor",
        "noData": -9999, "f": "image",
    }
    url = BASE.format(layer) + "?" + urllib.parse.urlencode(q)
    last = None
    for k in range(5):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=240) as r:
                data = r.read()
            with rasterio.MemoryFile(data) as mf, mf.open() as ds:
                arr = ds.read(1).astype(np.int32)
            if arr.shape != (px, px):
                raise RuntimeError(f"unexpected shape {arr.shape}")
            return arr
        except Exception as ex:  # noqa: BLE001
            last = ex
            log(f"    {layer} retry {k + 1}: {str(ex)[:140]}")
            time.sleep(10 * (k + 1))
    raise RuntimeError(f"{layer}: {last}")


def difficulty(evc, cbd, cbh):
    """Per-pixel bushwhack multiplier (1 = open hardwood/meadow)."""
    m = np.ones(evc.shape, dtype=np.float32)
    life = evc // 100
    cover = np.clip(evc % 100, 0, 100) / 100.0
    nodata = (evc < 0)
    water = (evc == 11)
    # trees: thick canopy (CBD) × low branches (CBH)
    dens = np.clip((cbd / 100.0 - 0.04) / 0.16, 0, 1)
    low = np.clip((3.0 - cbh / 10.0) / 2.5, 0, 1)
    low = np.where(cbh < 0, 0.5, low)
    dens = np.where(cbd < 0, 0.4, dens)
    tree = 1.0 + 2.6 * dens * (0.4 + 0.6 * low) + 0.6 * low * cover
    m = np.where(life == 1, tree, m)
    # shrubs: regenerating cuts, alder, krummholz-type scrub
    m = np.where(life == 2, 1.4 + 2.6 * cover, m)
    # herbaceous: meadows, alpine grass
    m = np.where(life == 3, 1.0 + 0.3 * cover, m)
    v = np.clip(np.round((m - 1.0) * 40) + 1, 1, 254).astype(np.uint8)
    v[nodata] = 0
    v[water] = 255
    return v


def png_gray(arr):
    h, w = arr.shape
    raw = b"".join(b"\x00" + arr[r].tobytes() for r in range(h))
    def chunk(t, d):
        c = struct.pack(">I", len(d)) + t + d
        return c + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def main():
    out = Path(sys.argv[1] if len(sys.argv) > 1 else "veg_tiles")
    osm_manifest = Path(sys.argv[2]) if len(sys.argv) > 2 else Path("osm_tiles/manifest.json")
    if osm_manifest.exists():
        wanted = set(json.loads(osm_manifest.read_text())["tiles"])
    else:   # NH + ME bounding box
        wanted = {f"{i}_{j}" for i in range(int(42.6 * PER_DEG), int(47.5 * PER_DEG) + 1)
                  for j in range(int(-72.6 * PER_DEG), int(-66.9 * PER_DEG) + 1)}
    blocks = sorted({(int(k.split("_")[0]) // BLOCK, int(k.split("_")[1]) // BLOCK) for k in wanted})
    log(f"{len(wanted)} tiles in {len(blocks)} blocks")
    tdir = out / "t"
    tdir.mkdir(parents=True, exist_ok=True)
    px = TILE_PX * BLOCK
    done = failed = 0
    for bi, bj in blocks:
        s, w = bi * BLOCK / PER_DEG, bj * BLOCK / PER_DEG
        n, e = s + BLOCK / PER_DEG, w + BLOCK / PER_DEG
        try:
            evc = fetch_layer("EVC", w, s, e, n, px)
            cbd = fetch_layer("CBD", w, s, e, n, px)
            cbh = fetch_layer("CBH", w, s, e, n, px)
        except Exception as ex:  # noqa: BLE001
            log(f"  block {bi},{bj} failed: {ex}")
            failed += 1
            continue
        v = difficulty(evc, cbd, cbh)          # row 0 = north
        for di in range(BLOCK):
            for dj in range(BLOCK):
                k = f"{bi * BLOCK + di}_{bj * BLOCK + dj}"
                if k not in wanted:
                    continue
                r0 = (BLOCK - 1 - di) * TILE_PX   # tile row di counts from the south
                tile = v[r0:r0 + TILE_PX, dj * TILE_PX:(dj + 1) * TILE_PX]
                if (tile == 0).all():
                    continue
                (tdir / f"{k}.png").write_bytes(png_gray(np.ascontiguousarray(tile)))
                done += 1
        log(f"  block {bi},{bj} ok ({done} tiles)")
    manifest = {
        "built": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
        "source": "LANDFIRE 2024 (LF2024) EVC, CBD, CBH — USGS/USFS, public domain",
        "tile_deg": 1 / PER_DEG, "tile_px": TILE_PX,
        "encoding": "v=0 nodata, 255 water, else multiplier = 1 + (v-1)/40",
        "tiles": sorted(p.stem for p in tdir.glob("*.png")), "failed_blocks": failed,
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=1))
    log(f"Wrote {len(manifest['tiles'])} vegetation tiles ({failed} blocks failed)")
    if not manifest["tiles"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()

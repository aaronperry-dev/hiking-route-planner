#!/usr/bin/env python3
"""Build data/peaks.json: every named peak in New Hampshire and Maine from OpenStreetMap.

Run by .github/workflows/build-peaks.yml (weekly + on demand). Standard library only.
Output rows: {"n": name, "lat": .., "lon": .., "e": elevation_m or null, "s": "NH"|"ME"}
"""
import json
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

ENDPOINTS = [
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]


def log(*a):
    print(*a, flush=True)
QUERY = """[out:json][timeout:180];
area["ISO3166-2"="US-{st}"]["admin_level"="4"]->.a;
node["natural"~"^(peak|volcano)$"]["name"](area.a);
out body;"""
OUT = Path(__file__).resolve().parent.parent / "data" / "peaks.json"


def overpass(query: str) -> dict:
    last = None
    data = urllib.parse.urlencode({"data": query}).encode()
    for attempt in range(4):
        for url in ENDPOINTS:
            host = urllib.parse.urlparse(url).netloc
            t0 = time.time()
            try:
                req = urllib.request.Request(url, data=data, headers={
                    "User-Agent": "summit-route-finder/1.1 (github.com/aaronperry-dev)",
                    "Accept": "application/json",
                })
                with urllib.request.urlopen(req, timeout=240) as r:
                    body = r.read()
                try:
                    j = json.loads(body)
                except ValueError:
                    # mirrors return HTML/XML error pages (rate limit, timeout) with HTTP 200
                    raise RuntimeError("non-JSON reply: " + body[:160].decode("utf-8", "replace").replace("\n", " "))
                if j.get("remark") and not j.get("elements"):
                    raise RuntimeError(f"server remark: {j['remark'][:160]}")
                log(f"  {host}: OK in {time.time() - t0:.0f}s ({len(j.get('elements', []))} elements)")
                return j
            except Exception as e:  # noqa: BLE001
                last = e
                log(f"  {host} failed after {time.time() - t0:.0f}s: {e}")
        wait = 30 * (attempt + 1)
        log(f"  all mirrors failed (round {attempt + 1}); waiting {wait}s")
        time.sleep(wait)
    raise RuntimeError(f"All Overpass endpoints failed: {last}")


def parse_ele(v):
    if not v:
        return None
    m = re.search(r"-?\d+(?:[.,]\d+)?", str(v))
    if not m:
        return None
    x = float(m.group(0).replace(",", "."))
    if re.search(r"ft|'", str(v)):
        x *= 0.3048
    return round(x, 1)


def main():
    peaks, seen = [], set()
    for st in ("NH", "ME"):
        log(f"Fetching {st} peaks…")
        j = overpass(QUERY.format(st=st))
        for el in j.get("elements", []):
            key = (el["id"],)
            if key in seen:
                continue
            seen.add(key)
            t = el.get("tags", {})
            peaks.append({
                "n": t["name"],
                "lat": round(el["lat"], 6),
                "lon": round(el["lon"], 6),
                "e": parse_ele(t.get("ele")),
                "s": st,
            })
        log(f"  {st}: {sum(1 for p in peaks if p['s'] == st)} peaks")
    peaks.sort(key=lambda p: (-(p["e"] or 0), p["n"]))
    if len(peaks) < 500:
        raise SystemExit(f"Only {len(peaks)} peaks returned — refusing to overwrite the index.")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(peaks, separators=(",", ":"), ensure_ascii=False))
    log(f"Wrote {len(peaks)} peaks to {OUT}")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Build data/road_status.json from the official WMNF "Forest Roads Status" table.

Source: https://www.fs.usda.gov/r09/whitemountain/alerts/forest-roads-status
(U.S. government work, public domain). Merges data/road_overrides.json (your own
entries for roads WMNF doesn't list). Standard library only.

TrailsNH (trailsnh.com) is NOT scraped: its road data is © TrailsNH under
CC-BY-NC-ND 4.0 and its AI/usage policy forbids bulk copying or derived datasets.
We only build per-road deep links to its pages, which the viewer shows next to
every gated road.
"""
import datetime as dt
import html
import json
import re
import sys
import time
import urllib.request
from html.parser import HTMLParser
from pathlib import Path

URL = "https://www.fs.usda.gov/r09/whitemountain/alerts/forest-roads-status"
ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "road_status.json"
OVERRIDES = ROOT / "data" / "road_overrides.json"
UA = "hiking-route-planner/1.0 (+https://github.com/aaronperry-dev/hiking-route-planner)"

# TrailsNH page ids for roads that don't use an FR number in TrailsNH URLs.
# (These are only links to their pages — no TrailsNH data is copied.)
TRAILSNH_IDS = {
    "jefferson notch": "19",
    "evans notch": "Rte-113",
    "cathedral ledge": "57",
    "pond of safety": "51",
    "nash stream": "53",
    "baxter state park tote": "63",
}

ABBR = [(r"\brd\b", "road"), (r"\bmtn\b", "mountain"), (r"\bmt\b", "mount"), (r"\bst\b", "street"),
        (r"\bfr\b", ""), (r"\bloop\b", "loop"), (r"\brte\b", "route")]


def log(*a):
    print(*a, flush=True)


def norm(s: str) -> str:
    s = html.unescape(s or "").lower().replace("’", "'")
    s = re.sub(r"[^a-z0-9' ]+", " ", s)
    for a, b in ABBR:
        s = re.sub(a, b, s)
    return re.sub(r"\s+", " ", s).strip()


def name_keys(name: str) -> list:
    """'Dolly Copp (Pinkham B) Rd' -> ['dolly copp road', 'pinkham b road', ...]"""
    keys = set()
    base = re.sub(r"\(.*?\)", " ", name)
    keys.add(norm(base))
    for inner in re.findall(r"\((.*?)\)", name):
        for part in inner.split(","):
            k = norm(part)
            if len(k) > 3 and k not in ("maine", "nh", "new hampshire"):
                if not k.endswith(("road", "loop", "notch")):
                    k += " road"
                keys.add(k)
    # "Slippery Brook Rd to Mtn Pond" -> "slippery brook road"
    for k in list(keys):
        m = re.match(r"(.+? road)\b", k)
        if m:
            keys.add(m.group(1))
    # also without trailing "road" so "Zealand" matches "Zealand Road"
    for k in list(keys):
        if k.endswith(" road"):
            keys.add(k[:-5])
    # generic numbered-route keys would match open state highways elsewhere
    return sorted(k for k in keys if len(k) >= 4 and not re.match(r"^(route|state route|us|nh|me) \d+$", k))


def fr_ids(cell: str) -> list:
    return [x.upper().lstrip("0") or "0" for x in re.findall(r"[A-Za-z]{0,2}\d+[A-Za-z]?", cell or "")]


def parse_date(s: str):
    m = re.search(r"(\d{1,2})\s*/\s*(\d{1,2})\s*/?\s*(\d{4})", s or "")
    if not m:
        return None
    mo, d, y = map(int, m.groups())
    try:
        return dt.date(y, mo, d).isoformat()
    except ValueError:
        return None


class Tables(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tables, self._t, self._r, self._c = [], None, None, None
        self.page_updated = None
        self._text = []

    def handle_starttag(self, tag, attrs):
        if tag == "table":
            self._t = []
        elif tag == "tr" and self._t is not None:
            self._r = []
        elif tag in ("td", "th") and self._r is not None:
            self._c = []
        elif tag == "br" and self._c is not None:
            self._c.append(" ")

    def handle_endtag(self, tag):
        if tag in ("td", "th") and self._c is not None:
            self._r.append(re.sub(r"\s+", " ", "".join(self._c)).strip())
            self._c = None
        elif tag == "tr" and self._r is not None:
            if self._r:
                self._t.append(self._r)
            self._r = None
        elif tag == "table" and self._t is not None:
            self.tables.append(self._t)
            self._t = None

    def handle_data(self, data):
        if self._c is not None:
            self._c.append(data)
        self._text.append(data)


def fetch(url: str) -> str:
    last = None
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html"})
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.read().decode("utf-8", "replace")
        except Exception as e:  # noqa: BLE001
            last = e
            log(f"  fetch failed ({e}); retrying")
            time.sleep(15 * (attempt + 1))
    raise RuntimeError(f"Could not fetch {url}: {last}")


def parse(page: str) -> dict:
    p = Tables()
    p.feed(page)
    table = None
    for t in p.tables:
        head = [c.lower() for c in t[0]]
        if any("road name" in h for h in head) and any("status" in h for h in head):
            table = t
            break
    if not table:
        raise SystemExit("Roads Report table not found — page layout changed?")
    head = [c.lower() for c in table[0]]
    col = lambda *names: next((i for i, h in enumerate(head) if any(n in h for n in names)), None)
    ci = {"name": col("road name"), "fr": col("forest road", "number"), "status": col("status"),
          "date": col("updated", "date"), "district": col("district"), "notes": col("notes")}
    roads = []
    for row in table[1:]:
        get = lambda k: row[ci[k]] if ci[k] is not None and ci[k] < len(row) else ""
        name = get("name")
        if not name:
            continue
        st = get("status").lower()
        status = "closed" if "close" in st else "open" if "open" in st else "unknown"
        frs = fr_ids(get("fr"))
        keys = name_keys(name)
        link = None
        if frs:
            link = f"https://trailsnh.com/roads/status/FR-{frs[0]}/road"
        else:
            for k, v in TRAILSNH_IDS.items():
                if any(k in key for key in keys):
                    link = f"https://trailsnh.com/roads/status/{v}/road"
        roads.append({
            "name": name, "fr": frs, "keys": keys, "status": status,
            "updated": parse_date(get("date")), "district": get("district"),
            "notes": get("notes"), "source": "WMNF", "trailsnh": link or "https://trailsnh.com/roads/",
        })
    text = " ".join(p._text)
    m = re.search(r"Last updated\s+([A-Z][a-z]+ \d{1,2}, \d{4})", text)
    page_updated = None
    if m:
        try:
            page_updated = dt.datetime.strptime(m.group(1), "%B %d, %Y").date().isoformat()
        except ValueError:
            pass
    return {"roads": roads, "page_updated": page_updated}


def merge_overrides(roads: list) -> list:
    if not OVERRIDES.exists():
        return roads
    try:
        extra = json.loads(OVERRIDES.read_text()).get("roads", [])
    except ValueError as e:
        log(f"  road_overrides.json is not valid JSON ({e}); ignoring it")
        return roads
    for o in extra:
        o = dict(o)
        if "example" in o.get("name", "").lower():
            continue
        o.setdefault("source", "manual")
        o["fr"] = [x.upper().lstrip("0") for x in o.get("fr", [])]
        o.setdefault("keys", name_keys(o.get("name", "")))
        o.setdefault("trailsnh", "https://trailsnh.com/roads/")
        # replace a WMNF row for the same road if the override is newer or forced
        hit = next((r for r in roads if set(r["fr"]) & set(o["fr"]) or set(r["keys"]) & set(o["keys"])), None)
        if hit:
            if o.get("force") or (o.get("updated") or "") > (hit.get("updated") or ""):
                roads[roads.index(hit)] = {**hit, **o}
        else:
            roads.append(o)
    return roads


def main():
    page = fetch(URL) if len(sys.argv) < 2 else Path(sys.argv[1]).read_text()
    data = parse(page)
    roads = merge_overrides(data["roads"])
    if len(data["roads"]) < 10:
        raise SystemExit(f"Only {len(data['roads'])} roads parsed — refusing to overwrite.")
    out = {
        "generated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
        "source": {"name": "White Mountain National Forest — Forest Roads Status", "url": URL,
                   "page_updated": data["page_updated"], "license": "U.S. Government work (public domain)"},
        "crowd_source": {"name": "TrailsNH Forest Roads and Gates", "url": "https://trailsnh.com/roads/",
                         "note": "Linked per road; data not copied (© TrailsNH, CC-BY-NC-ND 4.0)."},
        "roads": roads,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    if OUT.exists():
        try:
            old = json.loads(OUT.read_text())
            if old.get("roads") == roads and old.get("source", {}).get("page_updated") == data["page_updated"]:
                log("No change in road status; leaving file untouched (no commit).")
                return
        except ValueError:
            pass
    OUT.write_text(json.dumps(out, indent=1, ensure_ascii=False))
    closed = sum(r["status"] == "closed" for r in roads)
    log(f"Wrote {len(roads)} roads ({closed} closed), WMNF page updated {data['page_updated']}")


if __name__ == "__main__":
    main()

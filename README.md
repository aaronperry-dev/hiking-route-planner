# Summit Route Finder: NH & ME

A GitHub Pages viewer that plans **up-and-back hiking routes** to any summit in New Hampshire and Maine. You type a mountain, and the page finds the best ways from the surrounding trailheads to the top and back. It can route on maintained trails, herd paths, **abandoned and disused trails**, woods roads and, if you allow it, **bushwhacks straight through the terrain**.

Everything runs in the browser. There's no server and no API keys. A weekly GitHub Action only rebuilds the peak search index.

## What it does

1. **Pick a mountain.** Search the peak index (every named `natural=peak` in NH + ME), or tap the map and choose *Use as summit*. You can also tap *Start from here* to force a start point, such as a pull-off you know.
2. **Download data for a box around the summit** (3–15 km radius):
   * **OpenStreetMap via Overpass:** all `highway=*` ways, plus lifecycle-tagged ways (`abandoned:highway`, `disused:highway`, `was:highway`, `razed:highway`), trailheads, parking, peaks, water, wetlands and cliffs.
   * **Elevation:** AWS Terrain Tiles (Terrarium PNG, zoom 13 ≈ 14 m/pixel, built from USGS 3DEP in the US).
3. **Build a graph.** Each OSM way segment becomes an edge. Climb and descent are stored per direction and sampled every ~30 m along the segment, so going up a trail and coming down it cost different amounts.
4. **Bushwhack grid (optional).** A regular lattice (default 60 m) is laid over the DEM with 8-way moves. Water and cliffs block cells, wetlands cost 2.5×, and moves steeper than the max-slope setting are not allowed. Every trail and road node links to its grid cell, so routes can leave a trail, cut across terrain and join another trail.
5. **Route with Dijkstra.** It runs twice from the summit: once in reverse, giving the cost from *every* start to the top, and once forward, giving the cost from the top to every start. That ranks every trailhead at once.

### Path classes

| Class | How it's found in OSM | Default penalty |
|---|---|---|
| Maintained trail | `highway=path/footway/steps/bridleway` | ×1 |
| Herd path / informal | `informal=yes` or `trail_visibility=bad/horrible/no` | ×1.15 |
| Abandoned / disused | `abandoned:highway`, `disused:highway`, `was:highway`, `razed:highway`, `abandoned=yes`, `highway=abandoned` | ×1.6 |
| Woods road / track | `highway=track` | ×1.05 |
| Road walk | public road classes | ×1.3 |
| Bushwhack | DEM grid | ×3 |
| Summit spur | Short (≤ 250 m) link from the mapped summit to the nearest trail(s) | ×1.5 |

Penalties multiply the *distance* part of the cost, so the router only uses a rough path type when it saves enough effort. Set a slider to 1 to treat that type like a normal trail. Ways tagged `access=no/private` or `foot=no/private` are always left out.

### Optimization goals

* **Fastest (AMC book time):** 30 min per mile + 30 min per 1,000 ft of climb
* **Shortest distance**
* **Least elevation gain:** total climb, with distance as a tiebreaker (1 m of climb counts like 50 m of walking)
* **Least steep:** distance × (1 + (grade / 12%)²), counting both up and down
* **Balanced:** book time with a gentler steepness penalty

### Route shapes

* **Best way up & down:** the best ascent and the best descent for each trailhead. They may be the same trail.
* **Loop:** after finding the ascent, the descent is re-routed with every ascent edge, and every off-trail cell within ~150 m of the ascent, penalized by the *loop reuse penalty*. This stops the router from simply bushwhacking alongside the trail it came up. Loops that still overlap more than 80% are labelled "same way down".
* **Traverse (car spot):** different start and end trailheads, at least 1.5 km apart.

### Start points

Start points come from tagged trailheads, parking lots (snapped to the nearest trail or road within 200 m), and every place a trail meets a road or woods road. With bushwhacking on, roadside points are also tried, but they only show up when they actually start a bushwhack.

### Output

Each option shows distance, gain, AMC book time (off-trail and abandoned sections are slowed by realistic pace factors), and the steepest grade over any stretch of ≥ 400 m. You also get a bar of path types, an elevation profile you can hover or touch (it moves a marker on the map), a cue sheet for each leg with gain and loss, and a GPX download.

The URL hash stores the peak and settings, so a link reopens the same setup.


## Gate status and agency trail data (v2)

The page now combines four kinds of data. All of them are public, and a GitHub Action refreshes them on a schedule.

| Data | Source | Refresh | Used for |
|---|---|---|---|
| Forest road gates | [WMNF Forest Roads Status](https://www.fs.usda.gov/r09/whitemountain/alerts/forest-roads-status), public domain | every 6 h (commits only when something changed) | closed roads can be walked but not driven; trailheads behind a gate are dropped; the gate becomes a start point |
| Your own gates | `data/road_overrides.json` | on each run | state, town or private gates that WMNF doesn't list |
| USFS NFS Trails + Roads | USFS EDW ArcGIS services (CC0) | weekly | official trail names, FR-number road matching |
| USGS National Digital Trails | partnerships.nationalmap.gov (multi-agency) | weekly | coverage across NH and ME, especially Maine |
| NH GRANIT Recreational Trails | NH Fish & Game via nhgeodata.unh.edu | weekly | NH trails missing from OSM |
| Appalachian Trail centerline | NPS / ATC | weekly | official AT alignment |

**Crowd road reports (TrailsNH).** TrailsNH's road data is © TrailsNH (CC-BY-NC-ND 4.0), and its usage policy forbids bulk copying or derived datasets. So it is **linked, not copied**: every gated road on a route links to its TrailsNH page for the latest hiker reports. If the site owner gives permission, a feed could be added to `build_road_status.py`.

**Gaia GPS.** There is no public API, and its terms don't allow extracting its data. Its trail layers are built on the same public sources used here. GPX exports import into Gaia.

### How the data is merged (`js/conflate.js`)

* **Matching.** OSM trails are compared with agency lines by sampling every 20 m. A trail counts as matched when at least half its samples lie within 25 m of an agency line. A matched trail gets an official badge in the directions. On National Forest trails the USFS name wins; any other name is shown as "also mapped as …".
* **Missing trails.** Any stretch of agency trail of 120 m or more with no OSM trail within 25 m is added as an **agency-mapped trail** (teal, ×1.3 penalty by default, and can be switched off). Its ends snap to the nearest OSM node within 40 m. Sources are checked in priority order (USFS → AT → GRANIT → USGS), so the same trail isn't added twice.
* **Gated roads.** Roads match a WMNF entry three ways: by an OSM `ref` such as `FR 16`, by lying on the USFS road with that FR number, or by name. A name match counts only inside the WMNF area, and only if that FR number exists nearby.
* **Car reachability.** The router floods outward over open roads, starting from major highways and from roads at the edge of the search area. Starts that a car can't reach are dropped.
* **Gated roads selector:** *Current (WMNF)*, *Assume all gates open* (summer planning) or *Assume listed roads closed* (winter planning).

### Running it

**Actions → Update road status and trail GIS → Run workflow.** Keep "rebuild GIS" checked the first time. The trail layers take about 10–20 minutes. After that the job runs on schedule. Its commits also redeploy Pages.

Data files: `data/road_status.json`, `data/road_overrides.json`, `data/gis/manifest.json`, `data/gis/tiles/*.json`. Feature order is stable, so a week with no changes produces no new commit.

## Deploy

1. Create a repo, for example `summit-route-finder`, and push these files.
2. **Settings → Pages:** deploy from branch `main`, folder `/` (root).
3. **Actions → Build peak index → Run workflow** once to fill `data/peaks.json` (~5–10k peaks). After that it refreshes every Monday. Until it has run, search falls back to a live Overpass query.

## Files

```
index.html                 page shell
css/style.css              layout (desktop side panel, mobile stacked), light/dark
js/app.js                  UI, map, results, profile, GPX
js/overpass.js             Overpass queries (3 mirrors)
js/elevation.js            Terrarium DEM tiles + bilinear sampling
js/graph.js                OSM → graph; path classes; trailheads; summit snapping
js/bushwhack.js            off-trail DEM grid with water/cliff/wetland rasterising
js/router.js               Dijkstra, objectives, loop/traverse logic, stats, cue sheet
js/profile.js / js/gpx.js  elevation profile canvas, GPX export
scripts/build_peaks.py     builds data/peaks.json (stdlib only)
.github/workflows/build-peaks.yml
test/test_router.mjs       synthetic-mountain tests:  node test/test_router.mjs
```

## Limitations and ideas

* **The data is only as good as OSM.** Many old White Mountain trails, such as logging-railroad grades and pre-1950 paths, aren't mapped. Good next sources: USFS *National Forest System Trails* (EDW), NH GRANIT trails, MATC/Maine data, and digitized USGS historical topos. You could add them in `buildGraph` as extra ways with `cls = CLS.ABANDONED`.
* Bushwhack cost is based on terrain only. It doesn't know about vegetation density (krummholz, blowdown, spruce thickets). A land-cover layer such as NLCD canopy would be the natural upgrade for `grid.mult`.
* Big lakes made of OSM multipolygon pieces are blocked at their shoreline but not filled. Routes can't enter them, so this doesn't matter in practice.
* There's no winter mode. Snowshoe and ski-route logic, and closed seasonal roads such as the Kancamagus side roads and Tripoli Road, are left to the user.

---

**This is a planning aid, not a navigation tool.** Abandoned trails and bushwhacks may be overgrown, on private land, or closed. Avoid off-trail travel in the alpine zone.

Data compiled and map created by Aaron Perry ([aaronperry-dev.github.io](https://aaronperry-dev.github.io)). Trail data © OpenStreetMap contributors (ODbL).

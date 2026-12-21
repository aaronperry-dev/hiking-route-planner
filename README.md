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

**Actions → Build data and deploy site → Run workflow.** The trail layers take about 10–20 minutes. After that the job runs on schedule. Its commits also redeploy Pages.

Data files: `data/road_status.json`, `data/road_overrides.json`, `data/gis/manifest.json`, `data/gis/tiles/*.json`. Feature order is stable, so a week with no changes produces no new commit.




## Vegetation-aware bushwhacking (v5)

Off-trail routing now accounts for how hard the woods are to push through, as well as terrain.

**Data:** LANDFIRE 2024, a joint USGS/USFS product (public domain, 30 m, mapped from Landsat imagery and field plots). `scripts/build_vegetation.py` combines three layers:

| Layer | Meaning |
|---|---|
| **CBD**, canopy bulk density | high in dense spruce-fir, low in open hardwoods |
| **CBH**, canopy base height | low means branches reach the ground, the classic "spruce trap" |
| **EVC**, existing vegetation cover | tree, shrub or herb lifeform, plus percent cover |

They become a difficulty multiplier stored in 1/8° PNG tiles (`data/veg/t/*.png`, about 50 m pixels). The values run from roughly ×1.0 for open hardwoods or meadow, through ×2–3 for mixed or thick growth and ×3.5 for a dense regenerating cut, up to ×4 or more for dense low-branched spruce-fir. Open water is impassable. In the browser, thick growth above about 4,400 ft gets a further ×1.6 for krummholz.

A satellite image's "dark green" pixels mix up conifers with shadow and wet ground, and summer leaf-on imagery hides the understory. LANDFIRE solves this by modelling canopy density and branch height directly from imagery plus field plots, which is why it's used here.

**Routing:** each off-trail step costs distance × vegetation × slope factor, where the slope factor is 1 + (grade / 35%)², on top of the chosen objective. Bushwhacks therefore prefer open hardwood corridors and gentler lines. They take a detour only when it is worth it; in the test, avoiding a spruce wall cost 10% more distance. Book time slows with vegetation, up to 2.5× the normal off-trail pace.

**UI:**
* "…steer around thick spruce-fir, scrub & krummholz" under the Bushwhack option
* a color overlay in Layers called **Bushwhack difficulty**: green open, yellow moderate, orange thick, red very thick
* the vegetation mix of each route's bushwhack, and a vegetation note on every bushwhack step in the directions

The workflow builds the tiles once and caches them, because LANDFIRE updates yearly. The first build takes about 30–90 min. Rebuild it with *Force rebuild*.

## Speed: pre-built trail data (v4)

Earlier versions sent one large live query to the public Overpass server on every search: every road and path in a 16×16 km box, tens of MB of JSON. That took 10–60+ seconds, and longer when the server was busy or a mirror failed.

Now:

1. **Daily pre-built tiles.** `scripts/build_osm_tiles.py` runs in Actions. It reads the Geofabrik OpenStreetMap extracts for NH and ME and keeps only what the router uses: trails, roads, abandoned and disused ways, parking, trailheads, peaks, water, wetlands and cliffs. It drops sidewalks and driveways. Roads are simplified to within 5 m and trails to within 1.5 m, with every junction kept. The result is 1/8° tiles (`data/osm/t/*.json`). A search loads the 4–9 tiles around the peak from your own site, gzip-served by GitHub Pages.
2. **Prefetch.** Downloads (trail tiles, terrain, agency GIS, gate status) start the moment a peak is picked, so they're usually finished before you tap **Find routes**. The status line reports how long the map data took, whether it came from pre-built tiles or live, and how long routing took.
3. **Live fallback.** Peaks outside NH/ME tile coverage, or the *Live OpenStreetMap* option under Advanced, still use Overpass. Use the live option to include edits made since last night's build.

### Deployment (single workflow)

`.github/workflows/site.yml` builds all the data and **publishes the site itself**. The OSM tiles are kept in the Actions cache and are never committed, so the repo stays small. Set **Settings → Pages → Source: GitHub Actions**.

| When | What |
|---|---|
| every 6 h | WMNF gate status (committed only when it changes) |
| first run each day | OSM tiles rebuilt from Geofabrik (about 10–15 min); other runs reuse the cached tiles |
| weekly, or if missing | peak index, agency trail GIS |
| every run, and every push to `main` | deploy to Pages |

**Run workflow** with "Force rebuild" checked rebuilds everything.

## Parking: where you actually leave the car (v3)

Every start is a place a car can reach and park. Parking ease is weighed against the hike itself.

**Start types**, best first: mapped **parking lot** (85) › **trailhead** (72) › **pull-off** (`parking=layby/street_side`, or ≤4 spaces) (66) › **at a closed gate** (60) › **roadside at a trail crossing** (52) › **end of drivable road** (45) › **roadside shoulder** (42, for bushwhacks).

**Ease score adjustments** (0–100, shown as Easy / Good / Fair / Tough):

| Factor | Effect |
|---|---|
| Fee / pass required | −8 |
| Free | +2 |
| Capacity under 5 spaces | −10 |
| Capacity 20+ spaces | +5 |
| Restricted access (customers, permit) | −20 |
| Winter, lot not plowed (`winter_service=no`) | −25 |
| Winter, lot plowed | +8 |
| Shoulder on a busier road | −15 |
| Unpaved drive to reach the spot | −8 per mile, up to −20 |

Winter scoring applies with the winter gate setting, or with current status from Dec through Apr.

**Your vehicle.** Car, AWD/SUV or high-clearance 4×4. This decides which roads count as drivable, using OSM `tracktype`, `smoothness`, `4wd_only` and `motor_vehicle`. Untagged woods roads are treated as AWD-only. Lots past a road your vehicle can't handle aren't offered. Instead the last drivable spot is, and it says "road continues but needs a 4×4 — park here".

**Where you'll park.**
* *Smart* (default): lots and trailheads, plus roadside shoulders when bushwhacking.
* *Lots & trailheads only.*
* *+ pull-offs, gates and trail crossings.*
* *+ any legal road shoulder.*

Shoulders are never used on trunk or primary roads, bridges, tunnels, or roads tagged no-parking. A crossing within 300 m of a lot folds into that lot.

**"Easier parking is worth ___ mi."** A start scoring 0 costs as much as walking that many extra miles on a flat trail. A start scoring 100 costs nothing extra. Set it to 0 to ignore parking.

**Each route shows:**
* the parking type and ease score, with facts (fee, spaces, miles of dirt road, plowing, "verify shoulder parking is legal")
* the walk from the car to the trail
* a Google Maps **Driving directions** link

**Parking on the map.** P markers are colored by ease. Tap one for details and **Route from this spot**.

Each lot is a node in the graph, joined to the nearest drivable road and to a trail within 200 m, so the walk from the car is part of the route. A Dijkstra pass over drivable roads records both whether the car can get there and how many miles of unpaved road that takes.

## Deploy

1. Create a repo, for example `summit-route-finder`, and push these files.
2. **Settings → Pages → Source: GitHub Actions.**
3. **Actions → Build data and deploy site → Run workflow** with *Force rebuild* checked. The first run builds everything (about 20–30 min). After that it runs on its own schedule.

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

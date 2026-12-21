# Implementation checklist: the Vantage simulation

The working record for the directive that made the satellite management simulation the
centre of the site. Each item says what was built, where it lives, and how it was checked.
Open items are at the end. Keep this file current when the simulation changes.

Last full verification: 2026-12-19. `node --test tests/*.test.mjs`: 25 of 25 pass.
`node tests/acceptance.cjs`: 18 of 18 checks pass (the 15 acceptance points plus three
supporting checks).

## 0. Real data and redesign: audit and phased plan (2026-12-20)

The second directive: real satellites at their real positions, real space weather, the
visitor's own telemetry, and a redesign for clarity. Everything in sections 1 to 10 keeps
working; this section is the plan and the record for the new work.

### Audit: what exists

| Area | State before this work | Consequence |
|---|---|---|
| `sim/` | Deterministic, seeded, tested engine. Circular orbits with J2, a low-precision Sun, a parametric radiation field driven by a scripted `sw` state (`spe`, `saaScale`). | Reused as is. The radiation model can be fed live inputs through the same `sw` state without touching the physics. |
| `mission-control/` | Guided scenario and sandbox, one globe (three.js, 24 points), a left column of forms and a right column of tabs. Text down to 11px. No mode for real data. | Rebuilt around a mode bar and one focused side panel; IDs the acceptance test relies on are kept. |
| `visualization/` | Orbit map on a seeded synthetic catalog, labelled "Synthetic catalog". | Left as the synthetic map; Live sky is the real one. |
| Data | `data/` holds only simulated corpus files. No network fetches of real data anywhere. | New `data/live/` snapshot, written only by the pipeline. |
| Tests | 32 engine tests, 18 acceptance checks. | Kept; new tests added beside them. |
| Fonts, tokens | Geist, Geist Mono, dark tone in `styles/tokens.css`. | Kept. A small Mission Control token layer is added on top, never replacing the brand tokens. |

### Architecture

```
GitHub Actions (cron)                    the browser (static site, no keys)
  tools/fetch-live.mjs                     mission-control/  modes: Live sky, Guided,
    CelesTrak GP (OMM JSON)  --+                                    Sandbox, Replay
    NOAA SWPC JSON feeds      --+--> validate (sky/schema.js)        |
                                 |    -> data/live/*.json (commit)   +-- sky/worker.js  SGP4 for N objects,
                                 +--> on failure: keep last good      |                  posts Float32Arrays
                                                                      +-- sky/*.js       passes, footprints, Sun,
                                                                      |                  eclipse, space weather,
                                                                      |                  element age and accuracy
                                                                      +-- sim/           radiation model fed live
                                                                      +-- replay/        importer and replay
```

- `sky/`: real-data modules, plain ES modules that run in the browser and in Node, like
  `sim/`. `sky/vendor/satellite.js/` is satellite.js 7.2.0 (MIT), vendored unchanged from
  the npm tarball, without its WebAssembly build. Nothing in `sky/` uses `Math.random()`.
- `data/live/`: `manifest.json` (schema version, source, fetch time, element epoch range,
  status of each part) plus one file per part. The site reads only these files, from its
  own origin: no CORS, no rate limits, no keys in the browser.
- Propagation runs in a Web Worker. The main thread draws positions with one instanced
  draw call and extrapolates between worker frames with a second-order step, so the frame
  rate does not depend on the catalog size. Quality (pixel ratio, track density, label
  count) adapts to the measured frame time.
- Provenance is a property of every displayed value: `live` (fetched data, shown with its
  source and time), `model` (computed from live inputs: SGP4 positions, passes, eclipse,
  the radiation model), `simulated` (the engine), `imported` (the visitor's own file).
  One component renders the badge; a legend explains all four.

### Data sources and terms

| Source | What | Terms, as recorded for this site |
|---|---|---|
| CelesTrak GP data, `celestrak.org/NORAD/elements/gp.php`, `FORMAT=json` (OMM) | Mean orbital elements for the active catalog and the groups below. | Free public data, redistributed by CelesTrak from the US Space Force catalog. CelesTrak asks automated clients to fetch each set at most once per update (about every two hours) and to avoid repeated identical requests; it blocks clients that ignore this. The pipeline runs every four hours, makes four requests per run (active, stations, weather, resource), and derives Starlink, OneWeb and Iridium from the active set by name. Credited on every page that shows positions. |
| NOAA SWPC JSON, `services.swpc.noaa.gov` | GOES integral proton flux, planetary Kp, solar wind plasma and field, active alerts. | US Government work, public domain; NOAA asks for credit to NOAA SWPC. Five requests per run. |
| Space-Track | Not used. | Its user agreement restricts redistribution of its data to third parties, which a public static site would do. CelesTrak's redistribution is the route this site takes. If it is ever added, credentials live only in Actions secrets. |
| satellite.js 7.2.0 | SGP4/SDP4 in JavaScript (vendored). | MIT. Licence file kept beside the code. |
| Vallado reference vectors (`SGP4-VER.TLE`, `tcppver.out`) | Test fixtures for SGP4. | Companion files of Vallado et al., "Revisiting Spacetrack Report #3" (AIAA 2006-6753), as shipped in python-sgp4 2.24 (MIT). |

### What is real, what is a model, what is simulated

- Real (Live data): element sets and their epochs; GOES proton flux, Kp, solar wind and
  alerts with their time tags.
- Model (computed from live inputs): SGP4 positions, ground tracks, footprints, passes,
  the Sun position and eclipse, geomagnetic latitude, L-shell, and the radiation flux
  index at each satellite. The radiation index is the parametric model of
  `sim/environment.js` fed with live proton flux and Kp. It is not a measurement and is
  labelled so.
- Simulated: every satellite's onboard computing telemetry (processor temperature,
  workloads, errors) unless the visitor imports their own. Real operators do not publish
  it, and Vantage is not connected to any real satellite or operator. The site says so.

### Position accuracy, stated

- The SGP4 implementation is checked against Vallado's published vectors (tolerance below,
  measured in the tests).
- The browser pipeline (OMM to satrec, worker, TEME to Earth-fixed, latitude and longitude)
  is checked against an independent SGP4 implementation, python-sgp4 2.24, recorded as a
  fixture for objects in the snapshot.
- SGP4 itself is not exact: mean elements fitted to tracking carry roughly 1 km of error at
  epoch for low Earth orbit, growing by roughly 1 to 3 km per day of element age, more for
  low perigees and after manoeuvres. The site shows each object's element age and an
  estimated error, `1 km + 2 km per day`, labelled as an order-of-magnitude estimate. Elements
  older than 3 days are flagged stale; a snapshot older than 12 hours raises a banner.

### Risks

| Risk | Mitigation |
|---|---|
| Repository growth: a committed catalog of about 12,000 objects changes on every fetch. | Compact columnar format at the precision of the source; Starlink and the rest of active LEO refreshed every 12 hours, the small groups and space weather every 4; a commit only when something changed. Estimated growth is a few hundred MB a year. The documented alternative is to deploy Pages from Actions with the snapshot as a build artifact and no commits; that needs a settings change by the owner. |
| CelesTrak or NOAA down, slow, or changing a format. | Each part is validated before it replaces the last good copy; a failed part keeps the previous file and the manifest records the failure. Parsers accept both NOAA layouts (header row arrays and object arrays). |
| Thousands of objects on slow machines. | Worker propagation, instanced points, adaptive pixel ratio and track density, a reduced-motion setting. |
| Cross-engine floating point (section 10). | SGP4 tolerances are in metres, far above last-bit differences. Seeded simulation runs keep their per-engine guarantee. |
| Overstating what is real. | Provenance badges on every value, a legend, and tests that every numeric readout in each mode carries one. |
| Breaking the existing journey. | The acceptance test's IDs and flows are kept; `/mission-control/` with no parameters still starts the guided scenario. |

### Phases (one draft pull request each)

1. **Data pipeline and SGP4.** `sky/` modules, vendored satellite.js, `tools/fetch-live.mjs`,
   `.github/workflows/live-data.yml`, `data/live/` snapshot and schema, tests: Vallado
   vectors, schema of every snapshot file, the pipeline against a recorded fixture, the
   browser pipeline against python-sgp4.
2. **Live sky.** A Live sky mode: groups, search, instanced rendering in a worker, ground
   tracks, footprints, eclipse from the real Sun, next passes over the ground stations,
   element age and accuracy, stale warnings, live space weather driving the radiation model.
3. **Design system and UX.** Mode bar, one side panel and a details drawer, provenance badges
   and legend, glossary tooltips, first-visit tour, time controls, keyboard search,
   empty, loading and error states, 13px minimum, WCAG 2.1 AA, reduced motion, layouts for
   desktop, tablet and phone, homepage hero on Live sky.
4. **Importer and replay.** CSV and JSON telemetry, documented schema and template, column
   mapping, unit conversion, row-level validation, preview, browser-only storage, replay
   through the existing detectors and decision engine on a scrubbable timeline.
5. **Docs and polish.** `sim/README.md`, site copy, credits, Lighthouse, acceptance tests
   per mode on a fixed snapshot.

### Phase 1 record: data pipeline and SGP4

- [x] `sky/vendor/satellite.js/`: satellite.js 7.2.0 (MIT), copied unchanged from the npm
  tarball without its WebAssembly build (`VENDOR.md` says exactly what was copied).
- [x] `sky/sgp4.js`: OMM to SGP4 record, propagation, TEME to Earth-fixed by GMST, WGS-84
  latitude, longitude and height, element age, the stated error estimate
  (`1 km + 2 km per day`, labelled an order-of-magnitude estimate), footprint half-angle.
- [x] `sky/schema.js`: `vantage.gp/1`, `vantage.spaceweather/1`, `vantage.live-manifest/1`
  and their validators, shared by the pipeline, the tests and the browser.
- [x] `sky/celestrak.js`, `sky/noaa.js`: request lists and parsers. NOAA's two JSON layouts
  are both accepted. The solar wind comes from SWPC's real-time files (`json/rtsw/`),
  because `products/solar-wind/*` now answers 404.
- [x] `tools/fetch-live.mjs`: fetch, validate, write atomically; cadence per part; a failed
  or invalid part keeps the last good copy and the manifest records why;
  `--fixture` and `--record` for tests.
- [x] `.github/workflows/live-data.yml`: every 4 hours at minute 17, plus a manual run with
  a force option. Validates every file with `tests/live-data.test.mjs` before it commits,
  and commits only when something changed.
- [x] First real snapshot committed (fetched 2026-12-20 21:50 UTC): 1,018 objects in the
  core part, 15,164 in the LEO part, GOES protons 0.23 pfu, Kp 1.33, 12 alerts.

Measured:

| Check | Result | Tolerance in the test |
|---|---|---|
| satellite.js against Vallado's 710 reference vectors (near-Earth and deep space) | max 0.12 mm, 0.001 mm/s | 1 m, 1 mm/s |
| The browser pipeline against python-sgp4 2.24, 16 objects, 80 samples up to 48 h from epoch | max 0.27 m in TEME; 0.3 m (2.8e-6 degrees) in latitude and longitude | 10 m; 0.001 degrees |
| Pipeline on the recorded responses | valid snapshot, cadence kept, failures keep the last good copy | exact |

The independent reference is `tests/fixtures/live/reference-positions.json`, written by
`tools/make-reference.py` (python-sgp4 for TEME, GMST and WGS-84 written separately in
Python). Regenerate it whenever the snapshot used by the tests changes:
`pip install sgp4==2.24 && python3 tools/make-reference.py`.

What these numbers do and do not mean: they show the site computes SGP4 correctly. They do
not make SGP4 itself more accurate than its elements; the real position can differ by the
estimate shown beside each object (section 0).

### Phase 2 record: Live sky

- [x] Mission Control opens in four modes from one bar: Live sky, Guided scenario, Sandbox
  and Replay (Replay stays hidden until phase 4). A strip under the header always says which
  mode is on and what in it is real. `/mission-control/` with no parameter still starts the
  guided scenario; `?mode=live` opens Live sky.
- [x] `sky/worker.js`: SGP4 for every object runs in a Web Worker on reused, transferred
  buffers. The main thread extrapolates between worker frames, so motion stays smooth.
- [x] `mission-control/js/live/sky-globe.js`: all objects in one instanced draw call, colour
  by group, dimmer in the Earth's shadow (conical shadow from the real Sun), selection ring,
  orbit, past (dashed) and future ground track, coverage footprint at a 10 degree mask, the
  six ground sites, the radiation model layer, and a pixel ratio that drops on slow machines.
- [x] `sky/passes.js`: next passes over each ground site (30 s steps, bisection for rise and
  set, golden-section search for the peak, 10 degree mask).
- [x] `sky/spaceweather.js`: GOES protons set the storm term of the existing radiation model
  (`0.25 x log10(pfu)`, zero at 1 pfu and below, capped at 1.5) and Kp moves its edge toward
  the equator (`max(0, Kp - 3)` degrees, through a new optional `cutoffShiftDeg` in
  `sim/environment.js`; old callers see no change). The panel labels it "a model fed by live
  inputs, not a measurement", and a what-if slider (S1 to S5) is labelled "not live".
- [x] Element age beside every object, an error estimate, a stale notice per object (epoch
  older than 3 days) and per snapshot (fetched more than 12 hours ago), and a notice when a
  part failed and the last good copy is shown.
- [x] Search by name, NORAD ID or international designator, with `/` or Ctrl+K, arrows and
  Enter. Time controls: back an hour, pause, 1x, 60x, 600x, forward an hour, Now.
- [x] Provenance badges (Live data, Model, Simulated, Imported) on every value in the Live
  sky panel and drawer, a legend, and glossary popovers for Kp, pfu, L-shell, SAA, magnetic
  latitude, SGP4, epoch, NORAD, footprint, eclipse and Bz. Onboard computing of real
  satellites is shown as "Simulated (not public)".
- [x] `tests/sky.test.mjs` (passes against a 1 s brute force in python-sgp4, Sun position,
  shadow, the space weather mapping, search, snapshot status) and
  `tests/acceptance-live.cjs` (Live sky in Chromium on the fixed snapshot in
  `tests/fixtures/live/snapshot/`, with `?at=` pinning the clock).

Measured:

| Check | Result | Tolerance in the test |
|---|---|---|
| ISS shown on screen against python-sgp4, 6 h after epoch | same to 4 decimal places | 0.001 degrees |
| Passes of the ISS over Wallops, 24 h | rise within 1 s, peak within 0.04 degrees (reference rounded to 0.1), length within 1 s | 2 s, 0.1 degrees, 3 s |
| Worker, 16,182 objects | about 9 ms per full propagation | under 60 ms |
| First positions on screen (core part, 1,018 objects) | about 1 s after navigation, headless with software GL | not gated yet |
| Space weather to model | S4 what-if raises the peak of the radiation layer from 36 to 161 (flux index) | more than doubles |

Not done yet, by plan: frame rate on real GPUs with 5,000+ objects is measured in phase 5
(headless Chromium has software GL only, about 20 frames a second there); the Lighthouse
score is phase 5; the sim panels' small text and the homepage hero are phase 3.

### Phase 3 record: design system and UX redesign

- [x] Homepage hero: the real sky. `scripts/hero-sky.js` draws every object in the snapshot
  with the Live sky globe and worker, turned to the real sidereal time and lit by the real Sun.
  A card names one well-known object at a time with its SGP4 position (badged Model), the
  object count, the snapshot's age and Kp (badged Live data), and says Vantage is not connected
  to any of them. Both entries sit above the fold: "Simulate a satellite failure" (guided) and
  "See real satellites now" (Live sky). The old synthetic-catalog backdrop is no longer loaded
  on the homepage.
- [x] `styles/ui.css`: the shared kit (provenance badges, value rows, glossary terms, notices,
  dialogs, the tour, reduced motion), used by the homepage and Mission Control.
- [x] A 13px floor for all text, site-wide: `--text-micro` and `--text-caption` are 13px and
  160 smaller declarations were raised. No visible em dashes.
- [x] Mission Control's simulated modes read like a product rather than a terminal:
  sentence-case labels in Geist, figures in Geist Mono, and no truncated labels. Every
  section carries a Simulated badge (strip, fleet, story, inspector, decisions, results and
  log), and the legend says a heading badge covers everything under it. ABFT, DMR, TMR, SEU
  and flux index are glossary terms in the inspector and the story.
- [x] Help (`?`): badge legend, keyboard shortcuts, a reduced-motion switch (follows the
  system until changed, kept in this browser), and the tour.
- [x] First-visit tour: five steps beside the parts it describes, with Back, Next and Skip.
  Escape ends it. It holds the guided story while it talks and never covers the page. It does
  not start in automated browsers; `?tour=1` forces it.
- [x] Keyboard: `/` or Ctrl+K search, `1` `2` `3` modes, Space pause, `?` help, Escape. The
  fleet grid is one tab stop with arrow keys, and every tile has a spoken label.
- [x] Responsive: the shell is a flex column, so a two-row header (under 1180px) cannot push
  the panels off screen. Under 980px the globe has its own block and the story follows it.
  Phones get the three modes across the full width, then search, then time.
- [x] Sandbox on real orbits (`sky/seed.js`): Orbits can be set to 24 real Iridium or OneWeb
  satellites (three planes of eight), taken from their SGP4 state at the snapshot time and
  flown by the simulator's circular orbit model. Only the orbits are real, and the strip, the
  inspector and the scenario note all say so. Same snapshot, seed and actions give the same run.
  The default constellation is unchanged. `?mode=sandbox&orbits=iridium` links to it.
- [x] Tests: `tests/seed.test.mjs`, and `tests/acceptance-ux.cjs` (9 checks).

Measured:

| Check | Result |
|---|---|
| Visible text below 13px, 10 pages | none |
| Homepage globe with real objects | 16,182 objects; the core part is on screen about 0.6 to 0.9 s after navigation (headless, software GL) |
| Real-orbit seed against SGP4 (Iridium, 24 satellites) | 9 km at the epoch, 50 km after one hour (circular orbits from slightly eccentric ones) |
| Tablet 820 x 1180 and phone 390 x 844 | no horizontal overflow; no panel over the globe |

### Phase 4 record: importer and replay

- [x] `sim/telemetry.js`: schema `vantage.telemetry/1` ([docs/telemetry-schema.md](docs/telemetry-schema.md)).
  CSV (RFC 4180, comma, semicolon or tab, `#` comments) and JSON (rows, or per-satellite
  arrays). Column mapping suggested from names (exact names first, then prefixes) and fully
  editable. Units: temperature in °C, K or °F; power in W, kW or mW; ratios as fractions or
  percent; time as ISO 8601, Unix s or ms, or seconds or minutes from the start. Every row is
  checked; each problem names the line, the column, the value and the rule, and problems are
  grouped by column with a fix where one is visible (a column whose values fit another unit
  is named with that unit). Limits: 25 MB, 400,000 rows, 24 satellites, 24 h.
- [x] `sim/replay.js`: the file is the truth. On the engine's 5 s grid, each satellite's
  sensor channels are set from the file (linear between rows, mode held), and the same
  `vantageStep` runs: thermal identification, trend and prognosis, latch-up and runaway
  residuals, battery forecast, the radiation guard, the incident manager and the decision
  engine. Hooks in `sim/vantage.js` (`detectionFilter`, `skipGuard`, `plannedUtil`,
  `reviewRecommendations`) let a detector run only when the file has its channels, pause
  everything across gaps over 60 s, and keep every decision a recommendation: in a replay
  nothing is executed, a recommendation is re-made every 5 min while the condition persists,
  and the incident closes as cleared once the telemetry no longer shows it. "No valid action"
  stays possible and occurs in the sample (minute 42: even a transfer
  carries a 14% risk of a trip, over the limit, so the policy falls back to safe mode and
  escalation). The datasheet (profile A, B or C, per satellite), the look-ahead orbit,
  workloads and crosslinks are modelled, and badged so. The whole timeline is computed once,
  so scrubbing only reads it; same file, profiles and seed give the same replay.
- [x] A synthetic sample (`tools/make-telemetry-sample.mjs`, seeded, labelled synthetic in its
  first line) and a template, both in `data/samples/`. The sample's temperature column is in
  °F, so a first-time visitor meets, reads and fixes a unit problem.
- [x] Mission Control, Replay mode (`4`): an empty state that says what Replay is and that the
  file stays in the browser; the importer dialog (choose or drop a file, the sample, the
  template, a schema reference; mapping table with units and the first row as read; grouped
  problems with a one-click fix; detectors that will run; preview; skip rows with problems);
  a timeline workbench (temperature with its limits, heat path against the datasheet,
  forecast time to the limits, power, battery with its forecast low, flux), incident spans on
  the charts and the scrubber, play at 10x, 60x or 300x, Space to play, click or drag a chart
  to seek; a findings drawer (what is open at the cursor, the diagnosis, the recommendation
  with every option weighed and why, the recommendation history, every finding in the file
  with a jump to it).
- [x] Storage: the normalized rows stay in IndexedDB until Delete; Export writes JSON that the
  importer reads back unchanged. Nothing is uploaded, and the panel says so.
- [x] Tests: `tests/telemetry.test.mjs` (7), `tests/replay.test.mjs` (5), and
  `tests/acceptance-replay.cjs` (9 checks, including import, fix from the message, replay,
  scrub, badges, reload, export and re-import, delete, keyboard, phone and tablet).

Measured on the sample (963 rows, 3 satellites, 54 min):

| Check | Result |
|---|---|
| Rows failing with the first-guess unit | 162, all in `die_temp`; the message names °F, and setting it clears all |
| Heat path flagged as degraded | minute 14, 32 min before the trip in the file |
| Thermal incident confirmed | minute 22, 25 min before the trip; first recommendation: move the workload to SAT-B |
| Actions executed | 0 |
| Replay build time | about 80 ms in Node, under 0.5 s in the browser |

### Phase 5 record: docs, accessibility, performance, acceptance per mode

- [x] Docs: `README.md` (the four modes, real data, every test), `sim/README.md` (new modules,
  configuration, a section on real data around the engine), `docs/data-sources.md` (sources,
  terms, where each is credited, accuracy), `docs/telemetry-schema.md` (Phase 4).
- [x] Credits on the site: CelesTrak and NOAA SWPC in the homepage footer and the hero card,
  as well as in Live sky (panel, drawer and badge text). Footer links to Live sky and Replay.
- [x] Accessibility. `--fg-faint` was below 4.5:1 on some grounds (3.2:1 on the light inset,
  3.9:1 on the dark card): raised to `#606469` (light) and `#8d929b` (dark), at least 4.5:1
  on every ground of its tone, and `design.md` updated. Value rows keep their badge inside
  the `dd` (a `dl` row may hold only `dt` and `dd`). Footer column titles are `h2` and the
  homepage and inspector headings no longer skip levels. Incident rows are toggle buttons
  (`aria-pressed`). Replay's chart area is a labelled, focusable region. The tour now
  covers Replay and the keyboard has `4` for it.
- [x] `tests/run-all.sh`: every suite, one per mode. Live sky and Replay run on fixed inputs
  (the recorded snapshot in `tests/fixtures/live/`, the synthetic sample in `data/samples/`).

Measured (headless Chromium in a cloud container, software GL, 1440 x 900):

| Check | Result |
|---|---|
| Lighthouse accessibility | 100 on `/`, `/mission-control/` (guided, sandbox, Live sky, Replay), `/reliability/`, `/orbwatch/`, `/guardian/`, `/contact/`, `/visualization/`, `/demo/` |
| axe-core (WCAG 2 A and AA) on Replay with the sample loaded, and on the importer | no violations |
| First contentful paint / largest contentful paint | homepage 0.3 s / 1.4 to 3.0 s (the hero globe); Mission Control 0.1 s / 0.8 to 1.1 s; Replay 0.1 s / 0.2 s |
| Live sky with 16,182 objects (instanced, worker) | 8.3 ms per full SGP4 propagation in the worker; about 24 frames per second with software GL after the pixel ratio adapted to 0.75; no long tasks on the main thread in 5 s |
| Every suite | 68 Node tests; acceptance 18 of 18, Live sky 11 of 11, Replay 9 of 9, design and usability 10 of 10 |

Lighthouse's performance score cannot be read here for pages with a running WebGL scene
(homepage, guided scenario, sandbox, orbit map): with software GL the main thread never goes
quiet, so it reports no time to interactive and scores 0. Pages without a running scene
score 98 to 100. On a machine with a GPU the same pages need a fraction of the frame time
measured here; the adaptive pixel ratio exists for the machines that do not.

### After Phase 5: real time, explained

At real speed a low-orbit satellite moves under a pixel a second on the whole-globe
view, so visitors read Live sky as frozen. The clock stays real time by default (the
homepage card says "right now"), and:

- a note on the globe says why it looks still and offers 600x and 60x; it shows only
  while the view runs at real speed and can be closed for the session;
- `?mode=live&rate=600` (or `rate=60`) opens Live sky sped up, for demos and
  recordings; the header then reads 600x, never LIVE; any other value falls back to 1x;
- the homepage card links to that view ("Watch it at 600x");
- on phones the speed buttons take their own row (600x and +1h overlapped at 390 px).

Checked by L11 and U2; Lighthouse accessibility stays 100 on both pages.

### After Phase 5: a hands-on walkthrough of the simulator

The tour points at the screen; first-time visitors also need to *do* something.
`mission-control/js/walkthrough.js` coaches them through the sandbox in nine steps:
pick a satellite (the busiest one is suggested, read from the live state), read its
channels, set Decisions to Operator approves, inject a failure, speed time up until
Vantage notices, open the Vantage tab, approve (or read) its decision, run the
comparison, and what to try next. Each step moves on only when the simulation shows it
happened: a selection, the setting, an injection in the engine's user log, an incident
opened by the detectors, an approval, a finished comparison. Nothing in it drives the
engine, so nothing is staged.

It explains what a scripted demo would hide: a flag Vantage dismissed because the
readings settled, and a failure on a lightly loaded satellite that Vantage notices but
correctly leaves alone because the chip stays under its limit. Reloading the scenario
sends it back to "Break it"; leaving the sandbox hides it until you return.

Entry points: the end of the guided story ("Try it yourself"), Help ("Start the
walkthrough"), the homepage link under the hero, `?walk=1`, and a one-time offer the
first time a visitor who has finished the screen tour opens the sandbox. Checked by U10.
Found while building it: loading a scenario from a link (`?preset=`) left the previous
preset's description under "Starting conditions"; it now follows the loaded preset.

### Done means, checked

| Requirement | Where it is shown |
|---|---|
| Live sky positions agree with an independent SGP4, with a stated tolerance; element age visible; stale data flagged | `tests/acceptance-live.cjs` L3 (ISS against python-sgp4 within 0.001°), L8 (passes within 1 s), L4 (age and stale flag); drawer shows epoch, age and error estimate; stale banner and badge (Phase 2) |
| Space weather shown with source and time, and visibly changes the radiation model | L5 and L6: source, time and "model, not a measurement"; the what-if raises the grid maximum more than twice |
| Import a sample, fix a mapping error from the importer's message, replay through the detectors | `tests/acceptance-replay.cjs` R2 to R5 |
| Every number has a badge; nothing simulated presented as real | L7, U8, R6; the mode strip in every mode; `docs/data-sources.md` |
| A first-time visitor can find a satellite, understand its status and start the guided scenario without help | U2 (homepage hero to Live sky), U3 (tour), L3 (search by name or NORAD ID), the guided entry on the homepage and in the mode bar |
| Lighthouse accessibility 95 or higher | 100 on every page and mode, above |
| Smooth with 5,000+ objects | 16,182 objects, worker propagation 8.3 ms, no main-thread long tasks; adaptive quality |
| All tests pass | `bash tests/run-all.sh` |

## How to check it yourself

```bash
python3 -m http.server 8000             # then open http://localhost:8000
node --test tests/*.test.mjs             # engine tests, about 8 s, Node 20+
node tests/acceptance.cjs                # whole site in headless Chromium (needs Playwright)
node tests/acceptance-live.cjs           # Live sky on the fixed snapshot, same requirements
node tests/acceptance-ux.cjs             # text floor, hero, tour, keyboard, motion, tablet and phone
node tests/acceptance-replay.cjs         # import the sample, fix its unit, replay, scrub, storage
bash tests/run-all.sh                    # all of the above, one suite per mode
node tools/make-telemetry-sample.mjs     # regenerate the synthetic sample and the template
node tools/build-corpus.mjs              # regenerate the simulated incident corpus
node tools/fetch-live.mjs --force        # refresh data/live (needs celestrak.org and services.swpc.noaa.gov)
```

## Where things are

| Path | What |
|---|---|
| `sim/` | The engine. One deterministic world, every page runs on it. See [`sim/README.md`](sim/README.md). |
| `mission-control/` | The instrument: guided 60-second failure, then the sandbox. |
| `reliability/` | The Reliability Engine: the computed chain, the incident database, learning, the moat. |
| `index.html`, `scripts/home-live.js` | Homepage, with a live constellation running on the engine. |
| `data/` | Simulated incident corpus, learned posterior, learning experiment. Generated by `tools/build-corpus.mjs`. |
| `tests/` | Engine tests and the acceptance test. |
| `docs/telemetry-schema.md` | The import format for Replay, its units, checks and what is modelled. |
| `docs/data-sources.md` | Data sources, their terms, where they are credited, and accuracy. |

## 1. The visitor's first 90 seconds

- [x] **5 s: what Vantage does.** Hero: "Keep satellites healthy. Keep their computing
  right." and a one-sentence lede: Vantage maintains satellites and manages the computing
  infrastructure in orbit. Primary button "Simulate a satellite failure".
- [x] **15 s: a functioning constellation.** The button opens Mission Control, which starts
  the guided scenario immediately (running about 3.5 s after the click in the acceptance
  run). The homepage's second band also runs the same engine live: 24 tiles, a selected
  satellite's readouts, the engine log.
- [x] **60 s: detect, protect, evaluate, redistribute.** The guided scenario, six acts of
  about ten seconds each, all from engine events (section 3).
- [x] **90 s: why it is hard to replicate.** The results act ends on "How it learns"; the
  homepage Record band and `/reliability/#moat` show what the incident history taught and
  why only flying hardware produces it.

## 2. One unified engine

- [x] Single engine in `sim/`, used by Mission Control, the homepage, the Reliability page,
  the corpus builder and the tests. No page carries its own model.
- [x] Outputs feed inputs across the three disciplines, every step computed:
  radiation (`environment.js`) raises verification (`guard.js`), which raises utilization,
  power and heat (`physics.js`); predictive maintenance identifies the degraded heat path
  and predicts the trip (`maintenance.js`); infrastructure management evaluates candidate
  nodes and simulates every option (`decision.js`); the transfer moves over real crosslink
  geometry (`network.js`); recovery is watched and the incident recorded (`vantage.js`,
  `incidents.js`); the record updates what Vantage believes (`learning.js`, `belief.js`).
- [x] The chain is shown step by step, computed live, on `/reliability/#loop` (ten steps,
  each value read from the run) and narrated in Mission Control from live state.
- [x] Hidden truth vs belief: physics runs on true parameters, Vantage plans on the
  datasheet plus telemetry estimates plus learned corrections. Diagnoses are scored
  against the ground-truth injection log.
- [x] A fair baseline: conventional operations with hardware protections, onboard FDIR,
  fixed checksums and a ground team acting at passes (`baseline.js`), in two doctrines.

## 3. Mission Control: the guided 60-second scenario

Seed 20260921: SAT-01's heat pipe is quietly degrading, then a solar particle event
floods the polar cap as SAT-01 carries a critical wildfire-detection workload into it.
The director (`mission-control/js/director.js`) runs the world once off screen to learn
when the engine's own events happen, then paces the visible run of the same world so
each act lands near its ten-second mark. It never scripts an outcome.

- [x] **0 to 10 s, normal operations.** 24 satellites, 26 workloads, live totals.
- [x] **10 to 20 s, the event.** Flux index rises over the polar cap, verification on W01
  goes from checksums to duplicate-and-compare, utilization 47% to 84%, power 213 to 328 W.
- [x] **20 to 30 s, detection.** Recursive least squares identifies the heat path at 3.1x
  datasheet; prognosis gives minutes to the 85 °C limit and the 100 °C trip.
- [x] **30 to 40 s, decision.** Seven options ranked: Continue processing, Repeat the
  computation, Reduce processor utilization, Transfer the workload, Activate a backup
  processor (shown as not available: this hardware has no spare), Defer the workload,
  and Protective safe mode as fallback. Each shows
  predicted reliability, energy, recovery time and mission impact from a 30-minute
  look-ahead; rejected ones show the hard limit they break; the selected one shows why
  (utility 79.0 for the transfer to SAT-16 against 69.6 for reducing load). The ten-second
  hold here is labelled as a pause for review.
- [x] **40 to 50 s, recovery.** 16 GB checkpoint over two laser hops at about 1.4 Gbps,
  link drops and 30 s re-acquisition included; SAT-01 keeps processing until it lands.
- [x] **50 to 60 s, results.** With and without Vantage, measured over one orbit (below).
- [x] Every figure comes from the engine. Changing the seed, the priorities or the history
  setting changes the story, because the acts follow events, not a clock.

Measured over one orbit of the guided scenario (default settings):

| Measured | With Vantage | Without: ride out | Without: payload off |
|---|---:|---:|---:|
| Correct results delivered | 6,136 | 5,998 | 2,837 |
| Critical results delivered | 2,895 | 2,721 | 1,368 |
| Corrupted results delivered | 3.0 | 9.0 | 3.0 |
| Corrupted critical results | 0.0 | 4.0 | 0.0 |
| Mission inputs lost | 1 | 138 | 1,806 |
| Mission data preserved | 99.99% | 97.77% | 70.76% |
| Processor downtime | 12.0 min | 52.1 min | 1,129.8 min |
| Time above the 85 °C limit | 0.9 min | 28.3 min | 20.3 min |
| Thermal trips | 0 | 1 | 0 |
| Energy consumed | 14,609 Wh | 13,980 Wh | 10,960 Wh |
| Workloads reassigned | 1 | 0 | 0 |

Vantage costs energy (about 5% more than riding out), and the page says so in red.

## 4. Mission Control: the sandbox

- [x] Ten injectable failures on any satellite at any time: solar particle event, heat-pipe
  degradation, processor latch-up, solar array string, battery cells, crosslink terminal,
  corrupted model weights, runaway process, latent spare failure, ground network outage.
  Injections go into all three worlds and are hidden from Vantage's policy.
- [x] Nine starting conditions (quiet, guided, severe storm, silent model corruption, micro
  latch-up, the spare that will not start, power shortfall, no way out, runaway process),
  any seed, four priority weightings, autonomous or operator-approved decisions, incident
  history on, off, or including this browser's own incidents.
- [x] Speed 1x to 120x, pause, three worlds switchable on the globe, radiation and
  crosslink layers, follow camera.
- [x] Satellite inspector: twelve readouts, six live charts with limits, hosted workloads,
  predictive maintenance estimates against the datasheet.
- [x] Vantage tab: open incidents, ranked options, rationale, approve or override in
  operator mode. Results tab: the full with/without table, live. Log tab: engine events.
- [x] No valid action: the `no-way-out` preset makes every option break a hard limit;
  Vantage says so, enters protective safe mode and escalates (tested).
- [x] Without WebGL the globe is replaced by a notice and everything else keeps running.
- [x] Phones: the globe keeps its own block and the story follows it.

## 5. Predictive maintenance, radiation-aware computing, scheduling

- [x] Thermal path identification by recursive least squares on the junction heat balance.
- [x] Degradation trend: a straight-line fit to the log of the measured resistance over the
  last 20 minutes of computing gives its growth rate and standard error. It is reported
  only at three standard errors, and only when both halves of the window agree, and a jump
  in the resistance restarts the history, so a fault that appears all at once is not read
  as one that keeps worsening. Measured on injected faults: growth rates within about 12%
  of the hidden truth, the current resistance within 1%, found 6 to 22 minutes after
  onset. No false trend in 1,876 satellite-hours of healthy fleets or on 16 injected steps.
- [x] Thermal prognosis along the real orbit (sunlight and eclipse) at the current load,
  with the resistance growing at the measured rate. The look-ahead and the utilization cap
  use the same growth, and the diagnosis states it (doubling time with a 90% interval).
- [x] Power residuals catch a micro latch-up below the datasheet current limit; the
  sandbox test injects one and Vantage clears it with a power-cycle in under a minute.
- [x] Utilization residuals catch a runaway process; known-answer tests catch corrupted
  weights, which duplicate-and-compare cannot see.
- [x] Array and battery estimates; power prognosis for the next orbit.
- [x] Radiation guard: per workload, the cheapest of four verification modes that keeps
  escaped errors under tolerance at the measured flux, with two-minute hysteresis.
- [x] Scheduling and placement: candidate nodes filtered on spare capacity (including
  transfers already on their way to them), energy, radiation and a live crosslink route;
  widest-path routing that takes the fewest hops among equally fast routes; transfers
  that stall when geometry changes; a transfer must beat the best local option by a margin.
- [x] Task accounting: every mission input that arrives is delivered, still queued, or
  lost. Upsets, detected errors, thermal and overcurrent trips, power cycles and spare
  starts move work between those states and never create or destroy it. Tested in every
  preset; checked in all three worlds of the comparison. A crash (watchdog reboot, trip,
  overcurrent, power cycle, spare switch, safe mode, load shed) loses only an attempt in
  flight, so an input still waiting in its queue survives it. Verification can reject only
  results completed in the same step, and the output of bad weights is counted after
  verification, once, even when an upset hits the same result.
- [x] Approvals: a plan waiting for the operator carries the state revision it was made
  at. Every executed action and every injected fault advances the revision, so a plan made
  before another approval in the same step, or before a fault, is planned again rather
  than executed stale; if planning again finds no valid action, the satellite goes to
  safe mode and the operator sees the escalation instead of another prompt. Mission
  Control stays paused while any other decision is still waiting.

## 6. Reliability Engine

- [x] Incident records (`vantage.incident/1`): what failed, preceding conditions and
  precursors, components, ground truth for scoring, every decision with every option and
  verdict, actions and their results, measured outcome against prediction, lessons.
- [x] Database explorer on `/reliability/#incidents`: filters by source, kind, vendor and
  outcome; records from this browser's Mission Control sessions appear alongside the
  corpus; every decision of a multi-decision incident can be inspected; similar
  incidents by a stated distance; action statistics across the database.
- [x] Learning (`sim/learning.js`): conjugate Bayesian updates for four quantities
  datasheets get wrong (upset rate, reboot time, spare start reliability, long-range
  link drops). With no evidence the posterior is exactly the datasheet.
- [x] Applied, not decorative: the posterior feeds the radiation guard and the look-ahead
  through `belief.js`. Every decision in Mission Control says whether it planned on the
  datasheet alone or on the datasheet corrected by history, and where the correction is
  material its rationale names the vendor, the incident count and the corrected values.
- [x] Compared against a baseline without history: 90 episodes, each run twice on
  identical seeds and injections, with and without the history accumulated so far.
- [x] Labelled: every record is marked simulated; the corpus is described as simulated
  training data; learning results are marked experimental; nothing claims real
  operational experience or real vendor data.
- [x] The moat, stated from the numbers: what a competitor can build (dashboards, anomaly
  models, the same software) and what it cannot (a validated record of failures,
  hardware-specific behaviour, conditions, and recoveries that worked).

Learning experiment, 90 simulated episodes (`data/learning-experiment.json`):

| Measured | With history | Datasheets only |
|---|---:|---:|
| Corrupted critical results delivered | 34.8 | 36.8 |
| Corrupted results, all workloads | 215.6 | 259.6 |
| Recovery actions that failed | 4 | 6 |
| Spare activations that failed | 4 of 23 | 6 of 17 |
| Mission inputs lost | 98.1 | 103.8 |
| Energy | 794,359 Wh | 788,409 Wh |
| Incidents resolved | 88.7% | 88.1% |

History buys 17% fewer corrupted results across all workloads, 5% fewer on critical
workloads alone, and fewer failed actions; it costs 0.8% more energy, because a higher
learned upset rate makes the radiation guard raise verification at lower radiation
levels. The gap opens as the record grows: corrupted results per quarter of the run,
history against datasheets, 71.8 vs 73.8, 50.4 vs 66.4, 46.2 vs 63.2, 47.2 vs 56.2.
Inputs lost differ by 5.7 in history's favour, less than the swing in a single episode
(21.3 in episode 50). Resolution rate and prediction errors move within noise. The page
reports all of this, not only the gains. Corrupted critical results count critical
workloads only.

Calibration: each executed action's forecast gives pHeld, the probability that the
action holds over the forecast's own satellites and horizon, that is, it completes, no
processor in the set trips, and none of them delivers a corrupted result. The engine
observes exactly that event, counting corrupted results per processor as the forecast
does, and every executed action is scored, not only an incident's last. A window that a
later action overtook counts as not held if the event had already failed, since failures
are what prompt new actions, and is left out otherwise. A window the episode ends inside
is left out whether or not it failed: a failure shows early and a success only at the end,
so keeping the early failures would bias the sample. Scored this way, both arms forecast
slightly cautiously and equally well: history forecast 93.7% held and datasheets 95.1%,
96.8% held in both, Brier score 0.031 over 94 windows against 0.029 over 93. History's
gains are the outcomes in the table, not this calibration. The 98-minute power forecasts
never finish inside a one-hour episode, so the experiment cannot score them.

What was learned against the simulator's hidden truth: Vendor A upset rate 1.57x
(truth 1.6x), reboot 1.50x (truth 1.5x); Vendor B spare start 78% with a 90% interval of
63% to 93% (truth 78%, datasheet 98%); long-range link drops 1.75x (truth 2.6x, interval
1.22 to 2.37: the prior still holds it back).

## 7. Homepage and site

- [x] Homepage leads with the simulation: hero, statement, live constellation, the three
  disciplines as one engine, the incident record, orbital data centers, then the existing
  ORBWATCH, GUARDIAN, platform, evidence and segment sections.
- [x] Navigation on every page: Mission Control, Reliability, Products, Who it's for; nav
  call to action "Simulate a failure"; a Simulation column in every footer.
- [x] Orbital data centers: what runs in the simulator today, and two clearly labelled
  future capabilities.
- [x] Design system kept: tone-alternating bands, 4px radius, three status colours with one
  meaning each, Geist and Geist Mono, no em dashes in visible copy. See `design.md`.
- [x] Sitemap includes `/mission-control/` and `/reliability/`.

## 8. Engineering rules from the directive

- [x] No fake interactivity: every control changes the simulation's state or its view.
- [x] No random numbers imitating intelligence: `sim/` never calls `Math.random()`; all
  randomness is seeded and addressed (`rng.js`).
- [x] No predetermined animation in place of simulation: the guided scenario is the
  engine running; only its pacing is directed.
- [x] Recommendations are computed: priorities change the decision (tested); the
  `no-way-out` preset produces no valid option (tested).
- [x] No rules-based algorithm is called a trained model; every module and panel carries
  its class label.
- [x] Reproducible: same seed, configuration and injections give a bit-identical run on
  a given JavaScript engine; user injections replay; clones continue identically (tested).
  Across engines see the open item on cross-engine reproducibility.

## 9. The fifteen acceptance points

Run by `tests/acceptance.cjs` against a local server, in one browser session.

| # | Point | Latest result |
|---|---|---|
| 1 | Understand what Vantage does | Hero headline and lede; button above the fold |
| 2 | Launch a working constellation | Running 3.4 s after the click |
| 3 | Select a satellite | Inspector switches to SAT-09 |
| 4 | Inspect changing telemetry | Six live charts; readouts change over time |
| 5 | Introduce a failure | Latch-up injected on SAT-03 in the sandbox |
| 6 | Consequences propagate | Flux, verification, utilization 47% to 84%, power 213 to 328 W, junction rising |
| 7 | Vantage diagnoses | Heat path 0.264 K/W, 3.1x datasheet |
| 8 | Compare recovery strategies | 7 options, 2 valid, all with predictions |
| 9 | Why one was selected | Transfer to SAT-16, highest utility among valid options (79.0) |
| 10 | Workload migration | W01 SAT-01 to SAT-16 over 2 hops, 3 link drops |
| 11 | With and without Vantage | Corrupted critical 0.0 vs 4.0; trips 0 vs 1 |
| 12 | Inspect a recorded incident | This visit's incidents appear with every section |
| 13 | How history improves decisions | Decision states the history applied; arms table on Reliability |
| 14 | Why it is hard to replicate | Learned figures on the homepage and the moat section |
| 15 | Expansion to orbital data centers | Running today vs labelled future capability |

## 10. Open items and known limits

- [x] **Heat path that keeps degrading (fixed).** The prognosis used to assume the
  identified resistance stays put, and in the `spare` preset SAT-07 spent 20 minutes above
  the 85 °C operating limit. The forecast now carries the measured growth (section 5).
  Over one orbit of that preset Vantage finds the growth at T+09:30 (0.57 per hour against
  a hidden 0.6), tries the spare (it fails), caps utilization at 16% and then 15%, enters
  protective safe mode with no valid option at T+88:30 and escalates. Time above the
  operating limit: 0 s, peak 76.6 °C. Over three orbits it stays safe instead of cycling
  through five incidents. The cost is honest: more downtime on a node that cannot be
  saved on orbit. Limits that remain: a rate needs about 8 minutes of computing data and
  restarts after a step, and the forecast assumes the growth continues at that rate.
- [ ] **Link posterior shrinkage.** 21 observed drops against 10.3 expected bring the
  long-range link estimate to 1.75x (interval 1.22 to 2.37), short of the hidden 2.6x. A
  longer corpus run or a weaker prior would close the gap.
- [ ] **Cross-engine reproducibility.** Runs are bit-identical on one JavaScript engine,
  not across engines. Node 22 (V8 12.4) and Chromium 158 return different last bits for
  most transcendental functions: on a 20,000-input probe, `Math.pow`, `exp`, `log`, `sin`,
  `cos`, `atan2` and even `x ** 4` differed for 3% to 24% of inputs; only `sqrt`, `hypot`
  and `Math.pow(x, 0.5)` agreed everywhere. Temperatures differ by about 1e-14 after the
  first step, and the look-ahead amplifies it: in the guided scenario Node scores the
  transfer to SAT-16 at 81.6 and Chromium at 79.0, about 2.5 points lower for every option
  it scores. The decision, its timing, the migration and every result in the section 3
  table are identical in both. Safari and Firefox use other math libraries and can differ
  the same way. The fix is to compute these functions in the engine from basic arithmetic,
  which every engine rounds identically. The figures in this document come from Chromium.
- [x] **Review fixes (fixed).** An automated review of the pull request raised 19
  findings; each was checked against the code, confirmed and fixed.
  - Engine accounting: rejected attempts were credited as deliveries, crash losses were
    counted for idle workloads, and latch-up current kept flowing with the processor off.
    Work is now conserved (tested).
  - Decisions: destinations did not reserve capacity for transfers already on their way;
    trip probability counted temperatures reached after the processor was switched off;
    the critical corruption limit ignored bad model outputs; a fast long route could
    displace a slower direct one.
  - Operations: the outcome was measured against the recommendation even when the
    operator chose another action; a plan could be approved after the situation changed
    (it is now re-planned first); an interrupted spare start was recorded as a spare
    failure; the baseline's ground alert carried over from one solar event to the next.
  - Learning: reliability was scored against resolution rather than the predicted event,
    and the critical count included important workloads.
  - Browser: denied storage access threw; two tabs could erase each other's incidents;
    skipping and replaying the guided run left a queued transition; controls worked
    before the simulator existed; a rerun in guided Results never finished; colours and
    spacing bypassed the design tokens.

  Fixed alongside: a latch-up can no longer be injected into an unpowered rail, the
  history request gives up after 8 seconds, and Mission Control says when the browser
  blocks storage.
- [x] **Second review round (fixed).** A second automated review raised 14 findings on
  the first round's fixes; each was checked against the code, confirmed and fixed.
  - Engine accounting: a crash discarded inputs still waiting in the queue; verification
    could reject results delivered in earlier steps; the output of bad weights was counted
    before verification, so a rejected attempt kept it and an escaped upset on the same
    result counted twice; safe mode left a latch-up drawing current for one more step.
    Alongside, a bus load shed now loses the attempt in flight like every other rail-off
    event.
  - Decisions: a workload in transit from a relay on the proposed route was forecast on
    the relay instead of its destination, and destinations reserved the sender's
    verification cost instead of the protection the workload will need there.
  - Operations: two plans made in the same step could both be approved (the second is now
    planned again); a re-plan that escalated still asked for approval; a spare that
    started and was then shed by the bus was recorded as interrupted; lessons followed the
    recommendation rather than the executed option, and records now keep the override and
    the executed workloads.
  - Learning: forecasts were scored from confirmation to closure on the focus workloads
    only; they are now observed over their own workloads, satellites and horizon, and
    incomplete windows are left out. Interrupted spare starts no longer count as spare
    failures in the experiment.
  - Browser: two tabs that read before either wrote could still lose a record, and a tab
    with an old view could bring back records the cap had removed; each record now has its
    own storage key, so no tab rewrites a shared list. A full store kept reporting records
    as saved; Mission Control now says so as soon as a write is refused. A comparison
    started earlier could write over the Results act; one job now owns the Results pane.
- [x] **Third review round (fixed).** A third automated review raised seven findings; six
  were confirmed and fixed in a follow-up pull request, and one did not apply.
  - Engine accounting: a thermal trip followed by safe mode in the same step lost two
    queued inputs for one interrupted attempt. An attempt is now lost once per step.
  - Decisions: a transfer already under way was moved to its destination at the start of
    every forecast, so its sender, or a relay, lost that workload's heat even when the
    transfer had stalled on a failed terminal and would be aborted. The workload now stays
    on its sender until it is expected to arrive, and its destination reserves capacity
    for it until then, or until a stalled transfer would be aborted. Routes skip a failed
    crosslink terminal at once instead of after the next rebuild of the link graph.
  - Operations: a record's identity left out what the operator approved, so two tabs on
    the same seed that chose differently could write the same record. Approvals and
    setting changes are now logged with their time, like injections, and the identity
    includes them.
  - Learning: calibration scored a criticality-weighted threshold the forecast does not
    predict, and dropped the failures of actions a later action overtook. Forecast and
    observation now share one event (section 6), with corrupted results counted per
    processor in both, so a workload that arrives or leaves during the window is counted
    the same way. Found while fixing it: keeping the early failures from windows the run
    ended inside, while dropping their successes, biased the sample against the spare;
    those windows are now left out whatever happened in them.
  - Browser: a large record refused by full storage was forgotten, and the notice
    cleared, as soon as a smaller record fit. Refused records are now kept for the visit,
    retried with every new record, and counted in the notice until all are saved.
  - Did not apply: migrating records from an earlier storage key. That key existed only
    on the review branch and never reached the site, so no visitor has records under it.
- [ ] **Energy cost of history.** The learned upset rate raises verification sooner and
  costs 0.8% energy. A guard that weighs energy against the workload's tolerance could
  recover some of it.
- [ ] **Fidelity.** Circular orbits without drag, parametric radiation (not AE9/AP9 or
  CREME96), a two-node thermal model. Adequate for one-orbit reliability scenarios;
  real missions would need flight-grade models and validation against telemetry.
- [ ] **Real data.** Every record is simulated. Ingesting real telemetry and incident
  reports is a future capability and is labelled as one.
- [ ] **Phones.** Mission Control works on a phone but is designed as a laptop instrument.
- [ ] **Fonts.** Geist is loaded from Google Fonts, as on the rest of the site; offline
  or blocked, the pages fall back to system fonts.

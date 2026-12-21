# vantage.industries

The public site for Vantage. Mission Control has four modes, and the strip under its top
bar always says which one is on:

- **Live sky**: real satellites from public orbital elements (CelesTrak) and real space
  weather (NOAA SWPC), positions computed in the browser with SGP4. Read-only: Vantage is
  not connected to any satellite shown. It opens in real time, where a satellite moves
  under a pixel a second at globe scale, so a note on the globe offers 60x and 600x.
  `?mode=live&rate=600` (or `rate=60`) opens it already sped up, for a demo or a
  recording; the header then reads 600x, never LIVE.
- **Guided scenario** and **Sandbox**: a simulated 24-satellite computing constellation,
  run by one deterministic engine in the visitor's browser, in which Vantage predicts
  hardware faults, protects AI computation from radiation, and moves workloads between
  satellites. The sandbox can fly the real orbits of 24 Iridium or OneWeb satellites.
- **Hands-on walkthrough** (`?walk=1`, or "Try it yourself" at the end of the guided
  story): nine steps in the sandbox that the visitor does themselves, from breaking a
  satellite to approving Vantage's decision and comparing the outcome.
- **Replay**: a visitor's own telemetry file, played through the same detectors and
  decision engine. It stays in their browser.

Every value carries a badge: Live data, Model, Simulated or Imported. Hand-written static
HTML, CSS, and vanilla JS. **No build step, no framework, no package.json.**

Live at **[vantage.industries](https://vantage.industries)**.

## Run it locally

Any static server works. Nothing to install, nothing to compile:

```bash
python3 -m http.server 8000
# → http://localhost:8000
```

Serve it — don't open `index.html` off the filesystem. The simulation, the visualization
and the hero backdrop load as ES modules, which browsers block over `file://`.

## The simulation

Mission Control, the homepage's live constellation and the Reliability page all run on
one engine in `sim/`: orbits, radiation, compute, power, heat, crosslinks, faults, the
Vantage policy and the conventional baseline it is compared against. (The `/demo/`
console and the `/visualization/` orbit map are older, separate pieces.) Same seed, same
injections, same run, bit for bit on a given JavaScript engine. Every module and every panel says what it is:
simulated physics, a mathematical model, a rules-based policy, or experimental learning.
There is no trained AI model and nothing claims there is. Every incident record is
simulated and marked so. Read [`sim/README.md`](sim/README.md) before changing the engine,
and [`IMPLEMENTATION.md`](IMPLEMENTATION.md) for what is built and what is open.

```bash
bash tests/run-all.sh                     # everything below, one suite per mode
node --test tests/*.test.mjs              # engine, SGP4, snapshots, pipeline, importer, replay (Node 20+)
node tests/acceptance.cjs                 # guided scenario and sandbox in headless Chromium (Playwright)
node tests/acceptance-live.cjs            # Live sky on a fixed snapshot
node tests/acceptance-replay.cjs          # import the sample, fix its unit, replay, scrub
node tests/acceptance-ux.cjs              # text floor, hero, tour, keyboard, motion, layouts
node tools/build-corpus.mjs               # regenerate data/ (simulated corpus and learning experiment)
node tools/make-telemetry-sample.mjs      # regenerate the synthetic Replay sample and template
NODE_USE_ENV_PROXY=1 node tools/fetch-live.mjs --force   # refresh data/live by hand (behind a proxy)
```

## Real data

`.github/workflows/live-data.yml` runs `tools/fetch-live.mjs` every four hours: it fetches
CelesTrak GP elements and NOAA SWPC space weather, validates every record (`sky/schema.js`),
and commits a snapshot to `data/live/` with its source, fetch time and element epochs. The
pages read only that snapshot; a visitor's browser never calls either service, and a failed
fetch keeps the last good copy. Terms, credits and accuracy are in
[`docs/data-sources.md`](docs/data-sources.md). Space-Track is not used.

## Pages

| Path | Page |
|---|---|
| `index.html` | Landing page: the real sky behind the hero, and a live constellation running on the engine |
| `mission-control/` | Mission Control: Live sky, the guided 60-second failure, the sandbox, and Replay (`?mode=live`, `?mode=sandbox`, `?mode=replay`) |
| `reliability/` | The Reliability Engine: the computed chain, the incident database, learning |
| `orbwatch/` | ORBWATCH — the five detection and assessment models |
| `guardian/` | GUARDIAN — the three response models |
| `demo/` | Interactive console demo |
| `visualization/` | Orbital map — `index.html` embedded, `full.html` standalone |
| `contact/` | Contact form |
| `404.html` | Not-found page |

## Layout

```
index.html          landing page
404.html            not-found page
design.md           the design system — read before changing anything visual

styles/             tokens.css (design tokens), site.css (shared components), ui.css (badges, dialogs, tour)
scripts/            site.js, console-preview.js, hero-sky.js, home-live.js
assets/             images, favicons, og-card, exported engine figures

sim/                the simulation engine (ES modules, browser and Node) — see sim/README.md
sky/                real satellites: SGP4 (vendored satellite.js), snapshot schemas, CelesTrak and
                    NOAA parsers, Sun and eclipse, passes, live space weather, the worker, real-orbit seeding
docs/               data-sources.md (terms, credits, accuracy), telemetry-schema.md (Replay import format)
mission-control/    the instrument: index.html, mc.css, live.css, replay.css, js/ (app, globe, panels,
                    director, help, provenance, glossary, live/, replay/)
reliability/        the Reliability Engine page: index.html, rel.css, js/rel.js
data/               simulated incident corpus, learned posterior, learning experiment;
                    live/ (the real-data snapshot), samples/ (Replay sample and template)
tools/              build-corpus.mjs, fetch-live.mjs, make-telemetry-sample.mjs, make-reference.py
tests/              *.test.mjs (Node), acceptance*.cjs (one per mode, headless browser), fixtures/, run-all.sh
IMPLEMENTATION.md   what was built against the simulation directive, how it was checked, what is open

orbwatch/           product page
guardian/           product page
demo/               console demo (single page)
contact/            contact form + contact.js
visualization/      orbital map
  index.html          embedded view
  full.html           standalone view
  viz.css
  js/                 main, scene, orbits, catalog, ui, approach (ES modules)
  vendor/             three.js
  img/                textures

CNAME               custom domain
```

## Before you change anything visual

**Read [`design.md`](design.md) first.** It is the source of truth for this site, and it
is unusually specific — it records not just the tokens but *why* each value is what it
is, including the measurements several decisions depend on.

The rules that catch people out:

- **Every band declares its tone.** Sections alternate `.tone-light` and `.tone-dark`,
  and the neutral tokens resolve differently under each. A band with no tone class is a
  bug. Where two same-tone bands meet, a `.divider` hairline carries the boundary.
- Border radius stops at **4px** — except the floating nav pill (16px) and the footer
  chips. The two-tone CTA blocks are square, deliberately.
- Three status colors only — green, amber, red — and each means exactly one thing.
  There is no brand accent, and a status color is never decorative.
- Geist for prose, **Geist Mono for every figure, label, hash and readout.**
- **No em dashes in visible copy.** Use a comma, colon, period, or restructure.
- Anything that looks like product output must *be* product output. No CGI, no renders,
  no AI imagery: real photography (credited) or exported engine output only.

## Where the shared CSS lives

A component moves from a page's inline `<style>` into `styles/site.css` the moment a
second page needs it; anything used by exactly one page stays inline on that page. The
model lists, the metric rail, the product-output figures and the closing CTA are shared.
The landing page's hero, statement, pipeline stages and segment grid are not.

## Deployment

GitHub Pages, with `CNAME` pointing the custom domain at the repo. There is no build step,
so **what is committed is exactly what goes live** — commit carefully, and check the
deployed page after pushing. The only workflow is the live-data refresh, which commits
`data/live/` and nothing else.

Because nothing is compiled, a broken edit ships as-is. Run the tests, serve the site
locally and click through `/`, `/mission-control/` (all four modes), `/reliability/`, `/orbwatch/`,
`/guardian/`, `/demo/`, `/visualization/`, and `/contact/` before pushing.

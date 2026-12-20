# Data sources, terms and credits

The site shows real satellites and real space weather in Live sky and on the
homepage. It never calls these services from a visitor's browser: a scheduled
GitHub Action (`.github/workflows/live-data.yml`, `tools/fetch-live.mjs`)
fetches them, validates every record against the schemas in `sky/schema.js`,
and commits a snapshot to `data/live/`. The pages read only that snapshot. If
a fetch fails or does not validate, the last good copy stays.

| Source | What the site uses | Terms as recorded here | Where it is credited |
|---|---|---|---|
| [CelesTrak](https://celestrak.org/) GP data, `celestrak.org/NORAD/elements/gp.php?GROUP=...&FORMAT=json` (OMM) | Mean orbital elements: the active catalog, space stations, weather and Earth resources groups. Starlink, OneWeb and Iridium are taken from the active set by name. | Free public data, redistributed by CelesTrak from the US Space Force catalog. CelesTrak asks automated clients to fetch each set at most once per update (about every two hours) and not to repeat identical requests; clients that ignore this are blocked. The workflow runs every 4 h at minute 17; the core groups refresh every 4 h and the large LEO set every 12 h: at most four requests per run. Credit to CelesTrak. | Homepage hero card and footer; Live sky panel and every satellite's drawer; the Live data badge text. |
| [NOAA SWPC](https://www.swpc.noaa.gov/) JSON, `services.swpc.noaa.gov` | GOES integral proton flux (>=10 MeV), planetary Kp, solar wind plasma and magnetic field, active alerts. | Work of the US Government, public domain. NOAA asks for credit to NOAA SWPC. Five requests per run. | Homepage hero card (Kp) and footer; Live sky space weather panel; the Live data badge text. |
| Space-Track | Not used. | Its user agreement restricts redistribution to third parties, which a public static site would do. If it is ever added, credentials live only in GitHub Actions secrets and its terms are followed. | |
| [satellite.js](https://github.com/shashwatak/satellite-js) 7.2.0 | SGP4/SDP4 in the browser, vendored in `sky/vendor/` with its licence. | MIT. | Live sky panel credit. |
| Vallado et al., "Revisiting Spacetrack Report #3" (AIAA 2006-6753) | Reference vectors `SGP4-VER.TLE` and `tcppver.out`, as shipped with python-sgp4 2.24, in `tests/fixtures/sgp4/`. | Test fixtures only. python-sgp4 is MIT. | This file and `IMPLEMENTATION.md`. |
| NASA Visible Earth (Blue Marble) | Earth textures in `visualization/img/`. | NASA imagery, public domain, credit NASA. | `visualization/full.html` credits line. |

## What is real, what is a model, what is simulated

Every value on screen carries one of four badges, explained in Help (`?`):

- **Live data**: element sets with their epochs, and space weather readings with their
  time tags, exactly as fetched.
- **Model**: computed in the browser from live inputs. SGP4 positions, ground tracks,
  footprints, passes, the Sun and eclipse, geomagnetic latitude, L-shell, and the
  radiation flux index at each satellite (the parametric model of `sim/environment.js`
  fed live protons and Kp). A calculation, not a measurement.
- **Simulated**: the guided scenario and the sandbox, including every satellite's onboard
  computing telemetry. Real operators do not publish it.
- **Imported**: a visitor's own telemetry in Replay. It stays in their browser.

Vantage is not connected to, does not operate, and has no access to any real satellite
or operator. The pages say so where real satellites are shown.

## Accuracy

SGP4 positions from mean elements carry about 1 km of error at the element epoch for low
Earth orbit, growing by roughly 1 to 3 km per day of element age. Each object shows its
element age and an order-of-magnitude error estimate (1 km + 2 km per day); elements over
3 days old are flagged stale, and a snapshot over 12 hours old raises a banner. The browser
pipeline agrees with python-sgp4 to 0.001° for the objects in the test fixture
(`tests/acceptance-live.cjs`, `tests/fixtures/live/`).

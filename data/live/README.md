# data/live: the live snapshot

Written only by `tools/fetch-live.mjs`, which the **Live data** GitHub Action runs every
four hours. The site reads these files from its own origin; the browser never calls
CelesTrak or NOAA, and no key ever reaches it. Do not edit by hand.

| File | Schema | What |
|---|---|---|
| `manifest.json` | `vantage.live-manifest/1` | Each part's status (`ok`, `kept-previous`, `missing`), fetch time, last attempt, last error, element epoch range, credits. |
| `gp-core.json` | `vantage.gp/1` | Space stations, weather, Earth observation, Iridium, OneWeb. Refreshed every 4 h. |
| `gp-leo.json` | `vantage.gp/1` | Every other active object in low Earth orbit, Starlink included. Refreshed every 12 h. |
| `space-weather.json` | `vantage.spaceweather/1` | GOES integral proton flux (>=10 MeV), planetary Kp, solar wind speed, density and Bz at L1, active alerts. Refreshed every 4 h. |

`vantage.gp/1` rows are columns named in `fields`, the OMM field names CelesTrak uses, plus
`GROUPS`, a bitmask (`sky/schema.js`, `GROUPS`). A row becomes an OMM record again with
`rowToOmm`. Schemas and validators: `sky/schema.js`. Every file here is checked by
`tests/live-data.test.mjs` before the Action commits it.

Sources and terms:

- **CelesTrak** (celestrak.org): public GP data redistributed from the US Space Force
  catalog. Four requests per refresh, at most once per CelesTrak update, as its usage
  guidance asks. Credited wherever positions are shown.
- **NOAA Space Weather Prediction Center** (swpc.noaa.gov): US Government work, public
  domain. Credit: NOAA SWPC.

If a fetch fails or a response does not validate, the previous file stays and the
manifest records the error. A snapshot older than 12 hours is flagged on the site.

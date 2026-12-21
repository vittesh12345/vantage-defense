# Data sources

Every file the benchmark downloads is listed with its URL, size, SHA-256 and retrieval time in `data/raw/MANIFEST.json`. It is written by `download/fetch.py`; the last retrieval was 2026-12-21. That run fetched 277 files (214.5 MB) with 0 missing. The raw files are not committed; `REPRODUCE.md` re-fetches them.

## Historical observations used (category A: measured inputs)

| Dataset | Provider / instrument | Variables used | Units | Sampling | Coverage used | Access | Licence |
|---|---|---|---|---|---|---|---|
| OMNI_HRO_5MIN (CDAWeb) | NASA GSFC SPDF; solar wind from ACE/Wind/IMP 8 time-shifted to the bow-shock nose. SYM-H and AE from WDC Kyoto. GOES integral protons from NOAA GOES EPS/EPEAD, merged by OMNI. | `SYM_H`, `AE_INDEX`, `flow_speed`, `proton_density`, `BZ_GSM`, `PR-FLX_10`, `PR-FLX_30`, `PR-FLX_60` | nT; nT; km/s; cm⁻³; nT; protons cm⁻² sr⁻¹ s⁻¹ (pfu) | 5 min | 2000–2004 (all months), Mar 2015, Sep 2017, Feb 2022 | `https://gov-nasa-hdrl-data1.s3.amazonaws.com/spdf/cdaweb/data/omni/hro_5min/` | US Government work, public. Cite King & Papitashvili (2005) and the SYM-H / GOES providers. |
| OMNI2_H0_MRG1HR (CDAWeb) | NASA GSFC SPDF (OMNI 2). Kp from GFZ, Dst from WDC Kyoto, F10.7 from DRAO/NOAA, GOES protons from NOAA. | `KP` (×10), `DST`, `F10_INDEX`, `V`, `N`, `BZ_GSM`, `PR-FLX_1..60` | –; nT; sfu; km/s; cm⁻³; nT; pfu | 1 h | 2000–2004, 2015, 2017, 2022 | `.../omni/hourly/` | as above |
| SW-All.csv | CelesTrak compilation of GFZ Potsdam Kp/Ap and NOAA/DRAO F10.7 | `KP1..KP8` (3-hourly Kp ×10) | – | 3 h | 1957–present (used for quiet-window selection and for 2024 Kp) | `https://celestrak.org/SpaceData/SW-All.csv` | CelesTrak public data, attribution |
| Historical element sets, archive 1980–2004 | CelesTrak; elements originate from US Space Force / NORAD GP data | Two-line element sets | TLE | as published (median element age at use 1.0 d, 90th percentile 2.2 d) | 196 satellites; 1,286,440 element sets (1,145 failed checksum and are never used) | `https://celestrak.org/NORAD/archives/legacy/*.zip` | CelesTrak public data, attribution |
| SATCAT | CelesTrak | launch date, decay date, owner | – | – | all objects | `https://celestrak.org/pub/satcat.csv` | as above |

**Why the AWS mirror.** `spdf.gsfc.nasa.gov`, `cdaweb.gsfc.nasa.gov`, `omniweb.gsfc.nasa.gov`, `www.ncei.noaa.gov`, `www.ngdc.noaa.gov`, `kp.gfz-potsdam.de`, `wdc.kugi.kyoto-u.ac.jp` and `www.space-track.org` are all blocked by the run host's network policy. NASA's Heliophysics Digital Resource Library mirrors the same CDAWeb files on public AWS storage, and the mirror is reachable. File names and contents are the CDAWeb originals.

**Quality flags and missing data.**
- Fill values (`FILLVAL`) and values outside `VALIDMIN`/`VALIDMAX` become missing (NaN) at ingestion. They are never replaced by numbers in the processed tables.
- Missing fractions by year and variable are in `data/processed/sw_quality.json`. For 2000–2004, the GOES >10 MeV channel is missing 0.09–1.8% of 5-min samples and SYM-H 0%.
- In the replay drivers, gaps of up to 60 min are bridged by interpolation between the neighbouring observations (log-linear for proton flux). Longer gaps hold the last observation.
- The bridged and held sample counts are recorded per window and variable (`replay/<window>.json`, `driver_gaps`). No benchmark window exceeds 0.7% missing for any driver.

## Models (category C: modeled exposure; never presented as measurements)

| Model | Source | Use |
|---|---|---|
| AP8 MAX / AP8 MIN trapped protons >30 MeV | NASA AP8 via IRBEM 5 in SpacePy 0.8.0 | Static trapped-proton climatology on a lat × lon × altitude grid (`radiation/build_ap8_grid.py`) |
| IGRF-13 dipole terms (2000, 2005) | Alken et al. 2021 | Geomagnetic latitude and L-shell of each trajectory |
| Störmer vertical cutoff rigidity | Standard dipole result | Geomagnetic shielding of solar protons and cosmic rays |
| SGP4 | Vallado et al. 2006 via python-sgp4 2.27 (validated against satellite.js 7.2.0) | Propagation of historical element sets |

## Named storms: what exists, what was used, what was excluded

`data/processed/named_events.json` lists, for each storm the brief names, the observations present in the downloaded data and what is missing.

| Storm | Trajectory replay | Observations available | Why excluded from the trajectory benchmark |
|---|---|---|---|
| Halloween, Oct–Nov 2003 | **Yes** (window S20031027, selected by rule) | Kp max 9.0, Dst min −383 nT, SYM-H min −427 nT, >10 MeV max 33,700 pfu | – |
| September 2017 | No | Kp max 8.3, Dst min −122 nT, SYM-H min −144 nT, >10 MeV max 1,297.5 pfu | No time-matched element sets reachable (below) |
| St. Patrick's Day, Mar 2015 | No | Kp max 7.7, Dst min −234 nT, SYM-H min −233 nT, >10 MeV max 6.8 pfu | as above |
| February 2022 (Starlink) | No | Kp max 5.3, Dst min −66 nT, SYM-H min −80 nT; GOES protons not in OMNI after 2020-03 | As above. Also a **drag** event: the satellites re-entered because storm-heated thermosphere raised drag at about 210 km before orbit raising. It was not a processor or radiation failure, drag is not modelled, and nothing in this benchmark suggests Vantage would have prevented it. |
| Gannon, May 2024 | No | Kp max 9.0 (CelesTrak/GFZ) only | As above, and no Dst, SYM-H or GOES record reachable (OMNI mirror ends before 2024; NOAA archives blocked) |

**Why no element sets after 2004.**
- CelesTrak may not redistribute historical element sets after 2004-12-31 (US Public Law 108-136, Sec. 913).
- Later sets come from Space-Track, which needs an account login, or from CelesTrak's e-mail request form, which has a CAPTCHA and sends data to a personal e-mail address.
- The benchmark does not bypass either.
- Propagating today's elements backwards is not allowed by the benchmark rules.
- If element sets for those periods are obtained legitimately, the pipeline accepts them: `datasets/build_tles.py` reads any TLE file placed under `data/raw/celestrak_tle/`.
- In their place, the storm windows were chosen **by rule** from the 2000–2004 span that does have element sets (see `METHODOLOGY.md`). The rule selected Halloween 2003 together with July 2000 (Bastille Day), November 2000, March 2001, September 2001, November 2001 (two storms) and November 2003.

## Satellites

- Each window uses all archive satellites that had launched, had not decayed, and had an element set no more than 3 days before the window start, with element age never above 5 days inside the window.
- That is 143–175 satellites per window: 187 distinct satellites and 2,609 satellite-window trajectories over 17 windows. Each window has 98–113 LEO, 35–52 MEO (GPS, LAGEOS), 4–9 GEO (GOES) and 1–2 HEO.
- Their historical orbits are the only thing taken from them.
- **No satellite in the benchmark carried the simulated processors.** These are not operational spacecraft telemetry, and being in the archive does not mean a satellite was operating at the time.

# Methodology

Predefined before any evaluation run. Code references are relative to `benchmark/`.

## Question

Under recorded historical space weather, along the real orbits of real satellites, how does the existing Vantage decision engine compare with credible conventional strategies at keeping a simulated on-board AI payload productive, correct and within its energy budget?

## Pipeline

1. **Download** (`download/fetch.py`): the public datasets, with provenance (`DATA_SOURCES.md`).
2. **Ingest** (`datasets/build_spaceweather.py`, `datasets/build_tles.py`): fill values become missing values; TLE checksums are verified.
3. **Select windows** (`datasets/select_events.py`) by fixed rules:
   - **Storm**: a cluster of days on which GOES >10 MeV flux was ≥ 1000 pfu (NOAA S3), or SYM-H was ≤ −250 nT.
     - Days within 2 days of each other form one cluster.
     - Clusters are scored by max(log10(p10/10)/3, |SYM-H|/450).
     - The 8 highest-scoring clusters are used.
     - Each window runs from 24 h before the first qualifying 5-min sample to 72 h after it (96 h).
   - **Quiet**: a 72-h window with every 3-h Kp ≤ 2.0, SYM-H ≥ −30 nT, GOES >10 MeV < 1 pfu and ≥ 90% data present. The lowest-mean-Kp window in each half-year is used.
   - **Split**: windows that start in 2000 are **calibration**; 2001–2004 windows are **evaluation**. Only evaluation windows are pooled into headline results.
   - Result: 6 evaluation storms (2001-03-30, 2001-09-23, 2001-11-03, 2001-11-22, 2003-10-27 Halloween, 2003-11-19) and 7 evaluation quiet windows. Calibration: 2 storms (July 2000, November 2000) and 2 quiet windows.
4. **Trajectories** (`orbital/build_trajectories.py`):
   - Satellites come from SGP4 propagation of the most recent element set whose epoch is at or before each instant. Element age is ≤ 5 days, and a set is required within 3 days before the window.
   - Samples are taken every 60 s, with cubic Hermite interpolation in the engine.
   - Eclipse uses a conical umbra; geomagnetic latitude and L-shell use the IGRF dipole.
5. **Environment** (`sim/track.js`, `radiation/build_ap8_grid.py`): per satellite and time step, a modeled flux index is the sum of three parts:
   - transmitted solar protons (recorded GOES fluxes, Störmer cutoff with storm suppression from recorded SYM-H, Earth shadow);
   - AP8 trapped protons;
   - a GCR term.

   See `ASSUMPTIONS.md` C1–C8.
6. **Replay** (`replay/run.mjs`): the site's engine (`sim/`) runs at its native 5-s step with:
   - historical positions;
   - the modeled environment;
   - the hardware profile;
   - 24 independent hosted payloads per run, one per real trajectory.

   Radiation-induced latch-ups and model-weight corruptions are drawn once per seed from the true flux along each trajectory. They are identical for every policy (common random numbers). SEFIs and SDCs come from the engine's own Poisson upset process, which uses counter-based random numbers keyed by seed, satellite and step, and is also common across policies.

## Policies

| Code | Policy | What it knows |
|---|---|---|
| A | No intervention (hardware protections only) | nothing |
| B | Conventional FDIR (`sim/baseline.js`, ride-out) | telemetry at ground passes |
| C | Conservative suspend (`sim/baseline.js`, safe-payload) | B, plus NOAA S1 alerts from recorded GOES data (3 samples ≥ 10 pfu, issued 15 min later) |
| D | Static TMR redundancy + B | as B |
| E | Tuned autonomous FDIR + resource-aware scheduler (`policies/baselines.mjs`) | on-board telemetry; thresholds tuned on calibration windows (`experiments/tune_e.py`) |
| V | Vantage (`sim/vantage.js`, `sim/decision.js`), unchanged, repository defaults | on-board telemetry, its datasheet beliefs, GOES/SYM-H as of 5 min ago (persistence forecast for its 30-min look-ahead) |

**No leakage.** No policy can read future space weather, future faults or truth parameters:
- In replay mode any flux request for a time after the current step is answered from the drivers as last observed (`sim/track.js`).
- The test `no leakage` changes all recorded space weather after time t1 and checks that every satellite's state at t1 is unchanged (`tests/replay.test.mjs`).
- Vantage's rollout `mode: 'truth'` is never used by a policy.

**Vantage's costs** are charged in the engine's physics:
- verification compute, which costs heat and power;
- crosslink power, bandwidth, transfer drops and aborts (crosslinked arm only);
- downtime of power cycles, reloads and safe mode;
- workloads lost in flight;
- the assumed 0.5 W decision-computation overhead.

False alarms are incidents whose ground-truth check finds no matching fault. "No valid action" stays possible; the count is reported.

## Arms

| Arm | Hardware | Windows | Groups of 24 trajectories | Seeds |
|---|---|---|---|---|
| main | Orin NX class | 13 evaluation | storms 4, quiet 2 (disjoint) | 30 |
| calib | Orin NX class | 4 calibration | 1 | 10 |
| hw-agx | AGX Orin class | 13 evaluation | 1 | 30 |
| hw-fpga | radiation-tolerant FPGA | 13 evaluation | 1 | 30 |
| sens-* (13 arms) | Orin NX class | Halloween 2003, Nov 2001, 2 quiet | 1 | 10 |
| xlink (HYPOTHETICAL) | Orin NX class | as sens | 1, as one crosslinked fleet | 10 |

## Metrics (per run, summed over its 24 satellites)

| Metric | Definition |
|---|---|
| downtime | satellite-hours with the processor not computing (rebooting, power-cycling, tripped, off) |
| availability | 1 − downtime / satellite-hours |
| completion rate | correct delivered results / input tasks arrived |
| lost inputs | input tasks dropped (buffer overflow, lost in a crash) |
| SDC rate | undetected corrupted results / results delivered |
| undetected errors | corrupted results delivered (ground truth) |
| MTTD | mean time from a radiation-induced latch-up or weight corruption to its first detection (detection/action event); undetected faults are counted separately |
| MTTR | mean time from those faults to recovery, plus thermal-trip-to-restart times |
| thermal shutdowns | hardware thermal trips |
| energy | total satellite energy, Wh, plus decision-computation overhead |
| verification overhead | mean share of compute spent on verification |
| migration success | completed / (completed + aborted) workload transfers (crosslinked arm only) |
| communication overhead | crosslink energy, Wh, and GB transferred |
| false-positive rate | Vantage incidents with no matching ground-truth fault / incidents |
| correct outputs per Wh | correct results / energy |
| time over temperature | satellite-hours above the 85 °C operating limit |

Improvement % = (baseline − Vantage) / baseline × 100 for lower-is-better metrics, computed on totals. The sign is flipped for higher-is-better metrics, so positive always means Vantage is better. If the baseline total is zero the improvement is **undefined**: it is reported as such, with the raw values.

## Statistics

- Comparisons are paired on (window, group, seed).
- 95% CIs use a hierarchical cluster bootstrap: windows, then groups within windows, then seeds within groups. There are 2000 resamples for the main arm and 1000 for the others.
- Satellites inside a run, seeds of a group and groups of a window are never treated as independent.
- Reported:
  - pooled values;
  - per-unit median, worst and best;
  - the share of units where Vantage is worse;
  - results per window, per storm/quiet, per hardware profile and per sensitivity arm.
- Calibration windows are reported separately.

## Counts

Event, trajectory, run, fault, decision and invalid-action counts are computed from the run files into `SUMMARY.json` (`counts`) and reported in `BENCHMARK_REPORT.md`.

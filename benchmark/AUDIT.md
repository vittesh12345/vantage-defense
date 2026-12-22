# Phase 1 audit: the existing simulator before the historical benchmark

Scope: `sim/` (engine, physics, environment, orbit, hardware, decision, vantage, baseline, guard, maintenance, metrics), `sky/` (live data, SGP4), `IMPLEMENTATION.md`, `sim/README.md`, `tests/`. Audited on branch `claude/historical-benchmark` from `main` at 9bb8baa.

## 1. What is real and what is synthetic in the existing simulator

| Input | Status in the existing guided simulation | Where |
|---|---|---|
| Satellite positions | **Synthetic.** A Walker 24/3/1 constellation at 650 km and 53°, or 24 circular orbits seeded from real public elements (`sky/seed.js`) but propagated as circular two-body orbits with J2 node drift. No SGP4 in the engine, no drag, no eccentricity. | `sim/orbit.js`, `sim/state.js` |
| Space weather | **Synthetic.** Scenario solar particle events are scripted (`faults.js` `spe`: start, severity, 10-min rise, 4-h decay). The live mode maps current GOES protons to a severity, but the guided demo uses scripted events. | `sim/environment.js`, `sim/faults.js`, `sky/spaceweather.js` |
| Radiation environment | **Parametric index**, dimensionless (1.0 = quiet low latitude). It has a Gaussian SAA blob, a smoothstep cosmic-ray latitude term and an SPE term above a severity-dependent cutoff. The code says "NOT AE9/AP9 or CREME96". | `sim/environment.js` |
| Hardware | **Illustrative.** Vendors A, B and C are hypothetical, with invented parameters. Each has a datasheet set and a deliberately different truth set, and the file says these gaps are invented. | `sim/hardware.js` |
| Faults | **Scripted** (heat pipe, latch-up, weights, runaway, ISL, battery, array, spare, ground outage) plus a radiation upset process (Poisson in flux index × seuRate). Latch-up and weight corruption happen only when scripted, never from radiation. | `sim/faults.js`, `sim/physics.js` |
| Workloads | **Simulated** task streams named after EO applications (wildfire, flood, vessel, methane, ...). The rates are set from a share of host capacity. | `sim/workloads.js`, `sim/state.js` |
| Ground contact, crosslinks | **Modeled** from geometry. All 24 satellites are assumed able to exchange workloads over crosslinks. | `sim/network.js` |

The live sky view (`sky/`) does use real data: CelesTrak GP elements with vendored satellite.js SGP4, and NOAA SWPC JSON. None of it feeds the guided reliability comparison.

## 2. Assumptions: supported vs needing validation

Supported by physics or standard practice: the radiative plate balance and lumped thermal RC; Arrhenius ageing as a form; the coupling between verification overhead and compute, heat and power; Poisson upsets proportional to flux × cross-section; the latency of conventional ground operations, which follows real pass-based practice.

Needing validation, all invented or uncalibrated:
- every hardware number, including upset rates per flux unit, SDC and SEFI fractions, and thermal resistance;
- the SPE time profile and the cutoff;
- the SAA shape and amplitude;
- the ISL hazard model;
- the 20–30 min ground review delays;
- the assumption that any pair of satellites can exchange workloads.

## 3. Ways the existing comparison can favour Vantage

1. **Future-information leak in the look-ahead.**
   - `decision.js:259` clones the true space-weather state (`structuredClone(S.sw)`, including the scripted SPE start, rise, decay and peak) into every rollout.
   - `decision.js:474` (`fluxForecast`) evaluates `radiationAt(..., S.sw, S.t + s)` along the future orbit.
   - Vantage's 30-minute look-ahead therefore knows how the scripted event will evolve, including its decay.
   - The comment says "future solar events are not" known, but the evolution of an event already under way is.
   - **Benchmark fix:** in historical replay mode every flux request later than the current step is answered from drivers frozen at the last observation available at the current step (5-min latency), which is a persistence forecast (`sim/track.js`, `trackFlux`).
2. **The baseline's alert reads the scripted truth.** `baseline.js:41-51` issues the conventional alert at `S.sw.spe.start + 15 min` and ends it from the true profile. This is not favourable to Vantage, but it is not observational either. **Benchmark fix:** the alert follows recorded GOES >10 MeV flux (NOAA S1 rule: three 5-min samples ≥ 10 pfu).
3. **The baseline has no detectors that a modern operator would have.**
   - No known-answer tests, so corrupted weights are "not noticed".
   - No current-residual latch-up detection.
   - Restarts wait 20 min after a trip is seen at a pass.
   - These are stated design choices, but they make the conventional side weak on exactly the faults the guided scenario injects.
   - **Benchmark fix:** baseline E (tuned autonomous FDIR + resource-aware scheduler) has KAT, latch detection, immediate restart, adaptive verification and a thermal governor, with thresholds tuned on calibration windows only.
4. **The guided scenario is built around faults Vantage has tools for:**
   - a heat-pipe leak that a trend detector catches;
   - a latch-up the baseline cannot see;
   - corrupted weights the baseline never checks;
   - an SPE whose future Vantage partly knows.
   Its headline results (for example 99.99% vs 97.77% vs 70.76% mission data preserved, `IMPLEMENTATION.md:489`, and the guided demo's lower downtime) are outcomes of that scenario. They are **not used, targeted or reproduced** by this benchmark.
5. **Workload migration is available to every pair of satellites.** Unrelated satellites from different operators cannot exchange workloads. **Benchmark fix:** the primary arm runs with **no crosslinks**. A clearly labelled hypothetical crosslinked-fleet arm is reported separately.
6. **Datasheet/truth gaps.** The gaps are invented and benefit a policy that learns from operational history. **Benchmark fix:** the nominal arm uses no hidden gap (truth = datasheet ± 5% unit spread for every policy). A hidden-gap arm is a labelled sensitivity case.
7. **Energy accounting.** Vantage's on-board decision computation is not charged in the engine. **Benchmark fix:** an assumed 0.5 W per satellite is charged to Vantage (0.1 W to E). It is swept in the sensitivity analysis.

## 4. Future-information leakage: complete list checked

| Channel | Existing engine | Historical mode |
|---|---|---|
| Future space weather in look-ahead | Leaks (above) | Persistence of last observation, 5-min latency |
| Scripted fault schedule | Read only by `faults.js` (truth); `vantage.js:263` explicitly skips `fault:injected` | Same; the radiation-fault schedule is applied to truth only |
| Truth hardware parameters | Policies use `beliefParams`/datasheet; `rollout(mode='truth')` is used only for scoring | Unchanged; truth mode is never called by a policy |
| Future positions | Known from the orbit (legitimate: an ephemeris prediction) | SGP4 track positions (legitimate, from element sets that existed at the time; the window's later element sets are used for later instants only) |
| Incident ground truth | `inc.truth` is attached at close, for scoring only | Unchanged |

## 5. Tests found

- 68 unit tests (`node --test tests/*.test.mjs`) and four acceptance suites (`tests/run-all.sh`). All pass on this branch after the replay hooks were added. The hooks are inert unless a run passes `cfg.track`, `cfg.hardware`, `cfg.noCrosslinks` or a registered policy name.
- None of the existing tests exercise historical inputs. New tests are in `benchmark/tests/`.

## Findings from the executed benchmark (added after the runs; the engine was not changed)

- **Latch-up detection threshold is absolute.** `sim/maintenance.js` flags a latch-up when the smoothed current residual exceeds 12 W for 20 s, a value sized for the site's default 380 W processor (`sim/hardware.js`). The benchmark's micro latch-up draws 15% of the part's maximum power (3.75 W on the Orin NX class, 9 W on the AGX class), so Vantage detected none of them (0 of 75 and 0 of 50). Baseline E uses a threshold relative to the part (8% of maximum power) and detected all of them.
- **Verification guard goes below the conventional default.** On these parts the guard set verification to about 0.04% of compute, against the 13% default that policies A, B and C keep, so Vantage let through more transient wrong outputs than doing nothing (2,405 against 319 in the main arm).
- Both are reported in BENCHMARK_REPORT.md. Fixing either requires a new, pre-registered run; the published results are for the engine as committed.

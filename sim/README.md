# sim/: the constellation simulation engine

One deterministic engine that every interactive part of the site runs on: Mission Control,
the live constellation on the homepage, the computed chain and incident explorer on the
Reliability page, the corpus builder in `tools/`, and the tests in `tests/`. Plain ES
modules, no dependencies, the same files in the browser and in Node 20+.

Nothing on the site plays back a recording. Every number a visitor sees is read off a
running simulation or off records the simulation produced.

## What each part is, honestly

Every module states its class in its header comment, and the pages show the same labels.

| Label | Meaning | Where |
|---|---|---|
| SIMULATED PHYSICS | Equations of a physical process with stated, illustrative parameters. Not flight-validated. | `orbit.js`, `environment.js`, `physics.js`, `network.js` |
| MATHEMATICAL MODEL | An estimator or predictor with a closed form: least squares, prognosis, rate models. No training. | `maintenance.js`, `workloads.js`, look-ahead in `decision.js` |
| RULES-BASED POLICY | Stated rules and weights. Adjustable, inspectable, not learned. | `guard.js`, `decision.js`, `vantage.js`, `baseline.js` |
| EXPERIMENTAL LEARNING | Conjugate Bayesian updating from structured incident records. Statistics, not a neural network. | `learning.js`, `belief.js` |
| ILLUSTRATIVE PARAMETERS | Hypothetical hardware from hypothetical vendors A, B and C. No real product is implied. | `hardware.js` |

There is no trained AI model anywhere in this directory, and nothing claims there is.

## Truth and belief

Every satellite has two parameter sets (`hardware.js`):

- **truth**: what the simulated hardware actually does. Physics runs on this.
- **datasheet**: what its vendor says. This is all Vantage may know about the hardware
  before it has flown.

The gaps between them are deliberate and disclosed on `/reliability/`: Vendor A's
accelerator upsets 1.6x its ground-test rate and recovers from a hang 1.5x slower, Vendor
B's cold spare starts 78% of the time against 98% on paper, Vendor C's heat path is 12%
worse and its processor upsets 1.25x as often, and crosslink drops at long range are 2.6x
the link model.

Vantage sees only noisy telemetry (`sat.tm`), the datasheet, and what the incident history
has taught it (`belief.js`). Its look-ahead runs the same physics equations in
**expected mode**: the believed parameters instead of the truth, and expected upset rates
instead of sampled particle hits. Predictions therefore come from the world's own physics
but from what Vantage knows, and they can be wrong in exactly the ways the datasheet is
wrong. The incident records measure how wrong.

## A heat path that keeps degrading

A failing heat pipe does not settle at a new value: it keeps losing fluid, and the
resistance between chip and radiator keeps rising. The recursive least-squares estimate
forgets old data slowly enough to be steady, so it trails a moving value (10 to 15% low
within an hour at the `spare` preset's growth). `maintenance.js` therefore also fits a
straight line to the logarithm of the measured resistance over the last 20 minutes of
computing, in 30-second blocks, and reports the slope (a growth rate) with a standard
error:

- reported at three standard errors and kept at one and a half, so it does not flicker;
- only when both halves of the window show the same rate, and a jump in the resistance
  restarts the history, so a fault that appears all at once is not read as one that keeps
  worsening;
- the line carried to the present replaces the trailing estimate, and carries on while
  the processor is off and nothing is measured.

The thermal prognosis, the look-ahead behind every recovery option and the thermal
utilization cap all run the resistance forward at that rate, and the diagnosis states it
as a doubling time with a 90% interval. Measured on injected faults: rates within about
12% of the hidden truth, the current resistance within 1%, found 6 to 22 minutes after
onset; no false trend in 1,876 satellite-hours of healthy fleets or on 16 injected steps.

In the `spare` preset (heat path degrading at a hidden 0.6 per hour, crosslink terminal
dead, spare failed in storage), over one orbit: growth found at T+09:30 (0.57 per hour),
the spare tried and failed, utilization capped at 16% and then 15%, protective safe mode
with no valid option at T+88:30, escalation. 0 s above the 85 °C operating limit, peak
76.6 °C. Before the growth term the same preset spent 20 minutes above the limit, and over
three orbits it cycled through five incidents.

## One step

A step is five simulated seconds (`engine.js`):

1. scheduled fault injections land on the true state,
2. slow hardware processes advance (a degrading heat pipe keeps degrading),
3. orbits, sunlight and the radiation field are recomputed for every satellite, and the
   crosslink graph every 30 s,
4. timed releases fire and workload transfers move data,
5. each satellite's compute, power, thermal, protection and aging physics runs on its
   hidden true parameters,
6. sensors produce noisy telemetry,
7. the operating policy (Vantage, or conventional operations) reads the telemetry and acts,
8. history is recorded for the charts.

The engine never decides anything. Policies decide; physics responds.

## The coupled chain

The three disciplines are one loop, not three tools. In the guided scenario
(`scenarios.js`, `GUIDED`, seed 20260921) every link below is computed:

```
radiation rises            environment.js   solar particle event over the polar cap
 -> verification rises     guard.js         ABFT to duplicate-and-compare on a critical workload
 -> utilization rises      physics.js       47% to 84%: the same results, computed twice
 -> power and heat rise    physics.js       213 W to 328 W, junction climbing
 -> maintenance flags it   maintenance.js   heat path identified at 3.1x datasheet, trip in minutes
 -> nodes are evaluated    decision.js      23 candidates, 11 pass capacity, energy, radiation, route
 -> options are simulated  decision.js      30-minute look-ahead per option, hard constraints, utility
 -> the workload moves     network.js       16 GB checkpoint over 2 laser hops, link drops on the way
 -> recovery is watched    vantage.js       closed when the junction is back under limits
 -> the incident is filed  incidents.js     structured record: conditions, options, outcome, error
 -> the record teaches     learning.js      posterior on vendor behaviour feeds the next decision
```

## Modules

| File | Responsibility |
|---|---|
| `rng.js` | Counter-based generator `rand(seed, a, b, c)` for physics draws, mulberry32 for setup. No `Math.random()` anywhere. |
| `constants.js` | Physical constants (SI unless named). |
| `orbit.js` | Circular Kepler orbits with J2 nodal drift, rotating Earth, solar ephemeris, cylindrical eclipse, line of sight, ground-station passes. Walker 24/3/1 at 650 km, 53°. |
| `environment.js` | Radiation flux index: galactic cosmic rays by geomagnetic latitude, the South Atlantic Anomaly, solar particle events with a moving cutoff latitude (and an optional storm shift of that cutoff, `cutoffShiftDeg`). Parametric, not AE9/AP9. In Live sky the same model is fed live GOES protons and Kp (`sky/spaceweather.js`). |
| `hardware.js` | Three vendor profiles with datasheet and truth parameters, operating limits (85 °C warn, 100 °C trip), link model. |
| `workloads.js` | 26 AI workloads as task streams with finite buffers; verification modes (none, ABFT checksums, duplicate and compare, triplicate and vote) with their compute cost and coverage. |
| `state.js` | Builds the world as plain data, so a whole world can be `structuredClone`d. Takes optional real orbits (`cfg.orbits`, from `sky/seed.js`) in place of the Walker pattern. |
| `physics.js` | Per-satellite compute, radiation upsets, power, two-node thermal network, battery, DVFS throttle, thermal and overcurrent trips, watchdog, undervoltage shed, aging. Truth mode and expected mode share one code path. |
| `network.js` | Crosslink geometry, range-dependent data rate and drop hazard, widest-path routing (the fewest hops among equally fast routes), transfers that can stall and re-acquire. |
| `faults.js` | Fault catalog and injection onto the true state. Faults never notify the policy. |
| `maintenance.js` | Recursive least squares on the junction heat balance, the growth rate of a heat path that keeps degrading, thermal and power prognosis along the real orbit, power and utilization residuals, known-answer tests. Sees telemetry only. |
| `belief.js` | Datasheet + live estimates + learned corrections: the parameters Vantage plans with. |
| `guard.js` | Radiation-aware computing: per workload, the cheapest verification that keeps escaped errors under tolerance at the measured flux, with hysteresis. |
| `decision.js` | Option generation, 30-minute look-ahead rollouts, hard constraints, weighted utility (`PRIORITIES`), transfer margin, no-valid-action fallback, the written rationale. A transfer already under way keeps its workload on the sender until it is expected to arrive, and its destination reserves capacity for it until then; routes use only working crosslink terminals. Each forecast gives `pHeld`, the probability that the action holds over its satellites and horizon. |
| `vantage.js` | The Vantage policy: detection to incident, confirmation, diagnosis text from the numbers, decision, execution, monitoring, re-decision, closing with measured outcome against prediction. Plans awaiting operator approval carry a state revision and are planned again if anything changed first; approvals are logged with their time. Each executed action's forecast is observed over its own satellites and horizon. |
| `baseline.js` | Conventional operations, built to be competent: fixed checksums, onboard FDIR load shed, a ground team acting at passes after review. Doctrines `ride-out` and `safe-payload`. |
| `metrics.js` | Every reported outcome, counted from the physics: results correct and corrupted (ground truth), inputs lost, downtime, time over limit, trips, energy, transfers, health. Every input that arrives is delivered, still queued, or lost; nothing in the engine creates or destroys one (tested in every preset). A crash loses only an attempt in flight, and only once in a step however many shutdowns follow; verification rejects only results completed in the same step, and bad-weight output is counted after verification, once. Corrupted results are also counted per processor. |
| `compare.js` | Three worlds in lockstep from one seed: Vantage, ride-out, payload-off. Every injection goes into all three. |
| `scenarios.js` | `GUIDED` and nine `PRESETS`. A scenario is initial conditions plus injections: what happens to the constellation, never what anyone does about it. |
| `incidents.js` | Incident record schema `vantage.incident/1` (with the executed option, any operator override, and each action's forecast and what its window showed), the calibration rule (`calibrationSample`), lessons from what was executed, similarity search, action statistics, the browser store (one `localStorage` key per record, `vantage.incident.v1:<id>`, so tabs never rewrite each other's records; a record refused by full storage is kept for the visit and saved with the next record that fits). |
| `learning.js` | Sufficient statistics from records, conjugate posteriors (Gamma-Poisson upset rate, Beta spare start, log-mean reboot time, Gamma link drops), the hidden truth for scoring. |
| `telemetry.js` | Imported telemetry, schema `vantage.telemetry/1` ([docs/telemetry-schema.md](../docs/telemetry-schema.md)): CSV and JSON parsing, suggested column mapping, unit conversion, row-level validation with fixes, the template, the export format. Touches no network and no storage. |
| `replay.js` | Imported telemetry through `vantageStep`: the file's channels become `sat.tm` on the 5 s grid, detectors run only on the channels present, gaps pause them, and every decision stays a recommendation. Precomputes the whole timeline. |

## Using it

```js
import { Simulation } from './sim/engine.js';
import { presetConfig, GUIDED } from './sim/scenarios.js';
import { Comparison } from './sim/compare.js';

const sim = new Simulation(presetConfig('guided'));   // Vantage operating
sim.on((ev) => { if (ev.type === 'decision') console.log(ev); });
sim.runUntil(900);                                       // simulated seconds
sim.inject('latchup', 2);                                // a failure, now, on SAT-03
sim.runFor(600);
console.log(sim.metrics().tasks, sim.series(0, ['Tj', 'util']));

const cmp = new Comparison(presetConfig('guided'));     // with and without Vantage
while (cmp.t < GUIDED.horizonSec) cmp.step();
```

Configuration (`DEFAULTS` in `engine.js`): `seed`, `policy` (`vantage` or `baseline`),
`doctrine` (`ride-out` or `safe-payload`), `priorities` (`balanced`, `mission`, `hardware`,
`energy`), `approval` (`auto` or `operator`), `learned` (a posterior from `learning.js`, or
`null` for datasheets only), `pre` (conditions before the run), `injections`
(`[{ t, type, sat, params }]`), `epochMs` (the run's start time), `orbits` (24 circular
orbits `{ altKm, incDeg, raanDeg, argLatDeg, name, norad }`, or `null` for Walker 24/3/1).

Fault types: `spe`, `heatpipe`, `latchup`, `array`, `battery`, `isl`, `weights`, `runaway`,
`backup`, `ground`. Recovery actions: continue, repeat (checksum and re-execute instead of
duplication), reduce, transfer, backup, defer, power-cycle, reload-weights, kill-runaway,
restart, and protective safe mode, which is used only when nothing else is valid.

## Determinism

Identical seed, configuration and injections produce an identical run, bit for bit, on a
given JavaScript engine. Every
random draw in the physics is addressed by (seed, satellite, step, channel), so the
Vantage world and the conventional worlds see the same particle hits at the same instants
(common random numbers): the only difference between them is the operator. A user's
injections, setting changes and approvals are logged with their time, and injections replay
exactly. `clone()` continues identically to the original.
All of this is under test.

Across engines the guarantee does not hold. Node 22 (V8 12.4) and Chromium 158 return
different last bits for most transcendental functions (`Math.pow`, `exp`, `log`, `sin`,
`cos`, `atan2`, even `x ** 4`; `sqrt` and `hypot` agree). Temperatures differ by about
1e-14 after the first step and the look-ahead amplifies it: in the guided scenario Node
scores every option about 2.5 points higher than Chromium (the chosen transfer 81.6
against 79.0). The decision, its timing and every reported result are the same. Safari
and Firefox use other math libraries and can differ the same way; computing these
functions in the engine from basic arithmetic would remove the difference.

## Data and tools

`tools/build-corpus.mjs` generates the Reliability Engine's simulated training data:

```bash
node tools/build-corpus.mjs              # 90 one-hour episodes, master seed 20261219
EPISODES=30 node tools/build-corpus.mjs  # a quicker, smaller corpus
```

It writes `data/incident-corpus.json` (the records), `data/reliability-posterior.json`
(what was learned) and `data/learning-experiment.json` (every episode run twice, with and
without history, on identical seeds). Every record carries `simulated: true`.

## Real data around the engine

The engine stays a simulator; real data reaches it at three edges, each labelled where it
is shown.

- **Real orbits** (sandbox, Orbits menu). `sky/seed.js` takes 24 Iridium or OneWeb
  satellites from the Live sky snapshot, three planes of eight, and turns each SGP4 state at
  the snapshot time into a circular orbit for `cfg.orbits`. Only the orbits are real:
  everything on board stays simulated. Against SGP4, 9 km at the epoch and 50 km after an
  hour (`tests/seed.test.mjs`).
- **Live space weather** (Live sky). `sky/spaceweather.js` sets this module's solar event
  severity from GOES protons (0.25 per decade above 1 pfu) and shifts the cutoff one degree
  per Kp unit above 3. The result is a model fed by live inputs, not a measurement.
- **Imported telemetry** (Replay). `telemetry.js` and `replay.js`, above. The file replaces
  the sensors; the detectors, the incident manager and the decision engine are unchanged.
  Hooks in `vantage.js` (`ctx.detectionFilter`, `ctx.skipGuard`, `ctx.plannedUtil`,
  `reviewRecommendations`) are inert outside a replay.

Real satellites themselves (positions, tracks, passes, sunlight) are computed in `sky/`
with SGP4 (satellite.js 7.2.0, vendored), not in this directory.

## Tests

```bash
node --test tests/*.test.mjs        # engine, SGP4, snapshots, pipeline, seed, importer, replay: 68 tests
node tests/acceptance.cjs           # guided scenario and sandbox, end to end (Playwright)
node tests/acceptance-live.cjs      # Live sky on the fixed snapshot in tests/fixtures/live
node tests/acceptance-ux.cjs        # text floor, hero, tour, keyboard, motion, layouts
node tests/acceptance-replay.cjs    # import, fix, replay, scrub, storage
```

## Performance

About 0.26 ms per step for the 24-satellite world in Node 22 on a cloud container: one
full orbit (1,172 steps) in about 0.3 s, the three-world comparison in about 0.45 s. The
browser runs the guided scenario at 30x with time to spare.

## Known limits

- Fidelity is that of a mission-design tool: circular orbits, no drag, parametric
  radiation, a two-node thermal model. Right for one-orbit reliability scenarios, not for
  flight operations.
- A heat path that keeps degrading is forecast from its measured growth rate (see
  below), which needs about 8 minutes of computing data and restarts after a step change.
  The forecast assumes the growth continues at the measured rate, including while the
  processor is off.
- With 90 episodes the crosslink posterior sits at 1.75x [1.22, 2.37] against a hidden
  2.6x: the prior still holds it back. More episodes, or a weaker prior, close the gap.
- The learning experiment's gains are real but mixed: fewer corrupted results and fewer
  failed actions with history, slightly more energy (verification rises sooner once the
  learned upset rate is higher) and no significant change in resolution rate. The page
  reports all of it.
- Calibration is scored only on windows that end inside a one-hour episode, so the
  98-minute power forecasts are never scored. Both arms forecast slightly cautiously
  (93.7% and 95.1% held forecast, 96.8% held).

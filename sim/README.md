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
 -> nodes are evaluated    decision.js      23 candidates, 8 pass capacity, energy, radiation, route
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
| `environment.js` | Radiation flux index: galactic cosmic rays by geomagnetic latitude, the South Atlantic Anomaly, solar particle events with a moving cutoff latitude. Parametric, not AE9/AP9. |
| `hardware.js` | Three vendor profiles with datasheet and truth parameters, operating limits (85 °C warn, 100 °C trip), link model. |
| `workloads.js` | 26 AI workloads as task streams with finite buffers; verification modes (none, ABFT checksums, duplicate and compare, triplicate and vote) with their compute cost and coverage. |
| `state.js` | Builds the world as plain data, so a whole world can be `structuredClone`d. |
| `physics.js` | Per-satellite compute, radiation upsets, power, two-node thermal network, battery, DVFS throttle, thermal and overcurrent trips, watchdog, undervoltage shed, aging. Truth mode and expected mode share one code path. |
| `network.js` | Crosslink geometry, range-dependent data rate and drop hazard, widest-path routing, transfers that can stall and re-acquire. |
| `faults.js` | Fault catalog and injection onto the true state. Faults never notify the policy. |
| `maintenance.js` | Recursive least squares on the junction heat balance, thermal and power prognosis along the real orbit, power and utilization residuals, known-answer tests. Sees telemetry only. |
| `belief.js` | Datasheet + live estimates + learned corrections: the parameters Vantage plans with. |
| `guard.js` | Radiation-aware computing: per workload, the cheapest verification that keeps escaped errors under tolerance at the measured flux, with hysteresis. |
| `decision.js` | Option generation, 30-minute look-ahead rollouts, hard constraints, weighted utility (`PRIORITIES`), transfer margin, no-valid-action fallback, the written rationale. |
| `vantage.js` | The Vantage policy: detection to incident, confirmation, diagnosis text from the numbers, decision, execution, monitoring, re-decision, closing with measured outcome against prediction. |
| `baseline.js` | Conventional operations, built to be competent: fixed checksums, onboard FDIR load shed, a ground team acting at passes after review. Doctrines `ride-out` and `safe-payload`. |
| `metrics.js` | Every reported outcome, counted from the physics: results correct and corrupted (ground truth), inputs lost, downtime, time over limit, trips, energy, transfers, health. |
| `compare.js` | Three worlds in lockstep from one seed: Vantage, ride-out, payload-off. Every injection goes into all three. |
| `scenarios.js` | `GUIDED` and nine `PRESETS`. A scenario is initial conditions plus injections: what happens to the constellation, never what anyone does about it. |
| `incidents.js` | Incident record schema `vantage.incident/1`, lessons, similarity search, action statistics, the browser store (`localStorage` key `vantage.incidents.v1`). |
| `learning.js` | Sufficient statistics from records, conjugate posteriors (Gamma-Poisson upset rate, Beta spare start, log-mean reboot time, Gamma link drops), the hidden truth for scoring. |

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
(`[{ t, type, sat, params }]`).

Fault types: `spe`, `heatpipe`, `latchup`, `array`, `battery`, `isl`, `weights`, `runaway`,
`backup`, `ground`. Recovery actions: continue, repeat (checksum and re-execute instead of
duplication), reduce, transfer, backup, defer, power-cycle, reload-weights, kill-runaway,
restart, and protective safe mode, which is used only when nothing else is valid.

## Determinism

Identical seed, configuration and injections produce an identical run, bit for bit. Every
random draw in the physics is addressed by (seed, satellite, step, channel), so the
Vantage world and the conventional worlds see the same particle hits at the same instants
(common random numbers): the only difference between them is the operator. A user's
injections are logged and replay exactly. `clone()` continues identically to the original.
All of this is under test.

## Data and tools

`tools/build-corpus.mjs` generates the Reliability Engine's simulated training data:

```bash
node tools/build-corpus.mjs              # 90 one-hour episodes, master seed 20261219
EPISODES=30 node tools/build-corpus.mjs  # a quicker, smaller corpus
```

It writes `data/incident-corpus.json` (the records), `data/reliability-posterior.json`
(what was learned) and `data/learning-experiment.json` (every episode run twice, with and
without history, on identical seeds). Every record carries `simulated: true`.

## Tests

```bash
node --test tests/*.test.mjs     # engine: 16 tests, about 4 s
node tests/acceptance.cjs        # the site end to end in a headless browser (Playwright)
```

## Performance

About 0.26 ms per step for the 24-satellite world in Node 22 on a cloud container: one
full orbit (1,172 steps) in about 0.3 s, the three-world comparison in about 0.45 s. The
browser runs the guided scenario at 30x with time to spare.

## Known limits

- Fidelity is that of a mission-design tool: circular orbits, no drag, parametric
  radiation, a two-node thermal model. Right for one-orbit reliability scenarios, not for
  flight operations.
- The thermal prognosis assumes the identified heat path stays where it is. In the `spare`
  preset the heat path keeps degrading, the crosslink terminal is dead and the spare fails
  to start, so Vantage re-decides repeatedly (repeat, continue, reduce), reaches protective
  safe mode with no valid option at T+66:30, closes the incident as failed at T+86:00 and
  escalates a second one. No trip occurs, but the junction spends about 20 minutes above
  the 85 °C operating limit (peak 88.5 °C) because each utilization cap lags the growing
  resistance. A degradation-trend term in the prognosis is the fix.
- With 90 episodes the crosslink posterior sits at 1.69x [1.10, 2.37] against a hidden
  2.6x: the prior still holds it back. More episodes, or a weaker prior, close the gap.
- The learning experiment's gains are real but mixed: fewer corrupted results and fewer
  failed actions with history, slightly more energy (verification rises sooner once the
  learned upset rate is higher) and no significant change in resolution rate. The page
  reports all of it.

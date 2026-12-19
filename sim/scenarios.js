/* Scenario definitions. A scenario is initial conditions plus a schedule of
   fault injections: it says what happens TO the constellation, never what
   the constellation or Vantage does about it. Every outcome is computed. */

export const GUIDED = Object.freeze({
  key: 'guided',
  label: 'Solar storm over a degrading node',
  seed: 20260921,
  phaseOffsetDeg: 33,
  focusSat: 0,
  pre: [{ type: 'heatpipe', sat: 0, params: { factor: 3, growthPerHour: 0.5 } }],
  injections: [{ t: 300, type: 'spe', params: { severity: 0.85 } }],
  horizonSec: 5862, // one orbit
  summary: 'SAT-01 is losing heat-pipe fluid. Nobody has noticed. Five minutes in, a solar particle event floods the northern polar cap just as SAT-01 flies into it with a critical wildfire-detection workload.',
});

export const PRESETS = [
  {
    key: 'quiet',
    label: 'Quiet orbit',
    summary: 'Nominal constellation, quiet space weather. Inject any failure yourself.',
    pre: [],
    injections: [],
  },
  {
    key: 'guided',
    label: GUIDED.label,
    summary: GUIDED.summary,
    phaseOffsetDeg: GUIDED.phaseOffsetDeg,
    pre: GUIDED.pre,
    injections: GUIDED.injections,
    focusSat: 0,
  },
  {
    key: 'storm',
    label: 'Severe solar storm',
    summary: 'A severity-1.0 solar particle event two minutes in. No hardware faults: watch radiation-aware computing raise and lower protection across the whole fleet as satellites cross the polar caps.',
    pre: [],
    injections: [{ t: 120, type: 'spe', params: { severity: 1.0 } }],
  },
  {
    key: 'weights',
    label: 'Silent model corruption',
    summary: 'An upset corrupts the stored weights of the maritime vessel detector on SAT-09. Every result is now wrong the same way, so duplicate-and-compare cannot see it.',
    pre: [],
    injections: [{ t: 120, type: 'weights', sat: 8 }],
    focusSat: 8,
  },
  {
    key: 'latchup',
    label: 'Micro latch-up',
    summary: 'A heavy ion triggers a latch-up on SAT-03. It draws too little current to trip the rail limiter and damages the processor for as long as it persists.',
    pre: [],
    injections: [{ t: 120, type: 'latchup', sat: 2 }],
    focusSat: 2,
  },
  {
    key: 'spare',
    label: 'The spare that will not start',
    summary: 'SAT-07 has a degrading heat path, a failed crosslink terminal, and a cold-spare processor that has failed in storage. Nobody knows about the spare until it is asked to start.',
    pre: [{ type: 'backup', sat: 6 }, { type: 'isl', sat: 6 }, { type: 'heatpipe', sat: 6, params: { factor: 3.4, growthPerHour: 0.6 } }],
    injections: [{ t: 120, type: 'spe', params: { severity: 0.9 } }],
    focusSat: 6,
  },
  {
    key: 'power',
    label: 'Power shortfall',
    summary: 'A solar-array string on SAT-14 opens while its battery is already degraded. The shortfall shows in eclipse.',
    pre: [{ type: 'battery', sat: 13, params: { capacity: 0.25 } }],
    injections: [{ t: 120, type: 'array', sat: 13, params: { loss: 0.85 } }],
    focusSat: 13,
  },
  {
    key: 'no-way-out',
    label: 'No way out',
    summary: 'SAT-01 again, but its crosslink terminal has also failed. It cannot move its work, has no spare, and the storm makes every local option unsafe. Watch Vantage say so.',
    phaseOffsetDeg: GUIDED.phaseOffsetDeg,
    pre: [{ type: 'heatpipe', sat: 0, params: { factor: 3, growthPerHour: 0.5 } }, { type: 'isl', sat: 0 }],
    injections: [{ t: 300, type: 'spe', params: { severity: 0.85 } }],
    focusSat: 0,
  },
  {
    key: 'runaway',
    label: 'Runaway process',
    summary: 'A flight-software process on SAT-11 spins in a loop and holds a third of the processor.',
    pre: [],
    injections: [{ t: 120, type: 'runaway', sat: 10 }],
    focusSat: 10,
  },
];

export function presetConfig(key, overrides = {}) {
  const p = PRESETS.find((x) => x.key === key) || PRESETS[0];
  return {
    seed: overrides.seed ?? GUIDED.seed,
    phaseOffsetDeg: p.phaseOffsetDeg ?? 0,
    pre: p.pre.map((f) => ({ ...f, params: { ...(f.params || {}) } })),
    injections: p.injections.map((f) => ({ ...f, params: { ...(f.params || {}) } })),
    ...overrides,
  };
}

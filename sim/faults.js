/* Fault catalog and injection. Faults change the TRUE state of the simulated
   world. Nothing here tells the Vantage policy that a fault happened: it has
   to notice from telemetry, exactly as it would in orbit. The injection log
   is ground truth, used afterwards to score whether the diagnosis was right. */

export const FAULTS = {
  spe: {
    label: 'Solar particle event',
    kind: 'environment',
    scope: 'global',
    desc: 'A solar eruption floods the polar caps with energetic protons. Satellites at high geomagnetic latitude see upset rates rise by two orders of magnitude.',
    params: { severity: 0.85 },
  },
  heatpipe: {
    label: 'Heat-pipe degradation',
    kind: 'hardware',
    scope: 'sat',
    desc: 'Working fluid loss in the processor heat pipes raises the thermal resistance between the chip and the radiator, and it keeps rising.',
    params: { factor: 3, growthPerHour: 0.25 },
  },
  latchup: {
    label: 'Processor latch-up',
    kind: 'hardware',
    scope: 'sat',
    desc: 'A heavy ion triggers a parasitic short inside the processor. A micro-latch-up draws too little extra current to trip the rail limiter, and it slowly destroys the part until power is cycled.',
    params: { watts: 32 },
  },
  array: {
    label: 'Solar array string failure',
    kind: 'hardware',
    scope: 'sat',
    desc: 'A string of solar cells opens. Generation drops for the rest of the mission.',
    params: { loss: 0.45 },
  },
  battery: {
    label: 'Battery cell degradation',
    kind: 'hardware',
    scope: 'sat',
    desc: 'Cell failures cut usable battery capacity. Eclipse is where it shows.',
    params: { capacity: 0.35 },
  },
  isl: {
    label: 'Crosslink terminal failure',
    kind: 'hardware',
    scope: 'sat',
    desc: 'The optical terminal stops tracking. The satellite can no longer exchange data with its neighbours.',
    params: {},
  },
  weights: {
    label: 'Corrupted model weights',
    kind: 'software',
    scope: 'sat',
    desc: 'An upset in non-protected memory corrupts the stored model weights. Every inference is now wrong in the same way, so duplicate-and-compare cannot see it.',
    params: {},
  },
  runaway: {
    label: 'Runaway process',
    kind: 'software',
    scope: 'sat',
    desc: 'A flight-software process spins in a loop and holds a large share of the processor. Heat and power rise with no work to show for it.',
    params: { util: 0.35 },
  },
  backup: {
    label: 'Latent spare-processor failure',
    kind: 'hardware',
    scope: 'sat',
    desc: 'The cold-spare processor has failed in storage. Nobody knows until it is asked to start.',
    params: {},
  },
  ground: {
    label: 'Ground network outage',
    kind: 'operations',
    scope: 'global',
    desc: 'The ground segment is unavailable. Nothing that needs an operator can happen until it returns.',
    params: { minutes: 120 },
  },
};

/* Apply a fault to the true state. Returns the logged injection record. */
export function applyFault(S, f, emit) {
  const def = FAULTS[f.type];
  if (!def) throw new Error(`unknown fault ${f.type}`);
  const params = { ...def.params, ...(f.params || {}) };
  const rec = { id: S.faultLog.length + 1, type: f.type, sat: f.sat ?? null, t: S.t, params };
  // the state changed under any plan still waiting for approval
  S.rev = (S.rev || 0) + 1;
  const sat = f.sat != null ? S.sats[f.sat] : null;
  switch (f.type) {
    case 'spe':
      S.sw.spe = { start: S.t, severity: params.severity, riseSec: params.riseSec ?? 600, decaySec: params.decaySec ?? 4 * 3600, peakIndex: params.peakIndex ?? 150 };
      break;
    case 'heatpipe':
      sat.rjpMult = Math.max(sat.rjpMult, params.factor);
      sat.rjpGrowth = params.growthPerHour;
      break;
    case 'latchup':
      if (sat.P.selSusceptible === false) { rec.noEffect = 'hardware is latch-up immune'; break; }
      // an unpowered processor cannot latch up
      if (sat.mode === 'off' || sat.mode === 'tripped' || sat.mode === 'power-cycle') { rec.noEffect = 'processor rail is unpowered'; break; }
      sat.latchW = params.watts;
      break;
    case 'array':
      sat.arrayHealth *= 1 - params.loss;
      break;
    case 'battery':
      sat.battHealth = Math.min(sat.battHealth, params.capacity);
      sat.soc = Math.min(sat.soc, 1);
      break;
    case 'isl':
      sat.islOk = false;
      break;
    case 'weights': {
      const hosted = S.wls.filter((w) => w.host === sat.idx).sort((a, b) => b.crit - a.crit);
      if (hosted[0]) { hosted[0].weightsBad = true; rec.wid = hosted[0].id; } else rec.noEffect = 'no workload hosted';
      break;
    }
    case 'runaway':
      sat.runawayU = params.util;
      break;
    case 'backup':
      sat.backupDead = true;
      if (!sat.P.backup) rec.noEffect = 'no spare processor fitted';
      break;
    case 'ground':
      S.groundOutageUntil = S.t + params.minutes * 60;
      break;
    default:
      break;
  }
  S.faultLog.push(rec);
  emit('fault:injected', sat, { type: f.type, params, label: def.label });
  return rec;
}

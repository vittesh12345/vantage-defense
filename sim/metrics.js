/* Measured outcomes. Every number the results screen shows comes from here,
   read off the state of a finished (or running) simulation. Nothing is
   estimated or assumed: tasks are counted as they flow through the physics,
   corrupted results are ground truth from the upset process, energy is
   integrated power. */

import { COMPUTING } from './physics.js';

function blank() {
  return { arrived: 0, delivered: 0, correct: 0, corrupt: 0, caught: 0, lost: 0, backlog: 0, gapSec: 0 };
}

export function metrics(S) {
  const all = blank();
  const byCrit = { 1: blank(), 2: blank(), 3: blank() };
  for (const w of S.wls) {
    for (const m of [all, byCrit[w.crit]]) {
      m.arrived += w.arrived;
      m.delivered += w.delivered;
      m.correct += Math.max(0, w.delivered - w.corrupt);
      m.corrupt += w.corrupt;
      m.caught += w.caught;
      m.lost += w.lost;
      m.backlog += w.backlog;
      m.gapSec += w.gapSec || 0;
    }
  }
  let procWh = 0, islWh = 0, totalWh = 0, trips = 0, sefi = 0, throttleSec = 0, overLimitSec = 0, downSec = 0;
  let hMin = 1, hSum = 0, computing = 0;
  for (const sat of S.sats) {
    procWh += sat.energy.procWh;
    islWh += sat.energy.islWh;
    totalWh += sat.energy.totalWh;
    trips += sat.counters.trips;
    sefi += sat.counters.sefi;
    throttleSec += sat.counters.throttleSec;
    overLimitSec += sat.counters.overLimitSec;
    downSec += sat.counters.downSec || 0;
    hMin = Math.min(hMin, sat.health);
    hSum += sat.health;
    if (COMPUTING.has(sat.mode)) computing += 1;
  }
  const transfers = { done: 0, aborted: 0, active: 0, drops: 0 };
  for (const tr of S.transfers) {
    if (tr.state === 'done') transfers.done += 1;
    else if (tr.state === 'aborted') transfers.aborted += 1;
    else transfers.active += 1;
    transfers.drops += tr.drops;
  }
  const inc = { total: 0, open: 0, resolved: 0, failed: 0, escalated: 0, dismissed: 0 };
  for (const i of S.incidents) {
    inc.total += 1;
    if (i.state === 'resolved') inc.resolved += 1;
    else if (i.state === 'failed') inc.failed += 1;
    else if (i.state === 'escalated') inc.escalated += 1;
    else if (i.state === 'dismissed') inc.dismissed += 1;
    else inc.open += 1;
  }
  const n = S.sats.length;
  return {
    t: S.t,
    tasks: all,
    crit: byCrit,
    preserved: all.arrived > 0 ? 1 - all.lost / all.arrived : 1,
    energy: { procWh, islWh, totalWh },
    trips, sefi, throttleSec, overLimitSec, downSec,
    health: { min: hMin, mean: hSum / n, bySat: S.sats.map((s) => s.health) },
    computing,
    transfers,
    incidents: inc,
  };
}

/* Side-by-side difference between two metric sets, framed as the
   questions an operator asks. Sign conventions: positive = better for A. */
export function contrast(a, b) {
  return {
    tasksCompleted: { a: a.tasks.correct, b: b.tasks.correct, delta: a.tasks.correct - b.tasks.correct },
    critCompleted: { a: a.crit[3].correct, b: b.crit[3].correct, delta: a.crit[3].correct - b.crit[3].correct },
    errorsDelivered: { a: a.tasks.corrupt, b: b.tasks.corrupt, delta: b.tasks.corrupt - a.tasks.corrupt },
    errorsCaught: { a: a.tasks.caught, b: b.tasks.caught },
    dataLost: { a: a.tasks.lost, b: b.tasks.lost, delta: b.tasks.lost - a.tasks.lost },
    preserved: { a: a.preserved, b: b.preserved },
    downtimeMin: { a: a.downSec / 60, b: b.downSec / 60, delta: (b.downSec - a.downSec) / 60 },
    gapMin: { a: a.crit[3].gapSec / 60, b: b.crit[3].gapSec / 60 },
    energyWh: { a: a.energy.totalWh, b: b.energy.totalWh, delta: b.energy.totalWh - a.energy.totalWh },
    procWh: { a: a.energy.procWh + a.energy.islWh, b: b.energy.procWh + b.energy.islWh },
    reassigned: { a: a.transfers.done, b: b.transfers.done },
    trips: { a: a.trips, b: b.trips },
    healthMin: { a: a.health.min, b: b.health.min },
    healthMean: { a: a.health.mean, b: b.health.mean },
  };
}

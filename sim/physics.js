/* Per-satellite physics: compute, radiation upsets, power, thermal, hardware
   protection and aging. SIMULATED PHYSICS.

   One code path serves two purposes:

   - TRUTH mode (ctx.expected = false): the simulated world. Particle upsets
     are sampled from the counter-based generator, parameters are the unit's
     hidden truth values, and every number a visitor sees comes from here.
   - EXPECTED mode (ctx.expected = true): Vantage's look-ahead model. The same
     equations run with the parameters Vantage BELIEVES (datasheet values,
     telemetry estimates, learned corrections), and the random processes are
     replaced by their expected values: an upset rate becomes an accumulated
     hazard instead of a coin flip. Predictions therefore come from the same
     physics as the world, but from what Vantage knows rather than from what
     is true.

   Hardware protections in this file (DVFS throttle, thermal trip,
   overcurrent trip, watchdog reboot, undervoltage shed) exist on every
   satellite whether or not Vantage is running. They are the conventional
   last line of defence Vantage is compared against, not part of Vantage. */

import { rand, poissonFromUniform, randNormal, CH } from './rng.js';
import { VERIF } from './workloads.js';
import { LIMITS, ENV_LOAD, AGING } from './hardware.js';
import { SIGMA_SB, KELVIN, K_BOLTZ_EV } from './constants.js';
import { exp } from './dmath.js';

const DRAIN_SEC = 180;   // the scheduler works a backlog off over ~3 minutes
const BACKUP_SEU_SCALE = 0.05; // the cold spare is radiation-hardened

export const COMPUTING = new Set(['primary', 'backup']);
/* Modes in which the processor rail is unpowered. Removing power clears a
   latch-up, so no latch-up current can flow in these. */
export const RAIL_OFF = new Set(['off', 'tripped', 'power-cycle']);
const NO_RESERVATIONS = Object.freeze([]);

/* A corrupted result reaches users: counted on the workload, and on the
   processor that produced it by the workload's criticality, so a forecast
   over a set of satellites can be observed over those satellites whichever
   workloads come and go during its window. */
function deliverCorrupt(sat, w, n) {
  w.corrupt += n;
  sat.counters.corrupted[w.crit] += n;
}

/* A crash loses the input being processed, if there is one: it leaves the
   buffer and is counted as lost, so every input is counted exactly once
   (arrived = delivered + still buffered + lost). Only a workload that was
   given processor time this step has an attempt in flight; an input still
   waiting in its queue survives the crash. An attempt is lost once: a
   second shutdown in the same step (a thermal trip, then safe mode) finds
   nothing left in flight. */
export function loseInFlight(w) {
  if (!(w.alloc > 0) || w.flightLost) return 0;
  w.flightLost = true;
  const l = Math.min(1, Math.max(0, w.backlog));
  w.lost += l;
  w.backlog -= l;
  return l;
}

export function capacityCU(sat, P) {
  if (sat.mode === 'primary') return P.capCU;
  if (sat.mode === 'backup' && P.backup) return P.capCU * P.backup.capFrac;
  return 0;
}

export function utilCap(sat) {
  return Math.min(sat.cmdCap, sat.throttled ? 0.5 : 1);
}

export function processorPower(sat, P, util) {
  switch (sat.mode) {
    case 'primary': return P.pIdleW + (P.pMaxW - P.pIdleW) * util;
    case 'backup': return P.backup ? P.backup.pIdleW + (P.backup.pMaxW - P.backup.pIdleW) * util : 0;
    case 'backup-start': return P.backup ? P.backup.pIdleW : 0;
    case 'rebooting': return P.pIdleW * 0.6;
    default: return 0; // tripped, off, power-cycle
  }
}

/* Timed mode transitions: reboots finishing, a spare finishing its start
   sequence, a power cycle completing, a load shed ending. */
export function advanceModes(ctx, sat, P, wls) {
  const t = ctx.t;
  if (sat.mode === 'rebooting' && t >= sat.modeUntil) {
    sat.mode = sat.onBackup ? 'backup' : 'primary';
    ctx.emit('compute:reboot-done', sat);
  } else if (sat.mode === 'power-cycle' && t >= sat.modeUntil) {
    sat.mode = 'primary';
    sat.onBackup = false;
    ctx.emit('power:cycle-done', sat);
  } else if (sat.mode === 'backup-start' && t >= sat.modeUntil) {
    let ok;
    if (ctx.expected) ok = true; // success probability is carried separately in look-ahead
    else ok = !sat.backupDead && rand(ctx.seed, sat.idx, ctx.k, CH.BACKUP_START) < P.backup.pStart;
    // the spare reports how its start sequence ended (telemetry)
    sat.backupStart = { t, ok };
    if (ok) {
      sat.mode = 'backup';
      sat.onBackup = true;
      ctx.emit('compute:backup-online', sat);
    } else {
      sat.backupDead = true;
      sat.onBackup = false;
      sat.mode = sat.primaryAvailable ? 'primary' : 'off';
      ctx.emit('compute:backup-failed', sat);
    }
  } else if (sat.mode === 'off' && sat.offReason === 'undervoltage' && sat.soc > 0.30) {
    sat.mode = sat.onBackup ? 'backup' : 'primary';
    sat.offReason = null;
    ctx.emit('power:restored', sat);
  }
  // reloading weights finishes
  for (const w of wls) {
    if (w.host === sat.idx && w.state === 'reload' && t >= w.reloadUntil) {
      w.state = 'run';
      w.weightsBad = false;
      ctx.emit('compute:weights-reloaded', sat, { wid: w.id });
    }
  }
}

/* Compute: arrivals, utilisation, allocation by criticality, processing,
   buffer overflow, and the radiation upset process. Returns utilisation. */
export function computeStep(ctx, sat, P, wls) {
  const dt = ctx.dt;
  let C = capacityCU(sat, P);
  const seuRate = (sat.mode === 'backup' ? BACKUP_SEU_SCALE : 1) * P.seuRate;
  const upsetMean = seuRate * sat.flux.total * dt / 3600;

  // expected-mode functional-interrupt downtime shrinks usable capacity
  if (ctx.expected && C > 0) {
    const sefiPerSec = seuRate * sat.flux.total / 3600 * P.fSefi;
    C *= 1 / (1 + sefiPerSec * P.rebootSec);
  }

  const hosted = [];
  for (const w of wls) if (w.host === sat.idx) hosted.push(w);

  // arrivals land in every hosted buffer regardless of processing state
  for (const w of hosted) {
    w.arrived += w.rate * dt;
    w.backlog += w.rate * dt;
  }

  const running = hosted.filter((w) => w.state === 'run');
  const ucap = utilCap(sat);
  let util = 0;
  // alloc: processor time this step; stepDone: attempts completed this step,
  // the only results verification can still reject; flightLost: this step's
  // attempt has already been lost to a crash
  for (const w of hosted) { w.alloc = 0; w.stepDone = 0; w.flightLost = false; }

  if (C > 0) {
    const phantom = sat.runawayU * C;
    let demand = phantom;
    const want = new Map();
    for (const w of running) {
      const ov = VERIF[w.verif].overhead;
      const tasks = Math.min(w.backlog / dt, w.rate + w.backlog / DRAIN_SEC);
      const cu = Math.max(0, tasks) * w.taskWork * ov;
      want.set(w, cu);
      demand += cu;
    }
    // forecasts only (see rollout): capacity reserved for workloads on their
    // way here, claimed at their criticality like running work. It draws
    // power and heats the processor, but holds no data yet, so radiation
    // upsets are shared out over the work actually running (utilWork).
    const reserved = sat.reserved || NO_RESERVATIONS;
    for (const r of reserved) demand += r.cu;
    util = Math.min(ucap, demand / C);
    let avail = Math.max(0, util * C - Math.min(phantom, util * C));
    let resGranted = 0;
    for (const crit of [3, 2, 1]) {
      const group = running.filter((w) => w.crit === crit);
      let gDemand = group.reduce((s, w) => s + want.get(w), 0), gRes = 0;
      for (const r of reserved) if (r.crit === crit) gRes += r.cu;
      gDemand += gRes;
      if (gDemand <= 0) continue;
      const f = Math.min(1, avail / gDemand);
      for (const w of group) w.alloc = want.get(w) * f;
      resGranted += gRes * f;
      avail -= gDemand * f;
    }
    const utilWork = util - resGranted / C;
    for (const w of running) {
      const ov = VERIF[w.verif].overhead;
      const done = Math.min(w.backlog, w.alloc * dt / (w.taskWork * ov));
      w.backlog -= done;
      w.delivered += done;
      w.stepDone = done;
      if (ctx.expected && w.alloc > 0) {
        // expected crash losses: a functional interrupt loses the attempt in
        // flight, and only a workload with processor time has one
        const sefi = Math.min(w.backlog, upsetMean * P.fSefi);
        w.lost += sefi;
        w.backlog -= sefi;
      }
    }

    // radiation upsets
    const totalAlloc = running.reduce((s, w) => s + w.alloc, 0);
    if (ctx.expected) {
      const sdc = upsetMean * P.fSdc * utilWork;
      if (totalAlloc > 0) {
        for (const w of running) {
          const share = w.alloc / totalAlloc;
          const cov = VERIF[w.verif].coverage;
          const e = sdc * share;
          w.caught += e * cov;
          if (!VERIF[w.verif].corrects) {
            // a result that fails its check is rejected and recomputed: it is
            // not a delivery. Only this step's attempts are still unchecked.
            const r = Math.min(w.stepDone, e * cov);
            w.stepDone -= r;
            w.delivered -= r;
            w.backlog += r;
          }
          // an escaped upset corrupts a result, unless bad weights already
          // corrupt every result (counted below, once)
          if (!w.weightsBad) deliverCorrupt(sat, w, e * (1 - cov));
        }
      }
      sat.hSefi = (sat.hSefi || 0) + upsetMean * P.fSefi;
    } else {
      const n = poissonFromUniform(upsetMean, rand(ctx.seed, sat.idx, ctx.k, CH.UPSET_COUNT));
      for (let j = 0; j < n; j++) {
        const uk = rand(ctx.seed, sat.idx, ctx.k, CH.UPSET_KIND * 1000 + j);
        if (uk < P.fSefi) {
          // functional interrupt: the processor hangs and the watchdog reboots it
          sat.counters.sefi += 1;
          for (const w of running) loseInFlight(w);
          sat.mode = 'rebooting';
          sat.modeUntil = ctx.t + P.rebootSec;
          ctx.emit('compute:sefi', sat, { rebootSec: P.rebootSec });
          break;
        } else if (uk < P.fSefi + P.fSdc * utilWork && totalAlloc > 0) {
          // silent data corruption in an active computation
          const ut = rand(ctx.seed, sat.idx, ctx.k, CH.UPSET_TARGET * 1000 + j) * totalAlloc;
          let acc = 0, w = running[running.length - 1];
          for (const r of running) { acc += r.alloc; if (ut <= acc) { w = r; break; } }
          const cov = VERIF[w.verif].coverage;
          if (rand(ctx.seed, sat.idx, ctx.k, CH.UPSET_DETECT * 1000 + j) < cov) {
            w.caught += 1;
            sat.counters.sdcCaught += 1;
            if (!VERIF[w.verif].corrects) {
              // rejected and recomputed: the failed attempt is not a delivery
              // (bounded by the attempts completed this step)
              const r = Math.min(1, w.stepDone);
              w.stepDone -= r;
              w.delivered -= r;
              w.backlog += r;
            }
            ctx.emit('compute:sdc-caught', sat, { wid: w.id, verif: w.verif });
          } else {
            if (!w.weightsBad) deliverCorrupt(sat, w, 1); // bad weights: counted below, once
            sat.counters.sdcEscaped += 1;
            ctx.emit('compute:sdc-escaped', sat, { wid: w.id, verif: w.verif });
          }
        }
      }
    }
    // weights known to be bad corrupt every result that passes verification
    // (common-mode: redundancy cannot see it). Credited after rejections, so
    // a rejected attempt is not counted, and only once per result.
    for (const w of running) if (w.weightsBad) deliverCorrupt(sat, w, w.stepDone);
  }

  // buffer overflow: the oldest input is dropped
  for (const w of hosted) {
    if (w.backlog > w.bufferCap) {
      const over = w.backlog - w.bufferCap;
      w.lost += over;
      w.backlog = w.bufferCap;
      if (!ctx.expected && over > 0.5 && !w.overflowing) {
        w.overflowing = true;
        ctx.emit('compute:buffer-overflow', sat, { wid: w.id });
      }
    } else if (w.overflowing && w.backlog < w.bufferCap * 0.8) {
      w.overflowing = false;
    }
  }

  sat.util = sat.mode === 'primary' || sat.mode === 'backup' ? util : 0;
  sat.pProc = processorPower(sat, P, sat.util);
  return util;
}

export function powerStep(ctx, sat, P, wls = []) {
  const dt = ctx.dt;
  const gen = sat.sunlit ? P.arrayW * sat.arrayHealth * 0.93 : 0;
  const heater = sat.heater ? P.heaterW : 0;
  const load = P.busW + heater + sat.pProc + sat.latchW + sat.islW;
  const cap = P.battWh * sat.battHealth;
  let dWh = (gen - load) * dt / 3600;
  dWh = dWh > 0 ? dWh * 0.95 : dWh / 0.95;
  sat.soc = Math.max(0, Math.min(1, sat.soc + dWh / cap));
  sat.gen = gen;
  sat.load = load;
  sat.energy.procWh += (sat.pProc + sat.latchW) * dt / 3600;
  sat.energy.islWh += sat.islW * dt / 3600;
  sat.energy.totalWh += load * dt / 3600;
  // bus undervoltage: the power subsystem sheds the payload by itself
  if (sat.soc < LIMITS.socSafe && (COMPUTING.has(sat.mode) || sat.mode === 'backup-start')) {
    sat.mode = 'off';
    sat.offReason = 'undervoltage';
    for (const w of wls) if (w.host === sat.idx && w.state === 'run') loseInFlight(w);
    ctx.emit('power:undervoltage', sat);
  }
}

export function thermalStep(ctx, sat, P) {
  const dt = ctx.dt;
  const Rjp = P.Rjp * sat.rjpMult;
  const qJ = sat.pProc + sat.latchW;
  const flow = (sat.Tj - sat.Tp) / Rjp;
  sat.Tj += dt / P.Cj * (qJ - flow);
  const TpK = sat.Tp + KELVIN;
  const env = (sat.sunlit ? ENV_LOAD.sunWm2 : ENV_LOAD.eclWm2) * P.radArea;
  const rej = P.eps * SIGMA_SB * P.radArea * TpK * TpK * TpK * TpK;
  const heater = sat.heater ? P.heaterW : 0;
  sat.Tp += dt / P.Cp * (flow + P.busW + heater + sat.islW + env - rej);
  if (sat.Tp < LIMITS.tHeaterOn) sat.heater = true;
  else if (sat.Tp > LIMITS.tHeaterOn + 5) sat.heater = false;
}

/* Conventional hardware protection. Present in BOTH policies. */
export function protectionStep(ctx, sat, P, wls) {
  if (COMPUTING.has(sat.mode)) {
    if (!sat.throttled && sat.Tj >= LIMITS.tThrottle) {
      sat.throttled = true;
      ctx.emit('thermal:throttle', sat, { Tj: sat.Tj });
    } else if (sat.throttled && sat.Tj < LIMITS.tWarn) {
      sat.throttled = false;
      ctx.emit('thermal:unthrottle', sat, { Tj: sat.Tj });
    }
    if (sat.Tj >= LIMITS.tTrip) {
      sat.mode = 'tripped';
      sat.throttled = false;
      sat.counters.trips += 1;
      sat.health = Math.max(0, sat.health - AGING.tripDamage);
      for (const w of wls) if (w.host === sat.idx && w.state === 'run') loseInFlight(w);
      ctx.emit('thermal:trip', sat, { Tj: sat.Tj });
    }
  }
  if (sat.latchW >= 80 && sat.mode !== 'power-cycle' && sat.mode !== 'off' && sat.mode !== 'tripped') {
    // a hard latch-up draws enough current to trip the rail's own limiter
    sat.latchW = 0;
    sat.mode = 'power-cycle';
    sat.modeUntil = ctx.t + 20;
    for (const w of wls) if (w.host === sat.idx && w.state === 'run') loseInFlight(w);
    ctx.emit('power:overcurrent-trip', sat);
  }
}

export function agingStep(ctx, sat) {
  const dt = ctx.dt;
  if (sat.mode !== 'off' && sat.mode !== 'tripped' && sat.mode !== 'power-cycle') {
    const TjK = sat.Tj + KELVIN;
    const acc = exp(AGING.Ea / K_BOLTZ_EV * (1 / 333.15 - 1 / TjK));
    sat.health -= AGING.k60 * acc * dt;
  }
  if (sat.latchW > 0) sat.health -= AGING.latchDamagePerSecPer40W * (sat.latchW / 40) * dt;
  if (sat.health < 0) sat.health = 0;
}

/* Telemetry as Vantage receives it: noisy sensors, not the true state. */
export function senseStep(ctx, sat) {
  const s = ctx.seed, i = sat.idx, k = ctx.k;
  const tm = sat.tm;
  tm.t = ctx.t;
  tm.Tj = sat.Tj + 0.25 * randNormal(s, i, k, CH.SENSOR_TJ);
  tm.Tp = sat.Tp + 0.25 * randNormal(s, i, k, CH.SENSOR_TP);
  tm.pProc = (sat.pProc + sat.latchW) * (1 + 0.01 * randNormal(s, i, k, CH.SENSOR_P));
  tm.util = sat.util; // the scheduler reads its own utilisation exactly
  tm.flux = sat.flux.total * (1 + 0.05 * randNormal(s, i, k, CH.SENSOR_FLUX));
  tm.soc = sat.soc;
  tm.gen = sat.gen;
  tm.load = sat.load;
  tm.mode = sat.mode;
}

/* Full truth-or-expected step for one satellite (geometry already updated). */
export function stepSatellite(ctx, sat, P, wls) {
  advanceModes(ctx, sat, P, wls);
  computeStep(ctx, sat, P, wls);
  powerStep(ctx, sat, P, wls);
  thermalStep(ctx, sat, P);
  protectionStep(ctx, sat, P, wls);
  // a rail that is off (undervoltage shed, thermal trip, safe mode, power
  // cycle) carries no current, and losing power clears a latch-up
  if (RAIL_OFF.has(sat.mode)) sat.latchW = 0;
  agingStep(ctx, sat);
}

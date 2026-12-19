/* Recovery decisions. MATHEMATICAL MODEL (model-predictive look-ahead) +
   RULES-BASED POLICY (hard constraints, weighted utility).

   For an incident, Vantage builds every applicable recovery option, then
   evaluates each one by running the satellite physics forward for thirty
   minutes with that option applied: the same equations as the simulated
   world, fed with what Vantage believes (datasheet, telemetry estimates,
   learned history, a heat path that keeps degrading at its measured rate)
   rather than with the hidden truth, and with random upsets replaced by
   their expected values. Each option comes back with a
   predicted reliability, energy cost, time to a safe state, mission impact
   and hardware damage. Options that break a hard constraint are invalid. The
   valid option with the highest weighted utility is selected; a transfer
   must beat the best local option by a margin, because moving a workload has
   costs and risks the numbers cannot fully see. If no option is valid,
   Vantage says so, falls back to protective safe mode, and escalates.

   Nothing here is a trained model. The utility weights are a stated policy,
   adjustable in the sandbox. */

import { stepSatellite, loseInFlight, COMPUTING } from './physics.js';
import { updateGeometry } from './state.js';
import { stepTransfers, widestPath, newTransfer, pathState, linkHazard } from './network.js';
import { beliefParams, linkHazardScale } from './belief.js';
import { heatPath } from './maintenance.js';
import { applyGuard, chooseVerification } from './guard.js';
import { LIMITS, LINK } from './hardware.js';
import { VERIF, TOLERANCE, BUFFER_MIN } from './workloads.js';
import { normalCdf } from './rng.js';
import { radiationAt } from './environment.js';
import { eciAt, eciToEcef, earthAngle, geodetic, geomagLat } from './orbit.js';
import { exp, log10 } from './dmath.js';

export const ACTIONS = {
  continue: { label: 'Continue processing', short: 'CONTINUE', generic: true },
  repeat: { label: 'Repeat the computation', short: 'REPEAT', generic: true },
  reduce: { label: 'Reduce processor utilization', short: 'REDUCE', generic: true },
  transfer: { label: 'Transfer the workload', short: 'TRANSFER', generic: true },
  backup: { label: 'Activate backup processor', short: 'BACKUP', generic: true },
  defer: { label: 'Defer the workload', short: 'DEFER', generic: true },
  'power-cycle': { label: 'Power-cycle the processor', short: 'POWER CYCLE' },
  'reload-weights': { label: 'Reload model weights', short: 'RELOAD' },
  'kill-runaway': { label: 'Restart the runaway process', short: 'KILL PROC' },
  restart: { label: 'Restart the processor', short: 'RESTART' },
  'safe-mode': { label: 'Protective safe mode', short: 'SAFE MODE' },
};

/* Utility weights: reliability (the action works, no trip, no corrupted
   results), throughput (output delivered on time, weighted by criticality),
   energy (marginal watt-hours the action costs), recovery (time back to a
   safe state), damage (hardware health spent) and margin (spare capacity
   left on the busiest node involved, so the fix survives the next
   radiation pass). A stated policy, not a learned one. */
export const PRIORITIES = {
  balanced: { label: 'Balanced', rel: 0.35, thru: 0.25, energy: 0.10, recovery: 0.10, damage: 0.10, margin: 0.10 },
  mission: { label: 'Mission first', rel: 0.30, thru: 0.40, energy: 0.05, recovery: 0.10, damage: 0.05, margin: 0.10 },
  hardware: { label: 'Hardware first', rel: 0.25, thru: 0.15, energy: 0.10, recovery: 0.15, damage: 0.25, margin: 0.10 },
  energy: { label: 'Energy first', rel: 0.30, thru: 0.20, energy: 0.30, recovery: 0.05, damage: 0.10, margin: 0.05 },
};

export const HORIZON = 1800;
export const POWER_HORIZON = 5880;
const ROLL_DT = 10;
const TRANSFER_MARGIN = 2;
const LOCK_SEC = 1800;
export const CRIT_W = { 3: 1, 2: 0.5, 1: 0.2 };
/* Hard limit on expected corrupted critical results over the look-ahead
   window: four times what the radiation guard's tolerance allows a critical
   stream in 30 minutes. A recovery action may not buy its benefit by quietly
   running critical work below its protection standard. */
const UNDET3_MAX = 0.1;

const OPTION_SETS = {
  thermal: ['continue', 'repeat', 'reduce', 'transfer', 'backup', 'defer'],
  latchup: ['power-cycle', 'continue', 'repeat', 'reduce', 'transfer', 'backup', 'defer'],
  power: ['continue', 'repeat', 'reduce', 'transfer', 'backup', 'defer'],
  integrity: ['reload-weights', 'continue', 'repeat', 'reduce', 'transfer', 'backup', 'defer'],
  runaway: ['kill-runaway', 'continue', 'repeat', 'reduce', 'transfer', 'backup', 'defer'],
  trip: ['restart', 'continue', 'transfer', 'backup', 'defer'],
};

/* ---------------------------------------------------------------- */
/* Executing an option. Shared by the real engine and the look-ahead. */
/* ---------------------------------------------------------------- */

export function applyAction(S, ctx, sat, opt) {
  const hosted = S.wls.filter((w) => w.host === sat.idx);
  const targets = opt.wids ? hosted.filter((w) => opt.wids.includes(w.id)) : hosted;
  switch (opt.action) {
    case 'continue':
      break;
    case 'repeat':
      for (const w of targets) { w.verifLock = 'abft'; w.lockUntil = S.t + LOCK_SEC; }
      break;
    case 'reduce':
      sat.cmdCap = opt.cap;
      sat.capUntil = S.t + LOCK_SEC;
      break;
    case 'transfer': {
      const tr = newTransfer(S, opt.wid, sat.idx, opt.target, opt.route);
      tr.incidentId = opt.incidentId ?? null;
      ctx.emit('transfer:start', sat, { tid: tr.id, wid: opt.wid, to: opt.target, path: tr.path, sizeGB: tr.sizeGB, rateGbps: opt.route.rate });
      break;
    }
    case 'backup': {
      const B = sat.P.backup;
      if (!B) break;
      sat.mode = 'backup-start';
      sat.modeUntil = S.t + B.startSec;
      sat.latchW = 0; // the primary is powered down, which clears a latch-up on its rail
      for (const w of hosted) if (w.state === 'run') loseInFlight(w);
      ctx.emit('compute:backup-start', sat, { startSec: B.startSec });
      break;
    }
    case 'defer':
      for (const w of targets) { w.state = 'defer'; w.deferUntil = opt.until; }
      break;
    case 'power-cycle':
      sat.mode = 'power-cycle';
      sat.modeUntil = S.t + 20;
      sat.latchW = 0;
      for (const w of hosted) if (w.state === 'run') loseInFlight(w);
      break;
    case 'reload-weights':
      for (const w of targets) { w.state = 'reload'; w.reloadUntil = S.t + 120; }
      break;
    case 'kill-runaway':
      sat.runawayU = 0;
      break;
    case 'restart':
      sat.restartWhenCool = true;
      break;
    case 'safe-mode':
      // the processor rail is switched off: like every rail-off event this
      // clears a latch-up (no current from this step on) and loses the
      // attempt in flight
      sat.mode = 'off';
      sat.offReason = 'safe';
      sat.latchW = 0;
      for (const w of hosted) {
        if (w.state === 'run') loseInFlight(w);
        w.state = 'defer'; w.deferUntil = Infinity;
      }
      break;
    default:
      break;
  }
}

/* Leave protective safe mode: power the processor back up and release the
   workloads safe mode was holding. */
export function exitSafe(S, ctx, sat) {
  sat.mode = sat.onBackup && !sat.backupDead ? 'backup' : 'primary';
  sat.offReason = null;
  for (const w of S.wls) if (w.host === sat.idx && w.state === 'defer' && w.deferUntil === Infinity) w.state = 'run';
  ctx.emit('compute:safe-exit', sat, {});
}

/* Timed releases that follow from actions: deferrals ending, utilisation
   caps expiring, a tripped processor restarting once it has cooled. */
export function releaseTimers(S, ctx) {
  for (const w of S.wls) {
    if (w.state === 'defer' && S.t >= w.deferUntil) {
      w.state = 'run';
      ctx.emit('compute:resume', S.sats[w.host], { wid: w.id });
    }
  }
  for (const sat of S.sats) {
    if (!sat) continue;
    if (sat.cmdCap < 1 && sat.capUntil != null && S.t >= sat.capUntil) { sat.cmdCap = 1; sat.capUntil = null; }
    if (sat.restartWhenCool && sat.mode === 'tripped' && sat.Tj < 60) {
      sat.mode = sat.onBackup ? 'backup' : 'primary';
      sat.restartWhenCool = false;
      ctx.emit('compute:restarted', sat, {});
    }
  }
}

/* ---------------------------------------------------------------- */
/* Look-ahead                                                        */
/* ---------------------------------------------------------------- */

function liteSat(sat, belief) {
  const c = {
    idx: sat.idx, id: sat.id, plane: sat.plane, slot: sat.slot, vendor: sat.vendor, el: sat.el,
    D: sat.D, est: sat.est,
    eci: sat.eci.slice(), ecef: sat.ecef.slice(), lat: sat.lat, lon: sat.lon, alt: sat.alt, mlat: sat.mlat,
    sunlit: sat.sunlit, flux: { ...sat.flux }, contact: sat.contact,
    heater: sat.heater, mode: sat.mode, modeUntil: sat.modeUntil, offReason: sat.offReason,
    onBackup: sat.onBackup, primaryAvailable: sat.primaryAvailable, throttled: sat.throttled,
    cmdCap: sat.cmdCap, capUntil: sat.capUntil ?? null, util: sat.util, pProc: sat.pProc, islW: 0, islOk: sat.islOk,
    health: sat.health, restartWhenCool: sat.restartWhenCool || false,
    energy: { procWh: 0, islWh: 0, totalWh: 0 },
    counters: { sdcCaught: 0, sdcEscaped: 0, sefi: 0, trips: 0, throttleSec: 0, overLimitSec: 0, corrupted: [0, 0, 0, 0] },
    gen: sat.gen, load: sat.load,
  };
  if (belief) {
    c.Tj = sat.tm.Tj; c.Tp = sat.tm.Tp; c.soc = sat.tm.soc;
    c.rjpMult = 1; c.rjpGrowth = 0; c.arrayHealth = 1; c.battHealth = 1;
    c.latchW = sat.est ? sat.est.latchW : 0;
    c.runawayU = sat.est ? sat.est.runawayU : 0;
    c.backupDead = sat.est ? sat.est.backupKnownDead : false;
  } else {
    c.Tj = sat.Tj; c.Tp = sat.Tp; c.soc = sat.soc;
    c.rjpMult = sat.rjpMult; c.rjpGrowth = sat.rjpGrowth; c.arrayHealth = sat.arrayHealth; c.battHealth = sat.battHealth;
    c.latchW = sat.latchW; c.runawayU = sat.runawayU; c.backupDead = sat.backupDead;
  }
  return c;
}

function liteWl(w, belief, est) {
  return {
    ...w,
    arrived: 0, delivered: 0, corrupt: 0, caught: 0, lost: 0,
    backlog0: w.backlog,
    host0: w.host,
    weightsBad: belief ? !!(est && est.katFail && est.katFail.has(w.id)) : w.weightsBad,
    overflowing: false,
  };
}

/* When a transfer already under way is expected to complete (at), and until
   when it draws crosslink power (end): at the rate its path gives now, with
   the expected re-acquisition delays after drops, as the look-ahead models
   its own transfers. A stalled transfer is aborted LINK.stallAbortSec after
   it stalled unless its path comes back, leaving the workload on its sender,
   so it is not counted on to complete. */
function transferEta(S, tr, hzScale) {
  if (tr.state === 'stalled') return { at: Infinity, end: (tr.stalledSince ?? S.t) + LINK.stallAbortSec };
  const { rate, ranges } = pathState(S.sats, tr.path);
  if (rate <= 0) return { at: Infinity, end: S.t + LINK.stallAbortSec };
  let hz = 0;
  for (const r of ranges) hz += linkHazard(r, false, hzScale);
  const eff = rate / (1 + hz * LINK.reacquireSec);
  const at = Math.max(S.t, tr.stallUntil || 0) + (tr.sizeGB - tr.sentGB) * 8 / eff;
  return { at, end: at };
}

/* Processor demand (CU) a workload will need on a target, at the protection
   it will need there at the worst radiation the target meets in the next 30
   minutes (not the protection it runs with at its sender). */
function inboundCU(S, tgt, w, fluxMax = null, tb = beliefParams(S, tgt)) {
  if (fluxMax == null) {
    fluxMax = Math.max(1, tgt.tm.flux);
    for (const f of fluxForecast(S, tgt, HORIZON, 60)) fluxMax = Math.max(fluxMax, f.flux);
  }
  return w.rate * w.taskWork * VERIF[chooseVerification(tgt, w, fluxMax, tb).key].overhead;
}

/* Run one option forward. mode 'belief' = Vantage's prediction; mode
   'truth' = a sample of what would really happen (used only to score
   decisions in the learning experiment, never by the policy). */
export function rollout(S, srcIdx, opt, { mode = 'belief', seed = 1, horizon = HORIZON, involved = null } = {}) {
  const belief = mode === 'belief';
  const set = new Set(involved || [srcIdx]);
  if (opt.target != null) set.add(opt.target);
  if (opt.route) for (const v of opt.route.path) set.add(v);
  const R = {
    seed, t: S.t, k: 0, dt: ROLL_DT, sats: new Array(S.sats.length), wls: [], transfers: [], nextTransferId: 1,
    sw: structuredClone(S.sw), gmst0: S.gmst0, sun: S.sun, learned: S.learned,
  };
  for (const i of set) {
    const c = liteSat(S.sats[i], belief);
    c.B = beliefParams(S, S.sats[i]);
    c.P = belief ? c.B : S.sats[i].P;
    if (belief) c.rjpGrowth = c.B.rjpRate * 3600;
    R.sats[i] = c;
  }
  for (const w of S.wls) if (set.has(w.host)) R.wls.push(liteWl(w, belief, S.sats[w.host].est));
  // Transfers already under way that touch this forecast. A workload keeps
  // running on its sender until its transfer is expected to complete, so a
  // sender in the forecast (a relay on the proposed route, say) keeps that
  // heat. A stalled transfer is not counted on to complete: unless its path
  // comes back it is aborted, which leaves the workload where it is. Until
  // the workload arrives, the destination's capacity is reserved for it at
  // the protection it will need there, so two incidents cannot both plan on
  // the same spare capacity. The transfer's crosslink power is drawn along
  // its path while it lasts.
  const pending = [];
  const hz = linkHazardScale(S);
  for (const tr of S.transfers) {
    if (tr.state !== 'active' && tr.state !== 'stalled') continue;
    if (!tr.path.some((v) => set.has(v))) continue;
    const w = S.wls.find((x) => x.id === tr.wid);
    if (!w || w.host === tr.to) continue;
    let c = R.wls.find((x) => x.id === w.id) || null;
    if (!c && set.has(tr.to)) {
      // the sender is outside the forecast: the workload enters it on arrival
      c = liteWl(w, belief, S.sats[w.host].est);
      R.wls.push(c);
    }
    const p = { c, to: tr.to, path: tr.path, ...transferEta(S, tr, hz), res: null, arrived: false, over: false };
    if (c && set.has(tr.to)) {
      p.res = { crit: w.crit, cu: inboundCU(S, S.sats[tr.to], w) };
      (R.sats[tr.to].reserved || (R.sats[tr.to].reserved = [])).push(p.res);
    }
    pending.push(p);
  }
  const events = [];
  const ctx = { seed, k: 0, t: S.t, dt: ROLL_DT, expected: belief, emit: (type, sat, data) => events.push({ t: ctx.t, type, sat: sat ? sat.idx : null, data }) };
  const src = R.sats[srcIdx];
  if (src.mode === 'off' && src.offReason === 'safe' && opt.action !== 'safe-mode') exitSafe(R, ctx, src);
  applyAction(R, ctx, src, { ...opt, route: opt.route ? { ...opt.route, path: opt.route.path.slice() } : null });

  const startHealth = new Map([...set].map((i) => [i, R.sats[i].health]));
  const p0 = new Map([...set].map((i) => [i, S.sats[i].tm.pProc]));
  let peakTj = -Infinity, peakTjAny = -Infinity, peakTjRun = -Infinity, minSoc = 1, tripAt = null, overWarnSec = 0, maxTargetUtil = 0;
  let lastBad = 0;
  const RDT = horizon > HORIZON ? 20 : ROLL_DT;
  R.dt = RDT; ctx.dt = RDT;
  const steps = Math.round(horizon / RDT);
  const focusW = new Set(opt.wids || R.wls.filter((w) => w.host === srcIdx).map((w) => w.id));
  for (let s = 1; s <= steps; s++) {
    R.k = s; R.t = S.t + s * RDT; ctx.k = s; ctx.t = R.t;
    releaseTimers(R, ctx);
    for (const i of set) updateGeometry(R, R.sats[i], R.t);
    stepTransfers(ctx, R, { hazardScaleLong: hz });
    for (const p of pending) {
      if (R.t <= p.end) {
        for (let h = 0; h < p.path.length; h++) {
          const v = R.sats[p.path[h]];
          if (!v) continue; // outside this forecast
          if (h < p.path.length - 1) v.islW += LINK.txW;
          if (h > 0) v.islW += LINK.rxW;
        }
      }
      if (p.over) continue;
      if (R.t >= p.at) {
        // arrived: the reservation becomes the workload itself
        p.over = p.arrived = true;
        if (p.res) { const rs = R.sats[p.to].reserved; rs.splice(rs.indexOf(p.res), 1); }
        if (p.c) { p.c.host = p.to; if (p.c.state === 'defer') p.c.state = 'run'; }
      } else if (R.t > p.end) {
        // aborted: the workload stays on its sender, so nothing is reserved
        // for it any more
        p.over = true;
        if (p.res) { const rs = R.sats[p.to].reserved; rs.splice(rs.indexOf(p.res), 1); }
      }
    }
    for (const i of set) {
      const c = R.sats[i];
      if (c.rjpGrowth > 0) c.rjpMult *= 1 + c.rjpGrowth * RDT / 3600;
      applyGuard(R, ctx, c, c.B, c.flux.total);
      stepSatellite(ctx, c, c.P, R.wls);
    }
    for (const i of set) {
      const c = R.sats[i];
      peakTjAny = Math.max(peakTjAny, c.Tj);
      if (c.Tj > LIMITS.tWarn) overWarnSec += RDT;
      minSoc = Math.min(minSoc, c.soc);
      if (i !== srcIdx) maxTargetUtil = Math.max(maxTargetUtil, c.util);
    }
    if (src.Tj > peakTj) peakTj = src.Tj;
    // only a processor that is running can trip
    if (COMPUTING.has(src.mode) && src.Tj > peakTjRun) peakTjRun = src.Tj;
    if (tripAt === null && events.some((e) => e.type === 'thermal:trip')) tripAt = R.t - S.t;
    // the source is safe when it is cool and its focus workloads are being served
    let bad = src.Tj >= LIMITS.tSafe || src.mode === 'tripped' || src.mode === 'rebooting' || src.mode === 'backup-start';
    for (const w of R.wls) {
      if (!focusW.has(w.id)) continue;
      if (w.state !== 'run') bad = true;
      if (w.overflowing) bad = true;
    }
    if (R.transfers.some((tr) => tr.state === 'active' || tr.state === 'stalled')) bad = true;
    // so is a focus workload still on its way out on an earlier transfer
    if (pending.some((p) => !p.arrived && R.t < p.end && p.c && focusW.has(p.c.id))) bad = true;
    if (bad) lastBad = s * RDT;
  }

  // ---- outcome summary ----
  const tr = opt.action === 'transfer' ? (R.transfers.find((x) => x.wid === opt.wid && x.from === srcIdx) || null) : null;
  let pAction = 1;
  if (opt.action === 'transfer') pAction = tr && tr.state === 'done' ? 1 : 0;
  if (opt.action === 'backup') {
    if (!src.P.backup || src.backupDead) pAction = 0;
    else if (belief) pAction = src.P.backup.pStart;
    else pAction = events.some((e) => e.type === 'compute:backup-failed') ? 0 : 1;
  }
  let pTrip;
  if (belief) {
    // uncertainty of the resistance now, and of its growth over the window
    const hp = heatPath(S.sats[srcIdx], S.t);
    const rel = S.sats[srcIdx].est ? hp.sig / hp.R + hp.se * horizon : 0.1;
    const sigma = 1.5 + Math.max(0, peakTjRun - src.Tp) * rel;
    pTrip = tripAt !== null ? 1 : (peakTjRun === -Infinity ? 0 : normalCdf((peakTjRun - LIMITS.tTrip) / sigma));
  } else pTrip = tripAt !== null ? 1 : 0;

  let undetW = 0, undet3 = 0, arrivedW = 0, okW = 0, lost3 = 0, arrived3 = 0;
  let lostAll = 0, deliveredAll = 0, corruptAll = 0, arrivedAll = 0;
  let otherArr = 0, otherOk = 0;
  for (const w of R.wls) {
    if (w.host0 !== srcIdx && w.crit >= 2) { otherArr += w.arrived; otherOk += Math.max(0, w.delivered - w.corrupt); }
    const cw = CRIT_W[w.crit];
    // corrupted results the forecast expects: radiation upsets that escape
    // verification and the output of weights known to be bad (both are in
    // corrupt, once)
    const und = w.corrupt;
    undetW += cw * und;
    arrivedW += cw * w.arrived;
    okW += cw * Math.max(0, w.delivered - w.corrupt);
    lostAll += w.lost; deliveredAll += w.delivered; corruptAll += w.corrupt; arrivedAll += w.arrived;
    if (w.crit === 3) { undet3 += und; lost3 += w.lost; arrived3 += w.arrived; }
  }
  // marginal energy: everything the source spends, crosslink power on the
  // route, and only the extra processor energy a target spends on top of
  // what it was already drawing
  let energy = 0, damage = 0, loadMax = 0;
  for (const i of set) {
    const c = R.sats[i];
    if (i === srcIdx) energy += c.energy.procWh + c.energy.islWh;
    else energy += c.energy.islWh + Math.max(0, c.energy.procWh - p0.get(i) * horizon / 3600);
    damage += startHealth.get(i) - c.health;
    // load factor at the end of the window: demand over usable capacity
    if (c.mode === 'primary' || c.mode === 'backup') {
      const C = (c.mode === 'backup' && c.P.backup ? c.P.capCU * c.P.backup.capFrac : c.P.capCU) * Math.min(c.cmdCap, c.throttled ? 0.5 : 1);
      let demand = c.runawayU * C;
      for (const r of c.reserved || []) demand += r.cu; // still promised to work on its way here
      for (const w of R.wls) if (w.host === i && w.state === 'run') demand += w.rate * w.taskWork * VERIF[w.verif].overhead;
      loadMax = Math.max(loadMax, C > 0 ? demand / C : 0);
    }
  }
  // reliability, for the decision utility: corrupted results weighed by
  // criticality, so a corrupted low-priority result costs less than a
  // critical one. It is a score, not the probability of anything observable.
  const reliability = pAction * (1 - pTrip) * exp(-undetW);
  // pHeld: the probability that the action holds over this forecast's
  // satellites and horizon, that is, it completes, no processor in the
  // forecast trips, and none of those processors delivers a corrupted result
  // (a Poisson count with the expected number forecast here). Counted per
  // processor, as the engine counts it, so a workload that arrives in the
  // set or leaves it during the window is counted while it is in the set,
  // in the forecast and in the observation alike. This is the event
  // calibration observes and scores.
  let corruptSet = 0;
  for (const i of set) for (const n of R.sats[i].counters.corrupted) corruptSet += n;
  const pHeld = pAction * (1 - pTrip) * exp(-corruptSet);
  const thru = arrivedW > 0 ? Math.min(1, okW / arrivedW) : 1;
  const recoverySec = lastBad >= horizon - RDT ? null : lastBad;
  return {
    mode,
    reliability, pHeld, pAction, pTrip, undetW, undet3, thru,
    missionImpact: 1 - thru,
    energyWh: energy, recoverySec, damage,
    peakTj, peakTjAny, minSoc, overWarnSec, tripAt, maxTargetUtil,
    lost3, lost3Frac: arrived3 > 0 ? lost3 / arrived3 : 0,
    otherThru23: otherArr > 0 ? Math.min(1, otherOk / otherArr) : 1,
    loadMax, margin: Math.max(0, 1 - Math.min(1, loadMax)),
    tasks: { arrived: arrivedAll, delivered: deliveredAll, corrupt: corruptAll, lost: lostAll },
    // what this forecast covers: its satellites and horizon (the outcome is
    // later measured over exactly this scope)
    scope: { sats: [...set], horizon },
    transfer: tr ? { state: tr.state, sentGB: tr.sentGB, sizeGB: tr.sizeGB, end: tr.end != null ? tr.end - S.t : null, drops: tr.drops } : null,
    srcEndTj: src.Tj,
  };
}

/* ---------------------------------------------------------------- */
/* Option construction                                               */
/* ---------------------------------------------------------------- */

function focusWorkloads(S, sat) {
  return S.wls.filter((w) => w.host === sat.idx && (w.state === 'run' || w.state === 'defer' || w.state === 'reload'))
    .sort((a, b) => (b.crit - a.crit) || (b.rate * b.taskWork - a.rate * a.taskWork));
}

/* Forecast flux index along the satellite's own orbit (the environment model
   is known to the operator; future solar events are not). */
function fluxForecast(S, sat, horizon, step = 30) {
  const out = [];
  const r = [0, 0, 0], e = [0, 0, 0];
  for (let s = 0; s <= horizon; s += step) {
    eciAt(sat.el, S.t + s, r);
    eciToEcef(r, earthAngle(S.gmst0, S.t + s), e);
    const g = geodetic(e);
    out.push({ s, flux: radiationAt(g.lat, g.lon, g.alt, geomagLat(e), S.sw, S.t + s).total });
  }
  return out;
}

/* Utilization cap that holds the junction below the operating limit, with
   margin, for as long as the cap lasts: sized for the heat path as it will
   be when the cap expires if the resistance is measurably growing. */
function capForThermal(sat, belief) {
  const R = belief.Rjp * exp((belief.rjpRate || 0) * LOCK_SEC);
  const Pallow = (LIMITS.tWarn - 5 - sat.tm.Tp - 4) / R;
  const B = sat.mode === 'backup' && belief.backup ? belief.backup : belief;
  const u = (Pallow - B.pIdleW) / (B.pMaxW - B.pIdleW);
  return Math.max(0.15, Math.min(0.95, u));
}

export function buildOptions(S, sat, incident) {
  const belief = beliefParams(S, sat);
  const kinds = OPTION_SETS[incident.kind] || OPTION_SETS.thermal;
  const wl = focusWorkloads(S, sat);
  const lead = wl[0] || null;
  const opts = [];
  for (const a of kinds) {
    const base = { action: a, label: ACTIONS[a].label, wids: wl.map((w) => w.id) };
    switch (a) {
      case 'continue':
        opts.push({ ...base, summary: 'Keep the current configuration.' });
        break;
      case 'repeat':
        if (!wl.some((w) => w.verif !== 'abft' && w.verif !== 'none')) {
          opts.push({ ...base, summary: 'Already on checksum protection: re-execution on failed checks is the current mode.', unavailable: 'Already running checksum protection with re-execution' });
        } else opts.push({ ...base, summary: 'Replace continuous duplication with checksum validation, re-executing only results that fail it.' });
        break;
      case 'reduce': {
        const cap = incident.kind === 'power' ? Math.max(0.15, sat.util * 0.55) : capForThermal(sat, belief);
        opts.push({ ...base, cap, summary: `Cap processor utilization at ${Math.round(cap * 100)}%.` });
        break;
      }
      case 'backup':
        if (!sat.D.backup) opts.push({ ...base, summary: 'Switch to the cold-spare processor.', unavailable: 'No spare processor on this hardware' });
        else if (sat.est && sat.est.backupKnownDead) opts.push({ ...base, summary: 'Switch to the cold-spare processor.', unavailable: 'Spare processor already failed to start' });
        else if (sat.mode === 'backup') opts.push({ ...base, summary: 'Already running on the spare.', unavailable: 'Already on the spare processor' });
        else opts.push({ ...base, summary: `Start the cold spare (${Math.round(sat.D.backup.capFrac * 100)}% of primary capacity).` });
        break;
      case 'defer': {
        if (!lead) { opts.push({ ...base, summary: 'Pause hosted workloads.', unavailable: 'Nothing to defer' }); break; }
        const bufSec = BUFFER_MIN[lead.crit] * 60 * Math.max(0, 1 - lead.backlog / Math.max(1e-9, lead.bufferCap));
        let calm = null;
        if (incident.kind === 'thermal' || incident.kind === 'power') {
          const fc = fluxForecast(S, sat, HORIZON);
          const thr = fluxForAbft(sat, lead, belief);
          const now = fc[0].flux;
          if (now > thr) { const f = fc.find((x) => x.flux <= thr && x.s > 0); calm = f ? f.s : null; } else calm = 300;
        } else calm = 240;
        const dur = Math.max(60, Math.min(calm ?? bufSec, bufSec * 0.9, HORIZON));
        opts.push({ ...base, until: S.t + dur, deferSec: dur, summary: `Pause hosted workloads for ${Math.round(dur / 60)} min, buffering new input.` });
        break;
      }
      case 'power-cycle':
        opts.push({ ...base, summary: 'Cut and restore processor power to clear the latch-up (20 s outage).' });
        break;
      case 'reload-weights':
        opts.push({ ...base, wids: incident.wid ? [incident.wid] : base.wids, summary: 'Reload the model from the protected golden copy (2 min pause).' });
        break;
      case 'kill-runaway':
        opts.push({ ...base, summary: 'Restart the runaway flight-software process.' });
        break;
      case 'restart':
        opts.push({ ...base, summary: 'Restart the processor once the junction is below 60 °C.' });
        break;
      case 'transfer':
        // expanded per target below
        break;
      default:
        break;
    }
  }
  if (kinds.includes('transfer')) {
    const cands = transferCandidates(S, sat, lead, belief);
    if (!cands.ok.length) {
      opts.push({ action: 'transfer', label: ACTIONS.transfer.label, wids: lead ? [lead.id] : [], wid: lead ? lead.id : null,
        summary: 'Move the workload to another satellite.', unavailable: cands.reason, candidates: cands.all });
    } else {
      for (const c of cands.ok.slice(0, 4)) {
        opts.push({ action: 'transfer', label: ACTIONS.transfer.label, wids: [lead.id], wid: lead.id, target: c.target, route: c.route,
          summary: `Move ${lead.name} to ${S.sats[c.target].id} over ${c.route.hops === 1 ? 'a direct crosslink' : `${c.route.hops} hops`} (${c.route.rate.toFixed(1)} Gbps).`,
          candidates: cands.all });
      }
    }
  }
  opts.push({ action: 'safe-mode', label: ACTIONS['safe-mode'].label, wids: wl.map((w) => w.id), fallback: true,
    summary: 'Shut the processor down, hold all workloads, and escalate to the operator.' });
  return opts;
}

function fluxForAbft(sat, w, belief) {
  // highest flux index at which checksum protection still meets tolerance
  let lo = 1, hi = 400;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    const c = chooseVerification(sat, w, mid, belief);
    if (VERIF[c.key].overhead <= VERIF.abft.overhead) lo = mid; else hi = mid;
  }
  return lo;
}

export function transferCandidates(S, sat, lead, belief) {
  const all = [];
  if (!lead) return { ok: [], all, reason: 'Nothing to move' };
  if (!sat.islOk) return { ok: [], all, reason: 'Crosslink terminal on this satellite has failed' };
  // route over links whose terminals both work now: the link graph is
  // rebuilt on a cadence, so after a terminal fails it can still list links
  // through that satellite until the next rebuild
  const adj = S.links.adj.map((es, u) => (S.sats[u].islOk ? es.filter((e) => S.sats[e.to].islOk) : []));
  for (const tgt of S.sats) {
    if (tgt.idx === sat.idx) continue;
    const rec = { target: tgt.idx, id: tgt.id, reasons: [] };
    if (!tgt.islOk) rec.reasons.push('crosslink terminal failed');
    if (!(tgt.mode === 'primary' || tgt.mode === 'backup')) rec.reasons.push(`processor ${tgt.mode}`);
    const tb = beliefParams(S, tgt);
    const tcap = tgt.mode === 'backup' && tb.backup ? tb.capCU * tb.backup.capFrac : tb.capCU;
    // protection the workload would need on the target at the worst
    // radiation the target meets in the next 30 minutes
    let fluxMax = Math.max(1, tgt.tm.flux);
    for (const f of fluxForecast(S, tgt, HORIZON, 60)) fluxMax = Math.max(fluxMax, f.flux);
    const v = chooseVerification(tgt, lead, fluxMax, tb);
    const need = lead.rate * lead.taskWork * VERIF[v.key].overhead / tcap;
    // capacity already promised to work at least as critical as this one;
    // less critical work on the target can be pre-empted
    let committed = 0, total = 0;
    for (const w of S.wls) {
      if (w.host !== tgt.idx || w.state !== 'run') continue;
      const u = w.rate * w.taskWork * VERIF[w.verif].overhead / tcap;
      total += u;
      if (w.crit >= lead.crit) committed += u;
    }
    // and to workloads already on their way here, at the protection they
    // will need here (not the protection they run with at the sender)
    for (const tr of S.transfers) {
      if (tr.to !== tgt.idx || (tr.state !== 'active' && tr.state !== 'stalled')) continue;
      const w = S.wls.find((x) => x.id === tr.wid);
      if (!w || w.host === tgt.idx) continue;
      const u = inboundCU(S, tgt, w, fluxMax, tb) / tcap;
      total += u;
      if (w.crit >= lead.crit) committed += u;
    }
    const after = committed + need;
    rec.need = need; rec.after = after; rec.afterAll = total + need; rec.flux = tgt.tm.flux; rec.fluxMax = fluxMax; rec.verif = v.key;
    if (after > 0.92) rec.reasons.push(`not enough spare capacity (${Math.round(after * 100)}% committed after move)`);
    if (tgt.tm.soc < 0.35) rec.reasons.push(`battery at ${Math.round(tgt.tm.soc * 100)}%`);
    if (tgt.tm.Tj > LIMITS.tSafe) rec.reasons.push(`running hot (${tgt.tm.Tj.toFixed(0)} °C)`);
    if (tgt.est && (tgt.est.degradedFlag || tgt.est.trend)) rec.reasons.push('degraded heat path');
    if (tgt.status === 'fault') rec.reasons.push('has its own open incident');
    const route = rec.reasons.length ? null : widestPath(adj, sat.idx, tgt.idx, 3);
    if (!rec.reasons.length && !route) rec.reasons.push('no crosslink route now');
    rec.route = route;
    if (route) {
      rec.etaSec = lead.ckptGB * 8 / route.rate;
      rec.score = (1 - after) + (1 - Math.min(1, rec.afterAll)) + Math.min(route.rate, 5) / 5
        - log10(fluxMax) * 0.5 - rec.etaSec / 600;
    }
    all.push(rec);
  }
  const ok = all.filter((r) => !r.reasons.length).sort((a, b) => b.score - a.score);
  const reason = ok.length ? null : 'No satellite with spare capacity, healthy margins and a crosslink route right now';
  return { ok, all, reason };
}

/* ---------------------------------------------------------------- */
/* Evaluation, constraints, ranking, rationale                       */
/* ---------------------------------------------------------------- */

function violations(opt, pred, sat, lim = {}) {
  const v = [];
  const socFloor = lim.socFloor ?? LIMITS.socFloor;
  if (opt.unavailable) { v.push(opt.unavailable); return v; }
  if (pred.pTrip > 0.05) v.push(`Thermal trip risk ${Math.round(pred.pTrip * 100)}%${pred.tripAt != null ? ` at T+${(pred.tripAt / 60).toFixed(0)} min` : ''}`);
  if (pred.overWarnSec > 300) v.push(`Above the ${LIMITS.tWarn} °C operating limit for ${(pred.overWarnSec / 60).toFixed(0)} min`);
  if (pred.minSoc < socFloor) v.push(`Battery falls to ${Math.round(pred.minSoc * 100)}% (floor ${Math.round(socFloor * 100)}%)`);
  if (pred.lost3Frac > 0.05) v.push(`Loses ${Math.round(pred.lost3Frac * 100)}% of critical input`);
  if (pred.undet3 > UNDET3_MAX) v.push(`${pred.undet3.toFixed(2)} corrupted critical results expected (limit ${UNDET3_MAX})`);
  if (opt.action === 'transfer' && pred.pAction < 1) v.push('Transfer cannot complete inside the window');
  if (pred.otherThru23 < 0.9) v.push(`Delays ${Math.round((1 - pred.otherThru23) * 100)}% of other critical work on the target`);
  if (opt.action === 'safe-mode') v.push('Stops every hosted workload');
  return v;
}

export function scoreOptions(evals, weights, H = HORIZON) {
  const eMax = Math.max(1, ...evals.filter((x) => x.pred).map((x) => x.pred.energyWh));
  for (const x of evals) {
    if (!x.pred) { x.utility = -Infinity; continue; }
    const p = x.pred;
    const rec = p.recoverySec == null ? H : Math.min(H, p.recoverySec);
    x.utility = 100 * (
      weights.rel * p.reliability +
      weights.thru * p.thru +
      weights.energy * (1 - p.energyWh / eMax) +
      weights.recovery * (1 - rec / H) +
      weights.damage * (1 - Math.min(1, p.damage / 0.01)) +
      (weights.margin || 0) * p.margin
    );
  }
}

export function decide(S, sat, incident, opts = {}) {
  const weights = PRIORITIES[opts.priorities || S.priorities || 'balanced'] || PRIORITIES.balanced;
  // a battery problem unfolds over an orbit, so power incidents look a full
  // orbit ahead and must keep the battery above the load-shed threshold
  const power = incident.kind === 'power';
  const horizon = power ? POWER_HORIZON : HORIZON;
  const lim = { socFloor: power ? LIMITS.socShed : LIMITS.socFloor };
  const options = buildOptions(S, sat, incident);
  const evals = options.map((o) => {
    const ev = { ...o, pred: null, violations: [] };
    if (!o.unavailable) ev.pred = rollout(S, sat.idx, o, { mode: 'belief', horizon });
    ev.violations = violations(o, ev.pred || {}, sat, lim);
    ev.valid = ev.violations.length === 0;
    return ev;
  });
  scoreOptions(evals, weights, horizon);
  // collapse transfer candidates to the best one, keep the rest as detail
  const transfers = evals.filter((e) => e.action === 'transfer' && e.pred);
  let bestTransfer = null;
  if (transfers.length) {
    bestTransfer = transfers.slice().sort((a, b) => (b.valid - a.valid) || (b.utility - a.utility))[0];
    bestTransfer.altTargets = transfers.filter((t) => t !== bestTransfer).map((t) => ({ target: t.target, id: S.sats[t.target].id, utility: t.utility, valid: t.valid, violations: t.violations, rate: t.route.rate }));
  }
  const transferEntry = bestTransfer || evals.find((e) => e.action === 'transfer') || null;
  const ranked = [...evals.filter((e) => e.action !== 'transfer'), ...(transferEntry ? [transferEntry] : [])]
    .sort((a, b) => (b.valid - a.valid) || (b.utility - a.utility));
  const valid = ranked.filter((e) => e.valid && !e.fallback);
  let selected = null, noValid = false;
  if (valid.length) {
    selected = valid[0];
    if (selected.action === 'transfer') {
      const local = valid.find((e) => e.action !== 'transfer');
      if (local && selected.utility < local.utility + TRANSFER_MARGIN) selected = local;
    }
  } else {
    noValid = true;
    selected = ranked.find((e) => e.fallback);
  }
  ranked.forEach((e, i) => { e.rank = i + 1; });
  const rationale = explain(S, sat, incident, ranked, selected, noValid, weights);
  return { at: S.t, sat: sat.idx, incidentId: incident.id, kind: incident.kind, options: ranked, selected, noValid, rationale, weights: { ...weights }, horizon };
}

function pct(x) { return `${Math.round(x * 100)}%`; }
function mins(s) { return s == null ? 'not within the look-ahead window' : `${(s / 60).toFixed(1)} min`; }

export function explain(S, sat, incident, ranked, selected, noValid, weights) {
  const lines = [];
  if (noValid) {
    lines.push(`No valid recovery action exists: every option breaks a hard constraint.`);
    for (const e of ranked.filter((x) => !x.fallback).slice(0, 4)) lines.push(`${e.label}: ${e.violations[0]}.`);
    lines.push(`Fallback: protective safe mode on ${sat.id}, operator escalation with the full diagnosis.`);
    return lines;
  }
  const p = selected.pred;
  const runner = ranked.find((e) => e !== selected && e.valid && !e.fallback);
  let head = `${selected.label}${selected.action === 'transfer' ? ` to ${S.sats[selected.target].id}` : ''}: highest utility among valid options (${selected.utility.toFixed(1)}).`;
  lines.push(head);
  lines.push(`Predicted reliability ${pct(p.reliability)}, ${pct(p.thru)} of workload output delivered on time, ${p.energyWh.toFixed(0)} Wh, safe state in ${mins(p.recoverySec)}, peak junction ${p.peakTj.toFixed(0)} °C.`);
  if (runner) {
    const rp = runner.pred;
    const diffs = [];
    if (p.reliability - rp.reliability > 0.02) diffs.push(`reliability ${pct(p.reliability)} vs ${pct(rp.reliability)}`);
    if (p.thru - rp.thru > 0.02) diffs.push(`output ${pct(p.thru)} vs ${pct(rp.thru)}`);
    if ((rp.recoverySec ?? HORIZON) - (p.recoverySec ?? HORIZON) > 60) diffs.push(`recovery ${mins(p.recoverySec)} vs ${mins(rp.recoverySec)}`);
    if (rp.energyWh - p.energyWh > 5) diffs.push(`energy ${p.energyWh.toFixed(0)} vs ${rp.energyWh.toFixed(0)} Wh`);
    lines.push(`Beats ${runner.label.toLowerCase()} (${runner.utility.toFixed(1)})${diffs.length ? ` on ${diffs.join(', ')}` : ' on the weighted total'}.`);
  }
  const rejected = ranked.filter((e) => !e.valid && !e.fallback).slice(0, 3);
  for (const e of rejected) lines.push(`${e.label} rejected: ${e.violations[0]}.`);
  if (selected.action === 'transfer') {
    const tg = S.sats[selected.target];
    lines.push(`Transfer cost accepted: ${selected.route.hops === 1 ? 'direct link' : `${selected.route.hops}-hop route`} at ${selected.route.rate.toFixed(1)} Gbps, ${p.transfer && p.transfer.end != null ? `${(p.transfer.end / 60).toFixed(1)} min` : 'transfer time unknown'} for ${S.wls.find((w) => w.id === selected.wid).ckptGB} GB; ${tg.id} flux index ${tg.tm.flux.toFixed(1)}; busiest node involved ends at ${pct(Math.min(1.5, p.loadMax))} load.`);
  }
  const L = S.learned && S.learned.vendors && S.learned.vendors[sat.vendor];
  if (L && L.n) {
    const notes = [];
    if (L.seuScale && Math.abs(L.seuScale - 1) > 0.1) notes.push(`upset rate ${L.seuScale.toFixed(2)}x datasheet`);
    if (L.backupPStart != null && sat.D.backup && Math.abs(L.backupPStart - sat.D.backup.pStart) > 0.03) notes.push(`spare start reliability ${pct(L.backupPStart)} vs datasheet ${pct(sat.D.backup.pStart)}`);
    if (notes.length) lines.push(`Incident history applied for Vendor ${sat.vendor} hardware (${L.n} incident${L.n === 1 ? '' : 's'}): ${notes.join(', ')}.`);
  }
  return lines;
}

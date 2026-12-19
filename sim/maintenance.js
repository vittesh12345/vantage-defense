/* Predictive maintenance: what Vantage infers about each satellite from its
   telemetry. MATHEMATICAL MODELS, no machine learning.

   - Thermal path identification: recursive least squares on the junction's
     heat balance, C dT/dt = P - (Tj - Tp)/R, estimates the actual thermal
     resistance of every satellite's processor cooling path, live.
   - Thermal prognosis: the identified model, run forward along the real
     orbit (sunlight, eclipse) at the current load, gives the time until the
     operating limit and the trip limit.
   - Power residuals: measured rail power against the datasheet power model
     exposes a latch-up drawing current the workload does not explain.
   - Utilisation residuals: load the scheduler did not put there is a runaway
     process.
   - Known-answer tests: every hosted model periodically re-runs a fixed
     input whose answer is known, which is the only way to see corrupted
     weights (duplicate-and-compare repeats the same wrong answer twice).
   - Array and battery estimates from generation and state-of-charge history.

   Each estimator sees only sat.tm (noisy sensors) and the datasheet. */

import { LIMITS, ENV_LOAD } from './hardware.js';
import { eciAt, eciToEcef, earthAngle, isSunlit } from './orbit.js';
import { SIGMA_SB, KELVIN } from './constants.js';
import { VERIF } from './workloads.js';

const WIN = 12;          // samples in the derivative window (60 s at dt = 5 s)
const LAMBDA = 0.995;    // RLS forgetting factor

export function initEstimates(sat) {
  const D = sat.D;
  return {
    g: 1 / D.Rjp,               // conductance estimate (W/K)
    Pcov: 4,                    // RLS covariance of g
    resVar: 25,                 // running residual variance (W^2)
    Rjp: D.Rjp,
    RjpSig: D.Rjp * 0.3,
    n: 0,
    win: [],                    // recent {Tj, Tp, P}
    arrayW: D.arrayW,
    battWh: D.battWh,
    socWin: [],
    latchW: 0, latchRes: 0, latchSince: null,
    runawayU: 0, utilRes: 0, runawaySince: null,
    katFail: new Set(),
    lastKat: 0,
    prog: null,                 // latest thermal prognosis
    power: null,                // latest power prognosis
    degradedFlag: false,
    sdcWin: [],                 // recent caught SDC times
    expectedCaughtWin: 0,
    backupKnownDead: false,
    plannedUtil: 0,
  };
}

/* One RLS update on the junction heat balance. */
function updateThermalId(sat) {
  const e = sat.est, tm = sat.tm, D = sat.D;
  e.win.push({ Tj: tm.Tj, Tp: tm.Tp, P: tm.pProc });
  if (e.win.length > WIN + 1) e.win.shift();
  if (e.win.length < WIN + 1) return;
  const a = e.win[0], b = e.win[WIN];
  const dTdt = (b.Tj - a.Tj) / (WIN * 5);
  let P = 0, y = 0;
  for (const s of e.win) { P += s.P; y += s.Tj - s.Tp; }
  P /= e.win.length; y /= e.win.length;
  if (P < 5 || y < 0.5) return; // processor off: nothing to identify
  const z = P - D.Cj * dTdt;
  const K = e.Pcov * y / (LAMBDA + y * e.Pcov * y);
  const res = z - y * e.g;
  e.g += K * res;
  e.Pcov = (e.Pcov - K * y * e.Pcov) / LAMBDA;
  e.Pcov = Math.min(Math.max(e.Pcov, 1e-6), 10);
  e.resVar = 0.98 * e.resVar + 0.02 * res * res;
  e.g = Math.max(e.g, 0.5);
  e.Rjp = 1 / e.g;
  const sigG = Math.sqrt(e.Pcov * e.resVar);
  e.RjpSig = Math.min(e.Rjp, sigG / (e.g * e.g) + 0.02 * e.Rjp);
  e.n += 1;
}

/* Forward-run the identified two-node thermal model along the real orbit.
   Returns crossing times (s from now) and the peak. */
export function thermalPrognosis(S, sat, opts = {}) {
  const e = sat.est, D = sat.D;
  const horizon = opts.horizon ?? 1800;
  const h = 15;
  const R = opts.R ?? e.Rjp;
  const pProc = opts.pProc ?? sat.tm.pProc;
  let Tj = sat.tm.Tj, Tp = sat.tm.Tp;
  const r = [0, 0, 0];
  let tWarn = null, tTrip = null, peak = Tj, peakT = 0;
  const env = (sunlit) => (sunlit ? ENV_LOAD.sunWm2 : ENV_LOAD.eclWm2) * D.radArea;
  for (let s = h; s <= horizon; s += h) {
    eciAt(sat.el, S.t + s, r);
    const lit = isSunlit(r, S.sun);
    const flow = (Tj - Tp) / R;
    Tj += h / D.Cj * (pProc - flow);
    const TpK = Tp + KELVIN;
    Tp += h / D.Cp * (flow + D.busW + env(lit) - D.eps * SIGMA_SB * D.radArea * TpK ** 4);
    if (Tj > peak) { peak = Tj; peakT = s; }
    if (tWarn === null && Tj >= LIMITS.tWarn) tWarn = s;
    if (tTrip === null && Tj >= LIMITS.tTrip) { tTrip = s; break; }
  }
  // steady state at this load and the current plate temperature
  const steady = sat.tm.Tp + R * pProc;
  return { at: S.t, tWarn, tTrip, peak, peakT, steady, R, pProc };
}

/* Battery state of charge projected over the next orbit at current loads. */
export function powerPrognosis(S, sat, opts = {}) {
  const e = sat.est;
  const horizon = opts.horizon ?? 6000;
  const h = 30;
  const load = opts.load ?? sat.tm.load;
  let soc = sat.tm.soc;
  let minSoc = soc, minT = 0;
  const r = [0, 0, 0];
  for (let s = h; s <= horizon; s += h) {
    eciAt(sat.el, S.t + s, r);
    const lit = isSunlit(r, S.sun);
    const gen = lit ? e.arrayW * 0.93 : 0;
    let dWh = (gen - load) * h / 3600;
    dWh = dWh > 0 ? dWh * 0.95 : dWh / 0.95;
    soc = Math.max(0, Math.min(1, soc + dWh / e.battWh));
    if (soc < minSoc) { minSoc = soc; minT = s; }
  }
  return { at: S.t, minSoc, minT };
}

/* Expected silent-corruption rate (per hour) for a workload on a satellite
   under a given verification mode, from what Vantage believes. */
export function sdcRates(sat, w, verifKey, fluxIndex, belief) {
  const v = VERIF[verifKey];
  const cap = (belief.capCU || sat.D.capCU) * (sat.mode === 'backup' && sat.D.backup ? sat.D.backup.capFrac : 1);
  const share = Math.min(1, w.rate * w.taskWork * v.overhead / cap);
  const seu = belief.seuRate * (sat.mode === 'backup' ? 0.05 : 1);
  const sdc = seu * fluxIndex * belief.fSdc * share;
  return { sdcPerHour: sdc, undetectedPerHour: sdc * (1 - v.coverage), share };
}

/* Called every step by the Vantage policy. Emits detections; the incident
   manager decides what is worth an incident. */
export function maintenanceStep(S, ctx, sat, detections) {
  const e = sat.est, tm = sat.tm, D = sat.D;
  const t = S.t;
  updateThermalId(sat);

  // heat path degradation (watch-level finding, before anything is wrong)
  const ratio = e.Rjp / D.Rjp;
  if (!e.degradedFlag && e.n > 20 && ratio > 1.5 && (e.Rjp - 2 * e.RjpSig) > D.Rjp * 1.25) {
    e.degradedFlag = true;
    ctx.emit('maint:thermal-degradation', sat, { ratio, Rjp: e.Rjp, nominal: D.Rjp });
  }

  // thermal prognosis every 30 s while computing
  if (S.k % 6 === 0 && tm.pProc > 5) {
    e.prog = thermalPrognosis(S, sat);
    const p = e.prog;
    if ((p.tTrip !== null && p.tTrip <= 1500) || (p.tWarn !== null && p.tWarn <= 900) || tm.Tj >= LIMITS.tWarn) {
      detections.push({ kind: 'thermal', sat: sat.idx, prog: p });
    }
  }

  // array estimate while sunlit, battery capacity from SOC slope
  if (sat.sunlit && tm.gen > 0) e.arrayW = 0.97 * e.arrayW + 0.03 * (tm.gen / 0.93);
  e.socWin.push({ t, soc: tm.soc, net: tm.gen - tm.load });
  if (e.socWin.length > 60) e.socWin.shift();
  if (e.socWin.length === 60 && S.k % 12 === 0) {
    const a = e.socWin[0], b = e.socWin[59];
    const dSoc = b.soc - a.soc;
    let wh = 0;
    for (let i = 1; i < e.socWin.length; i++) {
      const n = e.socWin[i].net;
      wh += (n > 0 ? n * 0.95 : n / 0.95) * 5 / 3600;
    }
    if (Math.abs(dSoc) > 0.02 && b.soc < 0.985 && a.soc < 0.985) {
      const capEst = Math.abs(wh / dSoc);
      if (capEst > 100 && capEst < 2 * D.battWh) e.battWh = 0.8 * e.battWh + 0.2 * capEst;
    }
  }
  if (S.k % 12 === 0) {
    e.power = powerPrognosis(S, sat);
    if (e.power.minSoc < LIMITS.socShed) detections.push({ kind: 'power', sat: sat.idx, prog: e.power });
  }

  // power residual: latch-up
  if (sat.mode === 'primary' || sat.mode === 'backup') {
    const b = sat.mode === 'backup' && D.backup ? D.backup : D;
    const expected = b.pIdleW + (b.pMaxW - b.pIdleW) * tm.util;
    const res = tm.pProc - expected;
    e.latchRes = 0.8 * e.latchRes + 0.2 * res;
    if (e.latchRes > 12) {
      if (e.latchSince === null) e.latchSince = t;
      if (t - e.latchSince >= 20) {
        e.latchW = e.latchRes;
        detections.push({ kind: 'latchup', sat: sat.idx, watts: e.latchRes });
      }
    } else { e.latchSince = null; e.latchW = 0; }

    // utilisation residual: runaway process
    const res2 = tm.util - Math.min(1, e.plannedUtil);
    e.utilRes = 0.85 * e.utilRes + 0.15 * res2;
    if (e.utilRes > 0.12) {
      if (e.runawaySince === null) e.runawaySince = t;
      if (t - e.runawaySince >= 45) {
        e.runawayU = e.utilRes;
        detections.push({ kind: 'runaway', sat: sat.idx, util: e.utilRes });
      }
    } else { e.runawaySince = null; e.runawayU = 0; }
  }

  // known-answer tests every 4 minutes on each hosted, running model
  if (t - e.lastKat >= 240) {
    e.lastKat = t;
    for (const w of S.wls) {
      if (w.host !== sat.idx || w.state !== 'run') continue;
      if (w.weightsBad) {
        if (!e.katFail.has(w.id)) {
          e.katFail.add(w.id);
          ctx.emit('maint:kat-fail', sat, { wid: w.id });
        }
        detections.push({ kind: 'integrity', sat: sat.idx, wid: w.id });
      } else e.katFail.delete(w.id);
    }
  }

  if (sat.mode === 'tripped') detections.push({ kind: 'trip', sat: sat.idx });
  if (!sat.islOk && !e.islFlag) {
    e.islFlag = true;
    ctx.emit('maint:isl-fault', sat, {});
  }
}

/* Predictive maintenance: what Vantage infers about each satellite from its
   telemetry. MATHEMATICAL MODELS, no machine learning.

   - Thermal path identification: recursive least squares on the junction's
     heat balance, C dT/dt = P - (Tj - Tp)/R, estimates the actual thermal
     resistance of every satellite's processor cooling path, live.
   - Degradation trend: a straight-line fit to the logarithm of the measured
     resistance over the last 20 minutes of computing gives its growth rate,
     with a standard error. A rate is used only when it is statistically
     clear and the same in both halves of the window, so a fault that just
     appeared (a step) is not mistaken for one that keeps getting worse.
   - Thermal prognosis: the identified model, run forward along the real
     orbit (sunlight, eclipse) at the current load, with the resistance
     growing at the measured rate, gives the time until the operating limit
     and the trip limit.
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
import { exp, log, hypot } from './dmath.js';

const WIN = 12;          // samples in the derivative window (60 s at dt = 5 s)
const LAMBDA = 0.995;    // RLS forgetting factor
const TREND_N = 40;      // 30 s blocks in the trend window (20 min of computing)
const TREND_MIN_N = 16;  // blocks needed before any rate is reported
const TREND_MIN_SPAN = 480;      // s of history the window must span
const TREND_MIN = 0.1 / 3600;    // slowest growth worth projecting: 10 % per hour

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
    trBlk: { n: 0, st: 0, sy: 0, sz: 0 }, // current 30 s block of raw samples
    trWin: [],                  // recent blocks {t, l = ln R}
    trSkip: 0,                  // blocks still to drop after a step
    trend: null,                // measured growth of the resistance, or null
    prog: null,                 // latest thermal prognosis
    power: null,                // latest power prognosis
    degradedFlag: false,
    sdcWin: [],                 // recent caught SDC times
    expectedCaughtWin: 0,
    backupKnownDead: false,
    plannedUtil: 0,
  };
}

/* One RLS update on the junction heat balance. The window balance is the
   exact discrete one: the power of the steps inside the window against the
   temperature differences that drove them. */
function updateThermalId(sat, t) {
  const e = sat.est, tm = sat.tm, D = sat.D;
  e.win.push({ Tj: tm.Tj, Tp: tm.Tp, P: tm.pProc });
  if (e.win.length > WIN + 1) e.win.shift();
  if (e.win.length < WIN + 1) return;
  const a = e.win[0], b = e.win[WIN];
  const dTdt = (b.Tj - a.Tj) / (WIN * 5);
  let P = 0, y = 0;
  for (let i = 1; i <= WIN; i++) P += e.win[i].P;
  for (let i = 0; i < WIN; i++) y += e.win[i].Tj - e.win[i].Tp;
  P /= WIN; y /= WIN;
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
  // the same balance, unfiltered, feeds the trend: summed per block, because
  // a ratio of sums is far less noisy than a sum of ratios
  if (z > 10 && y > 2) {
    const k = e.trBlk;
    k.n += 1; k.st += t - WIN * 5 / 2; k.sy += y; k.sz += z;
  }
}

function ols(pts, i0, i1) {
  const n = i1 - i0;
  let st = 0, sl = 0;
  for (let i = i0; i < i1; i++) { st += pts[i].t; sl += pts[i].l; }
  const tm = st / n, lm = sl / n;
  let sxx = 0, sxy = 0;
  for (let i = i0; i < i1; i++) { const d = pts[i].t - tm; sxx += d * d; sxy += d * (pts[i].l - lm); }
  const b = sxy / sxx;
  let ss = 0;
  for (let i = i0; i < i1; i++) { const r = pts[i].l - lm - b * (pts[i].t - tm); ss += r * r; }
  const s = Math.sqrt(ss / Math.max(1, n - 2));
  return { b, se: s / Math.sqrt(sxx), tm, lm, sxx, s, n };
}

/* Growth rate of the heat-path resistance from the block history. Declared
   at three standard errors, kept at one and a half, so it does not flicker. */
function fitTrend(pts, prev, t) {
  const n = pts.length;
  if (n < TREND_MIN_N || pts[n - 1].t - pts[0].t < TREND_MIN_SPAN) return null;
  const f = ols(pts, 0, n);
  const h = n >> 1;
  const f1 = ols(pts, 0, h), f2 = ols(pts, h, n);
  // a level step (a fault that just appeared) puts the whole rise in one half
  // of the window; a path that keeps degrading rises at one rate in both
  const steady = f1.b > 0 && f2.b > 0 && Math.abs(f1.b - f2.b) <= 3 * hypot(f1.se, f2.se) + 0.5 * f.b;
  const zMin = prev ? 1.5 : 3;
  if (!steady || f.b < (prev ? TREND_MIN / 2 : TREND_MIN) || f.b - zMin * f.se <= 0) return null;
  return { rate: f.b, se: f.se, tm: f.tm, lm: f.lm, sxx: f.sxx, s: f.s, n, since: prev ? prev.since : t };
}

/* Noise of the block series from successive differences (median, so one
   jump does not inflate it). */
function blockNoise(pts) {
  const d = [];
  for (let i = 1; i < pts.length; i++) d.push(Math.abs(pts[i].l - pts[i - 1].l));
  d.sort((a, b) => a - b);
  return d.length ? d[d.length >> 1] / (0.6745 * Math.SQRT2) : 0;
}

function closeTrendBlock(e, t) {
  const k = e.trBlk;
  const had = !!e.trend;
  if (k.n >= 3) {
    const b = { t: k.st / k.n, l: log(k.sy / k.sz) };
    const w = e.trWin;
    if (e.trSkip > 0) e.trSkip -= 1;
    else if (w.length >= 4 && Math.abs(b.l - w[w.length - 1].l) > Math.max(0.05, 6 * blockNoise(w))) {
      // the resistance jumped: a new fault, not a trend. Start the history
      // again after the transition (the 60 s balance window spans two blocks)
      w.length = 0;
      e.trend = null;
      e.trSkip = 2;
    } else {
      w.push(b);
      if (w.length > TREND_N) w.shift();
      e.trend = fitTrend(w, e.trend, t);
    }
  }
  k.n = 0; k.st = 0; k.sy = 0; k.sz = 0;
  return !had && !!e.trend;
}

/* Time for the resistance to double at a growth rate (per second), as text. */
export function doublingText(rate) {
  const s = Math.LN2 / rate;
  return s < 3 * 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
}

/* What Vantage believes the heat-path resistance is at time t: the RLS
   estimate when the path is stable; when it is measurably degrading, the
   trend line carried to t (the RLS lags a moving value, the line does not,
   and it keeps going while the processor is off and nothing is measured). */
export function heatPath(sat, t) {
  const e = sat.est;
  if (!e) return { R: sat.D.Rjp, sig: sat.D.Rjp * 0.3, rate: 0, se: 0 };
  const tr = e.trend;
  if (!tr) return { R: e.Rjp, sig: e.RjpSig, rate: 0, se: 0 };
  const d = t - tr.tm;
  const R = exp(tr.lm + tr.rate * d);
  const rel = tr.s * Math.sqrt(1 / tr.n + d * d / tr.sxx);
  return { R, sig: R * (rel + 0.02), rate: tr.rate, se: tr.se };
}

/* Forward-run the identified two-node thermal model along the real orbit.
   Returns crossing times (s from now) and the peak. */
export function thermalPrognosis(S, sat, opts = {}) {
  const D = sat.D;
  const horizon = opts.horizon ?? 1800;
  const h = 15;
  const hp = heatPath(sat, S.t);
  const R = opts.R ?? hp.R;
  const rate = opts.rate ?? hp.rate;
  const pProc = opts.pProc ?? sat.tm.pProc;
  let Tj = sat.tm.Tj, Tp = sat.tm.Tp;
  const r = [0, 0, 0];
  let tWarn = null, tTrip = null, peak = Tj, peakT = 0;
  const env = (sunlit) => (sunlit ? ENV_LOAD.sunWm2 : ENV_LOAD.eclWm2) * D.radArea;
  for (let s = h; s <= horizon; s += h) {
    eciAt(sat.el, S.t + s, r);
    const lit = isSunlit(r, S.sun);
    const flow = (Tj - Tp) / (R * exp(rate * (s - h)));
    Tj += h / D.Cj * (pProc - flow);
    const TpK = Tp + KELVIN;
    Tp += h / D.Cp * (flow + D.busW + env(lit) - D.eps * SIGMA_SB * D.radArea * TpK * TpK * TpK * TpK);
    if (Tj > peak) { peak = Tj; peakT = s; }
    if (tWarn === null && Tj >= LIMITS.tWarn) tWarn = s;
    if (tTrip === null && Tj >= LIMITS.tTrip) { tTrip = s; break; }
  }
  // steady state at this load and the current plate temperature, if the
  // path stopped degrading now
  const steady = sat.tm.Tp + R * pProc;
  return { at: S.t, tWarn, tTrip, peak, peakT, steady, R, rate, pProc };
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
  updateThermalId(sat, t);

  // heat path degradation (watch-level finding, before anything is wrong)
  const ratio = e.Rjp / D.Rjp;
  if (!e.degradedFlag && e.n > 20 && ratio > 1.5 && (e.Rjp - 2 * e.RjpSig) > D.Rjp * 1.25) {
    e.degradedFlag = true;
    ctx.emit('maint:thermal-degradation', sat, { ratio, Rjp: e.Rjp, nominal: D.Rjp });
  }

  // heat path still degrading (watch-level finding with a measured rate)
  if (S.k % 6 === 0 && closeTrendBlock(e, t)) {
    const hp = heatPath(sat, t);
    ctx.emit('maint:thermal-trend', sat, { rate: hp.rate, se: hp.se, ratio: hp.R / D.Rjp, doubling: doublingText(hp.rate) });
  }

  // thermal prognosis every 30 s while computing (none while the processor
  // is off: there is no load to project)
  if (S.k % 6 === 0 && tm.pProc > 5) {
    e.prog = thermalPrognosis(S, sat);
    const p = e.prog;
    if ((p.tTrip !== null && p.tTrip <= 1500) || (p.tWarn !== null && p.tWarn <= 900) || tm.Tj >= LIMITS.tWarn) {
      detections.push({ kind: 'thermal', sat: sat.idx, prog: p });
    }
  } else if (S.k % 6 === 0) e.prog = null;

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

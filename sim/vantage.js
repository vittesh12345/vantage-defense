/* The Vantage policy: what runs when Vantage is operating the constellation.

   Every step, for every satellite:
     - predictive maintenance reads the telemetry and updates its estimates
       (maintenance.js),
     - the radiation guard sets each workload's verification (guard.js).
   Then the incident manager turns detections into incidents, confirms them,
   writes a diagnosis from the numbers, asks the decision engine for ranked
   recovery options (decision.js), executes the selected one, watches it,
   re-decides if it fails, and closes the incident with a measured outcome
   compared against the prediction. The closed record is what the
   Reliability Engine learns from.

   RULES-BASED POLICY over MATHEMATICAL MODELS. No trained model. */

import { initEstimates, maintenanceStep, heatPath, doublingText } from './maintenance.js';
import { guardStep } from './guard.js';
import { decide, applyAction, exitSafe, HORIZON, POWER_HORIZON, CRIT_W } from './decision.js';
import { beliefParams } from './belief.js';
import { COMPUTING } from './physics.js';
import { LIMITS, PROFILES } from './hardware.js';
import { VERIF } from './workloads.js';

const CADENCE = { thermal: 30, power: 60, latchup: 5, integrity: 240, runaway: 5, trip: 5 };
const CONFIRM_N = { thermal: 2, power: 2, latchup: 1, integrity: 1, runaway: 1, trip: 1 };
const REEVAL_SEC = 300;
const MAX_DECISIONS = 6;
const RECUR_GAP = 120;   // a condition that returns this long after the last decision is decided again
const OPEN = new Set(['confirming', 'deciding', 'awaiting-approval', 'acting', 'escalated']);

export const INCIDENT_KINDS = {
  thermal: 'Processor overheating',
  power: 'Power shortfall',
  latchup: 'Processor latch-up',
  integrity: 'Corrupted model',
  runaway: 'Runaway process',
  trip: 'Processor thermal trip',
};

export function isOpen(inc) { return OPEN.has(inc.state); }

export function vantageStep(S, ctx) {
  const detections = [];
  for (const sat of S.sats) {
    if (!sat.est) sat.est = initEstimates(sat);
    const e = sat.est;
    // replay: the file's scheduled utilization, when it has one
    e.plannedUtil = ctx.plannedUtil ? ctx.plannedUtil(sat) : plannedUtil(S, sat);
    observe(S, sat);
    maintenanceStep(S, ctx, sat, detections);
    // replay of imported telemetry: no flux channel, no verification changes
    if (!(ctx.skipGuard && ctx.skipGuard(sat))) guardStep(S, ctx, sat);
  }
  // replay: drop detections whose channels the imported file does not have
  manageIncidents(S, ctx, ctx.detectionFilter ? ctx.detectionFilter(detections) : detections);
  closeWindows(S);
  updateStatus(S);
}

/* Calibration windows. The forecast behind an action covers a set of
   satellites for its look-ahead horizon, and gives pHeld, the chance that
   the action holds over that scope: it completes, no processor in the set
   trips, and no processor in the set delivers a corrupted result. Record
   the set's counters when the action is executed, and observe them when the
   horizon ends: the same satellites, the same window. Corrupted results are
   counted per processor, as the forecast counts them, so a workload that
   arrives in the set or leaves it during the window counts while it is
   there, in both.

   A window can also end early: a later action for the same incident
   overtakes it, or the run ends inside it. It is observed then, as it
   stands, and marked partial. Which windows can be scored is decided where
   they are scored (calibrationSample in incidents.js). */
function openWindow(S, pred) {
  const sc = pred && pred.scope;
  if (!sc || pred.pHeld == null) return null;
  return {
    t1: S.t + sc.horizon,
    sats: sc.sats.slice(),
    corrupted0: sc.sats.map((i) => S.sats[i].counters.corrupted.slice()),
    trips0: sc.sats.map((i) => S.sats[i].counters.trips),
    obs: null,
  };
}

/* What happened in an action's window so far. partial: null when the
   horizon has ended, else why the window ended early. corrupt counts the
   corrupted results the set delivered; corruptW weighs them by criticality,
   as the decision utility does. */
function observeWindow(S, a, partial = null) {
  const win = a.window;
  let corrupt = 0, corruptW = 0, trips = 0;
  win.sats.forEach((i, j) => {
    const c = S.sats[i].counters;
    trips += c.trips - win.trips0[j];
    for (const crit of [1, 2, 3]) {
      const d = c.corrupted[crit] - win.corrupted0[j][crit];
      corrupt += d;
      corruptW += CRIT_W[crit] * d;
    }
  });
  win.obs = { t: S.t, partial, done: a.status === 'done', failed: a.status === 'failed', tripped: trips > 0, corrupt, corruptW };
}

/* Close every window whose horizon has ended. Only an incident's latest
   action can still have an open window: a new action closes the one before
   it (see execute). */
function closeWindows(S) {
  for (const inc of S.incidents) {
    const a = inc.actions[inc.actions.length - 1];
    const win = a && a.window;
    if (!win || win.obs || S.t < win.t1) continue;
    observeWindow(S, a);
  }
}

/* What the onboard scheduler expects the processor to be doing. */
function plannedUtil(S, sat) {
  const B = beliefParams(S, sat);
  const C = sat.mode === 'backup' && B.backup ? B.capCU * B.backup.capFrac : B.capCU;
  let a = 0;
  for (const w of S.wls) if (w.host === sat.idx && w.state === 'run') a += w.alloc;
  return C > 0 ? a / C : 0;
}

/* Evidence for the incident database: verification reports every caught
   corruption, so the observed count is real telemetry; the expected count
   is what the datasheet predicts for the same exposure. Watchdog reboots
   are timed. */
function observe(S, sat) {
  const e = sat.est;
  if (e.sdcExp == null) { e.sdcExp = 0; e.reboots = []; e.rebootStart = null; e.mark = { obs: 0, exp: 0, reboots: 0 }; }
  if (COMPUTING.has(sat.mode)) {
    let total = 0, cov = 0;
    for (const w of S.wls) if (w.host === sat.idx && w.state === 'run' && w.alloc > 0) total += w.alloc;
    if (total > 0) {
      for (const w of S.wls) if (w.host === sat.idx && w.state === 'run' && w.alloc > 0) cov += (w.alloc / total) * VERIF[w.verif].coverage;
      const seu = sat.D.seuRate * (sat.mode === 'backup' ? 0.05 : 1);
      e.sdcExp += seu * Math.max(0, sat.tm.flux) * sat.D.fSdc * sat.tm.util * cov * S.dt / 3600;
    }
  }
  if (sat.mode === 'rebooting' && e.rebootStart == null) e.rebootStart = S.t;
  else if (sat.mode !== 'rebooting' && e.rebootStart != null) {
    e.reboots.push({ sec: S.t - e.rebootStart, datasheet: sat.D.rebootSec });
    e.rebootStart = null;
  }
}

/* ------------------------------------------------------------------ */
/* Incident manager                                                    */
/* ------------------------------------------------------------------ */

function findOpen(S, satIdx, kind) {
  for (let i = S.incidents.length - 1; i >= 0; i--) {
    const inc = S.incidents[i];
    if (inc.sat === satIdx && isOpen(inc) && (kind == null || inc.kind === kind)) return inc;
  }
  return null;
}

function manageIncidents(S, ctx, detections) {
  for (const d of detections) {
    let inc = findOpen(S, d.sat, d.kind);
    if (!inc && d.kind === 'trip') {
      // a trip during an open thermal incident belongs to that incident
      const th = findOpen(S, d.sat, 'thermal');
      if (th) continue; // handled in monitor()
    }
    if (!inc && d.kind === 'thermal' && findOpen(S, d.sat, 'trip')) continue;
    if (!inc) inc = openIncident(S, ctx, d);
    inc.lastSeen = S.t;
    if (inc.lastSeenK !== S.k) { inc.seen += 1; inc.lastSeenK = S.k; }
    inc.lastDetection = summarize(d);
  }
  for (const inc of S.incidents) {
    if (!isOpen(inc)) continue;
    const sat = S.sats[inc.sat];
    if (sat.Tj > (inc.peakTj ?? -Infinity)) inc.peakTj = sat.tm.Tj;
    switch (inc.state) {
      case 'confirming': {
        if (S.t - inc.lastSeen > 2 * CADENCE[inc.kind] + 5) {
          inc.state = 'dismissed';
          inc.closedAt = S.t;
          inc.outcome = { success: true, note: 'Condition cleared before confirmation. No action taken.' };
          ctx.emit('incident:dismissed', sat, { id: inc.id, kind: inc.kind });
        } else if (inc.seen >= CONFIRM_N[inc.kind]) {
          confirm(S, ctx, inc);
        }
        break;
      }
      case 'acting':
      case 'escalated':
        monitor(S, ctx, inc);
        break;
      default:
        break;
    }
  }
}

function summarize(d) {
  const out = { kind: d.kind };
  if (d.prog) out.prog = { tWarn: d.prog.tWarn, tTrip: d.prog.tTrip, peak: d.prog.peak, R: d.prog.R, pProc: d.prog.pProc, minSoc: d.prog.minSoc, minT: d.prog.minT };
  if (d.watts != null) out.watts = d.watts;
  if (d.util != null) out.util = d.util;
  if (d.wid) out.wid = d.wid;
  return out;
}

function openIncident(S, ctx, d) {
  const sat = S.sats[d.sat];
  const inc = {
    id: S.nextIncidentId++,
    kind: d.kind,
    title: INCIDENT_KINDS[d.kind],
    sat: sat.idx, satId: sat.id, vendor: sat.vendor, arch: sat.arch || PROFILES[sat.vendor].arch,
    state: 'confirming',
    openedAt: S.t, lastSeen: S.t, seen: 0, lastSeenK: -1,
    confirmedAt: null, decidedAt: null, closedAt: null,
    wid: d.wid ?? null,
    trigger: summarize(d),
    conditions: null, precursors: [], diagnosis: [], components: [],
    decisions: [], actions: [], outcome: null, evidence: null, truth: null,
    peakTj: sat.tm.Tj,
  };
  S.incidents.push(inc);
  ctx.emit('incident:open', sat, { id: inc.id, kind: inc.kind });
  return inc;
}

function radiationSource(flux) {
  if (flux.spe > Math.max(flux.saa, flux.gcr)) return 'solar particle event';
  if (flux.saa > flux.gcr) return 'South Atlantic Anomaly';
  return 'cosmic rays at high magnetic latitude';
}

export function snapshotConditions(S, sat) {
  const e = sat.est;
  const hp = heatPath(sat, S.t);
  const hosted = S.wls.filter((w) => w.host === sat.idx);
  return {
    t: S.t,
    lat: sat.lat, lon: sat.lon, mlat: sat.mlat, sunlit: sat.sunlit,
    flux: sat.tm.flux, fluxParts: { ...sat.flux }, radiationSource: radiationSource(sat.flux),
    Tj: sat.tm.Tj, Tp: sat.tm.Tp, pProc: sat.tm.pProc, util: sat.tm.util, soc: sat.tm.soc,
    mode: sat.mode, throttled: sat.throttled,
    Rjp: hp.R, RjpNominal: sat.D.Rjp, RjpRatio: hp.R / sat.D.Rjp, RjpRate: hp.rate * 3600,
    arrayW: e.arrayW, battWh: e.battWh,
    workloads: hosted.map((w) => ({ id: w.id, name: w.name, crit: w.crit, verif: w.verif, state: w.state, backlogFrac: w.backlog / w.bufferCap })),
    health: sat.health,
  };
}

const PRECURSOR_TYPES = new Set(['compute:verif-change', 'maint:thermal-degradation', 'maint:thermal-trend', 'thermal:throttle', 'compute:sdc-caught',
  'compute:sefi', 'fault:injected', 'maint:kat-fail', 'compute:buffer-overflow', 'power:undervoltage', 'transfer:complete']);

function precursors(S, sat, windowSec = 1800) {
  const out = [];
  for (let i = S.events.length - 1; i >= 0; i--) {
    const ev = S.events[i];
    if (ev.t < S.t - windowSec) break;
    if (!PRECURSOR_TYPES.has(ev.type)) continue;
    if (ev.type === 'fault:injected') continue; // ground truth, not something Vantage saw
    if (ev.sat !== sat.idx) continue;
    out.push({ t: ev.t, type: ev.type, data: ev.data });
    if (out.length >= 40) break;
  }
  return out.reverse();
}

function fmtMin(s) { return s == null ? 'beyond 30 min' : `${(s / 60).toFixed(1)} min`; }
const Z90 = 1.6449; // two-sided 90 % normal quantile

export function diagnose(S, sat, inc) {
  const e = sat.est, tm = sat.tm, D = sat.D;
  const lines = [];
  const comps = [];
  switch (inc.kind) {
    case 'thermal': {
      const w = e.win;
      const rate = w.length > 1 ? (w[w.length - 1].Tj - w[0].Tj) / ((w.length - 1) * S.dt) * 60 : 0;
      lines.push(`Junction ${tm.Tj.toFixed(1)} °C, ${rate >= 0 ? 'rising' : 'falling'} ${Math.abs(rate).toFixed(1)} °C/min at ${tm.pProc.toFixed(0)} W processor power.`);
      const hp = heatPath(sat, S.t);
      const ratio = hp.R / D.Rjp;
      if (ratio > 1.3) {
        lines.push(`Identified junction-to-radiator resistance ${hp.R.toFixed(3)} K/W, ${ratio.toFixed(1)}x the ${D.Rjp.toFixed(3)} K/W datasheet value: the heat path is degraded.`);
      } else if (hp.rate > 0) {
        lines.push(`Identified junction-to-radiator resistance ${hp.R.toFixed(3)} K/W, ${ratio.toFixed(1)}x the ${D.Rjp.toFixed(3)} K/W datasheet value.`);
      } else {
        lines.push(`Thermal path matches the datasheet (${hp.R.toFixed(3)} K/W): the heat comes from load, not from a fault.`);
      }
      if (hp.rate > 0) {
        const span = Math.round((e.trWin[e.trWin.length - 1].t - e.trWin[0].t) / 60);
        const lo = hp.rate + Z90 * hp.se, hi = hp.rate - Z90 * hp.se;
        lines.push(`It is still rising: ${span} min of telemetry show the resistance doubling every ${doublingText(hp.rate)} (90% interval ${doublingText(lo)} to ${hi > 0 ? doublingText(hi) : 'no growth'}). The forecast carries that growth forward.`);
      }
      if (ratio > 1.3 || hp.rate > 0) comps.push('Heat pipes / thermal path');
      comps.push('Processor');
      const p = e.prog;
      if (p) {
        const at = `At this load${p.rate > 0 ? ', with the heat path degrading at that rate,' : ''} the junction`;
        if (p.tWarn == null) lines.push(`${at} stays below the ${LIMITS.tWarn} °C operating limit for the next 30 min.`);
        else if (p.tTrip == null) lines.push(`${at} reaches the ${LIMITS.tWarn} °C operating limit in ${fmtMin(p.tWarn)} and stays below the ${LIMITS.tTrip} °C trip limit for the next 30 min.`);
        else lines.push(`${at} reaches the ${LIMITS.tWarn} °C operating limit in ${fmtMin(p.tWarn)} and the ${LIMITS.tTrip} °C trip limit in ${fmtMin(p.tTrip)}.`);
      }
      const up = [...S.events].reverse().find((ev) => ev.sat === sat.idx && ev.type === 'compute:verif-change' && ev.data && ev.data.reason === 'radiation' && ev.t > S.t - 1800);
      if (up) {
        const wl = S.wls.find((x) => x.id === up.data.wid);
        lines.push(`Load rose at T+${(up.t / 60).toFixed(1)} min when ${wl ? wl.name : up.data.wid} protection was raised from ${VERIF[up.data.from].short} to ${VERIF[up.data.to].short} at flux index ${up.data.flux.toFixed(0)} (${radiationSource(sat.flux)}): ${VERIF[up.data.to].overhead.toFixed(2)}x compute for the same results.`);
      }
      break;
    }
    case 'power': {
      const p = e.power;
      lines.push(`Battery projected to fall to ${Math.round((p ? p.minSoc : tm.soc) * 100)}% within the next orbit at ${tm.load.toFixed(0)} W load.`);
      const aRatio = e.arrayW / D.arrayW, bRatio = e.battWh / D.battWh;
      if (aRatio < 0.85) { lines.push(`Array output estimate ${e.arrayW.toFixed(0)} W against ${D.arrayW} W datasheet (${Math.round(aRatio * 100)}%): generation shortfall.`); comps.push('Solar array'); }
      if (bRatio < 0.85) { lines.push(`Battery capacity estimate ${e.battWh.toFixed(0)} Wh against ${D.battWh} Wh datasheet (${Math.round(bRatio * 100)}%): storage shortfall.`); comps.push('Battery'); }
      if (!comps.length) { lines.push('Array and battery match their datasheets: the shortfall comes from load.'); comps.push('Power budget'); }
      break;
    }
    case 'latchup': {
      const b = sat.mode === 'backup' && D.backup ? D.backup : D;
      const expected = b.pIdleW + (b.pMaxW - b.pIdleW) * tm.util;
      lines.push(`Processor rail draws ${(tm.pProc - expected).toFixed(0)} W more than the power model predicts at ${Math.round(tm.util * 100)}% utilization (${tm.pProc.toFixed(0)} W measured, ${expected.toFixed(0)} W expected), for ${Math.round(S.t - (e.latchSince ?? S.t))} s.`);
      lines.push('Signature of a micro latch-up: too small to trip the rail limiter, and it damages the part for as long as it persists. Only a power cycle clears it.');
      comps.push('Processor power rail');
      break;
    }
    case 'integrity': {
      const w = S.wls.find((x) => x.id === inc.wid);
      lines.push(`Known-answer test failed on ${w ? w.name : inc.wid}: the model returns a wrong answer for an input whose answer is known.`);
      lines.push('Duplicate-and-compare cannot see this: both copies run the same corrupted weights and agree with each other. Every result from this model is suspect until it is reloaded.');
      comps.push('Model weights in memory');
      break;
    }
    case 'runaway': {
      lines.push(`Processor utilization ${Math.round(tm.util * 100)}% against ${Math.round(e.plannedUtil * 100)}% scheduled, for ${Math.round(S.t - (e.runawaySince ?? S.t))} s: ${Math.round(e.utilRes * 100)} points of load no scheduled workload explains.`);
      lines.push('Signature of a runaway flight-software process: heat and power with no work to show for it.');
      comps.push('Flight software');
      break;
    }
    case 'trip': {
      lines.push(`Processor shut down by hardware thermal protection (junction ${tm.Tj.toFixed(0)} °C). Hosted workloads have stopped; their input buffers are filling.`);
      comps.push('Processor');
      break;
    }
    default:
      break;
  }
  return { lines, components: comps };
}

function confirm(S, ctx, inc) {
  const sat = S.sats[inc.sat];
  inc.confirmedAt = S.t;
  inc.conditions = snapshotConditions(S, sat);
  inc.precursors = precursors(S, sat);
  const dg = diagnose(S, sat, inc);
  inc.diagnosis = dg.lines;
  inc.components = dg.components;
  inc.w0 = Object.fromEntries(S.wls.map((w) => [w.id, { arrived: w.arrived, delivered: w.delivered, corrupt: w.corrupt, lost: w.lost, caught: w.caught }]));
  inc.e0 = S.sats.map((s) => s.energy.procWh + s.energy.islWh);
  ctx.emit('incident:confirm', sat, { id: inc.id, kind: inc.kind });
  runDecision(S, ctx, inc, 'initial');
}

function compactPred(p) {
  if (!p) return null;
  return {
    reliability: p.reliability, pHeld: p.pHeld, pAction: p.pAction, pTrip: p.pTrip, thru: p.thru, missionImpact: p.missionImpact,
    energyWh: p.energyWh, recoverySec: p.recoverySec, damage: p.damage, peakTj: p.peakTj, minSoc: p.minSoc,
    overWarnSec: p.overWarnSec, tripAt: p.tripAt, lost3Frac: p.lost3Frac, undet3: p.undet3, undetW: p.undetW,
    maxTargetUtil: p.maxTargetUtil, transfer: p.transfer, tasks: p.tasks, margin: p.margin, loadMax: p.loadMax, otherThru23: p.otherThru23,
  };
}

function compactOption(o) {
  return {
    action: o.action, label: o.label, summary: o.summary, target: o.target ?? null, wid: o.wid ?? null,
    wids: o.wids || [], cap: o.cap ?? null, until: o.until ?? null, deferSec: o.deferSec ?? null,
    route: o.route ? { path: o.route.path.slice(), rate: o.route.rate, hops: o.route.hops, maxRange: o.route.maxRange } : null,
    unavailable: o.unavailable || null, fallback: !!o.fallback,
    pred: compactPred(o.pred), valid: o.valid, violations: o.violations, utility: isFinite(o.utility) ? o.utility : null,
    rank: o.rank, altTargets: o.altTargets || null,
    candidates: o.candidates ? o.candidates.map((c) => ({ target: c.target, id: c.id, reasons: c.reasons, after: c.after, flux: c.flux, verif: c.verif, rate: c.route ? c.route.rate : null, hops: c.route ? c.route.hops : null })) : null,
  };
}

function runDecision(S, ctx, inc, reason) {
  const sat = S.sats[inc.sat];
  const kind = inc.tripped ? 'trip' : inc.kind;
  const dec = decide(S, sat, { id: inc.id, kind, wid: inc.wid }, { priorities: S.priorities });
  if (inc.state === 'escalated' && dec.noValid) {
    // still no way out: note the re-check, keep holding safe
    inc.reevaluations = (inc.reevaluations || 0) + 1;
    inc.lastReeval = { at: S.t, blocking: dec.options.filter((o) => !o.fallback).slice(0, 3).map((o) => `${o.label}: ${o.violations[0]}`) };
    return;
  }
  inc.state = 'deciding';
  inc.lastDecisionAt = S.t;
  const options = dec.options.map(compactOption);
  const selIdx = dec.options.indexOf(dec.selected);
  const rec = {
    at: S.t, reason, kind, options, selectedIndex: selIdx, selected: options[selIdx],
    noValid: dec.noValid, rationale: dec.rationale, weights: dec.weights, priorities: S.priorities || 'balanced',
    learnedApplied: !!(S.learned && S.learned.vendors && S.learned.vendors[sat.vendor] && S.learned.vendors[sat.vendor].n),
  };
  inc.decisions.push(rec);
  if (inc.decidedAt == null) inc.decidedAt = S.t;
  // the outcome is measured on the workloads of the option that is executed
  // (execute() sets them), never on a recommendation still awaiting approval
  ctx.emit('decision', sat, { incidentId: inc.id, action: dec.selected.action, target: dec.selected.target ?? null, noValid: dec.noValid, n: inc.decisions.length, reason });
  // replay of recorded telemetry cannot change what happened: every decision
  // there is a recommendation, held like one awaiting an operator
  if (S.replay || (S.approval === 'operator' && !dec.noValid)) {
    inc.state = 'awaiting-approval';
    inc.pending = { decision: dec, rec, rev: S.rev || 0 };
    return;
  }
  execute(S, ctx, inc, dec.selected, rec);
}

/* Replay of imported telemetry. Nothing there can be executed, so a
   recommendation stays open while the file still shows the condition, and is
   made again every REEVAL_SEC from the newer numbers (up to MAX_DECISIONS).
   When the condition has not been seen for `clearSec`, the incident closes
   as cleared in the telemetry: whatever ended it happened on the real
   satellite, not here. */
export function reviewRecommendations(S, ctx, clearSec = 600) {
  for (const inc of S.incidents) {
    if (inc.state !== 'awaiting-approval') continue;
    const sat = S.sats[inc.sat];
    if (S.t - inc.lastSeen > clearSec) {
      inc.pending = null;
      close(S, ctx, inc, 'cleared');
      inc.outcome.note = 'Condition no longer seen in the telemetry. The replay cannot say what ended it.';
    } else if (inc.lastSeen === S.t && S.t - (inc.lastDecisionAt ?? 0) >= REEVAL_SEC && inc.decisions.length < MAX_DECISIONS) {
      inc.pending = null;
      runDecision(S, ctx, inc, 'Condition persists in the telemetry');
    } else if (sat.mode === 'tripped' && !inc.tripped && inc.kind !== 'trip') {
      inc.tripped = true;
      inc.trippedAt = S.t;
      ctx.emit('incident:tripped', sat, { id: inc.id });
      inc.pending = null;
      runDecision(S, ctx, inc, 'Processor tripped');
    }
  }
}

/* Operator approval (sandbox): execute any listed option. */
export function approve(S, ctx, incId, optionIndex = null) {
  const inc = S.incidents.find((i) => i.id === incId);
  if (!inc || inc.state !== 'awaiting-approval') return false;
  const { decision, rec } = inc.pending;
  const idx = optionIndex ?? decision.options.indexOf(decision.selected);
  const opt = decision.options[idx];
  if (!opt || opt.unavailable) return false;
  // an operator's decision is a user action, logged with its time like an
  // injected fault: runs that differ only in what was approved are
  // different runs, and their incidents are recorded separately
  (S.userLog || (S.userLog = [])).push({ kind: 'approve', t: S.t, incident: inc.id, index: idx, action: opt.action });
  if (S.t !== decision.at || (S.rev || 0) !== inc.pending.rev) {
    // the state changed after this plan was made: the simulation moved on,
    // a fault was injected, or another approved action reserved capacity or
    // a route in the same step. Its route, workloads and deadlines may be
    // stale, so plan again from the live state. The new plan waits for a
    // fresh approval, unless no valid action is left (safe mode, escalated).
    inc.pending = null;
    runDecision(S, ctx, inc, 'Re-planned before approval: the situation changed after the decision');
    if (inc.state === 'awaiting-approval') return 'replanned';
    return inc.state === 'escalated' ? 'escalated' : true;
  }
  rec.override = idx !== decision.options.indexOf(decision.selected) ? { index: idx, action: opt.action } : null;
  inc.pending = null;
  execute(S, ctx, inc, opt, rec);
  return true;
}

function execute(S, ctx, inc, opt, rec) {
  const sat = S.sats[inc.sat];
  // every executed action changes the state other pending plans were made on
  S.rev = (S.rev || 0) + 1;
  // this action overtakes the incident's previous one: observe that one's
  // window as it stands, before anything changes
  const prev = inc.actions[inc.actions.length - 1];
  if (prev && prev.window && !prev.window.obs) observeWindow(S, prev, S.t >= prev.window.t1 ? null : 'superseded');
  if (sat.mode === 'off' && sat.offReason === 'safe' && opt.action !== 'safe-mode') exitSafe(S, ctx, sat);
  if (opt.action === 'safe-mode' && sat.mode === 'off' && sat.offReason === 'safe') {
    // already safe: nothing new to execute
  } else {
    applyAction(S, ctx, sat, { ...opt, incidentId: inc.id });
  }
  // the executed option (an operator may override the recommendation) is the
  // one whose workloads and prediction the outcome is measured against; the
  // recommendation stays in the decision record for audit
  inc.focusWids = opt.wids || [];
  const act = {
    t: S.t, action: opt.action, label: opt.label, target: opt.target ?? null, wid: opt.wid ?? null,
    wids: (opt.wids || []).slice(),
    predicted: compactPred(opt.pred), status: 'executing', doneAt: null, failReason: null,
    window: openWindow(S, opt.pred),
  };
  if (opt.action === 'transfer') {
    const tr = S.transfers.filter((x) => x.incidentId === inc.id && x.wid === opt.wid && x.start === S.t).pop();
    act.tid = tr ? tr.id : null;
  }
  // temporary measures only count as a resolution once they have ended
  if (opt.action === 'reduce') act.holdUntil = sat.capUntil;
  else if (opt.action === 'repeat') act.holdUntil = Math.max(...S.wls.filter((w) => w.host === sat.idx && w.lockUntil != null).map((w) => w.lockUntil), S.t);
  else if (opt.action === 'defer') act.holdUntil = opt.until;
  inc.actions.push(act);
  inc.actStartedAt = S.t;
  inc.lastEval = S.t;
  if (rec.noValid) {
    inc.state = 'escalated';
    ctx.emit('incident:escalate', sat, { id: inc.id });
  } else inc.state = 'acting';
  ctx.emit('action', sat, { incidentId: inc.id, action: opt.action, target: opt.target ?? null, tid: act.tid ?? null });
}

function actionProgress(S, sat, act) {
  switch (act.action) {
    case 'transfer': {
      const tr = S.transfers.find((x) => x.id === act.tid);
      if (!tr) return 'failed';
      if (tr.state === 'done') return 'done';
      if (tr.state === 'aborted') { act.failReason = 'Transfer aborted: the crosslink route was lost'; return 'failed'; }
      return 'executing';
    }
    case 'backup': {
      if (sat.mode === 'backup-start') return 'executing';
      // the spare reports how its start sequence ended (telemetry); that
      // report, not the mode now, is the evidence about the spare
      const res = sat.backupStart && sat.backupStart.t >= act.t ? sat.backupStart : null;
      // started: the processor runs on the spare, even if the bus has shed
      // the payload or the watchdog is rebooting it since
      if (sat.mode === 'backup' || (res && res.ok)) return 'done';
      if (res) {
        act.failReason = 'Spare processor failed to start';
        sat.est.backupKnownDead = true;
        (sat.est.backupLog || (sat.est.backupLog = [])).push({ t: S.t, ok: false });
      } else {
        // the start never finished (the bus shed the payload during the start
        // sequence, for one): says nothing about the spare, so it is neither
        // ruled out nor learned from
        act.failReason = 'Spare start interrupted before it finished';
        act.interrupted = true;
      }
      return 'failed';
    }
    case 'power-cycle':
      return sat.mode === 'power-cycle' ? 'executing' : 'done';
    case 'reload-weights': {
      const busy = S.wls.some((w) => w.host === sat.idx && w.state === 'reload');
      if (!busy) sat.est.lastKat = -Infinity; // re-test immediately
      return busy ? 'executing' : 'done';
    }
    case 'restart':
      return COMPUTING.has(sat.mode) ? 'done' : 'executing';
    default:
      return 'done';
  }
}

function servedAll(S, inc) {
  const wids = inc.focusWids || [];
  for (const id of wids) {
    const w = S.wls.find((x) => x.id === id);
    if (!w) continue;
    if (w.state !== 'run') return false;
    if (!COMPUTING.has(S.sats[w.host].mode)) return false;
  }
  return true;
}

function isResolved(S, sat, inc) {
  const e = sat.est, tm = sat.tm;
  if (!servedAll(S, inc)) return false;
  if (S.transfers.some((tr) => tr.incidentId === inc.id && (tr.state === 'active' || tr.state === 'stalled'))) return false;
  const kind = inc.tripped ? 'trip' : inc.kind;
  switch (kind) {
    case 'thermal': {
      if (tm.Tj < LIMITS.tSafe) return true;
      const p = e.prog;
      if (p && p.at >= S.t - 30 && p.tWarn === null && tm.Tj < LIMITS.tWarn - 3) {
        inc.calmCount = (inc.calmCount || 0) + (inc.calmAt !== p.at ? 1 : 0);
        inc.calmAt = p.at;
        return inc.calmCount >= 3;
      }
      inc.calmCount = 0;
      return false;
    }
    case 'power':
      return !!(e.power && e.power.minSoc >= LIMITS.socShed + 0.03 && e.power.at >= S.t - 60);
    case 'latchup':
      return COMPUTING.has(sat.mode) && e.latchRes < 6;
    case 'integrity':
      return S.t - e.lastKat < 10 && !e.katFail.has(inc.wid);
    case 'runaway':
      return COMPUTING.has(sat.mode) && e.utilRes < 0.05;
    case 'trip':
      return COMPUTING.has(sat.mode) && tm.Tj < LIMITS.tSafe + 5;
    default:
      return false;
  }
}

function monitor(S, ctx, inc) {
  const sat = S.sats[inc.sat];
  const act = inc.actions[inc.actions.length - 1];
  if (act && act.status === 'executing') {
    const st = actionProgress(S, sat, act);
    if (st === 'done') {
      act.status = 'done';
      act.doneAt = S.t;
      if (act.action === 'backup') (sat.est.backupLog || (sat.est.backupLog = [])).push({ t: S.t, ok: true });
      ctx.emit('action:done', sat, { incidentId: inc.id, action: act.action });
    } else if (st === 'failed') {
      act.status = 'failed';
      act.doneAt = S.t;
      ctx.emit('action:failed', sat, { incidentId: inc.id, action: act.action, reason: act.failReason });
      if (inc.decisions.length < MAX_DECISIONS) { runDecision(S, ctx, inc, `${act.label} failed: ${act.failReason}`); return; }
      close(S, ctx, inc, 'failed');
      return;
    }
  }
  if (sat.mode === 'tripped' && !inc.tripped && inc.kind !== 'trip') {
    inc.tripped = true;
    inc.trippedAt = S.t;
    if (act && act.status === 'executing') act.status = 'overtaken';
    ctx.emit('incident:tripped', sat, { id: inc.id });
    runDecision(S, ctx, inc, 'Processor tripped');
    return;
  }
  if (inc.state === 'escalated') {
    // keep looking for a way out while safe
    if (S.t - inc.lastEval >= REEVAL_SEC) {
      inc.lastEval = S.t;
      runDecision(S, ctx, inc, 'Re-evaluation while safe');
    }
    return;
  }
  const holding = act && act.holdUntil != null && S.t < act.holdUntil;
  // the condition came back after the last decision: decide again
  const gap = act && act.action === 'continue' ? 600 : RECUR_GAP;
  if (inc.lastSeen === S.t && act && act.status !== 'executing' && S.t - (inc.lastDecisionAt ?? 0) >= gap) {
    if (inc.decisions.length < MAX_DECISIONS) { runDecision(S, ctx, inc, holding ? 'Condition persists under the current measure' : 'Condition returned'); return; }
    close(S, ctx, inc, 'failed');
    return;
  }
  if (!holding && isResolved(S, sat, inc)) {
    close(S, ctx, inc, inc.tripped ? 'failed' : 'resolved');
    return;
  }
  if (!holding && S.t - inc.actStartedAt > (inc.kind === 'power' ? POWER_HORIZON : HORIZON) + 600) {
    if (inc.decisions.length < MAX_DECISIONS) runDecision(S, ctx, inc, 'Not resolved within the look-ahead window');
    else close(S, ctx, inc, 'failed');
  }
}

/* Measured outcome against the prediction that justified the action. */
function measureOutcome(S, inc, state) {
  const sat = S.sats[inc.sat];
  // measured against the prediction of the action that was executed: a
  // recommendation that was never approved predicted nothing that happened
  const lastAct = inc.actions[inc.actions.length - 1];
  const pred = lastAct && lastAct.predicted ? lastAct.predicted : null;
  const focus = new Set(inc.focusWids || []);
  let lost = 0, corrupt = 0, arrived = 0, delivered = 0, caught = 0;
  for (const w of S.wls) {
    if (!focus.has(w.id) || !inc.w0 || !inc.w0[w.id]) continue;
    const z = inc.w0[w.id];
    lost += w.lost - z.lost; corrupt += w.corrupt - z.corrupt; arrived += w.arrived - z.arrived;
    delivered += w.delivered - z.delivered; caught += w.caught - z.caught;
  }
  let energyWh = 0;
  if (inc.e0) {
    const involved = new Set([inc.sat]);
    for (const a of inc.actions) if (a.target != null) involved.add(a.target);
    for (const i of involved) energyWh += S.sats[i].energy.procWh + S.sats[i].energy.islWh - inc.e0[i];
  }
  const recoverySec = inc.confirmedAt != null ? S.t - inc.confirmedAt : null;
  const success = state === 'resolved';
  const out = {
    success,
    recoverySec,
    peakTj: inc.peakTj,
    tripped: !!inc.tripped,
    focus: { arrived, delivered, lost, corrupt, caught, lostFrac: arrived > 0 ? lost / arrived : 0 },
    energyWh,
    actionsTried: inc.actions.map((a) => ({ action: a.action, status: a.status })),
    predicted: pred ? { reliability: pred.reliability, recoverySec: pred.recoverySec, peakTj: pred.peakTj, energyWh: pred.energyWh, lost3Frac: pred.lost3Frac } : null,
  };
  if (pred) {
    out.error = {
      recoverySec: pred.recoverySec != null && recoverySec != null ? recoverySec - (pred.recoverySec + (inc.actStartedAt - inc.confirmedAt)) : null,
      peakTj: pred.peakTj != null && isFinite(pred.peakTj) ? inc.peakTj - pred.peakTj : null,
    };
  }
  return out;
}

const KIND_FAULTS = { thermal: ['heatpipe'], latchup: ['latchup'], integrity: ['weights'], runaway: ['runaway'], power: ['array', 'battery'], trip: ['heatpipe'] };

function groundTruth(S, inc) {
  const faults = S.faultLog.filter((f) => f.sat === inc.sat || f.sat == null).map((f) => ({ type: f.type, t: f.t, params: f.params, pre: !!f.pre, noEffect: f.noEffect || null }));
  const expect = KIND_FAULTS[inc.kind] || [];
  const onSat = faults.filter((f) => f.type !== 'spe' && f.type !== 'ground');
  const matched = onSat.length === 0 ? (inc.kind === 'thermal' ? !inc.components.includes('Heat pipes / thermal path') : null)
    : onSat.some((f) => expect.includes(f.type));
  return { faults, matched };
}

function collectEvidence(S, inc) {
  const sat = S.sats[inc.sat];
  const e = sat.est;
  const obs = sat.counters.sdcCaught - e.mark.obs;
  const exp = e.sdcExp - e.mark.exp;
  const reboots = e.reboots.slice(e.mark.reboots);
  e.mark = { obs: sat.counters.sdcCaught, exp: e.sdcExp, reboots: e.reboots.length };
  // spare starts that finished, either way (an interrupted start is not
  // evidence about the spare)
  const backup = inc.actions.filter((a) => a.action === 'backup' && !a.interrupted && (a.status === 'done' || a.status === 'failed')).map((a) => a.status === 'done');
  let drops = 0, expDrops = 0, xfers = 0;
  for (const tr of S.transfers) {
    if (tr.incidentId !== inc.id) continue;
    xfers += 1;
    drops += tr.dropsLong || 0;
    expDrops += tr.expLong || 0;
  }
  return {
    vendor: sat.vendor,
    sdc: { obs, exp },
    reboots,
    backup,
    link: { transfers: xfers, drops, exp: expDrops },
  };
}

function close(S, ctx, inc, state) {
  const sat = S.sats[inc.sat];
  inc.state = state;
  inc.closedAt = S.t;
  inc.outcome = measureOutcome(S, inc, state);
  inc.truth = groundTruth(S, inc);
  inc.evidence = collectEvidence(S, inc);
  delete inc.w0; delete inc.e0; delete inc.pending;
  ctx.emit('incident:close', sat, { id: inc.id, state, kind: inc.kind });
}

/* ------------------------------------------------------------------ */
/* Status for display: green nominal, amber watch, red fault.          */
/* ------------------------------------------------------------------ */

function updateStatus(S) {
  for (const sat of S.sats) {
    const e = sat.est;
    const inc = findOpen(S, sat.idx, null);
    let status = 'nominal', note = '';
    let lvl = 0;
    for (const w of S.wls) if (w.host === sat.idx && w.state === 'run' && (w.verif === 'dmr' || w.verif === 'tmr')) lvl = Math.max(lvl, w.verif === 'tmr' ? 2 : 1);
    if (e.degradedFlag || e.trend) { status = 'watch'; note = `Heat path ${(heatPath(sat, S.t).R / sat.D.Rjp).toFixed(1)}x datasheet${e.trend ? ', rising' : ''}`; }
    if (lvl) { status = 'watch'; note = `${lvl === 2 ? 'TMR' : 'DMR'} at flux ${sat.tm.flux.toFixed(0)}`; }
    if (S.transfers.some((tr) => (tr.state === 'active' || tr.state === 'stalled') && (tr.from === sat.idx || tr.to === sat.idx))) { status = 'watch'; note = 'Workload transfer'; }
    if (sat.throttled) { status = 'watch'; note = 'Hardware throttle'; }
    if (inc && inc.state !== 'confirming') { status = 'fault'; note = `${inc.title}`; }
    if (sat.mode === 'tripped' || (sat.mode === 'off' && sat.offReason !== 'shed')) { status = 'fault'; note = sat.mode === 'tripped' ? 'Processor tripped' : (sat.offReason === 'safe' ? 'Safe mode' : 'Payload off'); }
    sat.status = status;
    sat.note = note;
  }
}

/* End of a run: close whatever is still open so its evidence is kept. */
export function finalizeIncidents(S, ctx) {
  // the run ends inside these windows: observe them as they stand
  for (const inc of S.incidents) {
    const a = inc.actions[inc.actions.length - 1];
    if (a && a.window && !a.window.obs) observeWindow(S, a, S.t >= a.window.t1 ? null : 'run-end');
  }
  for (const inc of S.incidents) {
    if (!isOpen(inc)) continue;
    if (inc.state === 'confirming') { inc.state = 'dismissed'; inc.closedAt = S.t; inc.outcome = { success: true, note: 'Run ended before confirmation.' }; continue; }
    if (!inc.decisions.length) continue;
    close(S, ctx, inc, inc.state === 'escalated' ? 'escalated' : 'unresolved');
  }
}

/* Verification telemetry from every satellite that is not already inside an
   incident record: caught corruptions against the datasheet expectation, and
   watchdog reboot times, per vendor. Advances each satellite's evidence mark,
   so nothing is counted twice. */
export function exposureSummary(S) {
  const out = {};
  for (const sat of S.sats) {
    const e = sat.est;
    if (!e || e.sdcExp == null) continue;
    const v = out[sat.vendor] || (out[sat.vendor] = { vendor: sat.vendor, satHours: 0, sdc: { obs: 0, exp: 0 }, reboots: [] });
    v.sdc.obs += sat.counters.sdcCaught - e.mark.obs;
    v.sdc.exp += e.sdcExp - e.mark.exp;
    v.reboots.push(...e.reboots.slice(e.mark.reboots));
    v.satHours += (S.t - (e.markT || 0)) / 3600;
    e.mark = { obs: sat.counters.sdcCaught, exp: e.sdcExp, reboots: e.reboots.length };
    e.markT = S.t;
  }
  return Object.values(out);
}

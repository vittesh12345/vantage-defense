#!/usr/bin/env node
/* Generates the Reliability Engine's SIMULATED training corpus and the
   learning experiment shown on /reliability/. Run from the repository root:

     node tools/build-corpus.mjs

   What it does, all inside the simulator:
     - draws N random episodes (seeded: same output every run) from a mix of
       failure families, each a one-hour run of the full constellation,
     - runs every episode twice on identical seeds and injections:
         'history'   Vantage with the posterior learned from every incident
                     record produced by earlier episodes,
         'datasheet' Vantage with no history (vendor datasheets only),
     - keeps the history arm's incident records as the corpus,
     - records how the learned estimates converge on the simulator's hidden
       hardware truth, and how decisions and outcomes differ between arms.

   Nothing here is real operational data. Every record is marked simulated. */

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Simulation } from '../sim/engine.js';
import { finalizeIncidents, exposureSummary } from '../sim/vantage.js';
import { toRecord, calibrationSample } from '../sim/incidents.js';
import { emptyStats, addRecord, posterior, hiddenTruth } from '../sim/learning.js';
import { mulberry32 } from '../sim/rng.js';
import { SLOT_VENDOR, PLANES, PER_PLANE, updateGeometry } from '../sim/state.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MASTER_SEED = 20261219;
const N = Number(process.env.EPISODES || 90);
const DUR = 3600;

const rng = mulberry32(MASTER_SEED);
const uni = (a, b) => a + (b - a) * rng();
const pick = (arr) => arr[Math.floor(rng() * arr.length)];
const satsOf = (vendors) => Array.from({ length: PLANES * PER_PLANE }, (_, i) => i).filter((i) => vendors.includes(SLOT_VENDOR[i % PER_PLANE]));

/* Where each satellite is, for choosing which ones a storm will reach. */
function highLatWindow(ep, satIdx, t0, t1) {
  const sim = new Simulation({ seed: ep.seed, phaseOffsetDeg: ep.phase, raanOffsetDeg: ep.raan });
  const sat = sim.S.sats[satIdx];
  let best = 0;
  for (let t = t0; t <= t1; t += 60) { updateGeometry(sim.S, sat, t); best = Math.max(best, Math.abs(sat.mlat)); }
  return best;
}

const FAULT_KINDS = [
  { key: 'heatpipe', w: 0.26 },
  { key: 'latchup', w: 0.14 },
  { key: 'weights', w: 0.1 },
  { key: 'runaway', w: 0.12 },
  { key: 'power', w: 0.14 },
  { key: 'heatpipe-spare', w: 0.30 },
];
function drawKind() {
  let u = rng() * FAULT_KINDS.reduce((s, f) => s + f.w, 0);
  for (const f of FAULT_KINDS) { u -= f.w; if (u <= 0) return f.key; }
  return FAULT_KINDS[0].key;
}

function drawEpisode() {
  const ep = { seed: Math.floor(rng() * 2147483648), phase: Math.round(uni(0, 45)), raan: Math.round(uni(0, 120)), pre: [], injections: [], kinds: [] };
  const storm = rng() < 0.75;
  const tSpe = Math.round(uni(60, 900) / 5) * 5;
  if (storm) ep.injections.push({ t: tSpe, type: 'spe', params: { severity: uni(0.65, 1.0) } });
  const nFaults = 1 + Math.floor(rng() * 3);
  const used = new Set();
  for (let j = 0; j < nFaults; j++) {
    const kind = drawKind();
    const t = Math.round(uni(60, 1500) / 5) * 5;
    const freeOf = (vendors) => satsOf(vendors).filter((i) => !used.has(i));
    let sat;
    if (kind === 'heatpipe' || kind === 'heatpipe-spare') {
      const pool = freeOf(kind === 'heatpipe' ? ['A'] : ['B']);
      // prefer a node the storm will reach while it is degraded
      sat = storm ? pool.map((i) => [i, highLatWindow(ep, i, tSpe, tSpe + 2400)]).sort((a, b) => b[1] - a[1])[Math.floor(rng() * 3)][0] : pick(pool);
      ep.pre.push({ type: 'heatpipe', sat, params: { factor: uni(2.7, 3.6), growthPerHour: uni(0.2, 0.6) } });
      if (kind === 'heatpipe-spare' && rng() < 0.85) ep.pre.push({ type: 'isl', sat });
    } else if (kind === 'latchup') {
      sat = pick(freeOf(['A', 'B']));
      ep.injections.push({ t, type: 'latchup', sat, params: { watts: uni(20, 45) } });
    } else if (kind === 'weights') {
      sat = pick(freeOf(['A', 'B', 'C']));
      ep.injections.push({ t, type: 'weights', sat });
    } else if (kind === 'runaway') {
      sat = pick(freeOf(['A', 'B', 'C']));
      ep.injections.push({ t, type: 'runaway', sat, params: { util: uni(0.25, 0.45) } });
    } else if (kind === 'power') {
      sat = pick(freeOf(['A', 'B']));
      ep.pre.push({ type: 'battery', sat, params: { capacity: uni(0.2, 0.45) } });
      ep.injections.push({ t, type: 'array', sat, params: { loss: uni(0.65, 0.9) } });
    }
    used.add(sat);
    ep.kinds.push(kind);
  }
  ep.injections.sort((a, b) => a.t - b.t);
  ep.family = (storm ? 'storm + ' : '') + ep.kinds.join(' + ');
  return ep;
}

function armSummary(sim, records) {
  const S = sim.S;
  const m = sim.metrics();
  let brier = 0, nb = 0, pSum = 0, heldN = 0, xferErr = 0, nx = 0, peakErr = 0, np = 0, failedActions = 0, backupTried = 0, backupFailed = 0;
  for (const r of records) {
    // Calibration. Every executed action's forecast gives pHeld, the
    // probability that the action holds over the forecast's satellites and
    // horizon: it completes, no processor in that set trips, and none of
    // them delivers a corrupted result. The engine observes exactly that
    // event when the horizon ends, so score pHeld against it, for every
    // action an incident executed, not only the last. Which windows can be
    // judged, and what counts as held, is calibrationSample in
    // sim/incidents.js: a window the episode ends inside is left out, so
    // forecasts on the 98-minute power horizon are never scored here.
    for (const a of r.actions) {
      const smp = calibrationSample(a, S.t);
      if (!smp) continue;
      const miss = smp.p - (smp.held ? 1 : 0);
      brier += miss * miss; nb += 1;
      pSum += smp.p; heldN += smp.held ? 1 : 0;
    }
    if (r.outcome && r.outcome.error && r.outcome.error.peakTj != null) { peakErr += Math.abs(r.outcome.error.peakTj); np += 1; }
    for (const a of r.actions) {
      if (a.status === 'failed') failedActions += 1;
      // an interrupted start (the bus shed the payload mid-sequence) is not a
      // failure of the spare
      if (a.action === 'backup') { backupTried += 1; if (a.status === 'failed' && !a.interrupted) backupFailed += 1; }
    }
    for (const d of r.decisions) {
      const sel = d.options[d.selectedIndex];
      if (sel && sel.action === 'transfer' && sel.pred && sel.pred.transferMin != null) {
        const tr = S.transfers.find((x) => x.incidentId === Number(r.id.split('-').pop()) && x.start === d.at);
        if (tr && tr.state === 'done') { xferErr += Math.abs((tr.end - tr.start) / 60 - sel.pred.transferMin); nx += 1; }
      }
    }
  }
  return {
    incidents: records.length,
    resolved: records.filter((r) => r.state === 'resolved').length,
    failed: records.filter((r) => r.state === 'failed').length,
    escalated: records.filter((r) => r.state === 'escalated').length,
    unresolved: records.filter((r) => r.state === 'unresolved').length,
    failedActions, backupTried, backupFailed,
    corruptCrit: Math.round(m.crit[3].corrupt * 100) / 100, // critical workloads only, as Mission Control counts them
    corruptAll: Math.round(m.tasks.corrupt * 100) / 100,
    correct: Math.round(m.tasks.correct),
    lost: Math.round(m.tasks.lost * 10) / 10,
    trips: m.trips,
    energyWh: Math.round(m.energy.totalWh),
    brierSum: brier, brierN: nb, pHeldSum: pSum, heldN,
    xferErrSum: xferErr, xferN: nx,
    peakErrSum: peakErr, peakN: np,
  };
}

function runArm(ep, learned, arm, i) {
  const sim = new Simulation({ seed: ep.seed, phaseOffsetDeg: ep.phase, raanOffsetDeg: ep.raan, pre: ep.pre, injections: ep.injections, learned });
  sim.runUntil(DUR);
  finalizeIncidents(sim.S, sim.ctx);
  const records = sim.S.incidents.filter((inc) => inc.decisions.length && inc.evidence)
    .map((inc) => toRecord(inc, { source: 'simulated-corpus', scenario: ep.family, seed: ep.seed, episode: i }));
  return { sim, records, summary: armSummary(sim, records) };
}

const truth = hiddenTruth();
let stats = emptyStats();
const corpus = [];
const exposure = [];
const episodes = [];
const curve = [];
const t0 = Date.now();

function snap(p, i) {
  return {
    episode: i,
    incidents: p.n,
    A: { seuScale: p.vendors.A.seuScale, seuCI: p.vendors.A.seuCI, rebootScale: p.vendors.A.rebootScale, sdcObs: p.vendors.A.sdcObs, sdcExp: p.vendors.A.sdcExp },
    B: { backupPStart: p.vendors.B.backupPStart, backupCI: p.vendors.B.backupCI, backupN: p.vendors.B.backupN, seuScale: p.vendors.B.seuScale },
    C: { seuScale: p.vendors.C.seuScale, seuCI: p.vendors.C.seuCI },
    link: { hazardScaleLong: p.link.hazardScaleLong, ci: p.link.ci, n: p.link.n, drops: p.link.drops, exp: p.link.exp },
  };
}
curve.push(snap(posterior(stats), 0));

for (let i = 1; i <= N; i++) {
  const ep = drawEpisode();
  const learned = posterior(stats);
  const hist = runArm(ep, learned, 'history', i);
  const base = runArm(ep, null, 'datasheet', i);
  for (const r of hist.records) { corpus.push(r); addRecord(stats, r); }
  for (const x of exposureSummary(hist.sim.S)) {
    const rec = { schema: 'vantage.exposure/1', simulated: true, source: 'simulated-corpus', episode: i, seed: ep.seed, ...x };
    exposure.push(rec);
    addRecord(stats, rec);
  }
  episodes.push({ i, family: ep.family, seed: ep.seed, history: hist.summary, datasheet: base.summary });
  curve.push(snap(posterior(stats), i));
  if (i % 10 === 0) process.stdout.write(`episode ${i}/${N}  corpus ${corpus.length}  ${((Date.now() - t0) / 1000).toFixed(0)} s\n`);
}

/* Paired comparison by quarter of the experiment. */
function agg(list, arm) {
  const s = { episodes: list.length, incidents: 0, resolved: 0, failed: 0, escalated: 0, failedActions: 0, backupTried: 0, backupFailed: 0,
    corruptCrit: 0, corruptAll: 0, lost: 0, trips: 0, energyWh: 0, correct: 0, brierSum: 0, brierN: 0, pHeldSum: 0, heldN: 0, xferErrSum: 0, xferN: 0, peakErrSum: 0, peakN: 0 };
  for (const e of list) for (const k of Object.keys(s)) if (k !== 'episodes') s[k] += e[arm][k] || 0;
  return {
    ...s,
    brier: s.brierN ? s.brierSum / s.brierN : null,
    // calibration in the large: the mean forecast pHeld and how often the
    // event held, over the same scored windows
    pHeldMean: s.brierN ? s.pHeldSum / s.brierN : null,
    heldRate: s.brierN ? s.heldN / s.brierN : null,
    xferErrMin: s.xferN ? s.xferErrSum / s.xferN : null,
    peakErrC: s.peakN ? s.peakErrSum / s.peakN : null,
    resolvedRate: s.incidents ? s.resolved / s.incidents : null,
  };
}
const quarters = [];
const q = Math.ceil(N / 4);
for (let k = 0; k < 4; k++) {
  const list = episodes.slice(k * q, (k + 1) * q);
  if (!list.length) continue;
  quarters.push({ from: list[0].i, to: list[list.length - 1].i, history: agg(list, 'history'), datasheet: agg(list, 'datasheet') });
}

const final = posterior(stats);
const meta = {
  simulated: true,
  experimental: true,
  generator: 'tools/build-corpus.mjs',
  masterSeed: MASTER_SEED,
  episodes: N,
  episodeSec: DUR,
  note: 'Simulated training data. Every record was generated by the Vantage simulator on randomized scenarios. No record describes a real spacecraft or real operational experience.',
};
mkdirSync(join(ROOT, 'data'), { recursive: true });
writeFileSync(join(ROOT, 'data/incident-corpus.json'), JSON.stringify({ ...meta, records: corpus, exposure }));
writeFileSync(join(ROOT, 'data/reliability-posterior.json'), JSON.stringify({ ...meta, records: corpus.length, exposureRecords: exposure.length, stats, posterior: final }, null, 1));
writeFileSync(join(ROOT, 'data/learning-experiment.json'), JSON.stringify({
  ...meta, truth, curve, quarters, overall: { history: agg(episodes, 'history'), datasheet: agg(episodes, 'datasheet') }, episodes,
}));
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(0)} s: ${corpus.length} records`);
console.log('posterior A seu', final.vendors.A.seuScale.toFixed(2), 'B spare', final.vendors.B.backupPStart?.toFixed(2), 'A reboot', final.vendors.A.rebootScale.toFixed(2), 'link', final.link.hazardScaleLong.toFixed(2));
for (const qq of quarters) console.log(`episodes ${qq.from}-${qq.to}`, JSON.stringify({ h: pickKeys(qq.history), d: pickKeys(qq.datasheet) }));
function pickKeys(a) { return { inc: a.incidents, res: a.resolved, fail: a.failed, esc: a.escalated, fa: a.failedActions, bk: `${a.backupFailed}/${a.backupTried}`, cc: a.corruptCrit.toFixed(1), lost: a.lost.toFixed(0), trips: a.trips, brier: a.brier?.toFixed(3), xfer: a.xferErrMin?.toFixed(2), peak: a.peakErrC?.toFixed(2) }; }

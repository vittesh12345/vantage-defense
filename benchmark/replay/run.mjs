// Historical replay harness: runs the site's engine (sim/) on recorded
// trajectories and space weather, one job per policy x seed x hardware x
// satellite group, and writes one JSON line per run.
//
//   node benchmark/replay/run.mjs <jobs.json> <out.jsonl>
//
// A job: { id, window, slots: [satellite indices in the window file, 24],
//   hw, policy ('vantage'|'baseline'|'none'|'static-tmr'|'tuned-scheduler'),
//   doctrine, seed, noLinks, durationSec, dt, model, sigmaScale, truthSeuScale,
//   tuned, agentW, incidents (bool) }
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Simulation } from '../../sim/engine.js';
import { registerTrack, unregisterTrack, trackFlux, getTrack } from '../../sim/track.js';
import { rand } from '../../sim/rng.js';
import { COMPUTING } from '../../sim/physics.js';
import { VERIF } from '../../sim/workloads.js';
import { BENCH_PROFILES } from '../hardware/profiles.mjs';
import { registerBaselines } from '../policies/baselines.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROC = path.join(HERE, '..', 'data', 'processed');

export const MODEL_DEFAULTS = Object.freeze({
  cutoffShiftDegPer100nT: 2.0, // [ASM] storm-time cutoff-latitude shift per 100 nT of -SYM-H
  gcrFreeIndex: 100,           // [ASM] SEE-equivalent >30 MeV flux of GCR outside the magnetosphere
  gcrR0: 1.5, gcrGamma: 1.6,   // [ASM] GCR integral rigidity spectrum shape above cutoff
  sepMinMeV: 30,               // [ASM] protons below this do not reach the device through shielding
  trappedScale: 1,             // AP8 multiplier (sensitivity)
  ap8: 'max',
  latencySec: 300,             // GOES real-time data latency used by every policy
});

const windows = new Map();
let ap8 = null;
function loadAp8(which) {
  if (!ap8) ap8 = JSON.parse(fs.readFileSync(path.join(PROC, 'ap8_p30_grid.json'), 'utf8'));
  const g = ap8[which];
  const flat = new Float32Array(g.length * g[0].length * g[0][0].length);
  let k = 0;
  for (const a of g) for (const row of a) for (const x of row) flat[k++] = x;
  return { lats: ap8.lats, lons: ap8.lons, alts: ap8.alts_km, grid: flat };
}
const ap8Cache = {};
function loadWindow(id) {
  if (windows.has(id)) return windows.get(id);
  const hdr = JSON.parse(fs.readFileSync(path.join(PROC, 'replay', id + '.json'), 'utf8'));
  const buf = fs.readFileSync(path.join(PROC, 'replay', id + '.bin'));
  const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  const per = hdr.n * 3;
  const r = [], v = [];
  for (let s = 0; s < hdr.nsat; s++) {
    r.push(Float64Array.from(f32.subarray(s * per, (s + 1) * per)));
    v.push(Float64Array.from(f32.subarray((hdr.nsat + s) * per, (hdr.nsat + s + 1) * per)));
  }
  const w = { hdr, r, v };
  windows.set(id, w);
  return w;
}

let trackSeq = 0;
function buildTrack(job) {
  const W = loadWindow(job.window);
  const M = { ...MODEL_DEFAULTS, ...(job.model || {}) };
  const which = M.ap8 === 'min' ? 'min' : 'max';
  if (!ap8Cache[which]) ap8Cache[which] = loadAp8(which);
  const id = `T${++trackSeq}`;
  const d = W.hdr.drivers;
  registerTrack(id, {
    t0Ms: W.hdr.t0Ms, step: W.hdr.step, n: W.hdr.n,
    r: job.slots.map((i) => W.r[i]), v: job.slots.map((i) => W.v[i]),
    drv: { step: d.step, p10: Float64Array.from(d.p10), p30: Float64Array.from(d.p30), p60: Float64Array.from(d.p60), symh: Float64Array.from(d.symh) },
    latencySec: M.latencySec, pole: W.hdr.pole, ap8: ap8Cache[which], model: M, spe: W.hdr.spe_episodes,
  });
  return { id, W, M };
}

/* Radiation-induced faults that the engine's scenario model does not raise
   on its own (micro latch-up, model-weight corruption), drawn once per
   seed from the TRUE flux along each trajectory. Identical for every policy
   with the same seed (common random numbers). */
function radiationFaults(job, trackId, hw, durationSec) {
  const T = getTrack(trackId);
  const saveNow = T.now;
  T.now = Infinity; // truth, not a forecast
  const out = [];
  const sw = { trackId };
  const scale = job.sigmaScale ?? 1;
  const r = [0, 0, 0];
  for (let s = 0; s < job.slots.length; s++) {
    for (let t = 0, k = 0; t < durationSec; t += 60, k++) {
      // geodetic position for the flux lookup (spherical Earth is enough here)
      const kk = Math.min(T.n - 1, Math.floor(t / T.step));
      r[0] = T.r[s][3 * kk]; r[1] = T.r[s][3 * kk + 1]; r[2] = T.r[s][3 * kk + 2];
      const theta = gmst(T.t0Ms + t * 1000);
      const x = Math.cos(theta) * r[0] + Math.sin(theta) * r[1], y = -Math.sin(theta) * r[0] + Math.cos(theta) * r[1];
      const rn = Math.hypot(x, y, r[2]);
      const lat = Math.asin(r[2] / rn) * 180 / Math.PI, lon = Math.atan2(y, x) * 180 / Math.PI;
      const flux = trackFlux(sw, lat, lon, rn - 6371.0, t).total;
      const lamSel = hw.sigma.sel * scale * flux * 60;
      const lamW = hw.sigma.weights * scale * flux * 60;
      if (lamSel > 0 && rand(job.seed, 7000 + s, k, 1) < lamSel) out.push({ t, type: 'latchup', sat: s, params: { watts: 0.15 * hw.datasheet.pMaxW } });
      if (lamW > 0 && rand(job.seed, 7000 + s, k, 2) < lamW) out.push({ t, type: 'weights', sat: s, params: {} });
    }
  }
  T.now = saveNow;
  return out.sort((a, b) => a.t - b.t);
}

function gmst(ms) {
  const d = (ms - Date.UTC(2000, 0, 1, 12)) / 86400000;
  let g = (280.46061837 + 360.98564736629 * d) % 360;
  if (g < 0) g += 360;
  return g * Math.PI / 180;
}

const RECOVER = {
  latchup: ['power:cycle-done', 'power:overcurrent-trip', 'compute:backup-online'],
  weights: ['compute:weights-reloaded'],
};
const DETECT = {
  latchup: ['incident:open', 'ops:power-cycle'],
  weights: ['maint:kat-fail', 'ops:kat-reload'],
};

export function runJob(job) {
  const t0 = Date.now();
  const hw = structuredClone(BENCH_PROFILES[job.hw]);
  if (job.truthSeuScale) hw.truthScale = { seuRate: job.truthSeuScale };
  hw.datasheet.seuRate *= job.sigmaScale ?? 1;
  if (job.radScale) hw.datasheet.radArea *= job.radScale; // thermal-stress sensitivity
  if (job.selScale != null) hw.sigma.sel *= job.selScale;
  if (job.weightsScale != null) hw.sigma.weights *= job.weightsScale;
  const { id, W, M } = buildTrack(job);
  const durationSec = job.durationSec ?? (W.hdr.n - 1) * W.hdr.step;
  const pre = radiationFaults(job, id, hw, durationSec);
  const cfg = {
    seed: job.seed, dt: job.dt ?? 5, epochMs: W.hdr.t0Ms, policy: job.policy, doctrine: job.doctrine || 'ride-out',
    track: id, hardware: hw, noCrosslinks: job.noLinks !== false, injections: pre, eventCap: 2000, histCap: 8,
  };
  if (job.policy !== 'vantage' && job.policy !== 'baseline') registerBaselines(job.tuned || {});
  const sim = new Simulation(cfg);
  const S = sim.S;
  // event stream (uncapped) for counts, detection and recovery times
  const counts = {};
  const open = []; // injected faults awaiting detection / recovery
  const ttd = { latchup: [], weights: [] }, ttr = { latchup: [], weights: [] };
  let undetected = { latchup: 0, weights: 0 };
  const sefiDown = [];
  let tripAt = new Map();
  const tripDown = [];
  sim.on((ev) => {
    counts[ev.type] = (counts[ev.type] || 0) + 1;
    if (ev.type === 'fault:injected' && ev.data && (ev.data.type === 'latchup' || ev.data.type === 'weights')) {
      open.push({ type: ev.data.type, sat: ev.sat, t: ev.t, det: null, rec: null, noEffect: null });
    }
    for (const f of open) {
      if (f.sat !== ev.sat || f.rec != null || f.noEffect) continue;
      if (f.det == null && DETECT[f.type].includes(ev.type) && (ev.type !== 'incident:open' || (ev.data && ev.data.kind === 'latchup'))) f.det = ev.t;
      if (RECOVER[f.type].includes(ev.type)) { f.rec = ev.t; if (f.det == null) f.det = ev.t; }
    }
    if (ev.type === 'thermal:trip') tripAt.set(ev.sat, ev.t);
    if ((ev.type === 'compute:restarted' || ev.type === 'ops:restart') && tripAt.has(ev.sat)) { tripDown.push(ev.t - tripAt.get(ev.sat)); tripAt.delete(ev.sat); }
  });
  // verification overhead and per-satellite accounting, sampled each minute
  const nS = S.sats.length;
  const verifCU = new Float64Array(nS), totCU = new Float64Array(nS);
  const steps = Math.round(durationSec / cfg.dt);
  const every = Math.max(1, Math.round(60 / cfg.dt));
  const MODE = { primary: 0, backup: 0, rebooting: 1, 'power-cycle': 2, tripped: 3, off: 4, 'backup-start': 5 };
  const VL = { none: 0, abft: 1, dmr: 2, tmr: 3 };
  const series = job.seriesEvery ? { every: job.seriesEvery, t: [], sats: S.sats.map(() => ({ flux: [], spe: [], saa: [], gcr: [], lat: [], lon: [], Tj: [], mode: [], util: [], verif: [], soc: [] })) } : null;
  for (let k = 0; k < steps; k++) {
    sim.step();
    if (series && S.k % Math.round(job.seriesEvery / cfg.dt) === 0) {
      series.t.push(S.t);
      S.sats.forEach((sat, i) => {
        const o = series.sats[i];
        o.flux.push(+sat.flux.total.toPrecision(4)); o.spe.push(+sat.flux.spe.toPrecision(4)); o.saa.push(+sat.flux.saa.toPrecision(4)); o.gcr.push(+sat.flux.gcr.toPrecision(4));
        o.lat.push(+sat.lat.toFixed(2)); o.lon.push(+sat.lon.toFixed(2)); o.Tj.push(+sat.Tj.toFixed(1)); o.mode.push(MODE[sat.mode] ?? 6);
        o.util.push(+sat.util.toFixed(3)); o.soc.push(+sat.soc.toFixed(3));
        let lv = 0; for (const w of S.wls) if (w.host === i && w.state === 'run') lv = Math.max(lv, VL[w.verif]);
        o.verif.push(lv);
      });
    }
    if (k % every === 0) {
      for (const w of S.wls) {
        const ov = VERIF[w.verif].overhead;
        totCU[w.host] += w.alloc;
        verifCU[w.host] += w.alloc * (1 - 1 / ov);
      }
    }
  }
  const T = S.t;
  const logged = S.faultLog.filter((f) => f.type === 'latchup' || f.type === 'weights');
  logged.forEach((f, i) => { if (open[i] && f.noEffect) open[i].noEffect = f.noEffect; });
  for (const f of open) {
    if (f.noEffect) continue;
    if (f.det != null) ttd[f.type].push(f.det - f.t); else undetected[f.type] += 1;
    if (f.rec != null) ttr[f.type].push(f.rec - f.t);
  }
  const agentW = job.policy === 'vantage' ? (job.agentW ?? 0.5) : (job.policy === 'tuned-scheduler' ? 0.1 : 0);
  const perSat = S.sats.map((sat, i) => {
    const wl = S.wls.filter((w) => w.host === i);
    const m = { arrived: 0, delivered: 0, corrupt: 0, caught: 0, lost: 0, gapSec: 0, crit3Arrived: 0, crit3Correct: 0 };
    for (const w of wl) {
      m.arrived += w.arrived; m.delivered += w.delivered; m.corrupt += w.corrupt; m.caught += w.caught; m.lost += w.lost; m.gapSec += w.gapSec || 0;
      if (w.crit === 3) { m.crit3Arrived += w.arrived; m.crit3Correct += Math.max(0, w.delivered - w.corrupt); }
    }
    const meta = W.hdr.satellites[job.slots[i]];
    return {
      norad: meta.norad, name: meta.name, regime: meta.regime,
      downSec: sat.counters.downSec || 0, trips: sat.counters.trips, sefi: sat.counters.sefi,
      sdcCaught: sat.counters.sdcCaught, sdcEscaped: sat.counters.sdcEscaped,
      overLimitSec: sat.counters.overLimitSec, throttleSec: sat.counters.throttleSec,
      procWh: sat.energy.procWh, islWh: sat.energy.islWh,
      totalWh: sat.energy.totalWh + agentW * T / 3600,
      health: sat.health,
      verifFrac: totCU[i] > 0 ? verifCU[i] / totCU[i] : 0,
      ...m,
    };
  });
  const inc = S.incidents;
  const incStats = { total: inc.length, falsePositive: 0, noValid: 0, decisions: 0, actionsFailed: counts['action:failed'] || 0 };
  for (const x of inc) {
    if (x.truth && x.truth.matched === false) incStats.falsePositive += 1;
    for (const d of x.decisions || []) { incStats.decisions += 1; if (d.noValid) incStats.noValid += 1; }
  }
  const transfers = { done: 0, aborted: 0, gb: 0 };
  for (const tr of S.transfers) { if (tr.state === 'done') { transfers.done += 1; transfers.gb += tr.sizeGB || 0; } else if (tr.state === 'aborted') transfers.aborted += 1; }
  const out = {
    id: job.id, window: job.window, kind: W.hdr.kind, split: W.hdr.split, hw: job.hw, policy: job.policy, doctrine: job.doctrine || null,
    arm: job.arm || 'nominal', seed: job.seed, group: job.group ?? null, noLinks: cfg.noCrosslinks, durationSec: T, dt: cfg.dt,
    radiationFaults: { latchup: pre.filter((f) => f.type === 'latchup').length, weights: pre.filter((f) => f.type === 'weights').length },
    ttd, ttr, undetected, tripDown, counts, incidents: incStats, transfers, perSat,
    series,
    runtimeMs: Date.now() - t0,
  };
  if (job.incidents) out.incidentRecords = exportIncidents(S, W, job);
  unregisterTrack(id);
  return out;
}

function exportIncidents(S, W, job) {
  return S.incidents.map((x) => ({
    id: x.id, kind: x.kind, sat: x.sat, norad: W.hdr.satellites[job.slots[x.sat]].norad, name: W.hdr.satellites[job.slots[x.sat]].name,
    state: x.state, openedAt: x.openedAt, confirmedAt: x.confirmedAt, decidedAt: x.decidedAt, closedAt: x.closedAt,
    trigger: x.trigger, conditions: x.conditions, peakTj: x.peakTj,
    decisions: (x.decisions || []).map((d) => ({
      at: d.at, reason: d.reason, kind: d.kind, noValid: !!d.noValid, priorities: d.priorities,
      selected: d.selected ? { action: d.selected.action, label: d.selected.label, target: d.selected.target, utility: d.selected.utility, pred: d.selected.pred } : null,
      rejected: (d.options || []).filter((o, k) => k !== d.selectedIndex).map((o) => ({ action: o.action, label: o.label, target: o.target, valid: o.valid, violations: o.violations, utility: o.utility, unavailable: o.unavailable, pred: o.pred })),
      rationale: d.rationale,
    })),
    actions: x.actions, outcome: x.outcome, truth: x.truth,
  }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const jobs = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const outPath = process.argv[3];
  const fd = fs.openSync(outPath, 'a');
  for (const job of jobs) {
    const res = runJob(job);
    fs.writeSync(fd, JSON.stringify(res) + '\n');
  }
  fs.closeSync(fd);
}

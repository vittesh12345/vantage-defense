/* Replay: imported telemetry through the Vantage detectors and decision
   engine.

   The file is the truth here. Nothing is simulated on board: every step, each
   imported satellite's sensor channels (sat.tm) are set from the file, by
   linear interpolation between its rows on the engine's 5 s grid, and the
   same code that runs in the guided scenario and the sandbox reads them:
   predictive maintenance (maintenance.js), the radiation guard (guard.js),
   the incident manager and the decision engine (vantage.js, decision.js).

   What the file cannot tell the engine is modelled, and marked as a model
   wherever it is shown:
   - the hardware datasheet (a profile the visitor picks, A, B or C),
   - the orbit used for the look-ahead (sunlight and eclipse ahead),
   - the workloads and crosslinks that recovery options move work across.

   Nothing is executed. A replay cannot change what happened, so every
   decision is a recommendation, held like one awaiting an operator, and
   re-made from newer numbers while the file still shows the condition.
   "No valid action" stays possible. A detector runs only when the file has
   the channels it reads (telemetry.js, DETECTORS); detections from the
   others are dropped, and a gap longer than LIMITS_IMPORT.maxGapSec is shown
   as no data, with the detectors paused for that satellite.

   The whole timeline is computed once, up front, so scrubbing is instant and
   the same file, profile and seed always give the same replay. */

import { Simulation, DEFAULTS } from './engine.js';
import { updateGeometry, PLACEMENT } from './state.js';
import { makeWorkload } from './workloads.js';
import { vantageStep, reviewRecommendations } from './vantage.js';
import { heatPath } from './maintenance.js';
import { PROFILES } from './hardware.js';
import { COMPUTING } from './physics.js';
import { DETECTORS, LIMITS_IMPORT, CHANNELS } from './telemetry.js';

export const REPLAY_DT = 5;
export const STATUS_CODE = { nodata: 0, nominal: 1, watch: 2, fault: 3 };
const STATUS_NAME = ['nodata', 'nominal', 'watch', 'fault'];
export const SERIES_KEYS = ['Tj', 'Tp', 'pProc', 'util', 'plannedUtil', 'soc', 'gen', 'load', 'flux'];
const NUMERIC = CHANNELS.filter((c) => !['time', 'sat', 'mode'].includes(c.key)).map((c) => c.key);
const THERMAL_EVENTS = new Set(['maint:thermal-degradation', 'maint:thermal-trend']);
const MODE_CODE = { primary: 1, backup: 2, off: 3, tripped: 4 };

/* One channel of one satellite: its own sample times, so a blank cell in
   one column does not hide the others. */
function track(rows, key, t0) {
  const t = [], v = [];
  for (const r of rows) if (r[key] != null) { t.push((r.time - t0) / 1000); v.push(r[key]); }
  return { t: Float64Array.from(t), v: key === 'mode' ? v : Float64Array.from(v), i: 0 };
}

/* Value at time s: linear between neighbours (held for mode), or undefined
   outside the data or across a gap. Times only move forward, so each track
   keeps its own cursor. */
function sampleAt(tr, s, step) {
  const { t, v } = tr;
  const n = t.length;
  if (!n || s < t[0] - 1e-9 || s > t[n - 1] + 1e-9) return undefined;
  while (tr.i < n - 2 && t[tr.i + 1] <= s) tr.i += 1;
  const a = tr.i, b = Math.min(n - 1, a + 1);
  if (s <= t[a] + 1e-9 || a === b) return Math.abs(s - t[a]) <= Math.max(LIMITS_IMPORT.maxGapSec, 0) ? v[a] : undefined;
  if (t[b] - t[a] > LIMITS_IMPORT.maxGapSec) return undefined;
  if (step) return v[a];
  const f = (s - t[a]) / (t[b] - t[a]);
  return v[a] + f * (v[b] - v[a]);
}

/* Build the replay. Options:
     profiles: { [satelliteId]: 'A' | 'B' | 'C' } (default 'A' for all),
     seed: the seed of the modelled parts (orbit phases, workloads),
     onProgress(fraction), chunk: steps between yields (async only). */
export function buildReplaySync(ds, opts = {}) {
  const r = prepare(ds, opts);
  while (r.k < r.nSteps) stepOnce(r);
  return finish(r);
}

export async function buildReplay(ds, opts = {}) {
  const r = prepare(ds, opts);
  const chunk = opts.chunk || 240;
  while (r.k < r.nSteps) {
    const end = Math.min(r.nSteps, r.k + chunk);
    while (r.k < end) stepOnce(r);
    if (opts.onProgress) opts.onProgress(r.k / r.nSteps);
    await new Promise((res) => setTimeout(res, 0));
  }
  return finish(r);
}

function prepare(ds, opts) {
  if (!ds || !ds.sats || !ds.sats.length) throw new Error('No satellites to replay.');
  const span = (ds.t1 - ds.t0) / 1000;
  if (!(span > 0)) throw new Error('The file covers a single instant; replay needs at least two samples per satellite.');
  if (span > LIMITS_IMPORT.maxSpanSec) throw new Error(`The file spans ${(span / 3600).toFixed(1)} h; replay takes up to ${LIMITS_IMPORT.maxSpanSec / 3600} h.`);
  const seed = (opts.seed ?? 20261220) >>> 0;
  const n = ds.sats.length;
  const sim = new Simulation({ seed, epochMs: ds.absolute ? ds.t0 : DEFAULTS.epochMs, approval: 'operator', policy: 'vantage', histCap: 2 });
  const S = sim.S;
  S.replay = true;
  S.sats = S.sats.slice(0, n);
  S.hist = { cap: 0, n: 0, head: 0, t: [], sats: [] };
  const profiles = opts.profiles || {};
  const sats = ds.sats.map((src, i) => {
    const sat = S.sats[i];
    const profile = PROFILES[profiles[src.id]] ? profiles[src.id] : 'A';
    sat.id = src.id;
    sat.vendor = profile;
    sat.D = PROFILES[profile].datasheet;
    sat.P = { ...sat.D };
    sat.est = null;
    const channels = new Set(src.channels);
    const tracks = {};
    for (const k of [...NUMERIC, 'mode']) if (channels.has(k)) tracks[k] = track(src.rows, k, ds.t0);
    const detectors = DETECTORS.map((d) => ({ kind: d.kind, label: d.label, on: d.needs.every((k) => channels.has(k)), missing: d.needs.filter((k) => !channels.has(k)) }));
    return { id: src.id, idx: i, profile, channels, tracks, detectors, on: new Set(detectors.filter((d) => d.on).map((d) => d.kind)), live: false };
  });
  /* The modelled workloads: the file says how busy each processor is, not
     what it runs. Each satellite gets the simulator's workload mix for its
     slot, sized to the utilization at the start of its file, so recovery
     options that move or slow work have something to move. */
  S.wls = [];
  let wid = 1;
  for (const s of sats) {
    const sat = S.sats[s.idx];
    const tr = s.tracks.plannedUtil || s.tracks.util;
    const first = tr && tr.v.length ? Math.max(0.02, Math.min(1, tr.v[0])) : 0.4;
    const mix = PLACEMENT[s.idx % PLACEMENT.length];
    const tot = mix.reduce((a, [, u]) => a + u, 0);
    for (const [tpl, u] of mix) {
      const w = makeWorkload(`W${String(wid++).padStart(2, '0')}`, tpl, s.idx, first * u / tot, sat.D.capCU);
      w.share = u / tot;
      S.wls.push(w);
    }
  }
  sim.refreshLinks();
  const nSteps = Math.floor(span / REPLAY_DT) + 1;
  const series = sats.map(() => {
    const o = { status: new Uint8Array(nSteps), mode: new Uint8Array(nSteps) };
    for (const k of SERIES_KEYS) o[k] = new Float32Array(nSteps).fill(NaN);
    for (const k of ['Rjp', 'tWarn', 'tTrip', 'peak', 'minSoc']) o[k] = new Float32Array(nSteps).fill(NaN);
    return o;
  });
  const events = [];
  sim.on((ev) => events.push({ t: ev.t, type: ev.type, sat: ev.sat, data: ev.data }));
  const ctx = sim.ctx;
  const emit = ctx.emit;
  // a satellite whose file has no thermal channels has no heat-path findings
  ctx.emit = (type, sat, data) => (sat && THERMAL_EVENTS.has(type) && !sats[sat.idx].on.has('thermal') ? null : emit(type, sat, data));
  ctx.detectionFilter = (dets) => dets.filter((d) => {
    const s = sats[d.sat];
    return s.live && s.on.has(d.kind);
  });
  ctx.skipGuard = (sat) => !sats[sat.idx].live || !sats[sat.idx].on.has('guard');
  ctx.plannedUtil = (sat) => {
    const s = sats[sat.idx];
    return s.cur && s.cur.plannedUtil != null ? s.cur.plannedUtil : sat.tm.util;
  };
  return { ds, sim, S, ctx, sats, series, events, nSteps, k: 0, span, seed };
}

function stepOnce(r) {
  const { S, ctx, sats, series, sim } = r;
  const k = r.k;
  S.k = k; S.t = k * REPLAY_DT;
  ctx.k = S.k; ctx.t = S.t;
  for (const sat of S.sats) updateGeometry(S, sat, S.t);
  if (k % 6 === 0) sim.refreshLinks();
  for (const s of sats) {
    const sat = S.sats[s.idx];
    const cur = {};
    let any = false;
    for (const key of Object.keys(s.tracks)) {
      const v = sampleAt(s.tracks[key], S.t, key === 'mode');
      if (v !== undefined) { cur[key] = v; any = true; }
    }
    s.live = any;
    s.cur = cur;
    if (!any) continue;
    const tm = sat.tm;
    tm.t = S.t;
    for (const key of NUMERIC) if (cur[key] != null && key in tm) tm[key] = cur[key];
    // the file is the truth: keep the true fields equal to the readings, so
    // any look-ahead that starts from them starts from the file
    sat.Tj = tm.Tj; sat.Tp = tm.Tp; sat.soc = tm.soc; sat.util = tm.util; sat.pProc = tm.pProc; sat.gen = tm.gen; sat.load = tm.load;
    if (cur.flux != null) sat.flux = { ...sat.flux, total: cur.flux };
    else tm.flux = sat.flux.total;
    if (cur.gen != null) sat.sunlit = cur.gen > 0.05 * sat.D.arrayW;
    let mode = cur.mode;
    if (!mode) mode = cur.pProc != null && cur.pProc < 5 ? 'off' : 'primary';
    if (mode !== sat.mode) {
      sat.mode = mode;
      sat.offReason = mode === 'off' ? 'file' : null;
      sat.onBackup = mode === 'backup';
    }
    tm.mode = mode;
    const capCU = sat.mode === 'backup' && sat.D.backup ? sat.D.capCU * sat.D.backup.capFrac : sat.D.capCU;
    for (const w of S.wls) if (w.host === s.idx) w.alloc = COMPUTING.has(mode) ? w.share * tm.util * capCU : 0;
  }

  vantageStep(S, ctx);
  reviewRecommendations(S, ctx);

  for (const s of sats) {
    const sat = S.sats[s.idx];
    const o = series[s.idx];
    if (!s.live) {
      // no data: hold nothing over the gap
      if (sat.est) { sat.est.win.length = 0; sat.est.socWin.length = 0; }
      o.status[k] = STATUS_CODE.nodata;
      continue;
    }
    if (sat.est && !s.on.has('thermal')) { sat.est.degradedFlag = false; sat.est.trend = null; }
    for (const key of SERIES_KEYS) if (s.cur[key] != null) o[key][k] = s.cur[key];
    o.mode[k] = MODE_CODE[sat.mode] || 0;
    o.status[k] = STATUS_CODE[sat.status] || STATUS_CODE.nominal;
    const e = sat.est;
    if (e && s.on.has('thermal') && COMPUTING.has(sat.mode)) {
      o.Rjp[k] = heatPath(sat, S.t).R;
      if (e.prog && e.prog.at > S.t - 31) {
        if (e.prog.tWarn != null) o.tWarn[k] = e.prog.tWarn;
        if (e.prog.tTrip != null) o.tTrip[k] = e.prog.tTrip;
        o.peak[k] = e.prog.peak;
      }
    }
    if (e && e.power && s.on.has('power')) o.minSoc[k] = e.power.minSoc;
  }
  r.k += 1;
}

function finish(r) {
  const { ds, S, sats, series, events, nSteps, seed } = r;
  const t = new Float64Array(nSteps);
  for (let k = 0; k < nSteps; k++) t[k] = k * REPLAY_DT;
  const incidents = structuredClone(S.incidents.map((inc) => { const c = { ...inc }; delete c.pending; delete c.w0; delete c.e0; return c; }));
  for (const inc of incidents) inc.satId = sats[inc.sat].id;
  return {
    schema: ds.schema,
    absolute: ds.absolute,
    t0: ds.t0,
    epochMs: S.epochMs,
    dt: REPLAY_DT,
    span: r.span,
    seed,
    t,
    sats: sats.map((s) => ({ id: s.id, idx: s.idx, profile: s.profile, arch: PROFILES[s.profile].arch, datasheet: { Rjp: S.sats[s.idx].D.Rjp }, channels: [...s.channels], detectors: s.detectors, rows: ds.sats[s.idx].rows.length })),
    series,
    incidents,
    events,
    workloads: S.wls.map((w) => ({ id: w.id, name: w.name, crit: w.crit, host: w.host })),
  };
}

/* ---- reading a replay at a time ---- */

export function stepAt(rp, s) {
  return Math.max(0, Math.min(rp.t.length - 1, Math.round(s / rp.dt)));
}

/* What an incident looked like at time s: not yet open (null), confirming,
   recommended (a decision is held), or its closing state. */
export function incidentStateAt(inc, s) {
  if (s < inc.openedAt) return null;
  if (inc.closedAt != null && s >= inc.closedAt) return inc.state;
  if (inc.confirmedAt == null || s < inc.confirmedAt) return 'confirming';
  return inc.decisions.some((d) => d.at <= s) ? 'recommended' : 'confirming';
}

export function decisionAt(inc, s) {
  let out = null;
  for (const d of inc.decisions) if (d.at <= s) out = d;
  return out;
}

export function statusAt(rp, satIdx, s) {
  return STATUS_NAME[rp.series[satIdx].status[stepAt(rp, s)]];
}

/* A short record of what the replay found, for tests and the summary line. */
export function summarize(rp) {
  const byKind = {};
  for (const inc of rp.incidents) if (inc.confirmedAt != null) byKind[inc.kind] = (byKind[inc.kind] || 0) + 1;
  return {
    sats: rp.sats.length,
    spanSec: rp.span,
    incidents: rp.incidents.filter((i) => i.confirmedAt != null).length,
    dismissed: rp.incidents.filter((i) => i.state === 'dismissed').length,
    byKind,
    decisions: rp.incidents.reduce((a, i) => a + i.decisions.length, 0),
    noValid: rp.incidents.reduce((a, i) => a + i.decisions.filter((d) => d.noValid).length, 0),
  };
}

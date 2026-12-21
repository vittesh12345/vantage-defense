/* The simulation engine: one stateful, deterministic world that every page
   of the site runs on.

   A step is five simulated seconds. In each step, in this order:
     1. scheduled fault injections land on the true state,
     2. slow hardware processes advance (a degrading heat pipe keeps degrading),
     3. orbits, sunlight and the radiation field are recomputed for every
        satellite, and the crosslink graph every 30 s,
     4. timed releases fire and workload transfers move data,
     5. each satellite's compute, power, thermal, protection and aging
        physics runs on its hidden true parameters,
     6. sensors produce noisy telemetry,
     7. the operating policy (Vantage, or conventional operations) reads that
        telemetry and acts,
     8. history is recorded for the charts.

   The engine never decides anything. Policies decide; physics responds.
   The same seed, configuration and injections always produce the same run. */

import { buildState, updateGeometry } from './state.js';
import { stepSatellite, senseStep, COMPUTING } from './physics.js';
import { computeLinks, stepTransfers, groundContact } from './network.js';
import { applyFault, FAULTS } from './faults.js';
import { releaseTimers } from './decision.js';
import { vantageStep } from './vantage.js';
import { baselineStep } from './baseline.js';
import { LIMITS } from './hardware.js';
import { metrics } from './metrics.js';
import { trackAdvance } from './track.js';
import { sunEci } from './orbit.js';

/* Extra policies registered by the historical benchmark (benchmark/policies).
   Empty unless something registers one, so the site's runs are unchanged. */
export const POLICIES = new Map();
export function registerPolicy(name, fn) { POLICIES.set(name, fn); }

export const DEFAULTS = Object.freeze({
  seed: 20260921,
  dt: 5,
  epochMs: Date.UTC(2026, 8, 21, 6, 0, 0),
  policy: 'vantage',          // 'vantage' | 'baseline'
  doctrine: 'ride-out',       // baseline doctrine: 'ride-out' | 'safe-payload'
  priorities: 'balanced',
  approval: 'auto',           // 'auto' | 'operator'
  learned: null,              // vendor knowledge from incident history
  raanOffsetDeg: 0,
  phaseOffsetDeg: 0,
  orbits: null,               // optional: 24 real orbits (sky/seed.js); null = Walker 24/3/1
  pre: [],                    // conditions present before the run starts
  injections: [],             // [{ t, type, sat, params }]
  histEvery: 2,               // record history every N steps (10 s)
  histCap: 540,               // samples kept (90 min at 10 s)
  eventCap: 4000,
});

export const HIST_KEYS = ['Tj', 'Tp', 'pProc', 'util', 'flux', 'soc', 'verif', 'gen'];
const VERIF_LEVEL = { none: 0, abft: 1, dmr: 2, tmr: 3 };

function makeHistory(nSats, cap) {
  const series = () => Object.fromEntries(HIST_KEYS.map((k) => [k, new Float32Array(cap)]));
  return { cap, n: 0, head: 0, t: new Float64Array(cap), sats: Array.from({ length: nSats }, series) };
}

export class Simulation {
  constructor(cfg = {}, state = null) {
    this.cfg = { ...DEFAULTS, ...cfg };
    this.listeners = new Set();
    if (state) {
      this.S = state;
    } else {
      const S = buildState(this.cfg);
      S.priorities = this.cfg.priorities;
      S.approval = this.cfg.approval;
      S.learned = this.cfg.learned ? structuredClone(this.cfg.learned) : null;
      S.schedule = (this.cfg.injections || []).map((f) => ({ ...f })).sort((a, b) => a.t - b.t);
      S.hist = makeHistory(S.sats.length, this.cfg.histCap);
      S.eventCounts = {};
      S.cfg = { seed: this.cfg.seed, epochMs: this.cfg.epochMs, policy: this.cfg.policy, doctrine: this.cfg.doctrine };
      this.S = S;
      this.record();
    }
    const S = this.S;
    this.ctx = {
      seed: S.seed, k: S.k, t: S.t, dt: S.dt, expected: false,
      emit: (type, sat, data) => this.emit(type, sat, data),
    };
    if (!S.links.links.length) this.refreshLinks();
  }

  /* ---- events ---- */
  emit(type, sat, data) {
    const S = this.S;
    const ev = { seq: S.seq++, t: S.t, type, sat: sat ? sat.idx : null, data: data || null };
    S.events.push(ev);
    if (S.events.length > this.cfg.eventCap) S.events.splice(0, S.events.length - this.cfg.eventCap);
    S.eventCounts[type] = (S.eventCounts[type] || 0) + 1;
    for (const fn of this.listeners) fn(ev, this);
    return ev;
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  refreshLinks() {
    const S = this.S;
    S.links = S.noLinks ? { links: [], adj: S.sats.map(() => []) } : computeLinks(S.sats);
    for (const sat of S.sats) sat.contact = S.t < S.groundOutageUntil ? -1 : groundContact(sat);
  }

  /* ---- one step ---- */
  step() {
    const S = this.S, ctx = this.ctx;
    S.k += 1;
    S.t = S.k * S.dt;
    ctx.k = S.k; ctx.t = S.t;

    while (S.schedule.length && S.schedule[0].t <= S.t) {
      const f = S.schedule.shift();
      applyFault(S, f, ctx.emit);
    }
    if (S.track) {
      // historical replay: recorded drivers up to now, and the Sun where it was
      trackAdvance(S);
      S.sun = sunEci(S.epochMs + S.t * 1000);
    }
    for (const sat of S.sats) if (sat.rjpGrowth > 0) sat.rjpMult *= 1 + sat.rjpGrowth * S.dt / 3600;
    for (const sat of S.sats) updateGeometry(S, sat, S.t);
    if (S.k % 6 === 0) this.refreshLinks();

    releaseTimers(S, ctx);
    stepTransfers(ctx, S, {});
    for (const sat of S.sats) stepSatellite(ctx, sat, sat.P, S.wls);

    for (const sat of S.sats) {
      const c = sat.counters;
      if (sat.throttled) c.throttleSec += S.dt;
      if (sat.Tj > LIMITS.tWarn) c.overLimitSec += S.dt;
      if (!COMPUTING.has(sat.mode)) c.downSec = (c.downSec || 0) + S.dt;
      senseStep(ctx, sat);
    }
    // service gaps: input waiting with nobody processing it
    for (const w of S.wls) {
      const h = S.sats[w.host];
      if (w.backlog > 0.5 && (w.state !== 'run' || !COMPUTING.has(h.mode) || w.alloc <= 0)) w.gapSec = (w.gapSec || 0) + S.dt;
    }

    if (S.policy === 'vantage') vantageStep(S, ctx);
    else if (POLICIES.has(S.policy)) POLICIES.get(S.policy)(S, ctx);
    else baselineStep(S, ctx);

    if (S.k % this.cfg.histEvery === 0) this.record();
  }

  record() {
    const S = this.S, H = S.hist;
    const i = H.head;
    H.t[i] = S.t;
    for (const sat of S.sats) {
      const h = H.sats[sat.idx];
      h.Tj[i] = sat.tm.Tj;
      h.Tp[i] = sat.tm.Tp;
      h.pProc[i] = sat.tm.pProc;
      h.util[i] = sat.tm.util;
      h.flux[i] = sat.tm.flux;
      h.soc[i] = sat.tm.soc;
      h.gen[i] = sat.tm.gen;
      let lvl = 0;
      for (const w of S.wls) if (w.host === sat.idx && w.state === 'run') lvl = Math.max(lvl, VERIF_LEVEL[w.verif]);
      h.verif[i] = lvl;
    }
    H.head = (i + 1) % H.cap;
    H.n = Math.min(H.n + 1, H.cap);
  }

  /* Chronological history for one satellite: { t: [], Tj: [], ... }. */
  series(satIdx, keys = HIST_KEYS, sinceT = -Infinity) {
    const H = this.S.hist;
    const out = { t: [] };
    for (const k of keys) out[k] = [];
    const start = (H.head - H.n + H.cap) % H.cap;
    for (let j = 0; j < H.n; j++) {
      const i = (start + j) % H.cap;
      if (H.t[i] < sinceT) continue;
      out.t.push(H.t[i]);
      for (const k of keys) out[k].push(H.sats[satIdx][k][i]);
    }
    return out;
  }

  /* ---- running ---- */
  runFor(seconds) {
    const end = this.S.t + seconds;
    while (this.S.t + 1e-9 < end) this.step();
    return this;
  }
  runUntil(t) {
    while (this.S.t + 1e-9 < t) this.step();
    return this;
  }

  /* ---- user actions (all logged, so a run can be replayed exactly) ---- */
  inject(type, sat = null, params = {}) {
    if (!FAULTS[type]) throw new Error(`unknown fault ${type}`);
    const f = { t: this.S.t, type, sat, params };
    (this.S.userLog || (this.S.userLog = [])).push({ kind: 'inject', ...f });
    return applyFault(this.S, f, this.ctx.emit);
  }
  scheduleFault(t, type, sat = null, params = {}) {
    this.S.schedule.push({ t, type, sat, params });
    this.S.schedule.sort((a, b) => a.t - b.t);
  }
  // a setting changed during a run changes what happens next, so it is
  // logged with its time like any other user action
  setPriorities(key) { this.S.priorities = key; this.logUser({ kind: 'priorities', value: key }); }
  setApproval(mode) { this.S.approval = mode; this.logUser({ kind: 'approval', value: mode }); }
  setLearned(learned, label = null) {
    this.S.learned = learned ? structuredClone(learned) : null;
    this.logUser({ kind: 'history', value: label });
  }
  logUser(entry) { (this.S.userLog || (this.S.userLog = [])).push({ t: this.S.t, ...entry }); }

  /* ---- copies ---- */
  clone() {
    const sim = new Simulation(this.cfg, structuredClone(this.S));
    return sim;
  }

  metrics() { return metrics(this.S); }
}

/* Convenience for tests and tools: build, run to a time, return the sim. */
export function runScenario(cfg, untilSec) {
  const sim = new Simulation(cfg);
  sim.runUntil(untilSec);
  return sim;
}

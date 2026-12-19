/* Engine tests. Node's built-in runner, no dependencies:

     node --test tests/*.test.mjs

   They pin the properties the site's claims rest on: runs are reproducible
   from a seed, bit for bit (the guided run against a golden fingerprint that
   tests/cross-engine.cjs also checks in Chromium, Firefox and WebKit), the
   physics behaves like physics, Vantage's chain of
   detection, decision and recovery actually happens in the engine, it can
   conclude that no valid action exists, and the learning recovers the
   simulator's hidden hardware truth from incident records alone. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { Simulation } from '../sim/engine.js';
import { presetConfig, PRESETS, GUIDED } from '../sim/scenarios.js';
import { Comparison } from '../sim/compare.js';
import { periodSec, geomagLatFromLatLon } from '../sim/orbit.js';
import { radiationAt, quietSpaceWeather } from '../sim/environment.js';
import { R_EARTH } from '../sim/constants.js';
import { LIMITS } from '../sim/hardware.js';
import { statsOf, mergeStats, posterior, hiddenTruth } from '../sim/learning.js';
import { toRecord, similar, actionStats, IncidentStore, SCHEMA, calibrationSample } from '../sim/incidents.js';
import { finalizeIncidents, approve } from '../sim/vantage.js';
import { loseInFlight, protectionStep } from '../sim/physics.js';
import { applyAction, rollout, transferCandidates } from '../sim/decision.js';
import { heatPath } from '../sim/maintenance.js';
import { guidedFingerprint, GOLDEN_GUIDED } from './fingerprint.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));

/* Deep equality with a relative tolerance on numbers: sums taken in a
   different order differ in the last bits. */
function assertClose(a, b, msg, path = '') {
  if (typeof a === 'number' && typeof b === 'number') {
    assert.ok(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)), `${msg}: ${path} ${a} vs ${b}`);
    return;
  }
  if (a && typeof a === 'object') {
    assert.ok(b && typeof b === 'object', `${msg}: ${path} missing`);
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), `${msg}: keys at ${path}`);
    for (const k of Object.keys(a)) assertClose(a[k], b[k], msg, `${path}.${k}`);
    return;
  }
  assert.equal(a, b, `${msg}: ${path}`);
}

function run(key, until, overrides = {}) {
  const sim = new Simulation(presetConfig(key, overrides));
  const events = [];
  sim.on((e) => events.push(e));
  sim.runUntil(until);
  return { sim, events };
}

/* ------------------------------------------------------------------ */
test('same seed and inputs give an identical run', () => {
  const a = run('storm', 1800, { seed: 4242 });
  const b = run('storm', 1800, { seed: 4242 });
  assert.deepEqual(a.sim.metrics(), b.sim.metrics());
  assert.equal(a.events.length, b.events.length);
  assert.deepEqual(a.events.map((e) => [e.t, e.type, e.sat]), b.events.map((e) => [e.t, e.type, e.sat]));
});

test('a different seed gives a different run', () => {
  const a = run('storm', 1800, { seed: 1 });
  const b = run('storm', 1800, { seed: 2 });
  assert.notDeepEqual(a.sim.metrics(), b.sim.metrics());
});

test('user injections are logged and replay exactly', () => {
  const a = new Simulation(presetConfig('quiet', { seed: 99 }));
  a.runUntil(300);
  a.inject('latchup', 4);
  a.runUntil(1500);
  const log = a.S.userLog.slice();
  assert.equal(log.length, 1);

  const b = new Simulation(presetConfig('quiet', { seed: 99 }));
  for (const u of log) { b.runUntil(u.t); b.inject(u.type, u.sat, u.params); }
  b.runUntil(1500);
  assert.deepEqual(a.metrics(), b.metrics());
});

test('a cloned simulation continues identically', () => {
  const sim = new Simulation(presetConfig('guided'));
  sim.runUntil(600);
  const twin = sim.clone();
  sim.runUntil(1200);
  twin.runUntil(1200);
  assert.deepEqual(sim.metrics(), twin.metrics());
});

test('the guided run is bit for bit the golden run: full state, metrics and every event', () => {
  const fp = guidedFingerprint(readJSON('data/reliability-posterior.json').posterior);
  assert.equal(fp.combined, GOLDEN_GUIDED,
    `the guided run changed: ${JSON.stringify(fp.worlds)}. If the change to the engine or to data/ is intended, set GOLDEN_GUIDED in tests/fingerprint.js to '${fp.combined}'.`);
});

/* ------------------------------------------------------------------ */
test('orbital period at 650 km matches Kepler', () => {
  const T = periodSec(R_EARTH + 650);
  assert.ok(Math.abs(T / 60 - 97.7) < 0.3, `period ${T / 60} min`);
});

test('radiation: the South Atlantic Anomaly and a solar particle event raise flux where they should', () => {
  const sw = quietSpaceWeather();
  const at = (lat, lon) => radiationAt(lat, lon, 650, geomagLatFromLatLon(lat, lon), sw, 0);
  const saa = at(-26, -50);
  const pacific = at(-26, -150);
  assert.ok(saa.total > 5 * pacific.total, `SAA ${saa.total} vs Pacific ${pacific.total}`);
  assert.ok(at(75, 0).gcr > at(0, 0).gcr, 'cosmic rays higher at high magnetic latitude');

  const storm = { ...sw, spe: { start: 0, severity: 1 } };
  const polar = radiationAt(80, -70, 650, geomagLatFromLatLon(80, -70), storm, 1800);
  const equator = radiationAt(0, 100, 650, geomagLatFromLatLon(0, 100), storm, 1800);
  assert.ok(polar.spe > 1, 'SPE reaches the polar cap');
  assert.equal(equator.spe, 0, 'SPE does not reach the equator');
});

test('physics: a degraded heat path runs hotter under the same load, and stays inside its limits', () => {
  const healthy = run('quiet', 1800).sim;
  const cfg = presetConfig('quiet', { pre: [{ type: 'heatpipe', sat: 0, params: { factor: 3, growthPerHour: 0 } }] });
  const sick = new Simulation(cfg);
  sick.runUntil(1800);
  assert.ok(sick.S.sats[0].tm.Tj > healthy.S.sats[0].tm.Tj + 5, `degraded ${sick.S.sats[0].tm.Tj} vs healthy ${healthy.S.sats[0].tm.Tj}`);
  for (const s of sick.S.sats) {
    assert.ok(s.tm.soc >= 0 && s.tm.soc <= 1, 'battery state of charge in [0, 1]');
    assert.ok(s.tm.util >= 0 && s.tm.util <= 1.0001, 'utilization in [0, 1]');
  }
});

/* ------------------------------------------------------------------ */
test('heat-path trend: a path that keeps degrading is measured, healthy paths are not', () => {
  const { sim } = run('spare', 1800);
  const sat = sim.S.sats[6];
  const truthRate = 0.6 / 3600; // the preset's hidden growth, per second
  const hp = heatPath(sat, sim.S.t);
  assert.ok(sat.est.trend, 'growth declared on the degrading path');
  assert.ok(Math.abs(hp.rate - truthRate) < 0.2 * truthRate, `rate ${(hp.rate * 3600).toFixed(2)}/h vs 0.6/h`);
  const Rtrue = sat.P.Rjp * sat.rjpMult;
  assert.ok(Math.abs(hp.R / Rtrue - 1) < 0.03, `estimate now ${hp.R.toFixed(3)} vs truth ${Rtrue.toFixed(3)} K/W`);
  assert.ok(sat.est.Rjp < 0.95 * Rtrue, 'the filtered estimate alone lags a moving value');
  for (const s of sim.S.sats) if (s.idx !== 6) assert.equal(s.est.trend, null, `${s.id} healthy, no growth reported`);
  const quiet = run('quiet', 3 * GUIDED.horizonSec).sim;
  for (const s of quiet.S.sats) assert.equal(s.est.trend, null, `${s.id} quiet orbit, no growth reported`);
});

test('heat-path trend: a fault that appears all at once is a step, not growth', () => {
  const max = { step: 0, grow: 0 };
  for (const [key, growth] of [['step', 0], ['grow', 0.25]]) {
    const sim = new Simulation(presetConfig('quiet'));
    sim.runUntil(1200);
    sim.inject('heatpipe', 13, { factor: 3, growthPerHour: growth });
    while (sim.S.t < 1200 + 2400) {
      sim.step();
      const tr = sim.S.sats[13].est.trend;
      if (tr) max[key] = Math.max(max[key], tr.rate * 3600);
    }
    if (growth) assert.ok(sim.S.sats[13].est.trend, 'growth after the step is measured');
  }
  assert.equal(max.step, 0, 'a pure step never reads as growth');
  assert.ok(max.grow > 0.1 && max.grow < 0.5, `growth after a step measured at ${max.grow.toFixed(2)}/h for a true 0.25/h`);
});

test('a forecast that carries the growth keeps a degrading satellite under its limit', () => {
  const { sim, events } = run('spare', GUIDED.horizonSec);
  const sat = sim.S.sats[6];
  assert.equal(sat.counters.overLimitSec, 0, 'never above the 85 °C operating limit');
  assert.equal(sat.counters.trips, 0, 'no thermal trip');
  const inc = sim.S.incidents.find((i) => i.sat === 6);
  assert.ok(inc.diagnosis.some((l) => /doubling every/.test(l)), 'diagnosis reports the measured growth');
  assert.ok(inc.decisions.some((d) => d.noValid && d.selected.action === 'safe-mode'), 'protective safe mode once nothing is valid');
  assert.ok(events.some((e) => e.type === 'maint:thermal-trend' && e.sat === 6 && e.t < inc.openedAt), 'growth found before the incident');
});

/* ------------------------------------------------------------------ */
test('guided scenario: Vantage detects, decides, migrates and recovers, in that order', () => {
  const { sim, events } = run('guided', 2400);
  const first = (type, pred = () => true) => events.find((e) => e.type === type && pred(e));
  const focus = GUIDED.focusSat;
  const flag = first('maint:thermal-degradation', (e) => e.sat === focus);
  const spe = first('fault:injected', (e) => e.data.type === 'spe');
  const verif = first('compute:verif-change', (e) => e.sat === focus && e.data.reason === 'radiation' && (e.data.to === 'dmr' || e.data.to === 'tmr'));
  const open = first('incident:open', (e) => e.sat === focus);
  const decision = first('decision', (e) => e.sat === focus);
  const start = first('transfer:start', (e) => e.sat === focus);
  const done = start && first('transfer:complete', (e) => e.data.tid === start.data.tid);
  const close = first('incident:close', (e) => e.sat === focus);
  for (const [name, ev] of Object.entries({ flag, spe, verif, open, decision, start, done, close })) assert.ok(ev, `missing ${name}`);
  assert.ok(flag.t < spe.t, 'degradation found from telemetry before the storm');
  assert.ok(spe.t <= verif.t && verif.t <= open.t && open.t <= decision.t && decision.t <= start.t && start.t < done.t && done.t <= close.t, 'causal order');
  assert.equal(decision.data.action, 'transfer');
  assert.equal(close.data.state, 'resolved');
  assert.ok(!events.some((e) => e.type === 'thermal:trip' && e.sat === focus), 'no thermal trip with Vantage');

  const inc = sim.S.incidents.find((i) => i.sat === focus);
  const dec = inc.decisions[0];
  assert.ok(dec.options.length >= 6, 'several strategies evaluated');
  assert.ok(dec.options.some((o) => !o.valid), 'some strategies rejected on hard limits');
  for (const o of dec.options.filter((x) => x.valid)) {
    for (const k of ['reliability', 'energyWh', 'missionImpact']) assert.ok(Number.isFinite(o.pred[k]), `${o.action} predicts ${k}`);
  }
  assert.ok(dec.rationale.length >= 2, 'decision explained');
});

test('without Vantage the same scenario ends worse (ride-out trips the processor)', () => {
  const cmp = new Comparison(presetConfig('guided'));
  while (cmp.t < GUIDED.horizonSec) cmp.step();
  const v = cmp.v.metrics(), r = cmp.b.metrics();
  assert.ok(r.trips > v.trips, `trips with ${v.trips} vs without ${r.trips}`);
  assert.ok(v.crit[3].corrupt <= r.crit[3].corrupt, 'no more corrupted critical results with Vantage');
  assert.ok(v.tasks.lost < r.tasks.lost, `fewer lost inputs with Vantage: ${v.tasks.lost} vs ${r.tasks.lost}`);
});

test('changing priorities changes the decision', () => {
  const pick = (pr) => {
    const { sim } = run('guided', 1500, { priorities: pr });
    const d = sim.S.incidents.find((i) => i.sat === GUIDED.focusSat).decisions[0].selected;
    return `${d.action}:${d.target}`;
  };
  assert.notEqual(pick('balanced'), pick('energy'));
});

test('no valid action: Vantage says so, holds the satellite safe and escalates', () => {
  const { sim, events } = run('no-way-out', 3600);
  const inc = sim.S.incidents.find((i) => i.decisions.some((d) => d.noValid));
  assert.ok(inc, 'a decision found no valid option');
  const d = inc.decisions.find((x) => x.noValid);
  assert.equal(d.selected.action, 'safe-mode');
  assert.ok(d.options.filter((o) => !o.fallback).every((o) => !o.valid), 'every real option broke a hard constraint');
  assert.ok(events.some((e) => e.type === 'incident:escalate'), 'operator escalation');
  assert.ok(!events.some((e) => e.type === 'thermal:trip' && e.sat === inc.sat), 'safe mode prevents the trip');
});

test('every preset runs an hour without errors or limit-breaking states', () => {
  for (const p of PRESETS) {
    const { sim } = run(p.key, 3600);
    for (const s of sim.S.sats) {
      assert.ok(Number.isFinite(s.tm.Tj) && s.tm.Tj < LIMITS.tTrip + 15, `${p.key} ${s.id} Tj ${s.tm.Tj}`);
      assert.ok(s.tm.soc >= 0 && s.tm.soc <= 1, `${p.key} ${s.id} soc`);
    }
  }
});

test('every mission input is accounted for: delivered, still queued, or lost', () => {
  // Faults, trips, power cycles, spare starts and transfers move work between
  // these three states; none of them may create or destroy it.
  for (const key of ['quiet', 'guided', 'storm', 'weights', 'spare', 'latchup', 'power', 'runaway', 'no-way-out']) {
    const { sim } = run(key, 3600);
    for (const w of sim.S.wls) {
      const gap = w.delivered + w.backlog + w.lost - w.arrived;
      assert.ok(Math.abs(gap) <= 1e-6 * Math.max(1, w.arrived), `${key} ${w.id}: delivered ${w.delivered} + queued ${w.backlog} + lost ${w.lost} vs arrived ${w.arrived}`);
      assert.ok(w.backlog >= -1e-9 && w.lost >= 0 && w.delivered >= 0, `${key} ${w.id}: no negative counts`);
    }
  }
});

test('an unplanned pile-up of failures is handled without crashing', () => {
  const sim = new Simulation(presetConfig('storm', { seed: 7 }));
  sim.runUntil(240);
  sim.inject('latchup', 2);
  sim.inject('isl', 2);
  sim.inject('heatpipe', 2, { factor: 3.5, growthPerHour: 1 });
  sim.inject('runaway', 10);
  sim.inject('array', 13);
  sim.runUntil(3600);
  assert.ok(sim.S.incidents.length >= 3, `incidents ${sim.S.incidents.length}`);
  for (const inc of sim.S.incidents) assert.ok(inc.decisions.length > 0 || inc.state === 'dismissed' || inc.state === 'confirming', `${inc.satId} ${inc.kind} ${inc.state}`);
});

/* ------------------------------------------------------------------ */
test('incident records: schema, similarity, action statistics, browser store', () => {
  const { sim } = run('guided', 2400);
  finalizeIncidents(sim.S, sim.ctx);
  const inc = sim.S.incidents.find((i) => i.sat === GUIDED.focusSat);
  const rec = toRecord(inc, { source: 'test', seed: GUIDED.seed, episode: 1, scenario: 'guided' });
  assert.equal(rec.schema, SCHEMA);
  assert.equal(rec.simulated, true);
  for (const k of ['conditions', 'precursors', 'diagnosis', 'components', 'decisions', 'actions', 'outcome', 'evidence', 'lessons']) assert.ok(rec[k] != null, `record has ${k}`);
  assert.ok(JSON.parse(JSON.stringify(rec)), 'record is plain JSON');

  const corpus = readJSON('data/incident-corpus.json').records;
  const near = similar(rec, corpus, 3);
  assert.equal(near.length, 3);
  assert.ok(near[0].distance <= near[1].distance && near[1].distance <= near[2].distance, 'sorted by distance');
  assert.equal(near[0].rec.kind, rec.kind, 'nearest incident is the same kind');

  const st = actionStats(corpus);
  assert.ok(st.transfer && st.transfer.tried > 0);

  const storage = new MemStorage();
  const store = new IncidentStore(storage);
  store.add(rec);
  store.add(rec);
  assert.equal(store.all().length, 1, 'deduplicated by id');
  assert.equal(new IncidentStore(storage).all().length, 1, 'persisted');
  assert.equal(new IncidentStore(null).persistent, false, 'no storage: records last for the visit only');
  assert.equal(new IncidentStore(null).failure, 'blocked');
});

/* A Map with the browser Storage interface, recording every write. */
class MemStorage {
  constructor() { this.m = new Map(); this.writes = []; }
  get length() { return this.m.size; }
  key(i) { return [...this.m.keys()][i] ?? null; }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.writes.push(k); this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}

test('browser store: tabs never overwrite each other, the cap holds, a refused write is reported', () => {
  const mk = (n) => ({ schema: SCHEMA, id: `r${String(n).padStart(3, '0')}`, recordedAt: `2026-01-01T00:00:00.${String(n).padStart(3, '0')}Z` });
  // two tabs that both loaded before either wrote: each write touches only
  // its own record's key, so neither tab's snapshot can replace the other's
  const storage = new MemStorage();
  new IncidentStore(storage).add(mk(1));
  const tabA = new IncidentStore(storage), tabB = new IncidentStore(storage);
  storage.writes.length = 0;
  tabA.add(mk(2));
  tabB.add(mk(3));
  assert.deepEqual(storage.writes, ['vantage.incident.v1:r002', 'vantage.incident.v1:r003'], 'one write per new record, no shared list rewritten');
  assert.deepEqual(new IncidentStore(storage).all().map((r) => r.id), ['r001', 'r002', 'r003'], 'both tabs\' records survive');
  assert.deepEqual(tabB.all().map((r) => r.id), ['r001', 'r002', 'r003'], 'a tab sees the other tab\'s records after its own write');

  // the cap, with a tab whose view is out of date: records 1-400 stored,
  // tab A adds 401 and 402 (the cap removes 1 and 2), then tab B, which
  // loaded before that, adds 403. Nothing removed comes back.
  const full = new MemStorage();
  const seed = new IncidentStore(full);
  for (let n = 1; n <= 400; n++) seed.add(mk(n));
  const stale = new IncidentStore(full), fresh = new IncidentStore(full);
  fresh.add(mk(401));
  fresh.add(mk(402));
  stale.add(mk(403));
  const ids = new IncidentStore(full).all().map((r) => r.id);
  assert.equal(ids.length, 400, 'capped at 400');
  assert.equal(ids[0], 'r004', 'the oldest three were removed, and stayed removed');
  assert.equal(ids[399], 'r403');

  // storage full: the record is kept for this visit and the store says why
  const refusing = new MemStorage();
  refusing.setItem = () => { throw new Error('QuotaExceededError'); };
  const q = new IncidentStore(refusing);
  assert.equal(q.persistent, true);
  q.add(mk(1));
  assert.equal(q.persistent, false, 'a refused write marks the store as not persistent');
  assert.equal(q.failure, 'full');
  assert.deepEqual(q.all().map((r) => r.id), ['r001'], 'kept in memory for this visit');
});

test('browser store: the storage notice stays until every refused record is saved', () => {
  const mk = (n, pad = '') => ({ schema: SCHEMA, id: `r${n}`, recordedAt: `2026-01-01T00:00:0${n}.000Z`, pad });
  // storage that accepts writes up to a number of characters
  const st = new MemStorage();
  let room = 0;
  const write = st.setItem.bind(st);
  st.setItem = (k, v) => { if (String(v).length > room) throw new Error('QuotaExceededError'); room -= String(v).length; write(k, v); };
  const store = new IncidentStore(st);
  store.add(mk(1, 'x'.repeat(5000)));
  assert.equal(store.failure, 'full');
  // a smaller record fits; the large one still does not
  room = 1000;
  store.add(mk(2));
  assert.equal(store.persistent, false, 'record 1 would still be lost on reload');
  assert.equal(store.failure, 'full');
  assert.deepEqual([...store.unsaved.keys()], ['r1'], 'the notice can say how many');
  assert.deepEqual(new IncidentStore(st).all().map((r) => r.id), ['r2']);
  assert.deepEqual(store.all().map((r) => r.id), ['r1', 'r2'], 'this visit keeps both');
  // space frees up: the next record saves the one refused before
  room = 1e6;
  store.add(mk(3));
  assert.equal(store.persistent, true);
  assert.equal(store.failure, null);
  assert.equal(store.unsaved.size, 0);
  assert.deepEqual(new IncidentStore(st).all().map((r) => r.id), ['r1', 'r2', 'r3'], 'nothing recorded here was lost');
  // clearing the history leaves nothing to lose
  room = 0;
  store.add(mk(4, 'x'.repeat(5000)));
  assert.equal(store.persistent, false);
  store.clear();
  assert.equal(store.persistent, true);
  assert.equal(store.failure, null);
});

test('approval: a plan made before the state changed is planned again, not executed stale', () => {
  // two faults confirmed in the same step: two decisions wait at once
  const sim = new Simulation(presetConfig('quiet', { approval: 'operator' }));
  sim.runUntil(300);
  sim.inject('runaway', 3, { util: 0.4 });
  sim.inject('runaway', 9, { util: 0.4 });
  let waiting = [];
  while (sim.S.t < 1200 && waiting.length < 2) { sim.step(); waiting = sim.S.incidents.filter((i) => i.state === 'awaiting-approval'); }
  assert.equal(waiting.length, 2, 'two decisions wait for approval');
  const [a, b] = waiting;
  assert.equal(a.pending.decision.at, b.pending.decision.at, 'made in the same step');
  assert.equal(approve(sim.S, sim.ctx, a.id), true, 'the first approval executes');
  // the same simulated second, but the first action changed the state the
  // second plan was made on
  const nb = b.decisions.length;
  assert.equal(approve(sim.S, sim.ctx, b.id), 'replanned');
  assert.equal(b.decisions.length, nb + 1, 'planned again from the live state');
  assert.equal(b.actions.length, 0, 'nothing stale was executed');
  assert.equal(approve(sim.S, sim.ctx, b.id), true, 'the fresh plan executes');

  // a fault injected while a plan waits invalidates it the same way
  const g = new Simulation(presetConfig('guided', { approval: 'operator' }));
  let inc = null;
  while (g.S.t < 2400 && !inc) { g.step(); inc = g.S.incidents.find((i) => i.state === 'awaiting-approval'); }
  assert.ok(inc, 'the guided decision waits for approval');
  g.inject('isl', 5);
  assert.equal(approve(g.S, g.ctx, inc.id), 'replanned');
  assert.equal(inc.actions.length, 0);

  // a plan left waiting while the satellite got worse: planning again finds
  // no valid action, so Vantage holds it safe and escalates; nothing waits
  const sp = new Simulation(presetConfig('spare', { approval: 'operator' }));
  const pending = () => sp.S.incidents.find((i) => i.state === 'awaiting-approval');
  while (sp.S.t < 7200 && !pending()) sp.step();
  assert.equal(approve(sp.S, sp.ctx, pending().id), true, 'the first plan (try the spare) executes');
  while (sp.S.t < 7200 && !pending()) sp.step();
  const late = pending();
  sp.runUntil(sp.S.t + 600);
  assert.equal(approve(sp.S, sp.ctx, late.id), 'escalated');
  assert.equal(late.state, 'escalated');
  assert.ok(late.decisions[late.decisions.length - 1].noValid, 'the new plan found no valid action');
  assert.equal(late.actions[late.actions.length - 1].action, 'safe-mode');
});

test('records follow what was executed: an operator override sets the scope, prediction and lessons', () => {
  const sim = new Simulation(presetConfig('guided', { approval: 'operator' }));
  let inc = null;
  while (sim.S.t < 2400 && !inc) { sim.step(); inc = sim.S.incidents.find((i) => i.state === 'awaiting-approval'); }
  const opts = inc.pending.decision.options;
  assert.notEqual(inc.pending.decision.selected.action, 'continue', 'Vantage recommends acting');
  const idx = opts.findIndex((o) => o.action === 'continue');
  assert.equal(approve(sim.S, sim.ctx, inc.id, idx), true, 'the operator overrides it and continues');
  sim.runUntil(4000);
  finalizeIncidents(sim.S, sim.ctx);
  const rec = toRecord(inc, { source: 'test', seed: GUIDED.seed, episode: 2 });
  assert.deepEqual(rec.decisions[0].override, { index: idx, action: 'continue' }, 'the override is recorded');
  assert.equal(rec.actions[0].action, 'continue');
  assert.deepEqual(rec.actions[0].wids, opts[idx].wids, 'the executed workloads are recorded');
  assert.ok(Math.abs(rec.outcome.predicted.reliability - opts[idx].pred.reliability) < 1e-3, 'measured against the executed option\'s prediction');
  if (rec.state !== 'resolved') assert.ok(rec.lessons.some((l) => l.startsWith('Continuing was not enough')), 'the lesson is about the action taken');
});

test('calibration: a forecast is observed over its own satellites and horizon', () => {
  const { sim } = run('guided', 2400);
  const inc = sim.S.incidents.find((i) => i.sat === GUIDED.focusSat);
  const a = inc.actions[inc.actions.length - 1];
  assert.equal(a.action, 'transfer');
  assert.equal(a.window.t1, a.t + 1800, 'the window is the forecast horizon from execution');
  assert.ok(a.window.sats.includes(inc.sat) && a.window.sats.includes(a.target), 'source and target are in the scope');
  assert.ok(a.predicted.pHeld > 0 && a.predicted.pHeld <= a.predicted.pAction, 'pHeld is a probability, no higher than completing');
  const rec = toRecord(inc, { source: 'test' });
  const cal = rec.outcome.calibration;
  assert.deepEqual(Object.keys(cal).sort(), ['corrupt', 'corruptWeighted', 'done', 'failed', 'observedAt', 'partial', 'tripped', 'windowEnd']);
  assert.equal(cal.partial, null, 'observed when its horizon ended');
  assert.ok(cal.observedAt >= cal.windowEnd);
  assert.equal(cal.done, true);
  assert.equal(cal.tripped, false);
  const last = rec.actions[rec.actions.length - 1];
  assert.deepEqual(last.calibration, cal, 'the outcome repeats the last action\'s observation');
  assert.ok(Math.abs(last.predicted.pHeld - a.predicted.pHeld) < 1e-3, 'and the record keeps the forecast it is scored against');
  // the observation counts corrupted results per processor in the set, as
  // the forecast does: here they are exactly the workloads' own counts
  const per = a.window.sats.reduce((n, i) => n + sim.S.sats[i].counters.corrupted.reduce((x, y) => x + y, 0), 0);
  const byWl = sim.S.wls.reduce((n, w) => n + w.corrupt, 0);
  assert.ok(per <= byWl + 1e-9, 'a processor counts only what it delivered');

  // the run ends inside the window: observed as it stands and marked
  // partial; nothing had failed, so it cannot be judged and is left out
  const short = run('guided', a.t + 600).sim;
  finalizeIncidents(short.S, short.ctx);
  const sRec = toRecord(short.S.incidents.find((i) => i.sat === GUIDED.focusSat), { source: 'test' });
  const sCal = sRec.outcome.calibration;
  assert.equal(sCal.partial, 'run-end');
  assert.equal(sCal.observedAt, a.t + 600);
  assert.equal(calibrationSample(sRec.actions[sRec.actions.length - 1]), null, 'an unfinished window that has not failed is not scored');
  // a full window is scored on exactly the forecast event
  assert.deepEqual(calibrationSample(last), { p: last.predicted.pHeld, held: cal.done && !cal.tripped && cal.corrupt < 0.5 });
});

test('calibration: an overtaken window still counts once its event has failed', () => {
  // the spare fails to start and Vantage acts again within the horizon
  const { sim } = run('spare', 4400);
  finalizeIncidents(sim.S, sim.ctx);
  const inc = sim.S.incidents.find((i) => i.actions.some((a) => a.action === 'backup'));
  const rec = toRecord(inc, { source: 'test' });
  const [spare, next] = rec.actions;
  assert.equal(spare.action, 'backup');
  assert.equal(spare.status, 'failed');
  assert.ok(next.t < spare.calibration.windowEnd, 'the next action came inside the spare\'s horizon');
  assert.equal(spare.calibration.partial, 'superseded');
  assert.equal(spare.calibration.failed, true);
  assert.ok(spare.calibration.windowEnd <= sim.S.t, 'its horizon ended inside the run');
  assert.deepEqual(calibrationSample(spare, sim.S.t), { p: spare.predicted.pHeld, held: false }, 'a known failure stays in the sample');
  // the run ends inside the last window: left out, whatever happened in it
  const lastAct = rec.actions[rec.actions.length - 1];
  assert.equal(lastAct.calibration.partial, 'run-end');
  assert.equal(calibrationSample(lastAct, sim.S.t), null);
  // a window whose horizon had ended when the next action came is complete
  const done = rec.actions.find((a, j) => j > 0 && a.calibration && a.calibration.partial === null && rec.actions[j + 1]);
  assert.ok(done, 'a complete window followed by another action');
  assert.ok(rec.actions[rec.actions.indexOf(done) + 1].t >= done.calibration.windowEnd);
});

test('calibration: the scored event is the one pHeld forecasts', () => {
  const act = (cal, predicted = { pHeld: 0.9 }) => ({ predicted, calibration: { partial: null, done: true, failed: false, tripped: false, corrupt: 0, corruptWeighted: 0, ...cal } });
  assert.deepEqual(calibrationSample(act({})), { p: 0.9, held: true });
  // a single low-priority corrupted result weighs 0.2, but it was delivered
  assert.deepEqual(calibrationSample(act({ corrupt: 1, corruptWeighted: 0.2 })), { p: 0.9, held: false });
  assert.deepEqual(calibrationSample(act({ tripped: true })), { p: 0.9, held: false });
  assert.deepEqual(calibrationSample(act({ done: false })), { p: 0.9, held: false }, 'not completed inside the horizon');
  // overtaken by a later action: a failure counts, anything else cannot be judged
  assert.equal(calibrationSample(act({ partial: 'superseded', done: false })), null, 'nothing had failed: cannot be judged');
  assert.deepEqual(calibrationSample(act({ partial: 'superseded', done: false, failed: true, windowEnd: 3000 }), 3600), { p: 0.9, held: false });
  // the run ends inside the window: never scored, failed or not, so that
  // failures (which show early) are not kept while successes are dropped
  assert.equal(calibrationSample(act({ partial: 'run-end', tripped: true })), null);
  assert.equal(calibrationSample(act({ partial: 'superseded', failed: true, windowEnd: 4200 }), 3600), null, 'its horizon was past the end of the run');
  assert.equal(calibrationSample(act({ windowEnd: 3600 }), 3600)?.held, true, 'a window that ends with the run is complete');
  // still open, or a record made before pHeld existed
  assert.equal(calibrationSample({ predicted: { pHeld: 0.9 }, calibration: null }), null);
  assert.equal(calibrationSample(act({}, { reliability: 0.9 })), null);
});

test('a crash loses only an attempt in flight, never an input still waiting', () => {
  const waiting = { alloc: 0, backlog: 3, lost: 0 };
  assert.equal(loseInFlight(waiting), 0);
  assert.deepEqual(waiting, { alloc: 0, backlog: 3, lost: 0 });
  const busy = { alloc: 4.2, backlog: 3, lost: 0 };
  assert.equal(loseInFlight(busy), 1);
  assert.deepEqual(busy, { alloc: 4.2, backlog: 2, lost: 1, flightLost: true });
  // a second shutdown in the same step finds nothing left in flight
  assert.equal(loseInFlight(busy), 0);
  assert.deepEqual(busy, { alloc: 4.2, backlog: 2, lost: 1, flightLost: true });
});

test('a thermal trip and safe mode in the same step lose one attempt, not two', () => {
  const sim = new Simulation(presetConfig('quiet', { seed: 7 }));
  sim.runUntil(600);
  const S = sim.S;
  const sat = S.sats.find((s) => s.mode === 'primary' && S.wls.some((w) => w.host === s.idx && w.state === 'run' && w.alloc > 0));
  assert.ok(sat, 'a processor with an attempt in flight');
  const busy = S.wls.filter((w) => w.host === sat.idx && w.state === 'run' && w.alloc > 0);
  // two more inputs have arrived and wait in each queue
  for (const w of busy) { w.arrived += 2; w.backlog += 2; }
  const before = busy.map((w) => ({ lost: w.lost, backlog: w.backlog }));
  sat.Tj = LIMITS.tTrip; // the processor overheats in this step
  protectionStep(sim.ctx, sat, sat.P, S.wls);
  assert.equal(sat.mode, 'tripped');
  applyAction(S, sim.ctx, sat, { action: 'safe-mode' }); // and is put in safe mode in the same step
  busy.forEach((w, j) => {
    const l = Math.min(1, before[j].backlog);
    assert.ok(Math.abs(w.lost - before[j].lost - l) < 1e-12, `${w.id} lost one attempt`);
    assert.ok(Math.abs(before[j].backlog - w.backlog - l) < 1e-12, `${w.id} keeps the rest of its queue`);
  });
  // the next step starts a fresh attempt that can be lost again
  sim.step();
  assert.ok(busy.every((w) => !w.flightLost), 'the marker is per step');
});

test('operator decisions and setting changes are logged with their time', () => {
  // approve an option by its action, or the recommendation
  const pick = (action) => {
    const sim = new Simulation(presetConfig('guided', { approval: 'operator' }));
    let inc = null;
    while (sim.S.t < 2400 && !inc) { sim.step(); inc = sim.S.incidents.find((i) => i.state === 'awaiting-approval'); }
    const { options, selected } = inc.pending.decision;
    const idx = action ? options.findIndex((o) => o.action === action) : options.indexOf(selected);
    assert.equal(approve(sim.S, sim.ctx, inc.id, idx), true);
    return { sim, inc, idx, action: options[idx].action };
  };
  const a = pick('continue');
  assert.deepEqual(a.sim.S.userLog[a.sim.S.userLog.length - 1], { kind: 'approve', t: a.sim.S.t, incident: a.inc.id, index: a.idx, action: 'continue' });
  // the same seed and settings, a different choice: a different log, so
  // Mission Control records the two runs' incidents under different ids
  const b = pick(null);
  assert.notEqual(b.action, 'continue', 'Vantage recommends acting');
  assert.notDeepEqual(a.sim.S.userLog, b.sim.S.userLog);
  const t = a.sim.S.t;
  a.sim.setPriorities('mission');
  a.sim.setApproval('auto');
  a.sim.setLearned(null, 'off');
  assert.deepEqual(a.sim.S.userLog.slice(-3), [
    { t, kind: 'priorities', value: 'mission' },
    { t, kind: 'approval', value: 'auto' },
    { t, kind: 'history', value: 'off' },
  ]);
});

test('routes avoid a failed crosslink terminal before the link graph is rebuilt', () => {
  const sim = new Simulation(presetConfig('quiet', { seed: 7 }));
  sim.runUntil(600);
  const S = sim.S, sat = S.sats[1];
  const lead = S.wls.find((w) => w.host === 1 && w.state === 'run');
  const before = transferCandidates(S, sat, lead, true);
  const relayed = before.ok.find((r) => r.route.path.length >= 3);
  assert.ok(relayed, 'a route through a relay');
  const relay = relayed.route.path[1];
  sim.inject('isl', relay);
  assert.ok(S.links.adj[relay].length > 0, 'the graph still lists the relay\'s links until the next rebuild');
  const after = transferCandidates(S, sat, lead, true);
  assert.ok(after.ok.length > 0, 'other routes remain');
  for (const r of after.all) if (r.route) assert.ok(!r.route.path.includes(relay), `no route through ${relay}`);
});

test('a forecast keeps a moving workload on its sender until its transfer completes', () => {
  const setup = () => {
    const sim = new Simulation(presetConfig('guided'));
    let tr = null;
    while (sim.S.t < 2400 && !tr) { sim.step(); tr = sim.S.transfers.find((x) => x.state === 'active'); }
    return { sim, tr, w: sim.S.wls.find((x) => x.id === tr.wid) };
  };
  // the same forecast with the transfer under way, as if the workload were
  // staying where it is, and as if it had already arrived
  const variants = ({ tr, w }, f) => {
    const out = { pending: f() };
    const state = tr.state, host = w.host;
    tr.state = 'done'; out.staying = f();
    w.host = tr.to; out.arrived = f();
    w.host = host; tr.state = state;
    return out;
  };
  const x = setup();
  x.sim.step(); x.sim.step(); // a little way into the transfer
  const S = x.sim.S;
  const snd = variants(x, () => rollout(S, x.tr.from, { action: 'continue' }));
  assert.ok(snd.arrived.tasks.arrived < snd.pending.tasks.arrived && snd.pending.tasks.arrived < snd.staying.tasks.arrived,
    'the sender serves the workload until it is expected to arrive, not for the whole window and not for none of it');
  // its destination reserves capacity for it until then
  const dst = variants(x, () => rollout(S, x.tr.to, { action: 'continue' }, { horizon: 60 }));
  assert.ok(dst.pending.loadMax > dst.staying.loadMax + 0.1, 'capacity is reserved for the workload on its way');

  // a transfer stalled on a failed relay terminal is not counted on: the
  // sender keeps the workload and its heat, and the reservation lapses when
  // the transfer would be aborted
  const y = setup();
  y.sim.inject('isl', y.tr.path[1]);
  y.sim.step();
  assert.equal(y.tr.state, 'stalled');
  const Sy = y.sim.S;
  const st = variants(y, () => rollout(Sy, y.tr.from, { action: 'continue' }));
  assert.equal(st.pending.tasks.arrived, st.staying.tasks.arrived, 'the workload stays on the sender all window');
  assert.ok(st.pending.peakTj >= st.staying.peakTj, 'with its heat');
  assert.ok(st.pending.peakTj > st.arrived.peakTj + 1, 'which moving it at once would have hidden');
  const sd = variants(y, () => rollout(Sy, y.tr.to, { action: 'continue' }));
  assert.equal(sd.pending.loadMax, sd.staying.loadMax, 'nothing is still reserved once the transfer would be aborted');
});

test('learning: sufficient statistics add up, and the posterior recovers the hidden truth', () => {
  const data = readJSON('data/incident-corpus.json');
  const all = data.records.concat(data.exposure);
  const half = Math.floor(all.length / 2);
  const merged = mergeStats(statsOf(all.slice(0, half)), statsOf(all.slice(half)));
  assertClose(posterior(merged), posterior(statsOf(all)), 'merging statistics equals learning from the union');

  const post = posterior(statsOf(all));
  const truth = hiddenTruth();
  const A = post.vendors.A, B = post.vendors.B;
  assert.ok(Math.abs(A.seuScale / truth.vendors.A.seuScale - 1) < 0.1, `A upset scale ${A.seuScale}`);
  assert.ok(A.seuCI[0] <= truth.vendors.A.seuScale && truth.vendors.A.seuScale <= A.seuCI[1] + 0.05, 'A interval near the truth');
  assert.ok(Math.abs(A.rebootScale / truth.vendors.A.rebootScale - 1) < 0.1, `A reboot scale ${A.rebootScale}`);
  assert.ok(B.backupPStart < 0.95, `B spare learned below its datasheet: ${B.backupPStart}`);
  assert.ok(B.backupCI[0] <= truth.vendors.B.backupPStart && truth.vendors.B.backupPStart <= B.backupCI[1], 'B interval contains the truth');
  assert.ok(post.link.hazardScaleLong > 1.2, `long links learned to drop more than modeled: ${post.link.hazardScaleLong}`);

  const committed = readJSON('data/reliability-posterior.json');
  assert.deepEqual(committed.posterior, posterior(committed.stats), 'committed posterior matches its statistics');
});

test('the learning experiment shows history reducing corrupted critical results', () => {
  const exp = readJSON('data/learning-experiment.json');
  assert.equal(exp.simulated, true);
  assert.equal(exp.experimental, true);
  assert.ok(exp.overall.history.corruptCrit < exp.overall.datasheet.corruptCrit);
  assert.ok(exp.overall.history.backupFailed <= exp.overall.datasheet.backupFailed);
});

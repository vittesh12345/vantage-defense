/* Engine tests. Node's built-in runner, no dependencies:

     node --test tests/*.test.mjs

   They pin the properties the site's claims rest on: runs are reproducible
   from a seed, the physics behaves like physics, Vantage's chain of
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
import { toRecord, similar, actionStats, IncidentStore, SCHEMA } from '../sim/incidents.js';
import { finalizeIncidents } from '../sim/vantage.js';
import { heatPath } from '../sim/maintenance.js';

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

  const mem = new Map();
  const storage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, v) };
  const store = new IncidentStore(storage);
  store.add(rec);
  store.add(rec);
  assert.equal(store.all().length, 1, 'deduplicated by id');
  assert.equal(new IncidentStore(storage).all().length, 1, 'persisted');
  const tabA = new IncidentStore(storage), tabB = new IncidentStore(storage);
  tabA.add({ ...rec, id: `${rec.id}-a` });
  tabB.add({ ...rec, id: `${rec.id}-b` });
  assert.equal(new IncidentStore(storage).all().length, 3, 'two tabs writing the same store keep each other\'s records');
  assert.equal(new IncidentStore(null).persistent, false, 'no storage: records last for the visit only');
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

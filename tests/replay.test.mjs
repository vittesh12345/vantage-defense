/* Replay of imported telemetry through the Vantage detectors and decision
   engine (sim/replay.js), on the committed synthetic sample. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseFile, suggestMapping, applyMapping } from '../sim/telemetry.js';
import { buildReplay, buildReplaySync, summarize, incidentStateAt, decisionAt, statusAt, stepAt } from '../sim/replay.js';

const SAMPLE = readFileSync(new URL('../data/samples/telemetry-sample.csv', import.meta.url), 'utf8');
const PROFILES = { 'SAT-A': 'A', 'SAT-B': 'A', 'SAT-C': 'B' };

function dataset(dropColumns = []) {
  const p = parseFile('s.csv', SAMPLE);
  const m = suggestMapping(p.header, p.rows);
  m.Tj.unit = 'F';
  for (const c of dropColumns) for (const k of Object.keys(m)) if (p.header[m[k].col] === c) delete m[k];
  const r = applyMapping(p, m);
  assert.equal(r.ok, true);
  return r.dataset;
}

test('the degrading heat path is found, and a thermal incident confirmed, long before the trip in the file', () => {
  const ds = dataset();
  const rp = buildReplaySync(ds, { profiles: PROFILES });
  const a = rp.sats.findIndex((s) => s.id === 'SAT-A');
  const tripStep = rp.series[a].mode.findIndex((m) => m === 4);
  assert.ok(tripStep > 0, 'the file shows the trip');
  const tripT = rp.t[tripStep];
  const deg = rp.events.find((e) => e.type === 'maint:thermal-degradation' && e.sat === a);
  assert.ok(deg && deg.t < tripT - 1500, `degradation flagged ${((tripT - deg.t) / 60).toFixed(0)} min before the trip`);
  const th = rp.incidents.filter((i) => i.kind === 'thermal');
  assert.equal(th.length, 1);
  assert.equal(th[0].satId, 'SAT-A');
  assert.ok(th[0].confirmedAt < tripT - 900, 'confirmed at least 15 min before the trip');
  assert.match(th[0].diagnosis.join(' '), /heat path is degraded/);
  // other satellites stay quiet
  assert.equal(rp.incidents.filter((i) => i.satId !== 'SAT-A' && i.confirmedAt != null).length, 0);
  // the identified resistance tracks the degradation
  const R = rp.series[a].Rjp;
  assert.ok(R[stepAt(rp, 2400)] > 2 * rp.sats[a].datasheet.Rjp);
  // the prognosis counts down
  assert.ok(rp.series[a].tTrip[stepAt(rp, 2100)] > 0);
});

test('every decision is a recommendation: nothing is executed in a replay', () => {
  const rp = buildReplaySync(dataset(), { profiles: PROFILES });
  const inc = rp.incidents.find((i) => i.kind === 'thermal');
  assert.ok(inc.decisions.length >= 2);
  for (const i of rp.incidents) assert.equal(i.actions.length, 0);
  assert.equal(rp.events.filter((e) => e.type.startsWith('action:')).length, 0);
  assert.equal(incidentStateAt(inc, inc.openedAt - 1), null);
  assert.equal(incidentStateAt(inc, inc.openedAt), 'confirming');
  assert.equal(incidentStateAt(inc, inc.confirmedAt), 'recommended');
  const d = decisionAt(inc, inc.confirmedAt + 10);
  assert.equal(d, inc.decisions[0]);
  assert.ok(d.options.length >= 4);
  // the selection comes from scoring the options, so it is one of them
  assert.equal(d.selected.action, d.options[d.selectedIndex].action);
  // "no valid action" is a possible outcome, decided from the numbers
  assert.ok(inc.decisions.every((x) => typeof x.noValid === 'boolean'));
});

test('a gap in the file is shown as no data, with the detectors paused', () => {
  const rp = buildReplaySync(dataset(), { profiles: PROFILES });
  const c = rp.sats.findIndex((s) => s.id === 'SAT-C');
  assert.equal(statusAt(rp, c, 1800), 'nodata');
  assert.notEqual(statusAt(rp, c, 1500), 'nodata');
  assert.ok(Number.isNaN(rp.series[c].Tj[stepAt(rp, 1800)]));
});

test('without the radiator temperature the thermal detector does not run', () => {
  const rp = buildReplaySync(dataset(['radiator_temp_c']), { profiles: PROFILES });
  const a = rp.sats.find((s) => s.id === 'SAT-A');
  assert.equal(a.detectors.find((d) => d.kind === 'thermal').on, false);
  assert.equal(rp.incidents.filter((i) => i.kind === 'thermal').length, 0);
  assert.equal(rp.events.filter((e) => e.type.startsWith('maint:thermal')).length, 0);
  // the trip itself is in the file, and the trip detector reads only the mode
  assert.equal(rp.incidents.filter((i) => i.kind === 'trip' && i.confirmedAt != null).length, 1);
});

test('the same file, profiles and seed give the same replay, chunked or not', async () => {
  const ds = dataset();
  const a = buildReplaySync(ds, { profiles: PROFILES });
  const b = await buildReplay(ds, { profiles: PROFILES, chunk: 37 });
  assert.deepEqual(summarize(a), summarize(b));
  assert.deepEqual(a.incidents, b.incidents);
  assert.deepEqual([...a.series[0].Rjp], [...b.series[0].Rjp]);
});

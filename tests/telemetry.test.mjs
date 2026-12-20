/* Telemetry importer: parsing, mapping, units, row-level validation and the
   committed sample and template (sim/telemetry.js). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCsv, parseFile, suggestMapping, applyMapping, templateCsv, datasetJson, detectorsFor, TEMPLATE_HEADER, TELEMETRY_SCHEMA } from '../sim/telemetry.js';
import { sampleCsv } from '../tools/make-telemetry-sample.mjs';

const ROOT = new URL('../', import.meta.url);
const SAMPLE = readFileSync(new URL('data/samples/telemetry-sample.csv', ROOT), 'utf8');

test('CSV: quotes, doubled quotes, CRLF, comments, separators and line numbers', () => {
  const p = parseCsv('# note\r\ntime;satellite;mode\r\n0;"SAT ""1""; east";on\r\n\r\n10;SAT-2;off\r\n');
  assert.equal(p.sep, ';');
  assert.deepEqual(p.header, ['time', 'satellite', 'mode']);
  assert.deepEqual(p.rows.map((r) => r.line), [3, 5]);
  assert.equal(p.rows[0].cells[1], 'SAT "1"; east');
  assert.throws(() => parseCsv('a,b\n"open,1\n'), /never closed/);
});

test('the template maps every channel by name and imports without a problem', () => {
  const p = parseFile('t.csv', templateCsv());
  assert.deepEqual(p.header, TEMPLATE_HEADER);
  const m = suggestMapping(p.header, p.rows);
  for (const k of ['time', 'sat', 'Tj', 'Tp', 'pProc', 'util', 'soc', 'gen', 'load', 'flux', 'mode']) assert.ok(m[k], `${k} mapped`);
  const r = applyMapping(p, m);
  assert.equal(r.ok, true);
  assert.equal(r.errors.length, 0);
  assert.equal(r.dataset.schema, TELEMETRY_SCHEMA);
  assert.equal(r.dataset.absolute, true);
});

test('a wrong unit is reported per row with the line, the column, and a fix that names the unit', () => {
  const p = parseFile('s.csv', SAMPLE);
  const m = suggestMapping(p.header, p.rows);
  assert.equal(p.header[m.Tj.col], 'die_temp');
  assert.equal(m.Tj.unit, 'C');            // the first guess, from the name
  assert.equal(m.util.unit, 'percent');    // read from the name
  const r = applyMapping(p, m);
  assert.equal(r.ok, false);
  assert.ok(r.errors.length > 50);
  const e = r.errors[0];
  assert.equal(e.column, 'die_temp');
  assert.ok(e.line > 4 && Number.isInteger(e.line));
  assert.match(e.message, /outside -60 to 150/);
  assert.equal(r.problems.length, 1);
  assert.equal(r.problems[0].fix.unit, 'F');
  assert.match(r.problems[0].fix.text, /Set the unit of "die_temp" to °F/);
  // following the message fixes the file
  m.Tj.unit = r.problems[0].fix.unit;
  const ok = applyMapping(p, m);
  assert.equal(ok.ok, true);
  assert.equal(ok.counts.bad, 0);
  assert.deepEqual(ok.dataset.sats.map((s) => s.id), ['SAT-A', 'SAT-B', 'SAT-C']);
  const a = ok.dataset.sats[0].rows[0];
  assert.ok(a.Tj > 30 && a.Tj < 45, `junction in °C (${a.Tj})`);
  assert.ok(a.util > 0 && a.util < 1);
  assert.ok(ok.warnings.some((w) => /SAT-C: 1 gap longer than 60 s/.test(w)));
});

test('missing required columns, bad enums, non-numbers and skipping bad rows', () => {
  const p = parseCsv('when,temp\n1,40\n');
  const r = applyMapping(p, suggestMapping(p.header, p.rows));
  assert.equal(r.ok, false);
  assert.ok(r.fatal.some((f) => f.field === 'sat' && /No column is mapped to Satellite/.test(f.message)));
  const q = parseCsv('time,satellite,tj,mode\n0,A,40,primary\n5,A,abc,primary\n10,A,41,sideways\n15,A,42,on\n');
  const mq = suggestMapping(q.header, q.rows);
  const bad = applyMapping(q, mq);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.errors.map((e) => [e.line, e.kind]), [[3, 'nan'], [4, 'enum']]);
  const skip = applyMapping(q, mq, { skipBadRows: true });
  assert.equal(skip.ok, true);
  assert.equal(skip.dataset.sats[0].rows.length, 2);
  assert.equal(skip.dataset.absolute, false);
});

test('an exported dataset reads back to the same numbers', () => {
  const p = parseFile('s.csv', SAMPLE);
  const m = suggestMapping(p.header, p.rows);
  m.Tj.unit = 'F';
  const ds = applyMapping(p, m).dataset;
  const back = parseFile('d.json', datasetJson(ds, { source: 'test' }));
  const r = applyMapping(back, suggestMapping(back.header, back.rows));
  assert.equal(r.ok, true);
  assert.equal(r.dataset.sats.length, ds.sats.length);
  for (let i = 0; i < ds.sats.length; i++) {
    assert.deepEqual(r.dataset.sats[i].channels.sort(), ds.sats[i].channels.sort());
    const x = ds.sats[i].rows[7], y = r.dataset.sats[i].rows[7];
    for (const k of ds.sats[i].channels) assert.ok(k === 'mode' ? x[k] === y[k] : Math.abs(x[k] - y[k]) < 1e-9, k);
  }
});

test('detectors run only on the channels they read', () => {
  const d = Object.fromEntries(detectorsFor(['Tj', 'pProc', 'util']).map((x) => [x.kind, x]));
  assert.equal(d.thermal.on, false);
  assert.deepEqual(d.thermal.missing, ['Tp']);
  assert.equal(d.latchup.on, true);
  assert.equal(d.runaway.on, false);
});

test('the committed sample is the generator output (seeded, reproducible) and says it is synthetic', () => {
  assert.equal(SAMPLE, sampleCsv());
  assert.match(SAMPLE.split('\n')[0], /Synthetic telemetry generated by the Vantage simulator.*Not real spacecraft data/);
  assert.equal(readFileSync(new URL('data/samples/telemetry-template.csv', ROOT), 'utf8'), templateCsv());
});

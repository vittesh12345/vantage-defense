/* The pipeline against recorded responses (tests/fixtures/live/responses,
   saved from CelesTrak and NOAA SWPC with --record). Checks that a run builds
   a valid snapshot, that the cadence is respected, and that every kind of
   failure keeps the last good copy. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, FILES } from '../tools/fetch-live.mjs';
import { validateGp, validateSpaceWeather, validateManifest, GROUP_BIT } from '../sky/schema.js';
import { parseKp, parseProtons, asObjects, isoTime } from '../sky/noaa.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'live');
const RESP = path.join(FIX, 'responses');
const META = JSON.parse(fs.readFileSync(path.join(FIX, 'recorded.json'), 'utf8'));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vantage-live-'));
const read = (dir, f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
const at = (h) => new Date(Date.parse(META.recordedAt) + h * 3600000).toISOString();

test('pipeline: recorded responses become a valid snapshot', async () => {
  const out = tmp();
  assert.equal(await run(['--fixture', RESP, '--out', out, '--now', META.recordedAt, '--quiet']), 0);
  const m = read(out, 'manifest.json');
  assert.deepEqual(validateManifest(m), []);
  const core = read(out, FILES.core), leo = read(out, FILES.leo), sw = read(out, FILES.spaceweather);
  assert.deepEqual(validateGp(core), []);
  assert.deepEqual(validateGp(leo), []);
  assert.deepEqual(validateSpaceWeather(sw), []);
  assert.equal(core.count, META.expect.core, 'core count');
  assert.equal(leo.count, META.expect.leo, 'leo count');
  // groups are derived as documented
  const has = (doc, bit) => doc.rows.filter((r) => r[13] & bit).length;
  assert.ok(has(core, GROUP_BIT.stations) >= 5, 'stations');
  assert.ok(has(core, GROUP_BIT.iridium) >= 60, 'iridium');
  assert.ok(has(core, GROUP_BIT.oneweb) >= 500, 'oneweb');
  assert.ok(has(leo, GROUP_BIT.starlink) >= 5000, 'starlink');
  for (const r of leo.rows) assert.ok(r[4] >= 11.25, 'leo part holds LEO only');
  assert.equal(sw.series.kp.latest[1], META.expect.kpLatest);
  assert.equal(m.parts.core.status, 'ok');
});

test('pipeline: parts are fetched on their cadence, not every run', async () => {
  const out = tmp();
  await run(['--fixture', RESP, '--out', out, '--now', at(0), '--quiet']);
  const first = read(out, 'manifest.json');
  // 2 hours later nothing is due
  assert.equal(await run(['--fixture', RESP, '--out', out, '--now', at(2), '--quiet']), 0);
  assert.deepEqual(read(out, 'manifest.json'), first);
  // 4 hours later core and space weather are due, leo is not
  await run(['--fixture', RESP, '--out', out, '--now', at(4), '--quiet']);
  const m = read(out, 'manifest.json');
  assert.equal(m.parts.core.fetchedAt, at(4));
  assert.equal(m.parts.spaceweather.fetchedAt, at(4));
  assert.equal(m.parts.leo.fetchedAt, at(0));
});

test('pipeline: a failed or invalid fetch keeps the last good copy and says why', async () => {
  const out = tmp();
  await run(['--fixture', RESP, '--out', out, '--now', at(0), '--quiet']);
  const goodCore = fs.readFileSync(path.join(out, FILES.core), 'utf8');
  const goodSw = fs.readFileSync(path.join(out, FILES.spaceweather), 'utf8');

  // CelesTrak answers "not updated" in plain text; NOAA returns garbage values
  const bad = tmp();
  for (const f of fs.readdirSync(RESP)) fs.copyFileSync(path.join(RESP, f), path.join(bad, f));
  const swap = (re, text) => {
    const f = fs.readdirSync(bad).find((x) => re.test(x));
    fs.rmSync(path.join(bad, f));
    fs.writeFileSync(path.join(bad, f.replace(/\.gz$/, '')), text);
  };
  swap(/group_active/, 'GP data has not updated since your last successful download of GROUP=active at 2026-12-20 10:00:00 UTC.');
  swap(/planetary_k_index/, JSON.stringify([['time_tag', 'Kp'], ['2026-12-20 00:00:00.000', '42']]));

  assert.equal(await run(['--fixture', bad, '--out', out, '--now', at(13), '--quiet', '--force']), 0);
  const m = read(out, 'manifest.json');
  assert.equal(m.parts.core.status, 'kept-previous');
  assert.match(m.parts.core.error, /not JSON/);
  assert.equal(m.parts.core.fetchedAt, at(0), 'fetch time of the copy actually served');
  assert.equal(m.parts.spaceweather.status, 'kept-previous');
  assert.equal(fs.readFileSync(path.join(out, FILES.core), 'utf8'), goodCore);
  assert.equal(fs.readFileSync(path.join(out, FILES.spaceweather), 'utf8'), goodSw);

  // the next good run recovers
  await run(['--fixture', RESP, '--out', out, '--now', at(17), '--quiet']);
  assert.equal(read(out, 'manifest.json').parts.core.status, 'ok');
});

test('pipeline: a first run with no network writes an honest empty manifest', async () => {
  const out = tmp();
  const code = await run(['--fixture', tmp(), '--out', out, '--now', at(0), '--quiet']);
  assert.equal(code, 0);
  const m = read(out, 'manifest.json');
  for (const k of ['core', 'leo', 'spaceweather']) {
    assert.equal(m.parts[k].status, 'missing');
    assert.ok(m.parts[k].error);
  }
});

test('NOAA parsers accept both layouts SWPC serves', () => {
  const rows = [['time_tag', 'Kp', 'a_running', 'station_count'], ['2026-12-20 00:00:00.000', '2.33', '9', '8'], ['2026-12-20 03:00:00.000', '4.00', '27', '8']];
  const objs = [{ time_tag: '2026-12-20T00:00:00', kp: 2.33 }, { time_tag: '2026-12-20T03:00:00', kp: 4 }];
  assert.deepEqual(parseKp(rows), parseKp(objs));
  assert.equal(parseKp(rows)[1][1], 4);
  assert.equal(isoTime('2026-12-20 03:00:00.000'), '2026-12-20T03:00:00.000Z');
  const p = parseProtons([
    { time_tag: '2026-12-20T00:00:00Z', satellite: 19, flux: 0.31, energy: '>=10 MeV' },
    { time_tag: '2026-12-20T00:00:00Z', satellite: 19, flux: 5.1, energy: '>=1 MeV' },
  ]);
  assert.deepEqual(p, [['2026-12-20T00:00:00.000Z', 0.31]]);
  assert.equal(asObjects('nope').length, 0);
});

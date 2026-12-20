/* Live sky models: passes, the Sun and shadow, space weather into the
   radiation model, search and snapshot status. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { satrecFromOmm, propagateAt } from '../sky/sgp4.js';
import { rowToOmm } from '../sky/schema.js';
import { findPasses, lookAngles, siteFrame } from '../sky/passes.js';
import { sunAt, inShadowCylinder, shadowOf } from '../sky/sun.js';
import { severityFromProtons, cutoffShiftFromKp, swStateFor, radiationReport, lShell, sScale, gScale, liveInputs } from '../sky/spaceweather.js';
import { searchObjects, snapshotStatus, primaryGroup } from '../sky/catalog.js';
import { GROUP_BIT } from '../sky/schema.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'live');
const ref = JSON.parse(fs.readFileSync(path.join(FIX, 'reference-positions.json'), 'utf8'));
const issRow = ref.objects.find((o) => o.row[0] === 25544).row;

test('passes: ISS over Wallops match a 1-second brute-force search with python-sgp4', () => {
  // expected: tools/make-reference.py's elements, python-sgp4 at 1 s steps, 10 degree mask
  const expected = [
    ['2026-12-21T07:48:21Z', 84.9, 403], ['2026-12-21T09:26:49Z', 15.2, 248], ['2026-12-21T12:43:13Z', 12.9, 195],
    ['2026-12-21T14:18:52Z', 59.0, 394], ['2026-12-21T15:57:02Z', 12.5, 180],
  ];
  const rec = satrecFromOmm(rowToOmm(issRow));
  const got = findPasses(rec, { name: 'Wallops', lat: 37.94, lon: -75.46 }, Date.parse('2026-12-20T22:00:00Z'), 24, { max: 10 });
  assert.equal(got.length, expected.length);
  got.forEach((p, i) => {
    const [aos, maxEl, dur] = expected[i];
    assert.ok(Math.abs(p.aos - Date.parse(aos)) <= 2000, `pass ${i} rises ${new Date(p.aos).toISOString()} vs ${aos}`);
    assert.ok(Math.abs(p.maxEl - maxEl) < 0.1, `pass ${i} peak ${p.maxEl} vs ${maxEl}`);
    assert.ok(Math.abs(p.durationSec - dur) <= 3, `pass ${i} lasts ${p.durationSec} vs ${dur}`);
  });
});

test('passes: a 51.6 degree orbit never rises 10 degrees over Svalbard', () => {
  const rec = satrecFromOmm(rowToOmm(issRow));
  assert.equal(findPasses(rec, { lat: 78.23, lon: 15.39 }, Date.parse('2026-12-20T22:00:00Z'), 24).length, 0);
});

test('look angles: straight overhead is 90 degrees', () => {
  const f = siteFrame({ lat: 0, lon: 0 });
  const a = lookAngles([7000, 0, 0], 0, f);
  assert.ok(Math.abs(a.el - 90) < 1e-6);
  assert.ok(Math.abs(a.range - (7000 - 6378.137)) < 1e-6);
});

test('Sun: declination near the December solstice, shadow on the night side only', () => {
  const s = sunAt(Date.parse('2026-12-21T12:00:00Z'));
  const dec = Math.asin(s.dir[2]) * 180 / Math.PI;
  assert.ok(Math.abs(dec + 23.43) < 0.1, `declination ${dec}`);
  const [x, y, z] = s.dir;
  assert.equal(inShadowCylinder(x * 7000, y * 7000, z * 7000, x, y, z), 0, 'day side lit');
  assert.equal(inShadowCylinder(-x * 7000, -y * 7000, -z * 7000, x, y, z), 1, 'night side shadowed');
  assert.equal(shadowOf([-x * 7000, -y * 7000, -z * 7000], s), 1, 'conical: umbra behind the Earth');
  assert.equal(shadowOf([x * 7000, y * 7000, z * 7000], s), 0, 'conical: sunlit in front');
});

test('space weather: NOAA scales and the mapping into the radiation model', () => {
  assert.equal(severityFromProtons(0.23), 0, 'background flux adds nothing');
  assert.equal(severityFromProtons(10), 0.25);
  assert.equal(severityFromProtons(1e4), 1);
  assert.equal(sScale(9.9), 0); assert.equal(sScale(10), 1); assert.equal(sScale(1500), 3);
  assert.equal(gScale(4.67), 0); assert.equal(gScale(5), 1); assert.equal(gScale(9), 5);
  assert.equal(cutoffShiftFromKp(1.33), 0); assert.equal(cutoffShiftFromKp(7), 4);
  // polar point, 550 km: a strong storm raises the model's flux index; quiet inputs do not
  const quiet = radiationReport(75, 0, 550, swStateFor({ protons: 0.23, kp: 1.33 }).sw);
  const storm = radiationReport(75, 0, 550, swStateFor({ protons: 1500, kp: 7 }).sw);
  assert.ok(quiet.spe === 0 && storm.spe > 50, `storm term ${storm.spe}`);
  assert.ok(storm.index > 10 * quiet.index);
  // Kp moves the edge equatorward: at 46 degrees magnetic latitude (37 N, 73 W) an S3 storm's
  // cutoff (53.5 degrees) leaves the point outside at Kp 1, and Kp 9 (6 degrees) brings it inside
  const lat = 37, lon = -73;
  const lo = radiationReport(lat, lon, 550, swStateFor({ protons: 1500, kp: 1 }).sw);
  const hi = radiationReport(lat, lon, 550, swStateFor({ protons: 1500, kp: 9 }).sw);
  assert.ok(hi.spe > lo.spe, `Kp raises the storm term at the edge: ${lo.spe} -> ${hi.spe}`);
  // equator at 550 km: L is the radius in Earth radii
  assert.ok(Math.abs(lShell(6371.2 + 550, 0) - (6921.2 / 6371.2)) < 1e-12);
  assert.equal(radiationReport(0, 0, 35786, swStateFor({ protons: 1, kp: 1 }).sw), null, 'no extrapolation to GEO');
  const inp = liveInputs({ series: { protons: { latest: ['2026-12-20T21:40:00.000Z', 0.23] }, kp: { latest: ['2026-12-20T18:00:00.000Z', 1.33] } } });
  assert.deepEqual(inp, { protons: 0.23, protonsAt: '2026-12-20T21:40:00.000Z', kp: 1.33, kpAt: '2026-12-20T18:00:00.000Z' });
});

test('catalog: search by NORAD ID, name and word, and the primary group', () => {
  const objs = [
    { norad: 25544, name: 'ISS (ZARYA)', intl: '1998-067A', group: 'stations' },
    { norad: 48274, name: 'CSS (TIANHE)', intl: '2021-035A', group: 'stations' },
    { norad: 44713, name: 'STARLINK-1007', intl: '2019-074A', group: 'starlink' },
  ];
  assert.equal(searchObjects(objs, '25544')[0].o.name, 'ISS (ZARYA)');
  assert.equal(searchObjects(objs, 'tianhe')[0].o.norad, 48274);
  assert.equal(searchObjects(objs, 'starlink')[0].o.norad, 44713);
  assert.equal(searchObjects(objs, 'zzz').length, 0);
  assert.equal(primaryGroup(GROUP_BIT.starlink | GROUP_BIT.leo), 'starlink');
  assert.equal(primaryGroup(GROUP_BIT.leo), 'leo');
  assert.equal(primaryGroup(GROUP_BIT.stations | GROUP_BIT.leo), 'stations');
});

test('catalog: snapshot status flags age and failed parts', () => {
  const m = JSON.parse(fs.readFileSync(path.join(FIX, 'snapshot', 'manifest.json'), 'utf8'));
  const t = Date.parse(m.parts.core.fetchedAt);
  assert.equal(snapshotStatus(m, t + 3600000).stale, false);
  assert.equal(snapshotStatus(m, t + 13 * 3600000).stale, true);
  const bad = structuredClone(m);
  bad.parts.spaceweather.status = 'kept-previous';
  assert.deepEqual(snapshotStatus(bad, t).failed, ['spaceweather']);
});

test('SGP4 in the worker path: every object in the snapshot fixture propagates near its epoch', () => {
  let n = 0, bad = 0;
  for (const f of ['gp-core.json', 'gp-leo.json']) {
    const doc = JSON.parse(fs.readFileSync(path.join(FIX, 'snapshot', f), 'utf8'));
    for (const row of doc.rows) {
      const rec = satrecFromOmm(rowToOmm(row));
      if (!rec || !propagateAt(rec, Date.parse(`${row[3]}Z`) + 3600000)) bad++;
      n++;
    }
  }
  assert.ok(n > 15000, `${n} objects`);
  assert.ok(bad / n < 0.001, `${bad} of ${n} fail to propagate`);
});

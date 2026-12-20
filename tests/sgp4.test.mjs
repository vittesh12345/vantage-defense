/* SGP4 against published references.

   1. Vallado's verification set (SGP4-VER.TLE and tcppver.out, from
      "Revisiting Spacetrack Report #3", AIAA 2006-6753): every vector the
      reference lists, for near-Earth and deep-space cases, in TEME.
   2. The site's own pipeline (OMM record -> SGP4 -> TEME -> Earth-fixed ->
      latitude, longitude, height) against an independent implementation,
      python-sgp4 2.24, recorded in tests/fixtures/live/reference-positions.json
      by tools/make-reference.py for objects in the committed snapshot. */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  twoline2satrec, sgp4, satrecFromOmm, propagateAt, gmstAt, geodeticOf, temeToEcef,
  estimatedErrorKm, elementAgeDays, epochMs, footprintHalfAngleDeg,
} from '../sky/sgp4.js';
import { rowToOmm } from '../sky/schema.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(DIR, 'fixtures');

/* Tolerances. The reference vectors are printed to 1e-8 km; satellite.js
   reproduces them to about 0.1 mm. The test allows 1 m and 1 mm/s. */
export const VALLADO_TOL_KM = 0.001;
export const VALLADO_TOL_KMS = 1e-6;

function loadVallado() {
  const tle = fs.readFileSync(path.join(FIX, 'sgp4', 'SGP4-VER.TLE'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
  const out = fs.readFileSync(path.join(FIX, 'sgp4', 'tcppver.out'), 'utf8').split('\n');
  const ref = new Map();
  let cur = null;
  for (const l of out) {
    const t = l.trim();
    if (!t) continue;
    if (/xx$/.test(t)) { cur = t.split(/\s+/)[0]; ref.set(cur, []); continue; }
    ref.get(cur).push(t.split(/\s+/).slice(0, 7).map(Number));
  }
  const cases = [];
  for (let i = 0; i < tle.length; i += 2) {
    cases.push({ l1: tle[i].slice(0, 69), l2: tle[i + 1].slice(0, 69), id: String(Number(tle[i].slice(2, 7))) });
  }
  return { cases, ref };
}

test('SGP4 matches every Vallado reference vector to 1 m and 1 mm/s', () => {
  const { cases, ref } = loadVallado();
  let n = 0, maxR = 0, maxV = 0, errorCases = 0;
  for (const c of cases) {
    const rows = ref.get(c.id);
    assert.ok(rows, `reference for ${c.id}`);
    const rec = twoline2satrec(c.l1, c.l2);
    for (const [ts, x, y, z, vx, vy, vz] of rows) {
      const pv = sgp4(rec, ts);
      if (!pv || !pv.position) { errorCases += 1; continue; }
      const dr = Math.hypot(pv.position.x - x, pv.position.y - y, pv.position.z - z);
      const dv = Math.hypot(pv.velocity.x - vx, pv.velocity.y - vy, pv.velocity.z - vz);
      maxR = Math.max(maxR, dr);
      maxV = Math.max(maxV, dv);
      n += 1;
    }
  }
  assert.ok(n >= 700, `compared ${n} vectors`);
  // 33334 is in the set to show an SGP4 error (a satellite that has decayed):
  // the reference lists its epoch only, and SGP4 must refuse to propagate it
  assert.ok(errorCases <= 1, `unexpected propagation errors: ${errorCases}`);
  assert.ok(maxR < VALLADO_TOL_KM, `max position difference ${(maxR * 1000).toFixed(4)} m`);
  assert.ok(maxV < VALLADO_TOL_KMS, `max velocity difference ${(maxV * 1e6).toFixed(4)} mm/s`);
});

test('OMM and TLE forms of the same element set agree', () => {
  // ISS element set from the Vallado file's style, written both ways
  const l1 = '1 25544U 98067A   08264.51782528 -.00002182  00000-0 -11606-4 0  2927';
  const l2 = '2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.72125391563537';
  const tle = twoline2satrec(l1, l2);
  const omm = satrecFromOmm({
    NORAD_CAT_ID: 25544, OBJECT_NAME: 'ISS (ZARYA)', EPOCH: '2008-09-20T12:25:40.104192',
    MEAN_MOTION: 15.72125391, ECCENTRICITY: 0.0006703, INCLINATION: 51.6416, RA_OF_ASC_NODE: 247.4627,
    ARG_OF_PERICENTER: 130.536, MEAN_ANOMALY: 325.0288, BSTAR: -0.11606e-4, MEAN_MOTION_DOT: -0.00002182, MEAN_MOTION_DDOT: 0,
  });
  assert.ok(omm);
  for (const m of [0, 90, 1440]) {
    const a = sgp4(tle, m).position, b = sgp4(omm, m).position;
    assert.ok(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) < 0.01, `t+${m} min`);
  }
});

test('the browser pipeline matches an independent SGP4 (python-sgp4) on the committed snapshot', () => {
  const f = path.join(FIX, 'live', 'reference-positions.json');
  const ref = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(ref.generator, 'python-sgp4');
  let n = 0, maxKm = 0, maxLatLon = 0;
  for (const o of ref.objects) {
    const rec = satrecFromOmm(rowToOmm(o.row));
    assert.ok(rec, `satrec for ${o.row[0]}`);
    for (const s of o.samples) {
      const ms = Date.parse(s.utc);
      const pv = propagateAt(rec, ms);
      assert.ok(pv, `propagates ${o.row[0]} at ${s.utc}`);
      const d = Math.hypot(pv.r[0] - s.teme[0], pv.r[1] - s.teme[1], pv.r[2] - s.teme[2]);
      maxKm = Math.max(maxKm, d);
      const g = geodeticOf(pv.r, gmstAt(ms));
      const dlon = Math.abs(((g.lon - s.lon + 540) % 360) - 180) * Math.cos(s.lat * Math.PI / 180);
      maxLatLon = Math.max(maxLatLon, Math.abs(g.lat - s.lat), dlon);
      n += 1;
    }
  }
  assert.ok(n >= 50, `compared ${n} samples`);
  // stated tolerance: 10 m in TEME position, 0.001 degrees (about 110 m) in latitude and longitude
  assert.ok(maxKm < 0.01, `max TEME difference ${(maxKm * 1000).toFixed(2)} m`);
  assert.ok(maxLatLon < 0.001, `max lat/lon difference ${maxLatLon.toExponential(2)} deg`);
});

test('element age, error estimate and footprint', () => {
  assert.equal(estimatedErrorKm(0), 1);
  assert.equal(estimatedErrorKm(2), 5);
  const rec = satrecFromOmm({
    NORAD_CAT_ID: 25544, OBJECT_NAME: 'ISS', EPOCH: '2026-12-20T00:00:00.000000', MEAN_MOTION: 15.5, ECCENTRICITY: 0.0005,
    INCLINATION: 51.6, RA_OF_ASC_NODE: 10, ARG_OF_PERICENTER: 20, MEAN_ANOMALY: 30, BSTAR: 1e-4, MEAN_MOTION_DOT: 1e-5, MEAN_MOTION_DDOT: 0,
  });
  const e = epochMs(rec);
  assert.ok(Math.abs(e - Date.UTC(2026, 11, 20)) < 1, 'epoch round trip');
  assert.ok(Math.abs(elementAgeDays(e, Date.UTC(2026, 11, 21, 12)) - 1.5) < 1e-9);
  // 550 km at 10 degrees minimum elevation: 80 - asin(6371 / 6921 * cos 10) = 14.97 degrees of arc
  const h = footprintHalfAngleDeg(550, 10);
  assert.ok(Math.abs(h - 14.9676) < 1e-3, `half angle ${h}`);
  // Earth-fixed and TEME have the same z, and the same radius
  const pv = propagateAt(rec, e + 600000);
  const ecef = temeToEcef(pv.r, gmstAt(e + 600000));
  assert.ok(Math.abs(Math.hypot(...ecef) - Math.hypot(...pv.r)) < 1e-9);
});

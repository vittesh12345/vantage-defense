/* Sandbox seeded from real orbits: 24 real satellites become the simulator's
   orbits; nothing else about the simulation changes, and runs stay
   reproducible. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { orbitsFromObjects } from '../sky/seed.js';
import { satrecFromOmm, propagateAt, gmstAt } from '../sky/sgp4.js';
import { rowToOmm } from '../sky/schema.js';
import { Simulation } from '../sim/engine.js';
import { presetConfig } from '../sim/scenarios.js';

const SNAP = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'live', 'snapshot');
const doc = JSON.parse(fs.readFileSync(path.join(SNAP, 'gp-core.json'), 'utf8'));
const objects = doc.rows.map((row) => ({ norad: row[0], name: row[1], mm: row[4], row }));
const EPOCH = Date.parse('2026-12-20T21:50:00Z');

for (const fam of ['iridium', 'oneweb']) {
  test(`seed: three planes of eight real ${fam} orbits`, () => {
    const o = orbitsFromObjects(objects, fam, EPOCH);
    assert.ok(o, 'found');
    assert.equal(o.length, 24);
    assert.equal(new Set(o.map((x) => x.norad)).size, 24, 'distinct satellites');
    const planes = [0, 1, 2].map((p) => o.slice(p * 8, p * 8 + 8));
    for (const pl of planes) {
      const r = pl.map((x) => x.raanDeg);
      assert.ok(Math.max(...r) - Math.min(...r) < 8 || Math.max(...r) - Math.min(...r) > 352, 'one plane shares a node');
    }
    const alt = o.reduce((a, x) => a + x.altKm, 0) / 24;
    if (fam === 'iridium') assert.ok(alt > 750 && alt < 800, `Iridium at ${alt} km`);
    else assert.ok(alt > 1150 && alt < 1250, `OneWeb at ${alt} km`);
    assert.deepEqual(orbitsFromObjects(objects, fam, EPOCH), o, 'deterministic');
  });
}

test('seed: the simulator puts each satellite where SGP4 does at the epoch, and close for an hour', () => {
  const orbits = orbitsFromObjects(objects, 'iridium', EPOCH);
  const sim = new Simulation({ ...presetConfig('quiet'), seed: 7, epochMs: EPOCH, orbits });
  const rec = new Map(objects.map((x) => [x.norad, x]));
  let worst0 = 0, worst60 = 0;
  const check = (t) => {
    let w = 0;
    for (const sat of sim.S.sats) {
      const s = propagateAt(satrecFromOmm(rowToOmm(rec.get(sat.orbitOf.norad).row)), EPOCH + t * 1000);
      // the simulator's ECI is TEME-aligned at its own GMST; compare in Earth-fixed
      const g = gmstAt(EPOCH + t * 1000), c = Math.cos(g), si = Math.sin(g);
      const ex = c * s.r[0] + si * s.r[1], ey = -si * s.r[0] + c * s.r[1];
      w = Math.max(w, Math.hypot(ex - sat.ecef[0], ey - sat.ecef[1], s.r[2] - sat.ecef[2]));
    }
    return w;
  };
  worst0 = check(0);
  while (sim.S.t < 3600) sim.step();
  worst60 = check(sim.S.t);
  // circular orbit from an eccentric one: tens of km at most (Iridium e ~ 0.0002)
  assert.ok(worst0 < 30, `at epoch: ${worst0.toFixed(1)} km`);
  assert.ok(worst60 < 150, `after one hour: ${worst60.toFixed(1)} km`);
  if (process.env.SEED_REPORT) console.log(`epoch ${worst0.toFixed(2)} km, 1 h ${worst60.toFixed(2)} km`);
});

test('seed: without orbits the default run is unchanged, and seeded runs reproduce', () => {
  const a = new Simulation({ ...presetConfig('quiet'), seed: 11 });
  const b = new Simulation({ ...presetConfig('quiet'), seed: 11, orbits: null });
  assert.deepEqual(a.S.sats.map((s) => s.ecef), b.S.sats.map((s) => s.ecef));
  assert.ok(Math.abs(a.S.sats[0].alt - 650) < 1, 'Walker shell at 650 km');
  const orbits = orbitsFromObjects(objects, 'oneweb', EPOCH);
  const x = new Simulation({ ...presetConfig('quiet'), seed: 11, epochMs: EPOCH, orbits });
  const y = new Simulation({ ...presetConfig('quiet'), seed: 11, epochMs: EPOCH, orbits });
  for (let i = 0; i < 120; i++) { x.step(); y.step(); }
  assert.deepEqual(x.S.sats.map((s) => [s.Tj, s.soc, s.ecef]), y.S.sats.map((s) => [s.Tj, s.soc, s.ecef]));
});

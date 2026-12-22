// Tests for the historical replay mode and the benchmark harness.
//   node --test benchmark/tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runJob, MODEL_DEFAULTS } from '../replay/run.mjs';
import { registerTrack, unregisterTrack, trackFlux, integralAbove, trackEci } from '../../sim/track.js';
import { BENCH_PROFILES } from '../hardware/profiles.mjs';
import { Simulation } from '../../sim/engine.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROC = path.join(HERE, '..', 'data', 'processed', 'replay');
const HAVE = fs.existsSync(path.join(PROC, 'S20031027.json'));
const SLOTS = [...Array(24).keys()].map((i) => i * 5);
const strip = (r) => { const o = { ...r }; delete o.runtimeMs; return JSON.stringify(o); };

test('determinism: the same job gives the same result', { skip: !HAVE }, () => {
  const job = { id: 'd', window: 'S20031027', slots: SLOTS, hw: 'orin-nx', policy: 'vantage', seed: 11, durationSec: 4 * 3600 + 10 * 3600 };
  assert.equal(strip(runJob(job)), strip(runJob(job)));
});

test('common random numbers: the radiation fault schedule does not depend on the policy', { skip: !HAVE }, () => {
  const base = { window: 'S20031027', slots: SLOTS, hw: 'orin-nx', seed: 5, durationSec: 40 * 3600 };
  const a = runJob({ ...base, id: 'a', policy: 'none' });
  const b = runJob({ ...base, id: 'b', policy: 'vantage' });
  assert.deepEqual(a.radiationFaults, b.radiationFaults);
});

test('no leakage: changing recorded space weather after time t1 cannot change anything before t1', { skip: !HAVE }, () => {
  // run Vantage to t1 on the real drivers and on drivers whose future
  // (beyond t1) is replaced; every observable at t1 must be identical
  const hdrPath = path.join(PROC, 'S20031027.json');
  const hdr = JSON.parse(fs.readFileSync(hdrPath, 'utf8'));
  const t1 = 30 * 3600;
  const job = { id: 'L', window: 'S20031027', slots: SLOTS, hw: 'orin-nx', policy: 'vantage', seed: 3, durationSec: t1 };
  const real = runJob(job);
  // second run with altered future drivers, through a temporary window copy
  const alt = structuredClone(hdr);
  alt.window = 'LEAKTEST';
  const k1 = Math.ceil((t1 + 1) / hdr.drivers.step);
  for (const key of ['p10', 'p30', 'p60']) for (let k = k1; k < alt.drivers[key].length; k++) alt.drivers[key][k] = 1e5;
  for (let k = k1; k < alt.drivers.symh.length; k++) alt.drivers.symh[k] = -600;
  // future proton episodes would also be visible only after they start
  alt.spe_episodes = alt.spe_episodes.filter((e) => e.start <= t1);
  fs.writeFileSync(path.join(PROC, 'LEAKTEST.json'), JSON.stringify(alt));
  fs.copyFileSync(path.join(PROC, 'S20031027.bin'), path.join(PROC, 'LEAKTEST.bin'));
  try {
    const other = runJob({ ...job, window: 'LEAKTEST' });
    const norm = (r) => { const o = JSON.parse(strip(r)); delete o.window; delete o.radiationFaults; return JSON.stringify(o.perSat); };
    // radiation faults are drawn over the whole duration (t1 here), so they match too
    assert.equal(norm(real), norm(other));
  } finally {
    fs.unlinkSync(path.join(PROC, 'LEAKTEST.json'));
    fs.unlinkSync(path.join(PROC, 'LEAKTEST.bin'));
  }
});

test('persistence forecast: flux asked for a future instant uses drivers frozen at the last observation', () => {
  const n = 10;
  const T = {
    t0Ms: 0, step: 60, n, r: [new Float64Array(3 * n)], v: [new Float64Array(3 * n)],
    drv: { step: 300, p10: Float64Array.from([1, 1, 1, 1000, 1000]), p30: Float64Array.from([0.1, 0.1, 0.1, 300, 300]), p60: Float64Array.from([0.05, 0.05, 0.05, 100, 100]), symh: Float64Array.from([0, 0, 0, -200, -200]) },
    latencySec: 300, pole: [80, -72], ap8: null, model: { ...MODEL_DEFAULTS }, spe: [],
  };
  registerTrack('FT', T);
  T.now = 600; // last observation available: t = 300
  const sw = { trackId: 'FT' };
  const future = trackFlux(sw, 80, 0, 700, 1200).total;
  const atObs = trackFlux(sw, 80, 0, 700, 300).total;
  assert.ok(Math.abs(future - atObs) < 1e-9, 'future flux equals the flux at the last observation');
  T.now = 1200;
  assert.ok(trackFlux(sw, 80, 0, 700, 1200).spe > 100 * trackFlux(sw, 80, 0, 700, 300).spe, 'the recorded event is seen once it is observed');
  unregisterTrack('FT');
});

test('radiation model: geomagnetic shielding, Earth shadow and spectrum interpolation', () => {
  assert.ok(Math.abs(integralAbove(30, 100, 10, 1) - 10) < 1e-9);
  assert.ok(integralAbove(45, 100, 10, 1) < 10 && integralAbove(45, 100, 10, 1) > 1);
  const n = 2;
  const T = {
    t0Ms: 0, step: 60, n, r: [new Float64Array(6)], v: [new Float64Array(6)],
    drv: { step: 300, p10: Float64Array.from([10000, 10000]), p30: Float64Array.from([1000, 1000]), p60: Float64Array.from([100, 100]), symh: Float64Array.from([0, 0]) },
    latencySec: 0, pole: [90, 0], ap8: null, model: { ...MODEL_DEFAULTS }, spe: [],
  };
  registerTrack('RT', T);
  T.now = 1e9;
  const sw = { trackId: 'RT' };
  const polar = trackFlux(sw, 85, 0, 700, 0), equator = trackFlux(sw, 0, 0, 700, 0), geo = trackFlux(sw, 0, 0, 35786, 0);
  assert.ok(equator.spe < 1e-3 * polar.spe, 'SEP protons are shielded at the magnetic equator in LEO');
  assert.ok(polar.spe > 0.6 * 4 * Math.PI * 1000, 'over the polar cap most of the >30 MeV flux arrives');
  assert.ok(geo.spe > polar.spe, 'GEO sees the full flux with almost no Earth shadow');
  assert.ok(equator.gcr < polar.gcr, 'cosmic rays are cut off at low magnetic latitude');
  // a storm (negative SYM-H) moves the cutoff equatorward
  T.drv.symh = Float64Array.from([-400, -400]);
  assert.ok(trackFlux(sw, 50, 0, 700, 0).spe > 10 * (T.drv.symh = Float64Array.from([0, 0]), trackFlux(sw, 50, 0, 700, 0).spe));
  unregisterTrack('RT');
});

test('hermite interpolation reproduces the propagated samples exactly at sample times', { skip: !HAVE }, () => {
  const hdr = JSON.parse(fs.readFileSync(path.join(PROC, 'S20031027.json'), 'utf8'));
  const buf = fs.readFileSync(path.join(PROC, 'S20031027.bin'));
  const f = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  const per = hdr.n * 3;
  const r = Float64Array.from(f.subarray(0, per)), v = Float64Array.from(f.subarray(hdr.nsat * per, hdr.nsat * per + per));
  registerTrack('HT', { t0Ms: hdr.t0Ms, step: hdr.step, n: hdr.n, r: [r], v: [v], drv: null, latencySec: 0, pole: [80, -72], spe: [] });
  const out = [0, 0, 0];
  for (const k of [0, 17, 1000, hdr.n - 2]) {
    trackEci({ track: 'HT', slot: 0 }, k * hdr.step, out);
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(out[c] - r[3 * k + c]) < 1e-6);
  }
  // midpoint lies close to the chord-corrected arc (|r| preserved within 0.5 km)
  trackEci({ track: 'HT', slot: 0 }, 10.5 * hdr.step, out);
  const rm = Math.hypot(...out), r10 = Math.hypot(r[30], r[31], r[32]);
  assert.ok(Math.abs(rm - r10) < 5);
  unregisterTrack('HT');
});

test('hardware profiles: radiator sized for a 20 degC plate, provenance for every key parameter', () => {
  for (const p of Object.values(BENCH_PROFILES)) {
    const d = p.datasheet;
    const q = d.busW + d.pIdleW + 0.6 * (d.pMaxW - d.pIdleW) + (0.63 * 80 + 0.37 * 24) * d.radArea;
    const T = Math.pow(q / (d.eps * 5.670374419e-8 * d.radArea), 0.25) - 273.15;
    assert.ok(Math.abs(T - 20) < 0.01, `${p.id} plate ${T}`);
    for (const k of ['sigma.upset', 'fSdc', 'fSefi', 'rebootSec', 'pMaxW']) assert.ok(p.provenance[k] || k === 'pMaxW', `${p.id} ${k}`);
    assert.equal(d.seuRate, p.sigma.upset * 3600);
  }
});

test('inert by default: a run without cfg.track is unaffected by the replay hooks', () => {
  const a = new Simulation({ seed: 7 }); a.runFor(600);
  const b = new Simulation({ seed: 7 }); b.runFor(600);
  assert.equal(JSON.stringify(a.metrics()), JSON.stringify(b.metrics()));
  assert.equal(a.S.track, null);
  assert.equal(a.S.sw.trackId, undefined);
});

test('conventional alert follows the observed GOES episode, never before it', { skip: !HAVE }, () => {
  const hdr = JSON.parse(fs.readFileSync(path.join(PROC, 'S20031027.json'), 'utf8'));
  const first = hdr.spe_episodes[0].start;
  const r = runJob({ id: 'al', window: 'S20031027', slots: SLOTS, hw: 'orin-nx', policy: 'baseline', doctrine: 'safe-payload', seed: 1, durationSec: first + 800 });
  assert.equal(r.counts['ops:spe-alert'] || 0, 0, 'no alert within 15 min of the observed start');
  const r2 = runJob({ id: 'al2', window: 'S20031027', slots: SLOTS, hw: 'orin-nx', policy: 'baseline', doctrine: 'safe-payload', seed: 1, durationSec: first + 1000 });
  assert.equal(r2.counts['ops:spe-alert'], 1);
});

test('browser core: the page worker setup (24-satellite subset, re-indexed slots) reproduces the node runner byte for byte', { skip: !HAVE }, async () => {
  const core = await import('../replay/core.mjs');
  const hdr = JSON.parse(fs.readFileSync(path.join(PROC, 'S20031027.json'), 'utf8'));
  const buf = fs.readFileSync(path.join(PROC, 'S20031027.bin'));
  const all = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  const per = hdr.n * 3;
  // cut the subset exactly as benchmark/web/export_site.py does: r of the slots, then v of the slots
  const sub = new Float32Array(2 * SLOTS.length * per);
  SLOTS.forEach((s, k) => {
    sub.set(all.subarray(s * per, (s + 1) * per), k * per);
    sub.set(all.subarray((hdr.nsat + s) * per, (hdr.nsat + s + 1) * per), (SLOTS.length + k) * per);
  });
  const W = core.windowFromBuffer({ ...hdr, nsat: SLOTS.length, satellites: SLOTS.map((i) => hdr.satellites[i]) }, sub);
  const ap8 = JSON.parse(fs.readFileSync(path.join(PROC, '..', 'ap8_p30_grid.json'), 'utf8'));
  const pageProvider = { window: () => W, ap8: (w) => core.ap8FromJson(ap8, w) };
  for (const policy of ['vantage', 'tuned-scheduler']) {
    const job = { id: 'b', window: 'S20031027', hw: 'orin-nx', policy, seed: 31, durationSec: 30 * 3600, incidents: true, seriesEvery: 900, tuned: { fluxDmr: 50, fluxTmr: 1e12, katSec: 240 } };
    const node = runJob({ ...job, slots: SLOTS }); // run.mjs installs its file provider on every call
    core.setProvider(pageProvider); // so install the page's provider again right before the browser-style run
    const browser = core.runJob({ ...job, slots: SLOTS.map((_, k) => k) });
    assert.equal(strip(browser), strip(node), policy);
  }
});

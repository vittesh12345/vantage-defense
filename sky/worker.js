/* Propagation worker. MODEL (SGP4 on live elements).

   Holds an SGP4 record per object and answers:
     add     rows (vantage.gp/1)            -> added { n, failed }
     frame   ms                              -> frame { ms, pos, vel, flags }
               pos, vel: Float32Array, TEME km and km/s, 3 per object
               flags: Uint8Array, bit 0 valid, bit 1 in the Earth's shadow
     track   idx, fromMs, toMs, n            -> track { teme, ecef } Float32Arrays
     passes  idx, sites, fromMs, hours       -> passes { list per site }
   Buffers sent back with a frame request are reused, so steady state
   allocates nothing. */

import { satrecFromOmm, propagateAt, gmstAt, temeToEcef } from './sgp4.js';
import { sunAt, inShadowCylinder } from './sun.js';
import { findPasses } from './passes.js';
import { rowToOmm } from './schema.js';

const recs = [];
let spare = null;

function frame(ms) {
  const n = recs.length;
  let pos, vel, flags;
  if (spare && spare.pos.length === n * 3) ({ pos, vel, flags } = spare);
  else { pos = new Float32Array(n * 3); vel = new Float32Array(n * 3); flags = new Uint8Array(n); }
  spare = null;
  const sun = sunAt(ms).dir;
  const r = [0, 0, 0], v = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const rec = recs[i];
    const pv = rec ? propagateAt(rec, ms, r, v) : null;
    const k = i * 3;
    if (!pv || !Number.isFinite(r[0])) { flags[i] = 0; pos[k] = pos[k + 1] = pos[k + 2] = 0; continue; }
    pos[k] = r[0]; pos[k + 1] = r[1]; pos[k + 2] = r[2];
    vel[k] = v[0]; vel[k + 1] = v[1]; vel[k + 2] = v[2];
    flags[i] = 1 | (inShadowCylinder(r[0], r[1], r[2], sun[0], sun[1], sun[2]) << 1);
  }
  return { pos, vel, flags };
}

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'add') {
    const failed = [];
    for (const row of m.rows) {
      const rec = satrecFromOmm(rowToOmm(row));
      if (!rec) failed.push(recs.length);
      recs.push(rec);
    }
    self.postMessage({ type: 'added', n: recs.length, failed });
  } else if (m.type === 'frame') {
    if (m.spare) spare = m.spare;
    const t0 = performance.now();
    const f = frame(m.ms);
    self.postMessage({ type: 'frame', ms: m.ms, seq: m.seq, ...f, costMs: performance.now() - t0 }, [f.pos.buffer, f.vel.buffer, f.flags.buffer]);
  } else if (m.type === 'track') {
    const rec = recs[m.idx];
    const n = m.n;
    const teme = new Float32Array(n * 3), ecef = new Float32Array(n * 3), ok = new Uint8Array(n);
    const r = [0, 0, 0], v = [0, 0, 0], e3 = [0, 0, 0];
    for (let i = 0; i < n && rec; i++) {
      const ms = m.fromMs + (m.toMs - m.fromMs) * (i / (n - 1));
      if (!propagateAt(rec, ms, r, v)) continue;
      teme.set(r, i * 3);
      temeToEcef(r, gmstAt(ms), e3);
      ecef.set(e3, i * 3);
      ok[i] = 1;
    }
    self.postMessage({ type: 'track', reqId: m.reqId, idx: m.idx, fromMs: m.fromMs, toMs: m.toMs, splitMs: m.splitMs, teme, ecef, ok }, [teme.buffer, ecef.buffer, ok.buffer]);
  } else if (m.type === 'passes') {
    const rec = recs[m.idx];
    const list = rec ? m.sites.map((s) => findPasses(rec, s, m.fromMs, m.hours, { max: 3 })) : [];
    self.postMessage({ type: 'passes', reqId: m.reqId, idx: m.idx, fromMs: m.fromMs, list });
  }
};

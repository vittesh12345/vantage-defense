/* Sandbox seed from real orbits.

   Picks 24 real satellites of one constellation from the live snapshot, three
   orbital planes of eight, and turns each one's SGP4 state at the epoch into
   the circular orbit the simulator flies (altitude from the mean motion,
   inclination, ascending node and argument of latitude from the position and
   velocity). The simulator then flies those orbits with its own two-body
   model plus J2 node drift (sim/orbit.js), so positions stay close to the real
   satellites for the length of a scenario and slowly part from them after.

   Only the orbits are real. Everything aboard (processors, workloads, heat,
   power, faults) is still the simulation, and the sandbox says so. Same
   snapshot, same family, same seed: the same run. */

import { satrecFromOmm, propagateAt } from './sgp4.js';
import { rowToOmm } from './schema.js';

const MU = 398600.4418;
const R_EARTH = 6378.137; // the simulator's Earth radius (sim/constants.js)
const DEG = 180 / Math.PI;

export const SEED_FAMILIES = Object.freeze({
  iridium: { label: 'Iridium', match: /^IRIDIUM\b/, note: 'Iridium NEXT, about 780 km, near-polar' },
  oneweb: { label: 'OneWeb', match: /^ONEWEB-/, note: 'OneWeb, about 1,200 km, near-polar' },
});

/* Circular elements of one object at epochMs, from its SGP4 state. */
export function circularFromState(r, v, meanMotionRevDay) {
  const hx = r[1] * v[2] - r[2] * v[1];
  const hy = r[2] * v[0] - r[0] * v[2];
  const hz = r[0] * v[1] - r[1] * v[0];
  const h = Math.hypot(hx, hy, hz);
  const inc = Math.acos(hz / h);
  const nx = -hy, ny = hx; // node vector: z cross h
  const nn = Math.hypot(nx, ny) || 1;
  let raan = Math.atan2(ny, nx);
  if (raan < 0) raan += 2 * Math.PI;
  const rr = Math.hypot(r[0], r[1], r[2]);
  let u = Math.acos(Math.max(-1, Math.min(1, (nx * r[0] + ny * r[1]) / (nn * rr))));
  if (r[2] < 0) u = 2 * Math.PI - u;
  const n = (meanMotionRevDay * 2 * Math.PI) / 86400;
  const a = Math.cbrt(MU / (n * n));
  return { altKm: a - R_EARTH, incDeg: inc * DEG, raanDeg: raan * DEG, argLatDeg: u * DEG };
}

/* 24 orbits (3 planes of 8) from one family, at epochMs. Returns null when the
   snapshot does not hold three planes of at least eight of that family. */
export function orbitsFromObjects(objects, family, epochMs, { planes = 3, perPlane = 8, planeTolDeg = 4 } = {}) {
  const fam = SEED_FAMILIES[family];
  if (!fam) throw new Error(`unknown family ${family}`);
  const cand = [];
  for (const o of objects) {
    if (!fam.match.test(o.name)) continue;
    const rec = satrecFromOmm(rowToOmm(o.row));
    const s = propagateAt(rec, epochMs);
    if (!s) continue;
    const c = circularFromState(s.r, s.v, o.mm);
    cand.push({ ...c, name: o.name, norad: o.norad, mm: o.mm });
  }
  if (cand.length < planes * perPlane) return null;
  // operational shell only: within 30 km of the family's median altitude
  const alts = cand.map((c) => c.altKm).sort((x, y) => x - y);
  const med = alts[Math.floor(alts.length / 2)];
  const shell = cand.filter((c) => Math.abs(c.altKm - med) < 30);
  // planes: runs of ascending node within planeTolDeg of each other
  shell.sort((x, y) => x.raanDeg - y.raanDeg || x.norad - y.norad);
  const groups = [];
  for (const c of shell) {
    const g = groups[groups.length - 1];
    if (g && c.raanDeg - g[g.length - 1].raanDeg <= planeTolDeg) g.push(c);
    else groups.push([c]);
  }
  // the first and last runs can be one plane split at 0/360 degrees
  if (groups.length > 1) {
    const first = groups[0], last = groups[groups.length - 1];
    if (first[0].raanDeg + 360 - last[last.length - 1].raanDeg <= planeTolDeg) { groups[0] = last.concat(first); groups.pop(); }
  }
  const full = groups.filter((g) => g.length >= perPlane);
  if (full.length < planes) return null;
  const pick = [];
  for (let k = 0; k < planes; k++) pick.push(full[Math.floor((k * full.length) / planes)]);
  const out = [];
  for (const g of pick) {
    const byU = g.slice().sort((x, y) => x.argLatDeg - y.argLatDeg || x.norad - y.norad);
    const step = byU.length / perPlane;
    for (let s = 0; s < perPlane; s++) {
      const c = byU[Math.floor(s * step)];
      out.push({ altKm: c.altKm, incDeg: c.incDeg, raanDeg: c.raanDeg, argLatDeg: c.argLatDeg, name: c.name, norad: c.norad });
    }
  }
  return out;
}

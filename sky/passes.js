/* Passes over ground sites. MODEL (SGP4 on live elements).

   A pass is an interval in which the satellite is above a minimum elevation
   (10 degrees by default) at a site. Search: SGP4 every 30 seconds, each
   crossing refined by bisection to the second; maximum elevation by golden
   section inside the pass. A pass shorter than the step can be missed; at 30 s
   that only happens for grazing passes that barely clear the mask. */

import { propagateAt, gmstAt } from './sgp4.js';

const DEG = Math.PI / 180;
const A = 6378.137, F = 1 / 298.257223563, E2 = F * (2 - F);

/* Earth-fixed position (km) and local up of a geodetic site. */
export function siteFrame(site) {
  const la = site.lat * DEG, lo = site.lon * DEG, h = (site.altKm || 0);
  const n = A / Math.sqrt(1 - E2 * Math.sin(la) ** 2);
  const p = [(n + h) * Math.cos(la) * Math.cos(lo), (n + h) * Math.cos(la) * Math.sin(lo), (n * (1 - E2) + h) * Math.sin(la)];
  const up = [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
  const east = [-Math.sin(lo), Math.cos(lo), 0];
  const north = [-Math.sin(la) * Math.cos(lo), -Math.sin(la) * Math.sin(lo), Math.cos(la)];
  return { p, up, east, north };
}

/* Look angles (degrees, km) of a TEME position from a site at a GMST. */
export function lookAngles(r, gmst, frame) {
  const c = Math.cos(gmst), s = Math.sin(gmst);
  const x = c * r[0] + s * r[1], y = -s * r[0] + c * r[1], z = r[2];
  const dx = x - frame.p[0], dy = y - frame.p[1], dz = z - frame.p[2];
  const range = Math.hypot(dx, dy, dz);
  const u = (dx * frame.up[0] + dy * frame.up[1] + dz * frame.up[2]) / range;
  const e = dx * frame.east[0] + dy * frame.east[1] + dz * frame.east[2];
  const n = dx * frame.north[0] + dy * frame.north[1] + dz * frame.north[2];
  let az = Math.atan2(e, n) / DEG;
  if (az < 0) az += 360;
  return { el: Math.asin(Math.max(-1, Math.min(1, u))) / DEG, az, range };
}

function elevationAt(rec, ms, frame, r) {
  const pv = propagateAt(rec, ms, r);
  if (!pv) return null;
  return lookAngles(pv.r, gmstAt(ms), frame);
}

/* Next passes of one satellite over one site, from fromMs for hours. */
export function findPasses(rec, site, fromMs, hours = 24, { minEl = 10, stepSec = 30, max = 6 } = {}) {
  const frame = siteFrame(site);
  const r = [0, 0, 0];
  const out = [];
  const end = fromMs + hours * 3600000;
  const el = (ms) => { const a = elevationAt(rec, ms, frame, r); return a ? a.el - minEl : null; };
  const cross = (a, b, rising) => {
    for (let i = 0; i < 20 && b - a > 1000; i++) {
      const m = (a + b) / 2;
      const v = el(m);
      if (v == null) return m;
      if ((v > 0) === rising) b = m; else a = m;
    }
    return (a + b) / 2;
  };
  let prevMs = fromMs;
  let prev = el(fromMs);
  if (prev == null) return out;
  let aos = prev > 0 ? fromMs : null;
  for (let t = fromMs + stepSec * 1000; t <= end && out.length < max; t += stepSec * 1000) {
    const v = el(t);
    if (v == null) break;
    if (prev <= 0 && v > 0) aos = cross(prevMs, t, true);
    if (prev > 0 && v <= 0 && aos != null) {
      const los = cross(prevMs, t, false);
      out.push(describe(rec, frame, aos, los, aos === fromMs));
      aos = null;
    }
    prev = v; prevMs = t;
  }
  if (aos != null && out.length < max) out.push(describe(rec, frame, aos, null, aos === fromMs));
  return out;
}

function describe(rec, frame, aos, los, inProgress) {
  const r = [0, 0, 0];
  const end = los ?? aos + 20 * 60000;
  // golden section for maximum elevation
  let a = aos, b = end;
  const g = 0.381966;
  const f = (ms) => { const x = elevationAt(rec, ms, frame, r); return x ? x.el : -90; };
  let c = a + g * (b - a), d = b - g * (b - a), fc = f(c), fd = f(d);
  for (let i = 0; i < 30 && b - a > 1000; i++) {
    if (fc > fd) { b = d; d = c; fd = fc; c = a + g * (b - a); fc = f(c); }
    else { a = c; c = d; fc = fd; d = b - g * (b - a); fd = f(d); }
  }
  const tMax = (a + b) / 2;
  const top = elevationAt(rec, tMax, frame, r);
  const start = elevationAt(rec, aos, frame, r);
  return {
    aos, los, tMax, maxEl: top ? top.el : null, azAos: start ? start.az : null,
    durationSec: los ? (los - aos) / 1000 : null, inProgress,
  };
}

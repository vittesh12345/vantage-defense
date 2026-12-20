/* SGP4 for real element sets. MODEL (fed by live data).

   A thin layer over satellite.js 7.2.0 (vendored, MIT): OMM element sets to
   SGP4 records, propagation to TEME, TEME to Earth-fixed by Greenwich mean
   sidereal time, and WGS-84 geodetic coordinates. Plus the honest part: how
   old an element set is, and the position error that age implies.

   Runs unchanged in the browser, in a Web Worker and in Node. Units: km, km/s,
   radians inside, degrees at the edges. */

import { json2satrec, twoline2satrec } from './vendor/satellite.js/io.js';
import { sgp4, gstime } from './vendor/satellite.js/propagation.js';
import { eciToGeodetic, eciToEcf } from './vendor/satellite.js/transforms.js';

export const SATELLITE_JS_VERSION = '7.2.0';
export { twoline2satrec, json2satrec, sgp4 };

const DEG = Math.PI / 180;

/* An OMM record (CelesTrak JSON field names) to an SGP4 record. Returns null
   when the elements cannot initialise SGP4 (satrec.error set). */
export function satrecFromOmm(omm) {
  try {
    const rec = json2satrec(omm);
    return rec && !rec.error ? rec : null;
  } catch {
    return null;
  }
}

/* Julian date of a UTC instant in milliseconds (UTC is used for UT1, as
   SGP4 practice does; the difference is under a second). */
export function jdOf(ms) { return ms / 86400000 + 2440587.5; }

/* Greenwich mean sidereal time (radians) at a UTC instant. */
export function gmstAt(ms) { return gstime(jdOf(ms)); }

/* Minutes since the element epoch. */
export function minutesSinceEpoch(rec, ms) {
  return (jdOf(ms) - rec.jdsatepoch) * 1440;
}

/* TEME position and velocity at a UTC instant, or null when SGP4 reports an
   error (decayed, eccentricity out of range). out arrays are reused. */
export function propagateAt(rec, ms, r = [0, 0, 0], v = [0, 0, 0]) {
  let pv;
  try { pv = sgp4(rec, (jdOf(ms) - rec.jdsatepoch) * 1440); } catch { return null; }
  if (!pv || !pv.position || rec.error) return null;
  r[0] = pv.position.x; r[1] = pv.position.y; r[2] = pv.position.z;
  v[0] = pv.velocity.x; v[1] = pv.velocity.y; v[2] = pv.velocity.z;
  return { r, v };
}

/* TEME to Earth-fixed (pseudo Earth-fixed: polar motion ignored, a few metres). */
export function temeToEcef(r, gmst, out = [0, 0, 0]) {
  const c = Math.cos(gmst), s = Math.sin(gmst);
  out[0] = c * r[0] + s * r[1];
  out[1] = -s * r[0] + c * r[1];
  out[2] = r[2];
  return out;
}

/* WGS-84 geodetic latitude, longitude (degrees) and height (km) of a TEME
   position. */
export function geodeticOf(r, gmst) {
  const g = eciToGeodetic({ x: r[0], y: r[1], z: r[2] }, gmst);
  let lon = g.longitude / DEG;
  lon = ((lon + 540) % 360) - 180;
  return { lat: g.latitude / DEG, lon, alt: g.height };
}

export function ecefOf(r, gmst) {
  const e = eciToEcf({ x: r[0], y: r[1], z: r[2] }, gmst);
  return [e.x, e.y, e.z];
}

/* Element set epoch as UTC milliseconds. */
export function epochMs(rec) {
  return (rec.jdsatepoch - 2440587.5) * 86400000;
}

/* --- Age and accuracy -----------------------------------------------------

   SGP4 is a mean-element theory fitted to tracking. For low Earth orbit the
   error is of the order of a kilometre at epoch and grows by roughly one to
   three kilometres a day, more for low perigees, high drag and after a
   manoeuvre (Vallado et al. 2006; Vallado and Crawford 2008). The figure below
   is that order of magnitude, stated as an estimate, never as a bound. */
export const ACCURACY = Object.freeze({
  atEpochKm: 1,
  growthKmPerDay: 2,
  staleDays: 3,        // an element set older than this is flagged stale
  snapshotStaleHours: 12, // a snapshot older than this raises a banner
  basis: 'Order-of-magnitude estimate for SGP4 in low Earth orbit: about 1 km at epoch, growing about 1 to 3 km per day of element age (Vallado et al., AIAA 2006-6753).',
});

export function elementAgeDays(epoch, nowMs) { return (nowMs - epoch) / 86400000; }

export function estimatedErrorKm(ageDays) {
  return ACCURACY.atEpochKm + ACCURACY.growthKmPerDay * Math.abs(ageDays);
}

export function isStale(ageDays) { return Math.abs(ageDays) > ACCURACY.staleDays; }

/* Orbital period (minutes) from mean motion in revolutions per day. */
export function periodMin(meanMotionRevDay) { return 1440 / meanMotionRevDay; }

/* Coverage footprint: the Earth-central half-angle (degrees) of the circle in
   which the satellite is above a minimum elevation, for a spherical Earth. */
export function footprintHalfAngleDeg(altKm, minElevDeg = 10, rE = 6371) {
  const e = minElevDeg * DEG;
  const eta = Math.asin((rE / (rE + altKm)) * Math.cos(e));
  return (Math.PI / 2 - e - eta) / DEG;
}

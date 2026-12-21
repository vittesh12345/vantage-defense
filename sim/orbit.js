/* Orbital geometry. SIMULATED PHYSICS.

   Circular Keplerian orbits with the J2 secular drift of the ascending node,
   a rotating spherical Earth, a low-precision solar ephemeris, a cylindrical
   eclipse model, crosslink line of sight, and ground-station elevation. This
   is the fidelity class of a mission-design tool, not of an operational
   propagator (no drag, no SGP4), which is the right class for a one-orbit
   reliability scenario: every quantity that drives the scenario (where a
   satellite is, whether it is sunlit, who it can talk to) is computed, never
   scripted. Units: km, seconds, radians. */

import { trackEci } from './track.js';
import { MU, R_EARTH, J2, OMEGA_EARTH, DEG, TAU, LINK_GRAZE_KM,
  GEOMAG_POLE_LAT, GEOMAG_POLE_LON } from './constants.js';

export function meanMotion(a) { return Math.sqrt(MU / (a * a * a)); }
export function periodSec(a) { return TAU / meanMotion(a); }

/* Element set for a circular orbit. argLat is the argument of latitude at the
   scenario epoch (t = 0). */
export function circularElements(altKm, incDeg, raanDeg, argLatDeg) {
  const a = R_EARTH + altKm;
  const n = meanMotion(a);
  const inc = incDeg * DEG;
  const raanDot = -1.5 * J2 * (R_EARTH / a) * (R_EARTH / a) * n * Math.cos(inc);
  return { a, inc, raan0: raanDeg * DEG, u0: argLatDeg * DEG, n, raanDot };
}

/* ECI position (km) at t seconds after epoch. */
export function eciAt(el, t, out) {
  out = out || [0, 0, 0];
  if (el.track != null) return trackEci(el, t, out); // historical replay only
  const u = el.u0 + el.n * t;
  const raan = el.raan0 + el.raanDot * t;
  const cu = Math.cos(u), su = Math.sin(u);
  const cO = Math.cos(raan), sO = Math.sin(raan);
  const ci = Math.cos(el.inc), si = Math.sin(el.inc);
  out[0] = el.a * (cu * cO - su * ci * sO);
  out[1] = el.a * (cu * sO + su * ci * cO);
  out[2] = el.a * (su * si);
  return out;
}

/* Greenwich mean sidereal time at a UTC instant (ms), radians. */
export function gmstAt(ms) {
  const d = (ms - Date.UTC(2000, 0, 1, 12)) / 86400000;
  let g = (280.46061837 + 360.98564736629 * d) % 360;
  if (g < 0) g += 360;
  return g * DEG;
}

/* Earth rotation angle at sim time t, given the epoch's GMST. */
export function earthAngle(gmst0, t) { return gmst0 + OMEGA_EARTH * t; }

/* ECI -> ECEF by the Earth rotation angle. */
export function eciToEcef(r, theta, out) {
  out = out || [0, 0, 0];
  const c = Math.cos(theta), s = Math.sin(theta);
  const x = r[0], y = r[1];
  out[0] = c * x + s * y;
  out[1] = -s * x + c * y;
  out[2] = r[2];
  return out;
}

/* Spherical-Earth latitude / longitude / altitude, degrees and km. */
export function geodetic(ecef) {
  const r = Math.hypot(ecef[0], ecef[1], ecef[2]);
  return {
    lat: Math.asin(ecef[2] / r) / DEG,
    lon: Math.atan2(ecef[1], ecef[0]) / DEG,
    alt: r - R_EARTH,
  };
}

const POLE = (() => {
  const la = GEOMAG_POLE_LAT * DEG, lo = GEOMAG_POLE_LON * DEG;
  return [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
})();

/* Geomagnetic latitude (degrees) of an Earth-fixed position, centred dipole. */
export function geomagLat(ecef) {
  const r = Math.hypot(ecef[0], ecef[1], ecef[2]);
  const d = (ecef[0] * POLE[0] + ecef[1] * POLE[1] + ecef[2] * POLE[2]) / r;
  return Math.asin(Math.max(-1, Math.min(1, d))) / DEG;
}

/* Geomagnetic latitude from geographic lat/lon in degrees (for map overlays). */
export function geomagLatFromLatLon(latDeg, lonDeg) {
  const la = latDeg * DEG, lo = lonDeg * DEG;
  const d = Math.cos(la) * Math.cos(lo) * POLE[0] + Math.cos(la) * Math.sin(lo) * POLE[1] + Math.sin(la) * POLE[2];
  return Math.asin(Math.max(-1, Math.min(1, d))) / DEG;
}

/* Low-precision solar direction in ECI (unit vector) at a UTC instant. */
export function sunEci(ms) {
  const d = (ms - Date.UTC(2000, 0, 1, 12)) / 86400000;
  const g = (357.529 + 0.98560028 * d) * DEG;
  const q = (280.459 + 0.98564736 * d) * DEG;
  const L = q + (1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * DEG;
  const e = (23.439 - 0.00000036 * d) * DEG;
  return [Math.cos(L), Math.cos(e) * Math.sin(L), Math.sin(e) * Math.sin(L)];
}

/* Cylindrical shadow: in eclipse when behind the terminator plane and inside
   the Earth's shadow tube. */
export function isSunlit(r, sun) {
  const d = r[0] * sun[0] + r[1] * sun[1] + r[2] * sun[2];
  if (d > 0) return true;
  const px = r[0] - sun[0] * d, py = r[1] - sun[1] * d, pz = r[2] - sun[2] * d;
  return Math.hypot(px, py, pz) > R_EARTH;
}

/* Crosslink line of sight: the segment between two satellites must clear the
   Earth by LINK_GRAZE_KM. Returns the range in km, or 0 when blocked. */
export function crosslinkRange(r1, r2) {
  const dx = r2[0] - r1[0], dy = r2[1] - r1[1], dz = r2[2] - r1[2];
  const L2 = dx * dx + dy * dy + dz * dz;
  const L = Math.sqrt(L2);
  // closest approach of the segment to the Earth's centre
  let s = -(r1[0] * dx + r1[1] * dy + r1[2] * dz) / L2;
  s = Math.max(0, Math.min(1, s));
  const cx = r1[0] + dx * s, cy = r1[1] + dy * s, cz = r1[2] + dz * s;
  if (Math.hypot(cx, cy, cz) < R_EARTH + LINK_GRAZE_KM) return 0;
  return L;
}

/* Elevation (degrees) of a satellite seen from a ground site. */
export function elevationDeg(satEcef, site) {
  const la = site.lat * DEG, lo = site.lon * DEG;
  const up = [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
  const g = [R_EARTH * up[0], R_EARTH * up[1], R_EARTH * up[2]];
  const rx = satEcef[0] - g[0], ry = satEcef[1] - g[1], rz = satEcef[2] - g[2];
  const rn = Math.hypot(rx, ry, rz);
  return Math.asin((rx * up[0] + ry * up[1] + rz * up[2]) / rn) / DEG;
}

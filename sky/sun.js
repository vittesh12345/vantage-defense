/* The Sun and the Earth's shadow. MODEL.

   Sun position: Vallado's low-precision solar ephemeris (satellite.js sunPos,
   about 0.01 degrees, valid 1950 to 2050), in the equatorial frame SGP4's TEME
   output is close to (the frames differ by precession and nutation, a few
   hundredths of a degree today, far below what a shadow boundary needs).

   Shadow: for every object, the cylindrical test the engine also uses (fast
   enough for thousands per frame); for the selected object, the conical
   umbra and penumbra fraction from satellite.js shadowFraction. */

import { sunPos } from './vendor/satellite.js/sun.js';
import { shadowFraction } from './vendor/satellite.js/shadow.js';
import { jdOf } from './sgp4.js';

const R_EARTH = 6378.137;

/* Unit vector to the Sun and the distance in AU. */
export function sunAt(ms) {
  const s = sunPos(jdOf(ms)).rsun;
  const d = Math.hypot(s.x, s.y, s.z);
  return { dir: [s.x / d, s.y / d, s.z / d], au: d, rsun: s };
}

/* 1 when the point is inside the Earth's shadow cylinder, else 0. */
export function inShadowCylinder(x, y, z, sx, sy, sz) {
  const d = x * sx + y * sy + z * sz;
  if (d > 0) return 0;
  const px = x - sx * d, py = y - sy * d, pz = z - sz * d;
  return px * px + py * py + pz * pz < R_EARTH * R_EARTH ? 1 : 0;
}

/* Fraction of the solar disc hidden (0 sunlit, 1 umbra), conical model. */
export function shadowOf(r, sun) {
  return shadowFraction(sun.rsun, { x: r[0], y: r[1], z: r[2] });
}

/* Sub-solar point (degrees) at a UTC instant, given GMST. */
export function subSolar(sun, gmst) {
  const [x, y, z] = sun.dir;
  const lat = Math.asin(z) * 180 / Math.PI;
  let lon = (Math.atan2(y, x) - gmst) * 180 / Math.PI;
  lon = ((lon + 540) % 360) - 180;
  return { lat, lon };
}

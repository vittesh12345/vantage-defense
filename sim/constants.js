/* Physical constants (SI unless the name says otherwise). These are real
   constants; the hardware numbers live in hardware.js and are illustrative. */

export const MU = 398600.4418;          // km^3/s^2, Earth gravitational parameter
export const R_EARTH = 6378.137;        // km, equatorial radius
export const J2 = 1.08262668e-3;        // Earth oblateness
export const OMEGA_EARTH = 7.2921159e-5; // rad/s, sidereal rotation rate
export const SIGMA_SB = 5.670374419e-8; // W/m^2/K^4, Stefan-Boltzmann
export const K_BOLTZ_EV = 8.617333e-5;  // eV/K, Boltzmann constant
export const KELVIN = 273.15;

export const TAU = Math.PI * 2;
export const DEG = Math.PI / 180;

/* Atmosphere margin for a crosslink: a line of sight must clear the surface by
   this much, or refraction and absorption make the link unusable. */
export const LINK_GRAZE_KM = 80;

/* Centred-dipole geomagnetic north pole (IGRF-13 epoch 2020, rounded). Used to
   turn a geographic position into geomagnetic latitude, which is what decides
   how deep solar particles and cosmic rays reach. */
export const GEOMAG_POLE_LAT = 80.65;
export const GEOMAG_POLE_LON = -72.68;

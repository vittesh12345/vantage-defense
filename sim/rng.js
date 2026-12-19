/* Deterministic randomness for the simulation.

   Two generators, for two different jobs:

   1. A COUNTER-BASED generator, rand(seed, a, b, c). Every random draw in the
      physics is addressed by (run seed, satellite, step, channel) instead of
      being pulled from one shared stream. That is what makes a paired
      comparison fair: the Vantage run and the no-Vantage run see the SAME
      particle hits at the same instants, because a policy that changes what a
      satellite is doing cannot shift the random sequence of any other draw.
      (Common random numbers, the standard variance-reduction technique for
      comparing two policies on one scenario.)

   2. A SEQUENTIAL generator (mulberry32) for setup-time choices, such as the
      small manufacturing spread between two units of the same hardware.

   Nothing in sim/ may call Math.random(), nor Math.exp, Math.log, Math.pow,
   Math.sin and the other functions the language leaves to each engine's own
   approximation: those come from dmath.js. Identical seed + identical
   configuration + identical injections = identical run, bit for bit, in
   every JavaScript engine. */

import { exp, log, cos } from './dmath.js';

/* 32-bit integer finalizer (lowbias32, Chris Wellons). Good avalanche, cheap. */
export function hash32(x) {
  x |= 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b);
  x ^= x >>> 16;
  return x >>> 0;
}

/* Uniform in [0, 1) addressed by (seed, a, b, c). */
export function rand(seed, a, b, c) {
  let h = hash32((seed ^ 0x9e3779b9) >>> 0);
  h = hash32(h ^ Math.imul(a + 1, 0x85ebca6b));
  h = hash32(h ^ Math.imul(b + 1, 0xc2b2ae35));
  h = hash32(h ^ Math.imul(c + 1, 0x27d4eb2f));
  return h / 4294967296;
}

/* Standard normal from two counter draws (Box-Muller). */
export function randNormal(seed, a, b, c) {
  const u1 = Math.max(rand(seed, a, b, c), 1e-12);
  const u2 = rand(seed, a, b, c + 7919);
  return Math.sqrt(-2 * log(u1)) * cos(2 * Math.PI * u2);
}

/* Poisson sample by inversion from ONE uniform, so the draw stays addressable.
   Means in this simulation are small per step (well under 1), so inversion
   terminates in a step or two; a normal approximation covers large means. */
export function poissonFromUniform(mean, u) {
  if (mean <= 0) return 0;
  if (mean > 40) {
    const z = invNormal(Math.min(Math.max(u, 1e-9), 1 - 1e-9));
    return Math.max(0, Math.round(mean + Math.sqrt(mean) * z));
  }
  let p = exp(-mean);
  let F = p;
  let k = 0;
  while (u > F && k < 200) {
    k += 1;
    p *= mean / k;
    F += p;
  }
  return k;
}

/* Acklam's rational approximation to the inverse standard normal CDF. */
export function invNormal(p) {
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
    1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
    6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
    -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00,
    3.754408661907416e+00];
  const plow = 0.02425, phigh = 1 - plow;
  let q, r;
  if (p < plow) {
    q = Math.sqrt(-2 * log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p <= phigh) {
    q = p - 0.5;
    r = q * q;
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  q = Math.sqrt(-2 * log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

/* Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf). */
export function normalCdf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t *
    exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

/* Sequential PRNG for setup-time choices. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* Random channels: every stochastic process in the physics owns a channel id,
   so adding a new process never perturbs an existing one. */
export const CH = Object.freeze({
  UPSET_COUNT: 1,
  UPSET_HIT: 2,
  UPSET_KIND: 3,
  UPSET_TARGET: 4,
  UPSET_DETECT: 5,
  SENSOR_TJ: 10,
  SENSOR_TP: 11,
  SENSOR_P: 12,
  SENSOR_FLUX: 13,
  LINK_DROP: 20,
  BACKUP_START: 21,
  REBOOT_LEN: 22,
  WEIGHTS_RELOAD: 23,
  SETUP: 99,
});

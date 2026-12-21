/* Historical replay mode. INERT UNLESS A RUN IS GIVEN cfg.track.

   The historical benchmark (benchmark/) drives this engine with recorded
   inputs instead of the scenario models:
     - positions: SGP4 trajectories of real satellites from time-matched
       historical element sets (TEME, every 60 s, cubic Hermite in between);
     - environment: a modeled particle-flux index computed from recorded
       GOES integral proton fluxes and SYM-H (OMNI), a geomagnetic cutoff
       model and the AP8 trapped-proton climatology.

   No-leak rule. The engine asks for flux at the current step (truth: the
   recorded drivers at that instant) and, inside Vantage's look-ahead, at
   future instants. For any instant later than the current step the drivers
   are frozen at the last observation available at the current step (the
   current time minus the data latency): a persistence forecast. Future
   recorded space weather never reaches a policy.

   The flux index here is in physical units: equivalent omnidirectional flux
   of protons above 30 MeV, cm^-2 s^-1 (MODELED exposure, never a
   measurement). Hardware upset rates are cross-section x this flux. */

const REG = new Map();
const M_P = 938.272;           // proton rest energy, MeV
const RE_KM = 6371.2;

export function registerTrack(id, T) {
  // T: { t0Ms, step, n, r: [Float64Array(3n)] per slot, v: [...] per slot,
  //      drv: { step, p10, p30, p60, symh (Float64Array) }, latencySec,
  //      pole: [latDeg, lonDeg], ap8: { lats, lons, alts, grid (Float32Array) },
  //      model: { cutoffShiftDegPer100nT, gcrFreeIndex, gcrR0, gcrGamma, sepMinMeV },
  //      spe: [{ start, end }] (seconds since t0, from observed >=10 pfu episodes) }
  T.now = 0;
  const [pl, po] = T.pole.map((d) => d * Math.PI / 180);
  T.poleVec = [Math.cos(pl) * Math.cos(po), Math.cos(pl) * Math.sin(po), Math.sin(pl)];
  REG.set(id, T);
  return T;
}
export function unregisterTrack(id) { REG.delete(id); }
export function getTrack(id) { return REG.get(id); }

/* Called by the engine at the start of every step. */
export function trackAdvance(S) {
  const T = REG.get(S.track);
  T.now = S.t;
  // the observed solar proton episode under way, if any, as seen by now
  let cur = null;
  const seen = S.t - T.latencySec;
  for (const e of T.spe) if (e.start <= seen) cur = e;
  const key = cur ? cur.start : null;
  if ((S.sw.spe ? S.sw.spe.start : null) !== key) S.sw.spe = cur ? { start: cur.start, severity: 1, observed: true } : null;
}

/* SPE "profile" for the conventional alert logic: 1 while the observed
   >10 MeV flux is at or above the NOAA S1 threshold (10 pfu), else 0. Uses
   only observations up to the current step. */
export function trackSpeActive(sw, t) {
  const T = REG.get(sw.trackId);
  const at = Math.min(t, T.now) - T.latencySec;
  for (const e of T.spe) if (e.start <= at && at < e.end) return 1;
  return 0;
}

/* Position (TEME ~ the engine's inertial frame), km. Cubic Hermite on
   position and velocity samples. */
export function trackEci(el, t, out) {
  out = out || [0, 0, 0];
  const T = REG.get(el.track);
  const r = T.r[el.slot], v = T.v[el.slot];
  const h = T.step;
  let k = Math.floor(t / h);
  if (k < 0) k = 0;
  if (k > T.n - 2) k = T.n - 2;
  const s = Math.min(1, Math.max(0, (t - k * h) / h));
  const s2 = s * s, s3 = s2 * s;
  const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
  for (let c = 0; c < 3; c++) {
    out[c] = h00 * r[3 * k + c] + h10 * h * v[3 * k + c] + h01 * r[3 * k + 3 + c] + h11 * h * v[3 * k + 3 + c];
  }
  return out;
}

function driverAt(D, key, tSec) {
  const x = D[key];
  const f = tSec / D.step;
  let i = Math.floor(f);
  if (i < 0) return x[0];
  if (i >= x.length - 1) return x[x.length - 1];
  const w = f - i;
  return x[i] * (1 - w) + x[i + 1] * w;
}

/* Integral proton flux above E (MeV) from the three GOES channels by
   log-log interpolation; above 60 MeV the 30-60 MeV slope is extended. */
export function integralAbove(E, p10, p30, p60) {
  const lg = Math.log;
  const a = Math.max(p10, 1e-4), b = Math.max(p30, 1e-4), c = Math.max(p60, 1e-4);
  if (E <= 10) return a;
  if (E <= 30) return Math.exp(lg(a) + (lg(b) - lg(a)) * (lg(E) - lg(10)) / (lg(30) - lg(10)));
  return Math.exp(lg(b) + (lg(c) - lg(b)) * (lg(E) - lg(30)) / (lg(60) - lg(30)));
}

function ap8At(A, lat, lon, alt) {
  if (!A) return 0;
  const { lats, lons, alts, grid } = A;
  if (lat <= lats[0] || lat >= lats[lats.length - 1] || alt >= alts[alts.length - 1]) return 0;
  const nl = lats.length, nn = lons.length;
  const fi = (lat - lats[0]) / (lats[1] - lats[0]);
  let lo = lon; if (lo < lons[0]) lo += 360; if (lo > lons[nn - 1]) lo -= 360;
  const fj = (lo - lons[0]) / (lons[1] - lons[0]);
  let ka = 0;
  while (ka < alts.length - 2 && alts[ka + 1] < alt) ka++;
  const wa = alt <= alts[0] ? 0 : Math.min(1, (alt - alts[ka]) / (alts[ka + 1] - alts[ka]));
  const i = Math.min(nl - 2, Math.floor(fi)), j = Math.min(nn - 2, Math.floor(fj));
  const wi = fi - i, wj = fj - j;
  const g = (a, ii, jj) => grid[(a * nl + ii) * nn + jj];
  const bil = (a) => (1 - wi) * ((1 - wj) * g(a, i, j) + wj * g(a, i, j + 1)) + wi * ((1 - wj) * g(a, i + 1, j) + wj * g(a, i + 1, j + 1));
  // log-linear in altitude where both levels are non-zero
  const f0 = bil(ka), f1 = bil(ka + 1);
  if (f0 > 0 && f1 > 0) return Math.exp(Math.log(f0) * (1 - wa) + Math.log(f1) * wa);
  return f0 * (1 - wa) + f1 * wa;
}

/* The modeled flux index at a geographic position and time. Returns the
   components so they can be reported separately. */
export function trackFlux(sw, lat, lon, altKm, t) {
  const T = REG.get(sw.trackId);
  const M = T.model;
  // drivers: recorded at t, or frozen at the last observation for t > now
  const tObs = t > T.now ? T.now - T.latencySec : t;
  const D = T.drv;
  const p10 = driverAt(D, 'p10', tObs), p30 = driverAt(D, 'p30', tObs), p60 = driverAt(D, 'p60', tObs);
  const symh = driverAt(D, 'symh', tObs);
  const la = lat * Math.PI / 180, lo = lon * Math.PI / 180;
  const u0 = Math.cos(la) * Math.cos(lo), u1 = Math.cos(la) * Math.sin(lo), u2 = Math.sin(la);
  const P = T.poleVec;
  const mlat = Math.asin(Math.max(-1, Math.min(1, u0 * P[0] + u1 * P[1] + u2 * P[2])));
  const r = (RE_KM + altKm) / RE_KM;
  // Earth's shadow on an omnidirectional flux
  const shadow = r > 1 ? (1 + Math.sqrt(1 - 1 / (r * r))) / 2 : 0.5;
  let rc = 0;
  if (r < 5) {
    // Stormer vertical cutoff, with the storm-time equatorward shift of the
    // cutoff latitude (a linear function of SYM-H, an ASSUMPTION swept in the
    // sensitivity analysis)
    const shift = (M.cutoffShiftDegPer100nT * Math.max(0, -symh) / 100) * Math.PI / 180;
    const ml = Math.min(Math.PI / 2, Math.abs(mlat) + shift);
    const c = Math.cos(ml);
    rc = 14.9 * c * c * c * c / (r * r);
  }
  const ec = Math.sqrt((1000 * rc) ** 2 + M_P * M_P) - M_P; // cutoff energy, MeV
  const sep = 4 * Math.PI * shadow * integralAbove(Math.max(M.sepMinMeV, ec), p10, p30, p60);
  const gcr = M.gcrFreeIndex * shadow * Math.pow(M.gcrR0 / (rc + M.gcrR0), M.gcrGamma);
  const trapped = ap8At(T.ap8, lat, lon, altKm) * (M.trappedScale ?? 1);
  return { total: gcr + trapped + sep, gcr, saa: trapped, spe: sep };
}

/* Live space weather into the radiation model. MODEL FED BY LIVE INPUTS.

   The site's radiation model (sim/environment.js) is parametric: galactic
   cosmic rays by geomagnetic latitude, the South Atlantic Anomaly, and solar
   particle events over the polar caps. In the simulator a scenario scripts the
   solar event. Here the same model takes two live inputs instead:

   - GOES integral proton flux >=10 MeV (pfu) sets the event severity. NOAA's
     S-scale starts at 10 pfu (S1) and steps by a factor of ten per level; the
     model's severity 1.0 is a severe event, so severity = 0.25 * (log10(flux)),
     which gives 0.25 at S1, 0.5 at S2, 0.75 at S3, 1.0 at S4, and 0 at or
     below 1 pfu (quiet-time background contributes nothing).
   - Planetary Kp moves the polar-cap cutoff equatorward during a geomagnetic
     storm: one degree per Kp unit above 3.

   The output is a flux index from a model, never a measurement of the
   environment at a real satellite, and every place it is shown says so. */

import { radiationAt } from '../sim/environment.js';
import { geomagLatFromLatLon } from '../sim/orbit.js';

export const MODEL_NOTE = 'Model output: the parametric radiation model of sim/environment.js, fed with live GOES proton flux and Kp. Not a measurement.';

export function severityFromProtons(pfu) {
  if (!(pfu > 1)) return 0;
  return Math.min(1.5, 0.25 * Math.log10(pfu));
}

export function cutoffShiftFromKp(kp) {
  return Math.max(0, (kp ?? 0) - 3);
}

/* NOAA S-scale level for a >=10 MeV flux (0 when below S1). */
export function sScale(pfu) {
  if (!(pfu >= 10)) return 0;
  return Math.min(5, Math.floor(Math.log10(pfu)));
}

/* NOAA G-scale level for a Kp value (0 below G1). */
export function gScale(kp) {
  if (!(kp >= 5)) return 0;
  return Math.min(5, Math.floor(kp) - 4);
}

/* The engine's space-weather state for given inputs. A live state has no time
   profile: the event is held at its measured level (rise done, no decay). */
export function swStateFor({ protons, kp }) {
  const severity = severityFromProtons(protons);
  const sw = { spe: null, saaScale: 1 };
  if (severity > 0) {
    sw.spe = { start: -600, riseSec: 600, decaySec: Infinity, severity, cutoffShiftDeg: cutoffShiftFromKp(kp) };
  }
  return { sw, severity, cutoffShiftDeg: cutoffShiftFromKp(kp) };
}

/* Inputs from a vantage.spaceweather/1 document (the latest values). */
export function liveInputs(doc) {
  const p = doc && doc.series && doc.series.protons && doc.series.protons.latest;
  const k = doc && doc.series && doc.series.kp && doc.series.kp.latest;
  return {
    protons: p ? p[1] : null, protonsAt: p ? p[0] : null,
    kp: k ? k[1] : null, kpAt: k ? k[0] : null,
  };
}

/* Dipole L-shell at a geocentric radius (km) and geomagnetic latitude. */
export function lShell(radiusKm, mlatDeg) {
  const c = Math.cos(mlatDeg * Math.PI / 180);
  return (radiusKm / 6371.2) / (c * c);
}

/* Everything the details drawer shows about one position. */
export const MODEL_MAX_ALT_KM = 2000;

export function radiationReport(lat, lon, altKm, sw) {
  // the model's shapes are for low Earth orbit; above it, say so rather than extrapolate
  if (!(altKm < MODEL_MAX_ALT_KM)) return null;
  const mlat = geomagLatFromLatLon(lat, lon);
  const r = radiationAt(lat, lon, altKm, mlat, sw, 0);
  return {
    mlat,
    L: lShell(6371.2 + altKm, mlat),
    index: r.total, gcr: r.gcr, saa: r.saa, spe: r.spe,
    inSaa: r.saa > 2,
  };
}

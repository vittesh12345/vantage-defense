/* Radiation environment. SIMULATED PHYSICS (parametric).

   The quantity that matters to a processor is how many energetic particles
   cross its silicon per unit time, because each one can flip a bit. We carry
   that as a dimensionless FLUX INDEX: 1.0 is the quiet, low-latitude level
   at the constellation's altitude, and every single-event rate in
   hardware.js is quoted per unit of this index.

   Three contributions, each a smooth parametric proxy for a real structure:

   - Galactic cosmic rays: always present, stronger where the geomagnetic
     field gives less shielding, so the index rises toward the magnetic poles.
   - The South Atlantic Anomaly: the inner proton belt dips to low altitude
     over South America and the South Atlantic. Every low-Earth-orbit
     satellite crosses it several times a day.
   - Solar particle events: a solar eruption floods the polar caps with
     protons. The particles reach down to a cutoff geomagnetic latitude that
     moves equatorward as the event strengthens.

   This is NOT AE9/AP9 or CREME96. The shapes and peak ratios are
   order-of-magnitude representations chosen so the scenario has the right
   structure (routine SAA passes, rare severe polar events), and they are
   labelled as such wherever they are shown. */

import { geomagLatFromLatLon } from './orbit.js';
import { trackFlux, trackSpeActive } from './track.js';

export function smoothstep(e0, e1, x) {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

export const SAA = Object.freeze({ lat: -26, lon: -50, sigLat: 11, sigLon: 26, peak: 45, refAltKm: 650 });

export const SPE_DEFAULTS = Object.freeze({
  riseSec: 600,          // onset to peak
  decaySec: 4 * 3600,    // e-folding decay after the peak
  peakIndex: 150,        // flux index inside the polar cap at severity 1
});

/* A fresh space-weather state. */
export function quietSpaceWeather() {
  return { spe: null, saaScale: 1 };
}

/* SPE time profile in [0, 1]. */
export function speProfile(sw, t) {
  if (sw.trackId != null) return trackSpeActive(sw, t); // historical replay only
  const e = sw.spe;
  if (!e) return 0;
  const dt = t - e.start;
  if (dt < 0) return 0;
  const rise = e.riseSec ?? SPE_DEFAULTS.riseSec;
  if (dt < rise) return dt / rise;
  return Math.exp(-(dt - rise) / (e.decaySec ?? SPE_DEFAULTS.decaySec));
}

/* Geomagnetic cutoff latitude (degrees) for an SPE of a given severity. */
export function speCutoff(severity) { return 63 - 12 * severity; }

/* Flux index at a position. lat/lon/mlat in degrees, alt in km. */
export function radiationAt(lat, lon, altKm, mlat, sw, t) {
  if (sw.trackId != null) return trackFlux(sw, lat, lon, altKm, t); // historical replay only
  const am = Math.abs(mlat);
  const gcr = 1 + 3 * smoothstep(35, 65, am);

  let dlon = lon - SAA.lon;
  dlon = ((dlon + 540) % 360) - 180;
  const dl = (lat - SAA.lat) / SAA.sigLat;
  const dn = dlon / SAA.sigLon;
  const altScale = Math.pow(Math.max(altKm, 200) / SAA.refAltKm, 1.5);
  const saa = SAA.peak * (sw.saaScale ?? 1) * altScale * Math.exp(-0.5 * (dl * dl + dn * dn));

  let spe = 0;
  if (sw.spe) {
    const prof = speProfile(sw, t);
    if (prof > 0) {
      const sev = sw.spe.severity;
      // a geomagnetic storm pushes the cutoff equatorward; scenarios leave this
      // unset, live space weather sets it from Kp (sky/spaceweather.js)
      const cut = speCutoff(sev) - (sw.spe.cutoffShiftDeg ?? 0);
      spe = (sw.spe.peakIndex ?? SPE_DEFAULTS.peakIndex) * sev * prof * smoothstep(cut - 6, cut + 3, am);
    }
  }
  return { total: gcr + saa + spe, gcr, saa, spe };
}

/* Flux index on an equirectangular grid, for map overlays. Row 0 is +90 lat. */
export function radiationGrid(sw, t, altKm, w, h, out) {
  out = out || new Float32Array(w * h);
  for (let j = 0; j < h; j++) {
    const lat = 90 - (j + 0.5) * 180 / h;
    for (let i = 0; i < w; i++) {
      const lon = -180 + (i + 0.5) * 360 / w;
      const mlat = geomagLatFromLatLon(lat, lon);
      out[j * w + i] = radiationAt(lat, lon, altKm, mlat, sw, t).total;
    }
  }
  return out;
}

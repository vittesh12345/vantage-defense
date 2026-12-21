/* Building the simulated world: the constellation, its hardware, its
   workloads, and the per-satellite state the physics and the policies work
   on. Everything here is plain data, so a whole world can be copied with
   structuredClone for a counterfactual run. */

import { circularElements, gmstAt, sunEci, eciAt, eciToEcef, earthAngle, geodetic, geomagLat, isSunlit } from './orbit.js';
import { radiationAt, quietSpaceWeather } from './environment.js';
import { PROFILES, truthParams } from './hardware.js';
import { makeWorkload } from './workloads.js';
import { mulberry32, hash32 } from './rng.js';
import { applyFault } from './faults.js';

export const PLANES = 3;
export const PER_PLANE = 8;
export const ALT_KM = 650;
export const INC_DEG = 53;

/* Hardware by slot within each plane: five COTS GPU nodes, two hybrids with
   cold spares, one rad-hard node. Most of an orbital-compute fleet flies
   commercial silicon: that is the economics that makes it worth building. */
export const SLOT_VENDOR = ['A', 'B', 'A', 'A', 'C', 'A', 'B', 'A'];

/* Initial workload placement: [template, share of host capacity under ABFT].
   Four nodes carry light load on purpose: a fleet needs headroom somewhere
   for a workload to move to. */
export const PLACEMENT = [
  // plane 0
  [['wildfire', 0.47]], [['flood', 0.42]], [['vessel', 0.30], ['cloud', 0.12]], [['methane', 0.40]],
  [['airq', 0.30]], [['compress', 0.15]], [['crop', 0.40]], [['finetune', 0.45]],
  // plane 1
  [['vessel', 0.45]], [['change', 0.40]], [['wildfire', 0.35], ['cloud', 0.10]], [['compress', 0.18]],
  [['airq', 0.25]], [['flood', 0.45]], [['methane', 0.35]], [['crop', 0.42]],
  // plane 2
  [['finetune', 0.40]], [['vessel', 0.40]], [['cloud', 0.15]], [['change', 0.45]],
  [['crop', 0.30]], [['wildfire', 0.45]], [['compress', 0.20]], [['flood', 0.40]],
];

export function satName(idx) { return `SAT-${String(idx + 1).padStart(2, '0')}`; }

export function makeSatellite(idx, plane, slot, vendor, el, rng, hw = null) {
  // hw: a hardware profile supplied by the historical benchmark (inert otherwise)
  const D = hw ? hw.datasheet : PROFILES[vendor].datasheet;
  const P = truthParams(vendor, rng, hw);
  return {
    idx,
    id: satName(idx),
    plane,
    slot,
    vendor,
    arch: hw ? hw.arch : PROFILES[vendor].arch,
    D,
    P,
    el,
    // geometry
    eci: [0, 0, 0], ecef: [0, 0, 0], lat: 0, lon: 0, alt: 0, mlat: 0, sunlit: true,
    flux: { total: 1, gcr: 1, saa: 0, spe: 0 },
    contact: -1,
    // thermal
    Tj: 30, Tp: 10, heater: false, rjpMult: 1, rjpGrowth: 0,
    // power
    soc: 0.85, arrayHealth: 1, battHealth: 1, gen: 0, load: 0,
    energy: { procWh: 0, islWh: 0, totalWh: 0 },
    // processor
    mode: 'primary', modeUntil: 0, offReason: null, onBackup: false, primaryAvailable: true,
    backupDead: false, throttled: false, cmdCap: 1, util: 0, pProc: 0,
    latchW: 0, runawayU: 0, islW: 0, islOk: true,
    health: 1,
    counters: { sdcCaught: 0, sdcEscaped: 0, sefi: 0, trips: 0, throttleSec: 0, overLimitSec: 0, corrupted: [0, 0, 0, 0] },
    // what Vantage receives (noisy) and what it believes
    tm: { t: 0, Tj: 30, Tp: 10, pProc: 0, util: 0, flux: 1, soc: 0.85, gen: 0, load: 0, mode: 'primary' },
    est: null,
    hist: null,
    status: 'nominal',
    note: '',
  };
}

export function updateGeometry(S, sat, t) {
  eciAt(sat.el, t, sat.eci);
  eciToEcef(sat.eci, earthAngle(S.gmst0, t), sat.ecef);
  const g = geodetic(sat.ecef);
  sat.lat = g.lat; sat.lon = g.lon; sat.alt = g.alt;
  sat.mlat = geomagLat(sat.ecef);
  sat.sunlit = isSunlit(sat.eci, S.sun);
  sat.flux = radiationAt(sat.lat, sat.lon, sat.alt, sat.mlat, S.sw, t);
}

/* Settle each satellite's thermal state and battery to a plausible starting
   point, so a run does not open with a transient nobody would see in orbit. */
function presettle(S) {
  for (const sat of S.sats) {
    const P = sat.P;
    const shares = PLACEMENT[sat.idx].reduce((s, [, u]) => s + u, 0);
    const pProc = P.pIdleW + (P.pMaxW - P.pIdleW) * shares;
    // plate: radiative balance with an orbit-average environment load
    const envAvg = (0.63 * 80 + 0.37 * 24) * P.radArea;
    const q = pProc + P.busW + envAvg;
    const TpK = Math.pow(q / (P.eps * 5.670374419e-8 * P.radArea), 0.25);
    sat.Tp = TpK - 273.15;
    sat.Tj = sat.Tp + P.Rjp * sat.rjpMult * pProc;
    sat.pProc = pProc;
    sat.util = shares;
  }
}

export function buildState(cfg) {
  const seed = cfg.seed >>> 0;
  const rng = mulberry32(hash32(seed ^ 0x5eed));
  const S = {
    seed,
    t: 0,
    k: 0,
    dt: cfg.dt,
    epochMs: cfg.epochMs,
    gmst0: gmstAt(cfg.epochMs),
    sun: sunEci(cfg.epochMs),
    sats: [],
    wls: [],
    transfers: [],
    nextTransferId: 1,
    links: { links: [], adj: [] },
    sw: cfg.track ? { ...quietSpaceWeather(), trackId: cfg.track } : quietSpaceWeather(),
    track: cfg.track || null,
    noLinks: !!cfg.noCrosslinks,
    faultLog: [],
    schedule: [],
    events: [],
    seq: 0,
    incidents: [],
    nextIncidentId: 1,
    groundOutageUntil: -1,
    policy: cfg.policy,
    doctrine: cfg.doctrine,
    learned: null,
    ops: { alertAt: null, safedAt: null },
  };
  const raanStep = 360 / PLANES;
  const phase = 360 / (PLANES * PER_PLANE); // Walker 24/3/1
  for (let p = 0; p < PLANES; p++) {
    for (let s = 0; s < PER_PLANE; s++) {
      const idx = p * PER_PLANE + s;
      /* cfg.orbits (optional): 24 circular orbits taken from real satellites'
         public elements at the epoch (sky/seed.js). Only the orbit changes;
         the hardware, workloads and faults on board stay simulated. */
      const o = cfg.orbits && cfg.orbits[idx];
      const el = cfg.track ? { track: cfg.track, slot: idx } : o
        ? circularElements(o.altKm, o.incDeg, o.raanDeg, o.argLatDeg)
        : circularElements(ALT_KM, INC_DEG, p * raanStep + cfg.raanOffsetDeg, s * (360 / PER_PLANE) + p * phase + cfg.phaseOffsetDeg);
      const sat = makeSatellite(idx, p, s, cfg.hardware ? cfg.hardware.key : SLOT_VENDOR[s], el, rng, cfg.hardware);
      if (o) sat.orbitOf = { name: o.name, norad: o.norad };
      sat.soc = 0.78 + 0.18 * rng();
      S.sats.push(sat);
    }
  }
  let wid = 1;
  for (const sat of S.sats) {
    for (const [tpl, util] of PLACEMENT[sat.idx]) {
      S.wls.push(makeWorkload(`W${String(wid).padStart(2, '0')}`, tpl, sat.idx, util, sat.D.capCU));
      wid += 1;
    }
  }
  for (const sat of S.sats) updateGeometry(S, sat, 0);
  // conditions that already exist when the run starts (a heat pipe that has
  // been losing fluid for weeks). Logged as ground truth, never told to the
  // policy.
  for (const f of cfg.pre || []) {
    const rec = applyFault(S, { ...f, t: 0 }, () => {});
    rec.pre = true;
  }
  presettle(S);
  return S;
}

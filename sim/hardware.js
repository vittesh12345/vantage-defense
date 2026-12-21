/* Hardware profiles. ILLUSTRATIVE PARAMETERS.

   Three hypothetical compute-satellite architectures from three hypothetical
   vendors. The numbers are chosen to be physically coherent (a radiator that
   can reject the heat the processor makes, an array that can carry the load
   through an orbit) and to sit in plausible order-of-magnitude ranges. They
   are not measurements of any real product and no real vendor is implied.

   Every profile carries TWO parameter sets:

   - datasheet: what the vendor's documentation says. This is all the
     Vantage policy is allowed to know about a vendor before it has flown.
   - truth: what the simulated hardware actually does in orbit.

   The gap between them is deliberate and is the point of the Reliability
   Engine experiment: ground-test cross-sections, spare-processor start
   reliability and thermal paths routinely behave differently in orbit than on
   paper, and the only way to learn the difference is accumulated operational
   history. The gaps here are invented for the experiment and are disclosed on
   the Reliability Engine page; they are not claims about real hardware. */

export const PROFILES = {
  A: {
    key: 'A',
    vendor: 'Vendor A',
    arch: 'COTS GPU accelerator',
    note: 'Commercial accelerator, unhardened. Highest throughput per watt, most radiation-sensitive.',
    datasheet: {
      capCU: 100,          // compute units at full utilisation (1 CU ~ 1 TFLOP/s effective)
      pIdleW: 70, pMaxW: 380,
      backup: null,
      Rjp: 0.085,          // K/W, junction to radiator plate (heat pipes + cold plate)
      Cj: 1800,            // J/K, processor module
      Cp: 22000,           // J/K, radiator plate + payload structure
      radArea: 1.5, eps: 0.85,
      arrayW: 1500, busW: 220, battWh: 3000, heaterW: 60,
      seuRate: 0.6,        // upsets per hour per unit flux index, full utilisation
      fSdc: 0.35,          // fraction of upsets that silently corrupt a result
      fSefi: 0.02,         // fraction that hang the processor (functional interrupt)
      rebootSec: 60,
      selSusceptible: true,
    },
    // in-orbit SDC rate 1.6x the ground-test figure; watchdog recovery slower
    truthScale: { seuRate: 1.6, rebootSec: 1.5 },
  },
  B: {
    key: 'B',
    vendor: 'Vendor B',
    arch: 'Hybrid GPU with rad-hard cold spare',
    note: 'Commercial accelerator supervised by a radiation-hardened controller, with a cold-spare processor.',
    datasheet: {
      capCU: 70,
      pIdleW: 60, pMaxW: 260,
      backup: { capFrac: 0.3, pIdleW: 15, pMaxW: 55, startSec: 90, pStart: 0.98 },
      Rjp: 0.11, Cj: 1500, Cp: 18000,
      radArea: 1.25, eps: 0.85,
      arrayW: 1200, busW: 190, battWh: 2600, heaterW: 50,
      seuRate: 0.25, fSdc: 0.30, fSefi: 0.02, rebootSec: 60,
      selSusceptible: true,
    },
    // the cold spare fails to start far more often than its datasheet says
    truthScale: { backupPStart: 0.78 / 0.98 },
  },
  C: {
    key: 'C',
    vendor: 'Vendor C',
    arch: 'Radiation-hardened SoC',
    note: 'Radiation-hardened system on chip. Low throughput, very low upset rate, cold spare.',
    datasheet: {
      capCU: 30,
      pIdleW: 35, pMaxW: 120,
      backup: { capFrac: 0.5, pIdleW: 12, pMaxW: 50, startSec: 60, pStart: 0.98 },
      Rjp: 0.16, Cj: 1000, Cp: 14000,
      radArea: 0.85, eps: 0.85,
      arrayW: 800, busW: 150, battWh: 2000, heaterW: 40,
      seuRate: 0.03, fSdc: 0.25, fSefi: 0.01, rebootSec: 45,
      selSusceptible: false,
    },
    // thermal path slightly worse than specified; upset rate a little higher
    truthScale: { Rjp: 1.12, seuRate: 1.25 },
  },
};

/* Shared thermal limits (degC) and environment loads. */
export const LIMITS = Object.freeze({
  tSafe: 75,      // back inside the normal envelope
  tWarn: 85,      // operating limit: sustained operation above this ages the part
  tThrottle: 90,  // hardware DVFS throttle (both policies, not Vantage)
  tTrip: 100,     // hardware thermal shutdown (both policies, not Vantage)
  tHeaterOn: -10, // plate heater thermostat
  socShed: 0.25,  // conventional load-shed threshold
  socSafe: 0.12,  // bus undervoltage: payload forced off
  socFloor: 0.15, // Vantage hard constraint
});

export const ENV_LOAD = Object.freeze({
  sunWm2: 80,   // absorbed solar + albedo + Earth IR on the radiator, sunlit
  eclWm2: 24,   // Earth IR only, in eclipse
});

export const AGING = Object.freeze({
  k60: 2e-7,      // health fraction lost per second at 60 degC junction
  Ea: 0.7,        // eV, Arrhenius activation energy
  tripDamage: 0.005,
  latchDamagePerSecPer40W: 0.003 / 60,
});

/* Crosslink link model. Rate falls with the square of range (link budget);
   the drop hazard grows with range (pointing jitter). The truth hazard is
   higher than the modelled one at long range, another gap only history can
   close. */
export const LINK = Object.freeze({
  rateMaxGbps: 10,
  refKm: 2000,
  maxKm: 5600,
  minGbps: 0.2,
  hazardPerSecAtRef: 1 / 10000,      // modelled: one drop per 2.8 h of link time at 2000 km
  truthHazardScaleLong: 2.6,         // truth at long range, relative to the model
  longRangeKm: 4000,
  hazardExp: 3,
  reacquireSec: 30,
  stallAbortSec: 120,
  txW: 45, rxW: 20,
});

/* Resolve the truth parameters for one unit: the datasheet, the vendor's
   in-orbit deviation, and a small unit-to-unit manufacturing spread. */
export function truthParams(profileKey, rng, hw = null) {
  const p = hw || PROFILES[profileKey];
  const d = p.datasheet;
  const s = p.truthScale || {};
  const spread = (k) => 1 + (rng() - 0.5) * 2 * k;
  const t = { ...d };
  t.seuRate = d.seuRate * (s.seuRate || 1) * spread(0.05);
  t.rebootSec = d.rebootSec * (s.rebootSec || 1);
  t.Rjp = d.Rjp * (s.Rjp || 1) * spread(0.04);
  t.capCU = d.capCU * spread(0.02);
  t.arrayW = d.arrayW * spread(0.02);
  t.battWh = d.battWh * spread(0.02);
  if (d.backup) t.backup = { ...d.backup, pStart: Math.min(1, d.backup.pStart * (s.backupPStart || 1)) };
  return t;
}

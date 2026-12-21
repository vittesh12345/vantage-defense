/* Hardware profiles for the historical benchmark.

   Every parameter carries a provenance label:
     [PUB]  published specification (vendor datasheet / product brief)
     [LIT]  radiation-effects literature, cited qualitatively (no full-text
            numbers could be retrieved from the run host; see ASSUMPTIONS.md)
     [ASM]  assumption, chosen before any evaluation run and swept in the
            sensitivity analysis where it matters
     [DER]  derived from other parameters by a stated design rule

   These are profiles of a hypothetical hosted payload built around a class
   of processor. Nothing here implies that any real satellite in the
   benchmark carried such a processor: the satellites contribute only their
   historical orbits. Radiation numbers are NOT test results for the named
   parts.

   Units follow the engine (sim/hardware.js): W, K/W, J/K, m^2, Wh, s.
   seuRate is upsets per hour per unit flux index; in the benchmark the flux
   index is equivalent >30 MeV proton flux in cm^-2 s^-1, so
   seuRate = sigma_upset[cm^2] * 3600. */

const SIGMA_SB = 5.670374419e-8;

/* Radiator sized so the plate sits at 20 degC at the orbit-average
   environment load with the processor at 60% of full power: the design rule
   a thermal engineer would start from. [DER] */
function radArea(pIdle, pMax, busW, eps = 0.85) {
  const q = busW + pIdle + 0.6 * (pMax - pIdle);
  const env = 0.63 * 80 + 0.37 * 24; // ENV_LOAD orbit average, W/m^2
  const T = 293.15;
  return q / (eps * SIGMA_SB * T ** 4 - env);
}

function profile(o) {
  const busW = o.busW;
  const area = radArea(o.pIdleW, o.pMaxW, busW);
  const loadAvg = busW + o.pIdleW + 0.6 * (o.pMaxW - o.pIdleW);
  return {
    key: o.hardened ? 'C' : 'A', // conventional doctrine C safes unhardened ('A'/'B') parts only
    id: o.id,
    vendor: o.label,
    arch: o.arch,
    note: o.note,
    hardened: o.hardened,
    sigma: o.sigma,
    datasheet: {
      capCU: o.capCU,
      pIdleW: o.pIdleW, pMaxW: o.pMaxW,
      backup: null,
      Rjp: o.Rjp, Cj: o.Cj, Cp: o.Cp,
      radArea: area, eps: 0.85,
      arrayW: 2.5 * loadAvg,            // [DER] same margin as the engine's reference designs
      busW, battWh: 5 * loadAvg, heaterW: Math.max(2, 0.15 * busW),
      seuRate: o.sigma.upset * 3600,
      fSdc: o.fSdc, fSefi: o.fSefi,
      rebootSec: o.rebootSec,
      selSusceptible: !o.hardened,
    },
    truthScale: {},                     // nominal arm: no hidden datasheet/truth gap
    provenance: o.provenance,
  };
}

export const BENCH_PROFILES = {
  'orin-nx': profile({
    id: 'orin-nx', label: 'COTS GPU SoM, Jetson Orin NX class', arch: 'COTS GPU system-on-module (Jetson Orin NX class)',
    note: 'Unhardened 8 nm-class GPU SoC module.', hardened: false,
    capCU: 100, pIdleW: 7, pMaxW: 25, busW: 30, Rjp: 1.2, Cj: 150, Cp: 3000,
    sigma: { upset: 5e-9, sel: 1e-11, weights: 2e-10 },
    fSdc: 0.2, fSefi: 0.1, rebootSec: 45,
    provenance: {
      capCU: '[PUB] 100 TOPS (Orin NX 16GB product brief); normalised to 100',
      pIdleW: '[ASM] idle draw', pMaxW: '[PUB] 25 W maximum power mode (Orin NX 16GB)',
      Rjp: '[ASM] junction-to-cold-plate path', Cj: '[ASM]', Cp: '[ASM]', busW: '[ASM] host bus share',
      'sigma.upset': '[ASM] device-level upset cross-section to >30 MeV protons; order of magnitude of published COTS SoC proton tests [LIT]; swept x0.1..x10',
      fSdc: '[ASM] share of upsets that silently corrupt an active result', fSefi: '[ASM] share that hang the device (SEFI) [LIT: SEFI dominates SoC proton test outcomes]',
      'sigma.sel': '[ASM] micro latch-up cross-section; swept', 'sigma.weights': '[ASM] uncorrected model-weight corruption in DRAM; swept',
      rebootSec: '[ASM] watchdog reboot to service',
    },
  }),
  'agx-orin': profile({
    id: 'agx-orin', label: 'COTS GPU SoM, Jetson AGX Orin class', arch: 'COTS GPU system-on-module (Jetson AGX Orin class)',
    note: 'Unhardened, larger die and memory, higher power.', hardened: false,
    capCU: 275, pIdleW: 15, pMaxW: 60, busW: 45, Rjp: 0.5, Cj: 300, Cp: 6000,
    sigma: { upset: 1e-8, sel: 2e-11, weights: 4e-10 },
    fSdc: 0.2, fSefi: 0.1, rebootSec: 60,
    provenance: {
      capCU: '[PUB] 275 TOPS (AGX Orin 64GB) relative to 100 for Orin NX', pMaxW: '[PUB] 60 W maximum power mode (AGX Orin 64GB)',
      pIdleW: '[ASM]', Rjp: '[ASM]', Cj: '[ASM]', Cp: '[ASM]', busW: '[ASM]',
      'sigma.upset': '[ASM] scaled with die and memory size; swept', fSdc: '[ASM]', fSefi: '[ASM]', 'sigma.sel': '[ASM]', 'sigma.weights': '[ASM]',
      rebootSec: '[ASM]',
    },
  }),
  'rt-fpga': profile({
    id: 'rt-fpga', label: 'Radiation-tolerant FPGA accelerator (Kintex UltraScale XQR class)', arch: 'Radiation-tolerant FPGA accelerator',
    note: 'Space-grade FPGA with configuration scrubbing; latch-up immune.', hardened: true,
    capCU: 15, pIdleW: 5, pMaxW: 20, busW: 25, Rjp: 1.0, Cj: 120, Cp: 2500,
    sigma: { upset: 5e-11, sel: 0, weights: 5e-12 },
    fSdc: 0.3, fSefi: 0.05, rebootSec: 20,
    provenance: {
      capCU: '[ASM] relative throughput of an FPGA inference design', pIdleW: '[ASM]', pMaxW: '[ASM] design power',
      selSusceptible: '[PUB] SEL immune (XQR Kintex UltraScale datasheet: no SEL to LET 80 MeV cm2/mg)',
      'sigma.upset': '[ASM] effective functional upset cross-section with scrubbing; swept', fSdc: '[ASM]', fSefi: '[ASM]',
      'sigma.weights': '[ASM]', rebootSec: '[ASM] reconfiguration time', Rjp: '[ASM]', Cj: '[ASM]', Cp: '[ASM]', busW: '[ASM]',
    },
  }),
};

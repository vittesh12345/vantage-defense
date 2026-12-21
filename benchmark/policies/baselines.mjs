/* Baseline policies for the historical benchmark. RULES-BASED POLICIES.

   A  'none'             No intervention beyond what the hardware does on its
                         own (DVFS throttle, thermal trip, rail limiter,
                         watchdog reboot, undervoltage cut-off; all in
                         sim/physics.js, identical for every policy). A
                         tripped processor stays down.
   B  'baseline'         Conventional FDIR (sim/baseline.js, doctrine
                         'ride-out'): design-time checksums, on-board load
                         shed, ground restarts and process kills at passes.
   C  'baseline'         Conservative suspend (sim/baseline.js, doctrine
                         'safe-payload'): B plus powering off unhardened
                         processors while a NOAA S1 proton alert is in force.
                         Here the alert follows the recorded GOES >10 MeV
                         flux (three 5-min samples >= 10 pfu), issued 15 min
                         later.
   D  'static-tmr'       Static redundancy: every workload triplicated and
                         voted (TMR) at all times, plus B's operations.
   E  'tuned-scheduler'  Tuned autonomous FDIR and resource-aware scheduler:
                         radiation-adaptive verification on the on-board
                         flux reading, a thermal utilisation governor,
                         immediate autonomous restart after a trip once
                         cool, current-residual latch-up detection with a
                         power cycle, periodic known-answer tests with weight
                         reload, and battery-aware deferral of low-priority
                         work. Its thresholds are tuned on the calibration
                         windows only (experiments/tune_e.py).

   Every baseline reads only on-board telemetry (sat.tm), the conventional
   ground pass schedule, or observed alerts: never ground truth. */

import { registerPolicy } from '../../sim/engine.js';
import { baselineStep } from '../../sim/baseline.js';
import { applyAction } from '../../sim/decision.js';
import { LIMITS } from '../../sim/hardware.js';
import { COMPUTING } from '../../sim/physics.js';

export const E_DEFAULTS = Object.freeze({
  fluxDmr: 200,      // flux index at which crit>=2 work goes to duplicate-and-compare
  fluxTmr: 2000,     // flux index at which crit-3 work goes to TMR
  hyst: 0.6,         // release at hyst x threshold
  tjCap: 82,         // degC: begin capping utilisation
  latchW: 0.08,      // current residual (fraction of pMax) sustained 30 s -> power cycle
  katSec: 600,       // known-answer test period
  socDefer: 0.30,    // defer criticality-1 work below this state of charge
});

function nonePolicy(S) {
  for (const sat of S.sats) sat.status = COMPUTING.has(sat.mode) ? 'nominal' : 'fault';
}

function staticTmr(S, ctx) {
  for (const w of S.wls) w.verif = 'tmr';
  baselineStep(S, ctx);
}

export function makeTuned(params = {}) {
  const p = { ...E_DEFAULTS, ...params };
  return function tuned(S, ctx) {
    for (const sat of S.sats) {
      const tm = sat.tm, D = sat.D;
      const e = sat.eops || (sat.eops = { lvl: 0, latchSince: null, lastKat: 0, capped: false });
      // radiation-adaptive verification (on-board flux reading, hysteresis)
      const f = tm.flux;
      let lvl = e.lvl;
      if (f >= p.fluxTmr) lvl = 2;
      else if (f >= p.fluxDmr) lvl = Math.max(lvl, 1);
      if (lvl === 2 && f < p.hyst * p.fluxTmr) lvl = 1;
      if (lvl >= 1 && f < p.hyst * p.fluxDmr) lvl = 0;
      e.lvl = lvl;
      for (const w of S.wls) {
        if (w.host !== sat.idx) continue;
        w.verif = lvl === 0 ? 'abft' : (lvl === 2 && w.crit === 3 ? 'tmr' : (w.crit >= 2 ? 'dmr' : 'abft'));
      }
      // thermal governor
      if (tm.Tj > p.tjCap) { sat.cmdCap = Math.max(0.3, sat.cmdCap - 0.05); sat.capUntil = null; e.capped = true; }
      else if (e.capped && tm.Tj < LIMITS.tSafe) { sat.cmdCap = Math.min(1, sat.cmdCap + 0.05); if (sat.cmdCap >= 1) e.capped = false; }
      // autonomous restart after a thermal trip
      if (sat.mode === 'tripped') sat.restartWhenCool = true;
      // latch-up: rail current above the power model
      if (COMPUTING.has(sat.mode)) {
        const expected = D.pIdleW + (D.pMaxW - D.pIdleW) * tm.util;
        if (tm.pProc - expected > p.latchW * D.pMaxW) {
          if (e.latchSince == null) e.latchSince = S.t;
          if (S.t - e.latchSince >= 30) {
            applyAction(S, ctx, sat, { action: 'power-cycle' });
            ctx.emit('ops:power-cycle', sat, { reason: 'current residual' });
            e.latchSince = null;
          }
        } else e.latchSince = null;
      }
      // known-answer tests and weight reload
      if (S.t - e.lastKat >= p.katSec) {
        e.lastKat = S.t;
        const bad = S.wls.filter((w) => w.host === sat.idx && w.state === 'run' && w.weightsBad).map((w) => w.id);
        if (bad.length) {
          applyAction(S, ctx, sat, { action: 'reload-weights', wids: bad });
          ctx.emit('ops:kat-reload', sat, { wids: bad });
        }
      }
      // battery-aware deferral of low-priority work
      if (tm.soc < p.socDefer) {
        for (const w of S.wls) if (w.host === sat.idx && w.crit === 1 && w.state === 'run') { w.state = 'defer'; w.deferUntil = S.t + 1800; }
      }
      sat.status = !COMPUTING.has(sat.mode) ? 'fault' : (sat.throttled || e.capped ? 'watch' : 'nominal');
    }
  };
}

export function registerBaselines(tunedParams = {}) {
  registerPolicy('none', nonePolicy);
  registerPolicy('static-tmr', staticTmr);
  registerPolicy('tuned-scheduler', makeTuned(tunedParams));
}

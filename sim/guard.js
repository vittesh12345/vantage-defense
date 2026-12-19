/* Radiation-aware computing. RULES-BASED POLICY over a MATHEMATICAL MODEL.

   For every running workload, every step: estimate the rate of silent
   corruption that would escape each verification mode at the radiation
   level the satellite's dosimeter reports right now, and run the cheapest
   mode that keeps escaped errors under the workload's tolerance. Raise
   protection immediately; lower it only after conditions have stayed
   benign for two minutes, so a satellite skimming the edge of the South
   Atlantic Anomaly does not flap.

   This is where the coupling starts: stronger protection is more compute,
   more compute is more power and more heat, and the predictive maintenance
   layer has to absorb the consequence. */

import { VERIF, VERIF_ORDER, TOLERANCE } from './workloads.js';
import { sdcRates } from './maintenance.js';
import { beliefParams } from './belief.js';

const DOWN_HOLD = 120;

export function chooseVerification(sat, w, flux, belief) {
  for (const key of VERIF_ORDER) {
    const r = sdcRates(sat, w, key, flux, belief);
    if (r.undetectedPerHour <= TOLERANCE[w.crit]) return { key, ...r };
  }
  const r = sdcRates(sat, w, 'tmr', flux, belief);
  return { key: 'tmr', ...r };
}

export function guardStep(S, ctx, sat) {
  if (!(sat.mode === 'primary' || sat.mode === 'backup')) return;
  applyGuard(S, ctx, sat, beliefParams(S, sat), Math.max(1, sat.tm.flux));
}

/* The guard itself, with the belief and the flux reading passed in, so the
   look-ahead model can run the same rule inside a rollout. */
export function applyGuard(S, ctx, sat, belief, flux) {
  if (!(sat.mode === 'primary' || sat.mode === 'backup')) return;
  for (const w of S.wls) {
    if (w.host !== sat.idx || w.state !== 'run') continue;
    if (w.verifLock && S.t < (w.lockUntil ?? Infinity)) {
      if (w.verif !== w.verifLock) {
        const from = w.verif;
        w.verif = w.verifLock;
        ctx.emit('compute:verif-change', sat, { wid: w.id, from, to: w.verif, reason: 'decision' });
      }
      continue;
    }
    if (w.verifLock) w.verifLock = null;
    const want = chooseVerification(sat, w, flux, belief);
    const cur = VERIF[w.verif].overhead;
    const nxt = VERIF[want.key].overhead;
    if (nxt > cur) {
      const from = w.verif;
      w.verif = want.key;
      w.downSince = null;
      ctx.emit('compute:verif-change', sat, { wid: w.id, from, to: w.verif, reason: 'radiation', flux, undetectedPerHour: want.undetectedPerHour });
    } else if (nxt < cur) {
      if (w.downSince == null) w.downSince = S.t;
      if (S.t - w.downSince >= DOWN_HOLD) {
        const from = w.verif;
        w.verif = want.key;
        w.downSince = null;
        ctx.emit('compute:verif-change', sat, { wid: w.id, from, to: w.verif, reason: 'radiation subsided', flux });
      }
    } else {
      w.downSince = null;
    }
  }
}

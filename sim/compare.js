/* Running the same world under different operators, in lockstep.

   Three copies of one scenario are built from the same seed: one operated by
   Vantage, one by conventional operations that ride a storm out, one by
   conventional operations that power unhardened payloads off during a storm.
   Every random draw in the physics is addressed by (seed, satellite, step,
   channel), so the three see the same particle hits at the same instants:
   the only difference between them is what each operator does. Every
   injection a visitor makes goes into all three. */

import { Simulation } from './engine.js';
import { metrics, contrast } from './metrics.js';

export class Comparison {
  constructor(cfg) {
    this.cfg = cfg;
    this.v = new Simulation({ ...cfg, policy: 'vantage' });
    this.b = new Simulation({ ...cfg, policy: 'baseline', doctrine: 'ride-out' });
    this.p = new Simulation({ ...cfg, policy: 'baseline', doctrine: 'safe-payload' });
  }
  get t() { return this.v.S.t; }
  step() { this.v.step(); this.b.step(); this.p.step(); }
  runFor(sec) { const end = this.t + sec; while (this.t + 1e-9 < end) this.step(); }
  inject(type, sat = null, params = {}) {
    const rec = this.v.inject(type, sat, params);
    this.b.inject(type, sat, params);
    this.p.inject(type, sat, params);
    return rec;
  }
  /* Project all three futures to an absolute time, in chunks so a page can
     keep drawing. Returns an iterator; the final value is the result. */
  *project(untilT, chunkSteps = 120) {
    const sims = [this.v.clone(), this.b.clone(), this.p.clone()];
    const t0 = this.t;
    while (sims[0].S.t + 1e-9 < untilT) {
      for (const s of sims) {
        let n = chunkSteps;
        while (n-- > 0 && s.S.t + 1e-9 < untilT) s.step();
      }
      yield { progress: (sims[0].S.t - t0) / Math.max(1, untilT - t0) };
    }
    const [mv, mb, mp] = sims.map((s) => metrics(s.S));
    return {
      t0, t1: untilT,
      vantage: mv, rideOut: mb, safePayload: mp,
      vsRideOut: contrast(mv, mb), vsSafePayload: contrast(mv, mp),
      sims,
    };
  }
  projectSync(untilT) {
    const it = this.project(untilT, 1e9);
    let r = it.next();
    while (!r.done) r = it.next();
    return r.value;
  }
}

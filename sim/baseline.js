/* Conventional operations: what the same constellation does WITHOUT Vantage.
   This is the comparison every result on the site is measured against, so
   it is built to be a fair, competent version of today's practice, not a
   straw man.

   What it has (identical in both runs, in physics.js):
     - hardware DVFS throttle, thermal trip, rail overcurrent limiter,
       watchdog reboot, undervoltage shed.
   What conventional operations add here:
     - verification fixed at design time (checksums on every workload),
     - onboard FDIR load shed: payload off below 25% battery, back above 45%,
     - a ground team that sees telemetry only during ground-station passes
       and acts after a review:
         tripped processor: restart command at the first pass at least
           20 min after the trip was seen, once the junction is below 60 °C;
         runaway process: noticed as a throughput drop at a pass, killed at
           the first pass at least 30 min later;
         rail current: limit-checked against the datasheet maximum, so a
           micro latch-up below that limit is not noticed;
         corrupted model weights: not noticed (no known-answer testing).
   Two doctrines for space weather:
     - 'ride-out': keep operating through a solar particle event,
     - 'safe-payload': on a solar proton alert (issued 15 min after onset),
       power off the unhardened processors (vendors A and B) at their next
       pass until the alert ends.

   RULES-BASED POLICY. */

import { COMPUTING } from './physics.js';
import { speProfile } from './environment.js';

const REVIEW_TRIP = 1200;
const REVIEW_RUNAWAY = 1800;
const ALERT_DELAY = 900;
const SHED_ON = 0.25, SHED_OFF = 0.45;

export function baselineStep(S, ctx) {
  const groundUp = S.t >= S.groundOutageUntil;
  // space-weather alert, issued per event: a new solar event gets its own
  // alert delay and its own end
  const speKey = S.sw.spe ? S.sw.spe.start : null;
  if (S.ops.alertFor !== speKey) {
    S.ops.alertFor = speKey;
    S.ops.alertAt = null;
    S.ops.alertEndAt = null;
  }
  if (S.sw.spe && S.ops.alertAt == null && S.t >= S.sw.spe.start + ALERT_DELAY) {
    S.ops.alertAt = S.t;
    ctx.emit('ops:spe-alert', null, {});
  }
  const alertActive = S.ops.alertAt != null && speProfile(S.sw, S.t) > 0.1;
  if (S.ops.alertAt != null && !alertActive && !S.ops.alertEndAt) {
    S.ops.alertEndAt = S.t;
    ctx.emit('ops:spe-alert-end', null, {});
  }

  for (const sat of S.sats) {
    const ops = sat.ops || (sat.ops = { tripSeenAt: null, runawaySeenAt: null, shed: false, safed: false });
    const pass = groundUp && sat.contact >= 0;

    // onboard FDIR load shed
    if (!ops.shed && sat.soc < SHED_ON && COMPUTING.has(sat.mode)) {
      ops.shed = true;
      sat.mode = 'off';
      sat.offReason = 'shed';
      ctx.emit('ops:load-shed', sat, { soc: sat.soc });
    } else if (ops.shed && sat.soc > SHED_OFF && sat.mode === 'off' && sat.offReason === 'shed') {
      ops.shed = false;
      sat.mode = sat.onBackup && !sat.backupDead ? 'backup' : 'primary';
      sat.offReason = null;
      ctx.emit('ops:load-restore', sat, { soc: sat.soc });
    }

    // tripped processor: seen at a pass, restarted after review
    if (sat.mode === 'tripped') {
      if (ops.tripSeenAt == null && pass) { ops.tripSeenAt = S.t; ctx.emit('ops:trip-seen', sat, {}); }
      if (ops.tripSeenAt != null && pass && S.t >= ops.tripSeenAt + REVIEW_TRIP && sat.Tj < 60) {
        sat.mode = sat.onBackup && !sat.backupDead ? 'backup' : 'primary';
        ops.tripSeenAt = null;
        ctx.emit('ops:restart', sat, {});
      }
    } else ops.tripSeenAt = null;

    // runaway: a throughput drop the ground team notices at a pass
    if (sat.runawayU > 0) {
      if (ops.runawaySeenAt == null && pass) { ops.runawaySeenAt = S.t; ctx.emit('ops:runaway-seen', sat, {}); }
      if (ops.runawaySeenAt != null && pass && S.t >= ops.runawaySeenAt + REVIEW_RUNAWAY) {
        sat.runawayU = 0;
        ops.runawaySeenAt = null;
        ctx.emit('ops:process-killed', sat, {});
      }
    }

    // space-weather doctrine
    if (S.doctrine === 'safe-payload') {
      const unhardened = sat.vendor === 'A' || sat.vendor === 'B';
      if (alertActive && unhardened && !ops.safed && pass && COMPUTING.has(sat.mode)) {
        ops.safed = true;
        sat.mode = 'off';
        sat.offReason = 'safed';
        for (const w of S.wls) if (w.host === sat.idx && w.state === 'run') { w.state = 'defer'; w.deferUntil = Infinity; w.safedBy = 'ops'; }
        ctx.emit('ops:payload-safed', sat, {});
      } else if (!alertActive && ops.safed && pass) {
        ops.safed = false;
        if (sat.mode === 'off' && sat.offReason === 'safed') { sat.mode = 'primary'; sat.offReason = null; }
        for (const w of S.wls) if (w.host === sat.idx && w.safedBy === 'ops') { w.state = 'run'; w.safedBy = null; }
        ctx.emit('ops:payload-restored', sat, {});
      }
    }

    sat.status = !COMPUTING.has(sat.mode) ? 'fault' : (sat.throttled ? 'watch' : 'nominal');
    sat.note = sat.mode === 'tripped' ? 'Processor tripped' : (sat.mode === 'off' ? (sat.offReason === 'safed' ? 'Payload safed' : 'Payload off') : (sat.throttled ? 'Hardware throttle' : ''));
  }
}

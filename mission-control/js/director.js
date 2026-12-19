/* The guided 60-second scenario.

   The director never scripts an outcome. It runs the guided scenario's
   deterministic world once, off screen, to learn when the engine's own
   events happen (storm onset, first verification change, incident,
   decision, resolution); then it paces the visible run of the SAME world so
   each act lands on its ten-second mark, and writes the narration from live
   engine state. If the engine does something different (a visitor changed
   the seed, the history toggle moved a decision earlier), the acts follow
   the events, not the clock. The one theatrical liberty is the ten-second
   pause at the decision, which is labelled as a pause for review. */

import { Simulation } from '../../sim/engine.js';
import { LIMITS } from '../../sim/hardware.js';
import { heatPath } from '../../sim/maintenance.js';
import { esc, clock, pct, mins, VERIF_LABEL, VERIF_LONG } from './format.js';

export const ACTS = ['Normal operations', 'Radiation event', 'Detection', 'Decision', 'Recovery', 'Results'];
const ACT_WALL = 10;

/* Off-screen run of the same deterministic world to find event times. */
export function probeTimeline(cfg, focus, maxT = 2400) {
  const sim = new Simulation({ ...cfg, policy: 'vantage' });
  const tl = { spe: null, verif: null, open: null, decision: null, close: null, incidentId: null, action: null, target: null };
  sim.on((ev) => {
    const d = ev.data || {};
    if (ev.type === 'fault:injected' && d.type === 'spe' && tl.spe == null) tl.spe = ev.t;
    if (ev.type === 'compute:verif-change' && ev.sat === focus && tl.verif == null && (d.to === 'dmr' || d.to === 'tmr')) tl.verif = ev.t;
    if (ev.type === 'incident:open' && ev.sat === focus && tl.open == null) { tl.open = ev.t; tl.incidentId = d.id; }
    if (ev.type === 'decision' && d.incidentId === tl.incidentId && tl.decision == null) { tl.decision = ev.t; tl.action = d.action; tl.target = d.target; }
    if (ev.type === 'incident:close' && d.id === tl.incidentId && tl.close == null) tl.close = ev.t;
  });
  while (sim.S.t < maxT && tl.close == null) sim.step();
  // fill gaps so pacing stays sane even if the engine took another path
  tl.spe ??= 300;
  tl.verif ??= Math.max(tl.spe + 30, tl.open ?? tl.spe + 60);
  if (tl.verif < tl.spe) tl.verif = tl.spe + 30;
  tl.decision ??= tl.open != null ? tl.open + 60 : tl.verif + 60;
  if (tl.decision < tl.verif) tl.verif = Math.max(tl.spe + 5, tl.decision - 30);
  tl.close ??= tl.decision + 300;
  return tl;
}

export class Director {
  constructor(app) {
    this.app = app;
    this.active = false;
  }

  start(cfg, focus) {
    const t0 = performance.now();
    this.tl = probeTimeline(cfg, focus);
    this.probeMs = performance.now() - t0;
    this.focus = focus;
    this.act = 0;
    this.pending = null; // nothing queued from a previous run
    this.wall = 0;
    this.actWall = 0;
    this.active = true;
    this.notes = { flagged: null, caught: 0, escaped: 0, drops: 0, verif: null, decisionAt: null, transferDone: null, closed: null, closeState: null };
    this.u0 = null; this.p0 = null;
    this.projection = null;
    this.app.select(focus);
    this.app.showTab('sat');
    this.app.globe.follow(focus, 21);
    this.enter(0);
  }

  stop() {
    this.active = false;
    this.app.limitT = null;
    this.app.setHold(false);
    this.app.story.hidden = true;
  }

  /* boundaries of each act in simulated seconds */
  span(act) {
    const tl = this.tl;
    switch (act) {
      case 0: return [0, tl.spe];
      case 1: return [tl.spe, tl.verif];
      case 2: return [tl.verif, tl.decision];
      case 4: return [tl.decision, tl.close];
      default: return null;
    }
  }

  enter(act) {
    this.act = act;
    this.actWall = 0;
    const app = this.app;
    const sp = this.span(act);
    if (sp) {
      const S = app.cmp.v.S;
      const dur = Math.max(5, sp[1] - S.t);
      app.setSpeed(Math.max(1, Math.min(120, dur / ACT_WALL)), true);
      app.limitT = sp[1];
      app.setHold(false);
    }
    if (act === 1) app.globe.follow(this.focus, 17);
    if (act === 2) { app.showTab('sat'); }
    if (act === 3) {
      app.setHold(true);
      app.limitT = this.tl.decision;
      app.showTab('vantage');
    }
    if (act === 4) app.showTab('vantage');
    if (act === 5) {
      app.setHold(true);
      app.limitT = app.cmp.v.S.t;
      app.showTab('results');
      this.projection = app.startProjection();
    }
    this.render();
  }

  onEvent(ev) {
    if (!this.active) return;
    const d = ev.data || {};
    const n = this.notes;
    if (ev.type === 'maint:thermal-degradation' && ev.sat === this.focus) n.flagged = d.ratio;
    if (ev.type === 'compute:sdc-caught') n.caught += 1;
    if (ev.type === 'compute:sdc-escaped') n.escaped += 1;
    if (ev.type === 'transfer:drop') n.drops += 1;
    if (ev.type === 'compute:verif-change' && ev.sat === this.focus && !n.verif && (d.to === 'dmr' || d.to === 'tmr')) n.verif = d;
    if (ev.type === 'transfer:complete') n.transferDone = ev.t;
    if (ev.type === 'incident:close' && d.id === this.tl.incidentId) { n.closed = ev.t; n.closeState = d.state; }
    // follow the engine's events, not the clock
    if (ev.type === 'fault:injected' && d.type === 'spe' && this.act === 0) this.pending = 1;
    if (ev.type === 'compute:verif-change' && ev.sat === this.focus && this.act === 1 && (d.to === 'dmr' || d.to === 'tmr')) this.pending = 2;
    if (ev.type === 'decision' && d.incidentId === this.tl.incidentId && this.act <= 2 && d.n === 1) this.pending = 3;
    if (ev.type === 'incident:close' && d.id === this.tl.incidentId && this.act === 4) this.pending = 5;
  }

  tick(dt) {
    if (!this.active) return;
    this.wall += dt;
    this.actWall += dt;
    const S = this.app.cmp.v.S;
    if (this.pending != null && this.pending > this.act) {
      const next = this.pending;
      this.pending = null;
      // never jump past the decision hold
      this.enter(next === 5 && this.act < 4 ? 4 : next);
      return;
    }
    // reached the end of an act's span without its event: move on
    const sp = this.span(this.act);
    if (sp && S.t >= sp[1] - 1e-9 && this.actWall > 1.5) {
      if (this.act === 0) this.enter(1);
      else if (this.act === 1) this.enter(2);
      else if (this.act === 2) this.enter(3);
      else if (this.act === 4) {
        if (this.notes.closed != null || this.actWall > ACT_WALL + 6) this.enter(5);
        else { this.app.limitT = S.t + 600; }
      }
      return;
    }
    if (this.act === 3 && this.actWall >= ACT_WALL) this.enter(4);
    if (this.act === 5 && this.projection) {
      const done = this.projection.step();
      if (done) this.projection = null;
    }
    this.render();
  }

  /* ---- narration from live state ---- */
  render() {
    const app = this.app;
    const sim = app.cmp.v;
    const S = sim.S;
    const sat = S.sats[this.focus];
    const n = this.notes;
    const wl = S.wls.find((w) => w.host === this.focus && w.crit === 3) || S.wls.find((w) => w.host === this.focus) || S.wls.find((w) => n.verif && w.id === n.verif.wid);
    const inc = S.incidents.find((i) => i.id === this.tl.incidentId);
    const dec = inc && inc.decisions[0];
    let title = ACTS[this.act], text = '', facts = [], chain = null, actions = [];

    const nExposed = S.sats.filter((s) => s.flux.total >= 5).length;
    const delivered = S.wls.reduce((a, w) => a + w.delivered, 0);
    switch (this.act) {
      case 0: {
        const util = S.sats.reduce((a, s) => a + s.tm.util, 0) / S.sats.length;
        const power = S.sats.reduce((a, s) => a + s.tm.pProc, 0);
        title = 'A data center in orbit, running';
        text = `<b>24 satellites</b> in three planes at 650 km, each one a computing node with a processor, radiator, battery and laser crosslinks, running <b>${S.wls.length} AI workloads</b>: wildfire, flood and vessel detection among them. Vantage reads every channel of every satellite. Click any satellite to inspect it.`;
        if (n.flagged) text += ` <b>Already flagged:</b> ${sat.id}'s heat path conducts ${n.flagged.toFixed(1)}x worse than its datasheet. Nothing has failed yet.`;
        facts = [['Computing', `${S.sats.filter((s) => s.mode === 'primary' || s.mode === 'backup').length}/24`], ['Mean utilization', pct(util)], ['Processor power', `${(power / 1000).toFixed(1)} kW`], ['Results delivered', Math.round(delivered).toLocaleString('en-US')]];
        break;
      }
      case 1: {
        title = 'Solar particle event';
        text = `A solar eruption floods the polar caps with energetic protons. <b>${nExposed} satellite${nExposed === 1 ? '' : 's'}</b> ${nExposed === 1 ? 'is' : 'are'} inside the storm now (violet rings). ${sat.id} is flying into it carrying <b>${esc(wl ? wl.name : 'a critical workload')}</b>. A particle strike can flip a bit inside the processor and silently change an AI result: a fire missed, a vessel invented.`;
        facts = [[`${sat.id} flux index`, sat.tm.flux.toFixed(1)], ['Errors caught and recomputed', String(n.caught)], ['Corrupted results delivered', `${n.escaped} (ground truth)`], ['Peak flux in fleet', Math.max(...S.sats.map((s) => s.flux.total)).toFixed(0)]];
        break;
      }
      case 2: {
        const v = n.verif;
        if (this.u0 == null) {
          const ser = sim.series(this.focus, ['util', 'pProc', 'Tj'], this.tl.spe - 60);
          this.u0 = ser.util.length ? ser.util[0] : sat.tm.util;
          this.p0 = ser.pProc.length ? ser.pProc[0] : sat.tm.pProc;
          this.t0 = ser.Tj.length ? ser.Tj[0] : sat.tm.Tj;
        }
        const prog = sat.est && sat.est.prog;
        title = 'Vantage detects the risk and protects the computation';
        text = v
          ? `The upset risk on ${sat.id} crossed the tolerance for a critical workload, so Vantage moved <b>${esc(v.wid)}</b> from ${VERIF_LONG[v.from]} to <b>${VERIF_LONG[v.to]}</b>: every result is now computed twice and compared. That protection is not free. Utilization and power rise, and through a heat path running ${(heatPath(sat, S.t).R / sat.D.Rjp).toFixed(1)}x its datasheet the junction heats.`
          : `Vantage raises verification on the exposed workloads. Utilization and power rise, and the processor heats.`;
        if (prog && (prog.tWarn != null || prog.tTrip != null)) text += ` Thermal prognosis: <b>${prog.tTrip != null ? `thermal trip in ${mins(prog.tTrip)}` : `85 °C limit in ${mins(prog.tWarn)}`}</b> at this load.`;
        if (inc && inc.state === 'confirming') text += ' Incident opened; confirming against the next reading.';
        chain = [
          ['Flux', sat.tm.flux.toFixed(1), sat.tm.flux >= 5 ? 1 : 0],
          ['Verification', VERIF_LABEL[(S.wls.find((w) => w.host === this.focus && w.crit === 3) || {}).verif] || '--', 1],
          ['Utilization', `${pct(this.u0)} to ${pct(sat.tm.util)}`, sat.tm.util > this.u0 + 0.05 ? 1 : 0],
          ['Power', `${Math.round(this.p0)} to ${Math.round(sat.tm.pProc)} W`, sat.tm.pProc > this.p0 + 15 ? 1 : 0],
          ['Junction', `${sat.tm.Tj.toFixed(1)} °C`, sat.tm.Tj >= LIMITS.tWarn ? 2 : (prog && prog.tWarn != null ? 1 : 0)],
        ];
        break;
      }
      case 3: {
        title = 'Decision: compare every recovery strategy';
        if (dec) {
          const valid = dec.options.filter((o) => o.valid && !o.unavailable).length;
          const sel = dec.selected;
          text = `Vantage simulated <b>${dec.options.length} options</b> 30 minutes ahead on its model of this hardware, rejected those that break a hard limit, and ranked the rest. <b>${esc(dec.rationale[0])}</b> ${esc(dec.rationale[2] || '')}`;
          facts = [['Options evaluated', String(dec.options.length)], ['Valid', String(valid)], ['Selected', `${sel.label}${sel.target != null ? ` to ${S.sats[sel.target].id}` : ''}`], ['Predicted reliability', pct(sel.pred && sel.pred.reliability)]];
        } else text = 'Evaluating options.';
        break;
      }
      case 4: {
        const tr = S.transfers.find((x) => x.from === this.focus && x.incidentId === this.tl.incidentId) || S.transfers.find((x) => x.from === this.focus);
        title = 'Recovery';
        const act = inc && inc.actions.length ? inc.actions[inc.actions.length - 1] : null;
        if (tr) {
          const hops = tr.path.length - 1;
          if (tr.state === 'active' || tr.state === 'stalled') {
            text = `Moving <b>${tr.wid}</b>'s ${tr.sizeGB} GB checkpoint to <b>${S.sats[tr.to].id}</b> over ${hops} laser crosslink${hops > 1 ? 's' : ''}. The link budget falls with range and a link can drop and need 30 s to reacquire: ${n.drops} drop${n.drops === 1 ? '' : 's'} so far. ${sat.id} keeps processing until the checkpoint lands.`;
          } else if (tr.state === 'done') {
            text = `<b>${tr.wid}</b> is running on <b>${S.sats[tr.to].id}</b>, with protection matched to the radiation there. ${sat.id} is cooling: <b>${sat.tm.Tj.toFixed(1)} °C</b>.`;
            if (n.closed != null) text += ` Incident ${n.closeState}; the full record (conditions, options, action, measured outcome) is now in the incident database.`;
          } else text = `Transfer ${tr.state}. Vantage re-plans from the current state.`;
          facts = [['Transferred', pct(tr.sentGB / tr.sizeGB)], ['Route', tr.path.map((i) => S.sats[i].id.slice(4)).join(' > ')], ['Link drops', String(n.drops)], [`${sat.id} junction`, `${sat.tm.Tj.toFixed(1)} °C`]];
        } else {
          text = act ? `Executing: ${esc(act.action)}. ${sat.id} junction ${sat.tm.Tj.toFixed(1)} °C.` : 'Executing the selected action.';
          if (n.closed != null) text += ` Incident ${n.closeState}.`;
          facts = [[`${sat.id} junction`, `${sat.tm.Tj.toFixed(1)} °C`], ['Utilization', pct(sat.tm.util)]];
        }
        break;
      }
      case 5: {
        title = 'With and without Vantage';
        const r = app.lastResults;
        if (!r) {
          text = `Running the rest of the orbit three ways: with Vantage, with conventional operations riding the storm out, and with conventional operations powering unhardened payloads off. Same seed, same storm, same particle hits. ${pct(app.projectionProgress || 0)} simulated.`;
        } else {
          const c = r.vsRideOut;
          text = `One full orbit, measured. With Vantage: <b>${c.errorsDelivered.a.toFixed(0)}</b> corrupted results reached users against <b>${c.errorsDelivered.b.toFixed(0)}</b>; <b>${Math.round(c.dataLost.a)}</b> mission inputs lost against <b>${Math.round(c.dataLost.b)}</b>; ${c.trips.a} thermal trips against ${c.trips.b}. It cost <b>${Math.round(c.energyWh.a - c.energyWh.b)} Wh</b> more energy. Every figure is in the Results panel, with the conventional storm doctrine alongside.`;
          facts = [['Critical results', `${Math.round(c.critCompleted.a)} vs ${Math.round(c.critCompleted.b)}`], ['Downtime', `${c.downtimeMin.a.toFixed(0)} vs ${c.downtimeMin.b.toFixed(0)} min`], ['Lowest health', `${pct(c.healthMin.a, 2)} vs ${pct(c.healthMin.b, 2)}`]];
          actions = [['sandbox', 'Explore the sandbox'], ['replay', 'Replay'], ['reliability', 'How it learns']];
        }
        break;
      }
      default: break;
    }
    const progress = this.act === 3 || this.act === 5
      ? Math.min(1, this.actWall / ACT_WALL)
      : (() => { const sp = this.span(this.act); return sp ? Math.min(1, (S.t - sp[0]) / Math.max(1, sp[1] - sp[0])) : 0; })();
    app.story.set({ act: this.act, title, text, facts, chain, progress, paused: this.act === 3, actions, probeMs: this.probeMs });
  }
}

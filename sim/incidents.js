/* The incident database. Every incident Vantage handles is closed into a
   structured record: what failed, the conditions before it, what Vantage
   diagnosed, every option it evaluated with its prediction, what it chose
   and why, what actually happened, how far the prediction was off, and the
   evidence the record adds about the hardware. The Reliability Engine learns
   from these records (learning.js).

   Every record produced on this site is SIMULATED. Records carry
   `simulated: true` and a `source` saying where they were generated. No
   record here describes a real spacecraft. */

import { PROFILES } from './hardware.js';
import { VERIF } from './workloads.js';
import { satName } from './state.js';

export const SCHEMA = 'vantage.incident/1';
const STORE_KEY = 'vantage.incidents.v1';
const STORE_CAP = 400;

const r1 = (x) => (x == null || !isFinite(x) ? null : Math.round(x * 10) / 10);
const r3 = (x) => (x == null || !isFinite(x) ? null : Math.round(x * 1000) / 1000);

function compactPred(p) {
  if (!p) return null;
  return {
    reliability: r3(p.reliability), thru: r3(p.thru), energyWh: r1(p.energyWh), recoverySec: p.recoverySec,
    peakTj: r1(p.peakTj), pTrip: r3(p.pTrip), lost3Frac: r3(p.lost3Frac), undet3: r3(p.undet3), margin: r3(p.margin),
    minSoc: r3(p.minSoc), transferMin: p.transfer && p.transfer.end != null ? r1(p.transfer.end / 60) : null,
  };
}

/* What this record teaches, in words built from its numbers. */
export function lessons(inc) {
  const out = [];
  const o = inc.outcome || {};
  const ev = inc.evidence || {};
  const last = inc.decisions[inc.decisions.length - 1];
  const sel = last && last.selected;
  for (const a of inc.actions) {
    if (a.status === 'failed' && a.action === 'backup' && !a.interrupted) {
      const ds = PROFILES[inc.vendor].datasheet.backup;
      out.push(`Spare processor failed to start. The datasheet gives ${Math.round((ds ? ds.pStart : 0) * 100)}% start reliability; this failure is recorded against Vendor ${inc.vendor} spares and lowers the estimate future decisions use.`);
    }
    if (a.status === 'failed' && a.action === 'transfer') out.push('Transfer aborted when the route was lost. Recorded against the routing model.');
  }
  if (ev.link && ev.link.transfers) {
    if (ev.link.drops > ev.link.exp + 1) out.push(`${ev.link.drops} crosslink drops at long range where the link model expected ${ev.link.exp.toFixed(2)}. This raises the long-range drop estimate, so future transfer times are predicted longer.`);
    else out.push(`Crosslink behaved as modelled (${ev.link.drops} drop${ev.link.drops === 1 ? '' : 's'}, ${ev.link.exp.toFixed(2)} expected).`);
  }
  if (ev.sdc && ev.sdc.exp > 0.3) {
    const ratio = ev.sdc.obs / ev.sdc.exp;
    if (ratio > 1.3) out.push(`Verification caught ${ev.sdc.obs} corruptions where the datasheet upset rate predicts ${ev.sdc.exp.toFixed(1)}: Vendor ${inc.vendor} hardware is upsetting more often in orbit than on paper. Raises the radiation guard's protection thresholds for this vendor.`);
    else out.push(`Caught corruptions ${ev.sdc.obs} against ${ev.sdc.exp.toFixed(1)} expected from the datasheet.`);
  }
  if (ev.reboots && ev.reboots.length) {
    const m = ev.reboots.reduce((s, r) => s + r.sec / r.datasheet, 0) / ev.reboots.length;
    if (m > 1.15) out.push(`Watchdog reboots took ${m.toFixed(1)}x the datasheet time. Raises predicted downtime per functional interrupt.`);
  }
  if (o.error && o.error.peakTj != null && Math.abs(o.error.peakTj) > 2) out.push(`Peak junction ${r1(o.peakTj)} °C against ${r1(o.predicted && o.predicted.peakTj)} °C predicted.`);
  if (sel && sel.action === 'continue' && inc.state !== 'resolved') out.push('Continuing was not enough. A similar incident should weigh active options higher.');
  if (inc.state === 'escalated') out.push('No valid action existed. The record documents why each option was rejected, for the operator and for fleet planning (spares, crosslinks, thermal margin).');
  if (!out.length) out.push('Outcome matched the prediction. The record adds supporting evidence for the current models.');
  return out;
}

/* Close an engine incident into a database record. */
export function toRecord(inc, meta = {}) {
  const sat = { id: inc.satId };
  const opts = (d) => d.options.map((o) => ({
    action: o.action, label: o.label, target: o.target != null ? satName(o.target) : null,
    valid: o.valid, violation: o.violations && o.violations.length ? o.violations[0] : null,
    unavailable: o.unavailable, utility: r1(o.utility), rank: o.rank, pred: compactPred(o.pred),
  }));
  return {
    schema: SCHEMA,
    id: `${meta.source || 'sim'}-${meta.seed ?? 0}-${meta.episode ?? 0}-${inc.id}`,
    simulated: true,
    source: meta.source || 'simulated',
    scenario: meta.scenario || null,
    seed: meta.seed ?? null,
    episode: meta.episode ?? null,
    recordedAt: meta.recordedAt || null,
    sat: sat.id,
    vendor: inc.vendor,
    arch: inc.arch,
    kind: inc.kind,
    title: inc.title,
    state: inc.state,
    timeline: { opened: inc.openedAt, confirmed: inc.confirmedAt, decided: inc.decidedAt, closed: inc.closedAt },
    conditions: inc.conditions ? {
      flux: r1(inc.conditions.flux), radiationSource: inc.conditions.radiationSource, mlat: r1(inc.conditions.mlat),
      lat: r1(inc.conditions.lat), lon: r1(inc.conditions.lon), sunlit: inc.conditions.sunlit,
      Tj: r1(inc.conditions.Tj), Tp: r1(inc.conditions.Tp), pProc: r1(inc.conditions.pProc), util: r3(inc.conditions.util),
      soc: r3(inc.conditions.soc), mode: inc.conditions.mode, RjpRatio: r3(inc.conditions.RjpRatio), RjpRate: r3(inc.conditions.RjpRate ?? 0),
      arrayW: r1(inc.conditions.arrayW), battWh: r1(inc.conditions.battWh), health: r3(inc.conditions.health),
      workloads: inc.conditions.workloads.map((w) => ({ name: w.name, crit: w.crit, verif: VERIF[w.verif].short })),
    } : null,
    precursors: (inc.precursors || []).slice(-12).map((p) => ({ t: p.t, type: p.type, detail: precursorText(p) })),
    diagnosis: inc.diagnosis,
    components: inc.components,
    decisions: inc.decisions.map((d) => ({
      at: d.at, reason: d.reason, kind: d.kind, noValid: d.noValid, priorities: d.priorities,
      learnedApplied: d.learnedApplied, rationale: d.rationale, selectedIndex: d.selectedIndex, options: opts(d),
    })),
    actions: inc.actions.map((a) => ({ t: a.t, action: a.action, label: a.label, target: a.target != null ? satName(a.target) : null, status: a.status, doneAt: a.doneAt, failReason: a.failReason, ...(a.interrupted ? { interrupted: true } : {}) })),
    outcome: inc.outcome ? {
      success: inc.outcome.success, recoverySec: inc.outcome.recoverySec, peakTj: r1(inc.outcome.peakTj), tripped: inc.outcome.tripped,
      focusLost: r1(inc.outcome.focus && inc.outcome.focus.lost), focusCorrupt: r1(inc.outcome.focus && inc.outcome.focus.corrupt),
      energyWh: r1(inc.outcome.energyWh), predicted: inc.outcome.predicted ? {
        reliability: r3(inc.outcome.predicted.reliability), recoverySec: inc.outcome.predicted.recoverySec, peakTj: r1(inc.outcome.predicted.peakTj),
      } : null,
      error: inc.outcome.error ? { recoverySec: inc.outcome.error.recoverySec, peakTj: r1(inc.outcome.error.peakTj) } : null,
      note: inc.outcome.note || null,
    } : null,
    evidence: inc.evidence,
    truth: inc.truth ? { faults: inc.truth.faults.map((f) => f.type), matched: inc.truth.matched } : null,
    reevaluations: inc.reevaluations || 0,
    lessons: lessons(inc),
  };
}

function precursorText(p) {
  const d = p.data || {};
  switch (p.type) {
    case 'compute:verif-change': return `${d.wid} verification ${VERIF[d.from] ? VERIF[d.from].short : d.from} to ${VERIF[d.to] ? VERIF[d.to].short : d.to} (${d.reason}${d.flux != null ? `, flux ${d.flux.toFixed(0)}` : ''})`;
    case 'maint:thermal-degradation': return `Heat path flagged at ${d.ratio.toFixed(1)}x datasheet resistance`;
    case 'maint:thermal-trend': return `Heat path still degrading: resistance doubling every ${d.doubling}`;
    case 'thermal:throttle': return `Hardware throttle at ${d.Tj.toFixed(0)} °C`;
    case 'compute:sdc-caught': return `Corruption caught on ${d.wid} by ${VERIF[d.verif] ? VERIF[d.verif].short : d.verif}`;
    case 'compute:sefi': return `Functional interrupt, watchdog reboot`;
    case 'maint:kat-fail': return `Known-answer test failed on ${d.wid}`;
    case 'compute:buffer-overflow': return `Input buffer overflow on ${d.wid}`;
    case 'power:undervoltage': return 'Bus undervoltage';
    case 'transfer:complete': return `Received ${d.wid}`;
    default: return p.type;
  }
}

/* ------------------------------------------------------------------ */
/* Similar incidents: nearest neighbours on the conditions that drove   */
/* the incident. Used to explain a decision with precedent.             */
/* ------------------------------------------------------------------ */

function features(rec) {
  const c = rec.conditions || {};
  return {
    kind: rec.kind,
    vendor: rec.vendor,
    lflux: Math.log10(Math.max(1, c.flux || 1)),
    Tj: (c.Tj ?? 40) / 20,
    util: (c.util ?? 0.5) * 3,
    rjp: Math.min(5, c.RjpRatio ?? 1),
    soc: (c.soc ?? 0.8) * 3,
  };
}

export function similar(rec, corpus, k = 3) {
  const f = features(rec);
  const scored = [];
  for (const r of corpus) {
    if (r.id === rec.id || !r.conditions) continue;
    const g = features(r);
    let d = (f.lflux - g.lflux) ** 2 + (f.Tj - g.Tj) ** 2 + (f.util - g.util) ** 2 + (f.rjp - g.rjp) ** 2 + (f.soc - g.soc) ** 2;
    if (f.kind !== g.kind) d += 4;
    if (f.vendor !== g.vendor) d += 1;
    scored.push({ rec: r, distance: Math.sqrt(d) });
  }
  scored.sort((a, b) => a.distance - b.distance);
  return scored.slice(0, k);
}

/* What happened with each action across a set of records. */
export function actionStats(records) {
  const out = {};
  for (const r of records) {
    for (const a of r.actions || []) {
      const s = out[a.action] || (out[a.action] = { tried: 0, done: 0, failed: 0, incidentsResolved: 0 });
      s.tried += 1;
      if (a.status === 'done') s.done += 1;
      if (a.status === 'failed') s.failed += 1;
    }
    const last = r.actions && r.actions[r.actions.length - 1];
    if (last && r.state === 'resolved') out[last.action].incidentsResolved += 1;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Browser persistence for incidents generated on this device.          */
/* ------------------------------------------------------------------ */

/* The browser's storage, or null. Just reading `localStorage` throws when
   the browser blocks storage for the site, so it is read inside a try. */
function browserStorage() {
  try { return typeof localStorage !== 'undefined' && localStorage ? localStorage : null; } catch { return null; }
}

export class IncidentStore {
  constructor(storage) {
    this.storage = storage !== undefined ? storage : browserStorage();
    // false: records live for this visit only (no storage available)
    this.persistent = !!this.storage;
    this.records = [];
    this.load();
  }
  read() {
    if (!this.storage) return null;
    try {
      const raw = this.storage.getItem(STORE_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter((r) => r && r.schema === SCHEMA) : [];
    } catch { return null; }
  }
  load() {
    const arr = this.read();
    if (arr) this.records = arr;
  }
  /* Merge with what is stored now, by record id, then apply the cap and
     write once. Another tab may have added records since this one loaded;
     writing this tab's snapshot over them would erase them. */
  save() {
    if (!this.storage) return;
    const merged = this.read() || [];
    const have = new Set(merged.map((r) => r.id));
    for (const r of this.records) if (!have.has(r.id)) { merged.push(r); have.add(r.id); }
    const kept = merged.slice(-STORE_CAP);
    try {
      this.storage.setItem(STORE_KEY, JSON.stringify(kept));
      this.records = kept;
    } catch { /* quota: keep in memory */ }
  }
  add(rec) {
    if (this.records.some((r) => r.id === rec.id)) return;
    this.records.push(rec);
    if (this.records.length > STORE_CAP) this.records.splice(0, this.records.length - STORE_CAP);
    this.save();
  }
  clear() {
    this.records = [];
    if (!this.storage) return;
    try { this.storage.setItem(STORE_KEY, '[]'); } catch { /* nothing stored */ }
  }
  all() { return this.records.slice(); }
  exportJSON() { return JSON.stringify({ schema: SCHEMA, simulated: true, exported: this.records.length, records: this.records }, null, 1); }
}

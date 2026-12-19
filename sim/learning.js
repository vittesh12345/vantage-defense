/* The Reliability Engine's learning mechanism. EXPERIMENTAL LEARNING.

   What it learns: four physical quantities a datasheet routinely gets wrong
   and that decide whether a recovery decision is right.
     - in-orbit upset rate, per vendor (scale on the datasheet rate),
     - watchdog reboot time, per vendor,
     - cold-spare start reliability, per vendor,
     - crosslink drop rate at long range (scale on the link model).

   How: conjugate Bayesian updating from the evidence closed incident records
   carry (counts against modelled exposure, successes against attempts). A
   posterior with no evidence is exactly the datasheet, so the policy starts
   from what the vendor says and moves only as far as the evidence pushes it.
   The posteriors feed the look-ahead model and the radiation guard through
   belief.js; nothing else changes. This is statistics on a structured
   incident history, not a neural network, and it is labelled that way.

   Every record it learns from on this site is simulated. */

import { PROFILES, LINK } from './hardware.js';
import { exp, log } from './dmath.js';

export const PRIOR = Object.freeze({
  seu: { a: 4, b: 4 },        // Gamma on the upset-rate scale: mean 1, CV 0.5
  link: { a: 4, b: 4 },       // Gamma on the long-range drop-rate scale
  reboot: { n0: 2 },          // pseudo-observations at the datasheet value (log scale)
  backup: { strength: 6 },    // Beta pseudo-observations at the datasheet start reliability
});

export const VENDORS = ['A', 'B', 'C'];

/* Sufficient statistics: everything the posterior needs, additive across
   record sets (so a shipped corpus and a browser's own records combine). */
export function emptyStats() {
  const vendors = {};
  for (const v of VENDORS) vendors[v] = { n: 0, sdcObs: 0, sdcExp: 0, rebootLog: 0, rebootN: 0, backupOk: 0, backupFail: 0, satHours: 0 };
  return { n: 0, exposure: 0, vendors, link: { n: 0, drops: 0, exp: 0 } };
}

export function addRecord(st, rec) {
  if (rec.schema === 'vantage.exposure/1') {
    const v = st.vendors[rec.vendor];
    if (!v) return st;
    v.sdcObs += rec.sdc.obs; v.sdcExp += rec.sdc.exp;
    for (const r of rec.reboots || []) { v.rebootLog += log(r.sec / r.datasheet); v.rebootN += 1; }
    v.satHours = (v.satHours || 0) + (rec.satHours || 0);
    st.exposure = (st.exposure || 0) + 1;
    return st;
  }
  const ev = rec.evidence;
  if (!ev || !st.vendors[ev.vendor]) return st;
  const v = st.vendors[ev.vendor];
  st.n += 1;
  v.n += 1;
  if (ev.sdc) { v.sdcObs += ev.sdc.obs; v.sdcExp += ev.sdc.exp; }
  for (const r of ev.reboots || []) { v.rebootLog += log(r.sec / r.datasheet); v.rebootN += 1; }
  for (const ok of ev.backup || []) { if (ok) v.backupOk += 1; else v.backupFail += 1; }
  if (ev.link && ev.link.transfers) { st.link.n += ev.link.transfers; st.link.drops += ev.link.drops; st.link.exp += ev.link.exp; }
  return st;
}

export function statsOf(records) {
  const st = emptyStats();
  for (const r of records) addRecord(st, r);
  return st;
}

export function mergeStats(a, b) {
  const st = emptyStats();
  for (const s of [a, b]) {
    if (!s) continue;
    st.n += s.n;
    st.exposure += s.exposure || 0;
    for (const v of VENDORS) for (const k of Object.keys(st.vendors[v])) st.vendors[v][k] += s.vendors[v][k] || 0;
    for (const k of Object.keys(st.link)) st.link[k] += s.link[k];
  }
  return st;
}

/* Gamma(shape a, rate b) quantile, Wilson-Hilferty. */
function gammaQ(a, b, z) {
  const k = 2 * a;
  const c = 2 / (9 * k);
  const w = 1 - c + z * Math.sqrt(c);
  return Math.max(0, k * (w * w * w) / (2 * b));
}

const Z90 = 1.6449;

export function posterior(st) {
  const vendors = {};
  for (const key of VENDORS) {
    const v = st.vendors[key];
    const ds = PROFILES[key].datasheet;
    const a = PRIOR.seu.a + v.sdcObs, b = PRIOR.seu.b + v.sdcExp;
    const rebootMean = v.rebootLog / (v.rebootN + PRIOR.reboot.n0);
    const out = {
      n: v.n,
      seuScale: a / b,
      seuCI: [gammaQ(a, b, -Z90), gammaQ(a, b, Z90)],
      sdcObs: v.sdcObs, sdcExp: v.sdcExp,
      rebootScale: exp(rebootMean),
      rebootN: v.rebootN,
      satHours: v.satHours || 0,
    };
    if (ds.backup) {
      const s = PRIOR.backup.strength;
      const ba = s * ds.backup.pStart + v.backupOk, bb = s * (1 - ds.backup.pStart) + v.backupFail;
      const m = ba / (ba + bb);
      const sd = Math.sqrt(m * (1 - m) / (ba + bb + 1));
      out.backupPStart = m;
      out.backupCI = [Math.max(0, m - Z90 * sd), Math.min(1, m + Z90 * sd)];
      out.backupN = v.backupOk + v.backupFail;
      out.backupFail = v.backupFail;
    }
    vendors[key] = out;
  }
  const la = PRIOR.link.a + st.link.drops, lb = PRIOR.link.b + st.link.exp;
  return {
    n: st.n,
    exposure: st.exposure || 0,
    vendors,
    link: { hazardScaleLong: la / lb, ci: [gammaQ(la, lb, -Z90), gammaQ(la, lb, Z90)], drops: st.link.drops, exp: st.link.exp, n: st.link.n },
  };
}

export function learn(records) { return posterior(statsOf(records)); }

/* The hidden truth the simulator uses, for scoring the learning experiment
   only. The policy never reads this. */
export function hiddenTruth() {
  const out = { vendors: {}, link: { hazardScaleLong: LINK.truthHazardScaleLong } };
  for (const key of VENDORS) {
    const p = PROFILES[key];
    const s = p.truthScale || {};
    out.vendors[key] = {
      seuScale: s.seuRate || 1,
      rebootScale: s.rebootSec || 1,
      backupPStart: p.datasheet.backup ? Math.min(1, p.datasheet.backup.pStart * (s.backupPStart || 1)) : null,
    };
  }
  return out;
}

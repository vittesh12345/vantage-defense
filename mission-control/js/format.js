/* Formatting helpers. Every figure on the page passes through these so the
   units and precision are the same everywhere. */

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function clock(t) {
  const s = Math.max(0, Math.floor(t));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`;
}
export const tplus = (t) => `T+${clock(t)}`;
export function utc(epochMs, t) {
  const d = new Date(epochMs + t * 1000);
  return d.toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
}
export const pct = (x, d = 0) => (x == null || !isFinite(x) ? '--' : `${(x * 100).toFixed(d)}%`);
export const num = (x, d = 0) => (x == null || !isFinite(x) ? '--' : Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
export const degC = (x, d = 1) => (x == null || !isFinite(x) ? '--' : `${x.toFixed(d)} °C`);
export const watts = (x) => (x == null || !isFinite(x) ? '--' : `${x.toFixed(0)} W`);
export const wh = (x) => (x == null || !isFinite(x) ? '--' : `${num(x, 0)} Wh`);
export function mins(sec) {
  if (sec == null || !isFinite(sec)) return '--';
  if (sec < 90) return `${Math.round(sec)} s`;
  return `${(sec / 60).toFixed(1)} min`;
}
export const VERIF_LABEL = { none: 'None', abft: 'ABFT', dmr: 'DMR', tmr: 'TMR' };
import { term } from './glossary.js';
/* The same, as HTML with the acronym as a glossary term. */
export const VERIF_HTML = {
  none: 'no verification',
  abft: `checksum validation (${term('abft', 'ABFT')})`,
  dmr: `duplicate and compare (${term('dmr', 'DMR')})`,
  tmr: `triple vote (${term('tmr', 'TMR')})`,
};
export const VERIF_LONG = {
  none: 'no verification',
  abft: 'checksum validation (ABFT)',
  dmr: 'duplicate and compare (DMR)',
  tmr: 'triple vote (TMR)',
};
export const MODE_LABEL = {
  primary: 'Primary', backup: 'Spare', 'backup-start': 'Starting spare', 'power-cycle': 'Power cycle',
  rebooting: 'Rebooting', tripped: 'Thermal trip', off: 'Off',
};
export const STATE_TONE = {
  confirming: 'watch', deciding: 'watch', 'awaiting-approval': 'watch', acting: 'watch',
  resolved: 'nominal', failed: 'fault', escalated: 'fault', unresolved: 'fault', dismissed: 'none',
};
export const STATE_LABEL = {
  confirming: 'Confirming', deciding: 'Deciding', 'awaiting-approval': 'Awaiting approval', acting: 'Acting',
  resolved: 'Resolved', failed: 'Failed', escalated: 'Escalated', unresolved: 'Open at end', dismissed: 'Dismissed',
};
export const CRIT_LABEL = { 3: 'Critical', 2: 'Important', 1: 'Routine' };

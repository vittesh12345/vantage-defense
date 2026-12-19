/* What the Vantage policy believes about a satellite: the datasheet, the
   live estimates from its own telemetry, and whatever the incident history
   has taught it about this vendor's hardware. The look-ahead model runs on
   these parameters, never on the hidden truth. */

export function vendorKnowledge(S, vendor) {
  return (S.learned && S.learned.vendors && S.learned.vendors[vendor]) || null;
}

export function beliefParams(S, sat) {
  const D = sat.D;
  const L = vendorKnowledge(S, sat.vendor) || {};
  const e = sat.est;
  return {
    ...D,
    seuRate: D.seuRate * (L.seuScale ?? 1),
    rebootSec: D.rebootSec * (L.rebootScale ?? 1),
    Rjp: e ? e.Rjp : D.Rjp,
    arrayW: e ? e.arrayW : D.arrayW,
    battWh: e ? e.battWh : D.battWh,
    backup: D.backup ? { ...D.backup, pStart: L.backupPStart ?? D.backup.pStart } : null,
  };
}

export function linkHazardScale(S) {
  return (S.learned && S.learned.link && S.learned.link.hazardScaleLong) || 1;
}

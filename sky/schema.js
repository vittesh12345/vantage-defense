/* Snapshot schemas for data/live/. Shared by the pipeline (Node), the tests and
   the browser, so one definition decides what a valid snapshot is.

   Three file kinds:
     vantage.live-manifest/1   what was fetched, when, from where, and its status
     vantage.gp/1              element sets, compact columns, OMM field names
     vantage.spaceweather/1    NOAA SWPC values with their time tags

   A validator returns a list of problems; an empty list means valid. */

export const GP_SCHEMA = 'vantage.gp/1';
export const SW_SCHEMA = 'vantage.spaceweather/1';
export const MANIFEST_SCHEMA = 'vantage.live-manifest/1';

/* Column order of a vantage.gp/1 row. The names are the OMM / CelesTrak JSON
   names, so a row turns back into an OMM record by zipping it with this list. */
export const GP_FIELDS = Object.freeze([
  'NORAD_CAT_ID', 'OBJECT_NAME', 'OBJECT_ID', 'EPOCH', 'MEAN_MOTION', 'ECCENTRICITY', 'INCLINATION',
  'RA_OF_ASC_NODE', 'ARG_OF_PERICENTER', 'MEAN_ANOMALY', 'BSTAR', 'MEAN_MOTION_DOT', 'MEAN_MOTION_DDOT', 'GROUPS',
]);

/* Selectable groups. bit is the position in a row's GROUPS bitmask. */
export const GROUPS = Object.freeze([
  { key: 'stations', bit: 0, label: 'Space stations', how: 'CelesTrak group "stations"' },
  { key: 'weather', bit: 1, label: 'Weather', how: 'CelesTrak group "weather"' },
  { key: 'resource', bit: 2, label: 'Earth observation', how: 'CelesTrak group "resource"' },
  { key: 'iridium', bit: 3, label: 'Iridium', how: 'Active objects named IRIDIUM' },
  { key: 'oneweb', bit: 4, label: 'OneWeb', how: 'Active objects named ONEWEB' },
  { key: 'starlink', bit: 5, label: 'Starlink', how: 'Active objects named STARLINK' },
  { key: 'leo', bit: 6, label: 'Active LEO', how: 'CelesTrak group "active" with a period under 128 minutes' },
]);
export const GROUP_BIT = Object.freeze(Object.fromEntries(GROUPS.map((g) => [g.key, 1 << g.bit])));

/* Low Earth orbit: period under 128 minutes, i.e. mean motion above 11.25 rev/day. */
export const LEO_MIN_MEAN_MOTION = 11.25;

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z?$/;
const isIso = (s) => typeof s === 'string' && ISO_RE.test(s) && !Number.isNaN(Date.parse(s.endsWith('Z') ? s : `${s}Z`));
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

function checkSource(src, where, out) {
  if (!src || typeof src !== 'object') { out.push(`${where}: source missing`); return; }
  if (typeof src.name !== 'string' || !src.name) out.push(`${where}: source.name missing`);
  if (typeof src.url !== 'string' || !/^https:\/\//.test(src.url)) out.push(`${where}: source.url must be https`);
}

/* One OMM record (as CelesTrak serves it) before it goes into a snapshot. */
export function validateOmm(o) {
  const p = [];
  if (!o || typeof o !== 'object') return ['not an object'];
  if (!Number.isInteger(o.NORAD_CAT_ID) || o.NORAD_CAT_ID <= 0) p.push('NORAD_CAT_ID');
  if (typeof o.OBJECT_NAME !== 'string' || !o.OBJECT_NAME.trim()) p.push('OBJECT_NAME');
  if (!isIso(o.EPOCH)) p.push('EPOCH');
  if (!isNum(o.MEAN_MOTION) || o.MEAN_MOTION <= 0 || o.MEAN_MOTION > 20) p.push('MEAN_MOTION');
  if (!isNum(o.ECCENTRICITY) || o.ECCENTRICITY < 0 || o.ECCENTRICITY >= 1) p.push('ECCENTRICITY');
  if (!isNum(o.INCLINATION) || o.INCLINATION < 0 || o.INCLINATION > 180) p.push('INCLINATION');
  for (const k of ['RA_OF_ASC_NODE', 'ARG_OF_PERICENTER', 'MEAN_ANOMALY']) {
    if (!isNum(o[k]) || o[k] < 0 || o[k] > 360) p.push(k);
  }
  for (const k of ['BSTAR', 'MEAN_MOTION_DOT', 'MEAN_MOTION_DDOT']) if (!isNum(o[k])) p.push(k);
  return p;
}

export function validateGp(doc) {
  const p = [];
  if (!doc || doc.schema !== GP_SCHEMA) return [`schema must be ${GP_SCHEMA}`];
  checkSource(doc.source, 'gp', p);
  if (typeof doc.part !== 'string' || !doc.part) p.push('part missing');
  if (!isIso(doc.fetchedAt)) p.push('fetchedAt must be an ISO time');
  if (!Array.isArray(doc.fields) || doc.fields.join() !== GP_FIELDS.join()) p.push('fields must equal GP_FIELDS');
  if (!Array.isArray(doc.rows)) return [...p, 'rows missing'];
  if (doc.count !== doc.rows.length) p.push(`count ${doc.count} does not match ${doc.rows.length} rows`);
  const seen = new Set();
  let eMin = Infinity, eMax = -Infinity;
  const allBits = GROUPS.reduce((a, g) => a | (1 << g.bit), 0);
  doc.rows.forEach((row, i) => {
    if (!Array.isArray(row) || row.length !== GP_FIELDS.length) { p.push(`row ${i}: expected ${GP_FIELDS.length} columns`); return; }
    const o = rowToOmm(row);
    const bad = validateOmm(o);
    if (bad.length) p.push(`row ${i} (${o.NORAD_CAT_ID}): ${bad.join(', ')}`);
    if (seen.has(o.NORAD_CAT_ID)) p.push(`row ${i}: duplicate NORAD_CAT_ID ${o.NORAD_CAT_ID}`);
    seen.add(o.NORAD_CAT_ID);
    if (!Number.isInteger(o.GROUPS) || o.GROUPS <= 0 || (o.GROUPS & ~allBits)) p.push(`row ${i}: GROUPS bitmask`);
    if (typeof o.OBJECT_ID !== 'string') p.push(`row ${i}: OBJECT_ID`);
    const e = Date.parse(`${o.EPOCH}Z`);
    if (e < eMin) eMin = e;
    if (e > eMax) eMax = e;
  });
  if (doc.rows.length) {
    if (!isIso(doc.epochMin) || !isIso(doc.epochMax)) p.push('epochMin / epochMax missing');
    else if (Math.abs(Date.parse(doc.epochMin) - eMin) > 1 || Math.abs(Date.parse(doc.epochMax) - eMax) > 1) p.push('epochMin / epochMax do not match the rows');
    if (Date.parse(doc.epochMax) > Date.parse(doc.fetchedAt) + 86400000) p.push('an element epoch is more than a day after the fetch');
  }
  if (p.length > 50) return [...p.slice(0, 50), `${p.length - 50} more`];
  return p;
}

export function rowToOmm(row) {
  const o = {};
  for (let i = 0; i < GP_FIELDS.length; i++) o[GP_FIELDS[i]] = row[i];
  return o;
}

export function ommToRow(o, groups) {
  return GP_FIELDS.map((k) => (k === 'GROUPS' ? groups : k === 'OBJECT_ID' ? (o.OBJECT_ID || '') : o[k]));
}

/* --- space weather -------------------------------------------------------- */
const SERIES_KEYS = {
  protons: { unit: 'pfu', min: 0, max: 1e7 },
  kp: { unit: 'Kp', min: 0, max: 9 },
  windSpeed: { unit: 'km/s', min: 0, max: 3000 },
  windDensity: { unit: 'p/cm3', min: 0, max: 1000 },
  bz: { unit: 'nT', min: -500, max: 500 },
};

export function validateSpaceWeather(doc) {
  const p = [];
  if (!doc || doc.schema !== SW_SCHEMA) return [`schema must be ${SW_SCHEMA}`];
  checkSource(doc.source, 'spaceweather', p);
  if (!isIso(doc.fetchedAt)) p.push('fetchedAt must be an ISO time');
  if (!doc.series || typeof doc.series !== 'object') return [...p, 'series missing'];
  for (const [k, spec] of Object.entries(SERIES_KEYS)) {
    const s = doc.series[k];
    if (!s) { p.push(`series.${k} missing`); continue; }
    if (s.unit !== spec.unit) p.push(`series.${k}.unit must be ${spec.unit}`);
    if (typeof s.url !== 'string' || !/^https:\/\//.test(s.url)) p.push(`series.${k}.url`);
    if (!Array.isArray(s.points)) { p.push(`series.${k}.points missing`); continue; }
    // proton flux and Kp drive the radiation model: a snapshot without them is not usable
    if ((k === 'protons' || k === 'kp') && !s.points.length) p.push(`series.${k} is empty`);
    let last = -Infinity;
    s.points.forEach(([t, v], i) => {
      if (!isIso(t)) p.push(`series.${k}[${i}] time`);
      else {
        const ms = Date.parse(t);
        if (ms < last) p.push(`series.${k}[${i}] out of order`);
        last = ms;
      }
      if (!isNum(v) || v < spec.min || v > spec.max) p.push(`series.${k}[${i}] value ${v}`);
    });
    if (s.latest != null) {
      if (!Array.isArray(s.latest) || !isIso(s.latest[0]) || !isNum(s.latest[1])) p.push(`series.${k}.latest`);
    }
  }
  if (!Array.isArray(doc.alerts)) p.push('alerts must be a list');
  else doc.alerts.forEach((a, i) => {
    if (!isIso(a.issued) || typeof a.message !== 'string' || typeof a.id !== 'string') p.push(`alerts[${i}]`);
  });
  if (p.length > 50) return [...p.slice(0, 50), `${p.length - 50} more`];
  return p;
}

/* --- manifest ------------------------------------------------------------- */
export const PART_KEYS = Object.freeze(['core', 'leo', 'spaceweather']);

export function validateManifest(doc) {
  const p = [];
  if (!doc || doc.schema !== MANIFEST_SCHEMA) return [`schema must be ${MANIFEST_SCHEMA}`];
  if (!isIso(doc.generatedAt)) p.push('generatedAt');
  if (!doc.parts || typeof doc.parts !== 'object') return [...p, 'parts missing'];
  for (const k of PART_KEYS) {
    const part = doc.parts[k];
    if (!part) { p.push(`parts.${k} missing`); continue; }
    if (typeof part.file !== 'string' || !/^[a-z0-9-]+\.json$/.test(part.file)) p.push(`parts.${k}.file`);
    if (!['ok', 'kept-previous', 'missing'].includes(part.status)) p.push(`parts.${k}.status`);
    if (part.status !== 'missing' && !isIso(part.fetchedAt)) p.push(`parts.${k}.fetchedAt`);
    if (part.lastAttempt != null && !isIso(part.lastAttempt)) p.push(`parts.${k}.lastAttempt`);
    if (part.error != null && typeof part.error !== 'string') p.push(`parts.${k}.error`);
  }
  if (!Array.isArray(doc.credits) || !doc.credits.length) p.push('credits missing');
  return p;
}

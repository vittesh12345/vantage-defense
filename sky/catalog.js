/* The live snapshot in the browser: manifest, parts, records, search, age.
   Reads data/live/ from the site's own origin; nothing here calls CelesTrak
   or NOAA. */

import { GROUPS, rowToOmm, validateManifest, validateGp, validateSpaceWeather } from './schema.js';
import { ACCURACY } from './sgp4.js';

export const GROUP_ORDER = ['stations', 'weather', 'resource', 'iridium', 'oneweb', 'starlink', 'leo'];

async function getJson(url, timeoutMs = 15000) {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    const r = await fetch(url, { cache: 'no-cache', signal: ctl ? ctl.signal : undefined });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function loadManifest(base) {
  const m = await getJson(`${base}/manifest.json`);
  const problems = validateManifest(m);
  if (problems.length) throw new Error(`manifest invalid: ${problems[0]}`);
  return m;
}

/* The primary group of an object: the first in GROUP_ORDER it belongs to. */
export function primaryGroup(bits) {
  for (const k of GROUP_ORDER) {
    const g = GROUPS.find((x) => x.key === k);
    if (bits & (1 << g.bit)) return k;
  }
  return 'leo';
}

export async function loadPart(base, part) {
  const doc = await getJson(`${base}/${part.file}`, 30000);
  const problems = validateGp(doc);
  if (problems.length) throw new Error(`${part.file} invalid: ${problems[0]}`);
  const objects = doc.rows.map((row) => ({
    norad: row[0],
    name: row[1],
    intl: row[2],
    epochMs: Date.parse(`${row[3]}Z`),
    mm: row[4],
    ecc: row[5],
    inc: row[6],
    groups: row[13],
    group: primaryGroup(row[13]),
    row,
  }));
  return { doc, objects };
}

export async function loadSpaceWeather(base, part) {
  const doc = await getJson(`${base}/${part.file}`);
  const problems = validateSpaceWeather(doc);
  if (problems.length) throw new Error(`${part.file} invalid: ${problems[0]}`);
  return doc;
}

export const ommOf = (obj) => rowToOmm(obj.row);

/* Snapshot age and the banner it deserves. */
export function snapshotStatus(manifest, nowMs) {
  const parts = manifest.parts;
  const fetched = ['core', 'leo', 'spaceweather'].map((k) => parts[k]).filter((p) => p.status !== 'missing' && p.fetchedAt);
  const oldest = fetched.length ? Math.min(...fetched.map((p) => Date.parse(p.fetchedAt))) : null;
  const ageH = oldest == null ? null : (nowMs - oldest) / 3600000;
  const failed = ['core', 'leo', 'spaceweather'].filter((k) => parts[k].status !== 'ok');
  return {
    ageHours: ageH,
    stale: ageH == null || ageH > ACCURACY.snapshotStaleHours,
    failed,
    errors: failed.map((k) => ({ part: k, status: parts[k].status, error: parts[k].error || null, lastAttempt: parts[k].lastAttempt || null })),
  };
}

/* Search by NORAD id, name prefix, word prefix, then substring. */
export function searchObjects(objects, query, limit = 12) {
  const q = String(query || '').trim().toUpperCase();
  if (!q) return [];
  const out = [];
  const seen = new Set();
  const push = (o, why) => { if (!seen.has(o.norad) && out.length < limit) { seen.add(o.norad); out.push({ o, why }); } };
  if (/^\d+$/.test(q)) {
    const n = Number(q);
    for (const o of objects) if (o.norad === n) push(o, 'NORAD ID');
    for (const o of objects) if (String(o.norad).startsWith(q)) push(o, 'NORAD ID');
  }
  for (const o of objects) if (o.name.startsWith(q)) push(o, 'name');
  for (const o of objects) if (o.name.split(/[\s()-]+/).some((w) => w.startsWith(q))) push(o, 'name');
  for (const o of objects) if (o.name.includes(q)) push(o, 'name');
  for (const o of objects) if (o.intl && o.intl.toUpperCase().startsWith(q)) push(o, 'international designator');
  return out;
}

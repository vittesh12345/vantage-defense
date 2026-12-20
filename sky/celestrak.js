/* CelesTrak GP requests and how their answers become snapshot parts. Pure
   functions; the pipeline does the fetching.

   Four requests per refresh, all in CelesTrak's OMM JSON format:
     active     every active object (Starlink, OneWeb, Iridium and active LEO
                are derived from it by name or period, so they cost no request)
     stations   space stations and visiting vehicles
     weather    weather satellites
     resource   Earth resources (Earth observation)

   Two parts are written:
     core  stations, weather, Earth observation, Iridium, OneWeb: about 1,500
           objects, loaded first so the sky paints fast
     leo   every other active LEO object, Starlink included: loaded on demand */

import { GP_SCHEMA, GP_FIELDS, GROUP_BIT, LEO_MIN_MEAN_MOTION, validateOmm, ommToRow } from './schema.js';

export const CELESTRAK_BASE = 'https://celestrak.org/NORAD/elements/gp.php';
export const CELESTRAK_GROUPS = Object.freeze(['active', 'stations', 'weather', 'resource']);
export const gpUrl = (group) => `${CELESTRAK_BASE}?GROUP=${group}&FORMAT=json`;

export const CELESTRAK_SOURCE = Object.freeze({
  name: 'CelesTrak',
  url: 'https://celestrak.org/NORAD/elements/',
  terms: 'Public GP data redistributed by CelesTrak from the US Space Force catalog. Fetched at most once per CelesTrak update; see https://celestrak.org/NORAD/documentation/gp-data-formats.php.',
});

const nameIs = (o, re) => re.test(String(o.OBJECT_NAME || ''));

/* responses: { active: [...], stations: [...], weather: [...], resource: [...] }
   Returns { core, leo, rejected } where core and leo are lists of
   { omm, groups } and rejected counts records that failed validation. */
export function classify(responses) {
  const byId = new Map();
  let rejected = 0;
  const add = (o, bit) => {
    if (validateOmm(o).length) { rejected += 1; return; }
    const cur = byId.get(o.NORAD_CAT_ID);
    if (cur) {
      cur.groups |= bit;
      // two answers for one object: keep the newer element set
      if (Date.parse(`${o.EPOCH}Z`) > Date.parse(`${cur.omm.EPOCH}Z`)) cur.omm = o;
    } else byId.set(o.NORAD_CAT_ID, { omm: o, groups: bit });
  };
  for (const o of responses.stations || []) add(o, GROUP_BIT.stations);
  for (const o of responses.weather || []) add(o, GROUP_BIT.weather);
  for (const o of responses.resource || []) add(o, GROUP_BIT.resource);
  for (const o of responses.active || []) {
    let bit = 0;
    if (nameIs(o, /^STARLINK/i)) bit |= GROUP_BIT.starlink;
    if (nameIs(o, /^ONEWEB/i)) bit |= GROUP_BIT.oneweb;
    if (nameIs(o, /^IRIDIUM/i)) bit |= GROUP_BIT.iridium;
    if (typeof o.MEAN_MOTION === 'number' && o.MEAN_MOTION >= LEO_MIN_MEAN_MOTION) bit |= GROUP_BIT.leo;
    if (bit) add(o, bit);
    else if (byId.has(o.NORAD_CAT_ID)) add(o, 0); // a member of a named group outside LEO
  }
  const coreBits = GROUP_BIT.stations | GROUP_BIT.weather | GROUP_BIT.resource | GROUP_BIT.iridium | GROUP_BIT.oneweb;
  const core = [], leo = [];
  for (const e of byId.values()) {
    if (e.groups & coreBits) core.push(e);
    else if (e.groups) leo.push(e);
  }
  const byNorad = (a, b) => a.omm.NORAD_CAT_ID - b.omm.NORAD_CAT_ID;
  core.sort(byNorad);
  leo.sort(byNorad);
  return { core, leo, rejected };
}

export function gpDocument(part, entries, fetchedAt, urls) {
  let eMin = Infinity, eMax = -Infinity;
  const rows = entries.map(({ omm, groups }) => {
    const e = Date.parse(`${omm.EPOCH}Z`);
    if (e < eMin) eMin = e;
    if (e > eMax) eMax = e;
    return ommToRow(omm, groups);
  });
  return {
    schema: GP_SCHEMA,
    part,
    source: { ...CELESTRAK_SOURCE, requests: urls },
    fetchedAt,
    epochMin: rows.length ? new Date(eMin).toISOString() : null,
    epochMax: rows.length ? new Date(eMax).toISOString() : null,
    count: rows.length,
    fields: [...GP_FIELDS],
    rows,
  };
}

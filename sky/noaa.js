/* NOAA SWPC feed parsers. Used by the pipeline (tools/fetch-live.mjs); pure
   functions, so the tests run them on recorded responses.

   SWPC serves two JSON layouts: "products" as a list of rows whose first row
   is the header, and "json" as a list of objects. It has moved feeds between
   them before, so every parser here accepts both. Times come as
   "YYYY-MM-DD hh:mm:ss.sss" or ISO; both become ISO UTC with a Z. */

export const SWPC = Object.freeze({
  protons: 'https://services.swpc.noaa.gov/json/goes/primary/integral-protons-1-day.json',
  kp: 'https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json',
  plasma: 'https://services.swpc.noaa.gov/json/rtsw/rtsw_wind_1m.json',
  mag: 'https://services.swpc.noaa.gov/json/rtsw/rtsw_mag_1m.json',
  alerts: 'https://services.swpc.noaa.gov/products/alerts.json',
});

export function isoTime(s) {
  if (typeof s !== 'string') return null;
  let t = s.trim().replace(' ', 'T');
  if (!/[zZ]$|[+-]\d\d:?\d\d$/.test(t)) t += 'Z';
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/* Rows as objects, whichever layout came back. */
export function asObjects(data) {
  if (!Array.isArray(data) || !data.length) return [];
  if (Array.isArray(data[0])) {
    const head = data[0].map((h) => String(h).trim());
    return data.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
  }
  return data.filter((x) => x && typeof x === 'object');
}

const num = (v) => {
  if (v == null || v === '') return null;
  const x = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(x) ? x : null;
};

function series(rows, timeKey, valueKey, { min = -Infinity, max = Infinity, filter } = {}) {
  const pts = [];
  for (const r of rows) {
    if (filter && !filter(r)) continue;
    const t = isoTime(r[timeKey]);
    const v = num(r[valueKey]);
    if (t && v != null && v >= min && v <= max) pts.push([t, v]);
  }
  pts.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  // one value per time tag (GOES files can repeat a tag across satellites)
  const out = [];
  for (const p of pts) if (!out.length || out[out.length - 1][0] !== p[0]) out.push(p);
  return out;
}

/* GOES integral proton flux, >=10 MeV, in pfu (particles / cm2 / s / sr). */
export function parseProtons(data) {
  const rows = asObjects(data);
  return series(rows, 'time_tag', 'flux', {
    min: 0, max: 1e7,
    filter: (r) => String(r.energy || '').replace(/\s/g, '') === '>=10MeV',
  });
}

/* Planetary Kp (3-hour), 0 to 9. Older rows call it "Kp", newer ones "kp_index" or "kp". */
export function parseKp(data) {
  const rows = asObjects(data);
  const key = rows.length && ('Kp' in rows[0] ? 'Kp' : 'kp' in rows[0] ? 'kp' : 'kp_index');
  return series(rows, 'time_tag', key, { min: 0, max: 9 });
}

/* Real-time solar wind at L1 (rtsw_*_1m), or the older products/solar-wind
   layout. The real-time files carry several spacecraft per minute; the one
   SWPC marks active is the one it uses, and so do we. */
const activeOnly = (r) => !('active' in r) || r.active === true || r.active === 'true';

export function parsePlasma(data) {
  const rows = asObjects(data);
  const sk = rows.length && 'proton_speed' in rows[0] ? 'proton_speed' : 'speed';
  const dk = rows.length && 'proton_density' in rows[0] ? 'proton_density' : 'density';
  return {
    speed: series(rows, 'time_tag', sk, { min: 0, max: 3000, filter: activeOnly }),
    density: series(rows, 'time_tag', dk, { min: 0, max: 1000, filter: activeOnly }),
  };
}

export function parseMag(data) {
  const rows = asObjects(data);
  return { bz: series(rows, 'time_tag', 'bz_gsm', { min: -500, max: 500, filter: activeOnly }) };
}

/* Active alerts, newest first, at most 12. The message text is NOAA's. */
export function parseAlerts(data) {
  const rows = asObjects(data);
  const out = [];
  for (const r of rows) {
    const issued = isoTime(r.issue_datetime);
    if (!issued || typeof r.message !== 'string') continue;
    const msg = r.message.replace(/\r/g, '').trim();
    const head = (msg.match(/^(ALERT|WARNING|WATCH|SUMMARY|EXTENDED WARNING|CANCEL[^\n:]*)[^\n]*/m) || [msg.split('\n')[0]])[0];
    out.push({ id: String(r.product_id || 'alert'), issued, headline: head.slice(0, 160), message: msg.slice(0, 2000) });
  }
  out.sort((a, b) => (a.issued < b.issued ? 1 : -1));
  return out.slice(0, 12);
}

/* Keep the last `hours` hours of a series, measured from its last point. */
export function trimHours(points, hours) {
  if (!points.length) return points;
  const end = Date.parse(points[points.length - 1][0]);
  return points.filter(([t]) => Date.parse(t) >= end - hours * 3600000);
}

/* Thin a series to at most n points, keeping the last one. */
export function thin(points, n) {
  if (points.length <= n) return points;
  const step = points.length / n;
  const out = [];
  for (let i = 0; i < n - 1; i++) out.push(points[Math.floor(i * step)]);
  out.push(points[points.length - 1]);
  return out;
}

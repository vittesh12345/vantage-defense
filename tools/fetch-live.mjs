#!/usr/bin/env node
/* The live data pipeline. Fetches public orbital elements (CelesTrak) and
   space weather (NOAA SWPC), validates them, and writes a snapshot to
   data/live/ that the site reads from its own origin.

     node tools/fetch-live.mjs                 refresh the parts that are due
     node tools/fetch-live.mjs --force         refresh every part
     node tools/fetch-live.mjs --fixture DIR   read recorded responses from DIR
                                               instead of the network (tests)
     node tools/fetch-live.mjs --record DIR    also save every raw response to DIR
     node tools/fetch-live.mjs --out DIR       write somewhere other than data/live
     node tools/fetch-live.mjs --now ISO       pretend the time is ISO (tests)

   Rules it keeps:
   - A part is replaced only by a copy that passes validation. Anything else
     (a network error, a non-JSON answer such as CelesTrak's "has not updated"
     notice, a schema failure) keeps the last good file, and the manifest says
     so with the error.
   - Cadence follows CelesTrak's guidance (GP data updates about every two
     hours; fetch each set at most once per update): core and space weather
     every 4 hours, the large LEO part every 12 hours. Four CelesTrak requests
     and five NOAA requests per full refresh.
   - Exit code 0 when the snapshot is valid (fresh or kept), 1 only when the
     snapshot on disk would be invalid. */

import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CELESTRAK_GROUPS, gpUrl, classify, gpDocument, CELESTRAK_SOURCE } from '../sky/celestrak.js';
import { SWPC, parseProtons, parseKp, parsePlasma, parseMag, parseAlerts, trimHours, thin } from '../sky/noaa.js';
import { validateGp, validateSpaceWeather, validateManifest, MANIFEST_SCHEMA, SW_SCHEMA } from '../sky/schema.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const CADENCE_HOURS = Object.freeze({ core: 4, leo: 12, spaceweather: 4 });
export const FILES = Object.freeze({ core: 'gp-core.json', leo: 'gp-leo.json', spaceweather: 'space-weather.json' });
const USER_AGENT = 'vantage.industries static-site data pipeline (GitHub Actions; https://vantage.industries)';
const NOAA_SOURCE = {
  name: 'NOAA Space Weather Prediction Center',
  url: 'https://www.swpc.noaa.gov/',
  terms: 'US Government work, public domain. Credit: NOAA SWPC.',
};
export const CREDITS = [
  { name: CELESTRAK_SOURCE.name, url: CELESTRAK_SOURCE.url, what: 'Orbital elements (GP, OMM JSON)' },
  { name: NOAA_SOURCE.name, url: NOAA_SOURCE.url, what: 'GOES proton flux, planetary Kp, solar wind, alerts' },
];

function parseArgs(argv) {
  const a = { force: false, fixture: null, record: null, out: path.join(ROOT, 'data', 'live'), now: null, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--force') a.force = true;
    else if (k === '--quiet') a.quiet = true;
    else if (k === '--fixture') a.fixture = argv[++i];
    else if (k === '--record') a.record = argv[++i];
    else if (k === '--out') a.out = path.resolve(argv[++i]);
    else if (k === '--now') a.now = argv[++i];
  }
  return a;
}

/* --- fetching ------------------------------------------------------------- */
const slug = (url) => url.replace(/^https:\/\//, '').replace(/[^a-z0-9]+/gi, '_').replace(/_+$/, '').toLowerCase();

async function getJson(url, opt) {
  if (opt.fixture) {
    const f = path.join(opt.fixture, `${slug(url)}.json`);
    let text;
    if (fs.existsSync(f)) text = fs.readFileSync(f, 'utf8');
    else if (fs.existsSync(`${f}.gz`)) text = zlib.gunzipSync(fs.readFileSync(`${f}.gz`)).toString('utf8');
    else throw new Error(`no recorded response for ${url}`);
    try { return JSON.parse(text); } catch { throw new Error(`not JSON: ${text.slice(0, 80)}`); }
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 60000);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: ctl.signal });
    const text = await r.text();
    if (opt.record) {
      fs.mkdirSync(opt.record, { recursive: true });
      fs.writeFileSync(path.join(opt.record, `${slug(url)}.json`), text);
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 120).replace(/\s+/g, ' ')}`);
    try { return JSON.parse(text); } catch { throw new Error(`not JSON: ${text.slice(0, 120).replace(/\s+/g, ' ')}`); }
  } finally {
    clearTimeout(timer);
  }
}

/* --- parts ---------------------------------------------------------------- */
async function buildGp(opt, nowIso) {
  const responses = {};
  for (const g of CELESTRAK_GROUPS) {
    const data = await getJson(gpUrl(g), opt);
    if (!Array.isArray(data) || !data.length) throw new Error(`CelesTrak ${g}: empty or not a list`);
    responses[g] = data;
  }
  const { core, leo, rejected } = classify(responses);
  const urls = CELESTRAK_GROUPS.map(gpUrl);
  return {
    core: gpDocument('core', core, nowIso, urls),
    leo: gpDocument('leo', leo, nowIso, urls),
    rejected,
  };
}

async function buildSpaceWeather(opt, nowIso) {
  const [p, k, pl, mg, al] = await Promise.all([
    getJson(SWPC.protons, opt), getJson(SWPC.kp, opt), getJson(SWPC.plasma, opt), getJson(SWPC.mag, opt),
    getJson(SWPC.alerts, opt).catch(() => []), // alerts are optional: an empty list is honest
  ]);
  const protons = thin(trimHours(parseProtons(p), 24), 288);
  const kp = trimHours(parseKp(k), 72);
  const plasma = parsePlasma(pl);
  const mag = parseMag(mg);
  const mk = (points, unit, url, note) => ({ unit, url, note, points, latest: points.length ? points[points.length - 1] : null });
  return {
    schema: SW_SCHEMA,
    source: NOAA_SOURCE,
    fetchedAt: nowIso,
    series: {
      protons: mk(protons, 'pfu', SWPC.protons, 'GOES primary, integral proton flux >=10 MeV, 5-minute'),
      kp: mk(kp, 'Kp', SWPC.kp, 'Planetary K index, 3-hour'),
      windSpeed: mk(thin(trimHours(plasma.speed, 24), 288), 'km/s', SWPC.plasma, 'Solar wind bulk speed at L1'),
      windDensity: mk(thin(trimHours(plasma.density, 24), 288), 'p/cm3', SWPC.plasma, 'Solar wind proton density at L1'),
      bz: mk(thin(trimHours(mag.bz, 24), 288), 'nT', SWPC.mag, 'Interplanetary magnetic field Bz (GSM) at L1'),
    },
    alerts: parseAlerts(al),
  };
}

/* --- io ------------------------------------------------------------------- */
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJson(file, doc, compact) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, compact ? `${JSON.stringify(doc)}\n` : `${JSON.stringify(doc, null, 1)}\n`);
  fs.renameSync(tmp, file);
}

const ageHours = (iso, nowMs) => (iso ? (nowMs - Date.parse(iso)) / 3600000 : Infinity);
const DUE_SLACK_HOURS = 0.25; // a cron that fires a few minutes early still counts

export async function run(argv = process.argv.slice(2)) {
  const opt = parseArgs(argv);
  const nowMs = opt.now ? Date.parse(opt.now) : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const log = (...m) => { if (!opt.quiet) console.log(...m); };
  fs.mkdirSync(opt.out, { recursive: true });
  const manifestFile = path.join(opt.out, 'manifest.json');
  const prev = readJson(manifestFile);
  const parts = {};
  for (const k of Object.keys(FILES)) {
    const p = prev && prev.parts && prev.parts[k];
    const onDisk = fs.existsSync(path.join(opt.out, FILES[k]));
    parts[k] = p && onDisk ? { ...p } : { file: FILES[k], status: 'missing', fetchedAt: null };
  }
  const due = (k) => opt.force || parts[k].status === 'missing' || ageHours(parts[k].fetchedAt, nowMs) >= CADENCE_HOURS[k] - DUE_SLACK_HOURS;
  const summary = [];

  // ---- orbital elements: one fetch builds both parts
  if (due('core') || due('leo')) {
    try {
      const gp = await buildGp(opt, nowIso);
      for (const k of ['core', 'leo']) {
        if (!due(k)) continue;
        const doc = gp[k];
        const problems = validateGp(doc);
        if (problems.length) throw new Error(`${k} failed validation: ${problems.slice(0, 3).join('; ')}`);
        writeJson(path.join(opt.out, FILES[k]), doc, true);
        parts[k] = { file: FILES[k], status: 'ok', fetchedAt: nowIso, lastAttempt: nowIso, count: doc.count, epochMin: doc.epochMin, epochMax: doc.epochMax, error: null };
        summary.push(`${k}: ${doc.count} objects, epochs ${doc.epochMin} to ${doc.epochMax}`);
      }
      if (gp.rejected) summary.push(`rejected ${gp.rejected} records that failed validation`);
    } catch (err) {
      for (const k of ['core', 'leo']) {
        if (!due(k)) continue;
        parts[k] = { ...parts[k], status: parts[k].status === 'missing' ? 'missing' : 'kept-previous', lastAttempt: nowIso, error: String(err.message || err).slice(0, 300) };
      }
      summary.push(`orbital elements: kept the last good copy (${err.message})`);
    }
  }

  // ---- space weather
  if (due('spaceweather')) {
    try {
      const doc = await buildSpaceWeather(opt, nowIso);
      const problems = validateSpaceWeather(doc);
      if (problems.length) throw new Error(`failed validation: ${problems.slice(0, 3).join('; ')}`);
      writeJson(path.join(opt.out, FILES.spaceweather), doc, false);
      const L = (s) => (s.latest ? `${s.latest[1]} ${s.unit} at ${s.latest[0]}` : 'none');
      parts.spaceweather = { file: FILES.spaceweather, status: 'ok', fetchedAt: nowIso, lastAttempt: nowIso, latestProtons: doc.series.protons.latest, latestKp: doc.series.kp.latest, error: null };
      summary.push(`space weather: protons ${L(doc.series.protons)}, Kp ${L(doc.series.kp)}, ${doc.alerts.length} alerts`);
    } catch (err) {
      parts.spaceweather = { ...parts.spaceweather, status: parts.spaceweather.status === 'missing' ? 'missing' : 'kept-previous', lastAttempt: nowIso, error: String(err.message || err).slice(0, 300) };
      summary.push(`space weather: kept the last good copy (${err.message})`);
    }
  }

  if (!summary.length && prev) { log('nothing due'); return 0; }
  const manifest = { schema: MANIFEST_SCHEMA, generatedAt: nowIso, parts, credits: CREDITS, cadenceHours: CADENCE_HOURS };
  const problems = validateManifest(manifest);
  writeJson(manifestFile, manifest, false);
  log(summary.length ? summary.join('\n') : 'nothing due');
  if (problems.length) {
    console.error(`manifest invalid: ${problems.join('; ')}`);
    return 1;
  }
  // the snapshot on disk must still be valid, whatever happened this run
  for (const k of ['core', 'leo']) {
    if (parts[k].status === 'missing') continue;
    const p = validateGp(readJson(path.join(opt.out, FILES[k])));
    if (p.length) { console.error(`${k} on disk invalid: ${p[0]}`); return 1; }
  }
  if (parts.spaceweather.status !== 'missing') {
    const p = validateSpaceWeather(readJson(path.join(opt.out, FILES.spaceweather)));
    if (p.length) { console.error(`space weather on disk invalid: ${p[0]}`); return 1; }
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  run().then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
}

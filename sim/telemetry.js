/* Imported telemetry: schema, parsing, column mapping, units and validation.

   Schema vantage.telemetry/1 (docs/telemetry-schema.md): one row per
   satellite per sample. Two columns are required: time and satellite. Every
   other channel is optional, and each detector runs only when the channels it
   reads are present (DETECTORS below).

   Nothing here touches the network or storage: a file is read in the browser,
   converted to the internal units of the engine, and checked row by row. Each
   problem is reported with its row number (the line in the file, header =
   line 1), the column, the value, and what to change. */

export const TELEMETRY_SCHEMA = 'vantage.telemetry/1';
export const LIMITS_IMPORT = Object.freeze({ maxBytes: 25 * 1024 * 1024, maxRows: 400000, maxSats: 24, maxGapSec: 60, minStepSec: 1, maxSpanSec: 24 * 3600 });

const U = {
  temp: { C: { label: '°C', to: (v) => v }, K: { label: 'K', to: (v) => v - 273.15 }, F: { label: '°F', to: (v) => (v - 32) * 5 / 9 } },
  power: { W: { label: 'W', to: (v) => v }, kW: { label: 'kW', to: (v) => v * 1000 }, mW: { label: 'mW', to: (v) => v / 1000 } },
  ratio: { fraction: { label: '0 to 1', to: (v) => v }, percent: { label: '%', to: (v) => v / 100 } },
  number: { index: { label: 'index', to: (v) => v } },
  time: { iso: { label: 'ISO 8601' }, unix_s: { label: 'Unix seconds' }, unix_ms: { label: 'Unix milliseconds' }, elapsed_s: { label: 'Seconds from start' }, elapsed_min: { label: 'Minutes from start' } },
};
export const UNITS = U;

/* Channels, in the engine's internal units. `aliases` drive the automatic
   mapping (lower case, punctuation removed). */
export const CHANNELS = [
  { key: 'time', label: 'Time', kind: 'time', required: true, aliases: ['time', 'timestamp', 't', 'datetime', 'utc', 'date', 'epoch', 'timeutc', 'ts'] },
  { key: 'sat', label: 'Satellite', kind: 'id', required: true, aliases: ['satellite', 'sat', 'satid', 'spacecraft', 'vehicle', 'node', 'scid', 'satname', 'id'] },
  { key: 'Tj', label: 'Processor junction temperature', kind: 'temp', range: [-60, 150], aliases: ['junctiontemp', 'junction', 'tj', 'dietemp', 'chiptemp', 'cputemp', 'gputemp', 'processortemp', 'junctiontempc'] },
  { key: 'Tp', label: 'Radiator plate temperature', kind: 'temp', range: [-120, 120], aliases: ['radiatortemp', 'radiator', 'platetemp', 'tp', 'baseplatetemp', 'heatsinktemp', 'radiatortempc'] },
  { key: 'pProc', label: 'Processor power', kind: 'power', range: [0, 2000], aliases: ['processorpower', 'procpower', 'pproc', 'gpupower', 'cpupower', 'computepower', 'processorpowerw'] },
  { key: 'util', label: 'Processor utilization', kind: 'ratio', range: [0, 1], aliases: ['utilization', 'utilisation', 'util', 'gpuutil', 'cpuutil', 'processorload', 'utilizationpct'] },
  { key: 'plannedUtil', label: 'Scheduled utilization', kind: 'ratio', range: [0, 1], aliases: ['scheduledutilization', 'plannedutilization', 'plannedutil', 'scheduledutil', 'schedutil', 'expectedutil'] },
  { key: 'soc', label: 'Battery state of charge', kind: 'ratio', range: [0, 1], aliases: ['batterysoc', 'soc', 'stateofcharge', 'battery', 'batterypct', 'batterylevel'] },
  { key: 'gen', label: 'Solar array power', kind: 'power', range: [0, 50000], aliases: ['solarpower', 'solar', 'gen', 'generation', 'arraypower', 'solarinput', 'solarpowerw', 'solarw'] },
  { key: 'load', label: 'Bus load', kind: 'power', range: [0, 50000], aliases: ['load', 'busload', 'busloadw', 'buspower', 'consumption', 'loadw', 'busw'] },
  { key: 'flux', label: 'Particle flux index', kind: 'number', range: [0, 100000], aliases: ['fluxindex', 'flux', 'particleflux', 'radiationindex', 'radiation'] },
  { key: 'mode', label: 'Processor mode', kind: 'enum', aliases: ['mode', 'processormode', 'procmode', 'state', 'status'] },
];
export const CHANNEL = Object.fromEntries(CHANNELS.map((c) => [c.key, c]));

export const MODES = {
  primary: ['primary', 'on', 'run', 'running', 'nominal', 'computing', '1', 'true'],
  backup: ['backup', 'spare', 'secondary'],
  off: ['off', 'idle', '0', 'false', 'safe', 'shed', 'standby'],
  tripped: ['tripped', 'trip', 'fault', 'failed'],
};

/* Which detectors can run on which channels. */
export const DETECTORS = [
  { kind: 'thermal', label: 'Thermal prognosis and heat-path degradation', needs: ['Tj', 'Tp', 'pProc'] },
  { kind: 'latchup', label: 'Latch-up (power the workload does not explain)', needs: ['pProc', 'util'] },
  { kind: 'runaway', label: 'Runaway process (load nobody scheduled)', needs: ['util', 'plannedUtil'] },
  { kind: 'power', label: 'Battery prognosis', needs: ['soc', 'gen', 'load'] },
  { kind: 'trip', label: 'Processor thermal trip', needs: ['mode'] },
  { kind: 'guard', label: 'Radiation-aware verification', needs: ['flux'] },
];
export function detectorsFor(channels) {
  const have = new Set(channels);
  return DETECTORS.map((d) => ({ ...d, on: d.needs.every((k) => have.has(k)), missing: d.needs.filter((k) => !have.has(k)) }));
}

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

/* CSV per RFC 4180: quoted fields, doubled quotes, commas, CR LF or LF.
   Also accepts semicolon or tab separated files (detected from the header)
   and skips blank lines and lines starting with #. Returns line numbers so
   messages can name the row a person sees in a text editor. */
export function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const firstLine = text.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#')) || '';
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let q = false;
  for (const ch of firstLine) { if (ch === '"') q = !q; else if (!q && ch in counts) counts[ch] += 1; }
  const sep = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][1] > 0 ? Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0] : ',';
  const rows = [];
  let field = '', row = [], inQ = false, line = 1, rowLine = 1, i = 0;
  const pushRow = () => {
    row.push(field); field = '';
    const blank = row.length === 1 && row[0].trim() === '';
    if (!blank && !(row.length && row[0].startsWith('#') && !inQ)) rows.push({ line: rowLine, cells: row });
    row = [];
  };
  while (i < text.length) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQ = false; i += 1; continue;
      }
      if (ch === '\n') line += 1;
      field += ch; i += 1; continue;
    }
    if (ch === '"' && field === '') { inQ = true; i += 1; continue; }
    if (ch === sep) { row.push(field); field = ''; i += 1; continue; }
    if (ch === '\r' && text[i + 1] === '\n') { i += 1; continue; }
    if (ch === '\n') { pushRow(); line += 1; rowLine = line; i += 1; continue; }
    field += ch; i += 1;
  }
  if (field !== '' || row.length) pushRow();
  if (inQ) throw new Error(`A quoted field that starts on line ${rowLine} is never closed.`);
  if (!rows.length) throw new Error('The file has no rows.');
  const header = rows[0].cells.map((h) => h.trim());
  const data = rows.slice(1).map((r) => ({ line: r.line, cells: r.cells }));
  return { header, rows: data, sep };
}

/* JSON: an array of objects, or { rows: [...] }, or { schema, satellites: { id: [ {...}, ... ] } }. */
export function parseJson(text) {
  let doc;
  try { doc = JSON.parse(text); } catch (e) { throw new Error(`The file is not valid JSON: ${e.message}`); }
  let list = Array.isArray(doc) ? doc : Array.isArray(doc.rows) ? doc.rows : null;
  if (!list && doc && typeof doc.satellites === 'object') {
    list = [];
    for (const [id, arr] of Object.entries(doc.satellites)) for (const r of arr) list.push({ satellite: id, ...r });
  }
  if (!list) throw new Error('Expected an array of rows, { "rows": [...] }, or { "satellites": { "id": [...] } }.');
  if (!list.length) throw new Error('The file has no rows.');
  const keys = [];
  for (const r of list.slice(0, 200)) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
  return { header: keys, rows: list.map((r, i) => ({ line: i + 1, cells: keys.map((k) => (r[k] == null ? '' : String(r[k]))) })), json: true };
}

export function parseFile(name, text) {
  if (text.length > LIMITS_IMPORT.maxBytes) throw new Error(`The file is ${(text.length / 1048576).toFixed(1)} MB; the importer takes up to ${LIMITS_IMPORT.maxBytes / 1048576} MB.`);
  const json = /\.json$/i.test(name) || /^\s*[[{]/.test(text);
  return json ? parseJson(text) : parseCsv(text);
}

/* ------------------------------------------------------------------ */
/* Mapping                                                             */
/* ------------------------------------------------------------------ */

const norm = (s) => String(s).toLowerCase().replace(/\[[^\]]*\]|\([^)]*\)/g, (m) => m.replace(/[^a-z0-9%]/g, '')).replace(/[^a-z0-9%]/g, '');

function unitFromName(name, kind) {
  const n = String(name).toLowerCase();
  if (kind === 'temp') {
    if (/(^|[^a-z])(degf|°f|fahrenheit)|_f$|\(f\)|\[f\]/.test(n)) return 'F';
    if (/(^|[^a-z])(kelvin)|_k$|\(k\)|\[k\]/.test(n)) return 'K';
    return 'C';
  }
  if (kind === 'power') {
    if (/kw/.test(n)) return 'kW';
    if (/mw/.test(n)) return 'mW';
    return 'W';
  }
  if (kind === 'ratio') return /pct|percent|%/.test(n) ? 'percent' : null;
  return null;
}

/* A first guess at the mapping: header -> channel key, with units. The
   visitor can change every choice; the guess only saves typing. */
export function suggestMapping(header, rows = []) {
  const map = {};
  const used = new Set();
  const cols = header.map((h, i) => ({ h, i, n: norm(h) }));
  // exact names first, for every channel, then names that start with an
  // alias, so "utilization" is never taken by a looser match elsewhere
  for (const pass of ['exact', 'prefix']) {
    for (const c of CHANNELS) {
      if (map[c.key]) continue;
      const col = cols.find((x) => !used.has(x.i) && (pass === 'exact'
        ? c.aliases.includes(x.n)
        : c.aliases.some((a) => a.length >= 4 && x.n.startsWith(a))));
      if (col) { used.add(col.i); map[c.key] = { col: col.i, unit: defaultUnit(c, col.h, rows, col.i) }; }
    }
  }
  return map;
}

/* The unit to start from for one column mapped to one channel. */
export function unitGuess(key, header, rows, col) { return defaultUnit(CHANNEL[key], header[col], rows, col); }

function defaultUnit(c, name, rows, col) {
  if (c.kind === 'time') return guessTimeUnit(rows.slice(0, 20).map((r) => r.cells[col]));
  if (c.kind === 'ratio') {
    const u = unitFromName(name, 'ratio');
    if (u) return u;
    const vals = rows.slice(0, 50).map((r) => Number(r.cells[col])).filter(Number.isFinite);
    return vals.some((v) => v > 1.5) ? 'percent' : 'fraction';
  }
  if (c.kind === 'temp' || c.kind === 'power') return unitFromName(name, c.kind);
  if (c.kind === 'number') return 'index';
  return null;
}

export function guessTimeUnit(samples) {
  const s = samples.map((x) => String(x ?? '').trim()).filter(Boolean);
  if (!s.length) return 'iso';
  if (s.every((x) => /^-?\d+(\.\d+)?$/.test(x))) {
    const v = Number(s[0]);
    if (v > 1e12) return 'unix_ms';
    if (v > 1e9) return 'unix_s';
    return 'elapsed_s';
  }
  return 'iso';
}

function parseTime(raw, unit) {
  const s = String(raw).trim();
  if (!s) return { err: 'is empty' };
  if (unit === 'iso') {
    if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return { err: `"${s}" is not an ISO 8601 time (like 2026-12-20T21:50:00Z)` };
    const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s.replace(' ', 'T')}Z`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? { ms, abs: true } : { err: `"${s}" is not a valid time` };
  }
  const v = Number(s);
  if (!Number.isFinite(v)) return { err: `"${s}" is not a number of ${unit === 'elapsed_min' ? 'minutes' : 'seconds'}` };
  if (unit === 'unix_s') return { ms: v * 1000, abs: true };
  if (unit === 'unix_ms') return { ms: v, abs: true };
  if (unit === 'elapsed_min') return { ms: v * 60000, abs: false };
  return { ms: v * 1000, abs: false };
}

function parseMode(raw) {
  const s = String(raw).trim().toLowerCase();
  for (const [k, list] of Object.entries(MODES)) if (list.includes(s)) return k;
  return null;
}

const fmtN = (v) => (Math.abs(v) >= 1000 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));

/* Apply a mapping to parsed rows. Returns the dataset (only valid rows, in
   engine units, sorted per satellite), every row-level problem, problems
   grouped with a suggested fix, and a preview of the first converted rows. */
export function applyMapping(parsed, mapping, { skipBadRows = false } = {}) {
  const errors = [];
  const fatal = [];
  const warnings = [];
  const { header, rows } = parsed;
  for (const c of CHANNELS) if (c.required && !mapping[c.key]) {
    const free = header.filter((h, i) => !Object.values(mapping).some((m) => m && m.col === i));
    fatal.push({ field: c.key, message: `No column is mapped to ${c.label}. ${free.length ? `Columns not used yet: ${free.map((h) => `"${h}"`).join(', ')}.` : ''}`.trim() });
  }
  const mapped = CHANNELS.filter((c) => mapping[c.key]);
  const colName = (k) => header[mapping[k].col];
  if (rows.length > LIMITS_IMPORT.maxRows) fatal.push({ field: null, message: `The file has ${rows.length.toLocaleString('en-US')} rows; the importer takes up to ${LIMITS_IMPORT.maxRows.toLocaleString('en-US')}.` });
  const out = new Map();
  let abs = null;
  const valid = [];
  if (!fatal.length) {
    for (const r of rows) {
      const rowErr = [];
      const v = {};
      for (const c of mapped) {
        const m = mapping[c.key];
        const raw = r.cells[m.col] ?? '';
        if (c.kind === 'time') {
          const t = parseTime(raw, m.unit);
          if (t.err) rowErr.push({ field: c.key, kind: 'time', value: raw, message: `${c.label} ${t.err}` });
          else { v.time = t.ms; if (abs == null) abs = t.abs; }
        } else if (c.kind === 'id') {
          const id = String(raw).trim();
          if (!id) rowErr.push({ field: c.key, kind: 'empty', value: raw, message: 'Satellite is empty' });
          else v.sat = id.slice(0, 40);
        } else if (c.kind === 'enum') {
          if (String(raw).trim() === '') continue;
          const mo = parseMode(raw);
          if (!mo) rowErr.push({ field: c.key, kind: 'enum', value: raw, message: `${c.label} "${raw}" is not one of primary, backup, off, tripped` });
          else v.mode = mo;
        } else {
          if (String(raw).trim() === '') continue; // a missing sample is allowed; replay holds the last value briefly
          const num = Number(String(raw).trim());
          if (!Number.isFinite(num)) { rowErr.push({ field: c.key, kind: 'nan', value: raw, message: `${c.label} "${raw}" is not a number` }); continue; }
          const conv = U[c.kind][m.unit] || U[c.kind][Object.keys(U[c.kind])[0]];
          const x = conv.to(num);
          if (c.range && (x < c.range[0] || x > c.range[1])) {
            rowErr.push({ field: c.key, kind: 'range', value: raw, conv: x, message: `${c.label} ${fmtN(x)} ${unitLabel(c)} is outside ${c.range[0]} to ${c.range[1]} ${unitLabel(c)}` });
            continue;
          }
          v[c.key] = x;
        }
      }
      if (rowErr.length) {
        for (const e of rowErr) errors.push({ line: r.line, column: colName(e.field), ...e });
        continue;
      }
      valid.push(v);
    }
  }
  // group problems: one line per column and kind, with a fix where we can see one
  const groups = new Map();
  for (const e of errors) {
    const k = `${e.field}|${e.kind}`;
    if (!groups.has(k)) groups.set(k, { field: e.field, kind: e.kind, column: e.column, n: 0, first: e, rows: [] });
    const g = groups.get(k);
    g.n += 1;
    if (g.rows.length < 5) g.rows.push(e.line);
  }
  const problems = [...groups.values()].map((g) => ({ ...g, fix: suggestFix(g, parsed, mapping) }));
  // per satellite, in time order
  for (const v of valid) {
    if (!out.has(v.sat)) out.set(v.sat, []);
    out.get(v.sat).push(v);
  }
  if (out.size > LIMITS_IMPORT.maxSats) fatal.push({ field: 'sat', message: `The file names ${out.size} satellites; replay takes up to ${LIMITS_IMPORT.maxSats}. Split the file, or map a different column to Satellite.` });
  const sats = [];
  let t0 = Infinity, t1 = -Infinity;
  for (const [id, list] of out) {
    list.sort((a, b) => a.time - b.time);
    const dedup = [];
    let dups = 0;
    for (const x of list) { if (dedup.length && dedup[dedup.length - 1].time === x.time) { dups += 1; dedup[dedup.length - 1] = x; } else dedup.push(x); }
    if (dups) warnings.push(`${id}: ${dups} ${dups === 1 ? 'row repeats' : 'rows repeat'} an earlier time; the later row was kept.`);
    let gaps = 0;
    for (let i = 1; i < dedup.length; i++) if (dedup[i].time - dedup[i - 1].time > LIMITS_IMPORT.maxGapSec * 1000) gaps += 1;
    if (gaps) warnings.push(`${id}: ${gaps} ${gaps === 1 ? 'gap' : 'gaps'} longer than ${LIMITS_IMPORT.maxGapSec} s; replay shows them as no data and pauses the detectors there.`);
    const channels = mapped.filter((c) => !['time', 'sat'].includes(c.key) && dedup.some((x) => x[c.key] != null)).map((c) => c.key);
    sats.push({ id, rows: dedup, channels });
    t0 = Math.min(t0, dedup[0].time); t1 = Math.max(t1, dedup[dedup.length - 1].time);
  }
  if (sats.length && (t1 - t0) / 1000 > LIMITS_IMPORT.maxSpanSec) fatal.push({ field: 'time', message: `The file spans ${((t1 - t0) / 3600000).toFixed(1)} h; replay takes up to ${LIMITS_IMPORT.maxSpanSec / 3600} h. Split the file, or check the unit of the time column.` });
  if (sats.length && sats.every((x) => x.rows.length < 2)) fatal.push({ field: 'time', message: 'Every satellite has a single sample; replay needs at least two per satellite.' });
  sats.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
  const preview = valid.slice(0, 8).map((v) => ({ ...v }));
  const ok = !fatal.length && valid.length > 0 && (skipBadRows || errors.length === 0);
  return {
    ok, fatal, errors, problems, warnings, preview,
    counts: { rows: rows.length, valid: valid.length, bad: new Set(errors.map((e) => e.line)).size, sats: sats.length },
    dataset: ok ? { schema: TELEMETRY_SCHEMA, absolute: !!abs, t0, t1, sats } : null,
  };
}

function unitLabel(c) {
  return { temp: '°C', power: 'W', ratio: '(0 to 1)', number: '' }[c.kind] || '';
}

/* When most rows of a numeric column fall outside the range, try the other
   units: if one of them fits nearly every row, say which. */
function suggestFix(g, parsed, mapping) {
  const c = CHANNEL[g.field];
  if (!c) return null;
  if (g.kind === 'range' && U[c.kind]) {
    const col = mapping[g.field].col;
    const nums = parsed.rows.map((r) => Number(r.cells[col])).filter(Number.isFinite);
    let best = null;
    for (const [u, conv] of Object.entries(U[c.kind])) {
      if (u === mapping[g.field].unit) continue;
      const fit = nums.filter((x) => { const y = conv.to(x); return y >= c.range[0] && y <= c.range[1]; }).length / Math.max(1, nums.length);
      if (fit > 0.98 && (!best || fit > best.fit)) best = { unit: u, label: conv.label, fit };
    }
    if (best) return { unit: best.unit, text: `The values fit ${c.label} in ${best.label}. Set the unit of "${g.column}" to ${best.label}.` };
    return { text: `Check that "${g.column}" really is ${c.label}, and its unit.` };
  }
  if (g.kind === 'time') return { text: `Check the time format of "${g.column}": ISO 8601, Unix seconds or milliseconds, or seconds from the start.` };
  if (g.kind === 'nan') return { text: `Clean the non-numeric values in "${g.column}", or turn on "Skip rows with problems".` };
  return null;
}

/* The template a visitor can download: the canonical headers and three rows
   that show the format. Values are illustrative, not data. */
export const TEMPLATE_HEADER = ['time', 'satellite', 'junction_temp_c', 'radiator_temp_c', 'processor_power_w', 'utilization', 'battery_soc', 'solar_power_w', 'bus_load_w', 'flux_index', 'mode'];
export function templateCsv() {
  return [
    '# vantage.telemetry/1 template. One row per satellite per sample. time and satellite are required; leave out any other column you do not have.',
    '# Units: temperatures in degrees C, power in W, utilization and battery_soc from 0 to 1, flux_index 1 = quiet low Earth orbit. Mode: primary, backup, off or tripped.',
    TEMPLATE_HEADER.join(','),
    '2026-12-20T21:50:00Z,SAT-A,61.2,14.8,182,0.42,0.86,1290,520,1.0,primary',
    '2026-12-20T21:50:10Z,SAT-A,61.4,14.9,184,0.43,0.86,1290,522,1.0,primary',
    '2026-12-20T21:50:00Z,SAT-B,58.0,13.1,170,0.39,0.91,1305,505,1.1,primary',
  ].join('\n') + '\n';
}

/* Export: the normalized dataset as JSON the importer reads back. */
export function datasetJson(ds, meta = {}) {
  const satellites = {};
  for (const s of ds.sats) satellites[s.id] = s.rows.map((r) => {
    const o = { time: ds.absolute ? new Date(r.time).toISOString() : r.time / 1000 };
    for (const k of s.channels) if (r[k] != null) o[k] = r[k];
    return o;
  });
  return JSON.stringify({ schema: TELEMETRY_SCHEMA, units: 'engine', ...meta, satellites }, null, 1);
}

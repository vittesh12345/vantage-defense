/* The telemetry importer: choose a file, map its columns to channels with
   units, read every problem with its row and a fix, preview the converted
   rows, and only then apply. The file is read with FileReader in this
   browser; nothing is uploaded. All checks are in sim/telemetry.js. */

import {
  parseFile, suggestMapping, applyMapping, detectorsFor, unitGuess, CHANNELS, UNITS, LIMITS_IMPORT,
} from '../../../sim/telemetry.js';
import { esc } from '../format.js';
import { pv } from '../provenance.js';

const SAMPLE_URL = '../data/samples/telemetry-sample.csv';
const TEMPLATE_URL = '../data/samples/telemetry-template.csv';
const unitOptions = (c) => (UNITS[c.kind] ? Object.entries(UNITS[c.kind]) : []);
const fmt = (v) => (typeof v === 'number' ? (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(3)) : esc(v ?? ''));

export function createImporter({ dlg, onApply }) {
  const st = { name: '', parsed: null, mapping: null, result: null, skip: false, busy: false };
  const $ = (sel) => dlg.querySelector(sel);

  dlg.innerHTML = `
    <div class="imp-head">
      <h2 id="imp-h">Import telemetry</h2>
      <p class="imp-sub">${pv('imported')} Read in this browser. Nothing is uploaded.</p>
    </div>
    <div class="imp-body" id="imp-body"></div>
    <div class="imp-foot" id="imp-foot"></div>`;
  dlg.setAttribute('aria-labelledby', 'imp-h');
  const body = $('#imp-body'), foot = $('#imp-foot');

  function chooseView(err = '') {
    st.parsed = null;
    body.innerHTML = `
      ${err ? `<p class="notice" data-tone="fault" role="alert"><b>That file could not be read.</b> ${esc(err)}</p>` : ''}
      <label class="drop" id="imp-drop">
        <input type="file" id="imp-file" accept=".csv,.tsv,.txt,.json,text/csv,application/json" class="sr">
        <b>Choose a CSV or JSON file</b>
        <span>or drop it here. Up to ${LIMITS_IMPORT.maxBytes / 1048576} MB, ${LIMITS_IMPORT.maxRows.toLocaleString('en-US')} rows, ${LIMITS_IMPORT.maxSats} satellites and ${LIMITS_IMPORT.maxSpanSec / 3600} h.</span>
      </label>
      <div class="imp-alt">
        <button type="button" class="btn" id="imp-sample">Use the sample file</button>
        <a class="btn" href="${TEMPLATE_URL}" download="vantage-telemetry-template.csv">Download the template</a>
      </div>
      <p class="mc-note">The sample is synthetic: three satellites from a seeded run of the simulator, one with a failing heat pipe. Its temperature column is in degrees Fahrenheit on purpose, so you can see how a unit problem is caught.</p>
      <details class="imp-schema"><summary>What the file should contain</summary>${schemaHtml()}</details>`;
    foot.innerHTML = '<button type="button" class="btn" data-imp="cancel">Cancel</button>';
    const input = $('#imp-file');
    input.addEventListener('change', () => { if (input.files[0]) readFile(input.files[0]); });
    const drop = $('#imp-drop');
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.dataset.over = '1'; });
    drop.addEventListener('dragleave', () => { delete drop.dataset.over; });
    drop.addEventListener('drop', (e) => { e.preventDefault(); delete drop.dataset.over; if (e.dataTransfer.files[0]) readFile(e.dataTransfer.files[0]); });
    $('#imp-sample').addEventListener('click', loadSample);
  }

  async function loadSample() {
    try {
      const r = await fetch(SAMPLE_URL, { cache: 'no-cache' });
      if (!r.ok) throw new Error(`the sample could not be loaded (HTTP ${r.status})`);
      useText('telemetry-sample.csv', await r.text());
    } catch (e) { chooseView(e.message); }
  }

  function readFile(file) {
    if (file.size > LIMITS_IMPORT.maxBytes) { chooseView(`It is ${(file.size / 1048576).toFixed(1)} MB; the importer takes up to ${LIMITS_IMPORT.maxBytes / 1048576} MB.`); return; }
    const fr = new FileReader();
    fr.onload = () => useText(file.name, String(fr.result));
    fr.onerror = () => chooseView('The browser could not read it.');
    fr.readAsText(file);
  }

  function useText(name, text) {
    try {
      st.name = name;
      st.parsed = parseFile(name, text);
      st.mapping = suggestMapping(st.parsed.header, st.parsed.rows);
      st.skip = false;
      validate();
      mapView();
    } catch (e) { chooseView(e.message); }
  }

  function validate() {
    st.result = applyMapping(st.parsed, st.mapping, { skipBadRows: st.skip });
  }

  function mapView() {
    const { header, rows } = st.parsed;
    const r = st.result;
    const colOpts = (sel) => `<option value="">Not in this file</option>${header.map((h, i) => `<option value="${i}"${sel === i ? ' selected' : ''}>${esc(h)}</option>`).join('')}`;
    const firstVal = (c) => {
      const p = r.preview[0];
      if (!st.mapping[c.key]) return '';
      if (!p) return '';
      if (c.key === 'time') return p.time > 1e11 ? new Date(p.time).toISOString().slice(0, 19).replace('T', ' ') : `${(p.time / 1000).toFixed(0)} s`;
      const v = p[c.key];
      if (v == null) return '';
      if (c.kind === 'ratio') return `${(v * 100).toFixed(1)}%`;
      if (c.kind === 'temp') return `${v.toFixed(1)} °C`;
      if (c.kind === 'power') return `${v.toFixed(0)} W`;
      return fmt(v);
    };
    const det = detectorsFor(Object.keys(st.mapping));
    body.innerHTML = `
      <p class="imp-file"><b>${esc(st.name)}</b> <span>${rows.length.toLocaleString('en-US')} rows, ${header.length} columns</span></p>
      ${problemsHtml(r)}
      <table class="imp-map">
        <caption class="sr">Column mapping</caption>
        <thead><tr><th scope="col">Channel</th><th scope="col">Column in your file</th><th scope="col">Unit</th><th scope="col">First row, as read</th></tr></thead>
        <tbody>${CHANNELS.map((c) => {
          const m = st.mapping[c.key];
          const units = unitOptions(c);
          const bad = r.problems.some((g) => g.field === c.key) || r.fatal.some((f) => f.field === c.key);
          return `<tr data-ch="${c.key}"${bad ? ' data-bad="1"' : ''}>
            <th scope="row">${esc(c.label)}${c.required ? ' <span class="req">required</span>' : ''}</th>
            <td><select data-col="${c.key}" aria-label="Column for ${esc(c.label)}">${colOpts(m ? m.col : null)}</select></td>
            <td>${units.length > 1 ? `<select data-unit="${c.key}" aria-label="Unit of ${esc(c.label)}"${m ? '' : ' disabled'}>${units.map(([u, cv]) => `<option value="${u}"${m && m.unit === u ? ' selected' : ''}>${esc(cv.label)}</option>`).join('')}</select>` : `<span class="imp-u">${c.kind === 'enum' ? 'primary, backup, off, tripped' : c.kind === 'number' ? 'index' : ''}</span>`}</td>
            <td class="num">${firstVal(c)}</td></tr>`;
        }).join('')}</tbody>
      </table>
      <div class="imp-dets"><h3>Detectors this file can run</h3><ul>${det.map((d) => `<li data-on="${d.on ? 1 : 0}"><i aria-hidden="true">${d.on ? '✓' : '·'}</i> ${esc(d.label)}${d.on ? '' : ` <span>needs ${d.missing.map((k) => esc(CHANNELS.find((c) => c.key === k).label.toLowerCase())).join(', ')}</span>`}</li>`).join('')}</ul></div>
      ${r.warnings.length ? `<ul class="imp-warn">${r.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
      ${previewHtml(r)}`;
    const nBad = r.counts.bad;
    foot.innerHTML = `
      <label class="check imp-skip"><input type="checkbox" id="imp-skip"${st.skip ? ' checked' : ''}${nBad ? '' : ' disabled'}> Skip rows with problems${nBad ? ` (${nBad.toLocaleString('en-US')})` : ''}</label>
      <button type="button" class="btn" data-imp="back">Choose another file</button>
      <button type="button" class="btn" data-imp="cancel">Cancel</button>
      <button type="button" class="btn btn-primary" data-imp="apply"${r.ok ? '' : ' disabled'}>${r.ok ? `Replay ${r.counts.valid.toLocaleString('en-US')} rows` : 'Fix the problems to continue'}</button>`;
    for (const s of body.querySelectorAll('select[data-col]')) s.addEventListener('change', () => {
      const key = s.dataset.col;
      if (s.value === '') delete st.mapping[key];
      else {
        const col = +s.value;
        for (const [k, m] of Object.entries(st.mapping)) if (m.col === col && k !== key) delete st.mapping[k];
        st.mapping[key] = { col, unit: unitGuess(key, st.parsed.header, st.parsed.rows, col) };
      }
      refresh(`select[data-col="${key}"]`);
    });
    for (const s of body.querySelectorAll('select[data-unit]')) s.addEventListener('change', () => {
      st.mapping[s.dataset.unit].unit = s.value;
      refresh(`select[data-unit="${s.dataset.unit}"]`);
    });
    for (const b of body.querySelectorAll('[data-fix-unit]')) b.addEventListener('click', () => {
      st.mapping[b.dataset.fixField].unit = b.dataset.fixUnit;
      refresh(`select[data-unit="${b.dataset.fixField}"]`);
    });
    const skip = $('#imp-skip');
    if (skip) skip.addEventListener('change', () => { st.skip = skip.checked; refresh('#imp-skip'); });
  }

  function refresh(focusSel) {
    validate();
    mapView();
    const el = focusSel && dlg.querySelector(focusSel);
    if (el && !el.disabled) el.focus();
    else { const s = dlg.querySelector('#imp-status'); if (s) s.focus(); }
  }

  async function apply() {
    if (!st.result || !st.result.ok || st.busy) return;
    st.busy = true;
    const ds = st.result.dataset;
    body.innerHTML = `<div class="imp-run" role="status"><span class="spin" aria-hidden="true"></span><b>Running the detectors</b><span id="imp-prog">Preparing ${ds.sats.length} satellites</span><progress id="imp-bar" max="1" value="0"></progress></div>`;
    foot.innerHTML = '';
    try {
      await onApply(ds, { name: st.name, rows: st.result.counts.valid, skipped: st.result.counts.bad }, (f) => {
        const bar = dlg.querySelector('#imp-bar'), p = dlg.querySelector('#imp-prog');
        if (bar) bar.value = f;
        if (p) p.textContent = `${Math.round(f * 100)}% of the timeline`;
      });
      dlg.close();
    } catch (e) {
      body.innerHTML = `<p class="notice" data-tone="fault" role="alert"><b>The replay could not be built.</b> ${esc(e.message)}</p>`;
      foot.innerHTML = '<button type="button" class="btn" data-imp="map">Back to the mapping</button>';
    } finally { st.busy = false; }
  }

  dlg.addEventListener('click', (e) => {
    const b = e.target.closest('[data-imp]');
    if (!b) return;
    const k = b.dataset.imp;
    if (k === 'cancel') dlg.close();
    else if (k === 'back') chooseView();
    else if (k === 'map') mapView();
    else if (k === 'apply') apply();
  });
  dlg.addEventListener('cancel', (e) => { if (st.busy) e.preventDefault(); });

  return {
    open() { chooseView(); dlg.showModal(); },
    async openSample() { chooseView(); dlg.showModal(); await loadSample(); },
    get state() { return st; },
  };
}

function problemsHtml(r) {
  const lines = [];
  for (const f of r.fatal) lines.push(`<li><b>${esc(f.message)}</b></li>`);
  for (const g of r.problems) {
    const rowsTxt = g.n === 1 ? `row ${g.rows[0]}` : `${g.n.toLocaleString('en-US')} rows, first ${g.rows.join(', ')}`;
    const fix = g.fix ? `<span class="imp-fix">${esc(g.fix.text)}</span>${g.fix.unit ? ` <button type="button" class="btn btn-fix" data-fix-field="${g.field}" data-fix-unit="${g.fix.unit}">Set unit to ${esc(UNITS[CHANNELS.find((c) => c.key === g.field).kind][g.fix.unit].label)}</button>` : ''}` : '';
    lines.push(`<li><b>Row ${g.first.line}, column "${esc(g.column)}":</b> ${esc(g.first.message)}. <span class="imp-n">${rowsTxt}.</span> ${fix}</li>`);
  }
  if (!lines.length) {
    return `<p class="notice" data-tone="ok" id="imp-status" tabindex="-1" role="status"><b>Every row checks out.</b> ${r.counts.valid.toLocaleString('en-US')} rows for ${r.counts.sats} ${r.counts.sats === 1 ? 'satellite' : 'satellites'}. Look over the mapping and the preview, then replay.</p>`;
  }
  return `<div class="notice imp-problems" data-tone="fault" id="imp-status" tabindex="-1" role="alert"><p><b>${r.fatal.length ? 'The file cannot be replayed yet.' : `${r.counts.bad.toLocaleString('en-US')} of ${r.counts.rows.toLocaleString('en-US')} rows have problems.`}</b> Fix the mapping, or skip those rows.</p><ul>${lines.join('')}</ul></div>`;
}

function previewHtml(r) {
  if (!r.preview.length) return '';
  const keys = CHANNELS.map((c) => c.key).filter((k) => r.preview.some((p) => p[k] != null));
  const unit = { Tj: '°C', Tp: '°C', pProc: 'W', gen: 'W', load: 'W' };
  return `<details class="imp-prev" open><summary>Preview: the first rows as Vantage will read them</summary><div class="imp-scroll"><table>
    <thead><tr>${keys.map((k) => `<th scope="col">${esc(CHANNELS.find((c) => c.key === k).label)}${unit[k] ? ` (${unit[k]})` : ''}</th>`).join('')}</tr></thead>
    <tbody>${r.preview.slice(0, 5).map((p) => `<tr>${keys.map((k) => `<td>${k === 'time' ? (p.time > 1e11 ? new Date(p.time).toISOString().slice(11, 19) : `${(p.time / 1000).toFixed(0)} s`) : fmt(p[k])}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div></details>`;
}

function schemaHtml() {
  return `<p>One row per satellite per sample. <b>time</b> and <b>satellite</b> are required; every other column is optional, and a detector runs only when its columns are there. Column names are matched for you, and you can change every choice.</p>
  <table class="imp-sch"><thead><tr><th scope="col">Channel</th><th scope="col">Units accepted</th><th scope="col">Valid range</th></tr></thead><tbody>
  ${CHANNELS.map((c) => `<tr><th scope="row">${esc(c.label)}</th><td>${c.kind === 'time' ? 'ISO 8601, Unix s or ms, seconds or minutes from start' : c.kind === 'id' ? 'any name or ID' : c.kind === 'enum' ? 'primary, backup, off, tripped' : unitOptions(c).map(([, u]) => esc(u.label)).join(', ')}</td><td>${c.range ? `${c.range[0]} to ${c.range[1]}` : ''}</td></tr>`).join('')}
  </tbody></table>`;
}

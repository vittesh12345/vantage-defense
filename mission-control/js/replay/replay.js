/* Replay mode: imported telemetry on a scrubbable timeline, with what the
   Vantage detectors and decision engine made of it at every moment.

   The timeline is computed once when a file is applied (sim/replay.js), so
   moving the cursor only reads it. Every value carries where it came from:
   Imported for the file's own channels, Model for estimates (heat path,
   time to the limits, battery forecast), and recommendations are labelled
   as a rules-based policy's, not executed. */

import { buildReplay, stepAt, incidentStateAt, decisionAt, STATUS_CODE, REPLAY_DT } from '../../../sim/replay.js';
import { INCIDENT_KINDS } from '../../../sim/vantage.js';
import { datasetJson, CHANNEL } from '../../../sim/telemetry.js';
import { LIMITS, PROFILES } from '../../../sim/hardware.js';
import { esc, clock } from '../format.js';
import { pv, pvi, kv } from '../provenance.js';
import { drawTimeline, timeFromPointer } from './timeline.js';
import { createImporter } from './importer.js';
import * as store from './store.js';

const SPEEDS = [10, 60, 300];
const STATUS_NAME = ['No data', 'Nominal', 'Watch', 'Fault'];
const STATUS_TONE = ['none', 'nominal', 'watch', 'threat'];
const STATE_TXT = { confirming: 'Confirming', recommended: 'Recommendation', cleared: 'Cleared in the telemetry', dismissed: 'Cleared before confirmation', 'awaiting-approval': 'Open at end of file' };
const STATE_TONE = { confirming: 'watch', recommended: 'threat', cleared: 'nominal', dismissed: 'none', 'awaiting-approval': 'threat' };
const REC_NOTE = 'Rules-based policy over mathematical models, not a trained AI model. Not executed: a replay cannot change what happened.';

export function createReplay(app, els) {
  const R = {
    rp: null, ds: null, meta: null, profiles: {}, persisted: null,
    sel: 0, cursor: 0, playing: false, speed: 60, incId: null, building: false, dirty: true, lastT: 0,
  };
  const importer = createImporter({ dlg: els.dialog, onApply: (ds, meta, onProgress) => applyDataset(ds, meta, {}, onProgress, true) });

  /* ---- data ---- */
  async function applyDataset(ds, meta, profiles, onProgress, persist) {
    R.building = true;
    renderPanel();
    try {
      const rp = await buildReplay(ds, { profiles, onProgress });
      R.rp = rp; R.ds = ds; R.meta = meta; R.profiles = Object.fromEntries(rp.sats.map((s) => [s.id, s.profile]));
      R.sel = Math.max(0, rp.sats.findIndex((s) => rp.incidents.some((i) => i.sat === s.idx && i.confirmedAt != null)));
      const first = rp.incidents.find((i) => i.confirmedAt != null);
      R.incId = first ? first.id : null;
      R.cursor = 0; R.playing = false;
      if (persist) R.persisted = await store.save({ v: 1, name: meta.name, rows: meta.rows, skipped: meta.skipped || 0, savedAt: Date.now(), dataset: ds, profiles: R.profiles });
    } finally {
      R.building = false;
    }
    R.dirty = true;
    renderAll();
  }

  async function restore() {
    const rec = await store.loadSaved();
    if (!rec || !rec.dataset) return false;
    R.persisted = true;
    await applyDataset(rec.dataset, { name: rec.name, rows: rec.rows, skipped: rec.skipped, savedAt: rec.savedAt }, rec.profiles || {}, null, false);
    return true;
  }

  async function setProfile(id, p) {
    R.profiles = { ...R.profiles, [id]: p };
    const keep = { sel: R.sel, cursor: R.cursor };
    await applyDataset(R.ds, R.meta, R.profiles, null, false);
    Object.assign(R, keep);
    await store.save({ v: 1, name: R.meta.name, rows: R.meta.rows, skipped: R.meta.skipped || 0, savedAt: R.meta.savedAt || Date.now(), dataset: R.ds, profiles: R.profiles });
    R.dirty = true;
    renderAll();
  }

  function exportJson() {
    const blob = new Blob([datasetJson(R.ds, { source: R.meta.name, exportedAt: new Date().toISOString(), note: 'Exported from Vantage Replay. Values in engine units (degrees C, W, fractions).' })], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(R.meta.name || 'telemetry').replace(/\.[a-z]+$/i, '')}.vantage.json`;
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
  }

  async function deleteData() {
    await store.remove();
    Object.assign(R, { rp: null, ds: null, meta: null, profiles: {}, persisted: null, playing: false, incId: null });
    renderAll();
    els.panel.querySelector('#rp-import')?.focus();
  }

  /* ---- time ---- */
  const tLabel = (s) => (R.rp && R.rp.absolute ? new Date(R.rp.t0 + s * 1000).toISOString().slice(11, 19) + ' UTC' : `T+${clock(s)}`);
  const tShort = (s) => (R.rp && R.rp.absolute ? new Date(R.rp.t0 + s * 1000).toISOString().slice(11, 16) : clock(s));
  function seek(s, { fromUser = true } = {}) {
    if (!R.rp) return;
    R.cursor = Math.max(0, Math.min(R.rp.span, s));
    if (fromUser) R.playing = false;
    R.dirty = true;
  }
  function setPlaying(on) {
    if (!R.rp) return;
    if (on && R.cursor >= R.rp.span) R.cursor = 0;
    R.playing = on;
    R.dirty = true;
  }

  /* ---- rendering: left panel ---- */
  function renderPanel() {
    const p = els.panel;
    if (R.building && !R.rp) { p.innerHTML = '<section class="lp-sec"><h2>Replay</h2><p class="lp-lede" role="status">Running the detectors over your file.</p></section>'; return; }
    if (!R.rp) {
      p.innerHTML = `
        <section class="lp-sec rp-empty">
          <h2>Replay your telemetry ${pv('imported')}</h2>
          <p class="lp-lede">Bring a CSV or JSON export from your own spacecraft. Vantage plays it through the same detectors and decision engine as the simulator, on a timeline you can scrub.</p>
          <button type="button" class="btn btn-primary btn-block" id="rp-import">Import a file</button>
          <button type="button" class="btn btn-block mt-8" id="rp-sample">Try the sample file</button>
          <p class="mc-note mt-8"><a href="../data/samples/telemetry-template.csv" download="vantage-telemetry-template.csv">Download the template</a> with every column and its unit.</p>
        </section>
        <section class="lp-sec">
          <h2>What happens to your file</h2>
          <ul class="rp-facts">
            <li>It is read in this browser. Nothing is uploaded.</li>
            <li>It is kept in this browser's storage until you delete it, and leaves only if you export it.</li>
            <li>Vantage is not connected to your spacecraft. Recommendations are shown, never sent.</li>
          </ul>
        </section>`;
      return;
    }
    const rp = R.rp;
    const k = stepAt(rp, R.cursor);
    const s = rp.sats[R.sel];
    p.innerHTML = `
      <section class="lp-sec">
        <h2>Dataset ${pv('imported')}</h2>
        <p class="rp-name">${esc(R.meta.name)}</p>
        <dl class="rp-meta">
          ${kv('Satellites', String(rp.sats.length), 'imported')}
          ${kv('Rows', `${(R.meta.rows || 0).toLocaleString('en-US')}${R.meta.skipped ? `, ${R.meta.skipped} skipped` : ''}`, 'imported')}
          ${kv('Covers', rp.span >= 5400 ? `${(rp.span / 3600).toFixed(1)} h` : `${Math.round(rp.span / 60)} min`, 'imported')}
          ${rp.absolute ? kv('Starts', `${new Date(rp.t0).toISOString().slice(0, 16).replace('T', ' ')} UTC`, 'imported') : ''}
        </dl>
        <p class="mc-note">${R.persisted ? 'Kept in this browser only.' : 'This browser cannot keep it: it lasts until you close the page.'}</p>
        <div class="rp-btns">
          <button type="button" class="btn" id="rp-import">Import another</button>
          <button type="button" class="btn" id="rp-export">Export JSON</button>
          <button type="button" class="btn" id="rp-delete">Delete</button>
        </div>
      </section>
      <section class="lp-sec">
        <h2>Satellites <span>status at the cursor</span></h2>
        <div class="rp-sats" role="listbox" aria-label="Imported satellites">
          ${rp.sats.map((x, i) => {
            const code = rp.series[i].status[k];
            const n = x.detectors.filter((d) => d.on).length;
            return `<button type="button" role="option" class="rp-sat" data-sat="${i}" aria-selected="${i === R.sel}" tabindex="${i === R.sel ? 0 : -1}" aria-label="${esc(x.id)}, ${STATUS_NAME[code]}"><i class="st st-${STATUS_TONE[code]}" aria-hidden="true"></i><b>${esc(x.id)}</b><span>${STATUS_NAME[code]} · ${n} of ${x.detectors.length} detectors</span></button>`;
          }).join('')}
        </div>
      </section>
      <section class="lp-sec">
        <h2>${esc(s.id)} hardware ${pv('model', 'the datasheet Vantage compares your telemetry with')}</h2>
        <label class="field"><span>Datasheet to compare against</span><select id="rp-profile">${Object.entries(PROFILES).map(([key, P]) => `<option value="${key}"${key === s.profile ? ' selected' : ''}>${key}: ${esc(P.arch)}</option>`).join('')}</select></label>
        <p class="mc-note">Your file does not say what hardware it came from. Pick the closest: the thermal model, power model and limits come from this datasheet. Changing it runs the file again.</p>
        <h3 class="rp-h3">Detectors on this file</h3>
        <ul class="rp-dets">${s.detectors.map((d) => `<li data-on="${d.on ? 1 : 0}"><i aria-hidden="true">${d.on ? '✓' : '·'}</i><span>${esc(d.label)}${d.on ? '' : `<em>needs ${d.missing.map((m) => esc(CHANNEL[m].label.toLowerCase())).join(', ')}</em>`}</span></li>`).join('')}
          <li data-on="0"><i aria-hidden="true">·</i><span>Corrupted model weights<em>needs known-answer test results, which the schema does not carry</em></span></li></ul>
      </section>
      <div class="honesty"><b>What is real here.</b> The channels in your file are <b>imported</b> as they are. The heat-path estimate and time-to-limit forecasts are <b>mathematical models</b> fitted to them. The orbit used to look ahead, the hosted workloads and the crosslinks are <b>modelled</b>, because the file does not describe them. Recommendations come from a <b>rules-based policy</b> and are never executed.</div>`;
  }

  /* ---- rendering: center ---- */
  function chartDefs() {
    const rp = R.rp, s = rp.sats[R.sel], o = rp.series[R.sel];
    const has = (k) => s.channels.includes(k);
    const D = PROFILES[s.profile].datasheet;
    const defs = [];
    if (has('Tj')) defs.push({ id: 'tj', title: 'Processor temperature', kind: 'imported', unit: '°C', lines: [{ v: o.Tj, tone: 'imported' }], limits: [{ v: LIMITS.tWarn, tone: 'watch', label: `${LIMITS.tWarn} °C limit`, always: true }, { v: LIMITS.tTrip, tone: 'threat', label: `${LIMITS.tTrip} °C trip`, always: true }], fmt: (v) => `${v.toFixed(1)} °C` });
    if (has('Tj') && has('Tp') && has('pProc')) {
      defs.push({ id: 'rjp', title: 'Heat path, chip to radiator', kind: 'model', note: 'identified from your temperatures and power', unit: 'K/W', lines: [{ v: o.Rjp, tone: 'model' }], limits: [{ v: D.Rjp, tone: 'faint', label: 'datasheet', always: true }], fmt: (v) => `${v.toFixed(3)} K/W, ${(v / D.Rjp).toFixed(1)}x datasheet` });
      defs.push({ id: 'ttrip', title: 'Forecast time to the trip limit', kind: 'model', note: 'thermal model run ahead 30 min; blank when no trip is forecast', unit: 'min', lines: [{ v: minutes(o.tTrip), tone: 'threat' }, { v: minutes(o.tWarn), tone: 'watch', dash: [5, 4] }], min: 0, max: 30, fmt: (v) => `${v.toFixed(1)} min` , legend: [['threat', 'to trip'], ['watch', 'to the operating limit']] });
    }
    if (has('pProc') || has('util')) defs.push({ id: 'pw', title: has('pProc') ? 'Processor power' : 'Processor utilization', kind: 'imported', unit: has('pProc') ? 'W' : '%', lines: [{ v: has('pProc') ? o.pProc : pctArr(o.util), tone: 'imported' }], fmt: (v) => (has('pProc') ? `${v.toFixed(0)} W` : `${v.toFixed(0)}%`) });
    if (has('soc')) defs.push({ id: 'soc', title: 'Battery state of charge', kind: 'imported', unit: '%', lines: [{ v: pctArr(o.soc), tone: 'imported' }, ...(has('gen') && has('load') ? [{ v: pctArr(o.minSoc), tone: 'model', dash: [5, 4] }] : [])], limits: [{ v: LIMITS.socShed * 100, tone: 'watch', label: 'load shed', always: true }], min: 0, max: 100, fmt: (v) => `${v.toFixed(0)}%`, legend: has('gen') && has('load') ? [['imported', 'measured'], ['model', 'forecast low over the next orbit']] : null });
    if (has('flux')) defs.push({ id: 'flux', title: 'Particle flux index', kind: 'imported', unit: '', lines: [{ v: o.flux, tone: 'imported' }], fmt: (v) => v.toFixed(2) });
    return defs;
  }
  const cache = new Map();
  function minutes(a) { return memo(a, 'min', () => a.map((x) => (x === x ? x / 60 : NaN))); }
  function pctArr(a) { return memo(a, 'pct', () => a.map((x) => (x === x ? x * 100 : NaN))); }
  function memo(a, tag, fn) {
    let m = cache.get(a);
    if (!m) { m = {}; cache.set(a, m); }
    return m[tag] || (m[tag] = fn());
  }

  function bandsFor(satIdx) {
    const out = [];
    for (const inc of R.rp.incidents) {
      if (inc.sat !== satIdx || inc.confirmedAt == null) continue;
      out.push({ t0: inc.openedAt, t1: inc.closedAt ?? R.rp.span, tone: inc.kind === 'power' ? 'watch' : 'threat' });
    }
    return out;
  }

  function renderMain() {
    const m = els.main;
    if (!R.rp) {
      m.innerHTML = `<div class="rp-hero">
        <div class="rp-hero-in">
          <p class="dr-kicker">${pv('imported')} Replay</p>
          <h2>See what Vantage would have caught in your own telemetry</h2>
          <p>Import a file and scrub through it. Temperatures, power and battery come from your file; Vantage's detectors read them as they arrive and say what they would have recommended, and when.</p>
          <ol class="rp-steps"><li><span><b>Import</b> a CSV or JSON file, or the sample.</span></li><li><span><b>Map</b> its columns and fix any unit problems the importer finds.</span></li><li><span><b>Scrub</b> the timeline and read each finding and recommendation.</span></li></ol>
          <div class="rp-hero-btns"><button type="button" class="btn btn-primary" data-rp="import">Import a file</button><button type="button" class="btn" data-rp="sample">Try the sample file</button></div>
        </div></div>`;
      return;
    }
    const s = R.rp.sats[R.sel];
    const defs = chartDefs();
    m.innerHTML = `
      <div class="rp-top">
        <div><p class="dr-kicker"><i class="st" id="rp-st" aria-hidden="true"></i><span id="rp-st-txt"></span></p><h2>${esc(s.id)} <span>${esc(s.arch)}, datasheet ${esc(s.profile)}</span></h2></div>
        <p class="rp-now num" id="rp-now" aria-live="off"></p>
      </div>
      <div class="rp-charts" tabindex="0" role="region" aria-label="Charts for the selected satellite">${defs.map((d) => `
        <figure class="rp-chart" data-chart="${d.id}">
          <figcaption><span class="rp-ct">${esc(d.title)} ${pvi(d.kind, d.note || '')}</span><b class="num" data-val="${d.id}"></b></figcaption>
          <canvas role="img" aria-label="${esc(d.title)} over the whole file. Click to move the cursor." data-cv="${d.id}"></canvas>
          ${d.legend ? `<p class="rp-leg">${d.legend.map(([t, l]) => `<span><i class="ln ln-${t}" aria-hidden="true"></i>${esc(l)}</span>`).join('')}</p>` : ''}
        </figure>`).join('')}
        ${defs.length ? '' : '<p class="notice">This satellite has no numeric channels to chart.</p>'}
      </div>
      <div class="rp-scrub">
        <div class="rp-track" id="rp-track">
          ${R.rp.incidents.filter((i) => i.confirmedAt != null).map((i) => `<span class="rp-mark" data-tone="${i.kind === 'power' ? 'watch' : 'threat'}" style="left:${(100 * i.openedAt / R.rp.span).toFixed(2)}%;width:${Math.max(0.6, 100 * ((i.closedAt ?? R.rp.span) - i.openedAt) / R.rp.span).toFixed(2)}%" title="${esc(`${i.satId}: ${INCIDENT_KINDS[i.kind]}`)}"></span>`).join('')}
          <input type="range" id="rp-range" min="0" max="${R.rp.span}" step="${REPLAY_DT}" value="${R.cursor}" aria-label="Replay time">
        </div>
        <div class="rp-axis num" aria-hidden="true"><span>${tShort(0)}</span><span>${tShort(R.rp.span / 2)}</span><span>${tShort(R.rp.span)}</span></div>
      </div>`;
    R.charts = defs.map((d) => ({ d, cv: m.querySelector(`[data-cv="${d.id}"]`), val: m.querySelector(`[data-val="${d.id}"]`) }));
    for (const c of R.charts) {
      const go = (e) => seek(timeFromPointer(c.cv, e, R.rp.span));
      c.cv.addEventListener('pointerdown', (e) => { go(e); c.cv.setPointerCapture(e.pointerId); });
      c.cv.addEventListener('pointermove', (e) => { if (e.buttons & 1) go(e); });
    }
    const range = m.querySelector('#rp-range');
    range.addEventListener('input', () => seek(+range.value));
    R.dirty = true;
  }

  function drawCharts() {
    if (!R.rp || !R.charts) return;
    const k = stepAt(R.rp, R.cursor);
    const bands = bandsFor(R.sel);
    for (const c of R.charts) {
      drawTimeline(c.cv, { span: R.rp.span, dt: R.rp.dt, cursor: R.cursor, lines: c.d.lines, limits: c.d.limits, min: c.d.min, max: c.d.max, bands });
      const v = c.d.lines[0].v[k];
      c.val.textContent = v === v && v != null ? c.d.fmt(v) : (c.d.id === 'ttrip' ? 'no trip forecast' : 'no data');
    }
    const code = R.rp.series[R.sel].status[k];
    const st = els.main.querySelector('#rp-st');
    if (st) st.className = `st st-${STATUS_TONE[code]}`;
    const tx = els.main.querySelector('#rp-st-txt');
    if (tx) tx.textContent = STATUS_NAME[code];
    const now = els.main.querySelector('#rp-now');
    if (now) now.textContent = `${tLabel(R.cursor)} · ${clock(R.cursor)} of ${clock(R.rp.span)}`;
    const range = els.main.querySelector('#rp-range');
    if (range && document.activeElement !== range) range.value = String(R.cursor);
    if (range) range.setAttribute('aria-valuetext', `${tLabel(R.cursor)}, ${clock(R.cursor)} into the file`);
  }

  /* ---- rendering: right drawer ---- */
  function renderDrawer() {
    const d = els.drawer;
    if (!R.rp) {
      d.innerHTML = `<div class="drawer-empty"><h2>Findings appear here</h2><p>For every moment of your file: what Vantage's detectors flagged, its diagnosis, and the recovery it would recommend, with every option it weighed and why.</p></div>`;
      return;
    }
    const rp = R.rp, t = R.cursor;
    const active = rp.incidents.filter((i) => incidentStateAt(i, t) && (i.confirmedAt != null || incidentStateAt(i, t) === 'confirming'));
    const now = active.filter((i) => ['confirming', 'recommended'].includes(incidentStateAt(i, t)));
    const inc = rp.incidents.find((i) => i.id === R.incId) || now[0] || null;
    const head = `<div class="dr-head"><div><p class="dr-kicker">At the cursor</p><h2 class="num">${esc(tLabel(t))}</h2><p class="dr-ids">${now.length ? `${now.length} open ${now.length === 1 ? 'finding' : 'findings'}` : 'Nothing open at this moment'}</p></div><button type="button" class="btn" data-rp="next" title="Jump to the next finding">Next finding</button></div>`;
    const list = now.length ? `<section class="dr-sec"><h3>Open now ${pv('model', 'from the detectors reading your file')}</h3><ul class="rp-incs">${now.map((i) => incCard(i, t)).join('')}</ul></section>` : '';
    const detail = inc ? incDetail(inc, t) : '';
    d.innerHTML = head + list + detail + findingsHtml();
  }

  function incCard(i, t) {
    const st = incidentStateAt(i, t);
    return `<li><button type="button" class="rp-inc" data-inc="${i.id}" aria-pressed="${i.id === R.incId}"><span class="chip" data-tone="${STATE_TONE[st] || 'none'}">${esc(STATE_TXT[st] || st)}</span><b>${esc(INCIDENT_KINDS[i.kind])}</b><span>${esc(i.satId)} · opened ${esc(tShort(i.openedAt))}</span></button></li>`;
  }

  function incDetail(i, t) {
    const st = incidentStateAt(i, t);
    if (!st) {
      return `<section class="dr-sec"><h3>${esc(INCIDENT_KINDS[i.kind])} on ${esc(i.satId)}</h3><p class="rp-p">Not yet detected at the cursor. It opens at ${esc(tLabel(i.openedAt))}.</p><button type="button" class="btn" data-seek="${i.openedAt}">Go to ${esc(tShort(i.openedAt))}</button></section>`;
    }
    const dec = decisionAt(i, t);
    let html = `<section class="dr-sec rp-detail"><h3>${esc(INCIDENT_KINDS[i.kind])} on ${esc(i.satId)} <span class="chip" data-tone="${STATE_TONE[st] || 'none'}">${esc(STATE_TXT[st] || st)}</span></h3>
      <ol class="rp-tl">
        <li><button type="button" data-seek="${i.openedAt}">${esc(tShort(i.openedAt))}</button> Detected</li>
        ${i.confirmedAt != null ? `<li><button type="button" data-seek="${i.confirmedAt}">${esc(tShort(i.confirmedAt))}</button> Confirmed</li>` : ''}
        ${i.trippedAt != null ? `<li><button type="button" data-seek="${i.trippedAt}">${esc(tShort(i.trippedAt))}</button> Processor tripped (in the file)</li>` : ''}
        ${i.closedAt != null ? `<li><button type="button" data-seek="${i.closedAt}">${esc(tShort(i.closedAt))}</button> ${esc(STATE_TXT[i.state] || i.state)}</li>` : ''}
      </ol>`;
    if (i.confirmedAt != null && t >= i.confirmedAt && i.diagnosis.length) {
      html += `<h4>Diagnosis at confirmation, ${esc(tShort(i.confirmedAt))} ${pvi('model', 'from the detectors and the datasheet you picked')}</h4><ul class="rp-diag">${i.diagnosis.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`;
    }
    if (dec) {
      const sel = dec.selected;
      html += `<div class="rec" data-novalid="${dec.noValid ? 1 : 0}">
        <p class="rec-k">${dec.noValid ? 'No valid action' : 'Recommended'} at ${esc(tShort(dec.at))} ${pvi('model', REC_NOTE)}</p>
        <p class="rec-a">${esc(dec.noValid ? `Every option breaks a hard constraint. Fallback: ${sel.label.toLowerCase()} and hand it to an operator.` : sel.label)}</p>
        ${sel.summary && !dec.noValid ? `<p class="rec-s">${esc(sel.summary)}</p>` : ''}
        <p class="rec-n">${esc(REC_NOTE)}</p>
      </div>
      <details class="rp-opts"><summary>All ${dec.options.length} options it weighed</summary><ol>${dec.options.map((o, j) => `<li data-valid="${o.valid ? 1 : 0}"${j === dec.selectedIndex ? ' data-sel="1"' : ''}><b>${esc(o.label)}</b>${o.valid ? `<span>Valid${o.pred && o.pred.peakTj != null && isFinite(o.pred.peakTj) ? `, forecast peak ${o.pred.peakTj.toFixed(0)} °C` : ''}${j === dec.selectedIndex ? ', best score' : ''}</span>` : `<span>${esc((o.unavailable || (o.violations || [])[0] || 'Not valid'))}</span>`}</li>`).join('')}</ol>
      ${dec.rationale && dec.rationale.length ? `<p class="rp-p">${dec.rationale.map(esc).join(' ')}</p>` : ''}
      ${dec.options.some((o) => o.action === 'transfer') ? '<p class="mc-note">Transfers move a modelled workload over modelled crosslinks: your file says how busy each processor is, not what it runs.</p>' : ''}</details>`;
      if (i.decisions.length > 1) html += `<h4>Recommendation history</h4><ol class="rp-tl">${i.decisions.map((x) => `<li><button type="button" data-seek="${x.at}">${esc(tShort(x.at))}</button> ${esc(x.noValid ? 'No valid action' : x.selected.label)}<span> · ${esc(x.reason === 'initial' ? 'first decision' : x.reason)}</span></li>`).join('')}</ol>`;
    }
    return html + '</section>';
  }

  function findingsHtml() {
    const ev = R.rp.events.filter((e) => EVENT_TEXT[e.type]);
    if (!ev.length) return `<section class="dr-sec"><h3>All findings in this file</h3><p class="rp-p">The detectors found nothing to flag in this file.</p></section>`;
    return `<section class="dr-sec"><h3>All findings in this file</h3><ol class="rp-find">${ev.map((e) => `<li data-past="${e.t <= R.cursor ? 1 : 0}"><button type="button" data-seek="${e.t}">${esc(tShort(e.t))}</button><span><b>${esc(R.rp.sats[e.sat] ? R.rp.sats[e.sat].id : '')}</b> ${esc(EVENT_TEXT[e.type](e, R.rp))}</span></li>`).join('')}</ol></section>`;
  }

  function renderAll() {
    renderPanel();
    renderMain();
    renderDrawer();
    R.lastSig = sig();
    R.dirty = true;
  }

  // the panel and drawer depend on the cursor only through these
  function sig() {
    if (!R.rp) return 'none';
    const k = stepAt(R.rp, R.cursor);
    const st = R.rp.series.map((o) => o.status[k]).join('');
    const inc = R.rp.incidents.map((i) => `${incidentStateAt(i, R.cursor) || '-'}${decisionAt(i, R.cursor) ? decisionAt(i, R.cursor).at : ''}`).join(',');
    const past = R.rp.events.filter((e) => e.t <= R.cursor).length;
    return `${st}|${inc}|${past}|${R.incId}|${R.sel}`;
  }

  /* ---- events ---- */
  function onClick(e) {
    const b = e.target.closest('button, a');
    if (!b) return;
    if (b.id === 'rp-import' || b.dataset.rp === 'import') importer.open();
    else if (b.id === 'rp-sample' || b.dataset.rp === 'sample') importer.openSample();
    else if (b.id === 'rp-export') exportJson();
    else if (b.id === 'rp-delete') { if (confirm(`Delete "${R.meta.name}" from this browser? Export it first if you want to keep a copy.`)) deleteData(); }
    else if (b.dataset.sat != null) { R.sel = +b.dataset.sat; renderAll(); els.panel.querySelector(`[data-sat="${R.sel}"]`)?.focus(); }
    else if (b.dataset.inc != null) { R.incId = +b.dataset.inc; const inc = R.rp.incidents.find((i) => i.id === R.incId); if (inc) R.sel = inc.sat; renderAll(); els.drawer.querySelector(`[data-inc="${R.incId}"]`)?.focus(); }
    else if (b.dataset.seek != null) seek(+b.dataset.seek);
    else if (b.dataset.rp === 'next') nextFinding();
  }
  function nextFinding() {
    const ev = R.rp.events.filter((e) => EVENT_TEXT[e.type] && e.t > R.cursor + 1e-6);
    if (ev.length) {
      seek(ev[0].t);
      const inc = R.rp.incidents.find((i) => i.sat === ev[0].sat && i.openedAt <= ev[0].t && (i.closedAt == null || i.closedAt >= ev[0].t));
      if (inc) { R.incId = inc.id; R.sel = inc.sat; renderAll(); }
      else if (R.rp.sats[ev[0].sat]) { R.sel = ev[0].sat; renderAll(); }
    }
  }
  for (const el of [els.panel, els.main, els.drawer]) el.addEventListener('click', onClick);
  els.panel.addEventListener('change', (e) => {
    if (e.target.id === 'rp-profile') setProfile(R.rp.sats[R.sel].id, e.target.value);
  });
  els.panel.addEventListener('keydown', (e) => {
    const b = e.target.closest('.rp-sat');
    if (!b || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const n = R.rp.sats.length;
    R.sel = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (R.sel + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
    renderAll();
    els.panel.querySelector(`[data-sat="${R.sel}"]`)?.focus();
  });
  // header time controls
  els.time.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !R.rp) return;
    if (b.dataset.rpt === 'play') setPlaying(!R.playing);
    else if (b.dataset.rpt === 'start') seek(0);
    else if (b.dataset.rpt === 'end') seek(R.rp.span);
    else if (b.dataset.rspeed) { R.speed = +b.dataset.rspeed; R.dirty = true; }
  });
  window.addEventListener('resize', () => { R.dirty = true; });

  function syncTime() {
    const t = els.time;
    t.dataset.ready = R.rp ? '1' : '0';
    for (const b of t.querySelectorAll('button')) b.disabled = !R.rp;
    const play = t.querySelector('[data-rpt="play"]');
    play.setAttribute('aria-label', R.playing ? 'Pause replay' : 'Play replay');
    play.innerHTML = R.playing
      ? '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="2" width="3.5" height="12"/><rect x="9.5" y="2" width="3.5" height="12"/></svg>'
      : '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2l10 6-10 6z"/></svg>';
    for (const b of t.querySelectorAll('[data-rspeed]')) b.setAttribute('aria-pressed', String(+b.dataset.rspeed === R.speed));
    t.querySelector('#rpt-clock').textContent = R.rp ? tLabel(R.cursor) : '--';
  }

  return {
    async show(on) {
      if (!on) { R.playing = false; return; }
      if (!R.rp && !R.building && !R.restored) {
        R.restored = true;
        renderAll();
        syncTime();
        await restore();
        if (!R.rp && new URLSearchParams(location.search).get('sample') === '1') importer.openSample();
      }
      renderAll();
      syncTime();
    },
    frame(now) {
      const dt = Math.min(0.1, (now - (R.lastT || now)) / 1000);
      R.lastT = now;
      if (R.rp && R.playing) {
        R.cursor = Math.min(R.rp.span, R.cursor + dt * R.speed);
        if (R.cursor >= R.rp.span) R.playing = false;
        R.dirty = true;
      }
      if (!R.dirty) return;
      R.dirty = false;
      if (R.rp) {
        const s = sig();
        if (s !== R.lastSig) {
          R.lastSig = s;
          const focusInPanel = els.panel.contains(document.activeElement) || els.drawer.contains(document.activeElement);
          renderPanel();
          if (!focusInPanel || !R.playing) renderDrawer();
        }
        drawCharts();
      }
      syncTime();
    },
    togglePlay() { setPlaying(!R.playing); },
    importer,
    get state() { return R; },
  };
}

const EVENT_TEXT = {
  'maint:thermal-degradation': (e) => `heat path ${e.data.ratio.toFixed(1)}x its datasheet value: degraded`,
  'maint:thermal-trend': (e) => `heat path still degrading, doubling every ${e.data.doubling}`,
  'incident:open': (e, rp) => `${(INCIDENT_KINDS[incKind(rp, e)] || 'Problem').toLowerCase()} suspected`,
  'incident:confirm': (e, rp) => `${(INCIDENT_KINDS[incKind(rp, e)] || 'Problem').toLowerCase()} confirmed`,
  decision: (e) => (e.data.noValid ? 'no valid action: hold safe and escalate' : `recommends: ${ACTION_TXT[e.data.action] || e.data.action}`),
  'incident:tripped': () => 'processor tripped, as the file shows',
  'incident:close': (e) => (e.data.state === 'cleared' ? 'condition no longer in the telemetry' : `incident ${e.data.state}`),
  'incident:dismissed': () => 'cleared before confirmation',
};
const ACTION_TXT = {
  transfer: 'move the workload to another satellite', reduce: 'reduce processor utilization', defer: 'defer the workload', continue: 'continue processing',
  'safe-mode': 'protective safe mode', backup: 'switch to the spare processor', 'power-cycle': 'power-cycle the processor', repeat: 'repeat the computation',
  restart: 'restart the processor', 'kill-runaway': 'stop the runaway process', 'reload-weights': 'reload the model weights',
};
function incKind(rp, e) { const i = rp.incidents.find((x) => x.id === (e.data && e.data.id)); return i ? i.kind : e.data && e.data.kind; }

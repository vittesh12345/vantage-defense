/* DOM renderers for Mission Control's panels. Each reads engine state and
   writes text; none of them computes an outcome. */

import { PROFILES, LIMITS } from '../../sim/hardware.js';
import { COMPUTING } from '../../sim/physics.js';
import { drawSeries } from './charts.js';
import { pv } from './provenance.js';
import { term } from './glossary.js';
import { lessons } from '../../sim/incidents.js';
import { heatPath, doublingText } from '../../sim/maintenance.js';
import {
  esc, clock, tplus, pct, num, degC, watts, wh, mins, VERIF_LABEL, VERIF_LONG, MODE_LABEL,
  STATE_TONE, STATE_LABEL, CRIT_LABEL,
} from './format.js';

const VLEVEL = ['none', 'abft', 'dmr', 'tmr'];

/* Display status. Vantage worlds carry the policy's own status; the
   conventional worlds have no onboard monitor, so their globe shows only
   what physically happened (a trip, a throttle, a payload switched off). */
export function displayStatus(S) {
  return S.sats.map((sat) => {
    if (S.policy === 'vantage') return sat.mode === 'off' && sat.offReason === 'shed' ? 'watch' : sat.status;
    if (sat.mode === 'tripped') return 'fault';
    if (sat.mode === 'off') return 'watch';
    if (sat.throttled) return 'watch';
    return 'nominal';
  });
}

/* ------------------------------------------------------------------ */
/* Fleet board                                                          */
/* ------------------------------------------------------------------ */
export function buildFleet(el, S, onSelect) {
  el.innerHTML = '';
  for (let p = 0; p < 3; p++) {
    const h = document.createElement('div');
    h.className = 'fleet-plane';
    h.textContent = `Plane ${p + 1}`;
    el.appendChild(h);
    for (let s = 0; s < 8; s++) {
      const sat = S.sats[p * 8 + s];
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tile';
      b.dataset.idx = sat.idx;
      b.setAttribute('role', 'option');
      b.innerHTML = `<span class="t1 mono"><span>${sat.id.slice(4)}</span><i>${sat.vendor}</i></span><span class="t2 mono"><em></em></span><span class="rad" aria-hidden="true"></span>`;
      b.tabIndex = sat.idx === 0 ? 0 : -1;
      b.addEventListener('click', () => onSelect(sat.idx));
      el.appendChild(b);
    }
  }
  /* One tab stop for the whole grid; arrows move within it (4 columns, two
     rows per plane), Home and End jump to the ends, Enter or Space selects. */
  el.setAttribute('aria-orientation', 'horizontal');
  el.addEventListener('keydown', (e) => {
    const tiles = [...el.querySelectorAll('.tile')];
    const i = tiles.indexOf(document.activeElement);
    if (i < 0) return;
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 4, ArrowUp: -4, Home: -i, End: tiles.length - 1 - i }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    const j = Math.max(0, Math.min(tiles.length - 1, i + step));
    tiles[i].tabIndex = -1;
    tiles[j].tabIndex = 0;
    tiles[j].focus();
  });
}

/* One line per satellite: junction and load, or what the processor is doing
   instead of computing. Shared with the homepage's live panel. */
export function tileText(sat) {
  if (sat.mode === 'tripped') return 'TRIP';
  if (sat.mode === 'off') return sat.offReason === 'shed' ? 'SHED' : sat.offReason === 'safe' ? 'SAFE' : 'OFF';
  if (sat.mode === 'rebooting') return 'REBOOT';
  if (sat.mode === 'power-cycle') return 'POWER CYCLE';
  if (sat.mode === 'backup' || sat.mode === 'backup-start') return `${sat.tm.Tj.toFixed(0)}° SPARE`;
  return `${sat.tm.Tj.toFixed(0)}° ${Math.round(sat.tm.util * 100)}%`;
}

export function updateFleet(el, S, status, selected) {
  for (const b of el.querySelectorAll('.tile')) {
    const sat = S.sats[+b.dataset.idx];
    const st = sat.mode === 'off' ? 'off' : status[sat.idx];
    if (b.dataset.st !== st) b.dataset.st = st;
    const sel = String(selected === sat.idx);
    if (b.getAttribute('aria-selected') !== sel) b.setAttribute('aria-selected', sel);
    const rad = sat.flux.total >= 5 ? '1' : '0';
    if (b.dataset.rad !== rad) b.dataset.rad = rad;
    const txt = tileText(sat);
    const em = b.querySelector('em');
    if (em.textContent !== txt) em.textContent = txt;
    b.title = `${sat.id} · Vendor ${sat.vendor} · ${sat.note || 'nominal'}`;
    const label = `${sat.id}, vendor ${sat.vendor}, ${st === 'off' ? 'processor off' : st}, ${txt}, simulated`;
    if (b.getAttribute('aria-label') !== label) b.setAttribute('aria-label', label);
  }
}

/* ------------------------------------------------------------------ */
/* Satellite inspector                                                  */
/* ------------------------------------------------------------------ */
const CHARTS = [
  { key: 'Tj', label: 'Junction temperature', unit: '°C', limits: [{ v: LIMITS.tWarn, tone: 'watch' }, { v: LIMITS.tTrip, tone: 'threat' }], fmt: (v) => `${v.toFixed(1)} °C` },
  { key: 'pProc', label: 'Processor power', unit: 'W', fmt: (v) => `${v.toFixed(0)} W`, floor: 0 },
  { key: 'util', label: 'Processor utilization', min: 0, max: 1.05, fmt: (v) => `${Math.round(v * 100)}%` },
  { key: 'verif', label: 'Verification level', html: `Verification level: ${term('abft', 'ABFT')}, ${term('dmr', 'DMR')} or ${term('tmr', 'TMR')}`, min: -0.2, max: 3.2, step: true, fmt: (v) => VERIF_LABEL[VLEVEL[Math.round(v)]] },
  { key: 'flux', label: 'Particle flux index (log)', html: `Particle ${term('flux', 'flux index')} (log)`, min: 0.8, max: 300, log: true, color: '#b48cff', fmt: (v) => v.toFixed(1) },
  { key: 'soc', label: 'Battery state of charge', min: 0, max: 1, limits: [{ v: LIMITS.socShed, tone: 'watch' }, { v: LIMITS.socSafe, tone: 'threat' }], fmt: (v) => `${Math.round(v * 100)}%` },
];

export function buildInspector(root) {
  root.innerHTML = `
    <div class="sat-head">
      <h3><span data-f="id">SAT</span><span class="mc-chip" data-f="chip">NOMINAL</span>${pv('sim', 'every value on this satellite comes from the simulation engine')}</h3>
      <p data-f="arch"></p>
      <p data-f="note" class="mono" style="font-size:13px"></p>
    </div>
    <div class="readouts" data-f="readouts"></div>
    <div class="charts">
      ${CHARTS.map((c) => `<div class="chart"><div class="ch"><span>${c.html || esc(c.label)}</span><b data-c="${c.key}">--</b></div><canvas data-cv="${c.key}" aria-label="${c.label} history"></canvas></div>`).join('')}
      <div class="chart-axis"><span data-f="axis0">-30 min</span><span>now</span></div>
    </div>
    <div class="sec"><h4>Hosted workloads <span class="tag" data-k="phys">Simulated</span></h4><div data-f="wls"></div></div>
    <div class="sec"><h4>Predictive maintenance <span class="tag">Mathematical model</span></h4><dl class="kv" data-f="pm"></dl>
      <p class="mc-note">Estimated by Vantage from noisy telemetry (recursive least squares on the thermal network and a fitted growth rate for the heat path, energy balance on the battery), compared with the vendor datasheet. The simulator's true values are hidden from it.</p></div>`;
}

function readout(label, value, tone) {
  return `<div><span>${esc(label)}</span><b${tone ? ` data-tone="${tone}"` : ''}>${esc(value)}</b></div>`;
}

export function updateInspector(root, sim, idx, events) {
  const S = sim.S;
  const sat = S.sats[idx];
  const P = PROFILES[sat.vendor];
  const status = displayStatus(S)[idx];
  const q = (f) => root.querySelector(`[data-f="${f}"]`);
  q('id').textContent = sat.id;
  const chip = q('chip');
  const chipText = sat.mode === 'off' ? (sat.offReason === 'safe' ? 'SAFE MODE' : sat.offReason === 'shed' ? 'LOAD SHED' : 'PAYLOAD OFF') : status.toUpperCase();
  chip.textContent = chipText;
  chip.dataset.tone = status;
  q('arch').textContent = sat.orbitOf
    ? `${P.vendor} · ${P.arch} · on the orbit of ${sat.orbitOf.name} (NORAD ${sat.orbitOf.norad}), from its public elements`
    : `${P.vendor} · ${P.arch} · plane ${sat.plane + 1}, slot ${sat.slot + 1}`;
  q('note').textContent = S.policy === 'vantage' ? (sat.note || 'All channels inside limits.') : 'Conventional operations: no onboard monitoring.';

  const tm = sat.tm;
  const tjTone = tm.Tj >= LIMITS.tTrip ? 'fault' : tm.Tj >= LIMITS.tWarn ? 'watch' : null;
  let verif = 'none';
  for (const w of S.wls) if (w.host === idx && w.state === 'run') if (VLEVEL.indexOf(w.verif) > VLEVEL.indexOf(verif)) verif = w.verif;
  const est = sat.est;
  const hp = est ? heatPath(sat, S.t) : null;
  const ratio = hp ? hp.R / sat.D.Rjp : null;
  q('readouts').innerHTML = [
    readout('Junction', degC(tm.Tj), tjTone),
    readout('Radiator plate', degC(tm.Tp)),
    readout('Proc. power', watts(tm.pProc)),
    readout('Utilization', pct(tm.util)),
    readout('Battery', pct(tm.soc), tm.soc < LIMITS.socShed ? 'watch' : null),
    readout('Solar input', watts(tm.gen)),
    readout('Flux index', tm.flux.toFixed(1), tm.flux >= 5 ? 'watch' : null),
    readout('Verification', VERIF_LABEL[verif], verif === 'dmr' || verif === 'tmr' ? 'watch' : null),
    readout('Processor', MODE_LABEL[sat.mode] || sat.mode, sat.mode === 'tripped' ? 'fault' : (COMPUTING.has(sat.mode) ? null : 'watch')),
    readout('Position', `${sat.lat.toFixed(0)}°, ${sat.lon.toFixed(0)}°`),
    readout('Light', sat.sunlit ? 'Sunlit' : 'Eclipse'),
    readout('Hardware health', pct(sat.health, 2), sat.health < 0.98 ? 'watch' : null),
  ].join('');

  // charts from the engine's history ring buffer
  const win = 1800;
  const ser = sim.series(idx, CHARTS.map((c) => c.key), S.t - win - 20);
  const markers = [];
  for (const ev of events) {
    if (ev.t < S.t - win) continue;
    if (ev.type === 'fault:injected' && (ev.sat == null || ev.sat === idx)) markers.push({ t: ev.t, tone: ev.data && ev.data.type === 'spe' ? 'rad' : 'threat' });
    else if (ev.sat === idx && (ev.type === 'decision' || ev.type === 'incident:open')) markers.push({ t: ev.t, tone: 'watch' });
  }
  for (const c of CHARTS) {
    const cv = root.querySelector(`[data-cv="${c.key}"]`);
    const vals = ser[c.key];
    drawSeries(cv, ser.t, vals, { ...c, window: win, now: S.t, markers });
    const last = vals.length ? vals[vals.length - 1] : null;
    root.querySelector(`[data-c="${c.key}"]`).textContent = last == null ? '--' : c.fmt(last);
  }
  q('axis0').textContent = `-${Math.round(win / 60)} min`;

  // workloads
  const wls = S.wls.filter((w) => w.host === idx);
  const incoming = S.transfers.filter((tr) => tr.to === idx && (tr.state === 'active' || tr.state === 'stalled'));
  q('wls').innerHTML = (wls.length ? wls.map((w) => {
    const out = S.transfers.find((tr) => tr.wid === w.id && (tr.state === 'active' || tr.state === 'stalled'));
    const st = out ? `moving to ${S.sats[out.to].id} ${pct(out.sentGB / out.sizeGB)}` : w.state === 'run' ? 'running' : w.state === 'defer' ? 'deferred' : 'held';
    return `<div class="wl"><span class="id">${w.id}</span><span class="nm">${esc(w.name)}</span><span class="vf">${VERIF_LABEL[w.verif]}</span>
      <span class="sub">${CRIT_LABEL[w.crit]} · ${st} · ${num(w.delivered)} results, ${num(w.caught)} caught by verification, ${num(w.lost)} inputs lost</span></div>`;
  }).join('') : '<p class="mc-note">No workloads hosted.</p>')
    + incoming.map((tr) => `<div class="wl"><span class="id">${tr.wid}</span><span class="nm">Incoming from ${S.sats[tr.from].id}</span><span class="vf">${pct(tr.sentGB / tr.sizeGB)}</span><span class="sub">${tr.sizeGB} GB checkpoint over ${tr.path.length - 1} hop${tr.path.length > 2 ? 's' : ''}</span></div>`).join('');

  // predictive maintenance (Vantage's belief)
  if (S.policy !== 'vantage' || !est) {
    q('pm').innerHTML = '<dt>Onboard monitoring</dt><dd>none</dd>';
  } else {
    const prog = est.prog;
    const pw = est.power;
    const rows = [
      ['Heat-path resistance', `${(hp.R * 1000).toFixed(0)} mK/W (${ratio.toFixed(2)}x datasheet)`, ratio > 1.5 ? 'watch' : null],
      ['Heat-path trend', hp.rate > 0 ? `doubling every ${doublingText(hp.rate)}` : est.trWin.length >= 16 ? 'no growth measured' : 'measuring', hp.rate > 0 ? 'watch' : null],
      ['Thermal prognosis', !COMPUTING.has(sat.mode) ? 'processor off' : prog ? (prog.tTrip != null ? `trip in ${mins(prog.tTrip)}` : prog.tWarn != null ? `85 °C in ${mins(prog.tWarn)}` : `peak ${prog.peak.toFixed(0)} °C in 30 min`) : 'pending', prog && (prog.tTrip != null || prog.tWarn != null) ? 'watch' : null],
      ['Solar array estimate', `${est.arrayW.toFixed(0)} W of ${sat.D.arrayW} W`, est.arrayW < 0.8 * sat.D.arrayW ? 'watch' : null],
      ['Battery estimate', `${est.battWh.toFixed(0)} Wh of ${sat.D.battWh} Wh`, est.battWh < 0.8 * sat.D.battWh ? 'watch' : null],
      ['Power prognosis', pw ? `min ${pct(pw.minSoc)} next orbit` : 'pending', pw && pw.minSoc < LIMITS.socShed ? 'watch' : null],
      ['Latch-up current residual', `${(Math.abs(est.latchRes) < 0.05 ? 0 : est.latchRes).toFixed(1)} W`, est.latchRes > 6 ? 'watch' : null],
      ['Unexplained utilization', pct(est.utilRes), est.utilRes > 0.05 ? 'watch' : null],
    ];
    if (sat.D.backup) rows.push(['Spare processor', est.backupKnownDead ? 'failed to start' : 'cold, untested', est.backupKnownDead ? 'fault' : null]);
    q('pm').innerHTML = rows.map(([k, v, t]) => `<dt>${esc(k)}</dt><dd${t ? ` data-tone="${t}"` : ''}>${esc(v)}</dd>`).join('');
  }
}

/* ------------------------------------------------------------------ */
/* Vantage: incidents, diagnosis, ranked recovery options               */
/* ------------------------------------------------------------------ */
function optMetrics(o) {
  const p = o.pred;
  if (!p) return '';
  return `<div class="opt-m">
    <div>Reliability<b>${pct(p.reliability)}</b></div>
    <div>Energy<b>${wh(p.energyWh)}</b></div>
    <div>Recovery<b>${p.recoverySec == null ? '> 30 min' : mins(p.recoverySec)}</b></div>
    <div>Mission impact<b>${p.missionImpact <= 0.005 ? 'none' : `${pct(p.missionImpact)} output`}</b></div>
  </div>`;
}

function optionRow(S, o, i, selIdx, canApprove) {
  const sel = i === selIdx;
  const tgt = o.target != null ? ` to ${S.sats[o.target].id}` : '';
  const via = o.route && o.route.path.length > 2 ? ` via ${o.route.path.slice(1, -1).map((k) => S.sats[k].id).join(', ')}` : '';
  const status = o.unavailable ? 'n/a' : o.valid ? (sel ? 'Selected' : 'Valid') : 'Rejected';
  const u = o.utility == null ? '--' : o.utility.toFixed(1);
  const viol = o.unavailable
    ? `<div class="opt-v unavail">${esc(o.unavailable)}</div>`
    : (!o.valid && o.violations && o.violations.length ? `<div class="opt-v">${o.violations.slice(0, 2).map(esc).join('. ')}</div>` : '');
  const approveBtn = canApprove && !o.unavailable ? `<div class="opt-a"><button type="button" class="btn${sel ? ' btn-primary' : ''}" data-approve="${i}">${sel ? 'Approve recommendation' : 'Execute this instead'}</button></div>` : '';
  return `<div class="opt" data-sel="${sel ? 1 : 0}" data-valid="${o.valid && !o.unavailable ? 1 : 0}">
    <div class="opt-h"><span class="rk">${o.unavailable ? '·' : o.rank ?? i + 1}</span>
      <span class="lb">${esc(o.label)}${esc(tgt)}<small>${esc(o.summary || '')}${esc(via)}</small></span>
      <span class="u">${u}<small>${status}</small></span></div>
    ${o.unavailable ? '' : optMetrics(o)}${viol}${approveBtn}</div>`;
}

export function renderVantage(root, sim, ui) {
  const S = sim.S;
  if (S.policy !== 'vantage') {
    root.innerHTML = `<div class="sec"><h4>Conventional operations</h4><p class="mc-note">This view shows the same constellation operated the conventional way: static checksum protection, onboard load shedding at 25% battery, and a ground team that acts during ground-station passes. There is no onboard diagnosis and no decision record. Switch the view back to <b>With Vantage</b> to see incidents and decisions.</p></div>`;
    return;
  }
  const incs = S.incidents.filter((i) => i.state !== 'dismissed' || ui.showDismissed);
  if (!incs.length) {
    const learned = S.learned && S.learned.n ? `Decisions use incident history: ${S.learned.n} simulated incidents.` : 'Decisions use vendor datasheets only (no incident history).';
    root.innerHTML = `<div class="sec"><h4>Incidents <span class="tags">${pv('sim')}<span class="tag">Rules-based policy</span></span></h4>
      <p class="mc-note">No incidents. Vantage is watching ${S.sats.length} satellites: thermal and power prognosis every 30 to 60 s, latch-up and runaway checks every 5 s, known-answer tests every 4 min, and radiation-aware verification on every workload.</p>
      <p class="mc-note">${esc(learned)}</p></div>`;
    return;
  }
  const cur = incs.find((i) => i.id === ui.incidentId) || incs[incs.length - 1];
  ui.incidentId = cur.id;
  const list = incs.slice().reverse().map((i) => `<button type="button" class="inc-row" data-inc="${i.id}" aria-selected="${i.id === cur.id}">
      <span class="a">#${i.id} ${esc(i.title)} · ${esc(i.satId)}</span><span class="state" data-tone="${STATE_TONE[i.state] || 'none'}">${STATE_LABEL[i.state] || i.state}</span>
      <span class="b">opened ${tplus(i.openedAt)}${i.closedAt != null ? ` · closed ${tplus(i.closedAt)}` : ''}${i.decisions.length ? ` · ${i.decisions.length} decision${i.decisions.length > 1 ? 's' : ''}` : ''}</span></button>`).join('');

  const dIdx = Math.min(ui.decisionIdx ?? cur.decisions.length - 1, cur.decisions.length - 1);
  const dec = cur.decisions[dIdx >= 0 ? dIdx : cur.decisions.length - 1];
  const canApprove = cur.state === 'awaiting-approval' && dec === cur.decisions[cur.decisions.length - 1];
  const c = cur.conditions;
  const tl = `<div class="tl"><div>Opened<b>${clock(cur.openedAt)}</b></div><div>Confirmed<b>${cur.confirmedAt != null ? clock(cur.confirmedAt) : '--'}</b></div><div>Decided<b>${cur.decidedAt != null ? clock(cur.decidedAt) : '--'}</b></div><div>Closed<b>${cur.closedAt != null ? clock(cur.closedAt) : '--'}</b></div></div>`;
  const cond = c ? `<dl class="kv">
      <dt>Particle flux</dt><dd>${c.flux.toFixed(1)} (${esc(c.radiationSource)})</dd>
      <dt>Junction / plate</dt><dd>${c.Tj.toFixed(1)} / ${c.Tp.toFixed(1)} °C</dd>
      <dt>Processor power, utilization</dt><dd>${c.pProc.toFixed(0)} W, ${pct(c.util)}</dd>
      <dt>Battery</dt><dd>${pct(c.soc)}</dd>
      <dt>Heat path vs datasheet</dt><dd${c.RjpRatio > 1.5 ? ' data-tone="watch"' : ''}>${c.RjpRatio.toFixed(2)}x</dd>
      <dt>Position</dt><dd>${c.lat.toFixed(0)}°, ${c.lon.toFixed(0)}° (mag. lat ${c.mlat.toFixed(0)}°)</dd></dl>` : '<p class="mc-note">Gathering evidence before confirming.</p>';
  const prec = cur.precursors && cur.precursors.length ? `<ul class="diag">${cur.precursors.slice(-6).map((p) => { const d = describeEvent({ type: p.type, sat: cur.sat, data: p.data, t: p.t }, S); return `<li><span class="mono">${clock(p.t)}</span> ${esc(d ? d.text : (p.detail || p.type))}</li>`; }).join('')}</ul>` : '<p class="mc-note">No precursors recorded in the 30 minutes before the incident.</p>';
  const diag = cur.diagnosis && cur.diagnosis.length ? `<ul class="diag">${cur.diagnosis.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : '';
  let decHtml = '<p class="mc-note">No decision yet.</p>';
  if (dec) {
    const tabs = cur.decisions.length > 1 ? `<div class="log-filter" style="padding:0 0 8px">${cur.decisions.map((d, k) => `<button type="button" data-dec="${k}" aria-pressed="${d === dec}">${k === 0 ? 'Initial' : 'Re-decision'} ${clock(d.at)}</button>`).join('')}</div>` : '';
    const order = dec.options.map((o, i) => ({ o, i }));
    decHtml = `${tabs}
      <p class="mc-note" style="margin:0 0 8px">${dec.noValid ? '<b style="color:var(--status-threat)">No valid recovery action exists.</b> ' : ''}Each option was simulated 30 min ahead on Vantage's belief about this hardware (${dec.learnedApplied ? 'datasheet corrected by incident history' : 'datasheet only'}), then checked against hard constraints and scored with the <b>${esc(dec.priorities)}</b> priority weights.${dec.override ? ' Operator overrode the recommendation.' : ''}</p>
      <div class="opts">${order.map(({ o, i }) => optionRow(S, o, i, dec.selectedIndex, canApprove)).join('')}</div>
      <h4 style="margin:14px 0 6px">Why this action</h4>
      <ul class="why">${dec.rationale.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>`;
  }
  let outcome = '';
  if (cur.outcome) {
    const o = cur.outcome, pr = o.predicted;
    const faults = cur.truth && cur.truth.faults ? cur.truth.faults.map((f) => `${f.type}${f.pre ? ' (present at start)' : ` at ${clock(f.t)}`}`).join(', ') : '';
    const match = cur.truth ? (cur.truth.matched === true ? 'diagnosis matched the injected fault' : cur.truth.matched === false ? 'diagnosis did not match' : 'no fault injected on this satellite') : '';
    outcome = `<div class="sec"><h4>Measured outcome <span class="tag" data-k="phys">Simulated physics</span></h4><dl class="kv">
      <dt>Result</dt><dd${STATE_TONE[cur.state] === 'fault' ? ' data-tone="fault"' : ''}>${STATE_LABEL[cur.state] || cur.state}</dd>
      <dt>Peak junction, measured vs predicted</dt><dd>${o.peakTj != null ? o.peakTj.toFixed(1) : '--'} vs ${pr && pr.peakTj != null && isFinite(pr.peakTj) ? pr.peakTj.toFixed(1) : '--'} °C</dd>
      <dt>Confirmation to close</dt><dd>${mins(o.recoverySec)}</dd>
      <dt>Predicted time to safe state</dt><dd>${pr ? (pr.recoverySec == null ? 'beyond 30 min' : mins(pr.recoverySec)) : '--'}</dd>
      <dt>Focus workload: inputs lost, corrupted</dt><dd>${num(o.focus.lost, 1)}, ${num(o.focus.corrupt, 1)}</dd>
      <dt>Energy spent by the response</dt><dd>${wh(o.energyWh)}</dd>
      <dt>Ground truth (hidden during the incident)</dt><dd>${esc(faults || 'none')}</dd>
      <dt>Diagnosis check</dt><dd>${esc(match)}</dd>
      </dl><h4 style="margin:12px 0 6px">What the record teaches <span class="tag">Experimental learning</span></h4><ul class="diag">${lessons(cur).map((l) => `<li>${esc(l)}</li>`).join('')}</ul></div>`;
  }
  const reeval = cur.reevaluations ? `<p class="mc-note">Re-evaluated ${cur.reevaluations} times while holding safe; still no valid action: ${esc((cur.lastReeval && cur.lastReeval.blocking || []).join('; '))}</p>` : '';

  root.innerHTML = `
    <div class="sec"><h4>Incidents <span class="tags">${pv('sim')}<span>${incs.length}</span></span></h4><div class="inc-list">${list}</div></div>
    <div class="sec"><h4>#${cur.id} ${esc(cur.title)} · ${esc(cur.satId)} <span class="state" data-tone="${STATE_TONE[cur.state] || 'none'}">${STATE_LABEL[cur.state] || cur.state}</span></h4>
      ${tl}${reeval}</div>
    <div class="sec" id="sec-options"><h4>Recovery options <span class="tag">Rules-based policy</span></h4>${decHtml}</div>
    ${outcome}
    <div class="sec"><h4>Diagnosis <span class="tag">Mathematical model</span></h4>${diag || '<p class="mc-note">Pending confirmation.</p>'}</div>
    <div class="sec"><h4>Conditions at confirmation</h4>${cond}</div>
    <div class="sec"><h4>Precursors</h4>${prec}</div>`;
}

/* ------------------------------------------------------------------ */
/* Results: with and without Vantage                                    */
/* ------------------------------------------------------------------ */
function recoveryStats(sim) {
  const S = sim.S;
  if (S.policy === 'vantage') {
    const d = S.incidents.filter((i) => i.state === 'resolved' && i.closedAt != null).map((i) => i.closedAt - i.openedAt);
    return { n: d.length, mean: d.length ? d.reduce((a, b) => a + b, 0) / d.length : null, label: 'incidents resolved' };
  }
  const d = [];
  const tripAt = {};
  for (const ev of S.events) {
    if (ev.type === 'thermal:trip') tripAt[ev.sat] = ev.t;
    if ((ev.type === 'ops:restart') && tripAt[ev.sat] != null) { d.push(ev.t - tripAt[ev.sat]); delete tripAt[ev.sat]; }
  }
  return { n: d.length, mean: d.length ? d.reduce((a, b) => a + b, 0) / d.length : null, label: 'trips restarted by ground', open: Object.keys(tripAt).length };
}

function recText(r) {
  if (r.mean != null) {
    const lbl = r.n === 1 ? r.label.replace('incidents', 'incident').replace('trips', 'trip') : r.label;
    return `${num(r.mean / 60, 1)} min<small>${r.n} ${lbl}</small>`;
  }
  if (r.open) return `not recovered<small>${r.open} unit${r.open > 1 ? 's' : ''} still down</small>`;
  return r.label === 'incidents resolved' ? 'none<small>no incidents</small>' : 'none<small>no thermal trips</small>';
}

export function renderResults(root, res, meta) {
  if (!res) {
    root.innerHTML = `<div class="res-wrap"><p class="pane-pv">${pv('sim')}</p><p class="res-head">Run the same constellation, with the same seed, faults and particle hits, under three operators and compare what each delivered.</p>
      <button type="button" class="btn btn-primary btn-block" data-act="project">Compare with and without Vantage</button>
      <p class="mc-note">Projects all three worlds from now to ${meta && meta.untilLabel ? meta.untilLabel : 'one orbit after the start'}. Takes about a second.</p></div>`;
    return;
  }
  const [sv, sb, sp] = res.sims;
  const V = res.vantage, B = res.rideOut, Pp = res.safePayload;
  const rv = recoveryStats(sv), rb = recoveryStats(sb), rp = recoveryStats(sp);
  const row = (label, a, b, c, fmt, better, note) => {
    const d = better === 'high' ? a - b : better === 'low' ? b - a : 0;
    const cls = better && Math.abs(d) > 1e-9 ? (d > 0 ? 'better' : 'worse') : '';
    return `<tr><td>${label}${note ? `<small>${note}</small>` : ''}</td><td class="${cls}">${fmt(a)}</td><td>${fmt(b)}</td><td>${fmt(c)}</td></tr>`;
  };
  const n0 = (x) => num(x, 0);
  const n1 = (x) => num(x, 1);
  const hp = (x) => pct(x, 2);
  root.innerHTML = `<div class="res-wrap">
    <p class="pane-pv">${pv('sim')}</p>
    <p class="res-head">${esc(meta.title)}: ${clock(res.t1)} of simulated time from ${tplus(0)}. Same seed, same faults, same particle hits; only the operator differs. Green or red marks where Vantage did better or worse than riding the event out. <b>Every number is measured from the three simulated worlds; nothing is assumed.</b></p>
    <table class="res">
      <thead><tr><th>Measured</th><th>With Vantage</th><th>Without: ride it out</th><th>Without: power payloads off</th></tr></thead>
      <tbody>
        ${row('Correct results delivered', V.tasks.correct, B.tasks.correct, Pp.tasks.correct, n0, 'high', 'all workloads')}
        ${row('Critical results delivered', V.crit[3].correct, B.crit[3].correct, Pp.crit[3].correct, n0, 'high', 'wildfire, flood, vessel detection')}
        ${row('Corrupted results delivered', V.tasks.corrupt, B.tasks.corrupt, Pp.tasks.corrupt, n1, 'low', 'silent errors that reached users (ground truth)')}
        ${row('Corrupted critical results', V.crit[3].corrupt, B.crit[3].corrupt, Pp.crit[3].corrupt, n1, 'low')}
        ${row('Errors caught by verification', V.tasks.caught, B.tasks.caught, Pp.tasks.caught, n0, null)}
        ${row('Mission input lost', V.tasks.lost, B.tasks.lost, Pp.tasks.lost, n0, 'low', 'buffer overflow or lost in a crash')}
        ${row('Mission data preserved', V.preserved, B.preserved, Pp.preserved, (x) => pct(x, 2), 'high')}
        ${row('Processor downtime', V.downSec / 60, B.downSec / 60, Pp.downSec / 60, (x) => `${n1(x)} min`, 'low', 'summed over the fleet')}
        ${row('Time above 85 °C limit', V.overLimitSec / 60, B.overLimitSec / 60, Pp.overLimitSec / 60, (x) => `${n1(x)} min`, 'low')}
        <tr><td>Incident recovery<small>Vantage: detection to resolution. Conventional: thermal trip to ground restart.</small></td><td>${recText(rv)}</td><td>${recText(rb)}</td><td>${recText(rp)}</td></tr>
        ${row('Thermal trips', V.trips, B.trips, Pp.trips, n0, 'low')}
        ${row('Energy consumed', V.energy.totalWh, B.energy.totalWh, Pp.energy.totalWh, (x) => `${n0(x)} Wh`, 'low', 'whole fleet, bus included')}
        ${row('Compute and crosslink energy', V.energy.procWh + V.energy.islWh, B.energy.procWh + B.energy.islWh, Pp.energy.procWh + Pp.energy.islWh, (x) => `${n0(x)} Wh`, 'low')}
        ${row('Workloads reassigned', V.transfers.done, B.transfers.done, Pp.transfers.done, n0, null)}
        ${row('Lowest spacecraft health', V.health.min, B.health.min, Pp.health.min, hp, 'high', 'remaining hardware life, worst unit')}
        ${row('Mean spacecraft health', V.health.mean, B.health.mean, Pp.health.mean, hp, 'high')}
      </tbody></table>
    ${V.crit[1].corrupt > B.crit[1].corrupt + 0.5 ? `<p class="mc-note">Vantage delivered ${num(V.crit[1].corrupt - B.crit[1].corrupt, 1)} more corrupted <b>routine</b> results than ride-out. That is policy, not accident: when the expected error rate of a routine workload (cloud masking, compression, fine-tune shards) is inside its tolerance, Vantage drops verification on it to free capacity and energy for critical work. Critical and important workloads are held to tighter tolerances.</p>` : ''}
    <p class="mc-note">Conventional operations here means static checksum protection, onboard load shedding at 25% battery, and a ground team that acts at ground-station passes (thermal-trip restart after 20 min, runaway kill after 30 min). "Power payloads off" adds a storm doctrine that switches unhardened processors off at the next pass while a radiation alert is active.</p>
    <button type="button" class="btn btn-block mt-12" data-act="project">Re-run comparison from now</button></div>`;
}

/* ------------------------------------------------------------------ */
/* Event log                                                            */
/* ------------------------------------------------------------------ */
export function describeEvent(ev, S) {
  const sat = ev.sat != null ? S.sats[ev.sat].id : '';
  const d = ev.data || {};
  const name = (i) => (i != null && S.sats[i] ? S.sats[i].id : '');
  switch (ev.type) {
    case 'fault:injected': return { cat: 'fault', tone: 'fault', text: `Injected (ground truth, hidden from Vantage): ${d.label}${sat ? ` on ${sat}` : ''}` };
    case 'maint:thermal-degradation': return { cat: 'vantage', tone: 'watch', text: `${sat} heat-path resistance ${d.ratio.toFixed(2)}x datasheet, estimated from telemetry` };
    case 'maint:thermal-trend': return { cat: 'vantage', tone: 'watch', text: `${sat} heat-path resistance still rising, doubling every ${d.doubling}: forecasts now carry the growth` };
    case 'maint:kat-fail': return { cat: 'vantage', tone: 'fault', text: `${sat} known-answer test failed on ${d.wid}` };
    case 'maint:isl-fault': return { cat: 'vantage', tone: 'watch', text: `${sat} crosslink terminal not responding` };
    case 'compute:verif-change': return { cat: 'compute', tone: d.reason === 'radiation subsided' ? null : 'watch', text: `${sat} ${d.wid} verification ${VERIF_LABEL[d.from]} to ${VERIF_LABEL[d.to]}${d.flux != null ? ` (flux ${d.flux.toFixed(1)}, ${d.reason})` : ` (${d.reason})`}` };
    case 'incident:open': return { cat: 'vantage', tone: 'watch', text: `Incident #${d.id} opened on ${sat}: ${d.kind}` };
    case 'incident:confirm': return { cat: 'vantage', tone: 'watch', text: `Incident #${d.id} confirmed on ${sat}` };
    case 'incident:dismissed': return { cat: 'vantage', tone: null, text: `Incident #${d.id} on ${sat} not confirmed, dismissed` };
    case 'incident:escalate': return { cat: 'vantage', tone: 'fault', text: `Incident #${d.id} escalated: no valid recovery action, ${sat} held in safe mode` };
    case 'incident:tripped': return { cat: 'vantage', tone: 'fault', text: `Incident #${d.id}: ${sat} tripped during recovery, re-planning` };
    case 'incident:close': return { cat: 'vantage', tone: d.state === 'resolved' ? 'nominal' : 'fault', text: `Incident #${d.id} on ${sat} ${STATE_LABEL[d.state] ? STATE_LABEL[d.state].toLowerCase() : d.state}` };
    case 'decision': return { cat: 'vantage', tone: d.noValid ? 'fault' : null, text: `${d.n > 1 ? 'Re-decision' : 'Decision'} #${d.incidentId}: ${d.noValid ? 'no valid action, protective safe mode' : `${d.action}${d.target != null ? ` to ${name(d.target)}` : ''}`}` };
    case 'action': return { cat: 'vantage', tone: null, text: `Executing ${d.action}${d.target != null ? ` to ${name(d.target)}` : ''} on ${sat}` };
    case 'action:done': return { cat: 'vantage', tone: 'nominal', text: `${d.action} on ${sat} complete` };
    case 'action:failed': return { cat: 'vantage', tone: 'fault', text: `${d.action} on ${sat} failed${d.reason ? `: ${d.reason}` : ''}` };
    case 'transfer:start': return { cat: 'network', tone: null, text: `${d.wid} moving ${sat} to ${name(d.to)}, ${d.path.length - 1} hop${d.path.length > 2 ? 's' : ''}, ${d.sizeGB} GB at ${d.rateGbps.toFixed(1)} Gbps` };
    case 'transfer:drop': return { cat: 'network', tone: 'watch', text: `Crosslink drop at ${num(d.rangeKm)} km, reacquiring` };
    case 'transfer:stall': return { cat: 'network', tone: 'watch', text: `Transfer stalled: ${d.reason}` };
    case 'transfer:resume': return { cat: 'network', tone: null, text: 'Transfer resumed' };
    case 'transfer:abort': return { cat: 'network', tone: 'fault', text: `Transfer of ${d.wid} aborted` };
    case 'transfer:complete': return { cat: 'network', tone: 'nominal', text: `${d.wid} now running on ${sat}` };
    case 'thermal:throttle': return { cat: 'hardware', tone: 'watch', text: `${sat} hardware throttle at ${d.Tj.toFixed(0)} °C` };
    case 'thermal:unthrottle': return { cat: 'hardware', tone: null, text: `${sat} throttle released` };
    case 'thermal:trip': return { cat: 'hardware', tone: 'fault', text: `${sat} thermal shutdown at ${d.Tj.toFixed(0)} °C` };
    case 'compute:sefi': return { cat: 'compute', tone: 'watch', text: `${sat} processor hang (SEFI), watchdog reboot` };
    case 'compute:reboot-done': return { cat: 'compute', tone: null, text: `${sat} processor back after reboot` };
    case 'compute:sdc-escaped': return { cat: 'compute', tone: 'fault', text: `${sat} ${d.wid} corrupted result delivered undetected (ground truth, ${VERIF_LABEL[d.verif]})` };
    case 'compute:backup-start': return { cat: 'compute', tone: null, text: `${sat} starting cold-spare processor` };
    case 'compute:backup-online': return { cat: 'compute', tone: 'nominal', text: `${sat} spare processor online` };
    case 'compute:backup-failed': return { cat: 'compute', tone: 'fault', text: `${sat} spare processor failed to start` };
    case 'compute:weights-reloaded': return { cat: 'compute', tone: 'nominal', text: `${sat} ${d.wid} model weights reloaded from golden copy` };
    case 'compute:safe-exit': return { cat: 'compute', tone: null, text: `${sat} leaving safe mode` };
    case 'compute:restarted': return { cat: 'compute', tone: null, text: `${sat} processor restarted` };
    case 'compute:buffer-overflow': return { cat: 'compute', tone: 'watch', text: `${sat} ${d.wid} input buffer full, inputs dropped` };
    case 'power:undervoltage': return { cat: 'hardware', tone: 'fault', text: `${sat} bus undervoltage, payload forced off` };
    case 'power:overcurrent-trip': return { cat: 'hardware', tone: 'fault', text: `${sat} rail overcurrent trip` };
    case 'power:cycle-done': return { cat: 'hardware', tone: 'nominal', text: `${sat} power cycle complete` };
    case 'power:restored': return { cat: 'hardware', tone: null, text: `${sat} payload power restored` };
    case 'ops:spe-alert': return { cat: 'ops', tone: 'watch', text: 'Ground: radiation alert issued' };
    case 'ops:spe-alert-end': return { cat: 'ops', tone: null, text: 'Ground: radiation alert ended' };
    case 'ops:load-shed': return { cat: 'ops', tone: 'watch', text: `${sat} onboard load shed at ${pct(d.soc)}` };
    case 'ops:load-restore': return { cat: 'ops', tone: null, text: `${sat} load restored` };
    case 'ops:trip-seen': return { cat: 'ops', tone: 'watch', text: `Ground sees ${sat} tripped at a pass` };
    case 'ops:restart': return { cat: 'ops', tone: 'nominal', text: `Ground restarts ${sat}` };
    case 'ops:runaway-seen': return { cat: 'ops', tone: 'watch', text: `Ground notices ${sat} runaway at a pass` };
    case 'ops:process-killed': return { cat: 'ops', tone: 'nominal', text: `Ground kills runaway process on ${sat}` };
    case 'ops:payload-safed': return { cat: 'ops', tone: 'watch', text: `Ground powers off ${sat} payload for the storm` };
    case 'ops:payload-restored': return { cat: 'ops', tone: null, text: `Ground restores ${sat} payload` };
    default: return null;
  }
}

export function renderLog(root, events, S, filter) {
  const rows = [];
  for (let i = events.length - 1; i >= 0 && rows.length < 250; i--) {
    const ev = events[i];
    const d = describeEvent(ev, S);
    if (!d || (filter !== 'all' && d.cat !== filter)) continue;
    rows.push(`<div data-tone="${d.tone || ''}"><span>${clock(ev.t)}</span><span>${d.cat.toUpperCase()}</span><b>${esc(d.text)}</b></div>`);
  }
  root.innerHTML = rows.join('') || '<p class="mc-note">Nothing logged yet.</p>';
}

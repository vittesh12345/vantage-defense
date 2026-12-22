/* Historical replay page.
   Measured drivers come from benchmark/data/processed/replay/<id>.json (the
   files the benchmark ran on). Results come from historical/data/results.json,
   written by benchmark/web/export_site.py from SUMMARY.json. A replay run on
   this page is the benchmark engine itself, running in a worker. */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (x, d = 0) => (x == null || !isFinite(x) ? '--' : Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const sig = (x, n = 3) => (x == null || !isFinite(x) ? '--' : Math.abs(x) >= 1000 ? num(x, 0) : Number(x.toPrecision(n)).toString());
const pct = (x, d = 1) => (x == null || !isFinite(x) ? '--' : `${x > 0 ? '+' : ''}${x.toFixed(d)}%`);
const NAMES = { A: 'No intervention', B: 'Conventional FDIR', C: 'Conservative suspend', D: 'Static TMR redundancy', E: 'Tuned autonomous FDIR + scheduler', V: 'Vantage' };
const POLICY = { A: ['none', null], B: ['baseline', 'ride-out'], C: ['baseline', 'safe-payload'], D: ['static-tmr', null], E: ['tuned-scheduler', null], V: ['vantage', null] };
const COLOR = { V: '#338ced', B: '#e76624', E: '#00a888', C: '#d28e05', D: '#e24d8b', A: '#0aac23' };
const HW = { 'orin-nx': 'Orin NX class', 'agx-orin': 'AGX Orin class', 'rt-fpga': 'Rad-tolerant FPGA class' };
const METRIC = {
  downtime_h: ['Downtime', 'h', -1], availability: ['Availability', '', 1], completion: ['Correct outputs delivered', 'share of inputs', 1],
  lost_inputs: ['Lost inputs', 'inputs', -1], sdc_rate: ['Silent-corruption rate', 'per output', -1], undetected_errors: ['Undetected wrong outputs', 'outputs', -1],
  mttd_s: ['Mean time to detect', 's', -1], mttr_s: ['Mean time to recover', 's', -1], thermal_shutdowns: ['Thermal shutdowns', '', -1],
  energy_wh: ['Energy', 'Wh', -1], verif_overhead: ['Verification overhead', 'share of compute', -1], migration_success: ['Migration success', '', 1],
  comm_wh: ['Communication energy', 'Wh', -1], false_positive_rate: ['False-positive incidents', 'share', -1], correct_per_wh: ['Correct outputs per Wh', '', 1],
  over_temp_h: ['Time over temperature limit', 'h', -1],
};
const RATIO_PCT = new Set(['completion', 'availability', 'sdc_rate', 'verif_overhead', 'migration_success', 'false_positive_rate']);
const val = (m, x) => (x == null || !isFinite(x) ? '--' : RATIO_PCT.has(m) ? `${(x * 100).toPrecision(x * 100 >= 99 ? 7 : 3)}%` : sig(x, 4));
const pctAdaptive = (x) => (x == null || !isFinite(x) ? '--' : Math.abs(x) > 0 && Math.abs(x) < 0.1 ? `${x > 0 ? '+' : ''}${x.toPrecision(2)}%` : pct(x));
const dateFmt = (iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const utc = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

let WIN = null, RES = null, NAMED = null;
const hdrCache = new Map();
async function getJSON(p) { const r = await fetch(p); if (!r.ok) throw new Error(`${p}: ${r.status}`); return r.json(); }
async function header(id) {
  if (!hdrCache.has(id)) hdrCache.set(id, getJSON(`../benchmark/data/processed/replay/${id}.json`));
  return hdrCache.get(id);
}
const winById = (id) => WIN.windows.find((w) => w.id === id);
const winLabel = (w) => `${w.kind === 'storm' ? 'Storm' : 'Quiet'} · ${dateFmt(w.start)}`;

/* ---------------------------------------------------------------- tooltip */
const tip = $('tip');
function showTip(html, x, y) {
  tip.innerHTML = html; tip.hidden = false;
  const r = tip.getBoundingClientRect();
  tip.style.left = `${Math.min(innerWidth - r.width - 8, x + 14)}px`;
  tip.style.top = `${Math.max(8, y - r.height - 10)}px`;
}
const hideTip = () => { tip.hidden = true; };

/* ---------------------------------------------------------- driver charts */
const NS = 'http://www.w3.org/2000/svg';
function lineChart(host, { xs, ys, T, log = false, yMin, yMax, ticks, color = '#c7c6c1', step = false, bands = [], zero = null, fmt }) {
  const plot = host.querySelector('.plot');
  const W = plot.clientWidth || 800, H = plot.clientHeight || 130, L = 56, R = 8, Tp = 6, B = 20;
  const sx = (t) => L + (t / T) * (W - L - R);
  const tf = (v) => (log ? Math.log10(v) : v);
  const lo = tf(yMin), hi = tf(yMax);
  const sy = (v) => Tp + (1 - (tf(v) - lo) / (hi - lo)) * (H - Tp - B);
  let d = '', pen = false;
  for (let i = 0; i < xs.length; i++) {
    const v = ys[i];
    if (v == null || !isFinite(v) || (log && v <= 0)) { pen = false; continue; }
    const cv = Math.min(yMax, Math.max(yMin, v));
    const x = sx(xs[i]), y = sy(cv);
    if (step && pen) { d += `L${x.toFixed(1)},${sy(Math.min(yMax, Math.max(yMin, ys[i - 1]))).toFixed(1)}`; }
    d += `${pen ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
    pen = true;
  }
  let g = '';
  for (const b of bands) g += `<rect x="${sx(b[0])}" y="${Tp}" width="${Math.max(1, sx(Math.min(T, b[1])) - sx(b[0]))}" height="${H - Tp - B}" fill="rgba(242,196,109,.10)"/>`;
  for (const t of ticks) g += `<line x1="${L}" x2="${W - R}" y1="${sy(t)}" y2="${sy(t)}" stroke="#2a2d33"/><text x="${L - 6}" y="${sy(t) + 4}" text-anchor="end">${fmt ? fmt(t) : t}</text>`;
  if (zero != null) g += `<line x1="${L}" x2="${W - R}" y1="${sy(zero)}" y2="${sy(zero)}" stroke="#3c414a"/>`;
  for (let day = 0; day <= T; day += 86400) g += `<line x1="${sx(day)}" x2="${sx(day)}" y1="${Tp}" y2="${H - B}" stroke="#2a2d33"/><text x="${sx(day)}" y="${H - 4}" text-anchor="${day === 0 ? 'start' : 'middle'}">${day === 0 ? 'day 0' : day / 86400}</text>`;
  plot.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${esc(host.querySelector('figcaption').textContent)}">${g}<path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/><line class="xh" x1="0" x2="0" y1="${Tp}" y2="${H - B}" stroke="#f4f4f2" stroke-width="1" visibility="hidden"/><circle class="xp" r="4" fill="${color}" stroke="#16181c" stroke-width="2" visibility="hidden"/><rect class="hit" x="${L}" y="0" width="${W - L - R}" height="${H}" fill="transparent"/></svg>`;
  return { sx, sy, L, R, W, T, xs, ys, log, yMin, yMax, svg: plot.querySelector('svg') };
}

async function showWindow(id) {
  const w = winById(id);
  [...$('win-pick').querySelectorAll('button')].forEach((b) => b.setAttribute('aria-selected', String(b.dataset.id === id)));
  $('win-sel').value = id;
  const h = await header(id);
  const d = h.drivers, n = d.p10.length, T = (n - 1) * d.step;
  const xs = Array.from({ length: n }, (_, i) => i * d.step);
  const bands = (h.spe_episodes || []).map((e) => [e.start, e.end]);
  const pMax = Math.max(10, ...d.p10.filter((v) => isFinite(v)));
  const top = 10 ** Math.ceil(Math.log10(pMax));
  const charts = [
    lineChart($('ch-p10'), { xs, ys: d.p10, T, log: true, yMin: 0.1, yMax: top, ticks: [0.1, 1, 10, 100, 1000, 10000, 100000].filter((t) => t <= top), color: '#f2c46d', bands, fmt: (t) => (t >= 1000 ? `${t / 1000}k` : String(t)) }),
    lineChart($('ch-symh'), { xs, ys: d.symh, T, yMin: Math.min(-50, Math.floor(Math.min(...d.symh.filter(isFinite)) / 50) * 50), yMax: 50, ticks: [], color: '#f2c46d', bands, zero: 0 }),
    lineChart($('ch-kp'), { xs: w.kp.map((k) => k[0]), ys: w.kp.map((k) => k[1]), T, yMin: 0, yMax: 9, ticks: [0, 3, 6, 9], color: '#f2c46d', step: true, bands }),
  ];
  // SYM-H ticks depend on range: redraw with ticks
  const sMin = charts[1].yMin;
  const st = []; for (let v = 0; v >= sMin; v -= sMin < -300 ? 100 : 50) st.push(v);
  charts[1] = lineChart($('ch-symh'), { xs, ys: d.symh, T, yMin: sMin, yMax: 50, ticks: st, color: '#f2c46d', bands, zero: 0 });

  const t0 = h.t0Ms;
  const hover = (ev) => {
    const c0 = charts[0];
    const r = c0.svg.getBoundingClientRect();
    const fx = (ev.clientX - r.left) / r.width * c0.W;
    const t = Math.max(0, Math.min(T, (fx - c0.L) / (c0.W - c0.L - c0.R) * T));
    const i = Math.round(t / d.step);
    const kpI = w.kp.findLastIndex((k) => k[0] <= t);
    const vals = [d.p10[i], d.symh[i], kpI >= 0 ? w.kp[kpI][1] : null];
    charts.forEach((c, k) => {
      const x = c.sx(k === 2 ? t : i * d.step);
      const xh = c.svg.querySelector('.xh'), xp = c.svg.querySelector('.xp');
      xh.setAttribute('x1', x); xh.setAttribute('x2', x); xh.setAttribute('visibility', 'visible');
      const v = vals[k];
      if (v != null && isFinite(v) && (!c.log || v > 0)) { xp.setAttribute('cx', x); xp.setAttribute('cy', c.sy(Math.min(c.yMax, Math.max(c.yMin, v)))); xp.setAttribute('visibility', 'visible'); } else xp.setAttribute('visibility', 'hidden');
    });
    const inEp = bands.some((b) => t >= b[0] && t < b[1]);
    showTip(`<b>${utc(t0 + i * d.step * 1000)}</b><br>&gt;10 MeV protons ${sig(vals[0])} pfu<br>SYM-H ${sig(vals[1])} nT<br>Kp ${vals[2] ?? '--'}${inEp ? '<br>proton event in progress' : ''}`, ev.clientX, ev.clientY);
  };
  const leave = () => { hideTip(); charts.forEach((c) => { c.svg.querySelector('.xh').setAttribute('visibility', 'hidden'); c.svg.querySelector('.xp').setAttribute('visibility', 'hidden'); }); };
  charts.forEach((c) => { c.svg.addEventListener('pointermove', hover); c.svg.addEventListener('pointerleave', leave); });

  $('drv-title').textContent = `MEASURED DRIVERS · ${w.id}`;
  const gp = h.driver_gaps;
  $('drv-foot').innerHTML = `${utc(Date.parse(w.start))} to ${utc(Date.parse(w.end))}. Sources: GOES proton flux and SYM-H from NASA OMNI 5-minute data (via the NASA SPDF archive), Kp from GFZ via CelesTrak. Shaded: GOES proton event in progress (3 samples at or above 10 pfu). Missing samples: protons ${num(gp.p10.missing)} of ${num(gp.p10.samples)}, SYM-H ${num(gp.symh.missing)} of ${num(gp.symh.samples)}; gaps up to 60 min bridged, longer gaps hold the last observation and are counted. ${w.split === 'calibration' ? '<b>Calibration period:</b> used only to tune baseline E, never in the headline results.' : 'Evaluation period.'} ${h.satellites.length} satellites had published element sets for this period.`;
  // table view, hourly
  let tb = '<table><thead><tr><th>UTC</th><th>&gt;10 MeV pfu</th><th>&gt;30 MeV pfu</th><th>&gt;60 MeV pfu</th><th>SYM-H nT</th></tr></thead><tbody>';
  for (let i = 0; i < n; i += 12) tb += `<tr><td>${utc(t0 + i * d.step * 1000)}</td><td>${sig(d.p10[i])}</td><td>${sig(d.p30[i])}</td><td>${sig(d.p60[i])}</td><td>${sig(d.symh[i])}</td></tr>`;
  $('drv-table').innerHTML = tb + '</tbody></table><p class="rel-foot mono">Hourly rows from the 5-minute series the benchmark used.</p>';
  windowResults(w);
}

function cell(c, m) {
  if (!c) return '<td class="flat">--</td>';
  const ci = c.improvement_ci95;
  if (c.improvement_pct == null) {
    const why = c.note || 'percentage undefined';
    return `<td class="flat">${val(m, c.vantage)} vs ${val(m, c.baseline)}<small>${esc(why)}</small></td>`;
  }
  const cls = ci ? (ci[0] > 0 ? 'better' : ci[1] < 0 ? 'worse' : 'flat') : (c.diff_ci95 && (c.diff_ci95[0] > 0 || c.diff_ci95[1] < 0) ? (c.improvement_pct > 0 ? 'better' : 'worse') : 'flat');
  return `<td class="${cls}">${pctAdaptive(c.improvement_pct)}<small>${ci ? `95% CI ${pctAdaptive(ci[0])} to ${pctAdaptive(ci[1])}` : 'CI undefined (near-zero baseline in resamples)'}</small></td>`;
}

function windowResults(w) {
  const S = RES && RES.summary;
  const arm = w.split === 'calibration' ? 'calib' : 'main';
  const bw = S && S.arms[arm] && S.arms[arm].by_window[w.id];
  const host = $('win-res');
  if (!bw) { host.innerHTML = `<p class="rel-foot">No benchmark runs are recorded for this period yet.</p>`; return; }
  const ms = ['completion', 'undetected_errors', 'downtime_h', 'energy_wh'];
  let t = `<h3>Benchmark result for this period <span class="tag-sim">SIMULATED</span></h3><p>Vantage's improvement over each baseline in ${arm === 'calib' ? 'the calibration arm (10 seeds, 24 satellites)' : 'the main arm (30 seeds per satellite group)'}; positive means Vantage did better. Orin NX class hardware, no crosslinks.</p><div class="table-wrap"><table class="arms-table"><thead><tr><th>Against</th>${ms.map((m) => `<th>${METRIC[m][0]}</th>`).join('')}</tr></thead><tbody>`;
  for (const c of ['A', 'B', 'C', 'D', 'E']) if (bw[c]) t += `<tr><td><b class="sw" data-c="${c}"></b>${c} · ${NAMES[c]}</td>${ms.map((m) => cell(bw[c][m], m)).join('')}</tr>`;
  host.innerHTML = t + '</tbody></table></div>';
}

/* --------------------------------------------------------- browser replay */
const MODE_NAME = ['Running', 'Rebooting', 'Power-cycling', 'Thermal trip', 'Off', 'Starting backup', 'Other'];
const VERIF_NAME = ['none', 'ABFT', 'DMR', 'TMR'];
// ordinal blue ramp for verification level (dark: deeper steps recede), status colours for down states
const LANE = { v: ['#2a2d33', '#1757ac', '#338ced', '#9dc8f7'], reboot: '#fbb315', down: '#dc3c3d', off: '#787d86' };
const laneColor = (mode, verif) => (mode === 0 ? LANE.v[verif] : mode === 1 || mode === 5 ? LANE.reboot : mode === 4 ? LANE.off : LANE.down);
let run = null; // { w, V, X, code, t }

function fillRunControls() {
  const sel = $('r-win');
  sel.innerHTML = WIN.windows.filter((w) => w.runnable).map((w) => `<option value="${w.id}">${winLabel(w)} (${w.id})</option>`).join('');
  sel.value = 'S20031027';
  const seeds = () => { $('r-seed').innerHTML = Array.from({ length: 30 }, (_, k) => `<option value="${k + 1}">${k + 1}</option>`).join(''); };
  seeds();
  $('r-go').addEventListener('click', startRun);
}

function job(w, code, s, hw) {
  const [policy, doctrine] = POLICY[code];
  const tuned = RES && RES.tuned ? RES.tuned : { fluxDmr: 50, fluxTmr: 1e12, katSec: 240 };
  return { id: `browser|${w.id}|g0|s${s}|${code}`, arm: 'browser', window: w.id, group: 0, hw, policy, doctrine, code, seed: w.seeds[s - 1], tuned, incidents: code === 'V', seriesEvery: 300 };
}

function runIn(j, slots, onP) {
  return new Promise((resolve, reject) => {
    const wk = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    wk.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'progress') onP(m.f, m.stage);
      else if (m.type === 'done') { wk.terminate(); resolve(m.res); } else { wk.terminate(); reject(new Error(m.message)); }
    };
    wk.onerror = (e) => { wk.terminate(); reject(new Error(e.message || 'worker failed')); };
    wk.postMessage({ job: j, slots });
  });
}

async function startRun() {
  const w = winById($('r-win').value), s = +$('r-seed').value, code = $('r-base').value, hw = $('r-hw').value;
  const go = $('r-go'); go.disabled = true;
  const prog = $('r-prog');
  prog.innerHTML = ['V', code].map((c) => `<div class="bar"><span class="lbl"><b class="sw" data-c="${c}"></b>${c} · ${NAMES[c]}</span><span class="track"><span class="fill" id="pf-${c}" style="background:${COLOR[c]}"></span></span><span id="pt-${c}">0%</span></div>`).join('');
  const t0 = performance.now();
  try {
    const [V, X] = await Promise.all(['V', code].map((c) => runIn(job(w, c, s, hw), w.slots, (f, stage) => {
      $(`pf-${c}`).style.width = `${(f * 100).toFixed(0)}%`;
      $(`pt-${c}`).textContent = stage === 'loading' ? 'load' : `${(f * 100).toFixed(0)}%`;
    })));
    ['V', code].forEach((c) => { $(`pf-${c}`).style.width = '100%'; $(`pt-${c}`).textContent = 'done'; });
    prog.insertAdjacentHTML('beforeend', `<span>Both runs finished in ${((performance.now() - t0) / 1000).toFixed(1)} s in this tab: ${HW[hw]}, seed ${s} (engine seed ${w.seeds[s - 1]}), ${w.satellites.length} satellites, ${num(V.durationSec / 3600)} h at 5 s steps.</span>`);
    run = { w, V, X, code, hw, s, t: 0 };
    showRun();
  } catch (err) {
    prog.insertAdjacentHTML('beforeend', `<span>The run failed: ${esc(err.message)}. Nothing is shown in its place.</span>`);
  } finally { go.disabled = false; }
}

function totals(r) {
  const ps = r.perSat, s = (k) => ps.reduce((a, p) => a + p[k], 0);
  const T = r.durationSec, n = ps.length;
  const correct = s('delivered') - s('corrupt');
  const ttd = [...r.ttd.latchup, ...r.ttd.weights], ttr = [...r.ttr.latchup, ...r.ttr.weights, ...r.tripDown];
  return {
    completion: correct / s('arrived'), undetected_errors: s('corrupt'), downtime_h: s('downSec') / 3600, availability: 1 - s('downSec') / (n * T),
    energy_wh: s('totalWh'), correct_per_wh: correct / s('totalWh'), lost_inputs: s('lost'), thermal_shutdowns: s('trips'),
    verif_overhead: s('verifFrac') / n, mttd_s: ttd.length ? ttd.reduce((a, b) => a + b, 0) / ttd.length : null,
    mttr_s: ttr.length ? ttr.reduce((a, b) => a + b, 0) / ttr.length : null, incidents: r.incidents.total,
    faults: r.radiationFaults.latchup + r.radiationFaults.weights, sefi: s('sefi'),
  };
}
function fingerprint(r) {
  const ps = r.perSat, s = (k) => ps.reduce((a, p) => a + p[k], 0);
  const rd = (x) => Math.round(x * 1000) / 1000;
  return [rd(s('delivered')), rd(s('corrupt')), rd(s('downSec')), rd(s('totalWh')), r.incidents.total];
}

function showRun() {
  const { w, V, X, code, hw, s } = run;
  $('r-out').hidden = false;
  // reproduction check against the benchmark record
  const rec = RES && RES.records && RES.records[w.id] && RES.records[w.id][`s${s}`];
  const m = $('r-match');
  if (hw !== 'orin-nx') { m.dataset.tone = 'warn'; m.innerHTML = `<b>No benchmark record to compare.</b> The main arm ran this satellite group on the Orin NX class only; the ${HW[hw]} arm used a different group. This run is still the benchmark engine, not a recording.`; }
  else if (!rec || !rec.V || !rec[code]) { m.dataset.tone = 'warn'; m.innerHTML = '<b>No benchmark record for this seed yet.</b> The comparison below is from your run alone.'; }
  else {
    const eq = (a, b) => a.every((x, i) => Math.abs(x - b[i]) <= 1e-6 * Math.max(1, Math.abs(b[i])));
    const okV = eq(fingerprint(V), rec.V), okX = eq(fingerprint(X), rec[code]);
    m.dataset.tone = okV && okX ? 'ok' : 'bad';
    m.innerHTML = okV && okX ? `<b>Reproduced.</b> Both runs match the benchmark's recorded runs for this period, satellite group and seed (delivered outputs, wrong outputs, downtime, energy and incident count).` : `<b>Does not match the benchmark record</b> (Vantage ${okV ? 'matches' : 'differs'}, ${code} ${okX ? 'matches' : 'differs'}). Browser floating point should be identical; please report this.`;
  }
  const a = totals(V), b = totals(X);
  const rows = [['completion', (x) => `${(x * 100).toFixed(5)}%`], ['undetected_errors', (x) => num(x)], ['downtime_h', (x) => num(x, 2)], ['energy_wh', (x) => num(x)], ['correct_per_wh', (x) => num(x, 2)], ['verif_overhead', (x) => `${(x * 100).toFixed(2)}%`], ['mttd_s', (x) => num(x)], ['thermal_shutdowns', (x) => num(x)]];
  let t = `<thead><tr><th>This run</th><th><b class="sw" data-c="V"></b>Vantage</th><th><b class="sw" data-c="${code}"></b>${code} · ${NAMES[code]}</th><th>Vantage better?</th></tr></thead><tbody>`;
  for (const [k, f] of rows) {
    const d = METRIC[k][2], va = a[k], vb = b[k];
    const better = va == null || vb == null ? '--' : Math.abs(va - vb) <= 1e-9 * Math.max(Math.abs(va), Math.abs(vb), 1e-12) ? 'same' : ((va - vb) * d > 0 ? 'yes' : 'no');
    t += `<tr><td>${METRIC[k][0]}${METRIC[k][1] ? ` <small>${METRIC[k][1]}</small>` : ''}</td><td>${va == null ? '--' : f(va)}</td><td>${vb == null ? '--' : f(vb)}</td><td class="${better === 'yes' ? 'better' : better === 'no' ? 'worse' : ''}">${better}</td></tr>`;
  }
  t += `<tr><td>Radiation faults drawn <small>latch-ups and weight corruptions, identical for both</small></td><td>${a.faults}</td><td>${b.faults}</td><td></td></tr><tr><td>Processor resets (SEFI) <small>hardware, identical draws</small></td><td>${a.sefi}</td><td>${b.sefi}</td><td></td></tr></tbody>`;
  $('r-cmp').innerHTML = t;
  $('lane-base-sw').dataset.c = code; $('lane-base-name').textContent = `${code} · ${NAMES[code]}`;
  $('lane-key').innerHTML = `<span><i style="background:${LANE.v[0]};border:1px solid #3c414a"></i>Running, no verification</span><span><i style="background:${LANE.v[1]}"></i>Running, ABFT checks</span><span><i style="background:${LANE.v[2]}"></i>Running, DMR</span><span><i style="background:${LANE.v[3]}"></i>Running, TMR</span><span><i style="background:${LANE.reboot}"></i>Rebooting ▲</span><span><i style="background:${LANE.down}"></i>Power-cycle or thermal trip ✕</span><span><i style="background:${LANE.off}"></i>Payload off</span>`;
  const range = $('t-range');
  range.max = String(V.series.t.length - 1); range.value = '0';
  drawLanes(); drawMap(0); incidents();
}

function drawLane(canvas, r) {
  const dpr = devicePixelRatio || 1, W = canvas.clientWidth, H = canvas.clientHeight;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const g = canvas.getContext('2d'); g.scale(dpr, dpr);
  const sats = r.series.sats, n = r.series.t.length, rowH = (H - 4) / sats.length;
  const cw = W / n;
  sats.forEach((o, i) => {
    for (let k = 0; k < n; k++) { g.fillStyle = laneColor(o.mode[k], o.verif[k]); g.fillRect(k * cw, 2 + i * rowH, cw + 0.6, rowH - 1); }
  });
  const k = +$('t-range').value;
  g.fillStyle = '#f4f4f2'; g.fillRect(k * cw, 0, 1.5, H);
}
function drawLanes() { drawLane($('lane-V'), run.V); drawLane($('lane-B'), run.X); }

const FLUX_STOPS = [[0, [42, 45, 51]], [0.35, [92, 74, 164]], [0.7, [196, 179, 255]], [1, [255, 240, 200]]];
function fluxColor(f) {
  const x = Math.max(0, Math.min(1, (Math.log10(Math.max(f, 1e-2)) + 2) / 7)); // 0.01 .. 1e5
  for (let i = 1; i < FLUX_STOPS.length; i++) {
    const [p1, c1] = FLUX_STOPS[i], [p0, c0] = FLUX_STOPS[i - 1];
    if (x <= p1) { const u = (x - p0) / (p1 - p0); return `rgb(${c0.map((c, j) => Math.round(c + (c1[j] - c) * u)).join(',')})`; }
  }
  return 'rgb(255,240,200)';
}
const earth = new Image(); earth.src = '../visualization/img/earth-blue-marble-1k.webp';
earth.onload = () => run && drawMap(+$('t-range').value);
function drawMap(k) {
  const c = $('map'), g = c.getContext('2d'), W = c.width, H = c.height;
  g.fillStyle = '#0b0d10'; g.fillRect(0, 0, W, H);
  if (earth.complete && earth.naturalWidth) { g.globalAlpha = 0.45; g.drawImage(earth, 0, 0, W, H); g.globalAlpha = 1; }
  const px = (lon) => (lon + 180) / 360 * W, py = (lat) => (90 - lat) / 180 * H;
  const sats = run.V.series.sats;
  // trailing 90 minutes of ground track
  sats.forEach((o) => {
    g.strokeStyle = 'rgba(244,244,242,.25)'; g.lineWidth = 1.5; g.beginPath();
    for (let j = Math.max(0, k - 18); j <= k; j++) {
      const x = px(o.lon[j]), y = py(o.lat[j]);
      if (j === Math.max(0, k - 18) || Math.abs(o.lon[j] - o.lon[j - 1]) > 180) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.stroke();
  });
  sats.forEach((o) => {
    g.beginPath(); g.arc(px(o.lon[k]), py(o.lat[k]), 7, 0, Math.PI * 2);
    g.fillStyle = fluxColor(o.flux[k]); g.fill(); g.lineWidth = 2; g.strokeStyle = '#0b0d10'; g.stroke();
  });
  const t = run.V.series.t[k];
  const hdrW = run.w;
  $('t-clock').textContent = `${utc(Date.parse(hdrW.start) + t * 1000)} · T+${(t / 3600).toFixed(1)} h`;
  $('t-range').setAttribute('aria-valuetext', $('t-clock').textContent);
}
$('flux-ramp').innerHTML = `0.01 <i style="background:linear-gradient(90deg,${[0, 0.35, 0.7, 1].map((p) => `rgb(${FLUX_STOPS.find((s) => s[0] === p)[1].join(',')}) ${p * 100}%`).join(',')})"></i> 100k cm⁻² s⁻¹, log`;

let playing = null;
$('t-range').addEventListener('input', () => { drawMap(+$('t-range').value); drawLanes(); });
$('t-play').addEventListener('click', () => {
  if (playing) { cancelAnimationFrame(playing); playing = null; $('t-play').textContent = 'Play'; return; }
  $('t-play').textContent = 'Pause';
  let last = performance.now(), acc = 0;
  const tick = (now) => {
    const r = $('t-range');
    acc += (now - last) / 1000 * +$('t-speed').value * 12; last = now; // 12 samples (5 min each) per hour
    if (acc >= 1) { const k = Math.min(+r.max, +r.value + Math.floor(acc)); acc -= Math.floor(acc); r.value = String(k); drawMap(k); drawLanes(); if (k >= +r.max) { playing = null; $('t-play').textContent = 'Play'; return; } }
    playing = requestAnimationFrame(tick);
  };
  playing = requestAnimationFrame(tick);
});
function laneHover(canvas, which) {
  canvas.addEventListener('pointermove', (ev) => {
    if (!run) return;
    const r = which === 'V' ? run.V : run.X, rc = canvas.getBoundingClientRect();
    const n = r.series.t.length, sats = r.series.sats;
    const k = Math.max(0, Math.min(n - 1, Math.floor((ev.clientX - rc.left) / rc.width * n)));
    const i = Math.max(0, Math.min(sats.length - 1, Math.floor((ev.clientY - rc.top - 2) / ((rc.height - 4) / sats.length))));
    const o = sats[i], meta = run.w.satellites[i];
    showTip(`<b>${esc(meta.name)}</b> (NORAD ${meta.norad}, ${meta.regime})<br>${utc(Date.parse(run.w.start) + r.series.t[k] * 1000)}<br>${which === 'V' ? 'Vantage' : `${run.code} · ${NAMES[run.code]}`}: ${MODE_NAME[o.mode[k]]}, verification ${VERIF_NAME[o.verif[k]]}<br>Modeled flux ${sig(o.flux[k])} cm⁻² s⁻¹<br>Junction ${o.Tj[k]} °C · load ${(o.util[k] * 100).toFixed(0)}%`, ev.clientX, ev.clientY);
  });
  canvas.addEventListener('pointerleave', hideTip);
  canvas.addEventListener('click', (ev) => {
    if (!run) return;
    const rc = canvas.getBoundingClientRect(), n = run.V.series.t.length;
    $('t-range').value = String(Math.max(0, Math.min(n - 1, Math.floor((ev.clientX - rc.left) / rc.width * n)))); drawMap(+$('t-range').value); drawLanes();
  });
}
laneHover($('lane-V'), 'V'); laneHover($('lane-B'), 'X');
addEventListener('resize', () => run && drawLanes());

/* ------------------------------------------------------------- incidents */
function incidents() {
  const list = run.V.incidentRecords || [];
  $('inc-count').textContent = `${list.length} incident${list.length === 1 ? '' : 's'} opened by Vantage in this run`;
  const host = $('inc-list');
  if (!list.length) { host.innerHTML = '<p class="rel-foot" style="padding:16px">Vantage opened no incidents in this run.</p>'; $('inc-detail').innerHTML = ''; return; }
  host.innerHTML = list.map((x, k) => {
    const d = (x.decisions || [])[0];
    return `<button class="db-row" role="option" data-k="${k}" aria-selected="${k === 0}"><span class="a">${esc(x.kind)} · ${esc(x.name)}</span><span class="st" data-tone="${x.state === 'resolved' ? 'nominal' : x.state === 'failed' || x.state === 'escalated' ? 'fault' : 'watch'}">${esc(x.state)}</span><span class="b">T+${(x.openedAt / 3600).toFixed(2)} h · ${d && d.selected ? esc(d.selected.label || d.selected.action) : d && d.noValid ? 'no valid action' : 'no decision'}</span></button>`;
  }).join('');
  host.onclick = (e) => { const b = e.target.closest('.db-row'); if (!b) return; host.querySelectorAll('.db-row').forEach((r) => r.setAttribute('aria-selected', String(r === b))); detail(list[+b.dataset.k]); };
  detail(list[0]);
}
function detail(x) {
  const c = x.conditions || {};
  const CK = [['radiationSource', 'Radiation source', (v) => esc(v)], ['flux', 'Modeled flux', (v) => `${sig(v)} cm⁻² s⁻¹`], ['mlat', 'Magnetic latitude', (v) => `${v.toFixed(1)}°`],
    ['sunlit', 'Sunlit', (v) => (v ? 'yes' : 'no')], ['Tj', 'Junction', (v) => `${v.toFixed(1)} °C`], ['util', 'Load', (v) => `${(v * 100).toFixed(0)}%`],
    ['soc', 'Battery', (v) => `${(v * 100).toFixed(0)}%`], ['mode', 'Compute', (v) => esc(v)], ['health', 'Health', (v) => v.toFixed(3)]];
  let h = `<h3>${esc(x.kind)} on ${esc(x.name)}</h3><div class="sub">NORAD ${x.norad} · opened ${utc(Date.parse(run.w.start) + x.openedAt * 1000)} · ${esc(x.state)} <span class="tag-sim">SIMULATED</span></div>`;
  const kv = CK.filter(([k]) => c[k] != null);
  if (kv.length) h += `<h4>Conditions when opened <span class="pv pv-model"><i aria-hidden="true">◆</i>Model</span></h4><div class="kv">${kv.map(([k, l, f]) => `<div><span>${l}</span><b>${f(c[k])}</b></div>`).join('')}</div>`;
  for (const d of x.decisions || []) {
    h += `<h4>Decision at T+${(d.at / 3600).toFixed(2)} h${d.reason ? ` · ${esc(d.reason)}` : ''}</h4>`;
    if (d.noValid) h += '<p class="rel-foot">No option satisfied every hard constraint, so no action was taken. The engine reports this rather than forcing a choice.</p>';
    const opts = [];
    if (d.selected) opts.push({ ...d.selected, sel: true, valid: true });
    for (const o of d.rejected || []) opts.push(o);
    h += `<div class="table-wrap"><table class="opt-table"><thead><tr><th>Option</th><th>Utility</th><th>Predicted</th></tr></thead><tbody>${opts.map((o) => `<tr class="${o.sel ? 'sel' : ''}"><td>${esc(o.label || o.action)}${o.target != null ? ` → ${esc(o.target)}` : ''}${o.sel ? ' <b>(chosen)</b>' : ''}${o.unavailable ? `<small class="na">${esc(o.unavailable)}</small>` : ''}${(o.violations || []).length ? `<small>${o.violations.map(esc).join('; ')}</small>` : ''}</td><td>${o.utility == null ? '--' : sig(o.utility)}</td><td>${o.pred ? esc(Object.entries(o.pred).filter(([, v]) => typeof v === 'number').slice(0, 3).map(([k, v]) => `${k} ${sig(v)}`).join(', ')) : '--'}</td></tr>`).join('')}</tbody></table></div>`;
    if (d.rationale) h += `<p class="rel-foot">${esc(typeof d.rationale === 'string' ? d.rationale : JSON.stringify(d.rationale))}</p>`;
  }
  if (x.outcome) h += `<h4>Outcome</h4><p class="rel-foot">${esc(typeof x.outcome === 'string' ? x.outcome : JSON.stringify(x.outcome))}</p>`;
  if (x.truth) h += `<h4>Simulator truth (hidden from the policy)</h4><p class="rel-foot">${esc(JSON.stringify(x.truth))}</p>`;
  $('inc-detail').innerHTML = h;
}

/* ---------------------------------------------------------- result tables */
const ARMS = [['main', 'Orin NX class · main'], ['hw-agx', 'AGX Orin class'], ['hw-fpga', 'Rad-tolerant FPGA class'], ['xlink', 'Hypothetical crosslinks'], ['calib', 'Calibration periods']];
function resultsTable(arm) {
  const S = RES.summary, A = S && S.arms[arm];
  [...$('res-pick').querySelectorAll('button')].forEach((b) => b.setAttribute('aria-selected', String(b.dataset.arm === arm)));
  if (!A) { $('res-table').innerHTML = '<tbody><tr><td>This arm has no recorded runs.</td></tr></tbody>'; $('res-foot').textContent = ''; return; }
  const codes = ['A', 'B', 'C', 'D', 'E'].filter((c) => A.vs[c]);
  let t = `<thead><tr><th>Metric</th>${codes.map((c) => `<th><b class="sw" data-c="${c}"></b>vs ${c}<br>${NAMES[c]}</th>`).join('')}</tr></thead><tbody>`;
  for (const m of Object.keys(METRIC)) {
    const xs = codes.map((c) => A.vs[c][m]);
    const head = `<td>${METRIC[m][0]}${METRIC[m][1] ? ` <small>${METRIC[m][1]}</small>` : ''}</td>`;
    if (xs.every((x) => x && x.baseline === 0 && x.vantage === 0)) { t += `<tr>${head}<td class="flat" colspan="${codes.length}">0 for every policy, so no comparison is possible${m === 'thermal_shutdowns' || m === 'over_temp_h' ? ' (no policy ran hot at the nominal radiator sizing; see the thermal-stress sensitivity)' : m === 'comm_wh' ? (arm === 'xlink' ? ' (crosslinks were available but never used)' : ' (no crosslinks in this arm)') : ''}</td></tr>`; continue; }
    if (xs.every((x) => x && x.baseline == null && x.vantage == null)) { t += `<tr>${head}<td class="flat" colspan="${codes.length}">Not applicable in this arm${m === 'migration_success' ? (arm === 'xlink' ? ': crosslinks were available, but no policy, Vantage included, migrated a workload' : ': no crosslinks, so no workload ever migrated') : ''}</td></tr>`; continue; }
    t += `<tr>${head}${codes.map((c) => cell(A.vs[c][m], m)).join('')}</tr>`;
  }
  $('res-table').innerHTML = t + '</tbody>';
  const u = A.vs[codes[0]]._units;
  $('res-foot').innerHTML = `${num(A.runs)} runs in this arm across ${A.windows.length} periods, ${num(u)} paired units (period, satellite group, seed), ${num(A.satellite_hours_per_policy)} satellite-hours per policy. ${arm === 'xlink' ? '<b>Hypothetical:</b> treats 24 satellites of different operators as one fleet with crosslinks, which real satellites could not do. ' : ''}${arm === 'calib' ? '<b>Calibration periods</b> were used to tune baseline E and are not part of the headline. ' : ''}Undefined percentages (a baseline total of zero) are shown with the raw totals.`;
}
function faultTable() {
  const S = RES.summary, rows = [];
  for (const [arm, label] of ARMS) {
    const sup = S.arms[arm] && S.arms[arm].supplementary; if (!sup || !['main', 'hw-agx', 'hw-fpga'].includes(arm)) continue;
    for (const c of ['A', 'B', 'C', 'D', 'E', 'V']) {
      const x = sup[c]; if (!x) continue;
      const mh = x.mean_min_health_in_runs_with_latchup;
      rows.push(`<tr><td>${esc(label)}</td><td><b class="sw" data-c="${c}"></b>${c} ${NAMES[c]}</td><td>${num(x.radiation_latchups - x.undetected_latchups)} of ${num(x.radiation_latchups)}</td><td>${num(x.radiation_weight_faults - x.undetected_weight_faults)} of ${num(x.radiation_weight_faults)}</td><td>${num(x.transient_sdc_caught)}</td><td>${num(x.transient_sdc_escaped)}</td><td>${mh == null ? 'n/a' : mh.toFixed(2)}</td></tr>`);
    }
  }
  $('fault-table').innerHTML = '<thead><tr><th>Hardware</th><th>Policy</th><th>Latch-ups detected or cleared</th><th>Weight corruptions detected</th><th>Transient wrong outputs caught</th><th>Transient wrong outputs let through</th><th>Lowest modeled part health in runs with a latch-up</th></tr></thead><tbody>' + rows.join('') + '</tbody>';
  const m = S.arms.main && S.arms.main.supplementary, nl = S.arms['sens-no-latch-weights'] && S.arms['sens-no-latch-weights'].supplementary;
  if (!m || !m.V || !m.E || !m.B) return;
  const items = [
    `<li><b>Latch-ups are invisible to Vantage on these parts.</b> Its detector uses a fixed 12 W threshold, sized for the 380 W processor of the site's default simulation; the modeled micro latch-up draws 15% of maximum power (3.75 W on the Orin NX class). Vantage detected ${num(m.V.radiation_latchups - m.V.undetected_latchups)} of ${num(m.V.radiation_latchups)}; the tuned FDIR baseline E detected ${num(m.E.radiation_latchups - m.E.undetected_latchups)}. The engine was not changed after these results; a fix needs a new run.</li>`,
    `<li><b>Vantage verifies less than the simplest baselines.</b> It let ${num(m.V.transient_sdc_escaped)} transient wrong outputs through, against ${num(m.B.transient_sdc_escaped)} for conventional FDIR (B) and ${num(m.E.transient_sdc_escaped)} for E. Most of its energy saving comes from this.</li>`,
    `<li><b>Its large wins over A, B and D rest on one assumption:</b> that a radiation upset in stored model weights persists until the weights are reloaded. Vantage's known-answer test found all ${num(m.V.radiation_weight_faults)} such corruptions; A, B and D found none.${nl && nl.V && nl.B ? ` With that assumption switched off, Vantage let ${num(nl.V.transient_sdc_escaped)} wrong outputs through against ${num(nl.B.transient_sdc_escaped)} for B.` : ''} Whether weight corruption persists on real hardware needs a beam test.</li>`,
  ];
  $('findings').innerHTML = items.join('');
}
function worseList() {
  const S = RES.summary, items = [];
  for (const [arm, label] of ARMS) {
    const A = S.arms[arm]; if (!A || arm === 'calib') continue;
    for (const c of Object.keys(A.vs)) for (const m of Object.keys(METRIC)) {
      const x = A.vs[c][m]; if (!x || x.improvement_pct == null) continue;
      const ci = x.improvement_ci95;
      if (ci && ci[1] < 0) items.push([x.improvement_pct, `<b>${METRIC[m][0]}, against ${c} (${NAMES[c]}), ${label}:</b> ${pctAdaptive(x.improvement_pct)} (95% CI ${pctAdaptive(ci[0])} to ${pctAdaptive(ci[1])}). Vantage ${val(m, x.vantage)}, baseline ${val(m, x.baseline)}.`]);
    }
  }
  items.sort((a, b) => a[0] - b[0]);
  const pu = S.arms.main && S.arms.main.per_unit;
  let shares = '';
  if (pu) shares = `<li>Run by run in the main arm, the share of paired units where Vantage was worse: ${['B', 'E'].filter((c) => pu[c]).map((c) => ['completion', 'undetected_errors', 'energy_wh'].map((m) => `${METRIC[m][0].toLowerCase()} vs ${c} ${pu[c][m].share_vantage_worse == null ? '--' : `${(pu[c][m].share_vantage_worse * 100).toFixed(0)}%`} (worst unit ${pct(pu[c][m].worst_pct)})`).join(', ')).join('; ')}.</li>`;
  $('worse').innerHTML = (items.length ? items.map((i) => `<li>${i[1]}</li>`).join('') : '<li>No metric shows Vantage worse with a 95% interval entirely below zero.</li>') + shares;
}
function sensTable() {
  const S = RES.summary, ms = ['completion', 'undetected_errors', 'energy_wh', 'downtime_h'];
  const arms = Object.keys(S.arms).filter((a) => a.startsWith('sens-')).sort();
  if (!arms.length) { $('sens-table').innerHTML = '<tbody><tr><td>No sensitivity runs recorded.</td></tr></tbody>'; return; }
  let t = `<thead><tr><th>Changed assumption</th>${ms.map((m) => `<th>${METRIC[m][0]} vs E</th>`).join('')}</tr></thead><tbody>`;
  for (const a of arms) { const x = S.arms[a].vs.E; t += `<tr><td>${esc(a.replace('sens-', ''))}</td>${ms.map((m) => cell(x && x[m], m)).join('')}</tr>`; }
  $('sens-table').innerHTML = t + '</tbody>';
}

function namedTable() {
  const rows = Array.isArray(NAMED) ? NAMED : (NAMED.events || []);
  const f = (v) => (v == null ? '<span class="na">not measured in a reachable archive</span>' : sig(v));
  let t = '<thead><tr><th>Event</th><th>Kp max</th><th>Dst min nT</th><th>SYM-H min nT</th><th>&gt;10 MeV max pfu</th><th>Replayed on historical orbits?</th></tr></thead><tbody>';
  for (const e of rows) {
    t += `<tr><td>${esc(e.event)}<small>${esc(dateFmt(e.start))} to ${esc(dateFmt(e.end))}</small></td><td>${f(e.kp_max)}</td><td>${f(e.dst_min_nT)}</td><td>${f(e.symh_min_nT)}</td><td>${f(e.p10_max_pfu)}</td><td>${e.trajectory_replay ? 'Yes' : `No<small>${esc((e.exclusion_reason || '').split(':')[0])}</small>`}</td></tr>`;
    if (e.note) t += `<tr class="note"><td colspan="6"><small>${esc(e.note)}</small></td></tr>`;
  }
  $('named-table').innerHTML = t + '</tbody>';
}

/* ------------------------------------------------------------------- boot */
(async function boot() {
  [WIN, RES, NAMED] = await Promise.all([getJSON('data/windows.json'), getJSON('data/results.json'), getJSON('data/named.json')]);
  const C = RES.summary && RES.summary.counts;
  if (C) $('meta').innerHTML = `<span>${C.storms_main.length} storms and ${C.quiet_main.length} quiet periods evaluated</span>${RES.trajectories ? `<span>${num(RES.trajectories.all_pairs)} historical satellite trajectories replayed (${num(RES.trajectories.all_satellites)} satellites)</span>` : ''}<span>${num(C.runs_total)} simulation runs</span><span>${num(C.satellite_hours_all_runs)} simulated satellite-hours</span><span>Simulated computing on historical orbits</span>`;
  const pick = $('win-pick');
  const grp = (title, ws) => `<span class="grp">${title}</span>` + ws.map((w) => `<button type="button" role="tab" data-id="${w.id}" data-split="${w.split}" aria-selected="false">${winLabel(w)}<span>${w.id}${w.split === 'calibration' ? ' · calibration' : ''}${w.kind === 'storm' ? ` · ${sig(w.p10_max_pfu)} pfu · ${w.symh_min_nT} nT` : ''}</span></button>`).join('');
  pick.innerHTML = grp('Storms', WIN.windows.filter((w) => w.kind === 'storm')) + grp('Quiet periods', WIN.windows.filter((w) => w.kind === 'quiet'));
  pick.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) showWindow(b.dataset.id); });
  $('win-sel').innerHTML = WIN.windows.map((w) => `<option value="${w.id}">${winLabel(w)}${w.split === 'calibration' ? ' (calibration)' : ''}</option>`).join('');
  $('win-sel').addEventListener('change', () => showWindow($('win-sel').value));
  showWindow('S20031027');
  fillRunControls();
  if (RES.summary) {
    $('res-pick').innerHTML = ARMS.filter(([a]) => RES.summary.arms[a]).map(([a, l]) => `<button type="button" role="tab" data-arm="${a}" aria-selected="false">${l}</button>`).join('');
    $('res-pick').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) resultsTable(b.dataset.arm); });
    resultsTable('main'); faultTable(); worseList(); sensTable();
  }
  namedTable();
  addEventListener('resize', () => { const sel = pick.querySelector('[aria-selected="true"]'); if (sel) showWindow(sel.dataset.id); });
})().catch((err) => { $('meta').innerHTML = `<span>Could not load the benchmark files: ${esc(err.message)}</span>`; });

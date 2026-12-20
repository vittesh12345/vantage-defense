/* Live sky: real satellites from the committed snapshot, propagated in a
   worker, with real space weather driving the radiation model. Read-only
   monitoring. Nothing here is connected to any satellite or operator.

   The controller owns the clock (live, paused, faster, or scrubbed), the
   worker, the groups, search, the selection and the two panels. The globe
   draws; the panels say what each number is. */

import { loadManifest, loadPart, loadSpaceWeather, snapshotStatus, searchObjects, ommOf, GROUP_ORDER } from '../../../sky/catalog.js';
import { satrecFromOmm, propagateAt, gmstAt, geodeticOf, epochMs, elementAgeDays, estimatedErrorKm, isStale, footprintHalfAngleDeg, periodMin, ACCURACY } from '../../../sky/sgp4.js';
import { sunAt, shadowOf } from '../../../sky/sun.js';
import { swStateFor, liveInputs, radiationReport, sScale, gScale, MODEL_NOTE, severityFromProtons, cutoffShiftFromKp } from '../../../sky/spaceweather.js';
import { GROUND_STATIONS } from '../../../sim/network.js';
import { createSkyGlobe, GROUP_STYLE } from './sky-globe.js';
import { pv, pvi, kv } from '../provenance.js';
import { term } from '../glossary.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (x, d = 0) => (x == null || !Number.isFinite(x) ? '--' : Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const pad = (n) => String(n).padStart(2, '0');
const utcStr = (ms, sec = true) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}${sec ? `:${pad(d.getUTCSeconds())}` : ''} UTC`; };
const hhmm = (ms) => { const d = new Date(ms); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };

export function ago(ms) {
  const s = Math.abs(ms) / 1000;
  const fut = ms < 0;
  let t;
  if (s < 90) t = `${Math.round(s)} s`;
  else if (s < 5400) t = `${Math.round(s / 60)} min`;
  else if (s < 172800) t = `${(s / 3600).toFixed(s < 36000 ? 1 : 0)} h`;
  else t = `${(s / 86400).toFixed(1)} days`;
  return fut ? `in ${t}` : `${t} ago`;
}
const span = (ms) => ago(-ms).replace(/^in /, '');

/* Public sites of commercial ground stations. The simulator uses them as its
   ground network; Vantage operates none of them. */
export const SITES = GROUND_STATIONS.map((g) => ({ ...g }));

export const FEATURED = [
  { norad: 25544, why: 'International Space Station' },
  { norad: 48274, why: 'China\'s Tiangong station' },
  { norad: 20580, why: 'Hubble Space Telescope' },
  { norad: 43013, why: 'NOAA-20 weather satellite' },
  { norad: 49260, why: 'Landsat 9 Earth observation' },
];

const RATES = [1, 60, 600];

export function createLive(app, els) {
  const params = new URLSearchParams(location.search);
  // tests can point at a fixed snapshot and pin the clock; nothing else can
  const snap = params.get('snapshot');
  const base = snap && /^tests\/fixtures\/live\/[a-z0-9-]+$/.test(snap) ? `../${snap}` : '../data/live';
  // ?rate=60 or ?rate=600 opens the view sped up (for a demo or a recording);
  // the header then reads 60x or 600x, never LIVE
  const urlRate = RATES.includes(+params.get('rate')) ? +params.get('rate') : 1;
  const pinned = params.get('at') && !Number.isNaN(Date.parse(params.get('at'))) ? Date.parse(params.get('at')) : null;

  const L = {
    started: false, ready: false, error: null,
    manifest: null, status: null, sw: null, inputs: null, whatIf: 0,
    objects: [], loaded: { core: false, leo: false }, leoLoading: false,
    groupsOn: new Set(GROUP_ORDER), visibleCount: 0,
    sel: -1, selRec: null, selDetail: null, track: null, passes: null,
    clock: { anchorWall: performance.now(), anchorMs: pinned ?? Date.now(), rate: urlRate, paused: pinned != null && params.get('paused') === '1' },
    worker: null, seq: 0, inFlight: false, spare: null, lastCost: 0, reqId: 0,
    globe: null, active: false,
  };
  app.live = L;

  /* ---- clock ---- */
  const nowMs = () => (L.clock.paused ? L.clock.anchorMs : L.clock.anchorMs + (performance.now() - L.clock.anchorWall) * L.clock.rate);
  const realNow = () => (pinned ?? Date.now()) + (pinned ? performance.now() - L.bootWall : 0);
  L.bootWall = performance.now();
  function setClock({ ms, rate, paused }) {
    const t = nowMs();
    L.clock.anchorMs = ms ?? t;
    L.clock.anchorWall = performance.now();
    if (rate != null) L.clock.rate = rate;
    if (paused != null) L.clock.paused = paused;
    syncTime();
    requestTrack(true);
  }
  L.clock.isLive = () => !L.clock.paused && L.clock.rate === 1 && Math.abs(nowMs() - realNow()) < 2000;

  /* ---- data ---- */
  async function start() {
    if (L.started) return;
    L.started = true;
    showState('loading', 'Loading the live snapshot');
    try {
      L.globe = createSkyGlobe(els.globe, {
        onPick: (i) => select(i, { fly: false }),
        onHover: () => {},
        reducedMotion: () => document.documentElement.dataset.motion === 'reduce',
      });
      L.globe.setSites(SITES);
    } catch (err) {
      els.globe.innerHTML = '<p class="globe-off">The 3D view needs WebGL, which this browser has switched off. The list, search and details still work.</p>';
      L.globe = null;
    }
    try {
      L.worker = new Worker(new URL('../../../sky/worker.js', import.meta.url), { type: 'module' });
      L.worker.onmessage = onWorker;
      L.worker.onerror = () => showState('error', 'The propagation worker could not start in this browser.');
    } catch {
      showState('error', 'This browser cannot run the propagation worker (module workers are needed).');
      return;
    }
    try {
      L.manifest = await loadManifest(base);
      L.status = snapshotStatus(L.manifest, realNow());
      const core = L.manifest.parts.core;
      if (core.status === 'missing') throw new Error('The snapshot has no orbital elements yet.');
      const [part, sw] = await Promise.all([
        loadPart(base, core),
        L.manifest.parts.spaceweather.status !== 'missing' ? loadSpaceWeather(base, L.manifest.parts.spaceweather).catch(() => null) : null,
      ]);
      addObjects(part.objects);
      L.loaded.core = true;
      L.sw = sw;
      L.inputs = sw ? liveInputs(sw) : null;
      L.ready = true;
      showState(null);
      renderPanel();
      renderDrawer();
      applySpaceWeather();
      const want = Number(params.get('norad'));
      if (want) selectNorad(want, { fly: true });
      // the large LEO part loads after the first view is up
      const idle = window.requestIdleCallback || ((f) => setTimeout(f, 400));
      idle(() => loadLeo());
    } catch (err) {
      L.error = err;
      showState('error', `The live snapshot could not be loaded: ${err.message || err}. Mission Control's simulated modes still work.`);
    }
  }

  async function loadLeo() {
    const p = L.manifest && L.manifest.parts.leo;
    if (!p || p.status === 'missing' || L.loaded.leo || L.leoLoading) return;
    L.leoLoading = true;
    renderPanel();
    try {
      const part = await loadPart(base, p);
      addObjects(part.objects);
      L.loaded.leo = true;
    } catch (err) {
      L.leoError = err.message || String(err);
    }
    L.leoLoading = false;
    renderPanel();
  }

  function addObjects(list) {
    const start0 = L.objects.length;
    for (const o of list) { o.idx = L.objects.length; L.objects.push(o); }
    L.worker.postMessage({ type: 'add', rows: list.map((o) => o.row) });
    if (L.globe) {
      L.globe.setObjects(L.objects);
      L.globe.setNames(L.objects.map((o) => o.name));
    }
    L.spare = null; // buffer sizes changed
    applyGroups();
    return start0;
  }

  /* ---- worker ---- */
  function requestFrame() {
    if (!L.worker || L.inFlight || !L.objects.length) return;
    L.inFlight = true;
    // aim at the instant the answer will be shown
    const lead = Math.min(400, L.lastCost * 1.2 + 30) * (L.clock.paused ? 0 : L.clock.rate);
    const msg = { type: 'frame', ms: nowMs() + lead, seq: ++L.seq };
    const tr = [];
    if (L.spare && L.spare.pos.length === L.objects.length * 3) { msg.spare = L.spare; tr.push(L.spare.pos.buffer, L.spare.vel.buffer, L.spare.flags.buffer); }
    L.spare = null;
    L.worker.postMessage(msg, tr);
  }

  function onWorker(e) {
    const m = e.data;
    if (m.type === 'frame') {
      L.inFlight = false;
      L.lastCost = m.costMs;
      if (m.pos.length !== L.objects.length * 3) return; // a part arrived meanwhile
      if (L.frame) L.spare = { pos: L.frame.pos, vel: L.frame.vel, flags: L.frame.flags };
      L.frame = m;
      if (L.globe) L.globe.setFrame(m.ms, m.pos, m.vel, m.flags);
    } else if (m.type === 'track') {
      if (m.reqId !== L.trackReq) return;
      const o = L.objects[m.idx];
      const P = periodMin(o.mm) * 60000;
      const split = Math.round(((m.splitMs - m.fromMs) / (m.toMs - m.fromMs)) * (m.ok.length - 1));
      L.track = { ...m, splitIdx: split, orbit: null, at: m.splitMs, period: P };
      // the inertial orbit: one period of TEME positions from the same request
      const n = m.ok.length;
      const per = Math.max(2, Math.round((P / (m.toMs - m.fromMs)) * (n - 1)));
      const orbit = new Float32Array(Math.min(n - split, per + 1) * 3);
      orbit.set(m.teme.subarray(split * 3, split * 3 + orbit.length));
      L.track.orbit = orbit;
      if (L.globe) L.globe.setTrack(L.track);
    } else if (m.type === 'passes') {
      if (m.reqId !== L.passReq) return;
      L.passes = { fromMs: m.fromMs, list: m.list };
      renderDrawer();
    }
  }

  /* ---- groups and search ---- */
  function applyGroups() {
    const n = L.objects.length;
    const mask = new Uint8Array(n);
    let c = 0;
    for (let i = 0; i < n; i++) {
      const o = L.objects[i];
      const on = L.groupsOn.has(o.group);
      mask[i] = on || i === L.sel ? 1 : 0;
      if (on) c++;
    }
    L.visibleCount = c;
    if (L.globe) L.globe.setVisible(mask);
  }

  function counts() {
    const c = Object.fromEntries(GROUP_ORDER.map((k) => [k, 0]));
    for (const o of L.objects) c[o.group]++;
    return c;
  }

  /* ---- selection ---- */
  function select(i, { fly = true } = {}) {
    if (i == null || i < 0 || i >= L.objects.length) {
      L.sel = -1; L.selRec = null; L.track = null; L.passes = null;
      if (L.globe) { L.globe.setTrack(null); L.globe.setFootprint(null); }
      renderDrawer();
      applyGroups();
      updateUrl();
      return;
    }
    L.sel = i;
    L.selRec = satrecFromOmm(ommOf(L.objects[i]));
    L.track = null; L.passes = null;
    applyGroups();
    requestTrack(true);
    requestPasses();
    renderDrawer();
    updateDetail(true);
    if (fly && L.globe) setTimeout(() => L.globe.flyTo(i), 60);
    updateUrl();
    if (app.onLiveSelect) app.onLiveSelect(L.objects[i]);
  }
  function selectNorad(n, opts) {
    const o = L.objects.find((x) => x.norad === n);
    if (o) select(o.idx, opts);
    else if (!L.loaded.leo) { L.pendingNorad = n; loadLeo().then(() => { const p = L.objects.find((x) => x.norad === L.pendingNorad); if (p) select(p.idx, opts); }); }
  }
  function updateUrl() {
    const u = new URL(location.href);
    if (L.sel >= 0) u.searchParams.set('norad', String(L.objects[L.sel].norad)); else u.searchParams.delete('norad');
    history.replaceState(null, '', u);
  }

  function requestTrack(force) {
    if (L.sel < 0 || !L.worker) return;
    const t = nowMs();
    if (!force && L.track && Math.abs(t - L.track.at) < L.track.period * 0.1) return;
    const o = L.objects[L.sel];
    const P = periodMin(o.mm) * 60000;
    L.trackReq = ++L.reqId;
    L.worker.postMessage({ type: 'track', reqId: L.trackReq, idx: L.sel, fromMs: t - P, toMs: t + P, n: 361, splitMs: t });
  }
  function requestPasses() {
    if (L.sel < 0 || !L.worker) return;
    L.passReq = ++L.reqId;
    L.worker.postMessage({ type: 'passes', reqId: L.passReq, idx: L.sel, sites: SITES, fromMs: nowMs(), hours: 24 });
  }

  function updateDetail() {
    if (L.sel < 0 || !L.selRec) { L.selDetail = null; return; }
    const ms = nowMs();
    const pvv = propagateAt(L.selRec, ms);
    if (!pvv) { L.selDetail = { error: true }; return; }
    const gmst = gmstAt(ms);
    const g = geodeticOf(pvv.r, gmst);
    const sun = sunAt(ms);
    const sh = shadowOf(pvv.r, sun);
    const o = L.objects[L.sel];
    const age = elementAgeDays(epochMs(L.selRec), ms);
    L.selDetail = {
      ms, lat: g.lat, lon: g.lon, alt: g.alt,
      speed: Math.hypot(pvv.v[0], pvv.v[1], pvv.v[2]),
      shadow: sh, age, err: estimatedErrorKm(age), stale: isStale(age),
      period: periodMin(o.mm), foot: footprintHalfAngleDeg(g.alt, 10),
      rad: radiationReport(g.lat, g.lon, g.alt, currentSw()),
    };
    if (L.globe) {
      if (g.alt > 0 && g.alt < 3000) L.globe.setFootprint(g.lat, g.lon, L.selDetail.foot);
      else L.globe.setFootprint(null);
    }
  }

  /* ---- space weather into the model ---- */
  const WHATIF = [
    { label: 'Live inputs', protons: null },
    { label: 'S1 minor', protons: 15 },
    { label: 'S2 moderate', protons: 150 },
    { label: 'S3 strong', protons: 1500 },
    { label: 'S4 severe', protons: 15000 },
    { label: 'S5 extreme', protons: 150000 },
  ];
  function currentInputs() {
    if (L.whatIf > 0) { const w = WHATIF[L.whatIf]; return { protons: w.protons, kp: Math.max(L.inputs?.kp ?? 0, 4 + L.whatIf), whatIf: true }; }
    return { protons: L.inputs?.protons ?? 0, kp: L.inputs?.kp ?? 0, whatIf: false };
  }
  function currentSw() { return swStateFor(currentInputs()).sw; }
  function applySpaceWeather() {
    if (L.globe) L.radMax = L.globe.setRadiation(currentSw(), 550);
  }

  /* ---- rendering: state overlay ---- */
  function showState(kind, text) {
    const el = els.state;
    if (!kind) { el.hidden = true; return; }
    el.hidden = false;
    el.dataset.kind = kind;
    el.innerHTML = kind === 'loading'
      ? `<span class="spin" aria-hidden="true"></span><span>${esc(text)}</span>`
      : `<b>Live sky is unavailable</b><span>${esc(text)}</span><button type="button" class="btn" data-live="retry">Try again</button>`;
  }

  /* ---- rendering: left panel ---- */
  function renderPanel() {
    const el = els.panel;
    if (!L.ready) { el.innerHTML = ''; return; }
    renderLegend();
    const st = L.status;
    const c = counts();
    const core = L.manifest.parts.core, leo = L.manifest.parts.leo;
    const fetched = Date.parse(core.fetchedAt);
    const stale = st.stale;
    const failed = st.errors.filter((x) => x.status === 'kept-previous');
    const groups = GROUP_ORDER.map((k) => {
      const s = GROUP_STYLE[k];
      const n = c[k];
      const pending = (k === 'starlink' || k === 'leo') && !L.loaded.leo;
      return `<label class="grp${pending ? ' is-pending' : ''}"><input type="checkbox" data-group="${k}" ${L.groupsOn.has(k) ? 'checked' : ''}${pending && !L.leoLoading && leo.status === 'missing' ? ' disabled' : ''}>
        <i style="background:${s.color}" aria-hidden="true"></i><span>${esc(s.label)}</span><b class="num">${pending ? (L.leoLoading ? 'loading' : 'not loaded') : fmt(n)}</b></label>`;
    }).join('');
    el.innerHTML = `
      <section class="lp-sec" aria-labelledby="lp-data-h">
        <h2 id="lp-data-h">Data</h2>
        <p class="lp-lede">Real satellites at positions computed in your browser from public orbital elements. Read-only. Vantage is not connected to any of them.</p>
        ${stale ? `<div class="notice" data-tone="watch" role="status"><b>Stale snapshot.</b> The newest elements were fetched ${ago(realNow() - fetched)}. Positions drift by about ${ACCURACY.growthKmPerDay} km per day of age.</div>` : ''}
        ${failed.length ? `<div class="notice" data-tone="watch" role="status"><b>Last refresh failed</b> for ${failed.map((f) => (f.part === 'spaceweather' ? 'space weather' : `the ${f.part} part`)).join(' and ')}; showing the last good copy.</div>` : ''}
        <dl class="kvs">
          ${kv('Elements fetched', `${realNow() >= fetched ? ago(realNow() - fetched) : utcStr(fetched, false).slice(11)} <small>${utcStr(fetched, false)}</small>`, 'live', 'From CelesTrak')}
          ${kv('Objects', `${fmt(L.objects.length)}${L.loaded.leo ? '' : ` <small>of ${fmt((core.count || 0) + (leo.count || 0))}</small>`}`, 'live', 'Count in the snapshot')}
          ${kv(`Newest ${term('epoch', 'epoch')}`, `${ago(realNow() - Date.parse(core.epochMax))}`, 'live', 'Newest element set in the core part')}
        </dl>
      </section>
      <section class="lp-sec" aria-labelledby="lp-grp-h">
        <h2 id="lp-grp-h">Groups <span class="num">${fmt(L.visibleCount)} shown</span></h2>
        <div class="grps">${groups}</div>
        ${!L.loaded.leo && !L.leoLoading && leo.status !== 'missing' ? '<button type="button" class="btn btn-block mt-8" data-live="load-leo">Load Starlink and all active LEO</button>' : ''}
        ${L.leoError ? `<p class="mc-note">The LEO part could not be loaded: ${esc(L.leoError)}</p>` : ''}
      </section>
      <section class="lp-sec" aria-labelledby="lp-sw-h">${spaceWeatherHtml()}</section>
      <section class="lp-sec" aria-labelledby="lp-ly-h">
        <h2 id="lp-ly-h">Layers</h2>
        <div class="toggles">
          ${toggle('tracks', 'Orbit and ground track')}
          ${toggle('footprint', 'Coverage footprint')}
          ${toggle('sites', 'Ground sites')}
          ${toggle('radiation', 'Radiation model')}
        </div>
      </section>
      <section class="lp-sec lp-credit">
        <p>Orbital elements: <a href="https://celestrak.org/NORAD/elements/" rel="noopener">CelesTrak</a>. Space weather: <a href="https://www.swpc.noaa.gov/" rel="noopener">NOAA SWPC</a>. Propagation: SGP4 (satellite.js). The site reads a snapshot refreshed every few hours; your browser never contacts either source.</p>
      </section>`;
  }

  function renderLegend() {
    if (!els.legend) return;
    const c = counts();
    els.legend.innerHTML = GROUP_ORDER.filter((k) => c[k] && L.groupsOn.has(k)).map((k) => `<span><i style="background:${GROUP_STYLE[k].color}"></i>${esc(GROUP_STYLE[k].label)}</span>`).join('')
      + '<span><i style="background:#9fb2cf" class="dim"></i>Dimmer: in the Earth\'s shadow</span>';
  }

  function toggle(k, label) {
    const on = L.globe ? (L.layers?.[k] ?? (k !== 'radiation')) : false;
    return `<button type="button" class="tgl" role="switch" aria-checked="${on}" data-layer="${k}">${esc(label)}</button>`;
  }
  L.layers = { tracks: true, footprint: true, sites: true, radiation: false };

  function spaceWeatherHtml() {
    if (!L.sw) {
      return `<h2 id="lp-sw-h">Space weather</h2><p class="mc-note">The space weather part of the snapshot is missing, so the radiation model runs on quiet inputs.</p>`;
    }
    const s = L.sw.series;
    const P = s.protons.latest, K = s.kp.latest, W = s.windSpeed.latest, B = s.bz.latest;
    const inp = currentInputs();
    const sev = severityFromProtons(inp.protons);
    const shift = cutoffShiftFromKp(inp.kp);
    const sl = sScale(P && P[1]), gl = gScale(K && K[1]);
    const alerts = L.sw.alerts || [];
    // Space weather is the latest reading in the snapshot. If the clock is
    // set before it, say when it was measured instead of "in 2 h".
    const when = (x) => { if (!x) return '--'; const d = realNow() - Date.parse(x[0]); return d >= 0 ? ago(d) : `at ${utcStr(Date.parse(x[0]), false).slice(11)}`; };
    return `
      <h2 id="lp-sw-h">Space weather <span>${pv('live', 'NOAA SWPC')}</span></h2>
      <dl class="kvs">
        ${kv(`Solar protons ${term('pfu', '(pfu)')}`, `${P ? fmt(P[1], P[1] < 10 ? 2 : 0) : '--'} <small>${sl ? `S${sl} storm` : 'quiet'} · ${when(P)}</small>`, 'live', `GOES >=10 MeV, ${P ? utcStr(Date.parse(P[0]), false) : ''}`)}
        ${kv(`Geomagnetic ${term('kp', 'Kp')}`, `${K ? fmt(K[1], 2) : '--'} <small>${gl ? `G${gl} storm` : 'quiet'} · ${when(K)}</small>`, 'live', `Planetary K index, ${K ? utcStr(Date.parse(K[0]), false) : ''}`)}
        ${kv('Solar wind', `${W ? fmt(W[1]) : '--'} km/s <small>${when(W)}</small>`, 'live', 'Bulk speed at L1')}
        ${kv(`Field ${term('bz', 'Bz')}`, `${B ? fmt(B[1], 1) : '--'} nT <small>${when(B)}</small>`, 'live', 'IMF Bz (GSM) at L1')}
      </dl>
      ${alerts.length ? `<details class="alerts"><summary>${alerts.length} NOAA ${alerts.length === 1 ? 'message' : 'messages'} in the last days</summary><ul>${alerts.slice(0, 6).map((a) => `<li><time>${utcStr(Date.parse(a.issued), false)}</time> ${esc(a.headline)}</li>`).join('')}</ul></details>` : ''}
      <div class="model-box" data-whatif="${inp.whatIf ? 1 : 0}">
        <h3>Radiation model ${pv('model', MODEL_NOTE)}</h3>
        <p>${inp.whatIf ? `<b>What if:</b> ${esc(WHATIF[L.whatIf].label)} inputs, not live.` : 'Fed with the live values above.'} Proton flux sets the polar storm term, Kp moves its edge toward the equator.</p>
        <dl class="kvs">
          ${kv('Storm term', sev > 0 ? `severity ${fmt(sev, 2)}` : 'none <small>flux at or below 1 pfu</small>', 'model', MODEL_NOTE)}
          ${kv('Edge shift', `${fmt(shift, 1)}°`, 'model', 'One degree per Kp unit above 3')}
        </dl>
        <label class="whatif"><span>What if</span>
          <input type="range" min="0" max="${WHATIF.length - 1}" step="1" value="${L.whatIf}" data-live="whatif" aria-valuetext="${esc(WHATIF[L.whatIf].label)}">
          <output>${esc(WHATIF[L.whatIf].label)}</output></label>
      </div>`;
  }

  /* ---- rendering: drawer ---- */
  function renderDrawer() {
    const el = els.drawer;
    if (!L.ready) { el.innerHTML = ''; return; }
    if (L.sel < 0) {
      const picks = FEATURED.map((f) => L.objects.find((o) => o.norad === f.norad) && `<li><button type="button" class="pick" data-norad="${f.norad}"><b>${esc(L.objects.find((o) => o.norad === f.norad).name)}</b><span>${esc(f.why)}</span></button></li>`).filter(Boolean).join('');
      el.innerHTML = `<div class="drawer-empty">
        <h2>Pick a satellite</h2>
        <p>Click any point on the globe, or search by name or ${term('norad', 'NORAD ID')} (press <kbd>/</kbd>).</p>
        <ul class="picks">${picks}</ul>
      </div>`;
      return;
    }
    const o = L.objects[L.sel];
    const st = GROUP_STYLE[o.group];
    el.innerHTML = `
      <header class="dr-head">
        <div><p class="dr-kicker"><i style="background:${st.color}" aria-hidden="true"></i>${esc(st.label)}</p>
        <h2 id="dr-title">${esc(o.name)}</h2>
        <p class="dr-ids num">${term('norad', 'NORAD')} ${o.norad}${o.intl ? ` · ${esc(o.intl)}` : ''}</p></div>
        <button type="button" class="icon-btn" data-live="close" aria-label="Close details">×</button>
      </header>
      <div class="dr-status" id="dr-status"></div>
      <section class="dr-sec"><h3>Where it is now ${pv('model', 'SGP4 on live elements')}</h3><dl class="kvs" id="dr-pos"></dl></section>
      <section class="dr-sec"><h3>Its elements ${pv('live', 'CelesTrak')}</h3><dl class="kvs" id="dr-el"></dl></section>
      <section class="dr-sec"><h3>Radiation at its position ${pv('model', MODEL_NOTE)}</h3><dl class="kvs" id="dr-rad"></dl></section>
      <section class="dr-sec"><h3>Next passes over ground sites ${pv('model', 'SGP4, 10 degree mask')}</h3><div id="dr-pass"></div>
        <p class="mc-note">Public locations of commercial ground stations. The simulator uses them as its ground network; Vantage operates none of them.</p></section>
      <section class="dr-sec dr-onboard"><h3>Onboard computing ${pv('sim')}</h3>
        <p>Processor temperature, workloads and error counts of real satellites are not public, and Vantage has no access to them. Nothing here is shown for ${esc(o.name)}.</p>
        <div class="row2"><button type="button" class="btn" data-live="sandbox">Simulate a constellation</button>${app.hasReplay ? '<button type="button" class="btn" data-live="import">Import telemetry</button>' : ''}</div>
      </section>`;
    updateDrawerLive();
  }

  function updateDrawerLive() {
    if (L.sel < 0 || !els.drawer.querySelector('#dr-pos')) return;
    const d = L.selDetail;
    const o = L.objects[L.sel];
    const posEl = els.drawer.querySelector('#dr-pos');
    if (!d || d.error) {
      posEl.innerHTML = '<p class="mc-note">SGP4 cannot propagate these elements to this time (the object may have decayed).</p>';
      return;
    }
    const lit = d.shadow <= 0 ? 'Sunlit' : d.shadow >= 1 ? 'In eclipse' : `Penumbra, ${Math.round(d.shadow * 100)}% of the Sun hidden`;
    els.drawer.querySelector('#dr-status').innerHTML = d.stale
      ? `<div class="notice" data-tone="watch" role="status"><b>Old elements.</b> Epoch ${ago(d.age * 86400000)}; the position may be off by ${fmt(d.err)} km or more.</div>` : '';
    posEl.innerHTML = [
      kv('Latitude', `${fmt(Math.abs(d.lat), 2)}° ${d.lat >= 0 ? 'N' : 'S'}`, 'model'),
      kv('Longitude', `${fmt(Math.abs(d.lon), 2)}° ${d.lon >= 0 ? 'E' : 'W'}`, 'model'),
      kv('Altitude', `${fmt(d.alt, 0)} km`, 'model'),
      kv('Speed', `${fmt(d.speed, 2)} km/s`, 'model'),
      kv(`Sunlight ${term('eclipse', '(eclipse)')}`, lit, 'model', 'Conical shadow, real Sun position'),
      kv('Expected error', `±${fmt(d.err, 0)} km <small>estimate</small>`, 'model', ACCURACY.basis),
    ].join('');
    els.drawer.querySelector('#dr-el').innerHTML = [
      kv(term('epoch', 'Epoch'), `${utcStr(o.epochMs, false)} <small>${ago(d.age * 86400000)}</small>`, 'live'),
      kv('Inclination', `${fmt(o.inc, 2)}°`, 'live'),
      kv('Period', `${fmt(d.period, 1)} min`, 'live', 'From the mean motion'),
      kv('Eccentricity', fmt(o.ecc, 5), 'live'),
    ].join('');
    const r = d.rad;
    els.drawer.querySelector('#dr-rad').innerHTML = r ? [
      kv(term('flux', 'Flux index'), `${fmt(r.index, 1)} <small>${r.index < 2 ? 'quiet' : r.index < 10 ? 'raised' : 'high'}</small>`, 'model', MODEL_NOTE),
      kv(term('mlat', 'Magnetic latitude'), `${fmt(r.mlat, 1)}°`, 'model', 'Centred dipole, IGRF-13 pole'),
      kv(term('lshell', 'L-shell'), fmt(r.L, 2), 'model', 'Dipole field'),
      kv(`In the ${term('saa', 'SAA')}`, r.inSaa ? 'Yes' : 'No', 'model'),
    ].join('') : '<p class="mc-note">The radiation model covers low Earth orbit only; this object is above 2,000 km.</p>';
    const pe = els.drawer.querySelector('#dr-pass');
    if (!L.passes) pe.innerHTML = '<p class="mc-note">Computing passes for the next 24 hours</p>';
    else {
      const rows = SITES.map((s, j) => {
        const p = (L.passes.list[j] || [])[0];
        if (!p) return `<tr><th scope="row">${esc(s.name)}</th><td colspan="3">none in 24 h</td></tr>`;
        const now = nowMs();
        const inPass = p.aos <= now && (p.los == null || p.los > now);
        return `<tr${inPass ? ' data-now="1"' : ''}><th scope="row">${esc(s.name)}</th><td>${inPass ? 'now' : hhmm(p.aos)}</td><td>${fmt(p.maxEl, 0)}°</td><td>${p.durationSec ? `${Math.round(p.durationSec / 60)} min` : '--'}</td></tr>`;
      }).join('');
      pe.innerHTML = `<table class="passes"><thead><tr><th scope="col">Site</th><th scope="col">Rises (UTC)</th><th scope="col">Peak</th><th scope="col">Lasts</th></tr></thead><tbody>${rows}</tbody></table>`;
    }
  }

  /* ---- time controls ---- */
  function syncTime() {
    const t = nowMs();
    const live = L.clock.isLive();
    const off = t - realNow();
    els.timeLabel.textContent = live ? 'LIVE' : L.clock.paused ? 'PAUSED' : `${L.clock.rate}x`;
    els.timeWrap.dataset.live = live ? '1' : '0';
    // the real-time note: shown only while the view runs at real speed
    if (els.hint) {
      const want = live && L.ready && !L.error && !L.hintClosed;
      if (els.hint.hidden === want) els.hint.hidden = !want;
    }
    const d = new Date(t);
    els.timeClock.textContent = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`;
    els.timeOff.textContent = `${utcStr(t, false).slice(0, 10)} · ${live ? 'real time' : Math.abs(off) < 2000 ? 'now' : off > 0 ? `${span(off)} ahead` : `${span(-off)} behind`}`;
    for (const b of els.timeWrap.querySelectorAll('[data-rate]')) b.setAttribute('aria-pressed', String(!L.clock.paused && +b.dataset.rate === L.clock.rate));
    const pb = els.timeWrap.querySelector('[data-t="pause"]');
    pb.setAttribute('aria-label', L.clock.paused ? 'Resume' : 'Pause');
    pb.innerHTML = L.clock.paused
      ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2l10 6-10 6z"/></svg>'
      : '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="2" width="3.5" height="12"/><rect x="9.5" y="2" width="3.5" height="12"/></svg>';
  }

  /* ---- events ---- */
  els.panel.addEventListener('change', (e) => {
    const g = e.target.closest('[data-group]');
    if (g) {
      if (g.checked) L.groupsOn.add(g.dataset.group); else L.groupsOn.delete(g.dataset.group);
      if (g.checked && (g.dataset.group === 'starlink' || g.dataset.group === 'leo')) loadLeo();
      applyGroups();
      renderPanel();
      els.panel.querySelector(`[data-group="${g.dataset.group}"]`)?.focus();
    }
  });
  els.panel.addEventListener('input', (e) => {
    if (e.target.dataset.live === 'whatif') {
      L.whatIf = +e.target.value;
      applySpaceWeather();
      if (!L.layers.radiation && L.whatIf > 0) setLayer('radiation', true);
      updateDetail();
      const v = e.target.value;
      renderPanel();
      const s = els.panel.querySelector('[data-live="whatif"]');
      if (s) { s.value = v; s.focus(); }
      updateDrawerLive();
    }
  });
  function setLayer(k, on) {
    L.layers[k] = on;
    if (L.globe) L.globe.setLayer(k, on);
    const b = els.panel.querySelector(`[data-layer="${k}"]`);
    if (b) b.setAttribute('aria-checked', String(on));
  }
  els.panel.addEventListener('click', (e) => {
    const t = e.target.closest('[data-layer]');
    if (t) { setLayer(t.dataset.layer, t.getAttribute('aria-checked') !== 'true'); return; }
    if (e.target.closest('[data-live="load-leo"]')) loadLeo();
  });
  els.drawer.addEventListener('click', (e) => {
    const p = e.target.closest('[data-norad]');
    if (p) { selectNorad(+p.dataset.norad, { fly: true }); return; }
    if (e.target.closest('[data-live="close"]')) { select(-1); return; }
    if (e.target.closest('[data-live="sandbox"]')) { app.switchMode('sandbox'); return; }
    if (e.target.closest('[data-live="import"]')) { app.switchMode('replay'); }
  });
  els.state.addEventListener('click', (e) => { if (e.target.closest('[data-live="retry"]')) location.reload(); });
  els.timeWrap.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.t === 'pause') setClock({ paused: !L.clock.paused });
    else if (b.dataset.t === 'now') setClock({ ms: realNow(), rate: 1, paused: false });
    else if (b.dataset.rate) setClock({ rate: +b.dataset.rate, paused: false });
    else if (b.dataset.t === 'back') setClock({ ms: nowMs() - 3600000 });
    else if (b.dataset.t === 'fwd') setClock({ ms: nowMs() + 3600000 });
  });

  if (els.hint) {
    try { L.hintClosed = sessionStorage.getItem('vantage-sky-hint') === 'closed'; } catch (err) { L.hintClosed = false; }
    els.hint.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.rate) {
        setClock({ rate: +b.dataset.rate, paused: false });
        // the note goes away once time is sped up: keep focus on the control that now shows the rate
        const t = els.timeWrap.querySelector(`[data-rate="${b.dataset.rate}"]`);
        if (t) t.focus();
      } else if (b.dataset.hint === 'close') {
        L.hintClosed = true;
        try { sessionStorage.setItem('vantage-sky-hint', 'closed'); } catch (err) { /* private mode */ }
        syncTime();
        // focus goes to the speed control in the header, where the same option lives
        const t = els.timeWrap.querySelector('[data-rate="600"]');
        if (t) t.focus();
      }
    });
  }

  /* search */
  let results = [];
  let active = -1;
  function renderResults() {
    const box = els.results;
    if (!results.length) {
      const q = els.search.value.trim();
      box.hidden = !q;
      box.innerHTML = q ? `<li class="none">${L.ready ? `No satellite matches "${esc(q)}"${L.loaded.leo ? '' : '. Starlink and other LEO objects are still loading'}.` : 'The live snapshot is still loading.'}</li>` : '';
      return;
    }
    box.hidden = false;
    box.innerHTML = results.map((r, i) => `<li role="option" id="sr-${i}" aria-selected="${i === active}" data-idx="${r.o.idx}"><b>${esc(r.o.name)}</b><span class="num">${r.o.norad}</span><i>${esc(GROUP_STYLE[r.o.group].label)}</i></li>`).join('');
    els.search.setAttribute('aria-activedescendant', active >= 0 ? `sr-${active}` : '');
  }
  els.search.addEventListener('focus', () => { start(); if (L.ready && !L.loaded.leo) loadLeo(); });
  els.search.addEventListener('input', () => {
    results = searchObjects(L.objects, els.search.value, 10);
    active = results.length ? 0 : -1;
    els.search.setAttribute('aria-expanded', String(!!els.search.value.trim()));
    renderResults();
  });
  const choose = (idx) => {
    if (app.mode !== 'live') app.switchMode('live');
    select(idx, { fly: true });
    els.search.value = '';
    results = []; active = -1;
    renderResults();
    els.search.setAttribute('aria-expanded', 'false');
    els.search.blur();
  };
  els.search.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(results.length - 1, active + 1); renderResults(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); renderResults(); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); choose(results[active].o.idx); }
    else if (e.key === 'Escape') { els.search.value = ''; results = []; renderResults(); els.search.blur(); }
  });
  els.results.addEventListener('mousedown', (e) => { const li = e.target.closest('[data-idx]'); if (li) { e.preventDefault(); choose(+li.dataset.idx); } });

  /* ---- frame ---- */
  let lastUi = 0, lastDetail = 0;
  function frame(now) {
    if (!L.active || !L.ready) return;
    const t = nowMs();
    requestFrame();
    if (L.globe) {
      const sun = sunAt(t).dir;
      L.globe.update(t, gmstAt(t), sun, { sel: L.sel });
      L.globe.render();
    }
    if (now - lastDetail > 250) { lastDetail = now; updateDetail(); requestTrack(false); }
    if (now - lastUi > 500) {
      lastUi = now;
      syncTime();
      updateDrawerLive();
      if (L.passes && L.sel >= 0 && Math.abs(nowMs() - L.passes.fromMs) > 15 * 60000) requestPasses();
    }
  }

  function show(on) {
    L.active = on;
    els.globe.hidden = !on;
    if (on) { start(); if (L.globe) L.globe.resize(); syncTime(); }
  }

  return { start, show, frame, select, selectNorad, setClock, nowMs, get state() { return L; } };
}

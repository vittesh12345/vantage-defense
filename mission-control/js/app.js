/* Mission Control: wires the simulation engine to the globe and the panels.

   Three copies of the same world run in lockstep (see sim/compare.js): one
   operated by Vantage, two by conventional operations. The globe shows
   whichever one is selected; every injection goes into all three, so the
   comparison is always like for like. */

import { Comparison } from '../../sim/compare.js';
import { PRESETS, presetConfig, GUIDED } from '../../sim/scenarios.js';
import { FAULTS } from '../../sim/faults.js';
import { PRIORITIES } from '../../sim/decision.js';
import { approve } from '../../sim/vantage.js';
import { toRecord, IncidentStore } from '../../sim/incidents.js';
import { statsOf, mergeStats, posterior } from '../../sim/learning.js';
import { createGlobe } from './globe.js';
import {
  buildFleet, updateFleet, buildInspector, updateInspector, renderVantage, renderResults, renderLog, displayStatus,
} from './panels.js';
import { Director, ACTS } from './director.js';
import { tplus, utc, clock, esc, pct } from './format.js';
import { createLive } from './live/live.js';
import { createReplay } from './replay/replay.js';
import { pv, legendHtml } from './provenance.js';
import { installGlossary } from './glossary.js';
import { applyMotion, helpHtml, createTour, setMotion } from './help.js';
import { createWalkthrough } from './walkthrough.js';

applyMotion();

const DT = 5;
const MAX_STEPS_PER_FRAME = 48;
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

function strHash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36);
}

const app = {
  cmp: null,
  world: 'v',
  selected: 0,
  speed: 30,
  paused: false,
  hold: false,
  limitT: null,
  tab: 'sat',
  mode: 'guided',
  preset: 'guided',
  seed: GUIDED.seed,
  history: 'corpus',
  priorities: 'balanced',
  approval: 'auto',
  corpusPost: null,
  corpusStats: null,
  corpusN: 0,
  store: new IncidentStore(),
  lastResults: null,
  lastResultsMeta: null,
  projection: null,
  projectionProgress: 0,
  ui: { incidentId: null, decisionIdx: null, logFilter: 'all', sig: '' },
  globe: null,
  story: null,
};
window.__mc = app; // for the acceptance tests

/* ------------------------------------------------------------------ */
/* Incident history                                                     */
/* ------------------------------------------------------------------ */
async function loadHistory() {
  // a slow or stalled network must not hold the page: after 8 s, decide
  // from datasheets and say so
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 8000) : null;
  try {
    const r = await fetch('../data/reliability-posterior.json', { cache: 'no-cache', signal: ctl ? ctl.signal : undefined });
    if (!r.ok) throw new Error(r.status);
    const j = await r.json();
    app.corpusPost = j.posterior;
    app.corpusStats = j.stats;
    app.corpusN = j.records;
  } catch {
    app.corpusPost = null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function learnedFor(mode) {
  if (mode === 'off' || !app.corpusPost) return null;
  if (mode === 'corpus') return app.corpusPost;
  const local = app.store.all();
  if (!local.length || !app.corpusStats) return app.corpusPost;
  return posterior(mergeStats(app.corpusStats, statsOf(local)));
}

/* ------------------------------------------------------------------ */
/* World                                                                */
/* ------------------------------------------------------------------ */
function presetOf(key) { return PRESETS.find((p) => p.key === key) || PRESETS[0]; }

function buildWorld() {
  const real = app.orbitSeed && app.orbitSeed.orbits;
  const cfg = presetConfig(app.preset, {
    seed: app.seed, learned: learnedFor(app.history), priorities: app.priorities, approval: app.approval,
    ...(real ? { orbits: app.orbitSeed.orbits, epochMs: app.orbitSeed.epochMs } : {}),
  });
  app.cfg = cfg;
  app.cmp = new Comparison(cfg);
  app.lastResults = null;
  app.projection = null;
  app.ui.incidentId = null;
  app.ui.decisionIdx = null;
  app.ui.sig = '';
  app.cmp.v.on(onVantageEvent);
  const focus = presetOf(app.preset).focusSat;
  app.selected = focus ?? app.selected ?? 0;
  buildFleet($('fleet'), app.cmp.v.S, select);
  buildInspector($('pane-sat'));
  renderResults($('pane-results'), null, resultsMeta());
  updateAll(true);
}

function viewSim() { return app.cmp[app.world]; }

function onVantageEvent(ev, sim) {
  if (app.director.active) app.director.onEvent(ev);
  const S = sim.S;
  if (ev.type === 'incident:open' || ev.type === 'decision') {
    if (app.tab !== 'vantage') $('tab-vantage').dataset.alert = '1';
  }
  if (ev.type === 'decision') {
    const inc = S.incidents.find((i) => i.id === ev.data.incidentId);
    app.ui.incidentId = inc ? inc.id : app.ui.incidentId;
    app.ui.decisionIdx = null;
    if (inc && S.approval === 'operator' && !ev.data.noValid) {
      setPaused(true);
      showTab('vantage');
      banner(`Decision waiting for your approval on ${inc.satId}. The simulation is paused.`, 0);
    }
  }
  if (ev.type === 'incident:close') {
    const inc = S.incidents.find((i) => i.id === ev.data.id);
    if (inc && inc.state !== 'dismissed') {
      const episode = strHash(`${app.preset}|${app.seed}|${app.history}|${app.priorities}|${app.approval}|${JSON.stringify(S.userLog || [])}`);
      app.store.add(toRecord(inc, {
        source: 'mission-control', seed: app.seed, episode, scenario: presetOf(app.preset).label, recordedAt: new Date().toISOString(),
      }));
      historyNote(); // the count, and a notice if storage refused the record
    }
  }
}

/* ------------------------------------------------------------------ */
/* Controls                                                             */
/* ------------------------------------------------------------------ */
function select(idx) {
  app.selected = idx;
  app.selectN = (app.selectN || 0) + 1; // the walkthrough waits for a selection the visitor makes
  if ($('ly-follow').getAttribute('aria-pressed') === 'true') app.globe.follow(idx, 17);
  if (app.mode === 'sandbox' || !app.director.active) showTab('sat');
  $('inj-sat').value = String(idx);
  updateAll(true);
}

function showTab(name) {
  app.tab = name;
  for (const b of document.querySelectorAll('.mc-tabs button')) {
    const on = b.dataset.tab === name;
    b.setAttribute('aria-selected', String(on));
    if (on) b.dataset.alert = '0';
  }
  for (const p of ['sat', 'vantage', 'results', 'log']) $(`pane-${p}`).hidden = p !== name;
  app.ui.sig = '';
  updateAll(true);
}

function setSpeed(x, fromDirector = false) {
  app.speed = x;
  for (const b of document.querySelectorAll('.mc-speed button[data-speed]')) {
    b.setAttribute('aria-pressed', String(!fromDirector && +b.dataset.speed === x));
  }
}
function setPaused(p) {
  app.paused = p;
  const b = $('mc-play');
  b.setAttribute('aria-label', p ? 'Resume simulation' : 'Pause simulation');
  b.innerHTML = p
    ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2l10 6-10 6z"/></svg>'
    : '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="2" width="3.5" height="12"/><rect x="9.5" y="2" width="3.5" height="12"/></svg>';
}
function setHold(h) { app.hold = h; }

let bannerTimer = null;
function banner(text, ms = 6000) {
  const el = $('banner');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(bannerTimer);
  if (ms) bannerTimer = setTimeout(() => { el.hidden = true; }, ms);
}

function setMode(mode) {
  app.mode = mode;
  const chip = $('mc-mode');
  if (chip) chip.textContent = mode === 'guided' ? 'GUIDED' : 'SANDBOX';
  syncModeUi(mode);
  for (const b of document.querySelectorAll('.mc-speed button[data-speed]')) {
    b.disabled = mode === 'guided';
    b.title = mode === 'guided' ? 'The guided scenario sets its own pace' : '';
  }
}

/* ------------------------------------------------------------------ */
/* Modes: Live sky (real data, read-only), Guided scenario and Sandbox  */
/* (simulated), Replay (imported telemetry). One is always on screen.  */
/* ------------------------------------------------------------------ */
const MODE_STRIP = {
  live: () => `${pv('live')}<span><b>Live sky.</b> Real satellites from public orbital elements and real space weather. Read-only monitoring: Vantage is not connected to any satellite shown.</span>`,
  guided: () => `${pv('sim')}<span><b>Guided scenario.</b> A 60-second story on a simulated 24-satellite constellation. Every number comes from the simulation engine running in your browser.</span>`,
  sandbox: () => (app.orbitSeed
    ? `${pv('sim')}<span><b>Sandbox on real orbits.</b> The orbits of 24 real ${app.orbitSeed.label} satellites from public elements; everything on board is simulated. Vantage is not connected to them.</span>`
    : `${pv('sim')}<span><b>Sandbox.</b> A simulated constellation you can break: inject failures and watch Vantage respond. Same seed, same run.</span>`),
  replay: () => `${pv('imported')}<span><b>Replay.</b> Your imported telemetry, played through Vantage's detectors and decision engine. It stays in this browser.</span>`,
};

function syncModeUi(mode) {
  document.body.dataset.mode = mode;
  for (const b of document.querySelectorAll('.modebar [data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  $('mode-strip').innerHTML = MODE_STRIP[mode] ? MODE_STRIP[mode]() : '';
  const names = { live: 'Live sky', guided: 'Guided scenario', sandbox: 'Sandbox', replay: 'Replay' };
  document.title = `${names[mode]} · Mission Control · Vantage`;
  if (app.walk) queueMicrotask(() => app.walk.tick());
}

let simReady = null;
async function ensureSim() {
  if (!simReady) {
    simReady = (async () => {
      try {
        app.globe = createGlobe($('globe'), { onPick: (i) => select(i) });
      } catch (err) {
        /* No WebGL (switched off, or a locked-down machine). The simulation
           does not depend on the globe: say so, and run everything else. */
        console.warn('Globe unavailable:', err && err.message);
        app.globe = globeFallback($('globe'));
      }
      for (const el of document.querySelectorAll('.mc-left .sim-only, .mc-right .sim-only')) el.inert = true;
      await loadHistory();
      if (params.get('history') && ['corpus', 'off', 'corpus+local'].includes(params.get('history'))) app.history = params.get('history');
      syncScenarioForm();
      $('loading').hidden = true;
      for (const el of document.querySelectorAll('.mc-left .sim-only, .mc-right .sim-only')) el.inert = false;
    })();
  }
  return simReady;
}

async function switchMode(mode) {
  if (mode === app.mode && (mode === 'live' || app.cmp)) return;
  const from = app.mode;
  if (mode === 'live') {
    app.mode = 'live';
    syncModeUi('live');
    app.liveView.show(true);
    updateModeUrl('live');
    return;
  }
  app.liveView.show(false);
  if (mode === 'replay') {
    app.mode = 'replay';
    syncModeUi('replay');
    updateModeUrl('replay');
    if (app.replay) app.replay.show(true);
    return;
  }
  if (app.replay) app.replay.show(false);
  await ensureSim();
  if (mode === 'guided') {
    if (!(app.director.active && app.cmp)) startGuided();
    else { setMode('guided'); app.mode = 'guided'; }
  } else if (mode === 'sandbox') {
    if (app.director.active) endGuided('Sandbox: click any satellite, introduce a failure, change priorities or seed. Vantage responds from the live state.');
    else if (!app.cmp || from === 'guided') await loadScenario();
    else setMode('sandbox');
    app.walk.maybeOffer();
  }
  updateModeUrl(mode);
}

function updateModeUrl(mode) {
  const u = new URL(location.href);
  if (mode === 'guided') u.searchParams.delete('mode'); else u.searchParams.set('mode', mode);
  if (mode !== 'live') { u.searchParams.delete('norad'); u.searchParams.delete('rate'); }
  history.replaceState(null, '', u);
}

function endGuided(msg) {
  if (app.director.active) app.director.stop();
  setMode('sandbox');
  setHold(false);
  app.limitT = null;
  setSpeed(30);
  app.story.hidden = true;
  if (msg) banner(msg);
}

function startGuided() {
  app.preset = 'guided';
  app.seed = GUIDED.seed;
  app.priorities = 'balanced';
  app.approval = 'auto';
  syncScenarioForm();
  buildWorld();
  setMode('guided');
  setPaused(false);
  app.world = 'v';
  syncWorldButtons();
  app.story.hidden = false;
  app.director.start(app.cfg, GUIDED.focusSat);
}

/* Real orbits for the sandbox: the core part of the live snapshot, 24
   satellites of one constellation at the snapshot's fetch time (sky/seed.js).
   Cached per family, so reloading a scenario does not refetch. */
const orbitCache = new Map();
async function orbitSeedFor(family) {
  if (family === 'walker') return null;
  if (orbitCache.has(family)) return orbitCache.get(family);
  const [{ loadManifest, loadPart }, { orbitsFromObjects, SEED_FAMILIES }] = await Promise.all([import('../../sky/catalog.js'), import('../../sky/seed.js')]);
  const base = '../data/live';
  const m = await loadManifest(base);
  if (m.parts.core.status === 'missing') throw new Error('the snapshot has no orbital elements');
  const part = await loadPart(base, m.parts.core);
  const epochMs = Math.floor(Date.parse(m.parts.core.fetchedAt) / 60000) * 60000;
  const orbits = orbitsFromObjects(part.objects, family, epochMs);
  if (!orbits) throw new Error(`the snapshot does not hold three planes of eight ${SEED_FAMILIES[family].label} satellites`);
  const seed = { family, label: SEED_FAMILIES[family].label, epochMs, orbits };
  orbitCache.set(family, seed);
  return seed;
}

function orbitsNote() {
  const f = $('sc-orbits').value;
  const o = app.orbitSeed;
  $('sc-orbits-note').textContent = f === 'walker'
    ? 'A Walker 24/3/1 constellation, the same in every run.'
    : o && o.family === f
      ? `Orbits of 24 real ${o.label} satellites from public elements at ${utc(o.epochMs, 0).slice(0, 16)} UTC, then flown by the simulator. Only the orbits are real; everything on board is simulated.`
      : `Uses the orbits of 24 real ${f === 'iridium' ? 'Iridium' : 'OneWeb'} satellites from the live snapshot. Only the orbits are real; everything on board is simulated.`;
}

async function loadScenario() {
  const fam = $('sc-orbits').value;
  try {
    app.orbitSeed = await orbitSeedFor(fam);
  } catch (err) {
    app.orbitSeed = null;
    $('sc-orbits').value = 'walker';
    banner(`Real orbits are not available (${err.message || err}). Loaded the simulated constellation instead.`);
  }
  orbitsNote();
  app.preset = $('sc-preset').value;
  $('sc-desc').textContent = presetOf(app.preset).summary || '';
  app.seed = Math.max(1, Math.min(2147483647, Math.floor(+$('sc-seed').value || GUIDED.seed)));
  app.priorities = $('sc-prio').value;
  app.approval = $('sc-approval').value;
  app.history = $('sc-history').value;
  if (app.director.active) app.director.stop();
  buildWorld();
  setMode('sandbox');
  setPaused(false);
  setHold(false);
  app.limitT = null;
  setSpeed(30);
  app.story.hidden = true;
  banner(app.orbitSeed
    ? `${presetOf(app.preset).label}, seed ${app.seed}, on the orbits of 24 real ${app.orbitSeed.label} satellites. Same snapshot, seed and actions reproduce this run exactly.`
    : `${presetOf(app.preset).label}, seed ${app.seed}. Same seed and same actions reproduce this run exactly.`);
}

function syncScenarioForm() {
  $('sc-preset').value = app.preset;
  $('sc-seed').value = String(app.seed);
  $('sc-prio').value = app.priorities;
  $('sc-approval').value = app.approval;
  $('sc-history').value = app.history;
  $('sc-desc').textContent = presetOf($('sc-preset').value).summary || '';
  historyNote();
}

function historyNote() {
  const mode = $('sc-history').value;
  const local = app.store.all().length;
  let t;
  if (!app.corpusPost && mode !== 'off') t = 'Incident history could not be loaded; decisions use datasheets only.';
  else if (mode === 'off') t = 'Decisions use vendor datasheets only.';
  else if (mode === 'corpus') t = `Decisions use what ${app.corpusN} simulated incidents taught about each vendor's hardware.`;
  else t = `Decisions use ${app.corpusN} simulated incidents plus ${local} recorded in this browser.`;
  if (!app.store.persistent) {
    const n = app.store.unsaved.size;
    t += app.store.failure === 'full'
      ? ` Site storage in this browser is full, so ${n} ${n === 1 ? 'incident' : 'incidents'} recorded here ${n === 1 ? 'is' : 'are'} kept for this visit only. Each new incident tries to save ${n === 1 ? 'it' : 'them'} again.`
      : ' This browser blocks site storage, so incidents recorded here last for this visit only.';
  }
  $('sc-note').innerHTML = `${esc(t)} <a href="../reliability/" style="color:var(--fg)">How it learns</a>.`;
}

function syncWorldButtons() {
  for (const b of document.querySelectorAll('.mc-worlds button')) b.setAttribute('aria-pressed', String(b.dataset.world === app.world));
}

function resultsMeta() {
  const until = Math.max(GUIDED.horizonSec, (app.cmp ? app.cmp.t : 0) + 1800);
  return { untilLabel: tplus(until), title: presetOf(app.preset).label };
}

/* Starts the with/without comparison. There is one job at a time, owned by
   app.projection and stepped by the frame loop: starting a new one (from
   the Results tab or the guided story) drops the one in progress, so an
   older job can never write over newer results. */
function startProjection() {
  const cmp = app.cmp;
  const meta = resultsMeta();
  const until = Math.max(GUIDED.horizonSec, cmp.t + (app.mode === 'guided' ? 0 : 1800));
  const it = cmp.project(until, 40);
  app.projectionProgress = 0;
  app.lastResults = null;
  $('pane-results').innerHTML = `<div class="res-wrap"><p class="res-head">Simulating ${tplus(cmp.t)} to ${tplus(until)} three ways: with Vantage, riding the event out, and powering unhardened payloads off.</p><div class="progress"><b id="proj-bar"></b></div></div>`;
  const job = {
    step() {
      const t0 = performance.now();
      let r;
      do {
        r = it.next();
        if (r.done) break;
        app.projectionProgress = r.value.progress;
      } while (performance.now() - t0 < 14);
      if (r.done) {
        app.lastResults = r.value;
        app.lastResultsMeta = meta;
        renderResults($('pane-results'), r.value, meta);
        if (app.tab !== 'results') $('tab-results').dataset.alert = '1';
        return true;
      }
      const bar = $('proj-bar');
      if (bar) bar.style.width = `${(app.projectionProgress * 100).toFixed(0)}%`;
      return false;
    },
  };
  app.projection = job;
  return job;
}

/* ------------------------------------------------------------------ */
/* Story overlay                                                        */
/* ------------------------------------------------------------------ */
function makeStory() {
  const box = $('story');
  let actSig = '';
  const steps = $('story-steps');
  steps.innerHTML = ACTS.map((a) => `<span>${esc(a)}</span>`).join('');
  return {
    get hidden() { return box.hidden; },
    set hidden(h) { box.hidden = h; },
    set({ act, title, text, facts, chain, progress, paused, actions }) {
      $('story-act').textContent = `Act ${act + 1} of 6 · ${ACTS[act]}`;
      $('story-clock').textContent = `${tplus(app.cmp.v.S.t)} · ${app.hold ? 'held' : `${Math.round(app.speed)}x`}`;
      $('story-title').textContent = title;
      // rewrite only on change, so a glossary term under the pointer survives
      if (box.dataset.text !== text) { $('story-text').innerHTML = text; box.dataset.text = text; }
      box.dataset.paused = paused ? '1' : '0';
      $('story-facts').innerHTML = (facts || []).map(([k, v]) => `<span>${esc(k)} <b>${esc(v)}</b></span>`).join('');
      const ch = $('story-chain');
      ch.hidden = !chain;
      if (chain) ch.innerHTML = chain.map(([k, v, on]) => `<div data-on="${on}"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');
      const bars = $('story-bar').querySelectorAll('i b');
      bars.forEach((b, i) => { b.style.width = i < act ? '100%' : i === act ? `${Math.round(progress * 100)}%` : '0%'; });
      steps.querySelectorAll('span').forEach((s, i) => { s.dataset.on = i === act ? '1' : '0'; });
      const sig = `${act}|${(actions || []).map((a) => a[0]).join()}`;
      if (sig !== actSig) {
        actSig = sig;
        const base = [['skip', act < 5 ? 'Skip to results' : null], ['exit', 'Exit to sandbox']].filter((a) => a[1]);
        const list = actions && actions.length ? actions : base;
        $('story-actions').innerHTML = list.map(([k, l], i) => `<button type="button" class="btn${i === 0 && actions && actions.length ? ' btn-primary' : ''}" data-story="${k}">${esc(l)}</button>`).join('');
      }
    },
  };
}

function storyAction(k) {
  if (k === 'exit' || k === 'sandbox') {
    endGuided('Sandbox: click any satellite, introduce a failure, change priorities or seed. Vantage responds from the live state.');
    showTab('sat');
  } else if (k === 'try') {
    endGuided();
    updateModeUrl('sandbox');
    app.walk.startNow();
  } else if (k === 'replay') {
    startGuided();
  } else if (k === 'reliability') {
    location.href = '../reliability/';
  } else if (k === 'skip') {
    // run the same world forward to the end of the incident, then compare
    const d = app.director;
    const S = app.cmp.v.S;
    const until = Math.max(S.t, d.tl.close);
    while (app.cmp.t < until) app.cmp.step();
    d.notes.closed = d.notes.closed ?? S.t;
    d.pending = null; // acts the fast-forward queued are already past
    d.enter(5);
  }
}

/* ------------------------------------------------------------------ */
/* Rendering                                                            */
/* ------------------------------------------------------------------ */
function vantageSig(S) {
  return `${app.world}|${app.ui.incidentId}|${app.ui.decisionIdx}|` + S.incidents.map((i) => `${i.id}${i.state}${i.decisions.length}${i.closedAt ?? ''}${i.reevaluations || 0}`).join(',');
}

function updateAll(force = false) {
  if (!app.cmp) return;
  const sim = viewSim();
  const S = sim.S;
  const status = displayStatus(S);
  $('mc-tplus').textContent = tplus(S.t);
  $('mc-utc').textContent = utc(S.epochMs, S.t);
  updateFleet($('fleet'), S, status, app.selected);
  const cnt = { nominal: 0, watch: 0, fault: 0 };
  status.forEach((s) => { cnt[s] = (cnt[s] || 0) + 1; });
  $('fleet-sum').textContent = `${cnt.nominal} ok · ${cnt.watch} watch · ${cnt.fault} fault`;
  if (app.tab === 'sat') updateInspector($('pane-sat'), sim, app.selected, S.events);
  if (app.tab === 'vantage') {
    const sig = vantageSig(S);
    if (force || sig !== app.ui.sig) {
      app.ui.sig = sig;
      const pane = $('pane-vantage');
      const top = pane.scrollTop;
      renderVantage(pane, sim, app.ui);
      pane.scrollTop = top;
    }
  }
  if (app.tab === 'log') renderLog($('log'), S.events, S, app.ui.logFilter);
}

function globeView() {
  const S = viewSim().S;
  const status = displayStatus(S);
  const labels = [];
  labels.push({ idx: app.selected, text: S.sats[app.selected].id, cls: status[app.selected] === 'nominal' ? '' : status[app.selected] });
  for (const inc of S.incidents) {
    if (['confirming', 'deciding', 'awaiting-approval', 'acting', 'escalated'].includes(inc.state) && inc.sat !== app.selected) {
      labels.push({ idx: inc.sat, text: `${inc.satId} ${inc.title.toLowerCase()}`, cls: 'fault' });
    }
  }
  for (const tr of S.transfers) {
    if ((tr.state === 'active' || tr.state === 'stalled') && tr.to !== app.selected && !labels.some((l) => l.idx === tr.to)) {
      labels.push({ idx: tr.to, text: `${S.sats[tr.to].id} receiving ${tr.wid}`, cls: '' });
    }
  }
  return { selected: app.selected, status, labels: labels.slice(0, 5), showExposure: true, exposureMin: 5, focus: new Set([app.selected]) };
}

/* ------------------------------------------------------------------ */
/* Main loop                                                            */
/* ------------------------------------------------------------------ */
let acc = 0;
let lastFrame = performance.now();
let lastUi = 0;
function frame(now) {
  const dtWall = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  if (app.mode === 'live' || app.mode === 'replay') {
    if (app.mode === 'live') app.liveView.frame(now);
    else if (app.replay) app.replay.frame(now);
    requestAnimationFrame(frame);
    return;
  }
  if (app.cmp && !app.paused) {
    if (app.director.active) app.director.tick(dtWall);
    if (!app.hold) {
      acc += dtWall * app.speed;
      let n = 0;
      while (acc >= DT && n < MAX_STEPS_PER_FRAME) {
        if (app.limitT != null && app.cmp.t + DT > app.limitT + 1e-9) { acc = 0; break; }
        app.cmp.step();
        acc -= DT;
        n += 1;
        // a decision waiting for approval paused the run: stop right here
        if (app.paused) { acc = 0; break; }
      }
      if (n >= MAX_STEPS_PER_FRAME) acc = 0;
    } else acc = 0;
  }
  if (app.projection) {
    if (app.projection.step()) app.projection = null;
  }
  if (app.cmp) {
    app.globe.update(viewSim().S, globeView());
    app.globe.render();
    if (now - lastUi > 220) { lastUi = now; updateAll(); app.walk.tick(); }
  }
  requestAnimationFrame(frame);
}

/* ------------------------------------------------------------------ */
/* Boot                                                                 */
/* ------------------------------------------------------------------ */
function fillForms() {
  $('inj-type').innerHTML = Object.entries(FAULTS).map(([k, f]) => `<option value="${k}">${esc(f.label)}</option>`).join('');
  $('inj-type').value = 'heatpipe';
  orbitsNote();
  const satOpts = Array.from({ length: 24 }, (_, i) => `<option value="${i}">SAT-${String(i + 1).padStart(2, '0')}</option>`).join('');
  $('inj-sat').innerHTML = satOpts;
  $('sc-preset').innerHTML = PRESETS.map((p) => `<option value="${p.key}">${esc(p.label)}</option>`).join('');
  $('sc-prio').innerHTML = Object.entries(PRIORITIES).map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`).join('');
  const injDesc = () => {
    const f = FAULTS[$('inj-type').value];
    $('inj-desc').textContent = f.desc;
    $('inj-sat').disabled = f.scope === 'global';
  };
  $('inj-type').addEventListener('change', injDesc);
  injDesc();
}

function wire() {
  $('mc-play').addEventListener('click', () => setPaused(!app.paused));
  for (const b of document.querySelectorAll('.mc-speed button[data-speed]')) {
    b.addEventListener('click', () => { setSpeed(+b.dataset.speed); if (app.paused) setPaused(false); });
  }
  document.addEventListener('keydown', (e) => {
    const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName) || document.activeElement.isContentEditable;
    if ((e.key === '/' && !typing) || (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey))) {
      e.preventDefault();
      $('sky-search').focus();
      return;
    }
    if (e.code === 'Space' && !typing && !/BUTTON|A/.test(document.activeElement.tagName)) {
      e.preventDefault();
      if (app.mode === 'live') app.liveView.setClock({ paused: !app.live.clock.paused });
      else if (app.mode === 'replay') app.replay.togglePlay();
      else setPaused(!app.paused);
    }
    if (e.key === 'Escape' && app.mode === 'live' && !typing && app.live.sel >= 0 && !document.querySelector('dialog[open]')) app.liveView.select(-1);
    if (typing || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('dialog[open]')) return;
    if (e.key === '?') { e.preventDefault(); openHelp(); }
    const m = { 1: 'live', 2: 'guided', 3: 'sandbox', 4: 'replay' }[e.key];
    if (m) { e.preventDefault(); switchMode(m); }
  });
  for (const b of document.querySelectorAll('.modebar [data-mode]')) b.addEventListener('click', () => switchMode(b.dataset.mode));
  $('btn-legend').addEventListener('click', openHelp);
  $('help-body').addEventListener('change', (e) => { if (e.target.id === 'help-motion') setMotion(e.target.checked); });
  $('help-body').addEventListener('click', async (e) => {
    if (e.target.id === 'help-tour') { $('legend-dlg').close(); app.tour.start(); }
    if (e.target.id === 'help-walk') {
      $('legend-dlg').close();
      if (app.mode !== 'sandbox') { app.walkOfferHeld = true; await switchMode('sandbox'); app.walkOfferHeld = false; }
      app.walk.start();
    }
  });
  for (const b of document.querySelectorAll('.mc-tabs button')) b.addEventListener('click', () => showTab(b.dataset.tab));
  for (const b of document.querySelectorAll('.mc-worlds button')) {
    b.addEventListener('click', () => { app.world = b.dataset.world; syncWorldButtons(); app.ui.sig = ''; updateAll(true); });
  }
  $('ly-rad').addEventListener('click', (e) => { const on = e.currentTarget.getAttribute('aria-pressed') !== 'true'; e.currentTarget.setAttribute('aria-pressed', String(on)); app.globe.setRadiation(on); });
  $('ly-links').addEventListener('click', (e) => { const on = e.currentTarget.getAttribute('aria-pressed') !== 'true'; e.currentTarget.setAttribute('aria-pressed', String(on)); app.globe.setLinks(on); });
  $('ly-follow').addEventListener('click', (e) => {
    const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
    e.currentTarget.setAttribute('aria-pressed', String(on));
    if (on) app.globe.follow(app.selected, 17); else app.globe.stopFollow();
  });

  $('inj-go').addEventListener('click', () => {
    const type = $('inj-type').value;
    const f = FAULTS[type];
    const sat = f.scope === 'global' ? null : +$('inj-sat').value;
    if (app.director.active) endGuided();
    app.cmp.inject(type, sat, { ...(f.params || {}) });
    const where = sat == null ? 'fleet-wide' : `on SAT-${String(sat + 1).padStart(2, '0')}`;
    $('inj-flash').textContent = `${f.label} ${where} at ${tplus(app.cmp.t)}. Vantage was not told; it has to notice.`;
    if (sat != null) select(sat);
    if (app.paused) setPaused(false);
  });

  $('sc-orbits').addEventListener('change', orbitsNote);
  $('sc-preset').addEventListener('change', () => { $('sc-desc').textContent = presetOf($('sc-preset').value).summary || ''; });
  $('sc-load').addEventListener('click', loadScenario);
  $('sc-guided').addEventListener('click', startGuided);
  $('sc-prio').addEventListener('change', () => { app.priorities = $('sc-prio').value; app.cmp.v.setPriorities(app.priorities); banner(`Priorities: ${PRIORITIES[app.priorities].label}. Applies to the next decision.`); });
  $('sc-approval').addEventListener('change', () => { app.approval = $('sc-approval').value; app.cmp.v.setApproval(app.approval); banner(app.approval === 'operator' ? 'Operator approval: decisions will pause the simulation and wait for you.' : 'Autonomous: Vantage executes its recommendation.'); });
  $('sc-history').addEventListener('change', () => { app.history = $('sc-history').value; app.cmp.v.setLearned(learnedFor(app.history), app.history); historyNote(); banner('Incident history changed. Applies from the next decision.'); });

  $('story-actions').addEventListener('click', (e) => { const b = e.target.closest('[data-story]'); if (b) storyAction(b.dataset.story); });

  $('pane-vantage').addEventListener('click', (e) => {
    const inc = e.target.closest('[data-inc]');
    if (inc) { app.ui.incidentId = +inc.dataset.inc; app.ui.decisionIdx = null; app.ui.sig = ''; updateAll(true); return; }
    const dec = e.target.closest('[data-dec]');
    if (dec) { app.ui.decisionIdx = +dec.dataset.dec; app.ui.sig = ''; updateAll(true); return; }
    const ap = e.target.closest('[data-approve]');
    if (ap) {
      const S = app.cmp.v.S;
      const inc = S.incidents.find((i) => i.id === app.ui.incidentId);
      const ok = approve(S, app.cmp.v.ctx, app.ui.incidentId, +ap.dataset.approve);
      if (!ok) return;
      app.ui.decisionIdx = null; app.ui.sig = '';
      if (ok === 'replanned') {
        setPaused(true);
        banner('The constellation changed after that plan was made, so Vantage planned again from the current state. Review the new decision and approve it.', 0);
      } else {
        // another incident may be waiting for its own approval: stay paused
        // on it rather than running past it
        const next = S.incidents.find((i) => i.state === 'awaiting-approval');
        if (next) {
          app.ui.incidentId = next.id;
          setPaused(true);
          banner(`${ok === 'escalated' ? `Planned again: no valid action was left for ${inc.satId}, so it is in safe mode and escalated to the operator. ` : ''}Decision waiting for your approval on ${next.satId}. The simulation is paused.`, 0);
        } else if (ok === 'escalated') {
          setPaused(false);
          banner(`The constellation changed after that plan was made. Planning again found no valid action for ${inc.satId}, so it is in safe mode and escalated to the operator.`, 9000);
        } else { setPaused(false); $('banner').hidden = true; }
      }
      updateAll(true);
    }
  });
  $('pane-results').addEventListener('click', (e) => {
    if (e.target.closest('[data-act="project"]')) startProjection();
  });
  $('log-filter').addEventListener('click', (e) => {
    const b = e.target.closest('[data-f]');
    if (!b) return;
    app.ui.logFilter = b.dataset.f;
    for (const x of $('log-filter').querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
    updateAll(true);
  });
}

function globeFallback(el) {
  el.innerHTML = '<p class="globe-off">The 3D view needs WebGL, which this browser has switched off. The simulation is still running: every panel, chart and result on this page is live. Pick satellites from the fleet list.</p>';
  el.parentElement.dataset.noglobe = '1';
  const noop = () => {};
  return { update: noop, render: noop, follow: noop, stopFollow: noop, setRadiation: noop, setLinks: noop, userDragged: false, canvas: null };
}

function openHelp() {
  $('legend-body').innerHTML = legendHtml();
  $('help-body').innerHTML = helpHtml();
  installGlossary($('legend-dlg'));
  $('legend-dlg').showModal();
}

async function boot() {
  fillForms();
  // the tour holds the guided story while it talks, and lets it go after
  let heldByTour = false;
  app.tour = createTour({
    getMode: () => app.mode || 'guided',
    onStart: () => {
      if (app.walk && app.walk.open) app.walk.end(null);
      if (app.mode !== 'live' && !app.paused) { heldByTour = true; setPaused(true); }
    },
    onEnd: () => { if (heldByTour) { heldByTour = false; setPaused(false); } },
  });
  app.story = makeStory();
  // a fresh, quiet constellation for the hands-on walkthrough
  app.walk = createWalkthrough(app, {
    loadFresh: async () => { $('sc-preset').value = 'quiet'; await loadScenario(); },
    startTab: (t) => showTab(t),
  });
  app.director = new Director(app);
  Object.assign(app, { select, showTab, setSpeed, setHold, startProjection, switchMode });
  app.liveView = createLive(app, {
    globe: $('sky'), state: $('sky-state'), panel: $('live-panel'), drawer: $('live-drawer'), legend: $('sky-legend'), hint: $('sky-hint'),
    search: $('sky-search'), results: $('sky-results'),
    timeWrap: $('live-time'), timeLabel: $('lt-label'), timeClock: $('lt-clock'), timeOff: $('lt-off'),
  });
  app.replay = createReplay(app, {
    panel: $('replay-panel'), main: $('replay-main'), drawer: $('replay-drawer'), time: $('replay-time'), dialog: $('import-dlg'),
  });
  installGlossary(document);
  wire();
  requestAnimationFrame(frame);
  const preset = params.get('preset');
  const seed = +params.get('seed');
  const mode = params.get('mode');
  if (mode === 'live' || mode === 'replay') {
    app.mode = null;
    await switchMode(mode);
    app.tour.maybeAutoStart();
    return;
  }
  await ensureSim();
  const walk = params.get('walk') === '1';
  if (mode === 'sandbox' || walk || (preset && preset !== 'guided') || params.has('sandbox')) {
    if (preset && PRESETS.some((p) => p.key === preset)) $('sc-preset').value = preset;
    if (seed > 0) $('sc-seed').value = String(Math.floor(seed));
    if (['iridium', 'oneweb'].includes(params.get('orbits'))) $('sc-orbits').value = params.get('orbits');
    await loadScenario();
    if (walk) updateModeUrl('sandbox');
    app.tour.maybeAutoStart();
    // the tour comes first on a first visit; the hands-on offer waits for the next sandbox visit
    if (walk || !app.tour.open) app.walk.maybeOffer();
    return;
  }
  startGuided();
  app.tour.maybeAutoStart();
}

boot();

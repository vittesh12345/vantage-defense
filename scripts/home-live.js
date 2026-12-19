/* Homepage: the live constellation panel and the reliability rail.

   The panel runs the real simulator (sim/engine.js) on the guided scenario,
   in this page, at thirty times real speed: tiles, readouts and log lines
   are engine state and engine events, never canned. The rail numbers are
   read from data/reliability-posterior.json, which tools/build-corpus.mjs
   wrote from simulated incidents.

   Costs nothing until it is needed: the engine is imported only when the
   panel comes within reach of the viewport, and it stops stepping whenever
   the panel is off screen or the tab is hidden. */
import { PROFILES } from '../sim/hardware.js';

const $ = (id) => document.getElementById(id);
const SPEED = 30;          // simulated seconds per real second
const MAX_STEPS = 12;      // per frame, so a slow frame never snowballs
const LOG_LINES = 6;

const postP = fetch('data/reliability-posterior.json', { cache: 'no-cache' })
  .then((r) => (r.ok ? r.json() : null))
  .catch(() => null);

/* --- reliability rail --------------------------------------------------- */
postP.then((post) => {
  if (!post || !post.posterior) return;
  const A = post.posterior.vendors.A;
  const B = post.posterior.vendors.B;
  const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
  set('rec-seu', `${A.seuScale.toFixed(2)}x`);
  set('rec-spare', `${Math.round(B.backupPStart * 100)}%`);
  set('rec-spare-ds', `${Math.round(PROFILES.B.datasheet.backup.pStart * 100)}% on its datasheet`);
  set('rec-n', String(post.records));
});

/* --- live constellation --------------------------------------------------- */
const frame = $('live-frame');
if (frame && 'IntersectionObserver' in window) {
  const state = { visible: false, started: false };
  new IntersectionObserver((entries) => {
    for (const e of entries) {
      state.visible = e.isIntersecting;
      if (state.visible && !state.started) { state.started = true; start(state); }
    }
  }, { rootMargin: '240px 0px' }).observe(frame);
}

async function start(state) {
  let mods;
  try {
    mods = await Promise.all([
      import('../sim/engine.js'),
      import('../sim/scenarios.js'),
      import('../sim/environment.js'),
      import('../mission-control/js/panels.js'),
      import('../mission-control/js/format.js'),
      postP,
    ]);
  } catch (err) {
    $('live-wx').textContent = 'The simulator could not load in this browser';
    return;
  }
  const [{ Simulation }, { presetConfig }, { speProfile }, { describeEvent, displayStatus, tileText }, F, post] = mods;
  const cfg = presetConfig('guided', { learned: post && post.posterior ? post.posterior : null });
  const sim = new Simulation(cfg);
  const S = sim.S;
  $('live-seed').textContent = String(cfg.seed);

  /* fleet tiles, one row per orbital plane */
  const fleet = $('live-fleet');
  let selected = cfg.focusSat ?? 0;
  const planes = [...new Set(S.sats.map((s) => s.plane))];
  fleet.innerHTML = planes.map((p) => `<span class="plane">Plane ${p + 1}</span>` + S.sats.filter((s) => s.plane === p)
    .map((s) => `<button type="button" class="lt" data-i="${s.idx}" aria-pressed="false" aria-label="${s.id}"><span class="n"><span>${s.id.slice(4)}</span><i>${s.vendor}</i></span><span class="v"></span></button>`).join('')).join('');
  fleet.insertAdjacentHTML('beforeend', '<div class="live-stats" id="live-stats"></div>');
  const tiles = [...fleet.querySelectorAll('.lt')];
  const OPEN = new Set(['confirming', 'deciding', 'awaiting-approval', 'acting', 'escalated']);
  fleet.addEventListener('click', (e) => {
    const b = e.target.closest('.lt');
    if (!b) return;
    selected = +b.dataset.i;
    render();
  });

  /* engine log: what Vantage and the hardware did, newest first */
  const log = [];
  sim.on((ev) => {
    if (ev.type === 'compute:sdc-caught') return;
    const d = describeEvent(ev, S);
    if (!d) return;
    log.unshift({ t: ev.t, tone: d.tone, text: d.text });
    if (log.length > LOG_LINES) log.length = LOG_LINES;
  });

  const sat$ = $('live-sat');
  sat$.innerHTML = `<div class="top"><h3 data-f="id"></h3><span class="chip" data-f="chip"></span></div>
    <div class="arch" data-f="arch"></div><p class="note" data-f="note"></p>
    <div class="live-kv" data-f="kv"></div>`;
  const q = (f) => sat$.querySelector(`[data-f="${f}"]`);
  const CHIP = { nominal: 'chip-nominal', watch: 'chip-watch', fault: 'chip-threat' };
  const VLEVEL = ['none', 'abft', 'dmr', 'tmr'];

  function render() {
    const status = displayStatus(S);
    $('live-clock').textContent = F.tplus(S.t);
    const spe = speProfile(S.sw, S.t);
    const wx = $('live-wx');
    const wxText = spe > 0.02 ? 'Solar particle event under way' : 'Space weather quiet';
    if (wx.textContent !== wxText) { wx.textContent = wxText; wx.dataset.tone = spe > 0.02 ? 'watch' : ''; }

    for (const b of tiles) {
      const sat = S.sats[+b.dataset.i];
      const st = sat.mode === 'off' ? 'off' : status[sat.idx];
      if (b.dataset.st !== st) b.dataset.st = st;
      const pressed = String(sat.idx === selected);
      if (b.getAttribute('aria-pressed') !== pressed) b.setAttribute('aria-pressed', pressed);
      const v = b.querySelector('.v');
      const txt = tileText(sat);
      if (v.textContent !== txt) v.textContent = txt;
    }

    /* fleet summary, straight from engine state */
    let running = 0, raised = 0;
    for (const w of S.wls) { if (w.state === 'run') running++; if (w.verif === 'dmr' || w.verif === 'tmr') raised++; }
    const open = S.incidents.filter((i) => OPEN.has(i.state)).length;
    const moving = S.transfers.filter((t) => t.state === 'active' || t.state === 'stalled').length;
    const lit = S.sats.filter((x) => x.sunlit).length;
    const minSoc = Math.min(...S.sats.map((x) => x.tm.soc));
    $('live-stats').innerHTML = [
      ['Workloads running', `${running} of ${S.wls.length}`],
      ['Duplicated or voted', String(raised)],
      ['Open incidents', String(open)],
      ['Transfers in flight', String(moving)],
      ['In sunlight', `${lit} of ${S.sats.length}`],
      ['Lowest battery', F.pct(minSoc)],
    ].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join('');

    const sat = S.sats[selected];
    const P = PROFILES[sat.vendor];
    const st = status[selected];
    q('id').textContent = sat.id;
    const chip = q('chip');
    chip.className = `chip ${CHIP[st] || ''}`;
    chip.textContent = sat.mode === 'off' ? (sat.offReason === 'safe' ? 'Safe mode' : sat.offReason === 'shed' ? 'Load shed' : 'Payload off') : st;
    q('arch').textContent = `Vendor ${sat.vendor} · ${P.arch} · plane ${sat.plane + 1}`;
    q('note').textContent = sat.note || 'All channels inside limits.';
    let verif = 'none';
    for (const w of S.wls) if (w.host === selected && w.state === 'run' && VLEVEL.indexOf(w.verif) > VLEVEL.indexOf(verif)) verif = w.verif;
    const tm = sat.tm;
    const kv = [
      ['Junction', F.degC(tm.Tj)],
      ['Proc. power', F.watts(tm.pProc)],
      ['Utilization', F.pct(tm.util)],
      ['Flux index', tm.flux.toFixed(1)],
      ['Verification', F.VERIF_LABEL[verif]],
      ['Battery', F.pct(tm.soc)],
      ['Processor', F.MODE_LABEL[sat.mode] || sat.mode],
      ['Light', sat.sunlit ? 'Sunlit' : 'Eclipse'],
      ['Health', F.pct(sat.health, 2)],
    ];
    q('kv').innerHTML = kv.map(([k, v]) => `<div><span>${k}</span><b>${F.esc(v)}</b></div>`).join('');

    $('live-log').innerHTML = log.length
      ? log.map((l) => `<li data-tone="${l.tone || ''}"><time>${F.tplus(l.t)}</time><span>${F.esc(l.text)}</span></li>`).join('')
      : '<li><time>--</time><span>Nothing to report yet.</span></li>';
  }

  /* stepping: real time times SPEED, in the engine's fixed 5 s steps */
  let last = null, acc = 0, lastUi = 0;
  const dt = S.dt || 5;
  const frameFn = (now) => {
    requestAnimationFrame(frameFn);
    if (!state.visible || document.hidden) { last = null; return; }
    if (last === null) { last = now; return; }
    acc += Math.min(0.5, (now - last) / 1000) * SPEED;
    last = now;
    let n = 0;
    while (acc >= dt && n < MAX_STEPS) { sim.step(); acc -= dt; n++; }
    if (n === MAX_STEPS) acc = 0;
    if (now - lastUi > 200) { lastUi = now; render(); }
  };
  render();
  requestAnimationFrame(frameFn);
}

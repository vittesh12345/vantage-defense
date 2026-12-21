/* Hands-on walkthrough of the sandbox.

   The tour (help.js) points at parts of the screen. This one has the visitor
   do the thing: pick a satellite, take charge of decisions, break it, wait
   for Vantage to notice, make the call, and compare the outcome. Each step
   moves on only when the simulation itself shows it happened (a selection,
   the Decisions setting, an injection in the engine's user log, an incident
   opened by the detectors, an approval, a finished comparison), never on a
   timer. Nothing here drives the engine: the visitor's own clicks do.

   It never blocks the page: a card beside the part it talks about, with
   "Skip this step" and "End". It starts from the sandbox's first-visit offer,
   the end of the guided story, Help, or ?walk=1. */

import { FAULTS } from '../../sim/faults.js';
import { ACTIONS } from '../../sim/decision.js';
import { tplus, esc, mins, degC, pct } from './format.js';
import { displayStatus } from './panels.js';
import { LIMITS } from '../../sim/hardware.js';

const KEY = 'vantage-walk';
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage off: this visit only */ } },
};

const OPEN_STATES = ['confirming', 'deciding', 'awaiting-approval', 'acting', 'escalated'];
const STATE_WORDS = {
  confirming: 'confirming: waiting for the readings to persist',
  deciding: 'deciding',
  'awaiting-approval': 'waiting for your approval',
  acting: 'acting on the decision',
  escalated: 'escalated to the operator',
  resolved: 'resolved',
  failed: 'closed: the recovery did not hold',
  unresolved: 'closed without a resolution',
  dismissed: 'dismissed: the readings settled back, so Vantage did not act. The failure is still there; keep watching',
};
const STATUS_WORDS = { nominal: 'nominal (green)', watch: 'watch (yellow)', fault: 'fault (red)' };

export function createWalkthrough(app, { loadFresh, startTab }) {
  let card = null, k = 0, target = null, w = null, sig = '', lastAnnounced = -1;

  const sim = () => app.cmp && app.cmp.v;
  const S = () => sim().S;
  const satName = (i) => `SAT-${String(i + 1).padStart(2, '0')}`;
  const injections = () => ((S().userLog) || []).filter((e) => e.kind === 'inject');
  /* the incident to follow: the newest one the failure caused that Vantage
     did not dismiss, else the newest dismissed one (an early flag the
     readings did not confirm; a later one often follows) */
  const related = () => (w.inj ? S().incidents.filter((x) => x.openedAt >= w.inj.t && (w.inj.sat == null || x.sat === w.inj.sat)) : []);
  function followed() {
    const list = related();
    const live = list.filter((x) => x.state !== 'dismissed');
    const inc = live.slice(-1)[0] || list.slice(-1)[0] || (w.incId != null ? S().incidents.find((x) => x.id === w.incId) : null) || null;
    if (inc) w.incId = inc.id;
    return inc;
  }
  const lastDecision = (inc) => (inc && inc.decisions.length ? inc.decisions[inc.decisions.length - 1] : null);
  const busiest = () => S().sats.reduce((a, b) => (b.tm.util > a.tm.util ? b : a));
  const BUSY = 0.55; // below this a heat-pipe failure rarely gets hot enough to need a decision
  const actionLabel = (o) => (o ? `${(ACTIONS[o.action] || { label: o.action }).label}${o.target != null ? ` to ${satName(o.target)}` : ''}` : '');

  /* ---- what the visitor is asked to do, and how we know it is done ---- */
  const STEPS = [
    {
      id: 'intro', sel: null,
      title: () => 'Break a satellite, watch Vantage respond',
      text: () => `${NUMBERED} short steps, about three minutes. You do each one yourself, and the walkthrough moves on only when the simulation shows it happened. It starts a fresh, quiet constellation. Everything here is simulated.`,
      buttons: () => [['start', 'Start', true], ['end', 'Not now']],
    },
    {
      id: 'pick', sel: '#fleet',
      title: () => 'Pick a satellite',
      text: () => {
        const b = busiest();
        return `Click any tile in the fleet list, or any dot on the globe. Each tile shows a satellite's chip temperature and how busy its processor is. Busy satellites make the most telling failures: right now the busiest is <b>${esc(b.id)}</b> at ${pct(b.tm.util)}.`;
      },
      status: () => 'Waiting for you to pick one.',
      done: () => app.selectN > w.selN0,
    },
    {
      id: 'read', sel: '#pane-sat',
      title: () => `Meet ${satName(app.selected)}`,
      text: () => 'These are its own channels: chip (junction) temperature, radiator, processor power, battery and more, with the last 30 minutes charted. They come from the simulator, not from a real spacecraft. Hover any dotted term for a definition.',
      status: () => {
        const sat = S().sats[app.selected];
        return `${sat.id} now: junction ${degC(sat.tm.Tj)}, processor ${pct(sat.tm.util)} busy, battery ${pct(sat.tm.soc)}.`;
      },
      buttons: () => [['next', 'Next', true]],
      onEnter: () => { if (app.tab !== 'sat') startTab('sat'); },
    },
    {
      id: 'operator', sel: () => fieldOf('sc-approval'),
      title: () => 'Put yourself in charge',
      text: () => 'Under Scenario, set <b>Decisions</b> to <b>Operator approves</b>. Vantage will then stop and ask you before it acts, instead of acting on its own.',
      status: () => `Decisions: ${app.approval === 'operator' ? 'Operator approves' : 'Autonomous'}.`,
      done: () => app.approval === 'operator',
    },
    {
      id: 'inject', sel: '#inject-box',
      title: () => 'Break it',
      text: () => {
        const sat = S().sats[app.selected], b = busiest();
        const base = `Choose a failure and press <b>Inject failure</b>. Heat-pipe degradation is a good first one: the chip slowly loses the path that sheds its heat. Vantage is not told. It has to notice from telemetry alone.`;
        return sat.tm.util < BUSY && b.idx !== sat.idx
          ? `${base} ${esc(sat.id)} is only ${pct(sat.tm.util)} busy, so its chip may never get hot enough to need a decision. To get a decision to approve, set <b>Satellite</b> to <b>${esc(b.id)}</b> (${pct(b.tm.util)} busy).`
          : base;
      },
      status: () => (w.reloaded ? 'The scenario was reloaded, so the earlier failure is gone. Inject one again.' : 'Waiting for a failure.'),
      done: () => injections().length > w.injN0,
      onLeave: () => { w.reloaded = false; },
    },
    {
      id: 'watch', sel: '.mc-speed.sim-only',
      title: () => 'Now wait for Vantage to notice',
      text: () => {
        const inj = w.inj;
        const base = inj.sat == null
          ? `A ${esc(FAULTS[inj.type].label.toLowerCase())} hits the whole fleet. Speed time up to <b>120x</b> and watch the tiles: yellow means watch, red means fault.`
          : `Vantage only sees what ${satName(inj.sat)} reports. Speed time up to <b>120x</b> and watch its tile: yellow means watch, red means fault.`;
        const since = S().t - inj.t;
        const sat = inj.sat == null ? null : S().sats[inj.sat];
        const flagged = sat && (sat.est.degradedFlag || sat.est.trend);
        if (flagged && since > 1200) {
          const b = busiest();
          return `Vantage has noticed: the yellow tile reads "${esc(sat.note)}". But ${esc(sat.id)} is ${pct(sat.tm.util)} busy and its chip is at ${degC(sat.tm.Tj)}, under the ${LIMITS.tWarn} °C operating limit, so there is nothing to decide yet, and Vantage rightly does nothing. Keep time running, or inject the same failure on a busier satellite such as <b>${esc(b.id)}</b> to see a decision.`;
        }
        if (flagged) return `${base} Vantage has already flagged it: "${esc(sat.note)}". It opens an incident only when the trend becomes a threat.`;
        return since > 3600
          ? `${base} No incident yet after an hour. Not every failure shows at once: a failed spare, for example, stays hidden until it is needed. Keep watching, or inject a different failure.`
          : base;
      },
      status: () => {
        const inj = w.inj;
        const since = mins(S().t - inj.t);
        if (inj.sat == null) return `${since} since the failure. Speed ${Math.round(app.speed)}x.`;
        const sat = S().sats[inj.sat];
        const st = displayStatus(S())[inj.sat];
        return `${since} since the failure · ${sat.id} ${STATUS_WORDS[st] || st} · junction ${degC(sat.tm.Tj)} · speed ${Math.round(app.speed)}x`;
      },
      done: () => {
        const last = injections().slice(-1)[0];
        if (last && last !== w.inj) w.inj = last; // a different failure injected while waiting
        return !!followed();
      },
    },
    {
      id: 'vantage', sel: '#tab-vantage',
      title: () => { const inc = followed(); return `Vantage noticed: ${inc.title.toLowerCase()} on ${inc.satId}`; },
      text: () => {
        const inc = followed();
        return `It flagged ${esc(inc.satId)} at ${tplus(inc.openedAt)}, ${mins(inc.openedAt - w.inj.t)} after the failure, from the telemetry alone. Open the <b>Vantage</b> tab to follow its reasoning.`;
      },
      status: () => `Incident ${STATE_WORDS[followed().state] || followed().state}.`,
      done: () => app.tab === 'vantage',
    },
    {
      id: 'decide', sel: '#pane-vantage',
      title: () => {
        const inc = followed(), dec = lastDecision(inc);
        if (!dec) return inc.state === 'dismissed' ? 'A false start, on purpose' : 'Vantage is making sure';
        if (dec.noValid) return 'No safe option existed';
        if (inc.state === 'awaiting-approval') return 'Your call';
        return w.approved ? 'Done: your decision is running' : 'Vantage acted on its own';
      },
      text: () => {
        const inc = followed(), dec = lastDecision(inc);
        if (!dec && inc.state === 'dismissed') return `Vantage flagged ${esc(inc.satId)}, but the readings settled back before it could confirm, so it dismissed the flag instead of acting on one odd sample. The failure is still there. Keep time running: when the readings persist, it opens a new incident and decides.`;
        if (!dec) return 'It waits for the readings to persist, so one odd sample cannot trigger an action. The decision appears here as soon as it is made.';
        const n = dec.options.length, valid = dec.options.filter((o) => o.valid).length;
        if (dec.noValid) return `It simulated ${n} options and every one broke a hard limit, so it put ${esc(inc.satId)} in protective safe mode and escalated to the operator. That is a real outcome of the policy, not an error.`;
        if (inc.state === 'awaiting-approval') return `Vantage simulated ${n} options 30 minutes ahead (${valid} valid) and recommends <b>${esc(actionLabel(dec.selected))}</b>. Read why, then press <b>Approve recommendation</b>, or pick another valid option with <b>Execute this instead</b>. The simulation is paused until you choose.`;
        if (w.approved) return `You chose <b>${esc(actionLabel(w.approved))}</b>. Watch the globe: a transfer draws a line to the satellite taking the work.`;
        return `It chose <b>${esc(actionLabel(dec.selected))}</b> from ${n} options and acted, because Decisions is set to Autonomous. Every option it weighed is listed here with its score.`;
      },
      status: () => {
        const inc = followed();
        return `Incident ${STATE_WORDS[inc.state] || inc.state}.`;
      },
      buttons: () => {
        const inc = followed(), dec = lastDecision(inc);
        return dec && (dec.noValid || inc.state !== 'awaiting-approval') ? [['next', 'Next', true]] : [];
      },
      done: () => {
        const inc = followed();
        const ap = (S().userLog || []).find((e) => e.kind === 'approve' && e.t >= w.inj.t && related().some((x) => x.id === e.incident));
        if (ap && !w.approved) {
          const ai = S().incidents.find((x) => x.id === ap.incident) || inc;
          const dec = ai.decisions.find((d) => d.options[ap.index] && d.options[ap.index].action === ap.action) || lastDecision(ai);
          w.approved = (dec && dec.options[ap.index]) || { action: ap.action };
          w.approvedAt = performance.now();
        }
        // after an approval, stay a moment so the visitor sees it take effect
        return !!w.approved && performance.now() - w.approvedAt > 2500;
      },
    },
    {
      id: 'results', sel: () => (app.tab === 'results' ? '#pane-results' : '#tab-results'),
      title: () => 'Was it worth it?',
      text: () => 'Open <b>Results</b> and press <b>Compare with and without Vantage</b>. It runs this same constellation, with the same failure and the same particle hits, under two conventional operators, and measures what each delivered.',
      status: () => (app.projection ? `Simulating the three worlds: ${Math.round((app.projectionProgress || 0) * 100)}%.` : 'Waiting for the comparison.'),
      done: () => !!app.lastResults && app.lastResults !== w.res0,
    },
    {
      id: 'finish', sel: '#pane-results',
      title: () => 'Now it is yours',
      text: () => 'Green marks where Vantage did better than riding the failure out, and red where it did worse: every number is measured, so it can lose. Next, try a fleet-wide <b>Solar particle event</b>, change <b>Priorities</b> to see a different choice, or set <b>Orbits</b> to real Iridium satellites. The same seed and the same actions always give the same run.',
      buttons: () => [['end', 'Finish', true]],
    },
  ];
  const NUMBERED = STEPS.length - 1; // the intro is not a step

  function fieldOf(id) {
    const el = document.getElementById(id);
    return el ? el.closest('.field') || el : null;
  }
  function resolve(step) {
    const s = typeof step.sel === 'function' ? step.sel() : step.sel;
    return typeof s === 'string' ? document.querySelector(s) : s;
  }

  /* ---- the card ---- */
  function place() {
    if (!card || card.hidden) return;
    const cw = card.offsetWidth, ch = card.offsetHeight, m = 12;
    let x, y;
    if (!target) {
      const c = document.querySelector('.mc-center').getBoundingClientRect();
      x = c.left + (c.width - cw) / 2; y = c.top + 24; card.dataset.side = 'center';
    } else {
      const r = target.getBoundingClientRect();
      if (r.left - cw - m > 0 && r.left > innerWidth / 2) { x = r.left - cw - m; y = r.top; card.dataset.side = 'left'; }
      else if (r.right + cw + m < innerWidth) { x = r.right + m; y = r.top; card.dataset.side = 'right'; }
      else if (r.bottom + ch + m < innerHeight) { x = r.left; y = r.bottom + m; card.dataset.side = 'below'; }
      else { x = r.left; y = r.top - ch - m; card.dataset.side = 'above'; }
    }
    card.style.left = `${Math.round(Math.max(m, Math.min(innerWidth - cw - m, x)))}px`;
    card.style.top = `${Math.round(Math.max(m, Math.min(innerHeight - ch - m, y)))}px`;
  }

  function highlight(el) {
    if (target === el) return;
    if (target) target.classList.remove('tour-target');
    target = el;
    if (target) {
      target.classList.add('tour-target');
      const smooth = document.documentElement.dataset.motion !== 'reduce';
      const small = target.getBoundingClientRect().height < 200;
      target.scrollIntoView({ block: small ? 'center' : 'nearest', inline: 'nearest', behavior: smooth ? 'smooth' : 'auto' });
    }
  }

  function render(force = false) {
    const step = STEPS[k];
    const title = step.title(), text = step.text();
    const buttons = step.buttons ? step.buttons() : [];
    const s = `${k}|${title}|${text}|${buttons.map((b) => b[0]).join()}`;
    if (force || s !== sig) {
      sig = s;
      card.querySelector('.coach-n').textContent = k === 0 ? 'Hands-on' : `Hands-on · step ${k} of ${NUMBERED}`;
      card.querySelector('h2').textContent = title;
      card.querySelector('.coach-p').innerHTML = text;
      card.querySelector('.coach-bar').innerHTML = k === 0 ? '' : Array.from({ length: NUMBERED }, (_, i) => `<i data-on="${i < k ? 1 : 0}"></i>`).join('');
      const acts = buttons.map(([id, label, primary]) => `<button type="button" class="btn${primary ? ' btn-primary' : ''}" data-w="${id}">${esc(label)}</button>`);
      if (k > 0 && step.done && k < STEPS.length - 1) acts.unshift('<button type="button" class="coach-skip" data-w="skip">Skip this step</button>');
      card.querySelector('.coach-actions').innerHTML = acts.join('');
      card.querySelector('.coach-actions').hidden = !acts.length;
    }
    const st = step.status ? step.status() : '';
    const sEl = card.querySelector('.coach-status');
    if (sEl.textContent !== st) sEl.textContent = st;
    sEl.hidden = !st;
    highlight(resolve(step));
    place();
  }

  function go(n, { focus = false } = {}) {
    const prev = STEPS[k];
    if (prev && prev.onLeave) prev.onLeave();
    k = n;
    const step = STEPS[k];
    if (step.id === 'watch' || step.id === 'inject') w.inj = injections().slice(-1)[0] || null;
    if (step.id === 'results') w.res0 = app.lastResults;
    if (step.onEnter) step.onEnter();
    render(true);
    // a step reached by the visitor's own action elsewhere is announced, not
    // focused, so their focus stays where they were working
    if (focus) card.querySelector('h2').focus();
    else if (lastAnnounced !== k) card.querySelector('.coach-live').textContent = `Step ${k} of ${NUMBERED}: ${step.title()}.`;
    lastAnnounced = k;
  }

  async function onClick(e) {
    const b = e.target.closest('[data-w]');
    if (!b) return;
    const a = b.dataset.w;
    if (a === 'end') { end(k === STEPS.length - 1 ? 'done' : 'dismissed'); return; }
    if (a === 'start') {
      b.disabled = true;
      await loadFresh();
      w = fresh();
      go(1, { focus: true });
      return;
    }
    if (a === 'next' || a === 'skip') {
      // skipping a step whose result a later step needs: fill it from the
      // state as it is, or stop at the next step that can work without it
      let n = k + 1;
      if (STEPS[k].id === 'inject' || STEPS[k].id === 'watch') {
        const inc = S().incidents.filter((x) => OPEN_STATES.includes(x.state)).slice(-1)[0];
        if (!w.inj) w.inj = injections().slice(-1)[0] || null;
        if (!w.inj) n = STEPS.findIndex((s) => s.id === 'results');
        else if (STEPS[k].id === 'inject') n = k + 1;
        else if (inc) { w.incId = inc.id; } else n = STEPS.findIndex((s) => s.id === 'results');
      }
      if (STEPS[k].id === 'vantage') startTab('vantage');
      go(Math.min(n, STEPS.length - 1), { focus: true });
    }
  }

  function fresh() {
    return { cmp: app.cmp, selN0: app.selectN || 0, injN0: injections().length, inj: null, incId: null, approved: null, approvedAt: 0, res0: null, reloaded: false };
  }

  function onKey(e) {
    if (e.key === 'Escape' && card && !card.hidden && card.contains(document.activeElement)) { e.stopPropagation(); end('dismissed'); }
  }

  function start() {
    if (card) end(null);
    if (app.tour && app.tour.open) app.tour.end(false);
    card = document.createElement('div');
    card.className = 'tour coach';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'false');
    card.setAttribute('aria-labelledby', 'coach-h');
    card.innerHTML = `<div class="tour-top"><span class="coach-n"></span><button type="button" class="tour-skip" data-w="end">End</button></div>
      <div class="coach-bar" aria-hidden="true"></div>
      <h2 id="coach-h" tabindex="-1"></h2><p class="coach-p"></p>
      <p class="coach-status" role="status" aria-live="polite"></p>
      <div class="tour-actions coach-actions"></div>
      <p class="sr coach-live" aria-live="polite"></p>`;
    card.addEventListener('click', onClick);
    document.body.appendChild(card);
    addEventListener('resize', place);
    document.addEventListener('keydown', onKey, true);
    w = fresh();
    k = 0;
    go(0, { focus: true });
  }

  /* start straight at step 1, for "Try it yourself" and ?walk=1 */
  async function startNow() {
    start();
    const b = card.querySelector('[data-w="start"]');
    if (b) b.click();
  }

  function end(outcome) {
    if (!card) return;
    if (target) target.classList.remove('tour-target');
    target = null;
    card.remove();
    card = null;
    w = null;
    sig = '';
    lastAnnounced = -1;
    removeEventListener('resize', place);
    document.removeEventListener('keydown', onKey, true);
    if (outcome) store.set(KEY, outcome);
  }

  /* called by the page a few times a second */
  function tick() {
    if (!card) return;
    const inSandbox = app.mode === 'sandbox' && !!app.cmp;
    if (card.hidden !== !inSandbox) {
      card.hidden = !inSandbox;
      if (!inSandbox && target) { target.classList.remove('tour-target'); target = null; }
    }
    if (!inSandbox || !w || k === 0) { if (inSandbox) render(); return; }
    // a reloaded scenario is a new world: the failure and incident are gone
    if (w.cmp !== app.cmp) {
      const injectAt = STEPS.findIndex((s) => s.id === 'inject');
      const keepPick = k > 1;
      w = { ...fresh(), selN0: keepPick ? -1 : app.selectN || 0, reloaded: k > injectAt };
      if (k > injectAt) { go(injectAt); return; }
    }
    const step = STEPS[k];
    let done = false;
    try { done = !!(step.done && step.done()); } catch { done = false; }
    if (done) { go(Math.min(k + 1, STEPS.length - 1)); return; }
    render();
  }

  /* the first time a visitor opens the sandbox, offer it once */
  function maybeOffer() {
    const q = new URLSearchParams(location.search).get('walk');
    if (q === '0' || card || app.walkOfferHeld) return;
    if (q === '1') { startNow(); return; }
    if (navigator.webdriver || store.get(KEY)) return;
    // the screen tour comes first: offer this only once it is done
    if ((app.tour && app.tour.open) || store.get('vantage-tour') !== 'done') return;
    start();
  }

  return { start, startNow, end, tick, maybeOffer, get open() { return !!card; }, get step() { return card ? STEPS[k].id : null; } };
}

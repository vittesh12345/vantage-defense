/* Help: the motion setting, keyboard shortcuts, and the first-visit tour.

   Motion: html[data-motion] is "reduce" or "full". It follows the system
   setting until the visitor chooses in Help; the choice is kept in this
   browser. Reduced motion stops camera drift and flights, the guided
   scenario's automatic camera moves and every CSS animation.

   Tour: five short steps pointing at the parts a first-time visitor needs.
   It starts once, on the first visit, and never blocks the page: it is a
   card beside the thing it describes, with Next, Back and Skip, and Escape
   closes it. It does not start in automated browsers (navigator.webdriver),
   so the acceptance tests see the page as a returning visitor would;
   ?tour=1 starts it anyway. */

const KEY_MOTION = 'vantage-motion';
const KEY_TOUR = 'vantage-tour';

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage off: this visit only */ } },
};

export function applyMotion() {
  const pref = store.get(KEY_MOTION);
  const sys = matchMedia('(prefers-reduced-motion: reduce)').matches;
  document.documentElement.dataset.motion = pref === 'reduce' || (pref !== 'full' && sys) ? 'reduce' : 'full';
}
export const reducedMotion = () => document.documentElement.dataset.motion === 'reduce';

export const SHORTCUTS = [
  ['/', 'Search real satellites (also Ctrl+K or Cmd+K)'],
  ['1', 'Live sky'],
  ['2', 'Guided scenario'],
  ['3', 'Sandbox'],
  ['4', 'Replay your own telemetry'],
  ['Space', 'Pause or resume time, or play the replay'],
  ['Arrow keys', 'Move between satellites in the fleet list, or through search results'],
  ['Enter', 'Select'],
  ['Escape', 'Close a dialog, clear the selection, or end the tour'],
  ['?', 'Open this help'],
];

export function helpHtml() {
  const motion = reducedMotion();
  return `
    <section class="help-sec" aria-labelledby="help-keys-h">
      <h3 id="help-keys-h">Keyboard</h3>
      <dl class="keys">${SHORTCUTS.map(([k, d]) => `<div><dt><kbd>${k}</kbd></dt><dd>${d}</dd></div>`).join('')}</dl>
    </section>
    <section class="help-sec" aria-labelledby="help-motion-h">
      <h3 id="help-motion-h">Motion</h3>
      <label class="check"><input type="checkbox" id="help-motion" ${motion ? 'checked' : ''}> Reduce motion: no camera drift, flights or animations</label>
      <p class="mc-note">Follows your system setting until you change it here. Kept in this browser only.</p>
    </section>
    <section class="help-sec" aria-labelledby="help-tour-h">
      <h3 id="help-tour-h">Tour</h3>
      <p class="mc-note">Five short steps through the screen. About 30 seconds.</p>
      <button type="button" class="btn" id="help-tour">Take the tour</button>
    </section>
    <section class="help-sec" aria-labelledby="help-walk-h">
      <h3 id="help-walk-h">Try it hands-on</h3>
      <p class="mc-note">In the sandbox: break a satellite yourself, wait for Vantage to notice, approve its decision and compare the outcome. About three minutes.</p>
      <button type="button" class="btn" id="help-walk">Start the walkthrough</button>
    </section>`;
}

/* ---- the tour ---------------------------------------------------------- */

function steps(mode) {
  const all = [
    { sel: '.modebar', title: 'Four ways to look', text: 'Live sky shows real satellites, computed from public orbital data. The guided scenario and the sandbox run a simulated constellation. Replay plays your own telemetry file through Vantage. The strip under this bar always says which one you are in.' },
    { sel: '.mc-search', title: 'Find any real satellite', text: 'Type a name or a NORAD catalog number, such as ISS or 25544. Press / from anywhere to jump here.' },
    { sel: '#story', modes: ['guided'], title: 'A one-minute failure story', text: 'This card walks through one simulated failure: the event, how Vantage detects it, the decision and the recovery. Skip to the results at any time.' },
    { sel: '#live-drawer', modes: ['live'], title: 'Everything about one object', text: 'Select a satellite on the globe or from search to see where it is, how old its orbital data is, its radiation environment and its next passes over the ground sites.' },
    { sel: '#replay-panel', modes: ['replay'], title: 'Bring your own telemetry', text: 'Import a CSV or JSON file, or try the sample. The file stays in this browser, and Vantage only recommends: nothing is sent to any spacecraft.' },
    { sel: '.mc-right', modes: ['guided', 'sandbox'], title: 'Everything about one satellite', text: 'Select a satellite on the globe or in the fleet list. Its readings, Vantage\'s decisions and the results appear here.' },
    { sel: '#btn-legend', title: 'Where each number comes from', text: 'Every value carries a badge: Live data, Model or Simulated. This button explains them and lists the keyboard shortcuts.' },
  ];
  return all.filter((s) => (!s.modes || s.modes.includes(mode)) && document.querySelector(s.sel) && document.querySelector(s.sel).getClientRects().length);
}

export function createTour({ getMode, onStart, onEnd }) {
  let card = null, list = [], i = 0, target = null, prevFocus = null;

  function place() {
    if (!card || !target) return;
    const r = target.getBoundingClientRect();
    const cw = card.offsetWidth, ch = card.offsetHeight, m = 12;
    let x, y;
    if (r.bottom + ch + m < innerHeight) { x = r.left; y = r.bottom + m; card.dataset.side = 'below'; }
    else if (r.left - cw - m > 0) { x = r.left - cw - m; y = r.top; card.dataset.side = 'left'; }
    else if (r.right + cw + m < innerWidth) { x = r.right + m; y = r.top; card.dataset.side = 'right'; }
    else { x = r.left; y = Math.max(m, r.top - ch - m); card.dataset.side = 'above'; }
    card.style.left = `${Math.round(Math.max(m, Math.min(innerWidth - cw - m, x)))}px`;
    card.style.top = `${Math.round(Math.max(m, Math.min(innerHeight - ch - m, y)))}px`;
  }

  function show(k) {
    i = k;
    const s = list[i];
    document.querySelectorAll('.tour-target').forEach((el) => el.classList.remove('tour-target'));
    target = document.querySelector(s.sel);
    target.classList.add('tour-target');
    card.querySelector('.tour-n').textContent = `${i + 1} of ${list.length}`;
    card.querySelector('h2').textContent = s.title;
    card.querySelector('p').textContent = s.text;
    card.querySelector('[data-t="back"]').hidden = i === 0;
    card.querySelector('[data-t="next"]').textContent = i === list.length - 1 ? 'Done' : 'Next';
    place();
    card.querySelector('[data-t="next"]').focus();
  }

  function end(done = true) {
    if (!card) return;
    document.querySelectorAll('.tour-target').forEach((el) => el.classList.remove('tour-target'));
    card.remove();
    card = null;
    removeEventListener('resize', place);
    document.removeEventListener('keydown', onKey, true);
    if (done) store.set(KEY_TOUR, 'done');
    if (onEnd) onEnd();
    if (prevFocus && prevFocus.isConnected) prevFocus.focus();
  }

  function onKey(e) {
    if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); end(); }
  }

  function start() {
    if (card) end(false);
    list = steps(getMode());
    if (!list.length) return;
    prevFocus = document.activeElement;
    card = document.createElement('div');
    card.className = 'tour';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'false');
    card.setAttribute('aria-labelledby', 'tour-h');
    card.setAttribute('aria-describedby', 'tour-p');
    card.innerHTML = `<div class="tour-top"><span class="tour-n"></span><button type="button" class="tour-skip" data-t="skip">Skip tour</button></div>
      <h2 id="tour-h"></h2><p id="tour-p"></p>
      <div class="tour-actions"><button type="button" class="btn" data-t="back">Back</button><button type="button" class="btn btn-primary" data-t="next">Next</button></div>`;
    card.addEventListener('click', (e) => {
      const t = e.target.closest('[data-t]');
      if (!t) return;
      if (t.dataset.t === 'skip') end();
      else if (t.dataset.t === 'back') show(Math.max(0, i - 1));
      else if (i >= list.length - 1) end();
      else show(i + 1);
    });
    document.body.appendChild(card);
    addEventListener('resize', place);
    document.addEventListener('keydown', onKey, true);
    if (onStart) onStart();
    show(0);
  }

  function maybeAutoStart() {
    const q = new URLSearchParams(location.search).get('tour');
    if (q === '0' || new URLSearchParams(location.search).get('walk') === '1') return;
    if (q === '1' || (!navigator.webdriver && store.get(KEY_TOUR) !== 'done')) setTimeout(start, 900);
  }

  return { start, end, maybeAutoStart, get open() { return !!card; } };
}

export function setMotion(reduce) {
  store.set(KEY_MOTION, reduce ? 'reduce' : 'full');
  applyMotion();
}

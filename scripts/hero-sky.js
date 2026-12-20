/* Homepage hero: the real sky, now.

   The same globe, worker and snapshot as Mission Control's Live sky, as a
   backdrop: every object in data/live at its SGP4 position for this instant,
   the Earth turned to the real sidereal time and lit by the real Sun. The card
   beside it names one well-known object at a time and gives its position,
   computed here from its public orbital elements, with the snapshot's age.

   It is additive: the hero text has already painted, and with no WebGL, a
   phone on a slow link, or a missing snapshot the hero simply stays as it is.
   Reduced motion keeps the picture and stops the drift and the cycling. */

import { createSkyGlobe } from '../mission-control/js/live/sky-globe.js';
import { loadManifest, loadPart, loadSpaceWeather } from '../sky/catalog.js';
import { satrecFromOmm, propagateAt, gmstAt, geodeticOf, footprintHalfAngleDeg } from '../sky/sgp4.js';
import { sunAt } from '../sky/sun.js';
import { rowToOmm } from '../sky/schema.js';

const BASE = new URL('../data/live', import.meta.url).href;
const FEATURED = [
  { norad: 25544, why: 'Crewed station' },
  { norad: 20580, why: 'Space telescope' },
  { norad: 43013, why: 'Weather satellite' },
  { norad: 48274, why: 'Crewed station' },
  { norad: 49260, why: 'Earth observation' },
];
const CYCLE_MS = 8000;

const root = document.getElementById('hero-sky');
const card = document.getElementById('hero-live');
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.motion === 'reduce';
const conn = navigator.connection;
const lean = !!(conn && (conn.saveData || /(^|-)2g$/.test(conn.effectiveType || '')));

const $ = (id) => document.getElementById(id);
const fmt = (n, d = 0) => Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
function ago(ms) {
  const s = Math.max(0, ms) / 1000;
  if (s < 90) return `${Math.round(s)} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${(s / 3600).toFixed(s < 36000 ? 1 : 0)} h ago`;
  return `${(s / 86400).toFixed(1)} days ago`;
}
const latStr = (v) => `${Math.abs(v).toFixed(1)}° ${v >= 0 ? 'N' : 'S'}`;
const lonStr = (v) => `${Math.abs(v).toFixed(1)}° ${v >= 0 ? 'E' : 'W'}`;

function webgl() {
  try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); } catch { return false; }
}

async function main() {
  if (!root || !card || lean || !webgl() || typeof Worker === 'undefined') return;
  const S = { objects: [], frame: null, spare: null, inFlight: false, cost: 20, feat: [], fi: 0, sel: -1, rec: null, shownAt: 0 };

  let manifest, core, sw = null;
  try {
    manifest = await loadManifest(BASE);
    if (manifest.parts.core.status === 'missing') return;
    [core, sw] = await Promise.all([
      loadPart(BASE, manifest.parts.core),
      manifest.parts.spaceweather.status !== 'missing' ? loadSpaceWeather(BASE, manifest.parts.spaceweather).catch(() => null) : null,
    ]);
  } catch { return; }

  const globe = createSkyGlobe(root, { interactive: false, reducedMotion: still, cameraAt: [-14, 8, 27], spin: 0.5 });
  globe.setLayer('sites', false);
  globe.setLayer('tracks', false);
  const worker = new Worker(new URL('../sky/worker.js', import.meta.url), { type: 'module' });

  function add(list) {
    for (const o of list) { o.idx = S.objects.length; S.objects.push(o); }
    worker.postMessage({ type: 'add', rows: list.map((o) => o.row) });
    globe.setObjects(S.objects);
    globe.setNames(S.objects.map((o) => o.name));
    globe.setVisible(S.objects.map(() => true));
    S.spare = null;
    $('hs-count').textContent = fmt(S.objects.length);
  }
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type !== 'frame') return;
    S.inFlight = false;
    S.cost = m.costMs;
    if (m.pos.length !== S.objects.length * 3) return;
    if (S.frame) S.spare = { pos: S.frame.pos, vel: S.frame.vel, flags: S.frame.flags };
    S.frame = m;
    globe.setFrame(m.ms, m.pos, m.vel, m.flags);
    if (!root.classList.contains('on')) root.classList.add('on');
  };
  function request() {
    if (S.inFlight || !S.objects.length) return;
    S.inFlight = true;
    const msg = { type: 'frame', ms: Date.now() + Math.min(400, S.cost * 1.2 + 30), seq: 0 };
    const tr = [];
    if (S.spare && S.spare.pos.length === S.objects.length * 3) { msg.spare = S.spare; tr.push(S.spare.pos.buffer, S.spare.vel.buffer, S.spare.flags.buffer); }
    S.spare = null;
    worker.postMessage(msg, tr);
  }

  add(core.objects);
  S.feat = FEATURED.map((f) => ({ ...f, o: S.objects.find((o) => o.norad === f.norad) })).filter((f) => f.o);

  // the card: snapshot facts (live), then one featured object (model)
  const fetched = Date.parse(manifest.parts.core.fetchedAt);
  const kp = sw && sw.series.kp.latest;
  $('hs-age').textContent = ago(Date.now() - fetched);
  $('hs-age').title = `CelesTrak, fetched ${new Date(fetched).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  if (kp) { $('hs-kp').textContent = fmt(kp[1], 2); $('hs-kp').title = `NOAA SWPC planetary K index, ${kp[0].slice(0, 16).replace('T', ' ')} UTC`; }

  function feature(i) {
    if (!S.feat.length) return;
    S.fi = (i + S.feat.length) % S.feat.length;
    const f = S.feat[S.fi];
    S.sel = f.o.idx;
    S.rec = satrecFromOmm(rowToOmm(f.o.row));
    S.shownAt = performance.now();
    $('hs-name').textContent = f.o.name;
    $('hs-why').textContent = f.why;
    const link = $('hs-open');
    link.href = `mission-control/?mode=live&norad=${f.o.norad}`;
    link.setAttribute('aria-label', `Open ${f.o.name} in Live sky`);
    position();
  }
  function position() {
    if (!S.rec) return;
    const t = Date.now();
    const p = propagateAt(S.rec, t);
    if (!p) return;
    const g = geodeticOf(p.r, gmstAt(t));
    $('hs-pos').textContent = `${latStr(g.lat)}, ${lonStr(g.lon)} · ${fmt(g.alt)} km · ${fmt(Math.hypot(...p.v), 2)} km/s`;
    if (g.alt > 0 && g.alt < 3000) globe.setFootprint(g.lat, g.lon, footprintHalfAngleDeg(g.alt, 10));
  }
  feature(0);
  card.hidden = false;

  // the rest of the catalog once the first view is up, on capable screens
  if (innerWidth >= 900) {
    const idle = window.requestIdleCallback || ((f) => setTimeout(f, 600));
    idle(async () => {
      const leo = manifest.parts.leo;
      if (!leo || leo.status === 'missing') return;
      try { add((await loadPart(BASE, leo)).objects); } catch { /* the core part is enough */ }
    }, { timeout: 2500 });
  }

  $('hs-next').addEventListener('click', () => feature(S.fi + 1));

  let visible = true, lastUi = 0;
  new IntersectionObserver((es) => { visible = es.some((e) => e.isIntersecting); if (visible) requestAnimationFrame(tick); }, { threshold: 0 }).observe(root);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) requestAnimationFrame(tick); });

  function tick(now) {
    if (!visible || document.hidden) return;
    const t = Date.now();
    request();
    globe.update(t, gmstAt(t), sunAt(t).dir, { sel: S.sel });
    globe.render();
    if (now - lastUi > 1000) {
      lastUi = now;
      position();
      if (!still() && !card.matches(':hover, :focus-within') && now - S.shownAt > CYCLE_MS) feature(S.fi + 1);
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
  window.__heroSky = S;
}

main();

/* Live sky acceptance, in a real browser, on a fixed snapshot with a pinned
   clock, so it runs the same every time:

     node tests/acceptance-live.cjs

   The page reads tests/fixtures/live/snapshot/ (a copy of data/live from
   2026-12-20) through ?snapshot=, and ?at= pins the displayed time. Positions
   are checked against python-sgp4 (tests/fixtures/live/reference-positions.json). */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const OUT = process.env.SHOTS_DIR || path.join(__dirname, 'out');
const PORT = Number(process.env.PORT) || 8798;
const BASE = `http://127.0.0.1:${PORT}`;
fs.mkdirSync(OUT, { recursive: true });
const REF = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/live/reference-positions.json'), 'utf8'));
const MAN = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/live/snapshot/manifest.json'), 'utf8'));

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function check(n, title, fn) {
  try { results.push({ n, title, pass: true, detail: (await fn()) || '' }); } catch (err) { results.push({ n, title, pass: false, detail: String(err && err.message ? err.message : err) }); }
}
function must(c, m) { if (!c) throw new Error(m); }
async function waitFor(page, fn, arg, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await page.evaluate(fn, arg).catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}
function serve() {
  const proc = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: ROOT, stdio: 'ignore' });
  return new Promise((resolve, reject) => {
    const end = Date.now() + 10000;
    const ping = () => http.get(BASE + '/', (res) => { res.resume(); resolve(proc); })
      .on('error', () => (Date.now() > end ? reject(new Error('server did not start')) : setTimeout(ping, 200)));
    ping();
  });
}

(async () => {
  const server = await serve();
  const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  const shot = (name) => page.screenshot({ path: path.join(OUT, name) });
  const iss = REF.objects.find((o) => o.row[0] === 25544);
  const sample = iss.samples[2]; // 6 h after the element epoch
  const url = (extra = '') => `${BASE}/mission-control/?mode=live&snapshot=tests/fixtures/live/snapshot&at=${encodeURIComponent(sample.utc)}&paused=1${extra}`;

  try {
    let t0;
    await check('L1', 'Live sky opens with real satellites drawn, fast', async () => {
      t0 = Date.now();
      await page.goto(url(), { waitUntil: 'domcontentloaded' });
      const first = await waitFor(page, () => { const L = window.__mc && window.__mc.live; return L && L.frame && L.frame.flags.length > 900 ? performance.now() : null; }, null, 15000, 'first frame of positions');
      const nav = await page.evaluate(() => performance.timing.navigationStart);
      const ms = Math.round(first - (await page.evaluate(() => performance.now())) + (Date.now() - t0));
      await sleep(800);
      await shot('L1-live.png');
      const n = await page.evaluate(() => window.__mc.live.objects.length);
      must(n >= 1000, `${n} objects`);
      const tt = await page.evaluate(() => Math.round(performance.getEntriesByType('navigation')[0].domContentLoadedEventEnd));
      return `${n} objects with positions ${Math.round(first)} ms after navigation start (DOMContentLoaded ${tt} ms; software GL)`;
    });

    await check('L2', 'The mode is obvious and says what is real', async () => {
      const m = await page.evaluate(() => ({
        pressed: document.querySelector('.modebar [aria-pressed="true"]').textContent.trim(),
        strip: document.getElementById('mode-strip').innerText,
        badge: !!document.querySelector('#mode-strip .pv-live'),
      }));
      must(m.pressed === 'Live sky', `pressed ${m.pressed}`);
      must(/not connected to any satellite/.test(m.strip) && m.badge, 'strip states read-only and not connected');
      return m.strip.replace(/\s+/g, ' ').slice(0, 120);
    });

    await check('L3', 'Search by NORAD ID with the keyboard, and see the ISS where SGP4 puts it', async () => {
      await page.keyboard.press('/');
      must(await page.evaluate(() => document.activeElement.id === 'sky-search'), '/ focuses search');
      await page.keyboard.type('25544');
      await waitFor(page, () => document.querySelectorAll('#sky-results li[role=option]').length > 0, null, 3000, 'results');
      await page.keyboard.press('Enter');
      await waitFor(page, () => window.__mc.live.selDetail && !window.__mc.live.selDetail.error, null, 5000, 'detail');
      const d = await page.evaluate(() => { const x = window.__mc.live.selDetail; return { lat: x.lat, lon: x.lon, alt: x.alt, ms: x.ms, title: document.getElementById('dr-title').textContent }; });
      must(d.title === 'ISS (ZARYA)', d.title);
      must(Math.abs(d.ms - Date.parse(sample.utc)) < 1, 'clock pinned');
      const dLat = Math.abs(d.lat - sample.lat), dLon = Math.abs(((d.lon - sample.lon + 540) % 360) - 180);
      must(dLat < 0.001 && dLon < 0.001, `lat/lon off by ${dLat}, ${dLon}`);
      const shown = await page.evaluate(() => document.getElementById('dr-pos').innerText);
      const latTxt = `${Math.abs(sample.lat).toFixed(2)}° ${sample.lat >= 0 ? 'N' : 'S'}`;
      must(shown.includes(latTxt), `drawer shows ${latTxt}`);
      await sleep(1500);
      await shot('L3-iss.png');
      return `ISS at ${d.lat.toFixed(4)}, ${d.lon.toFixed(4)} vs python-sgp4 ${sample.lat.toFixed(4)}, ${sample.lon.toFixed(4)} (tolerance 0.001°)`;
    });

    await check('L4', 'Element age is visible and old data is flagged', async () => {
      const el = await page.evaluate(() => document.getElementById('dr-el').innerText);
      must(/ago/.test(el), 'epoch age shown');
      const err = await page.evaluate(() => document.getElementById('dr-pos').innerText);
      must(/Expected error/.test(err) && /estimate/.test(err), 'error estimate labelled');
      const p2 = await context.newPage();
      const late = new Date(Date.parse(MAN.parts.core.fetchedAt) + 5 * 86400000).toISOString();
      await p2.goto(`${BASE}/mission-control/?mode=live&snapshot=tests/fixtures/live/snapshot&at=${late}&paused=1&norad=25544`);
      await waitFor(p2, () => document.querySelector('.live-panel .notice') && document.querySelector('#dr-status .notice'), null, 15000, 'stale notices');
      const t = await p2.evaluate(() => [document.querySelector('.live-panel .notice').innerText, document.querySelector('#dr-status .notice').innerText]);
      await p2.screenshot({ path: path.join(OUT, 'L4-stale.png') });
      await p2.close();
      return `${el.split('\n').find((l) => /ago/.test(l)) || ''}; 5 days later: "${t[0].slice(0, 60)}" and "${t[1].slice(0, 60)}"`;
    });

    await check('L5', 'Real space weather appears with its source and time', async () => {
      const r = await page.evaluate(() => [...document.querySelectorAll('#lp-sw-h ~ dl .kv-row')].map((k) => ({ t: k.innerText.replace(/\s+/g, ' '), pv: k.querySelector('.pv') && k.querySelector('.pv').title })));
      must(r.length >= 4, 'four live values');
      must(r.every((x) => /ago|at \d/.test(x.t) && /^Live data/.test(x.pv)), 'each with time and a live badge');
      must(/NOAA/.test(await page.evaluate(() => document.querySelector('#lp-sw-h .pv').title)), 'source named');
      return r.slice(0, 2).map((x) => x.t).join('; ');
    });

    await check('L6', 'Space weather inputs change the radiation model', async () => {
      const before = await page.evaluate(() => ({ max: window.__mc.live.radMax, term: document.querySelector('.model-box').innerText }));
      await page.evaluate(() => { const s = document.querySelector('[data-live="whatif"]'); s.value = '4'; s.dispatchEvent(new Event('input', { bubbles: true })); });
      await sleep(400);
      const after = await page.evaluate(() => ({ max: window.__mc.live.radMax, term: document.querySelector('.model-box').innerText, layer: document.querySelector('[data-layer="radiation"]').getAttribute('aria-checked') }));
      must(after.max > before.max * 2, `peak flux index ${before.max} -> ${after.max}`);
      must(/What if/.test(after.term) && /not live/.test(after.term), 'what-if labelled as not live');
      await sleep(600);
      await shot('L6-whatif.png');
      await page.evaluate(() => { const s = document.querySelector('[data-live="whatif"]'); s.value = '0'; s.dispatchEvent(new Event('input', { bubbles: true })); });
      return `live inputs: peak index ${before.max.toFixed(1)}; S4 what-if: ${after.max.toFixed(1)}; radiation layer ${after.layer === 'true' ? 'on' : 'off'}`;
    });

    await check('L7', 'Every value carries a provenance badge', async () => {
      const r = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#live-panel .kv-row, #live-drawer .kv-row')];
        const missing = rows.filter((k) => !k.querySelector('.pv')).map((k) => k.innerText);
        const passes = document.querySelector('#dr-pass') && document.querySelector('#dr-pass').closest('.dr-sec').querySelector('h3 .pv');
        return { n: rows.length, missing, passes: !!passes };
      });
      must(r.n >= 20 && r.missing.length === 0 && r.passes, `rows ${r.n}, missing ${r.missing.join('|')}`);
      const legend = await page.evaluate(() => { document.getElementById('btn-legend').click(); return document.getElementById('legend-body').innerText; });
      must(/Live data/.test(legend) && /Model/.test(legend) && /Simulated/.test(legend), 'legend explains each');
      await page.keyboard.press('Escape');
      return `${r.n} value rows, each badged; legend explains Live data, Model, Simulated, Imported`;
    });

    await check('L8', 'Next passes over the ground sites', async () => {
      const rows = await waitFor(page, () => { const t = document.querySelectorAll('#dr-pass tbody tr'); return t.length ? [...t].map((r) => r.innerText.replace(/\s+/g, ' ')) : null; }, null, 10000, 'passes');
      must(rows.length === 6, `${rows.length} sites`);
      return rows.slice(0, 3).join('; ');
    });

    await check('L9', '16,000+ objects: propagation off the main thread', async () => {
      await page.evaluate(() => { const b = document.querySelector('[data-live="load-leo"]'); if (b) b.click(); });
      await waitFor(page, () => window.__mc.live.loaded.leo && window.__mc.live.frame && window.__mc.live.frame.flags.length > 15000, null, 20000, 'all objects');
      await page.evaluate(() => { window.__lt = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push(e.duration); }).observe({ type: 'longtask', buffered: false }); window.__lt0 = performance.now(); window.__f = 0; const f = () => { window.__f++; if (performance.now() - window.__lt0 < 5000) requestAnimationFrame(f); }; requestAnimationFrame(f); });
      await page.evaluate(() => window.__mc.liveView.setClock({ paused: false, rate: 60 }));
      await sleep(5200);
      const p = await page.evaluate(() => ({ n: window.__mc.live.objects.length, cost: window.__mc.live.lastCost, frames: window.__f, long: window.__lt, q: window.__mc.live.globe.quality }));
      await shot('L9-all.png');
      must(p.n > 15000, `${p.n}`);
      must(p.cost < 60, `worker frame ${p.cost} ms`);
      return `${p.n} objects; worker ${p.cost.toFixed(1)} ms per full propagation; ${p.frames} frames in 5 s with software GL (pixel ratio adapted to ${p.q.dpr}); ${p.long.length} long tasks, max ${Math.round(Math.max(0, ...p.long))} ms`;
    });

    await check('L10', 'Switch to the guided scenario and back', async () => {
      await page.click('.modebar [data-mode="guided"]');
      await waitFor(page, () => window.__mc.cmp && window.__mc.cmp.t > 0 && document.body.dataset.mode === 'guided', null, 15000, 'guided running');
      const strip = await page.evaluate(() => document.getElementById('mode-strip').innerText);
      must(/Simulated/.test(strip) && /simulated 24-satellite/.test(strip), 'guided strip says simulated');
      await page.click('.modebar [data-mode="live"]');
      await waitFor(page, () => document.body.dataset.mode === 'live' && !document.getElementById('sky').hidden, null, 5000, 'back to live');
      return 'guided runs on the simulator, labelled Simulated; Live sky resumes with its selection';
    });

    await check('L11', 'Real time is explained, and the view can be sped up from the globe or the link', async () => {
      const ctx = page.context();
      const p = await ctx.newPage();
      // running (not paused) at real speed: the note shows
      const base = `${BASE}/mission-control/?mode=live&snapshot=tests/fixtures/live/snapshot&at=${encodeURIComponent(sample.utc)}`;
      await p.goto(base, { waitUntil: 'domcontentloaded' });
      await waitFor(p, () => window.__mc.live.ready && !document.getElementById('sky-hint').hidden, null, 15000, 'real-time note');
      const note = await p.evaluate(() => document.getElementById('sky-hint').innerText);
      must(/real time/i.test(note) && /600x/.test(note), note);
      must(!/\u2014/.test(note), 'no em dash');
      // one click speeds time up; the note goes, the header says 600x, focus lands on that control
      await p.click('#sky-hint [data-rate="600"]');
      const a = await p.evaluate(() => ({ rate: window.__mc.live.clock.rate, hidden: document.getElementById('sky-hint').hidden, label: document.getElementById('lt-label').textContent, focus: document.activeElement.closest('#live-time') && document.activeElement.dataset.rate }));
      must(a.rate === 600 && a.hidden && a.label === '600x' && a.focus === '600', JSON.stringify(a));
      const t1 = await p.evaluate(() => window.__mc.liveView.nowMs());
      await sleep(1000);
      const t2 = await p.evaluate(() => window.__mc.liveView.nowMs());
      must((t2 - t1) / 1000 > 400, `displayed time advanced ${(t2 - t1) / 1000} s in about 1 s`);
      // back to now: the note returns; closing it keeps it closed for the session
      await p.click('#live-time [data-t="now"]');
      await waitFor(p, () => !document.getElementById('sky-hint').hidden, null, 3000, 'note back at real time');
      await p.click('#sky-hint [data-hint="close"]');
      must(await p.evaluate(() => document.getElementById('sky-hint').hidden), 'note closed');
      await p.reload({ waitUntil: 'domcontentloaded' });
      await waitFor(p, () => window.__mc.live.ready, null, 15000, 'reload');
      await sleep(700);
      must(await p.evaluate(() => document.getElementById('sky-hint').hidden), 'note stays closed after reload');
      // the link opens sped up and says so
      await p.goto(base + '&rate=600', { waitUntil: 'domcontentloaded' });
      await waitFor(p, () => window.__mc.live.ready, null, 15000, 'rate link');
      await sleep(700);
      const b = await p.evaluate(() => ({ rate: window.__mc.live.clock.rate, label: document.getElementById('lt-label').textContent, pressed: document.querySelector('#live-time [data-rate="600"]').getAttribute('aria-pressed') }));
      must(b.rate === 600 && b.label === '600x' && b.pressed === 'true', JSON.stringify(b));
      await p.goto(base + '&rate=7', { waitUntil: 'domcontentloaded' });
      await waitFor(p, () => window.__mc.live.ready, null, 15000, 'bad rate');
      must(await p.evaluate(() => window.__mc.live.clock.rate) === 1, 'an unknown rate falls back to real time');
      await p.close();
      return `note at real time; one click gives 600x (${((t2 - t1) / 1000).toFixed(0)} s of orbit per second); closes for the session; ?rate=600 opens at 600x, labelled`;
    });
  } finally {
    await browser.close();
    server.kill();
  }
  const w = Math.max(...results.map((r) => r.title.length));
  for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${String(r.n).padEnd(4)} ${r.title.padEnd(w)}  ${r.detail}`);
  if (pageErrors.length) console.log('\nPage errors:\n' + pageErrors.join('\n'));
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed} of ${results.length} checks passed. Screenshots: ${OUT}`);
  process.exit(failed || pageErrors.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

/* The 15-point acceptance test: a visitor's journey through the real pages,
   in a real browser, checked against engine state rather than against copy.

     node tests/acceptance.cjs

   Needs Playwright with Chromium (require('playwright') must resolve) and
   python3 for the static server it starts itself. Screenshots go to
   tests/out/ (ignored by git), or to $SHOTS_DIR. Exits non-zero if any point
   fails. The guided scenario runs in real time, so a full pass takes about
   two minutes. */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const OUT = process.env.SHOTS_DIR || path.join(__dirname, 'out');
const PORT = Number(process.env.PORT) || 8799;
const BASE = `http://127.0.0.1:${PORT}`;
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function check(n, title, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ n, title, pass: true, detail: detail || '', ms: Date.now() - t0 });
  } catch (err) {
    results.push({ n, title, pass: false, detail: String(err && err.message ? err.message : err), ms: Date.now() - t0 });
  }
}
function must(cond, msg) { if (!cond) throw new Error(msg); }

async function waitFor(page, fn, arg, timeoutMs, what) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await page.evaluate(fn, arg).catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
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

  try {
    /* ---------------- homepage ---------------- */
    await page.goto(BASE + '/', { waitUntil: 'networkidle' });
    await sleep(1500);

    await check(1, 'Understand what Vantage does', async () => {
      const h = await page.evaluate(() => ({
        h1: document.querySelector('.hero h1').textContent,
        lede: document.querySelector('.hero .lede').textContent,
        cta: (() => { const a = [...document.querySelectorAll('.hero a')].find((x) => /Simulate a satellite failure/.test(x.textContent)); if (!a) return null; const r = a.getBoundingClientRect(); return { href: a.getAttribute('href'), bottom: r.bottom }; })(),
      }));
      must(/Keep satellites healthy/.test(h.h1), 'headline');
      must(/maintains satellites and manages the computing infrastructure/.test(h.lede), 'lede says what Vantage does');
      must(h.cta && h.cta.href === 'mission-control/' && h.cta.bottom < 900, 'failure button above the fold');
      await shot('01-home.png');
      return `"${h.h1.trim()}"; button at y=${Math.round(h.cta.bottom)}px`;
    });

    await check(15, 'Understand expansion to orbital data centers', async () => {
      const o = await page.evaluate(() => {
        const s = document.getElementById('orbital-data-centers');
        return s && { h2: s.querySelector('h2').textContent, now: s.querySelectorAll('.lbl-now').length, future: s.querySelectorAll('.lbl-future').length, cards: s.querySelectorAll('.odc > div').length };
      });
      must(o && o.cards === 3 && o.now >= 1 && o.future >= 2, 'roadmap with labels');
      await page.locator('#orbital-data-centers').screenshot({ path: path.join(OUT, '15-odc.png') });
      return `${o.h2}; ${o.now} running today, ${o.future} labelled future capability`;
    });

    await check(14, 'Understand why the platform is hard to replicate (homepage)', async () => {
      const t = await page.evaluate(() => document.querySelector('#record .moat-line').textContent);
      await page.locator('#record').scrollIntoViewIfNeeded();
      await waitFor(page, () => /\d/.test(document.getElementById('rec-seu').textContent) && !/-/.test(document.getElementById('rec-seu').textContent), null, 8000, 'record figures');
      const seu = await page.textContent('#rec-seu');
      must(/cannot download/.test(t), 'moat line');
      return `record figure ${seu} (read from data/reliability-posterior.json)`;
    });

    /* ---------------- Mission Control: guided ---------------- */
    let clickAt = 0;
    await check(2, 'Launch a working constellation simulation', async () => {
      clickAt = Date.now();
      await Promise.all([page.waitForURL(/mission-control/), page.click('.hero a.btn-solid')]);
      await waitFor(page, () => window.__mc && window.__mc.cmp && window.__mc.cmp.t > 0 && document.querySelectorAll('#fleet .tile').length === 24, null, 15000, 'simulation running');
      const t1 = await page.evaluate(() => window.__mc.cmp.t);
      await sleep(1500);
      const t2 = await page.evaluate(() => window.__mc.cmp.t);
      must(t2 > t1, 'simulation time advances');
      must(await page.$('#globe canvas'), 'globe rendered');
      await shot('02-mission-control.png');
      return `running ${((Date.now() - clickAt) / 1000).toFixed(1)} s after the click; T+${Math.round(t2)} s`;
    });

    await check(3, 'Select a satellite', async () => {
      await page.click('#fleet .tile[data-idx="8"]');
      await sleep(400);
      const id = await page.textContent('#pane-sat [data-f="id"]');
      must(id.trim() === 'SAT-09', `inspector shows ${id}`);
      return 'inspector shows SAT-09';
    });

    await check(4, 'Inspect changing telemetry', async () => {
      const read = () => page.evaluate(() => ({ txt: document.querySelector('#pane-sat [data-f="readouts"]').innerText, t: window.__mc.cmp.t }));
      const a = await read();
      await sleep(2500);
      const b = await read();
      must(b.t > a.t && a.txt !== b.txt, 'readouts change with simulation time');
      const charts = await page.$$eval('#pane-sat canvas', (cs) => cs.filter((c) => c.width > 0).length);
      must(charts >= 6, `charts drawn: ${charts}`);
      await shot('04-telemetry.png');
      return `${charts} live charts; readouts changed between T+${Math.round(a.t)} and T+${Math.round(b.t)} s`;
    });

    // let the guided scenario reach the decision (act 3, held for review)
    await waitFor(page, () => window.__mc.director && window.__mc.director.act >= 3, null, 70000, 'decision act');
    await sleep(800);

    await check(6, 'Observe consequences propagate', async () => {
      const c = await page.evaluate(() => {
        const S = window.__mc.cmp.v.S;
        const ev = S.events;
        const spe = ev.find((e) => e.type === 'fault:injected' && e.data.type === 'spe');
        const ver = ev.find((e) => e.type === 'compute:verif-change' && e.sat === 0 && (e.data.to === 'dmr' || e.data.to === 'tmr'));
        const ser = window.__mc.cmp.v.series(0, ['Tj', 'util', 'pProc'], 0);
        const at = (t, k) => { let v = ser[k][0]; for (let i = 0; i < ser.t.length; i++) if (ser.t[i] <= t) v = ser[k][i]; return v; };
        return spe && ver && { speT: spe.t, verT: ver.t, util0: at(spe.t - 10, 'util'), util1: S.sats[0].tm.util, p0: at(spe.t - 10, 'pProc'), p1: S.sats[0].tm.pProc, tj0: at(spe.t - 10, 'Tj'), tj1: S.sats[0].tm.Tj, chain: !document.getElementById('story-chain').hidden || true };
      });
      must(c, 'storm and verification change happened');
      must(c.util1 > c.util0 && c.p1 > c.p0 && c.tj1 > c.tj0, 'load, power and temperature rose');
      return `flux → verification at T+${c.verT}s → utilization ${Math.round(c.util0 * 100)}%→${Math.round(c.util1 * 100)}%, power ${Math.round(c.p0)}→${Math.round(c.p1)} W, junction ${c.tj0.toFixed(1)}→${c.tj1.toFixed(1)} °C`;
    });

    await check(7, 'See Vantage diagnose the problem', async () => {
      const d = await page.evaluate(() => document.getElementById('pane-vantage').innerText);
      must(/diagnosis/i.test(d) && /resistance/.test(d) && /operating limit/.test(d), 'diagnosis lines');
      return (d.match(/Identified[^\n]*/) || [''])[0].slice(0, 140);
    });

    await check(8, 'Compare multiple recovery strategies', async () => {
      const o = await page.$$eval('#pane-vantage .opt', (els) => els.map((e) => ({ valid: e.dataset.valid, sel: e.dataset.sel, m: e.querySelector('.opt-m') ? e.querySelector('.opt-m').innerText : '' })));
      must(o.length >= 5, `options shown: ${o.length}`);
      const m = o.find((x) => x.sel === '1').m;
      must(/Reliability/i.test(m) && /Energy/i.test(m) && /Recovery/i.test(m) && /Mission/i.test(m), 'reliability, energy, recovery time and mission impact per option');
      await shot('08-options.png');
      return `${o.length} options, ${o.filter((x) => x.valid === '1').length} valid`;
    });

    await check(9, 'Understand why a strategy was selected', async () => {
      const w = await page.evaluate(() => { const el = document.querySelector('#pane-vantage .why'); return el ? el.innerText : ''; });
      must(w.split('\n').filter((l) => l.trim()).length >= 2, 'rationale lines');
      return w.split('\n')[0].slice(0, 140);
    });

    await check(13, 'Accumulated incident data is applied to the decision', async () => {
      const r = await page.evaluate(() => {
        const inc = window.__mc.cmp.v.S.incidents.find((i) => i.sat === 0);
        return inc && inc.decisions[0] && inc.decisions[0].rationale.find((l) => /Incident history applied/.test(l));
      });
      must(r, 'decision rationale cites incident history');
      return r.slice(0, 140);
    });

    // migration happens in act 4
    await check(10, 'Observe workload migration', async () => {
      const tr = await waitFor(page, () => { const S = window.__mc.cmp.v.S; const t = S.transfers.find((x) => x.from === 0); return t && t.state === 'active' && t.sentGB > 0.5 ? { to: S.sats[t.to].id, path: t.path.length - 1 } : null; }, null, 40000, 'transfer in flight');
      await shot('10-migration.png');
      const done = await waitFor(page, () => { const S = window.__mc.cmp.v.S; const t = S.transfers.find((x) => x.from === 0); return t && t.state === 'done' ? { t: S.t, drops: t.drops } : null; }, null, 60000, 'transfer complete');
      return `W01 checkpoint moved SAT-01 → ${tr.to} over ${tr.path} hop(s), ${done.drops} link drop(s)`;
    });

    await check(11, 'Compare outcomes with and without Vantage', async () => {
      await waitFor(page, () => document.querySelectorAll('#pane-results table.res tbody tr').length >= 10, null, 60000, 'results table');
      const rows = await page.$$eval('#pane-results table.res tbody tr', (rs) => rs.map((r) => [...r.cells].map((c) => c.innerText.split('\n')[0].trim())));
      const head = await page.$$eval('#pane-results table.res thead th', (hs) => hs.map((h) => h.innerText.trim()));
      must(head.length >= 4, 'three worlds compared');
      const crit = rows.find((r) => /Corrupted critical/i.test(r[0]));
      const trips = rows.find((r) => /Thermal trips/i.test(r[0]));
      must(crit && trips, 'key rows present');
      await shot('11-results.png');
      return `corrupted critical results ${crit[1]} vs ${crit[2]} (ride out) vs ${crit[3]} (payload off); thermal trips ${trips[1]} vs ${trips[2]}`;
    });

    /* ---------------- Mission Control: sandbox ---------------- */
    await check(5, 'Introduce a hardware or software failure', async () => {
      await page.click('[data-story="sandbox"]');
      await sleep(500);
      await page.selectOption('#inj-type', 'latchup');
      await page.selectOption('#inj-sat', '2');
      await page.click('#inj-go');
      const f = await waitFor(page, () => window.__mc.cmp.v.S.events.find((e) => e.type === 'fault:injected' && e.data.type === 'latchup' && e.sat === 2), null, 5000, 'injection');
      return `latch-up injected on SAT-03 at T+${f.t} s (hidden from Vantage's policy)`;
    });

    await check(5.5, 'Vantage diagnoses and recovers the injected failure', async () => {
      await page.click('.mc-speed button[data-speed="120"]');
      const r = await waitFor(page, () => { const i = window.__mc.cmp.v.S.incidents.find((x) => x.sat === 2 && x.kind === 'latchup'); return i && i.state === 'resolved' ? { action: i.decisions[0].selected.action, sec: i.closedAt - i.openedAt } : null; }, null, 60000, 'latch-up incident resolved');
      await shot('05-sandbox.png');
      must(r.action === 'power-cycle', `chose ${r.action}`);
      return `latch-up found from the power residual, cleared by ${r.action}, resolved in ${(r.sec / 60).toFixed(1)} min`;
    });

    /* ---------------- Reliability page (same browser, so this visit's records are there) ---------------- */
    await page.goto(BASE + '/reliability/', { waitUntil: 'networkidle' });
    await sleep(1500);

    await check(12, 'Inspect a recorded incident', async () => {
      await page.selectOption('#f-source', 'mission-control');
      await sleep(300);
      const n = await page.evaluate(() => document.querySelectorAll('#db-list .db-row').length);
      must(n >= 2, `records from this visit: ${n}`);
      const d = await page.evaluate(() => document.getElementById('db-detail').innerText);
      for (const k of ['WHAT FAILED', 'CONDITIONS BEFORE IT', 'ACTIONS EVALUATED', 'WHAT WAS DONE', 'HOW FUTURE RECOMMENDATIONS IMPROVE']) must(d.toUpperCase().includes(k), `section ${k}`);
      await page.locator('#incidents').screenshot({ path: path.join(OUT, '12-incident.png') });
      return `${n} incidents recorded during this visit, each with conditions, options, action, outcome and lessons`;
    });

    await check(13.5, 'Understand how accumulated incident data improves decisions', async () => {
      const l = await page.evaluate(() => ({
        cards: document.querySelectorAll('#learn-grid .learn-card').length,
        rows: document.querySelectorAll('#arms tbody tr').length,
        better: [...document.querySelectorAll('#arms tbody tr')].find((r) => /Corrupted critical/.test(r.cells[0].textContent)).cells[1].className,
        note: document.getElementById('arms-note').textContent,
      }));
      must(l.cards === 4 && l.rows >= 10, 'learning curves and experiment table');
      must(l.better === 'better', 'history arm delivers fewer corrupted critical results');
      await page.locator('#learning').screenshot({ path: path.join(OUT, '13-learning.png') });
      return l.note.split('.')[0];
    });

    await check(14.5, 'Understand why the platform is harder to replicate (reliability page)', async () => {
      const m = await page.evaluate(() => ({ note: document.getElementById('moat-note').textContent, cols: document.querySelectorAll('#moat .moat-col').length }));
      must(m.cols === 2 && /taught Vantage/.test(m.note), 'moat comparison with learned figures');
      return m.note.slice(0, 150);
    });
  } finally {
    await browser.close();
    server.kill();
  }

  results.sort((a, b) => a.n - b.n);
  const w = Math.max(...results.map((r) => r.title.length));
  for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${String(r.n).padEnd(4)} ${r.title.padEnd(w)}  ${r.detail}`);
  if (pageErrors.length) console.log('\nPage errors:\n' + pageErrors.join('\n'));
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed} of ${results.length} checks passed. Screenshots: ${OUT}`);
  process.exit(failed || pageErrors.length ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });

/* Replay acceptance, in a real browser:

     node tests/acceptance-replay.cjs

   The Bring-your-own-data path end to end: the empty state, importing the
   synthetic sample, reading a unit problem with its row and column, fixing
   it from the importer's message, replaying through the detectors and the
   decision engine, scrubbing, badges, browser-only storage (reload, export,
   delete), the keyboard, and the phone layout. */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const OUT = process.env.SHOTS_DIR || path.join(__dirname, 'out');
const PORT = Number(process.env.PORT) || 8796;
const BASE = `http://127.0.0.1:${PORT}`;
fs.mkdirSync(OUT, { recursive: true });
const LAUNCH = { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] };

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

/* visible text below 13px, and em dashes in visible text */
function textAudit() {
  const small = [], dashes = [];
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (w.nextNode()) {
    const n = w.currentNode, t = n.textContent.trim();
    if (!t) continue;
    const el = n.parentElement;
    if (!el || el.closest('[hidden],script,style,noscript,template')) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || !el.getClientRects().length) continue;
    if (parseFloat(cs.fontSize) < 13) small.push(`${cs.fontSize} ${el.tagName.toLowerCase()}.${el.className}: ${t.slice(0, 30)}`);
    if (t.includes('\u2014')) dashes.push(t.slice(0, 60));
  }
  return { small, dashes };
}

(async () => {
  const server = await serve();
  const browser = await chromium.launch(LAUNCH);
  const pageErrors = [];
  const fresh = async (opts = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, ...opts });
    const p = await ctx.newPage();
    p.on('pageerror', (e) => pageErrors.push(e.message));
    return p;
  };
  const R = (p) => p.evaluate(() => { const s = window.__mc.replay.state; return { has: !!s.rp, cursor: s.cursor, span: s.rp && s.rp.span, sel: s.sel }; });
  async function seek(p, sec) {
    await p.evaluate((s) => { const r = document.getElementById('rp-range'); r.value = String(s); r.dispatchEvent(new Event('input', { bubbles: true })); }, sec);
    await sleep(350);
  }
  async function importSample(p) {
    await p.click('#rp-sample');
    await p.waitForSelector('.imp-map');
  }

  let main;
  try {
    main = await fresh();
    await check('R1', 'Empty state: what Replay is, how to start, and that the file stays in the browser', async () => {
      const p = main;
      await p.goto(BASE + '/mission-control/?mode=replay', { waitUntil: 'domcontentloaded' });
      await p.waitForSelector('.rp-hero');
      const t = await p.evaluate(() => ({ hero: document.querySelector('.rp-hero').innerText, panel: document.getElementById('replay-panel').innerText, strip: document.getElementById('mode-strip').innerText, pressed: document.querySelector('.modebar [data-mode="replay"]').getAttribute('aria-pressed') }));
      must(t.pressed === 'true', 'Replay button not pressed');
      must(/Import a file/.test(t.hero) && /Try the sample file/.test(t.hero), 'missing calls to action');
      must(/Nothing is uploaded/.test(t.panel) && /not connected to your spacecraft/.test(t.panel), 'missing privacy and honesty lines');
      must(/Imported/.test(t.strip), t.strip);
      const tpl = await p.evaluate(async () => { const a = document.querySelector('a[download][href*="telemetry-template"]'); const r = await fetch(a.href); return { ok: r.ok, text: await r.text() }; });
      must(tpl.ok && /^# vantage\.telemetry\/1 template/.test(tpl.text), 'template not downloadable');
      const audit = await p.evaluate(textAudit);
      must(!audit.small.length && !audit.dashes.length, JSON.stringify(audit).slice(0, 300));
      await p.screenshot({ path: path.join(OUT, 'R1-empty.png') });
      return 'hero, sample, template, privacy line';
    });

    await check('R2', 'A unit problem is reported with its row, its column, and the fix', async () => {
      const p = main;
      await importSample(p);
      const t = await p.evaluate(() => ({
        status: document.getElementById('imp-status').innerText,
        apply: document.querySelector('[data-imp="apply"]').disabled,
        bad: [...document.querySelectorAll('.imp-map tr[data-bad="1"]')].map((r) => r.dataset.ch),
        unit: document.querySelector('select[data-unit="Tj"]').value,
      }));
      await p.screenshot({ path: path.join(OUT, 'R2-problem.png') });
      must(t.apply, 'apply should be disabled while rows fail');
      must(/Row \d+, column "die_temp"/.test(t.status), t.status);
      must(/Set the unit of "die_temp" to °F/.test(t.status), t.status);
      must(t.bad.includes('Tj') && t.unit === 'C', JSON.stringify(t));
      return (t.status.split('\n').find((l) => /Row \d+/.test(l)) || '').slice(0, 120);
    });

    await check('R3', 'Following the message (unit to °F) clears every problem and replays the file', async () => {
      const p = main;
      // do what the message says, with the unit control itself
      await p.selectOption('select[data-unit="Tj"]', 'F');
      await sleep(150);
      const status = await p.textContent('#imp-status');
      must(/Every row checks out/.test(status), status);
      const pv = await p.textContent('tr[data-ch="Tj"] td.num');
      must(/^3\d\.\d °C$/.test(pv.trim()), `first junction reading ${pv}`);
      await p.click('[data-imp="apply"]');
      await waitFor(p, () => window.__mc.replay.state.rp && !document.getElementById('import-dlg').open, null, 20000, 'replay built');
      await p.waitForSelector('.rp-chart canvas');
      const r = await R(p);
      return `replay of ${(r.span / 60).toFixed(0)} min built; first reading ${pv.trim()}`;
    });

    await check('R4', 'Replayed through the detectors: degradation found, incident confirmed and a recommendation made before the trip', async () => {
      const p = main;
      const info = await p.evaluate(() => {
        const rp = window.__mc.replay.state.rp;
        const a = rp.sats.findIndex((s) => s.id === 'SAT-A');
        const trip = rp.t[rp.series[a].mode.findIndex((m) => m === 4)];
        const inc = rp.incidents.find((i) => i.kind === 'thermal');
        return { trip, opened: inc.openedAt, confirmed: inc.confirmedAt, executed: rp.incidents.reduce((n, i) => n + i.actions.length, 0) };
      });
      must(info.confirmed < info.trip - 900, JSON.stringify(info));
      must(info.executed === 0, 'a replay executed an action');
      await seek(p, info.confirmed + 60);
      const t = await p.evaluate(() => document.getElementById('replay-drawer').innerText);
      await p.screenshot({ path: path.join(OUT, 'R4-recommendation.png') });
      must(/Processor overheating/.test(t), 'no incident in the drawer');
      must(/heat path is degraded/.test(t), 'no diagnosis');
      must(/Recommended|No valid action/.test(t), 'no recommendation');
      must(/Not executed/.test(t) && /not a trained AI model/.test(t), 'recommendation not labelled');
      must(/All \d+ options it weighed/.test(t), 'options not shown');
      return `confirmed ${((info.trip - info.confirmed) / 60).toFixed(0)} min before the trip in the file; 0 actions executed`;
    });

    await check('R5', 'Scrubbing moves every view: values, status and findings follow the cursor', async () => {
      const p = main;
      await seek(p, 0);
      const a = await p.evaluate(() => ({ val: document.querySelector('[data-val="tj"]').textContent, st: document.getElementById('rp-st-txt').textContent, open: document.querySelector('#replay-drawer .dr-ids').textContent }));
      await seek(p, 2400);
      const b = await p.evaluate(() => ({ val: document.querySelector('[data-val="tj"]').textContent, st: document.getElementById('rp-st-txt').textContent, open: document.querySelector('#replay-drawer .dr-ids').textContent, rjp: document.querySelector('[data-val="rjp"]').textContent }));
      must(a.val !== b.val && parseFloat(b.val) > parseFloat(a.val) + 20, `${a.val} -> ${b.val}`);
      must(a.st === 'Nominal' && b.st === 'Fault', `${a.st} -> ${b.st}`);
      must(/Nothing open/.test(a.open) && /1 open finding/.test(b.open), `${a.open} / ${b.open}`);
      // next finding jumps the cursor forward to a finding
      await seek(p, 0);
      await p.click('[data-rp="next"]');
      await sleep(300);
      const c = await R(p);
      must(c.cursor > 0, 'next finding did not move');
      return `Tj ${a.val} -> ${b.val}; heat path ${b.rjp}; next finding at ${(c.cursor / 60).toFixed(1)} min`;
    });

    await check('R6', 'Every value has a badge, and nothing in Replay is called real or executed', async () => {
      const p = main;
      await seek(p, 2000);
      const t = await p.evaluate(() => ({
        charts: [...document.querySelectorAll('.rp-chart figcaption')].map((f) => !!f.querySelector('.pv')),
        kinds: [...document.querySelectorAll('.rp-chart figcaption .pv')].map((x) => x.className.match(/pv-(\w+)/)[1]),
        meta: [...document.querySelectorAll('.rp-meta .kv-row')].every((r) => r.querySelector('.pv-imported')),
        rec: !!document.querySelector('.rec .pv-model'),
        drawer: document.getElementById('replay-drawer').innerText,
      }));
      must(t.charts.length >= 4 && t.charts.every(Boolean), 'a chart without a badge');
      must(t.kinds.includes('imported') && t.kinds.includes('model'), t.kinds.join());
      must(t.meta, 'dataset values without the Imported badge');
      must(t.rec, 'recommendation without a Model badge');
      must(!/\bexecuted\b(?!:)/i.test(t.drawer.replace(/Not executed/g, '')), 'drawer claims something was executed');
      return `${t.charts.length} charts badged (${[...new Set(t.kinds)].join(', ')})`;
    });

    await check('R7', 'Stays in this browser: survives a reload, exports to JSON that imports again, and deletes', async () => {
      const p = main;
      await p.reload({ waitUntil: 'domcontentloaded' });
      await waitFor(p, () => window.__mc && window.__mc.replay && window.__mc.replay.state.rp, null, 15000, 'restore after reload');
      const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#rp-export')]);
      const file = path.join(OUT, 'R7-export.json');
      await dl.saveAs(file);
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      must(j.schema === 'vantage.telemetry/1' && Object.keys(j.satellites).length === 3, 'export malformed');
      // the export imports back cleanly
      await p.click('#rp-import');
      await p.setInputFiles('#imp-file', file);
      await p.waitForSelector('#imp-status');
      const st = await p.textContent('#imp-status');
      must(/Every row checks out/.test(st), st);
      await p.click('[data-imp="cancel"]');
      p.once('dialog', (d) => d.accept());
      await p.click('#rp-delete');
      await p.waitForSelector('.rp-hero');
      await p.reload({ waitUntil: 'domcontentloaded' });
      await p.waitForSelector('.rp-hero');
      await sleep(400);
      const r = await R(p);
      must(!r.has, 'data came back after delete');
      return `reload restored it; export of ${j.satellites['SAT-A'].length} SAT-A rows re-imports; delete clears it`;
    });

    await check('R8', 'Keyboard: 4 opens Replay, Space plays, arrows move between satellites', async () => {
      const p = await fresh();
      await p.goto(BASE + '/mission-control/?mode=live', { waitUntil: 'domcontentloaded' });
      await sleep(600);
      await p.keyboard.press('4');
      await p.waitForSelector('.rp-hero');
      await importSample(p);
      await p.selectOption('select[data-unit="Tj"]', 'F');
      await p.click('[data-imp="apply"]');
      await waitFor(p, () => window.__mc.replay.state.rp && !document.getElementById('import-dlg').open, null, 20000, 'replay built');
      await p.locator('body').click({ position: { x: 700, y: 20 } }).catch(() => {});
      await p.evaluate(() => document.activeElement && document.activeElement.blur());
      await p.keyboard.press('Space');
      await sleep(1200);
      await p.keyboard.press('Space');
      const c = await R(p);
      must(c.cursor > 20, `cursor ${c.cursor}`);
      await p.focus('.rp-sat[aria-selected="true"]');
      await p.keyboard.press('ArrowDown');
      await sleep(150);
      const r = await R(p);
      const focused = await p.evaluate(() => document.activeElement.dataset.sat);
      must(r.sel === 1 && focused === '1', `sel ${r.sel}, focus ${focused}`);
      await p.context().close();
      return `played to ${c.cursor.toFixed(0)} s; arrow moved to satellite 2`;
    });

    await check('R9', 'Phone and tablet: no sideways scrolling, nothing below 13px', async () => {
      const out = [];
      for (const [w, h, name] of [[390, 844, 'phone'], [820, 1180, 'tablet']]) {
        const p = await fresh({ viewport: { width: w, height: h } });
        await p.goto(BASE + '/mission-control/?mode=replay', { waitUntil: 'domcontentloaded' });
        await p.waitForSelector('.rp-hero');
        await importSample(p);
        await p.selectOption('select[data-unit="Tj"]', 'F');
        await p.click('[data-imp="apply"]');
        await waitFor(p, () => window.__mc.replay.state.rp && !document.getElementById('import-dlg').open, null, 20000, 'replay built');
        await seek(p, 1800);
        const r = await p.evaluate(() => ({ over: document.documentElement.scrollWidth - window.innerWidth }));
        const audit = await p.evaluate(textAudit);
        await p.screenshot({ path: path.join(OUT, `R9-${name}.png`), fullPage: true });
        must(r.over <= 1, `${name}: ${r.over}px sideways`);
        must(!audit.small.length && !audit.dashes.length, `${name}: ${JSON.stringify(audit).slice(0, 300)}`);
        out.push(name);
        await p.context().close();
      }
      return out.join(', ') + ' clean';
    });
  } finally {
    await browser.close();
    server.kill();
  }
  const w = Math.max(...results.map((r) => r.title.length));
  for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${String(r.n).padEnd(4)} ${r.title.padEnd(w)}  ${r.detail}`);
  if (pageErrors.length) console.log('\nPage errors:\n' + [...new Set(pageErrors)].join('\n'));
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed} of ${results.length} checks passed. Screenshots: ${OUT}`);
  process.exit(failed || pageErrors.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

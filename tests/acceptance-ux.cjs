/* Design and usability acceptance, in a real browser:

     node tests/acceptance-ux.cjs

   Text floor and copy rules on every page, the homepage hero on real data,
   the first-visit tour, keyboard use, reduced motion, tablet and phone
   layouts, badges in the simulated modes, and the sandbox on real orbits. */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const OUT = process.env.SHOTS_DIR || path.join(__dirname, 'out');
const PORT = Number(process.env.PORT) || 8797;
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
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...opts });
    const p = await ctx.newPage();
    p.on('pageerror', (e) => pageErrors.push(e.message));
    return p;
  };

  try {
    await check('U1', 'No text below 13px and no em dashes, on every page', async () => {
      const pages = ['/', '/mission-control/', '/mission-control/?mode=live', '/mission-control/?mode=sandbox', '/reliability/', '/orbwatch/', '/guardian/', '/visualization/', '/contact/', '/404.html'];
      const p = await fresh();
      const bad = [];
      for (const u of pages) {
        await p.goto(BASE + u, { waitUntil: 'domcontentloaded' });
        await sleep(2500);
        const r = await p.evaluate(textAudit);
        if (r.small.length) bad.push(`${u}: ${r.small.slice(0, 3).join(' | ')}`);
        if (r.dashes.length) bad.push(`${u}: em dash in "${r.dashes[0]}"`);
      }
      await p.context().close();
      must(!bad.length, bad.join('; '));
      return `${pages.length} pages: every visible text node at 13px or more, no em dashes`;
    });

    await check('U2', 'The homepage opens on real satellites, with their source', async () => {
      const p = await fresh();
      const t0 = Date.now();
      await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await waitFor(p, () => document.getElementById('hero-sky').classList.contains('on') && !document.getElementById('hero-live').hidden, null, 15000, 'hero sky');
      const ms = Date.now() - t0;
      await sleep(1500);
      const h = await p.evaluate(() => ({
        n: window.__heroSky.objects.length,
        count: document.getElementById('hs-count').textContent,
        name: document.getElementById('hs-name').textContent,
        pos: document.getElementById('hs-pos').textContent,
        live: !!document.querySelector('#hero-live .pv-live'), model: !!document.querySelector('#hero-live .pv-model'),
        link: document.getElementById('hs-open').getAttribute('href'),
        cta: document.querySelector('.hero a.btn-solid').getAttribute('href'),
        liveCta: document.querySelector('.hero a.btn-live').getAttribute('href'),
        fine: document.querySelector('.hl-fine').textContent,
        motion: (document.querySelector('.hl-motion a') || {}).getAttribute ? document.querySelector('.hl-motion a').getAttribute('href') : null,
      }));
      await p.screenshot({ path: path.join(OUT, 'U2-hero.png') });
      must(h.n >= 1000 && /\d/.test(h.count), `${h.n} objects`);
      must(h.live && h.model, 'live and model badges');
      must(/^mission-control\/\?mode=live&norad=\d+$/.test(h.link), h.link);
      must(h.cta === 'mission-control/' && h.liveCta === 'mission-control/?mode=live', 'both entries');
      must(/not connected/.test(h.fine), 'says read-only');
      must(h.motion === 'mission-control/?mode=live&rate=600', `real-time note links to 600x: ${h.motion}`);
      await p.context().close();
      return `globe with ${h.n} real objects ${ms} ms after navigation; card: ${h.name}, ${h.pos}`;
    });

    await check('U3', 'A first-time visitor gets a skippable tour', async () => {
      const p = await fresh();
      await p.goto(BASE + '/mission-control/?tour=1', { waitUntil: 'domcontentloaded' });
      await waitFor(p, () => document.querySelector('.tour'), null, 15000, 'tour');
      const first = await p.evaluate(() => ({ h: document.querySelector('.tour h2').textContent, n: document.querySelector('.tour-n').textContent, held: window.__mc.paused }));
      await p.keyboard.press('Enter');
      const second = await p.evaluate(() => document.querySelector('.tour h2').textContent);
      await p.screenshot({ path: path.join(OUT, 'U3-tour.png') });
      await p.click('.tour-skip');
      const after = await p.evaluate(() => ({ open: !!document.querySelector('.tour'), stored: localStorage.getItem('vantage-tour'), paused: window.__mc.paused }));
      must(!after.open && after.stored === 'done', 'skip closes it for good');
      must(first.held && !after.paused, 'the story waits during the tour and resumes after');
      await p.goto(BASE + '/mission-control/', { waitUntil: 'domcontentloaded' });
      await sleep(2500);
      must(!(await p.$('.tour')), 'not shown again');
      await p.context().close();
      return `"${first.h}" (${first.n}), then "${second}"; Skip ends it and it does not return`;
    });

    await check('U4', 'Keyboard only: modes, help, fleet, selection', async () => {
      const p = await fresh();
      await p.goto(BASE + '/mission-control/?mode=sandbox', { waitUntil: 'domcontentloaded' });
      await waitFor(p, () => window.__mc && window.__mc.cmp && document.querySelectorAll('#fleet .tile').length === 24, null, 15000, 'sandbox');
      await p.focus('#fleet .tile[tabindex="0"]');
      for (let i = 0; i < 5; i++) await p.keyboard.press('ArrowRight');
      await p.keyboard.press('ArrowDown');
      await p.keyboard.press('Enter');
      await sleep(400);
      const sel = await p.evaluate(() => ({ focused: document.activeElement.getAttribute('aria-label'), id: document.querySelector('#pane-sat [data-f="id"]').textContent, stops: document.querySelectorAll('#fleet .tile[tabindex="0"]').length }));
      must(sel.id === 'SAT-10' && sel.stops === 1, `selected ${sel.id}, ${sel.stops} tab stops`);
      await p.keyboard.press('?');
      await sleep(200);
      const help = await p.evaluate(() => document.getElementById('legend-dlg').open && document.getElementById('help-body').innerText);
      must(help && /Keyboard/.test(help) && /Reduce motion/.test(help), 'help opens on ?');
      await p.keyboard.press('Escape');
      await p.keyboard.press('1');
      await waitFor(p, () => document.body.dataset.mode === 'live', null, 5000, 'Live sky on 1');
      await p.keyboard.press('2');
      await waitFor(p, () => document.body.dataset.mode === 'guided', null, 8000, 'guided on 2');
      await p.context().close();
      return `arrows and Enter select ${sel.id} ("${sel.focused}"); ? opens help; 1 and 2 switch modes`;
    });

    await check('U5', 'Reduced motion: from the system, and as a choice in Help', async () => {
      const p = await fresh({ reducedMotion: 'reduce' });
      await p.goto(BASE + '/mission-control/', { waitUntil: 'domcontentloaded' });
      await waitFor(p, () => window.__mc && window.__mc.cmp, null, 15000, 'load');
      const sys = await p.evaluate(() => document.documentElement.dataset.motion);
      await p.click('#btn-legend');
      await p.click('#help-motion');
      const chosen = await p.evaluate(() => [document.documentElement.dataset.motion, localStorage.getItem('vantage-motion')]);
      await p.context().close();
      must(sys === 'reduce' && chosen[0] === 'full' && chosen[1] === 'full', `${sys} -> ${chosen}`);
      return 'system setting honoured (reduce); unticking in Help restores motion and is remembered';
    });

    for (const [n, vp, name] of [['U6', { width: 820, height: 1180 }, 'tablet'], ['U7', { width: 390, height: 844 }, 'phone']]) {
      await check(n, `${name[0].toUpperCase() + name.slice(1)} layout: nothing overlaps or overflows`, async () => {
        const p = await fresh({ viewport: vp, isMobile: name === 'phone', hasTouch: name === 'phone' });
        const out = [];
        for (const u of ['/', '/mission-control/', '/mission-control/?mode=live&norad=25544']) {
          await p.goto(BASE + u, { waitUntil: 'domcontentloaded' });
          await sleep(3500);
          const r = await p.evaluate(() => {
            const over = document.scrollingElement.scrollWidth - innerWidth;
            const box = (s) => { const e = document.querySelector(s); if (!e || !e.getClientRects().length) return null; const b = e.getBoundingClientRect(); return { top: b.top + scrollY, bottom: b.bottom + scrollY, h: b.height }; };
            const g = box('#globe') || box('#sky'), story = box('#story'), right = box('.mc-right'), modes = box('.modebar');
            const overlap = (a, b) => a && b && a.top < b.bottom - 1 && b.top < a.bottom - 1;
            return { over, globeH: g && g.h, storyOnGlobe: overlap(g, story), rightOnGlobe: overlap(g, right), modes: !!modes };
          });
          await p.screenshot({ path: path.join(OUT, `${n}-${name}-${u.replace(/[^a-z]/g, '') || 'home'}.png`), fullPage: false });
          if (r.over > 1) out.push(`${u}: ${r.over}px wider than the screen`);
          if (u !== '/' && (!r.globeH || r.globeH < 250)) out.push(`${u}: globe ${r.globeH}px`);
          if (r.storyOnGlobe || r.rightOnGlobe) out.push(`${u}: panel over the globe`);
        }
        await p.context().close();
        must(!out.length, out.join('; '));
        return `${vp.width}x${vp.height}: home, guided and Live sky fit the width, and the globe has its own block`;
      });
    }

    await check('U8', 'Simulated modes badge every section as Simulated', async () => {
      const p = await fresh();
      await p.goto(BASE + '/mission-control/', { waitUntil: 'domcontentloaded' });
      await waitFor(p, () => window.__mc && window.__mc.cmp && window.__mc.cmp.t > 0, null, 15000, 'guided');
      const r = await p.evaluate(() => ({
        strip: !!document.querySelector('#mode-strip .pv-sim'),
        fleet: !!document.querySelector('#fleet').closest('.mc-box').querySelector('h2 .pv-sim'),
        story: !!document.querySelector('#story .pv-sim'),
        sat: !!document.querySelector('#pane-sat .sat-head .pv-sim'),
        terms: [...document.querySelectorAll('#pane-sat .term')].map((t) => t.textContent),
        live: document.querySelectorAll('.sim-only .pv-live').length,
      }));
      must(r.strip && r.fleet && r.story && r.sat, JSON.stringify(r));
      must(r.live === 0, 'no Live data badge anywhere in a simulated view');
      must(['ABFT', 'DMR', 'TMR'].every((k) => r.terms.includes(k)), `glossary terms ${r.terms}`);
      await p.context().close();
      return `strip, fleet, story and inspector badged Simulated; glossary: ${r.terms.join(', ')}`;
    });

    await check('U9', 'Sandbox on real orbits: only the orbits are real, and it says so', async () => {
      const p = await fresh();
      await p.goto(BASE + '/mission-control/?mode=sandbox&orbits=iridium', { waitUntil: 'domcontentloaded' });
      await waitFor(p, () => window.__mc && window.__mc.cmp && window.__mc.cmp.t > 0 && window.__mc.cmp.v.S.sats[0].orbitOf, null, 20000, 'seeded sandbox');
      await sleep(800);
      const r = await p.evaluate(() => ({
        alt: window.__mc.cmp.v.S.sats.reduce((a, s) => a + s.alt, 0) / 24,
        names: new Set(window.__mc.cmp.v.S.sats.map((s) => s.orbitOf.norad)).size,
        strip: document.getElementById('mode-strip').innerText,
        arch: document.querySelector('#pane-sat [data-f="arch"]').textContent,
        note: document.getElementById('sc-orbits-note').textContent,
      }));
      await p.screenshot({ path: path.join(OUT, 'U9-real-orbits.png') });
      must(r.alt > 740 && r.alt < 820 && r.names === 24, `alt ${r.alt}, ${r.names} orbits`);
      must(/real orbits/i.test(r.strip) && /everything on board is simulated/.test(r.strip) && /not connected/.test(r.strip), r.strip);
      must(/NORAD \d+/.test(r.arch), r.arch);
      await p.context().close();
      return `24 Iridium orbits at ${r.alt.toFixed(0)} km mean altitude; "${r.arch.split(' · ').pop()}"`;
    });

    await check('U10', 'Hands-on walkthrough: each step waits for the visitor, through to a decision they approve', async () => {
      const p = await fresh();
      const step = () => p.evaluate(() => window.__mc.walk.step);
      const until = async (id, ms = 30000) => waitFor(p, (x) => window.__mc.walk.step === x, id, ms, `walkthrough step ${id}`);
      await p.goto(BASE + '/mission-control/?walk=1', { waitUntil: 'domcontentloaded' });
      await until('pick');
      must(await p.evaluate(() => window.__mc.preset) === 'quiet', 'starts on a quiet constellation');
      // nothing moves on by itself: the pick step is still waiting after time passes
      await sleep(1500);
      must(await step() === 'pick', 'waits for a pick');
      const busy = await p.evaluate(() => window.__mc.cmp.v.S.sats.reduce((a, b) => (b.tm.util > a.tm.util ? b : a)).idx);
      must(new RegExp(`SAT-${String(busy + 1).padStart(2, '0')}`).test(await p.textContent('.coach-p')), 'suggests the busiest satellite');
      await p.click(`#fleet [data-idx="${busy}"]`);
      await until('read');
      await p.click('.coach [data-w="next"]');
      await until('operator');
      await p.selectOption('#sc-approval', 'operator');
      await until('inject');
      await p.click('#inj-go');
      await until('watch');
      await p.click('.mc-speed.sim-only [data-speed="120"]');
      await waitFor(p, () => !!document.querySelector('#pane-vantage [data-approve]'), null, 90000, 'a decision awaiting approval');
      must(await step() === 'decide' && /Your call/.test(await p.textContent('.coach h2')), 'asks for the approval');
      const audit = await p.evaluate(textAudit);
      must(!audit.small.length && !audit.dashes.length, `card text: ${JSON.stringify(audit).slice(0, 160)}`);
      await p.click('#pane-vantage .btn-primary[data-approve]');
      await until('results', 15000);
      await p.click('#tab-results');
      await p.click('#pane-results [data-act="project"]');
      await until('finish', 60000);
      const approved = await p.evaluate(() => (window.__mc.cmp.v.S.userLog || []).filter((e) => e.kind === 'approve').length);
      await p.screenshot({ path: path.join(OUT, 'U10-walkthrough.png') });
      await p.click('.coach [data-w="end"]');
      must(await p.evaluate(() => !document.querySelector('.coach') && localStorage.getItem('vantage-walk') === 'done'), 'ends and is remembered');
      await p.context().close();
      return `pick (busiest suggested), read, operator, inject, detection, ${approved} approval by the visitor, comparison, finish`;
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

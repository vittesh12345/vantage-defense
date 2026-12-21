/* Record the demo's scenes from the real software.

   usage: node record.cjs BASE_URL OUT_DIR SCENE...
   SCENE is one of: live, guided, incidents, replay, close
   BASE_URL serves a copy of the site made by prepare-site.sh, e.g.
   http://127.0.0.1:8822

   Every interaction is a real mouse or keyboard event on the real page.
   The only thing the recorder sets is the pace at which the fake clock
   advances per video frame (see rec-lib.cjs), which changes how long a
   stretch lasts on screen, never what the simulation does. */
const path = require('path');
const { Recorder, W, H, FPS, sleep } = require('./rec-lib.cjs');

const [BASE, OUT, ...SCENES] = process.argv.slice(2);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// the globe area between the side panels, 16:9
const GLOBE = { x: 317, y: 266, w: 832, h: 468 };

const scenes = {
  /* scenes 1 and 2: Live sky at 600x, filters, search, details, space weather */
  async live() {
    const r = await Recorder.open({ url: `${BASE}/mission-control/?mode=live&rate=600&tour=0&capture=1`, out: path.join(OUT, 'live'), log });
    await r.settle(() => window.__mc && window.__mc.live && window.__mc.live.ready);
    await r.page.evaluate(() => { const b = document.querySelector('[data-live="load-leo"]'); if (b) b.click(); });
    await r.settle(() => window.__mc.live.loaded.leo && window.__mc.live.frame && window.__mc.live.frame.flags.length > 15000);
    await r.freeze();
    await r.warm(30);
    r.cursor.x = 760; r.cursor.y = 620;
    r.zoomNow(GLOBE);
    r.mark('start');
    await r.holdSec(2.4);
    await r.zoomTo({ x: 0, y: 0, w: W, h: H }, 5.0);
    await r.holdSec(2.0);
    r.mark('s2');
    // groups: switch Starlink off
    await r.zoomTo({ x: 0, y: 70, w: 1100, h: 619 }, 1.0);
    await r.click('[data-group="starlink"]', { sec: 0.8, after: 0.7 });
    r.mark('starlink-off');
    // slow the clock to 60x so a selected satellite stays in view
    await r.zoomTo({ x: 0, y: 0, w: W, h: H }, 0.9);
    await r.click('#live-time button[data-rate="60"]', { sec: 0.7, after: 0.2 });
    r.mark('rate-60');
    // search and select the ISS
    await r.click('#sky-search', { sec: 0.6, after: 0.1 });
    await r.type('ISS', 0.08);
    await r.holdSec(0.3);
    await r.page.keyboard.press('Enter');
    r.mark('iss');
    await r.holdSec(0.4);
    await r.moveTo({ x: 1060, y: 560 }, 0.5);
    await r.zoomTo({ x: 600, y: 300, w: 1000, h: 562 }, 1.2);
    await r.holdSec(1.6);
    r.mark('sw');
    await r.zoomTo({ x: 0, y: 420, w: 1000, h: 562 }, 1.4);
    await r.holdSec(1.8);
    await r.zoomTo({ x: 0, y: 0, w: W, h: H }, 1.0);
    await r.holdSec(0.4);
    r.mark('end');
    await r.close({ state: await r.page.evaluate(() => ({ shown: window.__mc.live.visibleCount, objects: window.__mc.live.objects.length, sel: window.__mc.live.objects[window.__mc.live.sel]?.name })) });
  },

  /* scenes 3 to 7: the guided scenario, start to results */
  async guided() {
    const r = await Recorder.open({ url: `${BASE}/mission-control/?mode=live&rate=600&tour=0&capture=1`, out: path.join(OUT, 'guided'), log });
    await r.settle(() => window.__mc && window.__mc.live && window.__mc.live.ready && window.__mc.live.frame && window.__mc.live.frame.flags.length > 15000);
    await r.freeze();
    await r.warm(30);
    r.cursor.x = 900; r.cursor.y = 420; r.cursor.visible = true;
    r.mark('start');
    await r.holdSec(0.2);
    await r.moveTo('.modebar [data-mode="guided"]', 0.7);
    await r.hold(4);
    await r.page.mouse.down(); r.cursor.down = 1;
    await r.page.mouse.up();
    // the click builds the world and probes the timeline; let it land
    // before the next frame, with the clock still
    for (let i = 0; i < 400 && !(await r.page.evaluate(() => window.__mc.director && window.__mc.director.active && window.__mc.mode === 'guided')); i++) await sleep(25);
    r.mark('g0');
    // pace each act to the narration over it (see edit.py)
    const PACE = { 0: 1.08, 1: 1.1, 2: 1.0, 3: 0.7, 4: 0.85, 5: 1.0 };
    let act = 0;
    r.pace = PACE[0];
    r.onFrame = async () => {
      const a = await r.page.evaluate(() => window.__mc.director.act);
      if (a !== act) { act = a; r.pace = PACE[a] ?? 1; r.mark('act' + a); }
    };
    const actIs = (n) => r.page.evaluate((n) => window.__mc.director.act >= n, n);
    // acts 0-2: the story card and SAT-01
    await r.moveTo({ x: 1080, y: 760 }, 0.8);
    await r.zoomTo({ x: 320, y: 100, w: 960, h: 540 }, 1.5);
    await r.until(() => window.__mc.director.act >= 3, { max: 60 * 40 });
    // act 3: the decision. The card first, then the options and their
    // violations in the Vantage tab
    await r.zoomTo({ x: 300, y: 96, w: 914, h: 514 }, 1.2);
    await r.holdSec(5.0);
    await r.moveTo({ x: 1380, y: 700 }, 0.8);
    await r.zoomTo({ x: 830, y: 330, w: 770, h: 433 }, 1.2);
    await r.wheel(330, 1.6);
    await r.holdSec(1.6);
    await r.wheel(-330, 1.2);
    await r.zoomTo({ x: 830, y: 250, w: 770, h: 433 }, 0.8);
    await r.until(() => window.__mc.director.act >= 4, { max: 60 * 20 });
    // act 4: the transfer over two crosslinks
    await r.moveTo({ x: 1240, y: 640 }, 0.8);
    await r.zoomTo({ x: 330, y: 100, w: 830, h: 467 }, 1.3);
    await r.until(() => window.__mc.director.act >= 5, { max: 60 * 25 });
    // act 5: results. Downtime, shutdowns and lost inputs in the table,
    // then the energy cost in the card
    await r.until(() => !!window.__mc.lastResults, { max: 600 });
    r.mark('results');
    await r.zoomTo({ x: 870, y: 490, w: 730, h: 410 }, 1.4);
    await r.holdSec(10.5);
    await r.zoomTo({ x: 330, y: 100, w: 830, h: 467 }, 1.4);
    await r.holdSec(4.6);
    await r.zoomTo({ x: 0, y: 0, w: W, h: H }, 1.2);
    await r.holdSec(0.6);
    r.mark('end');
    const story = await r.page.evaluate(() => document.getElementById('story').innerText);
    const res = await r.page.evaluate(() => document.getElementById('pane-results').innerText);
    await r.close({ story, res });
  },

  /* scene 8a: the incident database on the Reliability page */
  async incidents() {
    const r = await Recorder.open({ url: `${BASE}/reliability/`, out: path.join(OUT, 'incidents'), log });
    await r.settle(() => !!document.querySelector('.db-row'));
    // put the database's frame just under the sticky header
    const frameTop = () => { let e = document.querySelector('.db-row'); while (e && !/INCIDENT DATABASE/.test(e.innerText || '')) e = e.parentElement; return e.getBoundingClientRect().top; };
    for (let i = 0; i < 5; i++) {
      await r.page.evaluate((f) => { const top = eval(f)(); document.documentElement.style.scrollBehavior = 'auto'; window.scrollTo({ top: scrollY + top - 92, behavior: 'instant' }); }, frameTop.toString());
      await r.settle(() => true);
    }
    await r.freeze();
    await r.warm(120);
    const top = await r.page.evaluate((f) => eval(f)(), frameTop.toString());
    log('  db frame top', top);
    r.cursor.x = 900; r.cursor.y = 640; r.cursor.visible = true;
    r.zoomNow({ x: 205, y: top - 12, w: 1190, h: 669 });
    r.mark('start');
    await r.holdSec(0.3);
    await r.click('.db-row >> nth=2', { sec: 0.9, after: 0.3 });
    r.mark('row');
    await r.moveTo({ x: 1120, y: 600 }, 0.6);
    await r.zoomTo({ x: 590, y: top + 160, w: 800, h: 450 }, 1.0);
    await r.wheel(880, 3.0);
    await r.holdSec(0.4);
    r.mark('back');
    await r.wheel(-880, 1.0);
    await r.zoomTo({ x: 780, y: top - 6, w: 730, h: 410 }, 1.0);
    await r.holdSec(2.3);
    r.mark('end');
    await r.close();
  },

  /* scene 8b: Replay on the bundled synthetic sample file */
  async replay() {
    const r = await Recorder.open({ url: `${BASE}/mission-control/?mode=replay&tour=0&capture=1`, out: path.join(OUT, 'replay'), log });
    await r.settle(() => !!document.getElementById('rp-sample'));
    await r.page.click('#rp-sample');
    await r.settle(() => !!document.querySelector('select[data-unit="Tj"]'));
    await r.page.selectOption('select[data-unit="Tj"]', 'F');
    await r.page.click('[data-imp="apply"]');
    await r.settle(() => !!document.getElementById('rp-range'));
    await r.page.evaluate(() => { const e = document.getElementById('rp-range'); e.value = '0'; e.dispatchEvent(new Event('input', { bubbles: true })); });
    await r.page.mouse.move(800, 450);
    await r.freeze();
    await r.warm(60);
    const rg = await r.box('#rp-range');
    r.cursor.x = 820; r.cursor.y = 520; r.cursor.visible = true;
    r.mark('start');
    await r.holdSec(0.3);
    await r.moveTo({ x: rg.x + 8, y: rg.y + rg.height / 2 }, 0.8);
    await r.hold(4);
    await r.drag({ x: rg.x + rg.width * 0.47, y: rg.y + rg.height / 2 }, 2.6);
    r.mark('scrubbed');
    await r.moveTo({ x: rg.x + rg.width * 0.6, y: rg.y - 120 }, 0.5);
    await r.zoomTo({ x: 870, y: 96, w: 730, h: 410 }, 1.2);
    await r.holdSec(3.0);
    r.mark('end');
    await r.close({ drawer: await r.page.evaluate(() => document.getElementById('replay-drawer').innerText.slice(0, 1500)) });
  },

  /* scene 9: the globe, for the close */
  async close() {
    const r = await Recorder.open({ url: `${BASE}/mission-control/?mode=live&rate=600&tour=0&capture=1`, out: path.join(OUT, 'close'), log });
    await r.settle(() => window.__mc && window.__mc.live && window.__mc.live.ready);
    await r.page.evaluate(() => { const b = document.querySelector('[data-live="load-leo"]'); if (b) b.click(); });
    await r.settle(() => window.__mc.live.loaded.leo && window.__mc.live.frame && window.__mc.live.frame.flags.length > 15000);
    await r.freeze();
    await r.warm(30);
    r.zoomNow(GLOBE);
    r.mark('start');
    await r.zoomTo({ x: 392, y: 308, w: 682, h: 384 }, 7.5);
    r.mark('end');
    await r.close();
  },
};

(async () => {
  for (const s of SCENES) {
    log('scene', s);
    const t0 = Date.now();
    await scenes[s]();
    log('scene', s, 'done in', ((Date.now() - t0) / 60000).toFixed(1), 'min');
  }
})().catch((e) => { console.error(e); process.exit(1); });

/* Deterministic screen recorder for the demo video.

   The page runs on Playwright's fake clock. Each video frame advances that
   clock by 1/60 s (times a per-shot pace factor), steps every CSS animation
   by the same amount, then takes a screenshot. So the software runs exactly
   as it does live, only slower in real time: nothing is pre-rendered,
   nothing is duplicated, and the simulation is never told what to do
   except through the same clicks a person would make.

   The cursor is not drawn in the page. Its position, clicks and the zoom
   rectangle for every frame go to timeline.json, and compose.py draws the
   cursor and applies the zoom while it builds the final frames. The real
   mouse is moved along the same path, so hover states are real. */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const W = 1600, H = 900, DSF = 2, FPS = 60;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ease = (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2);

class Recorder {
  static async open({ url, out, log = console.log, storage = {} }) {
    const r = new Recorder();
    r.out = out; r.log = log;
    fs.mkdirSync(out, { recursive: true });
    for (const f of fs.readdirSync(out)) if (f.endsWith('.jpg')) fs.unlinkSync(path.join(out, f));
    r.browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--hide-scrollbars'] });
    r.ctx = await r.browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: DSF, colorScheme: 'dark' });
    await r.ctx.addInitScript((st) => { for (const [k, v] of Object.entries(st)) localStorage.setItem(k, v); }, storage);
    r.page = await r.ctx.newPage();
    r.errors = [];
    r.page.on('pageerror', (e) => { r.errors.push(e.message); log('PAGE ERROR', e.message); });
    r.page.on('console', (m) => { if (m.type() === 'error') { r.errors.push(m.text()); log('console error', m.text()); } });
    await r.page.clock.install({ time: Date.now() });
    await r.page.goto(url);
    r.n = 0;
    r.pace = 1;
    r.cursor = { x: W * 0.62, y: H * 0.58, visible: false, down: 0 };
    r.zoom = { x: 0, y: 0, w: W, h: H };
    r.frames = [];
    r.marks = {};
    return r;
  }

  /* let the page load in real time (fetches, workers) while the fake clock
     ticks along, until pred() is true in the page */
  async settle(pred, { maxMs = 60000, arg } = {}) {
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      await this.page.clock.runFor(1000 / FPS);
      if (await this.page.evaluate(pred, arg).catch(() => false)) return true;
      await sleep(15);
    }
    throw new Error('settle timed out: ' + pred.toString().slice(0, 120));
  }

  /* stop free-running time: from here on, time moves only per frame */
  async freeze() {
    // the page clock keeps flowing until paused, and a busy page answers
    // late: aim a little ahead, and further if that is already past
    for (let ahead = 400; ; ahead *= 2) {
      try { await this.page.clock.pauseAt(await this.page.evaluate(() => Date.now()) + ahead); break; } catch (e) { if (ahead > 10000) throw e; }
    }
    await this.page.evaluate(() => {
      window.__vt = new WeakMap();
      window.__stepAnims = (ms) => {
        for (const a of document.getAnimations()) {
          let t = window.__vt.get(a);
          if (t == null) t = typeof a.currentTime === 'number' ? Math.min(a.currentTime, 0) : 0;
          else t += ms;
          window.__vt.set(a, t);
          try { a.pause(); a.currentTime = t; } catch { /* finished or detached */ }
        }
      };
    });
  }

  mark(name) { this.marks[name] = this.n; this.log(`  mark ${name} @ frame ${this.n} (${(this.n / FPS).toFixed(2)} s)`); }

  async shot() {
    const ms = (1000 / FPS) * this.pace;
    await this.page.clock.runFor(ms);
    await this.page.evaluate((m) => window.__stepAnims && window.__stepAnims(m), ms);
    const file = path.join(this.out, `f${String(this.n).padStart(5, '0')}.jpg`);
    await this.page.screenshot({ path: file, type: 'jpeg', quality: 93 });
    this.frames.push({ c: [+this.cursor.x.toFixed(1), +this.cursor.y.toFixed(1), this.cursor.visible ? 1 : 0, +this.cursor.down.toFixed(2)], z: [this.zoom.x, this.zoom.y, this.zoom.w, this.zoom.h].map((v) => +v.toFixed(1)) });
    this.n += 1;
    if (this.cursor.down > 0) this.cursor.down = Math.max(0, this.cursor.down - 1 / 18);
    if (this.n % 120 === 0) this.log(`  frame ${this.n}`);
    if (this.onFrame) await this.onFrame();
  }

  /* advance time without recording (to let a page settle before a shot) */
  async warm(frames) {
    for (let i = 0; i < frames; i++) {
      const ms = 1000 / FPS;
      await this.page.clock.runFor(ms);
      await this.page.evaluate((m) => window.__stepAnims && window.__stepAnims(m), ms);
    }
  }

  /* scroll with the real mouse wheel, spread over `sec` seconds */
  async wheel(dy, sec = 1) {
    const n = Math.max(1, Math.round(sec * FPS));
    let done = 0;
    for (let i = 1; i <= n; i++) {
      const want = Math.round(dy * ease(i / n));
      if (want !== done) { await this.page.mouse.wheel(0, want - done); done = want; }
      await this.shot();
    }
  }

  /* drag with the real mouse from the cursor to a point */
  async drag(to, sec = 2) {
    await this.page.mouse.down();
    this.cursor.down = 1;
    const x0 = this.cursor.x, y0 = this.cursor.y, n = Math.max(1, Math.round(sec * FPS));
    for (let i = 1; i <= n; i++) {
      const u = ease(i / n);
      this.cursor.x = x0 + (to.x - x0) * u; this.cursor.y = y0 + (to.y - y0) * u;
      if (this.cursor.down < 0.6) this.cursor.down = 0.6;
      await this.page.mouse.move(this.cursor.x, this.cursor.y);
      await this.shot();
    }
    await this.page.mouse.up();
  }

  async hold(frames) { for (let i = 0; i < frames; i++) await this.shot(); }
  async holdSec(s) { await this.hold(Math.round(s * FPS)); }

  /* keep recording until pred() is true in the page */
  async until(pred, { max = 3600, arg } = {}) {
    for (let i = 0; i < max; i++) {
      if (await this.page.evaluate(pred, arg)) return i;
      await this.shot();
    }
    throw new Error('until: not reached in ' + max + ' frames: ' + pred.toString().slice(0, 120));
  }

  async box(sel) {
    const b = await this.page.locator(sel).first().boundingBox();
    if (!b) throw new Error('no box for ' + sel);
    return b;
  }

  /* glide the cursor to a selector (or {x,y}) over `sec` seconds, moving
     the real mouse along the same path */
  async moveTo(target, sec = 0.8, { dx = 0.5, dy = 0.5 } = {}) {
    let x, y;
    if (typeof target === 'string') { const b = await this.box(target); x = b.x + b.width * dx; y = b.y + b.height * dy; } else ({ x, y } = target);
    if (!this.cursor.visible) { this.cursor.visible = true; }
    const x0 = this.cursor.x, y0 = this.cursor.y, n = Math.max(1, Math.round(sec * FPS));
    // a slight arc reads as a hand, a straight line as a robot
    const nx = -(y - y0) * 0.08, ny = (x - x0) * 0.08;
    for (let i = 1; i <= n; i++) {
      const u = ease(i / n), arc = Math.sin(Math.PI * u);
      this.cursor.x = x0 + (x - x0) * u + nx * arc;
      this.cursor.y = y0 + (y - y0) * u + ny * arc;
      await this.page.mouse.move(this.cursor.x, this.cursor.y);
      await this.shot();
    }
  }

  async click(target, { sec = 0.8, after = 0.25, opts } = {}) {
    if (target) await this.moveTo(target, sec, opts);
    await this.hold(4);
    await this.page.mouse.down();
    this.cursor.down = 1;
    await this.shot();
    await this.page.mouse.up();
    await this.holdSec(after);
  }

  async type(text, perChar = 0.07) {
    for (const ch of text) { await this.page.keyboard.type(ch); await this.hold(Math.round(perChar * FPS)); }
  }

  /* ease the zoom rectangle (CSS px, 16:9) to `to` over `sec` seconds while
     recording */
  async zoomTo(to, sec = 1.2) {
    const from = { ...this.zoom }, n = Math.max(1, Math.round(sec * FPS));
    const r = fit(to);
    for (let i = 1; i <= n; i++) {
      const u = ease(i / n);
      for (const k of ['x', 'y', 'w', 'h']) this.zoom[k] = from[k] + (r[k] - from[k]) * u;
      await this.shot();
    }
  }
  zoomNow(to) { Object.assign(this.zoom, fit(to)); }
  /* zoom toward a selector's box with some margin */
  async zoomToSel(sel, { scale = 1.35, sec = 1.2, ax = 0.5, ay = 0.5 } = {}) {
    const b = await this.box(sel);
    const w = W / scale, h = H / scale;
    await this.zoomTo({ x: b.x + b.width * ax - w / 2, y: b.y + b.height * ay - h / 2, w, h }, sec);
  }
  async zoomOut(sec = 1.2) { await this.zoomTo({ x: 0, y: 0, w: W, h: H }, sec); }

  async close(meta = {}) {
    fs.writeFileSync(path.join(this.out, 'timeline.json'), JSON.stringify({ w: W, h: H, dsf: DSF, fps: FPS, marks: this.marks, errors: this.errors, meta, frames: this.frames }));
    await this.browser.close();
    this.log(`  wrote ${this.n} frames (${(this.n / FPS).toFixed(2)} s), ${this.errors.length} page errors`);
  }
}

/* keep a zoom rectangle 16:9 and inside the page */
function fit(r) {
  let w = Math.min(W, Math.max(W / 2.2, r.w)), h = w * H / W;
  let x = Math.max(0, Math.min(W - w, r.x)), y = Math.max(0, Math.min(H - h, r.y));
  return { x, y, w, h };
}

module.exports = { Recorder, W, H, DSF, FPS, sleep };

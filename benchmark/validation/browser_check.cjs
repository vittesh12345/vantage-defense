// Browser reproduction check: opens the Historical Replay page in headless
// Chromium, runs replays in the page's worker (the browser build of the
// benchmark engine) and records whether each matches the benchmark record.
// Writes benchmark/results/validation_browser.json.
//
//   node benchmark/validation/browser_check.cjs [port]
// Needs Playwright with Chromium and a static server on the repo root
// (this script starts `python3 -m http.server` itself).
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const PORT = +(process.argv[2] || 8791);
const CASES = [
  ['S20031027', 1, 'E'], ['S20031027', 2, 'B'], ['S20011103', 3, 'D'],
  ['Q20031010', 4, 'E'], ['Q20020404', 5, 'C'], ['S20011103', 6, 'A'],
];

(async () => {
  const srv = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: REPO, stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 1200));
  const out = { cases: [], passed: true, browser: null };
  const b = await chromium.launch();
  out.browser = `chromium ${b.version()}`;
  try {
    const p = await b.newPage();
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(`http://127.0.0.1:${PORT}/historical/`, { waitUntil: 'networkidle' });
    for (const [win, seed, base] of CASES) {
      await p.selectOption('#r-win', win);
      await p.selectOption('#r-seed', String(seed));
      await p.selectOption('#r-base', base);
      await p.selectOption('#r-hw', 'orin-nx');
      await p.evaluate(() => { document.getElementById('r-out').hidden = true; document.getElementById('r-match').textContent = ''; });
      const t0 = Date.now();
      await p.click('#r-go');
      await p.waitForFunction(() => document.getElementById('r-match').textContent.length > 0 || /failed/.test(document.getElementById('r-prog').textContent), null, { timeout: 900000 });
      const tone = await p.getAttribute('#r-match', 'data-tone');
      const text = (await p.textContent('#r-match')) || (await p.textContent('#r-prog'));
      const ok = tone === 'ok';
      out.cases.push({ window: win, seed, baseline: base, reproduced: ok, seconds: (Date.now() - t0) / 1000, message: text.trim().slice(0, 200) });
      if (!ok) out.passed = false;
      console.log(win, seed, base, ok ? 'REPRODUCED' : 'NOT REPRODUCED', text.trim().slice(0, 120));
    }
    out.page_errors = errors;
    if (errors.length) out.passed = false;
  } finally {
    await b.close();
    srv.kill();
  }
  fs.writeFileSync(path.join(REPO, 'benchmark', 'results', 'validation_browser.json'), JSON.stringify(out, null, 1));
  console.log(out.passed ? 'PASSED' : 'FAILED');
  process.exit(out.passed ? 0 : 1);
})();

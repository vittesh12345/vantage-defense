/* Cross-engine reproducibility: the same seed and injections give the same
   run, bit for bit, in every JavaScript engine.

     node tests/cross-engine.cjs                   # Node, Chromium, Firefox, WebKit
     node tests/cross-engine.cjs chromium webkit   # Node and a subset

   Computes three fingerprints (tests/fingerprint.js) in Node, then in each
   browser through Playwright: sim/dmath.js over 20,000 arguments per
   function; the guided run, three worlds over one orbit (full state, metrics
   and every event); and every preset over half an orbit. Each browser must
   match Node exactly, and the first two must match the golden values.
   Needs Playwright with the browsers installed (npx playwright install
   chromium firefox webkit) and python3 for the static server it starts.
   Exits non-zero if an engine differs or cannot be launched. */
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT) || 8798;
const BASE = `http://127.0.0.1:${PORT}`;
const ALL = ['chromium', 'firefox', 'webkit'];

function serve() {
  const proc = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: ROOT, stdio: 'ignore' });
  return new Promise((resolve, reject) => {
    const end = Date.now() + 10000;
    const ping = () => http.get(BASE + '/', (res) => { res.resume(); resolve(proc); })
      .on('error', () => (Date.now() > end ? reject(new Error('server did not start')) : setTimeout(ping, 200)));
    ping();
  });
}

/* The same computation in every engine: Node runs it directly, a browser
   runs it from the local server. */
async function fingerprints(m, learned) {
  const t0 = performance.now();
  const math = m.mathFingerprint();
  const guided = m.guidedFingerprint(learned);
  const presets = m.presetFingerprints();
  return { math, guided, presets, sec: (performance.now() - t0) / 1000 };
}

function compare(name, r, ref, m) {
  const out = [];
  for (const f of Object.keys(ref.math)) if (r.math[f] !== ref.math[f]) out.push(`math: ${f}`);
  for (const f of Object.keys(m.GOLDEN_MATH)) if (r.math[f] !== m.GOLDEN_MATH[f]) out.push(`math: ${f} is not fdlibm's`);
  for (const [w, d] of Object.entries(ref.guided.worlds)) {
    for (const k of Object.keys(d)) if (r.guided.worlds[w][k] !== d[k]) out.push(`guided: ${w} ${k}`);
  }
  if (r.guided.combined !== m.GOLDEN_GUIDED) out.push(`guided: ${r.guided.combined} is not the golden ${m.GOLDEN_GUIDED}`);
  for (const p of Object.keys(ref.presets)) if (r.presets[p] !== ref.presets[p]) out.push(`preset: ${p}`);
  return out;
}

(async () => {
  const want = process.argv.slice(2).length ? process.argv.slice(2) : ALL;
  const bad = want.filter((e) => !ALL.includes(e));
  if (bad.length) { console.error(`unknown engine: ${bad.join(', ')} (choose from ${ALL.join(', ')})`); process.exit(2); }

  const m = await import(pathToFileURL(path.join(ROOT, 'tests/fingerprint.js')).href);
  const learned = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/reliability-posterior.json'), 'utf8')).posterior;
  const rows = [];
  const ref = await fingerprints(m, learned);
  rows.push({ engine: 'node', version: `${process.version} (V8 ${process.versions.v8})`, r: ref, diff: compare('node', ref, ref, m) });

  const pw = require('playwright');
  const server = await serve();
  try {
    for (const name of want) {
      let browser;
      try {
        browser = await pw[name].launch();
      } catch (e) {
        rows.push({ engine: name, error: /Executable doesn't exist|install/i.test(String(e.message)) ? `not installed: npx playwright install ${name}` : String(e.message).split('\n')[0] });
        continue;
      }
      try {
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        // a blank page on the local server's origin, so modules load from it
        await page.route(`${BASE}/__cross-engine__`, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><title>cross-engine</title>' }));
        await page.goto(`${BASE}/__cross-engine__`);
        const r = await page.evaluate(async (body) => {
          const m = await import('/tests/fingerprint.js');
          const post = await (await fetch('/data/reliability-posterior.json')).json();
          const run = new Function('return ' + body)();
          return run(m, post.posterior);
        }, fingerprints.toString());
        rows.push({ engine: name, version: browser.version(), r, diff: compare(name, r, ref, m).concat(errors.map((e) => `page error: ${e}`)) });
      } catch (e) {
        rows.push({ engine: name, error: String(e.message).split('\n')[0] });
      } finally {
        await browser.close();
      }
    }
  } finally {
    server.kill();
  }

  let ok = true;
  console.log(`golden guided fingerprint ${m.GOLDEN_GUIDED}\n`);
  for (const row of rows) {
    if (row.error) { ok = false; console.log(`${row.engine.padEnd(9)} FAIL  ${row.error}`); continue; }
    const good = row.diff.length === 0;
    ok = ok && good;
    const nPresets = Object.keys(row.r.presets).length;
    console.log(`${row.engine.padEnd(9)} ${good ? 'ok  ' : 'FAIL'}  ${row.version.padEnd(34)} guided ${row.r.guided.combined}, math ${Object.keys(row.r.math).length} functions, ${nPresets} presets, ${row.r.sec.toFixed(1)} s`);
    for (const d of row.diff) console.log(`          differs: ${d}`);
  }
  console.log(ok ? '\nAll engines computed identical runs.' : '\nEngines differ, or one could not run.');
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });

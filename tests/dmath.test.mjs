/* Tests of the deterministic math library, sim/dmath.js. Run with the engine
   tests:

     node --test tests/*.test.mjs

   They pin it to fdlibm compiled from C, bit for bit, check the special
   values ECMAScript prescribes, and keep every engine-approximated Math
   function out of sim/. tests/cross-engine.cjs runs the same fingerprint in
   Chromium, Firefox and WebKit. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import * as D from '../sim/dmath.js';
import { mathFingerprint, mathArguments, GOLDEN_MATH, MATH_FUNCTIONS } from './fingerprint.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('dmath returns what fdlibm compiled from C returns, bit for bit', () => {
  const fp = mathFingerprint();
  const wrong = MATH_FUNCTIONS.filter((f) => fp[f] !== GOLDEN_MATH[f]);
  assert.deepEqual(wrong, [], `results differ from fdlibm for: ${wrong.join(', ')}`);
});

test('dmath follows ECMAScript at special values: NaN, zeros, infinities, out of domain', () => {
  const X = [NaN, 0, -0, Infinity, -Infinity, 1, -1, 0.5, -0.5, 2, -2, 3, -3, 2.5, -2.5,
    1.5, -1.5, 5e-324, -5e-324, 1e-300, -1e-300, 1e300, -1e300, 1.7976931348623157e308];
  const special = (x) => x !== x || x === 0 || x === Infinity || x === -Infinity;
  const same = (a, b) => Object.is(a, b);
  const bad = [];
  const one = {
    exp: (x) => special(x),
    log: (x) => special(x) || x < 0 || x === 1,
    log10: (x) => special(x) || x < 0 || x === 1,
    sin: (x) => special(x),
    cos: (x) => special(x),
    asin: (x) => special(x) || Math.abs(x) > 1,
    acos: (x) => special(x) || Math.abs(x) > 1 || x === 1,
    atan: (x) => special(x),
  };
  for (const [f, defined] of Object.entries(one)) {
    for (const x of X) if (defined(x) && !same(D[f](x), Math[f](x))) bad.push(`${f}(${x}) = ${D[f](x)}, expected ${Math[f](x)}`);
  }
  for (const y of X) {
    for (const x of X) {
      if ((special(y) || special(x)) && !same(D.atan2(y, x), Math.atan2(y, x))) bad.push(`atan2(${y}, ${x}) = ${D.atan2(y, x)}, expected ${Math.atan2(y, x)}`);
      const powDefined = special(x) || special(y) || (x < 0 && !Number.isInteger(y));
      if (powDefined && !same(D.pow(x, y), Math.pow(x, y))) bad.push(`pow(${x}, ${y}) = ${D.pow(x, y)}, expected ${Math.pow(x, y)}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('dmath is within one unit in the last place of the engine\'s own Math', () => {
  const ulps = (a, b) => {
    if (Object.is(a, b) || (a !== a && b !== b)) return 0;
    const v = new DataView(new ArrayBuffer(16));
    v.setFloat64(0, a); v.setFloat64(8, b);
    const d = v.getBigInt64(0) - v.getBigInt64(8);
    return Number(d < 0n ? -d : d);
  };
  for (const f of MATH_FUNCTIONS) {
    const a = mathArguments(f, 4000);
    let worst = 0;
    for (let i = 0; i < 4000; i++) {
      const [p, q] = f === 'atan2' || f === 'pow' ? [D[f](a[2 * i], a[2 * i + 1]), Math[f](a[2 * i], a[2 * i + 1])] : [D[f](a[i]), Math[f](a[i])];
      if (Number.isFinite(p) && Math.abs(p) > 1e-300) worst = Math.max(worst, ulps(p, q));
    }
    assert.ok(worst <= 1, `${f}: ${worst} ulp from Math.${f}`);
  }
});

test('sinCos gives the bits of sin and cos from one reduction', () => {
  const out = new Float64Array(2);
  for (const f of ['sin', 'cos']) {
    const a = mathArguments(f, 5000);
    for (const x of a) {
      D.sinCos(x, out);
      assert.ok(Object.is(out[0], D.sin(x)) || (x !== x), `sinCos(${x})[0]`);
      assert.ok(Object.is(out[1], D.cos(x)) || (x !== x), `sinCos(${x})[1]`);
    }
  }
});

test('the engine calls no engine-approximated Math function and no ** operator', () => {
  const forbidden = /\bMath\s*\.\s*(exp|expm1|log|log1p|log2|log10|pow|sin|cos|tan|sinh|cosh|tanh|asin|acos|atan|atan2|asinh|acosh|atanh|cbrt|hypot|random)\b|\*\*/;
  const found = [];
  for (const file of readdirSync(join(ROOT, 'sim')).filter((f) => f.endsWith('.js') && f !== 'dmath.js')) {
    const src = readFileSync(join(ROOT, 'sim', file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')) // block comments, keeping line numbers
      .replace(/\/\/[^\n]*/g, '');                                   // line comments
    src.split('\n').forEach((line, i) => { if (forbidden.test(line)) found.push(`sim/${file}:${i + 1}: ${line.trim()}`); });
  }
  assert.deepEqual(found, [], 'use sim/dmath.js: these results differ between JavaScript engines');
});

/* Fingerprints of the math library and of simulation runs. TEST TOOL.

   A run's fingerprint hashes everything the run computes: the full state of
   each world, with every number taken by its 64-bit IEEE 754 pattern so that
   a difference in the last bit shows, its metrics, and every event as it is
   emitted (the state keeps only the most recent 4,000). The math fingerprint
   hashes what sim/dmath.js returns for tens of thousands of arguments per
   function. Both run unchanged in Node and in a browser, so every JavaScript
   engine can compute them and be compared: tests/sim.test.mjs and
   tests/dmath.test.mjs pin them to the golden values below, and
   tests/cross-engine.cjs checks that Chromium, Firefox and WebKit compute the
   same values as Node.

   The hash is two 32-bit lanes (FNV-1a and a rotate-multiply lane) over a
   canonical word stream: each step is a bijection of the lane, so one
   changed word always changes the digest. Not cryptographic; it does not
   need to be. */

import { Comparison } from '../sim/compare.js';
import { presetConfig, PRESETS, GUIDED } from '../sim/scenarios.js';
import { metrics } from '../sim/metrics.js';
import * as dmath from '../sim/dmath.js';

/* The guided run's fingerprint (guidedFingerprint().combined) with the
   committed data/reliability-posterior.json. Any change to the engine's
   behaviour, or to that file, changes it: if the change is intended, put the
   new value here. */
export const GOLDEN_GUIDED = '1238e99282f579ae';

/* What fdlibm 5.3 compiled from C (with pow's original last step, as in
   sim/dmath.js) returns for mathArguments(name, MATH_N), hashed. */
export const MATH_N = 20000;
export const GOLDEN_MATH = Object.freeze({
  exp: 'ad0030e093132dae', log: '0651bbb45256c197', log10: '0e7a2b40a3c8b523',
  sin: '87a4acc70d60ca22', cos: '44ea8f9f50e0d209', asin: '8a4e2118244abed8',
  acos: 'cede9e94e3de8a36', atan: '59261a4d4fc86bab', atan2: '25b33334898b2210',
  pow: 'a024af59e6dfa57c',
});

const F64 = new Float64Array(1);
const U32 = new Uint32Array(F64.buffer);
const LO = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? 0 : 1;
const HI = 1 - LO;

const T = { num: 1, nan: 2, str: 3, true: 4, false: 5, null: 6, undef: 7, arr: 8, obj: 9, typed: 10, map: 11, set: 12, ref: 13, other: 14 };

export class Hasher {
  constructor() { this.a = 0x811c9dc5 | 0; this.b = 0x9e3779b9 | 0; this.words = 0; }

  word(w) {
    this.a = Math.imul(this.a ^ w, 0x01000193);
    this.b = Math.imul(((this.b << 5) | (this.b >>> 27)) ^ w, 0x85ebca6b);
    this.words += 1;
  }

  number(x) {
    if (x !== x) { this.word(T.nan); return; } // NaN has no portable bit pattern
    F64[0] = x;
    this.word(T.num);
    this.word(U32[LO]);
    this.word(U32[HI]);
  }

  string(s) {
    this.word(T.str);
    this.word(s.length);
    let i = 0;
    for (; i + 1 < s.length; i += 2) this.word((s.charCodeAt(i) << 16) | s.charCodeAt(i + 1));
    if (i < s.length) this.word(s.charCodeAt(i));
  }

  /* Any value: objects by their own enumerable keys in sorted order, arrays,
     typed arrays, maps and sets in order, shared or cyclic references once. */
  value(v, seen = new Map()) {
    switch (typeof v) {
      case 'number': this.number(v); return;
      case 'string': this.string(v); return;
      case 'boolean': this.word(v ? T.true : T.false); return;
      case 'undefined': this.word(T.undef); return;
      case 'object': break;
      default: this.word(T.other); return; // functions, symbols
    }
    if (v === null) { this.word(T.null); return; }
    if (seen.has(v)) { this.word(T.ref); this.word(seen.get(v)); return; }
    seen.set(v, seen.size);
    if (ArrayBuffer.isView(v)) {
      this.word(T.typed);
      this.string(v.constructor.name);
      this.word(v.length);
      for (let i = 0; i < v.length; i++) this.number(v[i]);
    } else if (Array.isArray(v)) {
      this.word(T.arr);
      this.word(v.length);
      for (let i = 0; i < v.length; i++) this.value(v[i], seen);
    } else if (v instanceof Map) {
      this.word(T.map);
      this.word(v.size);
      for (const [k, x] of v) { this.value(k, seen); this.value(x, seen); }
    } else if (v instanceof Set) {
      this.word(T.set);
      this.word(v.size);
      for (const x of v) this.value(x, seen);
    } else {
      const keys = Object.keys(v).sort();
      this.word(T.obj);
      this.word(keys.length);
      for (const k of keys) { this.string(k); this.value(v[k], seen); }
    }
  }

  digest() {
    return (this.a >>> 0).toString(16).padStart(8, '0') + (this.b >>> 0).toString(16).padStart(8, '0');
  }
}

export function hashOf(v) {
  const h = new Hasher();
  h.value(v);
  return h.digest();
}

/* Run one scenario three ways (Vantage, ride out, payload off) for untilT
   seconds and fingerprint each world: its final state, its metrics, and
   its full event stream. `combined` covers all of it. */
export function fingerprintComparison(cfg, untilT) {
  const cmp = new Comparison(cfg);
  const worlds = { vantage: cmp.v, rideOut: cmp.b, payloadOff: cmp.p };
  const evh = {};
  for (const [name, sim] of Object.entries(worlds)) {
    const h = evh[name] = new Hasher();
    sim.on((ev) => h.value(ev));
  }
  while (cmp.t < untilT) cmp.step();
  const out = { t: cmp.t, worlds: {} };
  const all = new Hasher();
  for (const [name, sim] of Object.entries(worlds)) {
    const w = {
      state: hashOf(sim.S),
      metrics: hashOf(metrics(sim.S)),
      events: evh[name].digest(),
      eventCount: sim.S.seq,
    };
    out.worlds[name] = w;
    all.value(w);
  }
  out.combined = all.digest();
  return out;
}

/* The guided scenario as Mission Control runs it by default (incident
   history from the corpus), over one orbit. `learned` is the posterior in
   data/reliability-posterior.json. */
export function guidedFingerprint(learned) {
  return fingerprintComparison(presetConfig('guided', { learned }), GUIDED.horizonSec);
}

/* Every preset, datasheet knowledge only, over half an orbit each. */
export function presetFingerprints(untilT = 2940) {
  const out = {};
  for (const p of PRESETS) out[p.key] = fingerprintComparison(presetConfig(p.key), untilT).combined;
  return out;
}

/* ---- the math library --------------------------------------------------- */

export const MATH_FUNCTIONS = ['exp', 'log', 'log10', 'sin', 'cos', 'asin', 'acos', 'atan', 'atan2', 'pow'];
const TWO_ARGS = new Set(['atan2', 'pow']);

/* Arguments for the math fingerprint, made with exact operations only
   (integer arithmetic, bit patterns, +, -, *, /), so that every engine
   generates the same ones. Pairs are interleaved for atan2 (y, x) and
   pow (x, y). */
export function mathArguments(name, n) {
  let s = 0x9e3779b9;
  for (let i = 0; i < name.length; i++) s = Math.imul(s ^ name.charCodeAt(i), 0x01000193);
  const r = () => { // mulberry32, integer output
    s = (s + 0x6d2b79f5) | 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  const bits = (hi, lo) => { U32[HI] = hi; U32[LO] = lo; return F64[0]; };
  const any = () => bits(r(), r());
  const uni = (a, b) => a + (b - a) * (r() / 4294967296);
  const sign = (x) => (r() & 1 ? -x : x);
  // a random double with biased exponent in [e0, e1], random mantissa
  const mag = (e0, e1) => bits(((e0 + (r() % (e1 - e0 + 1))) << 20) | (r() & 0xfffff), r());
  // a few units in the last place either side of x
  const near = (x, k) => { F64[0] = x; const hi = U32[HI], lo = U32[LO]; const d = (r() % (2 * k + 1)) - k; return bits(hi + (lo + d > 0xffffffff ? 1 : lo + d < 0 ? -1 : 0), lo + d); };
  // around a branch threshold given by its high word
  const edge = (hws) => bits(hws[r() % hws.length] + (r() % 9) - 4, r());
  const SPECIAL = [0, -0, Infinity, -Infinity, NaN, 1, -1, 2, -2, 0.5, -0.5, 3, -3, 0.25, 1.5, -1.5,
    5e-324, -5e-324, 2.2250738585072014e-308, 1.7976931348623157e308, -1.7976931348623157e308,
    Math.PI, -Math.PI, Math.PI / 2, -Math.PI / 2, Math.PI / 4, Math.E, Math.LN2, 1e-300, 1e300,
    709.782712893384, -745.1332191019411, 710, -746, 1e-10, 1e22, 1e-22, 0.1, 10, 100, 1000];
  const special = () => SPECIAL[r() % SPECIAL.length];
  let fam;
  switch (name) {
    case 'exp': fam = [() => uni(-750, 750), () => uni(-2, 2), () => sign(mag(923, 1023)), () => uni(-0.01, 0.01),
      () => near((((r() % 2001) - 1000) * Math.LN2), 64), () => sign(edge([0x40862e42, 0x3fd62e42, 0x3ff0a2b2, 0x3e300000]))]; break;
    case 'log': case 'log10': fam = [() => mag(0, 2046), () => uni(0.5, 2), () => near(1, 1 << 20), () => uni(0, 1e6),
      () => mag(0, 0), () => near(1000, 1 << 12)]; break;
    case 'sin': case 'cos': fam = [() => uni(-10, 10), () => uni(-2000, 2000), () => uni(-1e6, 1e6), () => sign(mag(1043, 2046)),
      () => near(((r() % 4001) - 2000) * (Math.PI / 2), 1 << 12), () => mag(923, 1023), () => uni(0, 2 * Math.PI),
      () => near((1 + (r() % 32)) * (Math.PI / 2), 4), () => sign(edge([0x3fe921fb, 0x4002d97c, 0x413921fb, 0x3fd33333, 0x3fe90000, 0x3e400000]))]; break;
    case 'asin': case 'acos': fam = [() => uni(-1, 1), () => near(sign(1), 1 << 16), () => sign(mag(959, 1022)),
      () => sign(edge([0x3fe00000, 0x3fef3333, 0x3e400000, 0x3c600000]))]; break;
    case 'atan': fam = [() => uni(-10, 10), () => sign(mag(923, 1123)), () => sign(edge([0x44100000, 0x3fdc0000, 0x3ff30000, 0x3fe60000, 0x40038000, 0x3e400000]))]; break;
    case 'atan2': fam = [() => [any(), any()], () => [special(), special()], () => [uni(-1e4, 1e4), uni(-1e4, 1e4)], () => [uni(-1, 1), uni(-1, 1)],
      () => [sign(mag(1, 2046)), sign(mag(1, 2046))], () => [uni(-7000, 7000), 1], () => [uni(-10, 10), sign(mag(923, 1123))]]; break;
    case 'pow': fam = [() => [any(), any()], () => [special(), special()], () => [uni(0, 10), uni(-50, 50)], () => [uni(0, 2.8), 3],
      () => [uni(0, 3), uni(0, 4)], () => [-uni(0, 10), (r() % 81) - 40], () => [-uni(0, 10), uni(-5, 5)], () => [near(1, 1024), uni(-1e10, 1e10)],
      () => [mag(1, 2046), uni(-3, 3)], () => [uni(0, 2), any()], () => [2, (r() % 2201) - 1100], () => [mag(0, 0), uni(-2, 2)],
      () => [mag(1013, 1033), uni(-200, 200)]]; break;
    default: throw new Error(`no arguments for ${name}`);
  }
  const k = TWO_ARGS.has(name) ? 2 : 1;
  const out = new Float64Array(n * k);
  for (let i = 0; i < n; i++) {
    const v = i < 2 * SPECIAL.length && k === 1 ? SPECIAL[i % SPECIAL.length] : fam[r() % fam.length]();
    if (k === 1) out[i] = v; else { out[2 * i] = v[0]; out[2 * i + 1] = v[1]; }
  }
  return out;
}

/* Hash of the results of one function over its arguments. */
export function hashResults(results) {
  const h = new Hasher();
  for (let i = 0; i < results.length; i++) h.number(results[i]);
  return h.digest();
}

/* sim/dmath.js over mathArguments(name, n), every function, hashed. */
export function mathFingerprint(n = MATH_N) {
  const out = {};
  for (const name of MATH_FUNCTIONS) {
    const a = mathArguments(name, n);
    const f = dmath[name];
    const res = new Float64Array(n);
    if (TWO_ARGS.has(name)) for (let i = 0; i < n; i++) res[i] = f(a[2 * i], a[2 * i + 1]);
    else for (let i = 0; i < n; i++) res[i] = f(a[i]);
    out[name] = hashResults(res);
  }
  return out;
}

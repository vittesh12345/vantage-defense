/* Deterministic elementary functions. EXACT ARITHMETIC.

   ECMAScript fixes +, -, *, / and Math.sqrt to the bit: one IEEE 754 double
   operation, rounded to nearest, ties to even. It leaves Math.exp, Math.log,
   Math.log10, Math.pow, the ** operator, Math.sin, Math.cos, Math.atan2,
   Math.asin, Math.acos and Math.hypot "implementation-approximated", and the
   engines do differ in the last bit: Node 22 runs fdlibm with glibc's sine
   and cosine, current Chromium runs LLVM's libc, and other engines and
   platforms use other libraries. One differing bit can flip a sampled event,
   so nothing in sim/ calls those functions. It calls these.

   exp, log, log10, pow, sin, cos, asin, acos, atan and atan2 are a port of
   fdlibm 5.3, the freely distributable C library whose results Java's
   StrictMath specifies, following the C++ port in V8 line by line. sinCos
   returns sin and cos from one argument reduction, with the same bits as the
   two calls. hypot is the plain square root of the sum of squares. All of it
   uses only +, -, *, /, Math.sqrt, Math.abs, Math.floor, integer and bitwise
   operations, and reads and writes of the two 32-bit halves of a double
   through a typed array, all of which are exact in every engine. Every
   engine therefore returns the same bits, within one unit in the last place
   of the true value (fdlibm's bound).

   One deliberate difference from V8's port: pow's last step is fdlibm's
   original (z*t1)/(t1-2) - (w + z*w). V8 12.4 has the correction term in the
   denominator, which costs pow its last bit: Math.pow(0.6172839, 2.3) is
   0.3296972954960281 in Node 22, while fdlibm and the correctly rounded value
   are 0.32969729549602805.

   tests/dmath.test.mjs pins these functions to fdlibm compiled from C,
   bit for bit.

   ====================================================
   Copyright (C) 1993, 2004 by Sun Microsystems, Inc. All rights reserved.

   Developed at SunSoft, a Sun Microsystems, Inc. business.
   Permission to use, copy, modify, and distribute this
   software is freely granted, provided that this notice
   is preserved.
   ==================================================== */

/* ---- the two 32-bit halves of a double ---------------------------------- */

const F64 = new Float64Array(1);
const I32 = new Int32Array(F64.buffer);
const U32 = new Uint32Array(F64.buffer);
const HI = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? 1 : 0; // index of the high word
const LO = 1 - HI;

function highWord(x) { F64[0] = x; return I32[HI]; }
function lowWord(x) { F64[0] = x; return U32[LO]; }
function setHighWord(x, hi) { F64[0] = x; I32[HI] = hi; return F64[0]; }
function setLowWord(x, lo) { F64[0] = x; U32[LO] = lo; return F64[0]; }
function fromWords(hi, lo) { I32[HI] = hi; U32[LO] = lo; return F64[0]; }

const TWO24 = 16777216;
const TWON24 = 5.960464477539063e-8;
const TWO53 = 9007199254740992;
const TWO54 = 18014398509481984;
const TWOM54 = 5.551115123125783e-17;
const TWO1023 = 8.98846567431158e+307;
const TWOM1000 = 9.332636185032189e-302;

/* x * 2^n, rounded once (s_scalbn.c). */
function scalbn(x, n) {
  F64[0] = x;
  let hx = I32[HI];
  const lx = U32[LO];
  let k = (hx & 0x7ff00000) >> 20;
  if (k === 0) {
    if ((lx | (hx & 0x7fffffff)) === 0) return x; // +-0
    x *= TWO54;
    hx = highWord(x);
    k = ((hx & 0x7ff00000) >> 20) - 54;
    if (n < -50000) return x < 0 ? -0 : 0;
  }
  if (k === 0x7ff) return x + x; // NaN or Inf
  k += n;
  if (k > 0x7fe) return x < 0 ? -Infinity : Infinity;
  if (k > 0) return setHighWord(x, (hx & 0x800fffff) | (k << 20));
  if (k <= -54) {
    if (n > 50000) return x < 0 ? -Infinity : Infinity;
    return x < 0 ? -0 : 0;
  }
  k += 54; // subnormal result
  return setHighWord(x, (hx & 0x800fffff) | (k << 20)) * TWOM54;
}

/* ---- exp ---------------------------------------------------------------- */

const LN2_HI = 0.6931471803691238;      // 0x3FE62E42 FEE00000
const LN2_LO = 1.9082149292705877e-10;  // 0x3DEA39EF 35793C76
const INVLN2 = 1.4426950408889634;      // 0x3FF71547 652B82FE
const P1 = 0.16666666666666602;         // 0x3FC55555 5555553E
const P2 = -0.0027777777777015593;      // 0xBF66C16C 16BEBD93
const P3 = 6.613756321437934e-5;        // 0x3F11566A AF25DE2C
const P4 = -1.6533902205465252e-6;      // 0xBEBBBD41 C5D26BF1
const P5 = 4.1381367970572385e-8;       // 0x3E663769 72BEA4D0
const O_THRESHOLD = 709.782712893384;   // 0x40862E42 FEFA39EF
const U_THRESHOLD = -745.1332191019411; // 0xC0874910 D52D3051
const E = 2.718281828459045;            // 0x4005BF0A 8B145769

export function exp(x) {
  let hx = highWord(x);
  const xsb = hx >>> 31; // sign of x
  hx &= 0x7fffffff;
  let hi = 0, lo = 0, k = 0;
  if (hx >= 0x40862e42) { // |x| >= 709.78...
    if (hx >= 0x7ff00000) {
      if (((hx & 0xfffff) | lowWord(x)) !== 0) return x + x; // NaN
      return xsb === 0 ? x : 0; // exp(+-inf) = {inf, 0}
    }
    if (x > O_THRESHOLD) return Infinity;
    if (x < U_THRESHOLD) return 0;
  }
  if (hx > 0x3fd62e42) { // |x| > 0.5 ln2
    if (hx < 0x3ff0a2b2) { // and |x| < 1.5 ln2
      if (x === 1) return E; // as V8: the formula misses e by one bit
      if (xsb === 0) { hi = x - LN2_HI; lo = LN2_LO; k = 1; } else { hi = x + LN2_HI; lo = -LN2_LO; k = -1; }
    } else {
      k = (INVLN2 * x + (xsb === 0 ? 0.5 : -0.5)) | 0;
      hi = x - k * LN2_HI; // exact
      lo = k * LN2_LO;
    }
    x = hi - lo;
  } else if (hx < 0x3e300000) { // |x| < 2^-28
    return 1 + x;
  }
  const t = x * x;
  const c = x - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
  if (k === 0) return 1 - ((x * c) / (c - 2) - x);
  const y = 1 - ((lo - (x * c) / (2 - c)) - hi);
  if (k >= -1021) {
    if (k === 1024) return y * 2 * TWO1023;
    return y * fromWords(0x3ff00000 + (k << 20), 0);
  }
  return y * fromWords(0x3ff00000 + ((k + 1000) << 20), 0) * TWOM1000;
}

/* ---- log, log10 --------------------------------------------------------- */

const LG1 = 0.6666666666666735;  // 0x3FE55555 55555593
const LG2 = 0.3999999999940942;  // 0x3FD99999 9997FA04
const LG3 = 0.2857142874366239;  // 0x3FD24924 94229359
const LG4 = 0.22222198432149784; // 0x3FCC71C5 1D8E78AF
const LG5 = 0.1818357216161805;  // 0x3FC74664 96CB03DE
const LG6 = 0.15313837699209373; // 0x3FC39A09 D078C69F
const LG7 = 0.14798198605116586; // 0x3FC2F112 DF3E5244

export function log(x) {
  F64[0] = x;
  let hx = I32[HI];
  const lx = U32[LO];
  let k = 0;
  if (hx < 0x00100000) { // x < 2^-1022
    if (((hx & 0x7fffffff) | lx) === 0) return -Infinity; // log(+-0)
    if (hx < 0) return NaN; // log(negative)
    k -= 54;
    x *= TWO54; // subnormal: scale up
    hx = highWord(x);
  }
  if (hx >= 0x7ff00000) return x + x;
  k += (hx >> 20) - 1023;
  hx &= 0x000fffff;
  let i = (hx + 0x95f64) & 0x100000;
  x = setHighWord(x, hx | (i ^ 0x3ff00000)); // normalize x or x/2
  k += i >> 20;
  const f = x - 1;
  if ((0x000fffff & (2 + hx)) < 3) { // -2^-20 <= f < 2^-20
    if (f === 0) {
      if (k === 0) return 0;
      return k * LN2_HI + k * LN2_LO;
    }
    const R = f * f * (0.5 - 0.3333333333333333 * f);
    if (k === 0) return f - R;
    return k * LN2_HI - ((R - k * LN2_LO) - f);
  }
  const s = f / (2 + f);
  const z = s * s;
  i = hx - 0x6147a;
  const w = z * z;
  const j = 0x6b851 - hx;
  const t1 = w * (LG2 + w * (LG4 + w * LG6));
  const t2 = z * (LG1 + w * (LG3 + w * (LG5 + w * LG7)));
  i |= j;
  const R = t2 + t1;
  if (i > 0) {
    const hfsq = 0.5 * f * f;
    if (k === 0) return f - (hfsq - s * (hfsq + R));
    return k * LN2_HI - ((hfsq - (s * (hfsq + R) + k * LN2_LO)) - f);
  }
  if (k === 0) return f - s * (f - R);
  return k * LN2_HI - ((s * (f - R) - k * LN2_LO) - f);
}

const IVLN10 = 0.4342944819032518;      // 0x3FDBCB7B 1526E50E
const LOG10_2HI = 0.30102999566361177;  // 0x3FD34413 509F6000
const LOG10_2LO = 3.694239077158931e-13; // 0x3D59FEF3 11F12B36

export function log10(x) {
  F64[0] = x;
  let hx = I32[HI];
  let lx = U32[LO];
  let k = 0;
  if (hx < 0x00100000) { // x < 2^-1022
    if (((hx & 0x7fffffff) | lx) === 0) return -Infinity;
    if (hx < 0) return NaN;
    k -= 54;
    x *= TWO54;
    F64[0] = x; hx = I32[HI]; lx = U32[LO];
  }
  if (hx >= 0x7ff00000) return x + x;
  if (hx === 0x3ff00000 && lx === 0) return 0; // log10(1) = +0
  k += (hx >> 20) - 1023;
  const i = k >>> 31; // 1 when k < 0
  hx = (hx & 0x000fffff) | ((0x3ff - i) << 20);
  const y = k + i;
  x = fromWords(hx, lx);
  const z = y * LOG10_2LO + IVLN10 * log(x);
  return z + y * LOG10_2HI;
}

/* ---- pow ---------------------------------------------------------------- */

const DP_H1 = 0.5849624872207642;      // 0x3FE2B803 40000000
const DP_L1 = 1.350039202129749e-8;    // 0x3E4CFDEB 43CFD006
const L1 = 0.5999999999999946;         // 0x3FE33333 33333303
const L2 = 0.4285714285785502;         // 0x3FDB6DB6 DB6FABFF
const L3 = 0.33333332981837743;        // 0x3FD55555 518F264D
const L4 = 0.272728123808534;          // 0x3FD17460 A91D4101
const L5 = 0.23066074577556175;        // 0x3FCD864A 93C9DB65
const L6 = 0.20697501780033842;        // 0x3FCA7E28 4A454EEF
const LG2P = 0.6931471805599453;       // 0x3FE62E42 FEFA39EF
const LG2_H = 0.6931471824645996;      // 0x3FE62E43 00000000
const LG2_L = -1.904654299957768e-9;   // 0xBE205C61 0CA86C39
const OVT = 8.008566259537294e-17;     // -(1024 - log2(overflow + 0.5 ulp))
const CP = 0.9617966939259756;         // 0x3FEEC709 DC3A03FD, 2/(3 ln2)
const CP_H = 0.9617967009544373;       // 0x3FEEC709 E0000000
const CP_L = -7.028461650952758e-9;    // 0xBE3E2FE0 145B01F5
const IVLN2_H = 1.4426950216293335;    // 0x3FF71547 60000000
const IVLN2_L = 1.9259629911266175e-8; // 0x3E54AE0B F85DDF44

export function pow(x, y) {
  F64[0] = x;
  const hx = I32[HI];
  const lx = U32[LO];
  F64[0] = y;
  const hy = I32[HI];
  const ly = U32[LO];
  let ix = hx & 0x7fffffff;
  const iy = hy & 0x7fffffff;
  let j, k;

  if ((iy | ly) === 0) return 1; // x**0 = 1
  if (x !== x || y !== y) return x + y; // NaN

  // yisint: 0 when y is not an integer, 1 when odd, 2 when even
  let yisint = 0;
  if (hx < 0) {
    if (iy >= 0x43400000) yisint = 2;
    else if (iy >= 0x3ff00000) {
      k = (iy >> 20) - 0x3ff;
      if (k > 20) {
        j = ly >>> (52 - k);
        if ((j << (52 - k)) === (ly | 0)) yisint = 2 - (j & 1);
      } else if (ly === 0) {
        j = iy >> (20 - k);
        if ((j << (20 - k)) === iy) yisint = 2 - (j & 1);
      }
    }
  }

  if (ly === 0) {
    if (iy === 0x7ff00000) { // y is +-inf
      if (((ix - 0x3ff00000) | lx) === 0) return y - y; // (+-1)**+-inf is NaN
      if (ix >= 0x3ff00000) return hy >= 0 ? y : 0;     // (|x|>1)**+-inf = inf, 0
      return hy < 0 ? -y : 0;                            // (|x|<1)**-,+inf = inf, 0
    }
    if (iy === 0x3ff00000) return hy < 0 ? 1 / x : x; // y is +-1
    if (hy === 0x40000000) return x * x; // y is 2
    if (hy === 0x3fe00000 && hx >= 0) return Math.sqrt(x); // y is 0.5, x >= +0
  }

  let ax = Math.abs(x);
  if (lx === 0 && (ix === 0x7ff00000 || ix === 0 || ix === 0x3ff00000)) { // x is +-0, +-inf, +-1
    let z = ax;
    if (hy < 0) z = 1 / z;
    if (hx < 0) {
      if (((ix - 0x3ff00000) | yisint) === 0) z = NaN; // (-1)**non-int
      else if (yisint === 1) z = -z; // (x<0)**odd = -(|x|**odd)
    }
    return z;
  }

  let n = (hx >> 31) + 1;
  if ((n | yisint) === 0) return NaN; // (x<0)**(non-int)
  const s = (n | (yisint - 1)) === 0 ? -1 : 1; // sign of the result

  let t1, t2;
  if (iy > 0x41e00000) { // |y| > 2^31
    if (iy > 0x43f00000) { // |y| > 2^64: must overflow or underflow
      if (ix <= 0x3fefffff) return hy < 0 ? Infinity : 0;
      if (ix >= 0x3ff00000) return hy > 0 ? Infinity : 0;
    }
    if (ix < 0x3fefffff) return hy < 0 ? s * Infinity : s * 0;
    if (ix > 0x3ff00000) return hy > 0 ? s * Infinity : s * 0;
    // |1-x| <= 2^-20: log(x) by x - x^2/2 + x^3/3 - x^4/4
    const t = ax - 1;
    const w = (t * t) * (0.5 - t * (0.3333333333333333 - t * 0.25));
    const u = IVLN2_H * t;
    const v = t * IVLN2_L - w * INVLN2;
    t1 = setLowWord(u + v, 0);
    t2 = v - (t1 - u);
  } else {
    n = 0;
    if (ix < 0x00100000) { // subnormal x
      ax *= TWO53;
      n -= 53;
      ix = highWord(ax);
    }
    n += (ix >> 20) - 0x3ff;
    j = ix & 0x000fffff;
    ix = j | 0x3ff00000; // normalize
    if (j <= 0x3988e) k = 0; // |x| < sqrt(3/2)
    else if (j < 0xbb67a) k = 1; // |x| < sqrt(3)
    else { k = 0; n += 1; ix -= 0x00100000; }
    ax = setHighWord(ax, ix);

    // ss = s_h + s_l = (x-1)/(x+1) or (x-1.5)/(x+1.5)
    const bp = k === 0 ? 1 : 1.5;
    let u = ax - bp;
    let v = 1 / (ax + bp);
    const ss = u * v;
    const sH = setLowWord(ss, 0);
    let tH = fromWords(((ix >> 1) | 0x20000000) + 0x00080000 + (k << 18), 0);
    let tL = ax - (tH - bp);
    const sL = v * ((u - sH * tH) - sH * tL);
    // log(ax)
    let s2 = ss * ss;
    let r = s2 * s2 * (L1 + s2 * (L2 + s2 * (L3 + s2 * (L4 + s2 * (L5 + s2 * L6)))));
    r += sL * (sH + ss);
    s2 = sH * sH;
    tH = setLowWord(3 + s2 + r, 0);
    tL = r - ((tH - 3) - s2);
    // u + v = ss * (1 + ...)
    u = sH * tH;
    v = sL * tH + tL * ss;
    // 2/(3 log2) * (ss + ...)
    const pH = setLowWord(u + v, 0);
    const pL = v - (pH - u);
    const zH = CP_H * pH;
    const zL = CP_L * pH + pL * CP + (k === 0 ? 0 : DP_L1);
    // log2(ax) = (ss + ...) * 2/(3 log2) = n + dp_h + z_h + z_l
    const dpH = k === 0 ? 0 : DP_H1;
    t1 = setLowWord(((zH + zL) + dpH) + n, 0);
    t2 = zL - (((t1 - n) - dpH) - zH);
  }

  // (y1 + y2) * (t1 + t2), with y split
  const y1 = setLowWord(y, 0);
  const pL = (y - y1) * t1 + y * t2;
  let pH = y1 * t1;
  let z = pL + pH;
  F64[0] = z;
  j = I32[HI];
  let i = I32[LO];
  if (j >= 0x40900000) { // z >= 1024
    if (((j - 0x40900000) | i) !== 0) return s * Infinity; // z > 1024
    if (pL + OVT > z - pH) return s * Infinity;
  } else if ((j & 0x7fffffff) >= 0x4090cc00) { // z <= -1075
    if (((j - 0xc090cc00) | i) !== 0) return s * 0; // z < -1075
    if (pL <= z - pH) return s * 0;
  }

  // 2**(pH + pL)
  i = j & 0x7fffffff;
  k = (i >> 20) - 0x3ff;
  n = 0;
  if (i > 0x3fe00000) { // |z| > 0.5: n = [z + 0.5]
    n = j + (0x00100000 >> (k + 1));
    k = ((n & 0x7fffffff) >> 20) - 0x3ff;
    const t = fromWords(n & ~(0x000fffff >> k), 0);
    n = ((n & 0x000fffff) | 0x00100000) >> (20 - k);
    if (j < 0) n = -n;
    pH -= t;
  }
  let t = setLowWord(pL + pH, 0);
  const u = t * LG2_H;
  const v = (pL - (t - pH)) * LG2P + t * LG2_L;
  z = u + v;
  const w = v - (z - u);
  t = z * z;
  t1 = z - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
  const r = (z * t1) / (t1 - 2) - (w + z * w); // fdlibm; V8 12.4 differs here
  z = 1 - (r - z);
  j = highWord(z) + (n << 20);
  if ((j >> 20) <= 0) z = scalbn(z, n); // subnormal output
  else z = setHighWord(z, j);
  return s * z;
}

/* ---- sin, cos: reduction by pi/2 and the kernels on [-pi/4, pi/4] ------- */

const INVPIO2 = 0.6366197723675814;       // 0x3FE45F30 6DC9C883, 53 bits of 2/pi
const PIO2_1 = 1.5707963267341256;        // 0x3FF921FB 54400000, first 33 bits of pi/2
const PIO2_1T = 6.077100506506192e-11;    // 0x3DD0B461 1A626331, pi/2 - PIO2_1
const PIO2_2 = 6.077100506303966e-11;     // 0x3DD0B461 1A600000, second 33 bits
const PIO2_2T = 2.0222662487959506e-21;   // 0x3BA3198A 2E037073, pi/2 - (PIO2_1 + PIO2_2)
const PIO2_3 = 2.0222662487111665e-21;    // 0x3BA3198A 2E000000, third 33 bits
const PIO2_3T = 8.4784276603689e-32;      // 0x397B839A 252049C1, pi/2 - (PIO2_1 + PIO2_2 + PIO2_3)

/* High words of n*pi/2 for n = 1..32: a cheap test for cancellation. */
const NPIO2_HW = new Int32Array([
  0x3ff921fb, 0x400921fb, 0x4012d97c, 0x401921fb, 0x401f6a7a, 0x4022d97c,
  0x4025fdbb, 0x402921fb, 0x402c463a, 0x402f6a7a, 0x4031475c, 0x4032d97c,
  0x40346b9c, 0x4035fdbb, 0x40378fdb, 0x403921fb, 0x403ab41b, 0x403c463a,
  0x403dd85a, 0x403f6a7a, 0x40407e4c, 0x4041475c, 0x4042106c, 0x4042d97c,
  0x4043a28c, 0x40446b9c, 0x404534ac, 0x4045fdbb, 0x4046c6cb, 0x40478fdb,
  0x404858eb, 0x404921fb,
]);

/* 2/pi in 24-bit chunks: 396 hex digits. */
const IPIO2 = new Int32Array([
  0xa2f983, 0x6e4e44, 0x1529fc, 0x2757d1, 0xf534dd, 0xc0db62, 0x95993c,
  0x439041, 0xfe5163, 0xabdebb, 0xc561b7, 0x246e3a, 0x424dd2, 0xe00649,
  0x2eea09, 0xd1921c, 0xfe1deb, 0x1cb129, 0xa73ee8, 0x8235f5, 0x2ebb44,
  0x84e99c, 0x7026b4, 0x5f7e41, 0x3991d6, 0x398353, 0x39f49c, 0x845f8b,
  0xbdf928, 0x3b1ff8, 0x97ffde, 0x05980f, 0xef2f11, 0x8b5a0a, 0x6d1f6d,
  0x367ecf, 0x27cb09, 0xb74f46, 0x3f669e, 0x5fea2d, 0x7527ba, 0xc7ebe5,
  0xf17b3d, 0x0739f7, 0x8a5292, 0xea6bfb, 0x5fb11f, 0x8d5d08, 0x560330,
  0x46fc7b, 0x6babf0, 0xcfbc20, 0x9af436, 0x1da9e3, 0x91615e, 0xe61b08,
  0x659985, 0x5f14a0, 0x68408d, 0xffd880, 0x4d7327, 0x310606, 0x1556ca,
  0x73a8c9, 0x60e27b, 0xc08c6b,
]);

/* pi/2 in 24-bit chunks. */
const PIO2 = new Float64Array([
  1.570796251296997,      // 0x3FF921FB 40000000
  7.549789415861596e-8,   // 0x3E74442D 00000000
  5.390302529957765e-15,  // 0x3CF84698 80000000
  3.282003415807913e-22,  // 0x3B78CC51 60000000
  1.270655753080676e-29,  // 0x39F01B83 80000000
  1.2293330898111133e-36, // 0x387A2520 40000000
  2.7337005381646456e-44, // 0x36E38222 80000000
  2.1674168387780482e-51, // 0x3569F31D 00000000
]);

/* The reduced argument: x - n*pi/2 = RY[0] + RY[1]. */
const RY = new Float64Array(2);
const TX = new Float64Array(3);
const IQ = new Int32Array(20);
const FF = new Float64Array(20);
const FQ = new Float64Array(20);
const QQ = new Float64Array(20);

/* Payne-Hanek reduction for |x| >= 2^19 * pi/2 (k_rem_pio2.c, 64-bit
   precision as fdlibm's rem_pio2 asks for). x holds nx 24-bit pieces of the
   argument, e0 the exponent of the first. Returns n mod 8. */
function kernelRemPio2(x, e0, nx) {
  const jk = 4, jp = 4;
  const jx = nx - 1;
  let jv = ((e0 - 3) / 24) | 0;
  if (jv < 0) jv = 0;
  let q0 = e0 - 24 * (jv + 1);

  // FF[0..jx+jk] = IPIO2[jv-jx .. jv+jk]
  for (let i = 0, j = jv - jx; i <= jx + jk; i++, j++) FF[i] = j < 0 ? 0 : IPIO2[j];
  // QQ[0..jk]
  for (let i = 0; i <= jk; i++) {
    let fw = 0;
    for (let j = 0; j <= jx; j++) fw += x[j] * FF[jx + i - j];
    QQ[i] = fw;
  }

  let jz = jk;
  let z, n, ih;
  for (;;) {
    // distill QQ into IQ, reversed
    z = QQ[jz];
    for (let i = 0, j = jz; j > 0; i++, j--) {
      const fw = (TWON24 * z) | 0;
      IQ[i] = (z - TWO24 * fw) | 0;
      z = QQ[j - 1] + fw;
    }
    // n
    z = scalbn(z, q0);
    z -= 8 * Math.floor(z * 0.125); // drop multiples of 8
    n = z | 0;
    z -= n;
    ih = 0;
    if (q0 > 0) { // IQ[jz-1] is needed to determine n
      const i = IQ[jz - 1] >> (24 - q0);
      n += i;
      IQ[jz - 1] -= i << (24 - q0);
      ih = IQ[jz - 1] >> (23 - q0);
    } else if (q0 === 0) {
      ih = IQ[jz - 1] >> 23;
    } else if (z >= 0.5) {
      ih = 2;
    }
    if (ih > 0) { // q > 0.5
      n += 1;
      let carry = 0;
      for (let i = 0; i < jz; i++) { // 1 - q
        const j = IQ[i];
        if (carry === 0) {
          if (j !== 0) { carry = 1; IQ[i] = 0x1000000 - j; }
        } else {
          IQ[i] = 0xffffff - j;
        }
      }
      if (q0 === 1) IQ[jz - 1] &= 0x7fffff;
      else if (q0 === 2) IQ[jz - 1] &= 0x3fffff;
      if (ih === 2) {
        z = 1 - z;
        if (carry !== 0) z -= scalbn(1, q0);
      }
    }
    // recompute with more terms if the fraction cancelled
    if (z === 0) {
      let j = 0;
      for (let i = jz - 1; i >= jk; i--) j |= IQ[i];
      if (j === 0) {
        let k = 1;
        while (jk >= k && IQ[jk - k] === 0) k++;
        for (let i = jz + 1; i <= jz + k; i++) {
          FF[jx + i] = IPIO2[jv + i];
          let fw = 0;
          for (let jj = 0; jj <= jx; jj++) fw += x[jj] * FF[jx + i - jj];
          QQ[i] = fw;
        }
        jz += k;
        continue;
      }
    }
    break;
  }

  // chop off zero terms
  if (z === 0) {
    jz -= 1;
    q0 -= 24;
    while (IQ[jz] === 0) { jz--; q0 -= 24; }
  } else { // break z into 24-bit pieces if needed
    z = scalbn(z, -q0);
    if (z >= TWO24) {
      const fw = (TWON24 * z) | 0;
      IQ[jz] = z - TWO24 * fw;
      jz += 1;
      q0 += 24;
      IQ[jz] = fw;
    } else {
      IQ[jz] = z;
    }
  }

  // integer chunks to floating point
  let fw = scalbn(1, q0);
  for (let i = jz; i >= 0; i--) { QQ[i] = fw * IQ[i]; fw *= TWON24; }
  // PIO2[0..jp] * QQ[jz..0]
  for (let i = jz; i >= 0; i--) {
    fw = 0;
    for (let k = 0; k <= jp && k <= jz - i; k++) fw += PIO2[k] * QQ[i + k];
    FQ[jz - i] = fw;
  }
  // compress FQ into RY
  fw = 0;
  for (let i = jz; i >= 0; i--) fw += FQ[i];
  RY[0] = ih === 0 ? fw : -fw;
  fw = FQ[0] - fw;
  for (let i = 1; i <= jz; i++) fw += FQ[i];
  RY[1] = ih === 0 ? fw : -fw;
  return n & 7;
}

/* x - n*pi/2 into RY[0] + RY[1]; returns n (e_rem_pio2.c). hx is the high
   word of x, and |x| > pi/4. */
function remPio2(x, hx) {
  const ix = hx & 0x7fffffff;
  if (ix < 0x4002d97c) { // |x| < 3pi/4: n = +-1
    if (hx > 0) {
      let z = x - PIO2_1;
      if (ix !== 0x3ff921fb) { // 33+53 bits of pi are enough
        RY[0] = z - PIO2_1T;
        RY[1] = (z - RY[0]) - PIO2_1T;
      } else { // near pi/2: 33+33+53 bits
        z -= PIO2_2;
        RY[0] = z - PIO2_2T;
        RY[1] = (z - RY[0]) - PIO2_2T;
      }
      return 1;
    }
    let z = x + PIO2_1;
    if (ix !== 0x3ff921fb) {
      RY[0] = z + PIO2_1T;
      RY[1] = (z - RY[0]) + PIO2_1T;
    } else {
      z += PIO2_2;
      RY[0] = z + PIO2_2T;
      RY[1] = (z - RY[0]) + PIO2_2T;
    }
    return -1;
  }
  if (ix <= 0x413921fb) { // |x| <= 2^19 pi/2: medium size
    const t = Math.abs(x);
    const n = (t * INVPIO2 + 0.5) | 0;
    let r = t - n * PIO2_1;
    let w = n * PIO2_1T; // first round, good to 85 bits
    let y0 = r - w;
    if (n >= 32 || ix === NPIO2_HW[n - 1]) { // possible cancellation
      const j = ix >> 20;
      let i = j - ((highWord(y0) >> 20) & 0x7ff);
      if (i > 16) { // second iteration, good to 118 bits
        let tt = r;
        w = n * PIO2_2;
        r = tt - w;
        w = n * PIO2_2T - ((tt - r) - w);
        y0 = r - w;
        i = j - ((highWord(y0) >> 20) & 0x7ff);
        if (i > 49) { // third iteration, 151 bits: covers every case
          tt = r;
          w = n * PIO2_3;
          r = tt - w;
          w = n * PIO2_3T - ((tt - r) - w);
          y0 = r - w;
        }
      }
    }
    const y1 = (r - y0) - w;
    if (hx < 0) { RY[0] = -y0; RY[1] = -y1; return -n; }
    RY[0] = y0; RY[1] = y1;
    return n;
  }
  // large arguments: Payne-Hanek. z = scalbn(|x|, ilogb(x) - 23)
  const e0 = (ix >> 20) - 1046;
  let z = fromWords(ix - (e0 << 20), lowWord(x));
  TX[0] = z | 0; z = (z - TX[0]) * TWO24;
  TX[1] = z | 0; z = (z - TX[1]) * TWO24;
  TX[2] = z;
  let nx = 3;
  while (TX[nx - 1] === 0) nx--;
  const n = kernelRemPio2(TX, e0, nx);
  if (hx < 0) { RY[0] = -RY[0]; RY[1] = -RY[1]; return -n; }
  return n;
}

const S1 = -0.16666666666666632;       // 0xBFC55555 55555549
const S2 = 0.00833333333332249;        // 0x3F811111 1110F8A6
const S3 = -1.984126982985795e-4;      // 0xBF2A01A0 19C161D5
const S4 = 2.7557313707070068e-6;      // 0x3EC71DE3 57B1FE7D
const S5 = -2.5050760253406863e-8;     // 0xBE5AE5E6 8A2B9CEB
const S6 = 1.58969099521155e-10;       // 0x3DE5D93A 5ACFD57C

/* sin(x + y) on [-pi/4, pi/4]; iy = 0 when y is known to be 0. */
function kernelSin(x, y, iy) {
  if ((highWord(x) & 0x7fffffff) < 0x3e400000) return x; // |x| < 2^-27
  const z = x * x;
  const v = z * x;
  const r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
  if (iy === 0) return x + v * (S1 + z * r);
  return x - ((z * (0.5 * y - v * r) - y) - v * S1);
}

const C1 = 0.0416666666666666;         // 0x3FA55555 5555554C
const C2 = -0.001388888888887411;      // 0xBF56C16C 16C15177
const C3 = 2.480158728947673e-5;       // 0x3EFA01A0 19CB1590
const C4 = -2.7557314351390663e-7;     // 0xBE927E4F 809C52AD
const C5 = 2.087572321298175e-9;       // 0x3E21EE9E BDB4B1C4
const C6 = -1.1359647557788195e-11;    // 0xBDA8FAE9 BE8838D4

/* cos(x + y) on [-pi/4, pi/4]. */
function kernelCos(x, y) {
  const ix = highWord(x) & 0x7fffffff;
  if (ix < 0x3e400000) return 1; // |x| < 2^-27
  const z = x * x;
  const r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
  if (ix < 0x3fd33333) return 1 - (0.5 * z - (z * r - x * y)); // |x| < 0.3
  const qx = ix > 0x3fe90000 ? 0.28125 : fromWords(ix - 0x00200000, 0); // x/4, or 0.28125 above 0.78125
  const hz = 0.5 * z - qx;
  const a = 1 - qx;
  return a - (hz - (z * r - x * y));
}

export function sin(x) {
  const hx = highWord(x);
  const ix = hx & 0x7fffffff;
  if (ix <= 0x3fe921fb) return kernelSin(x, 0, 0); // |x| <= pi/4
  if (ix >= 0x7ff00000) return x - x; // inf or NaN
  switch (remPio2(x, hx) & 3) {
    case 0: return kernelSin(RY[0], RY[1], 1);
    case 1: return kernelCos(RY[0], RY[1]);
    case 2: return -kernelSin(RY[0], RY[1], 1);
    default: return -kernelCos(RY[0], RY[1]);
  }
}

export function cos(x) {
  const hx = highWord(x);
  const ix = hx & 0x7fffffff;
  if (ix <= 0x3fe921fb) return kernelCos(x, 0); // |x| <= pi/4
  if (ix >= 0x7ff00000) return x - x; // inf or NaN
  switch (remPio2(x, hx) & 3) {
    case 0: return kernelCos(RY[0], RY[1]);
    case 1: return -kernelSin(RY[0], RY[1], 1);
    case 2: return -kernelCos(RY[0], RY[1]);
    default: return kernelSin(RY[0], RY[1], 1);
  }
}

/* sin(x) and cos(x) from one argument reduction, into out[0] and out[1]: the
   same bits as calling sin and cos, in about two thirds of the time. */
export function sinCos(x, out) {
  const hx = highWord(x);
  const ix = hx & 0x7fffffff;
  if (ix <= 0x3fe921fb) { // |x| <= pi/4
    out[0] = kernelSin(x, 0, 0);
    out[1] = kernelCos(x, 0);
    return out;
  }
  if (ix >= 0x7ff00000) { // inf or NaN
    out[0] = out[1] = x - x;
    return out;
  }
  const n = remPio2(x, hx) & 3;
  const s = kernelSin(RY[0], RY[1], 1), c = kernelCos(RY[0], RY[1]);
  switch (n) {
    case 0: out[0] = s; out[1] = c; break;
    case 1: out[0] = c; out[1] = -s; break;
    case 2: out[0] = -s; out[1] = -c; break;
    default: out[0] = -c; out[1] = s;
  }
  return out;
}

/* ---- inverse trigonometric functions ------------------------------------ */

const PI = 3.141592653589793;           // 0x400921FB 54442D18
const PIO2_HI = 1.5707963267948966;     // 0x3FF921FB 54442D18
const PIO2_LO = 6.123233995736766e-17;  // 0x3C91A626 33145C07
const PIO4_HI = 0.7853981633974483;     // 0x3FE921FB 54442D18
const PS0 = 0.16666666666666666;        // 0x3FC55555 55555555
const PS1 = -0.3255658186224009;        // 0xBFD4D612 03EB6F7D
const PS2 = 0.20121253213486293;        // 0x3FC9C155 0E884455
const PS3 = -0.04005553450067941;       // 0xBFA48228 B5688F3B
const PS4 = 7.915349942898145e-4;       // 0x3F49EFE0 7501B288
const PS5 = 3.479331075960212e-5;       // 0x3F023DE1 0DFDF709
const QS1 = -2.403394911734414;         // 0xC0033A27 1C8A2D4B
const QS2 = 2.0209457602335057;         // 0x40002AE5 9C598AC8
const QS3 = -0.6882839716054533;        // 0xBFE6066C 1B8D0159
const QS4 = 0.07703815055590194;        // 0x3FB3B8C5 B12E9282

export function asin(x) {
  const hx = highWord(x);
  const ix = hx & 0x7fffffff;
  let t;
  if (ix >= 0x3ff00000) { // |x| >= 1
    if (((ix - 0x3ff00000) | lowWord(x)) === 0) return x * PIO2_HI + x * PIO2_LO; // asin(+-1) = +-pi/2
    return NaN; // |x| > 1
  }
  if (ix < 0x3fe00000) { // |x| < 0.5
    if (ix < 0x3e400000) return x; // |x| < 2^-27
    t = x * x;
    const p = t * (PS0 + t * (PS1 + t * (PS2 + t * (PS3 + t * (PS4 + t * PS5)))));
    const q = 1 + t * (QS1 + t * (QS2 + t * (QS3 + t * QS4)));
    return x + x * (p / q);
  }
  // 1 > |x| >= 0.5
  let w = 1 - Math.abs(x);
  t = w * 0.5;
  let p = t * (PS0 + t * (PS1 + t * (PS2 + t * (PS3 + t * (PS4 + t * PS5)))));
  let q = 1 + t * (QS1 + t * (QS2 + t * (QS3 + t * QS4)));
  const s = Math.sqrt(t);
  if (ix >= 0x3fef3333) { // |x| > 0.975
    w = p / q;
    t = PIO2_HI - (2 * (s + s * w) - PIO2_LO);
  } else {
    w = setLowWord(s, 0);
    const c = (t - w * w) / (s + w);
    const r = p / q;
    p = 2 * s * r - (PIO2_LO - 2 * c);
    q = PIO4_HI - 2 * w;
    t = PIO4_HI - (p - q);
  }
  return hx > 0 ? t : -t;
}

export function acos(x) {
  const hx = highWord(x);
  const ix = hx & 0x7fffffff;
  if (ix >= 0x3ff00000) { // |x| >= 1
    if (((ix - 0x3ff00000) | lowWord(x)) === 0) return hx > 0 ? 0 : PI + 2 * PIO2_LO; // acos(1) = 0, acos(-1) = pi
    return NaN; // |x| > 1
  }
  if (ix < 0x3fe00000) { // |x| < 0.5
    if (ix <= 0x3c600000) return PIO2_HI + PIO2_LO; // |x| < 2^-57
    const z = x * x;
    const p = z * (PS0 + z * (PS1 + z * (PS2 + z * (PS3 + z * (PS4 + z * PS5)))));
    const q = 1 + z * (QS1 + z * (QS2 + z * (QS3 + z * QS4)));
    const r = p / q;
    return PIO2_HI - (x - (PIO2_LO - x * r));
  }
  if (hx < 0) { // x < -0.5
    const z = (1 + x) * 0.5;
    const p = z * (PS0 + z * (PS1 + z * (PS2 + z * (PS3 + z * (PS4 + z * PS5)))));
    const q = 1 + z * (QS1 + z * (QS2 + z * (QS3 + z * QS4)));
    const s = Math.sqrt(z);
    const r = p / q;
    const w = r * s - PIO2_LO;
    return PI - 2 * (s + w);
  }
  // x > 0.5
  const z = (1 - x) * 0.5;
  const s = Math.sqrt(z);
  const df = setLowWord(s, 0);
  const c = (z - df * df) / (s + df);
  const p = z * (PS0 + z * (PS1 + z * (PS2 + z * (PS3 + z * (PS4 + z * PS5)))));
  const q = 1 + z * (QS1 + z * (QS2 + z * (QS3 + z * QS4)));
  const r = p / q;
  const w = r * s + c;
  return 2 * (df + w);
}

const ATANHI0 = 0.4636476090008061;     // atan(0.5) hi 0x3FDDAC67 0561BB4F
const ATANHI1 = 0.7853981633974483;     // atan(1.0) hi 0x3FE921FB 54442D18
const ATANHI2 = 0.982793723247329;      // atan(1.5) hi 0x3FEF730B D281F69B
const ATANHI3 = 1.5707963267948966;     // atan(inf) hi 0x3FF921FB 54442D18
const ATANLO0 = 2.2698777452961687e-17; // atan(0.5) lo 0x3C7A2B7F 222F65E2
const ATANLO1 = 3.061616997868383e-17;  // atan(1.0) lo 0x3C81A626 33145C07
const ATANLO2 = 1.3903311031230998e-17; // atan(1.5) lo 0x3C700788 7AF0CBBD
const ATANLO3 = 6.123233995736766e-17;  // atan(inf) lo 0x3C91A626 33145C07
const AT0 = 0.3333333333333293;         // 0x3FD55555 5555550D
const AT1 = -0.19999999999876483;       // 0xBFC99999 9998EBC4
const AT2 = 0.14285714272503466;        // 0x3FC24924 920083FF
const AT3 = -0.11111110405462356;       // 0xBFBC71C6 FE231671
const AT4 = 0.09090887133436507;        // 0x3FB745CD C54C206E
const AT5 = -0.0769187620504483;        // 0xBFB3B0F2 AF749A6D
const AT6 = 0.06661073137387531;        // 0x3FB10D66 A0D03D51
const AT7 = -0.058335701337905735;      // 0xBFADDE2D 52DEFD9A
const AT8 = 0.049768779946159324;       // 0x3FA97B4B 24760DEB
const AT9 = -0.036531572744216916;      // 0xBFA2B444 2C6A6C2F
const AT10 = 0.016285820115365782;      // 0x3F90AD3A E322DA11

export function atan(x) {
  const hx = highWord(x);
  const ix = hx & 0x7fffffff;
  let id;
  if (ix >= 0x44100000) { // |x| >= 2^66
    if (x !== x) return x + x; // NaN
    return hx > 0 ? ATANHI3 + ATANLO3 : -ATANHI3 - ATANLO3;
  }
  if (ix < 0x3fdc0000) { // |x| < 0.4375
    if (ix < 0x3e400000) return x; // |x| < 2^-27
    id = -1;
  } else {
    x = Math.abs(x);
    if (ix < 0x3ff30000) { // |x| < 1.1875
      if (ix < 0x3fe60000) { id = 0; x = (2 * x - 1) / (2 + x); } // 7/16 <= |x| < 11/16
      else { id = 1; x = (x - 1) / (x + 1); } // 11/16 <= |x| < 19/16
    } else if (ix < 0x40038000) { id = 2; x = (x - 1.5) / (1 + 1.5 * x); } // |x| < 2.4375
    else { id = 3; x = -1 / x; } // 2.4375 <= |x| < 2^66
  }
  const z = x * x;
  const w = z * z;
  // odd and even halves of sum_i AT[i] z^(i+1)
  const s1 = z * (AT0 + w * (AT2 + w * (AT4 + w * (AT6 + w * (AT8 + w * AT10)))));
  const s2 = w * (AT1 + w * (AT3 + w * (AT5 + w * (AT7 + w * AT9))));
  if (id < 0) return x - x * (s1 + s2);
  let zz;
  switch (id) {
    case 0: zz = ATANHI0 - ((x * (s1 + s2) - ATANLO0) - x); break;
    case 1: zz = ATANHI1 - ((x * (s1 + s2) - ATANLO1) - x); break;
    case 2: zz = ATANHI2 - ((x * (s1 + s2) - ATANLO2) - x); break;
    default: zz = ATANHI3 - ((x * (s1 + s2) - ATANLO3) - x); break;
  }
  return hx < 0 ? -zz : zz;
}

const PI_O_4 = 0.7853981633974483;      // 0x3FE921FB 54442D18
const PI_O_2 = 1.5707963267948966;      // 0x3FF921FB 54442D18
const PI_LO = 1.2246467991473532e-16;   // 0x3CA1A626 33145C07

export function atan2(y, x) {
  if (x !== x || y !== y) return x + y; // NaN
  F64[0] = x;
  const hx = I32[HI];
  const lx = U32[LO];
  F64[0] = y;
  const hy = I32[HI];
  const ly = U32[LO];
  const ix = hx & 0x7fffffff;
  const iy = hy & 0x7fffffff;
  if (((hx - 0x3ff00000) | lx) === 0) return atan(y); // x = 1
  let m = ((hy >> 31) & 1) | ((hx >> 30) & 2); // 2*sign(x) + sign(y)

  if ((iy | ly) === 0) { // y = 0
    if (m <= 1) return y; // atan(+-0, +anything) = +-0
    return m === 2 ? PI : -PI; // atan(+-0, -anything) = +-pi
  }
  if ((ix | lx) === 0) return hy < 0 ? -PI_O_2 : PI_O_2; // x = 0
  if (ix === 0x7ff00000) { // x is inf
    if (iy === 0x7ff00000) {
      switch (m) {
        case 0: return PI_O_4;
        case 1: return -PI_O_4;
        case 2: return 3 * PI_O_4;
        default: return -3 * PI_O_4;
      }
    }
    switch (m) {
      case 0: return 0;
      case 1: return -0;
      case 2: return PI;
      default: return -PI;
    }
  }
  if (iy === 0x7ff00000) return hy < 0 ? -PI_O_2 : PI_O_2; // y is inf

  let z;
  const k = (iy - ix) >> 20;
  if (k > 60) { // |y/x| > 2^60
    z = PI_O_2 + 0.5 * PI_LO;
    m &= 1;
  } else if (hx < 0 && k < -60) {
    z = 0; // 0 > |y|/x > -2^-60
  } else {
    z = atan(Math.abs(y / x));
  }
  switch (m) {
    case 0: return z;
    case 1: return -z;
    case 2: return PI - (z - PI_LO);
    default: return (z - PI_LO) - PI;
  }
}

/* ---- hypot -------------------------------------------------------------- */

/* sqrt(x*x + y*y + z*z), summed left to right. Without Math.hypot's scaling
   against overflow, which nothing here comes near. */
export function hypot(x, y, z = 0) {
  return Math.sqrt(x * x + y * y + z * z);
}

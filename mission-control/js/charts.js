/* Telemetry strip charts drawn on canvas from the engine's history buffer.
   Each chart shows one channel of one satellite over a sliding window, with
   the operating limits that matter for that channel drawn as dashed lines. */

let PALETTE = null;
function palette() {
  if (PALETTE) return PALETTE;
  const cs = getComputedStyle(document.body);
  const v = (n, d) => (cs.getPropertyValue(n) || '').trim() || d;
  PALETTE = {
    fg: v('--fg', '#f4f4f2'),
    muted: v('--fg-muted', '#a7abb2'),
    faint: v('--fg-faint', '#787d86'),
    rule: v('--rule', '#2a2d33'),
    watch: v('--status-watch', '#ffca16'),
    threat: v('--status-threat', '#ff6b5f'),
    nominal: v('--status-nominal', '#3ad389'),
    rad: '#b48cff',
  };
  return PALETTE;
}

function fit(canvas) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

/* spec: { min, max, log, step, limits: [{ v, tone, label }], color, window, now, markers: [{ t, tone }] } */
export function drawSeries(canvas, t, v, spec) {
  const P = palette();
  const { ctx, w, h } = fit(canvas);
  ctx.clearRect(0, 0, w, h);
  const padL = 2, padR = 2, padT = 6, padB = 4;
  const x0 = padL, x1 = w - padR, y0 = padT, y1 = h - padB;
  const now = spec.now ?? (t.length ? t[t.length - 1] : 0);
  const win = spec.window || 1800;
  const tMin = now - win;

  let lo = spec.min, hi = spec.max;
  if (lo == null || hi == null) {
    let a = Infinity, b = -Infinity;
    for (let i = 0; i < v.length; i++) if (t[i] >= tMin) { a = Math.min(a, v[i]); b = Math.max(b, v[i]); }
    if (!isFinite(a)) { a = 0; b = 1; }
    for (const L of spec.limits || []) { a = Math.min(a, L.v); b = Math.max(b, L.v); }
    const pad = Math.max(1e-6, (b - a) * 0.15);
    if (lo == null) lo = a - pad;
    if (hi == null) hi = b + pad;
    if (spec.floor != null) lo = Math.max(spec.floor, lo);
  }
  const fy = spec.log
    ? (val) => y1 - (Math.log10(Math.max(val, lo)) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo)) * (y1 - y0)
    : (val) => y1 - (val - lo) / (hi - lo) * (y1 - y0);
  const fx = (tt) => x0 + (tt - tMin) / win * (x1 - x0);

  // grid: quarter lines
  ctx.strokeStyle = P.rule;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let q = 1; q < 4; q++) {
    const x = Math.round(x0 + q * (x1 - x0) / 4) + 0.5;
    ctx.moveTo(x, y0); ctx.lineTo(x, y1);
  }
  ctx.stroke();

  // limits
  for (const L of spec.limits || []) {
    if (L.v < lo || L.v > hi) continue;
    const y = Math.round(fy(L.v)) + 0.5;
    ctx.strokeStyle = L.tone === 'threat' ? P.threat : L.tone === 'watch' ? P.watch : P.faint;
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
    ctx.setLineDash([]);
  }

  // event markers (vertical ticks)
  for (const M of spec.markers || []) {
    if (M.t < tMin || M.t > now) continue;
    const x = Math.round(fx(M.t)) + 0.5;
    ctx.strokeStyle = M.tone === 'threat' ? P.threat : M.tone === 'watch' ? P.watch : M.tone === 'rad' ? P.rad : P.muted;
    ctx.globalAlpha = 0.7;
    ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y1); ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // the series
  ctx.strokeStyle = spec.color || P.fg;
  ctx.lineWidth = 1.5;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  let started = false, py = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i] < tMin) continue;
    const x = fx(t[i]);
    const y = Math.max(y0, Math.min(y1, fy(v[i])));
    if (!started) { ctx.moveTo(x, y); started = true; }
    else if (spec.step) { ctx.lineTo(x, py); ctx.lineTo(x, y); }
    else ctx.lineTo(x, y);
    py = y;
  }
  ctx.stroke();
}

/* Simple horizontal bar for a 0..1 share, with an optional marker. */
export function drawBar(canvas, frac, tone, marker = null) {
  const P = palette();
  const { ctx, w, h } = fit(canvas);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = P.rule;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = tone === 'threat' ? P.threat : tone === 'watch' ? P.watch : tone === 'nominal' ? P.nominal : P.fg;
  ctx.fillRect(0, 0, Math.max(0, Math.min(1, frac)) * w, h);
  if (marker != null) {
    ctx.fillStyle = P.fg;
    ctx.fillRect(Math.round(marker * w) - 1, 0, 2, h);
  }
}

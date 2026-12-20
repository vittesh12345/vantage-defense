/* Full-file timeline charts for Replay. One channel over the whole file,
   with gaps left as gaps (no line is drawn across missing data), operating
   limits as dashed lines with their labels, incident spans as bands, and a
   cursor at the replay time. Long files are drawn as a min/max envelope per
   pixel column, so a day of 5 s samples costs no more than ten minutes. */

let PAL = null;
function pal() {
  if (PAL) return PAL;
  const cs = getComputedStyle(document.body);
  const v = (n, d) => (cs.getPropertyValue(n) || '').trim() || d;
  PAL = {
    fg: v('--fg', '#f4f4f2'), muted: v('--fg-muted', '#a7abb2'), faint: v('--fg-faint', '#787d86'),
    rule: v('--rule', '#2a2d33'), bg: v('--bg', '#0e0f12'),
    watch: v('--status-watch', '#ffca16'), threat: v('--status-threat', '#ff6b5f'), nominal: v('--status-nominal', '#3ad389'),
    imported: v('--pv-imported', '#f0a35e'), model: v('--pv-model', '#7fb6ff'),
  };
  return PAL;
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

const TONE = (P, t) => ({ threat: P.threat, watch: P.watch, nominal: P.nominal, model: P.model, imported: P.imported, faint: P.faint }[t] || P.fg);

/* spec: { span, cursor, lines: [{ v, tone, dash, width }], min, max, limits: [{ v, tone, label }],
           bands: [{ t0, t1, tone }], fmt(v) } */
export function drawTimeline(canvas, spec) {
  const P = pal();
  const { ctx, w, h } = fit(canvas);
  if (!w || !h) return;
  ctx.clearRect(0, 0, w, h);
  const x0 = 4, x1 = w - 4, y0 = 8, y1 = h - 8;
  const span = Math.max(1, spec.span);
  const fx = (s) => x0 + (s / span) * (x1 - x0);

  let lo = spec.min, hi = spec.max;
  if (lo == null || hi == null) {
    let a = Infinity, b = -Infinity;
    for (const L of spec.lines) for (let i = 0; i < L.v.length; i++) { const y = L.v[i]; if (y === y) { if (y < a) a = y; if (y > b) b = y; } }
    if (!isFinite(a)) { a = 0; b = 1; }
    for (const L of spec.limits || []) if (L.always) { a = Math.min(a, L.v); b = Math.max(b, L.v); }
    const pad = Math.max(1e-6, (b - a) * 0.12);
    if (lo == null) lo = a - pad;
    if (hi == null) hi = b + pad;
  }
  const fy = (v) => y1 - ((v - lo) / (hi - lo)) * (y1 - y0);

  for (const B of spec.bands || []) {
    const a = fx(Math.max(0, B.t0)), b = fx(Math.min(span, B.t1));
    ctx.fillStyle = TONE(P, B.tone);
    ctx.globalAlpha = 0.09;
    ctx.fillRect(a, y0 - 8, Math.max(2, b - a), y1 - y0 + 16);
    ctx.globalAlpha = 0.6;
    ctx.fillRect(a, y0 - 8, 2, y1 - y0 + 16);
    ctx.globalAlpha = 1;
  }

  ctx.strokeStyle = P.rule;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let q = 1; q < 4; q++) { const y = Math.round(y0 + (q * (y1 - y0)) / 4) + 0.5; ctx.moveTo(x0, y); ctx.lineTo(x1, y); }
  ctx.stroke();

  ctx.font = '13px "Geist Mono", ui-monospace, monospace';
  ctx.textBaseline = 'bottom';
  for (const L of spec.limits || []) {
    if (L.v < lo || L.v > hi) continue;
    const y = Math.round(fy(L.v)) + 0.5;
    ctx.strokeStyle = TONE(P, L.tone);
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
    ctx.setLineDash([]);
    if (L.label) {
      ctx.fillStyle = TONE(P, L.tone);
      ctx.fillText(L.label, x0 + 4, y - 2);
    }
  }

  const cols = Math.max(1, Math.round(x1 - x0));
  for (const L of spec.lines) {
    const n = L.v.length;
    if (!n) continue;
    ctx.strokeStyle = TONE(P, L.tone);
    ctx.lineWidth = L.width || 1.6;
    ctx.lineJoin = 'round';
    ctx.setLineDash(L.dash || []);
    ctx.beginPath();
    if (n <= cols * 2) {
      let pen = false;
      for (let i = 0; i < n; i++) {
        const y = L.v[i];
        if (y !== y) { pen = false; continue; }
        const X = fx(i * spec.dt), Y = Math.max(y0, Math.min(y1, fy(y)));
        if (pen) ctx.lineTo(X, Y); else { ctx.moveTo(X, Y); pen = true; }
      }
    } else {
      // envelope: one vertical stroke per pixel column, joined where both have data
      let prev = null;
      for (let c = 0; c < cols; c++) {
        const i0 = Math.floor((c / cols) * n), i1 = Math.max(i0 + 1, Math.floor(((c + 1) / cols) * n));
        let a = Infinity, b = -Infinity;
        for (let i = i0; i < i1; i++) { const y = L.v[i]; if (y === y) { if (y < a) a = y; if (y > b) b = y; } }
        if (!isFinite(a)) { prev = null; continue; }
        const X = x0 + c + 0.5;
        const Ya = Math.max(y0, Math.min(y1, fy(a))), Yb = Math.max(y0, Math.min(y1, fy(b)));
        if (prev) { ctx.moveTo(prev.X, prev.Y); ctx.lineTo(X, (Ya + Yb) / 2); }
        ctx.moveTo(X, Ya); ctx.lineTo(X, Yb + (Ya === Yb ? 0.01 : 0));
        prev = { X, Y: (Ya + Yb) / 2 };
      }
    }
    ctx.stroke();
    ctx.setLineDash([]);
  }

  if (spec.cursor != null) {
    const X = Math.round(fx(spec.cursor)) + 0.5;
    ctx.strokeStyle = P.fg;
    ctx.globalAlpha = 0.85;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(X, 0); ctx.lineTo(X, h); ctx.stroke();
    ctx.globalAlpha = 1;
    const k = Math.round(spec.cursor / spec.dt);
    for (const L of spec.lines) {
      const y = L.v[k];
      if (y !== y || y == null) continue;
      ctx.fillStyle = TONE(P, L.tone);
      ctx.beginPath(); ctx.arc(X, Math.max(y0, Math.min(y1, fy(y))), 3.5, 0, Math.PI * 2); ctx.fill();
    }
  }
}

/* Seek by pointer on a chart or the scrubber: x -> seconds. */
export function timeFromPointer(el, ev, span) {
  const r = el.getBoundingClientRect();
  const f = Math.max(0, Math.min(1, (ev.clientX - r.left - 4) / Math.max(1, r.width - 8)));
  return f * span;
}

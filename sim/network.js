/* Crosslinks, routing and workload transfers. SIMULATED PHYSICS + MODEL.

   A satellite can talk to another one when the straight line between them
   clears the atmosphere and they are within terminal range. Data rate falls
   with the square of range (the link budget), and links occasionally drop
   and have to re-acquire (pointing jitter grows with range). All of it is
   recomputed from geometry every step, so a transfer that starts on a good
   link can stall when the two satellites drift apart. */

import { crosslinkRange, elevationDeg } from './orbit.js';
import { LINK } from './hardware.js';
import { rand, CH } from './rng.js';
import { exp, pow } from './dmath.js';

export function linkRateGbps(rangeKm) {
  if (!rangeKm || rangeKm > LINK.maxKm) return 0;
  const r = LINK.rateMaxGbps * (LINK.refKm / rangeKm) * (LINK.refKm / rangeKm);
  return Math.max(LINK.minGbps, Math.min(LINK.rateMaxGbps, r));
}

/* Link drops per second. `truth` adds the long-range penalty the link model
   does not know about. `scale` lets learned history correct the model. */
export function linkHazard(rangeKm, truth, scaleLong = 1) {
  let h = LINK.hazardPerSecAtRef * pow(rangeKm / LINK.refKm, LINK.hazardExp);
  if (rangeKm > LINK.longRangeKm) h *= truth ? LINK.truthHazardScaleLong : scaleLong;
  return h;
}

/* Current link graph: every pair with line of sight inside range, both
   terminals healthy. */
export function computeLinks(sats) {
  const links = [];
  const adj = sats.map(() => []);
  for (let i = 0; i < sats.length; i++) {
    if (!sats[i].islOk) continue;
    for (let j = i + 1; j < sats.length; j++) {
      if (!sats[j].islOk) continue;
      const range = crosslinkRange(sats[i].eci, sats[j].eci);
      if (!range || range > LINK.maxKm) continue;
      const rate = linkRateGbps(range);
      const l = { i, j, range, rate };
      links.push(l);
      adj[i].push({ to: j, range, rate });
      adj[j].push({ to: i, range, rate });
    }
  }
  return { links, adj };
}

/* Widest path (maximise the bottleneck rate), at most maxHops hops, ties to
   fewer hops. Returns { path, rate, hops, maxRange } or null.

   Labels are kept per node AND hop count: with a hop limit, the widest way
   to reach a relay can use up the hops a narrower but shorter way would
   have left for the rest of the route, so one label per node is not enough.
   best[h][v] is the widest bottleneck from `from` to v in exactly h hops. */
export function widestPath(adj, from, to, maxHops = 3) {
  const n = adj.length;
  if (from === to) return null;
  const best = [new Float64Array(n).fill(-1)];
  const prev = [new Int32Array(n).fill(-1)];
  best[0][from] = Infinity;
  for (let h = 1; h <= maxHops; h++) {
    const b = new Float64Array(n).fill(-1);
    const p = new Int32Array(n).fill(-1);
    const last = best[h - 1];
    for (let u = 0; u < n; u++) {
      // a route ends at its destination and never comes back to its source
      if (last[u] <= 0 || u === to) continue;
      for (const e of adj[u]) {
        if (e.to === from) continue;
        const c = Math.min(last[u], e.rate);
        if (c > b[e.to]) { b[e.to] = c; p[e.to] = u; }
      }
    }
    best.push(b);
    prev.push(p);
  }
  let H = -1, rate = 0;
  for (let h = 1; h <= maxHops; h++) if (best[h][to] > rate) { rate = best[h][to]; H = h; }
  if (H < 0) return null;
  const path = [to];
  for (let h = H, v = to; h > 0; h--) { v = prev[h][v]; path.unshift(v); }
  let maxRange = 0;
  for (let k = 0; k + 1 < path.length; k++) {
    const e = adj[path[k]].find((x) => x.to === path[k + 1]);
    if (e) maxRange = Math.max(maxRange, e.range);
  }
  return { path, rate, hops: path.length - 1, maxRange };
}

/* Bottleneck rate and per-hop ranges of a fixed path at the current
   geometry. */
export function pathState(sats, path) {
  let rate = Infinity;
  const ranges = [];
  for (let h = 0; h + 1 < path.length; h++) {
    const a = sats[path[h]], b = sats[path[h + 1]];
    if (!a.islOk || !b.islOk) return { rate: 0, ranges };
    const range = crosslinkRange(a.eci, b.eci);
    const r = range && range <= LINK.maxKm ? linkRateGbps(range) : 0;
    ranges.push(range);
    rate = Math.min(rate, r);
  }
  return { rate: isFinite(rate) ? rate : 0, ranges };
}

export function newTransfer(S, wid, from, to, route) {
  const w = S.wls.find((x) => x.id === wid);
  const tr = {
    id: S.nextTransferId++,
    wid,
    from,
    to,
    path: route.path.slice(),
    sizeGB: w.ckptGB,
    sentGB: 0,
    state: 'active',
    start: S.t,
    end: null,
    stallUntil: 0,
    stalledSince: null,
    drops: 0,
    rateGbps: route.rate,
    startRange: route.maxRange,
    incidentId: null,
  };
  S.transfers.push(tr);
  return tr;
}

/* Advance every active transfer by one step. Sets each satellite's
   crosslink power. In expected mode, drops become an expected slowdown. */
export function stepTransfers(ctx, S, opts = {}) {
  const truth = !ctx.expected;
  const hazardScale = opts.hazardScaleLong ?? 1;
  for (const s of S.sats) if (s) s.islW = 0;
  for (const tr of S.transfers) {
    if (tr.state !== 'active' && tr.state !== 'stalled') continue;
    const { rate, ranges } = pathState(S.sats, tr.path);
    for (let h = 0; h < tr.path.length; h++) {
      const s = S.sats[tr.path[h]];
      if (h < tr.path.length - 1) s.islW += LINK.txW;
      if (h > 0) s.islW += LINK.rxW;
    }
    if (rate <= 0) {
      if (tr.state !== 'stalled') {
        tr.state = 'stalled';
        tr.stalledSince = ctx.t;
        ctx.emit('transfer:stall', S.sats[tr.from], { tid: tr.id, reason: 'no line of sight' });
      } else if (ctx.t - tr.stalledSince > LINK.stallAbortSec) {
        tr.state = 'aborted';
        tr.end = ctx.t;
        ctx.emit('transfer:abort', S.sats[tr.from], { tid: tr.id, wid: tr.wid });
      }
      continue;
    }
    if (ctx.t < tr.stallUntil) continue; // re-acquiring after a drop
    if (tr.state === 'stalled') {
      tr.state = 'active';
      tr.stalledSince = null;
      ctx.emit('transfer:resume', S.sats[tr.from], { tid: tr.id });
    }
    let eff = rate;
    if (truth) {
      // evidence for the incident database: modelled exposure at long range
      for (const r of ranges) if (r > LINK.longRangeKm) tr.expLong = (tr.expLong || 0) + linkHazard(r, false, 1) * ctx.dt;
      for (let h = 0; h < ranges.length; h++) {
        const p = 1 - exp(-linkHazard(ranges[h], true) * ctx.dt);
        if (rand(ctx.seed, 1000 + tr.id, ctx.k, CH.LINK_DROP * 10 + h) < p) {
          tr.drops += 1;
          if (ranges[h] > LINK.longRangeKm) tr.dropsLong = (tr.dropsLong || 0) + 1;
          tr.stallUntil = ctx.t + LINK.reacquireSec;
          ctx.emit('transfer:drop', S.sats[tr.from], { tid: tr.id, rangeKm: ranges[h] });
          eff = 0;
          break;
        }
      }
    } else {
      let hz = 0;
      for (const r of ranges) hz += linkHazard(r, false, hazardScale);
      eff = rate / (1 + hz * LINK.reacquireSec);
    }
    tr.rateGbps = rate;
    tr.sentGB += eff * ctx.dt / 8;
    if (tr.sentGB >= tr.sizeGB) {
      tr.sentGB = tr.sizeGB;
      tr.state = 'done';
      tr.end = ctx.t;
      const w = S.wls.find((x) => x.id === tr.wid);
      if (w) {
        w.host = tr.to;
        w.migrations += 1;
        if (w.state === 'defer') w.state = 'run';
      }
      ctx.emit('transfer:complete', S.sats[tr.to], { tid: tr.id, wid: tr.wid, from: tr.from, to: tr.to });
    }
  }
}

export const GROUND_STATIONS = [
  { name: 'Svalbard', lat: 78.23, lon: 15.39 },
  { name: 'Fairbanks', lat: 64.86, lon: -147.85 },
  { name: 'Punta Arenas', lat: -52.94, lon: -70.85 },
  { name: 'Hartebeesthoek', lat: -25.89, lon: 27.69 },
  { name: 'Perth', lat: -31.80, lon: 115.89 },
  { name: 'Wallops', lat: 37.94, lon: -75.46 },
];

export function groundContact(sat, minElev = 10) {
  for (let g = 0; g < GROUND_STATIONS.length; g++) {
    if (elevationDeg(sat.ecef, GROUND_STATIONS[g]) >= minElev) return g;
  }
  return -1;
}

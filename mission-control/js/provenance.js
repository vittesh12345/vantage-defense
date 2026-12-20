/* Provenance: where every value on screen comes from. One component draws the
   badge; one legend explains the kinds. Shapes differ as well as colours, so
   the badge reads without colour vision, and each carries its name for screen
   readers. */

export const PROV = Object.freeze({
  live: {
    label: 'Live data',
    short: 'Live',
    glyph: '●',
    desc: 'Fetched from a public source (CelesTrak orbital elements, NOAA SWPC space weather) and shown with its source and time. Read-only.',
  },
  model: {
    label: 'Model',
    short: 'Model',
    glyph: '◆',
    desc: 'Computed in your browser from live inputs: SGP4 positions, ground tracks, passes, sunlight and shadow, and the radiation model fed with live space weather. A calculation, not a measurement.',
  },
  sim: {
    label: 'Simulated',
    short: 'Sim',
    glyph: '◌',
    desc: 'Produced by the simulation engine from a seed: the 24-satellite constellation, its onboard computing, faults and Vantage\'s decisions. Not real spacecraft data.',
  },
  imported: {
    label: 'Imported',
    short: 'Imported',
    glyph: '▲',
    desc: 'From a telemetry file you imported. It stays in this browser unless you export it.',
  },
});

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* Full badge: glyph and name. */
export function pv(kind, note = '') {
  const p = PROV[kind];
  const title = note ? `${p.label}: ${note}` : p.desc;
  return `<span class="pv pv-${kind}" title="${esc(title)}"><i aria-hidden="true">${p.glyph}</i>${p.label}</span>`;
}

/* Compact badge for a row: glyph, with the name for screen readers. */
export function pvi(kind, note = '') {
  const p = PROV[kind];
  const title = note ? `${p.label}: ${note}` : p.label;
  return `<span class="pv pv-${kind} pv-i" title="${esc(title)}"><i aria-hidden="true">${p.glyph}</i><span class="sr">${p.label}</span></span>`;
}

/* A value row: label, value, badge. */
export function kv(label, value, kind, note = '', attrs = '') {
  // the badge sits inside the dd: a dl's rows may hold only dt and dd
  return `<div class="kv-row"${attrs}><dt>${label}</dt><dd><span class="kv-v">${value}</span>${pvi(kind, note)}</dd></div>`;
}

export function legendHtml() {
  return `<dl class="pv-legend">${Object.entries(PROV).map(([k, p]) => `<div><dt>${pv(k)}</dt><dd>${esc(p.desc)}</dd></div>`).join('')}</dl>
    <p class="pv-scope">A badge beside a single value applies to that value. A badge on a heading applies to every value under that heading. In the guided scenario and the sandbox, everything is simulated, and the strip under the top bar says so at all times.</p>`;
}

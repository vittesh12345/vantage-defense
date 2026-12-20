/* Plain words first; the technical term on demand. term() marks a word that
   opens a short definition (hover, focus or tap). One popover serves the
   page, and Escape closes it. */

export const GLOSSARY = Object.freeze({
  kp: ['Kp index', 'A 0 to 9 measure of how disturbed the Earth\'s magnetic field is, from ground magnetometers, every 3 hours. 5 and above is a geomagnetic storm (NOAA G1 to G5).'],
  pfu: ['Proton flux (pfu)', 'Particles per square centimetre, per second, per steradian, counted by the GOES satellites above an energy threshold, here 10 MeV. 10 pfu or more is a solar radiation storm (NOAA S1 and up).'],
  lshell: ['L-shell', 'Which magnetic field line a point sits on, labelled by how far that line crosses the equator in Earth radii. Higher L-shells reach the polar regions, where solar particles get in more easily.'],
  saa: ['South Atlantic Anomaly (SAA)', 'A region over South America and the South Atlantic where the inner radiation belt dips close to the Earth. Low-orbit satellites cross it several times a day and see more particle hits there.'],
  mlat: ['Geomagnetic latitude', 'Latitude measured from the Earth\'s magnetic poles instead of its rotation poles. It decides how deep charged particles can reach.'],
  seu: ['Single-event upset (SEU)', 'A bit flipped in a chip when one energetic particle passes through it. The chip still works, but a result can be silently wrong.'],
  abft: ['ABFT (checksums)', 'Algorithm-based fault tolerance: checksums carried through a computation so most errors are caught for a few percent of extra work.'],
  dmr: ['DMR (duplicate and compare)', 'Dual modular redundancy: run the computation twice and compare. Catches almost every upset for about twice the work.'],
  tmr: ['TMR (triplicate and vote)', 'Triple modular redundancy: run three times and take the majority. Corrects errors as well as catching them, for three times the work.'],
  sgp4: ['SGP4', 'The standard model for predicting where a satellite is from its published orbital elements. Good to about a kilometre near the elements\' epoch, worse as they age.'],
  epoch: ['Element epoch', 'The moment the published orbital elements describe. The further from it, the larger the prediction error.'],
  norad: ['NORAD ID', 'The catalog number the US Space Force assigns to every tracked object, such as 25544 for the ISS.'],
  footprint: ['Coverage footprint', 'The area on the ground that can see the satellite above 10 degrees of elevation.'],
  eclipse: ['Eclipse', 'The satellite is in the Earth\'s shadow: no sunlight on its solar arrays.'],
  bz: ['Bz', 'The north-south part of the solar wind\'s magnetic field. When it points south (negative) for hours, energy couples into the Earth\'s magnetic field and storms grow.'],
  flux: ['Flux index', 'The radiation model\'s output: 1 is the quiet level at low latitudes in low Earth orbit; higher means proportionally more particle hits.'],
});

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function term(key, text) {
  const g = GLOSSARY[key];
  if (!g) return esc(text);
  return `<button type="button" class="term" data-term="${key}" aria-describedby="gloss-pop">${esc(text ?? g[0])}</button>`;
}

export function installGlossary(root = document) {
  let pop = document.getElementById('gloss-pop');
  if (!pop) {
    pop = document.createElement('div');
    pop.id = 'gloss-pop';
    pop.className = 'gloss-pop';
    pop.setAttribute('role', 'tooltip');
    pop.hidden = true;
    document.body.appendChild(pop);
  }
  let current = null;
  const show = (btn) => {
    const g = GLOSSARY[btn.dataset.term];
    if (!g) return;
    current = btn;
    pop.innerHTML = `<b>${esc(g[0])}</b><span>${esc(g[1])}</span>`;
    pop.hidden = false;
    const r = btn.getBoundingClientRect();
    const w = Math.min(320, window.innerWidth - 24);
    pop.style.width = `${w}px`;
    const left = Math.max(12, Math.min(window.innerWidth - w - 12, r.left));
    const below = r.bottom + 8 + pop.offsetHeight < window.innerHeight;
    pop.style.left = `${left}px`;
    pop.style.top = `${below ? r.bottom + 8 : r.top - pop.offsetHeight - 8}px`;
  };
  const hide = () => { pop.hidden = true; current = null; };
  root.addEventListener('mouseover', (e) => { const b = e.target.closest('.term'); if (b) show(b); });
  root.addEventListener('mouseout', (e) => { const b = e.target.closest('.term'); if (b && b === current && !b.contains(e.relatedTarget)) hide(); });
  root.addEventListener('focusin', (e) => { const b = e.target.closest('.term'); if (b) show(b); });
  root.addEventListener('focusout', (e) => { if (e.target.closest('.term')) hide(); });
  root.addEventListener('click', (e) => { const b = e.target.closest('.term'); if (b) { e.preventDefault(); if (current === b) hide(); else show(b); } });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) hide(); });
}

// Independent SGP4 implementation for the cross-check: the site's vendored
// satellite.js 7.2.0 (a separate JavaScript port of Vallado's SGP4).
// Reads JSON [{line1, line2, jd:[...]}] on stdin, writes TEME positions (km).
import { twoline2satrec, sgp4 } from '../../sky/sgp4.js';

let buf = '';
process.stdin.on('data', (d) => { buf += d; });
process.stdin.on('end', () => {
  const cases = JSON.parse(buf);
  const out = cases.map((c) => {
    const rec = twoline2satrec(c.line1, c.line2);
    return c.jd.map((jd) => {
      const m = (jd - rec.jdsatepoch) * 1440;
      const pv = sgp4(rec, m);
      return pv && pv.position ? [pv.position.x, pv.position.y, pv.position.z] : null;
    });
  });
  process.stdout.write(JSON.stringify(out));
});

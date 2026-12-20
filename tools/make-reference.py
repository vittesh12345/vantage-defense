#!/usr/bin/env python3
"""Independent SGP4 reference for the site's position pipeline.

Propagates objects from the committed snapshot with python-sgp4 (Brandon
Rhodes's implementation, a separate code base from satellite.js) and writes
TEME positions plus latitude and longitude to
tests/fixtures/live/reference-positions.json. tests/sgp4.test.mjs checks the
browser pipeline against it.

    pip install sgp4==2.24
    python3 tools/make-reference.py

Latitude and longitude use the IAU 1982 GMST (the convention SGP4's TEME frame
is defined with) and an iterative WGS-84 geodetic conversion, both written here
in Python, so no line of the JavaScript is reused.
"""
import json
import math
import os
from datetime import datetime, timedelta, timezone

from sgp4.api import Satrec, WGS72, jday
from sgp4 import omm

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIELDS = None

# Objects chosen to cover the groups and orbit types in the snapshot.
WANT_NAMES = ['ISS (ZARYA)', 'CSS (TIANHE)', 'NOAA 19', 'NOAA 20 (JPSS-1)', 'METOP-C', 'LANDSAT 9', 'SENTINEL-2B',
              'TERRA', 'AQUA', 'HUBBLE SPACE TELESCOPE']
WANT_PREFIX = ['IRIDIUM', 'ONEWEB', 'STARLINK']


def gmst82(jd_ut1):
    t = (jd_ut1 - 2451545.0) / 36525.0
    s = -6.2e-6 * t ** 3 + 0.093104 * t * t + (876600.0 * 3600 + 8640184.812866) * t + 67310.54841
    g = math.fmod(math.radians(s / 240.0), 2 * math.pi)
    return g + 2 * math.pi if g < 0 else g


def geodetic_wgs84(x, y, z):
    a = 6378.137
    f = 1 / 298.257223563
    e2 = f * (2 - f)
    lon = math.atan2(y, x)
    p = math.hypot(x, y)
    lat = math.atan2(z, p * (1 - e2))
    for _ in range(20):
        n = a / math.sqrt(1 - e2 * math.sin(lat) ** 2)
        h = p / math.cos(lat) - n
        lat = math.atan2(z, p * (1 - e2 * n / (n + h)))
    n = a / math.sqrt(1 - e2 * math.sin(lat) ** 2)
    h = p / math.cos(lat) - n
    return math.degrees(lat), (math.degrees(lon) + 540) % 360 - 180, h


def main():
    snap = json.load(open(os.path.join(ROOT, 'data', 'live', 'gp-core.json')))
    leo = json.load(open(os.path.join(ROOT, 'data', 'live', 'gp-leo.json')))
    fields = snap['fields']
    rows = snap['rows'] + leo['rows']
    picked = []
    names = {r[1]: r for r in rows}
    for n in WANT_NAMES:
        if n in names:
            picked.append(names[n])
    for pre in WANT_PREFIX:
        picked.extend([r for r in rows if r[1].startswith(pre)][:3])
    out = []
    for row in picked:
        rec = dict(zip(fields, row))
        sat = Satrec()
        fields = {k: str(v) for k, v in rec.items() if k != 'GROUPS'}
        # metadata python-sgp4 stores but SGP4 does not use; the snapshot omits it
        fields.update({'CLASSIFICATION_TYPE': 'U', 'EPHEMERIS_TYPE': '0', 'ELEMENT_SET_NO': '999', 'REV_AT_EPOCH': '0'})
        omm.initialize(sat, fields)
        epoch = datetime.fromisoformat(rec['EPOCH']).replace(tzinfo=timezone.utc)
        samples = []
        for hours in (0, 1.5, 6, 24, 48):
            t = epoch + timedelta(hours=hours)
            t = t.replace(microsecond=(t.microsecond // 1000) * 1000)  # the browser keeps milliseconds
            jd, fr = jday(t.year, t.month, t.day, t.hour, t.minute, t.second + t.microsecond / 1e6)
            e, r, v = sat.sgp4(jd, fr)
            if e != 0:
                continue
            g = gmst82(jd + fr)
            c, s = math.cos(g), math.sin(g)
            x, y, z = c * r[0] + s * r[1], -s * r[0] + c * r[1], r[2]
            lat, lon, h = geodetic_wgs84(x, y, z)
            samples.append({'utc': t.strftime('%Y-%m-%dT%H:%M:%S.') + f'{t.microsecond // 1000:03d}Z',
                            'teme': [round(q, 7) for q in r], 'lat': round(lat, 7), 'lon': round(lon, 7), 'alt': round(h, 5)})
        out.append({'row': row, 'samples': samples})
    import sgp4
    doc = {
        'generator': 'python-sgp4',
        'version': getattr(sgp4, '__version__', '2.24'),
        'gravity': 'WGS72',
        'opsmode': 'i',
        'snapshotFetchedAt': snap['fetchedAt'],
        'note': 'TEME from python-sgp4; GMST (IAU 1982) and WGS-84 geodetic computed in tools/make-reference.py.',
        'objects': out,
    }
    path = os.path.join(ROOT, 'tests', 'fixtures', 'live', 'reference-positions.json')
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as f:
        json.dump(doc, f, indent=1)
    print(f'wrote {sum(len(o["samples"]) for o in out)} samples for {len(out)} objects')


if __name__ == '__main__':
    main()

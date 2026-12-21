"""Orbit validation. Writes results/validation_orbits.json.

1. Reference vectors: python-sgp4 against Vallado's published SGP4-VER test
   cases (tcppver.out shipped with the library): max position error.
2. Independent implementation: python-sgp4 (C++ core) against the vendored
   satellite.js 7.2.0 (JavaScript) on a random sample of the archive element
   sets actually used, at the window times: max/median difference. This
   measures propagation-implementation error only.
3. Element uncertainty (distinct from propagation error): for consecutive
   element sets of the same satellite, propagate the earlier set to the epoch
   of the later one and compare with the later set at its own epoch. This is
   the standard TLE consistency estimate of how wrong an element set is after
   a given age; reported by orbit regime and by age bin.
"""
import json
import os
import subprocess
import sys

import numpy as np
import pandas as pd
from sgp4.api import Satrec, WGS72

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO = os.path.dirname(ROOT)
P = os.path.join(ROOT, 'data', 'processed')
OUT = os.path.join(ROOT, 'results')


def vallado():
    import sgp4
    d = os.path.dirname(sgp4.__file__)
    tles = open(os.path.join(d, 'SGP4-VER.TLE')).read().splitlines()
    ref = open(os.path.join(d, 'tcppver.out')).read().splitlines()
    recs = {}
    i = 0
    while i < len(tles) - 1:
        if tles[i].startswith('1 ') and tles[i + 1].startswith('2 '):
            s = Satrec.twoline2rv(tles[i][:69], tles[i + 1][:69], WGS72)
            recs[s.satnum] = s
            i += 2
        else:
            i += 1
    cur, errs, n = None, [], 0
    for line in ref:
        p = line.split()
        if len(p) >= 2 and p[1] == 'xx':
            cur = recs.get(int(p[0]))
            continue
        if cur is None or len(p) < 4:
            continue
        try:
            tsince = float(p[0]); x, y, z = map(float, p[1:4])
        except ValueError:
            continue
        e, r, _ = cur.sgp4_tsince(tsince)
        if e == 0:
            errs.append(np.linalg.norm(np.array(r) - [x, y, z]))
            n += 1
    errs = np.array(errs)
    return {'cases': int(n), 'max_err_km': float(errs.max()), 'median_err_km': float(np.median(errs))}


def cross_impl(tl, rng):
    sample = tl[(tl.epoch >= '2000-01-01')].sample(400, random_state=rng)
    cases, py = [], []
    for _, row in sample.iterrows():
        s = Satrec.twoline2rv(row.line1, row.line2, WGS72)
        jds = list(s.jdsatepoch + s.jdsatepochF + np.linspace(0, 5, 11))
        cases.append({'line1': row.line1, 'line2': row.line2, 'jd': jds})
        rr = []
        for jd in jds:
            e, r, _ = s.sgp4(np.floor(jd), jd - np.floor(jd))
            rr.append(r if e == 0 else None)
        py.append(rr)
    js = json.loads(subprocess.run(['node', os.path.join(ROOT, 'validation', 'sgp4_crosscheck.mjs')],
                                   input=json.dumps(cases), capture_output=True, text=True, check=True, cwd=REPO).stdout)
    d = []
    for a, b in zip(py, js):
        for p, q in zip(a, b):
            if p is not None and q is not None:
                d.append(np.linalg.norm(np.array(p) - np.array(q)))
    d = np.array(d)
    return {'element_sets': len(cases), 'comparisons': int(len(d)), 'max_diff_km': float(d.max()),
            'median_diff_km': float(np.median(d)), 'p99_diff_km': float(np.percentile(d, 99))}


def element_uncertainty(tl, cat):
    reg = {}
    for w in cat:
        for s in w['satellites']:
            reg[s['norad']] = s['regime']
    tl = tl[tl.norad.isin(reg) & (tl.epoch >= '2000-01-01')]
    rows = []
    for norad, g in tl.groupby('norad'):
        g = g.sort_values('epoch')
        idx = np.arange(0, len(g) - 1, max(1, (len(g) - 1) // 150))
        for i in idx:
            a, b = g.iloc[i], g.iloc[i + 1]
            dt = (b.epoch - a.epoch).total_seconds() / 86400
            if dt <= 0.01 or dt > 7:
                continue
            sa = Satrec.twoline2rv(a.line1, a.line2, WGS72)
            sb = Satrec.twoline2rv(b.line1, b.line2, WGS72)
            jd = sb.jdsatepoch + sb.jdsatepochF
            ea, ra, _ = sa.sgp4(np.floor(jd), jd - np.floor(jd))
            eb, rb, _ = sb.sgp4(np.floor(jd), jd - np.floor(jd))
            if ea or eb:
                continue
            rows.append((reg[norad], dt, float(np.linalg.norm(np.array(ra) - rb))))
    df = pd.DataFrame(rows, columns=['regime', 'age_days', 'err_km'])
    df['age_bin'] = pd.cut(df.age_days, [0, 1, 2, 3, 5, 7])
    out = {}
    for (r, b), g in df.groupby(['regime', 'age_bin'], observed=True):
        out.setdefault(r, {})[str(b)] = {'n': int(len(g)), 'median_km': round(float(g.err_km.median()), 3),
                                         'p90_km': round(float(g.err_km.quantile(0.9)), 3)}
    return out, int(len(df))


def main():
    tl = pd.read_parquet(os.path.join(P, 'tles.parquet'))
    tl = tl[tl.checksum_ok]
    cat = json.load(open(os.path.join(P, 'trajectories.json')))
    res = {'vallado_reference': vallado(), 'python_vs_satellitejs': cross_impl(tl, 7)}
    eu, n = element_uncertainty(tl, cat)
    res['element_uncertainty'] = {'pairs': n, 'by_regime_and_age': eu,
                                  'note': 'difference between consecutive element sets at the later epoch; '
                                          'an estimate of element-set error, not of propagator error'}
    os.makedirs(OUT, exist_ok=True)
    json.dump(res, open(os.path.join(OUT, 'validation_orbits.json'), 'w'), indent=1)
    print(json.dumps({k: v for k, v in res.items() if k != 'element_uncertainty'}, indent=1))
    for r, d in eu.items():
        print(r, {k: v['median_km'] for k, v in d.items()})


if __name__ == '__main__':
    sys.exit(main())

"""Select storm and quiet windows by fixed, documented rules.

The rules are applied to the processed observations; the window list is an
output of the data, not a hand-picked list. Rules (also in METHODOLOGY.md):

Eligible span: 2000-01-01 .. 2004-12-31, the overlap of the CelesTrak
historical TLE archive (ends 2004-12-31) and the OMNI 5-minute GOES proton
record.

STORM: a cluster of UTC days on which either
  (a) GOES >10 MeV integral proton flux reached >= 1000 pfu (NOAA S3), or
  (b) SYM-H reached <= -250 nT (an intense-to-extreme geomagnetic storm).
Days within 2 days of each other form one cluster. Each cluster is scored
  score = max(log10(p10_max / 10) / 3, |SYM-H_min| / 450)
and its window is [t_star - 24 h, t_star + 72 h] (96 h), where t_star is the first
5-min sample of the cluster meeting (a) or (b). The STORM_COUNT clusters with
the highest score are used; ties broken by date.

QUIET: a 72-h window starting 00:00 UTC in which every 3-h Kp <= 2.0,
SYM-H >= -30 nT at all samples, GOES >10 MeV < 1 pfu at all samples, and
>= 90 % of 5-min samples present for both. For each half-year the qualifying
window with the lowest mean Kp is taken (earliest on ties).

SPLIT: windows that start in 2000 are calibration (used only to tune the
tuned-scheduler baseline E and to fix modelling choices before evaluation);
2001-2004 windows are evaluation. Results are reported on evaluation only.
"""
import json
import os
import sys

import numpy as np
import pandas as pd

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
P = os.path.join(ROOT, 'data', 'processed')
STORM_COUNT = int(os.environ.get('BENCH_STORMS', '8'))
SPAN = (pd.Timestamp('2000-01-01', tz='UTC'), pd.Timestamp('2005-01-01', tz='UTC'))


def main():
    f5 = pd.read_parquet(os.path.join(P, 'sw_5min.parquet'))
    f5 = f5[(f5.time >= SPAN[0]) & (f5.time < SPAN[1])].set_index('time')
    kp = pd.read_parquet(os.path.join(P, 'kp_3h.parquet')).set_index('time')['kp']
    kp = kp[(kp.index >= SPAN[0]) & (kp.index < SPAN[1])]

    day = f5.resample('1D').agg({'p10_pfu': 'max', 'symh_nT': 'min'})
    hit = day[(day.p10_pfu >= 1000) | (day.symh_nT <= -250)].index
    clusters, cur = [], []
    for d in hit:
        if cur and (d - cur[-1]).days > 2:
            clusters.append(cur)
            cur = []
        cur.append(d)
    if cur:
        clusters.append(cur)
    storms = []
    for c in clusters:
        seg = f5[(f5.index >= c[0]) & (f5.index < c[-1] + pd.Timedelta(days=1))]
        m = seg[(seg.p10_pfu >= 1000) | (seg.symh_nT <= -250)]
        t_star = m.index[0]
        p10, sym = float(seg.p10_pfu.max()), float(seg.symh_nT.min())
        score = max(np.log10(max(p10, 10) / 10) / 3, abs(min(sym, 0)) / 450)
        storms.append({'kind': 'storm', 't_star': t_star.isoformat(), 'start': (t_star - pd.Timedelta(hours=24)).isoformat(),
                       'end': (t_star + pd.Timedelta(hours=72)).isoformat(), 'p10_max_pfu': p10, 'symh_min_nT': sym,
                       'score': round(score, 4), 'days': [str(d.date()) for d in c]})
    allstorms = sorted(storms, key=lambda s: (-s['score'], s['start']))
    chosen = sorted(allstorms[:STORM_COUNT], key=lambda s: s['start'])

    quiet = []
    days = pd.date_range(SPAN[0], SPAN[1] - pd.Timedelta(days=3), freq='1D')
    cand = []
    for d in days:
        e = d + pd.Timedelta(hours=72)
        seg = f5[(f5.index >= d) & (f5.index < e)]
        k = kp[(kp.index >= d) & (kp.index < e)]
        if len(seg) < 0.9 * 864 or len(k) < 24:
            continue
        if seg.p10_pfu.notna().mean() < 0.9 or seg.symh_nT.notna().mean() < 0.9:
            continue
        if k.max() > 2.0 or seg.symh_nT.min() < -30 or seg.p10_pfu.max() >= 1.0:
            continue
        cand.append((d, float(k.mean()), float(k.max()), float(seg.symh_nT.min()), float(seg.p10_pfu.max())))
    cdf = pd.DataFrame(cand, columns=['start', 'kp_mean', 'kp_max', 'symh_min', 'p10_max'])
    cdf['half'] = cdf.start.dt.year.astype(str) + 'H' + np.where(cdf.start.dt.month <= 6, '1', '2')
    for half, g in cdf.groupby('half'):
        r = g.sort_values(['kp_mean', 'start']).iloc[0]
        quiet.append({'kind': 'quiet', 'start': r.start.isoformat(), 'end': (r.start + pd.Timedelta(hours=72)).isoformat(),
                      'kp_mean': round(r.kp_mean, 3), 'kp_max': r.kp_max, 'symh_min_nT': r.symh_min, 'p10_max_pfu': r.p10_max,
                      'half': half})
    out = []
    for i, w in enumerate(chosen + quiet):
        w['split'] = 'calibration' if w['start'][:4] == '2000' else 'evaluation'
        w['id'] = ('S' if w['kind'] == 'storm' else 'Q') + w['start'][:10].replace('-', '')
        out.append(w)
    res = {'rules': __doc__, 'storm_candidates': allstorms, 'quiet_candidates_count': len(cdf), 'windows': out}
    json.dump(res, open(os.path.join(P, 'events.json'), 'w'), indent=1, default=str)
    for w in out:
        print(w['id'], w['kind'], w['split'], w['start'][:16], w.get('p10_max_pfu'), w.get('symh_min_nT'), w.get('score', w.get('kp_mean')))
    print(len(allstorms), 'storm clusters found;', len(cdf), 'quiet candidate windows')


if __name__ == '__main__':
    sys.exit(main())

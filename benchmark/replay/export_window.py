"""Export each window's recorded drivers and trajectories for the JS engine.

Writes data/processed/replay/<window>.json (header, drivers, observed proton
episodes, satellite list, gap statistics) and <window>.bin (float32 TEME
position and velocity, [sat][sample][xyz] positions then velocities).

Driver alignment: OMNI 5-min samples on the window's 5-min grid. Gaps are
NOT filled with invented values: a gap of up to 60 min is bridged by linear
interpolation between the observations either side (log-linear for proton
fluxes), and a longer gap holds the last observation. Both are counted per
variable and reported; a window with more than 10 % of any driver bridged or
held would be excluded (none is, see the header's gap statistics).

Observed proton episodes (for the conventional alert doctrine): an episode
is declared at the third consecutive 5-min >10 MeV sample at or above
10 pfu (NOAA S1 event definition) and ends at the first sample below
10 pfu. An episode already under way at the window start is declared at
the start.
"""
import json
import os
import sys

import numpy as np
import pandas as pd

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
P = os.path.join(ROOT, 'data', 'processed')
OUT = os.path.join(P, 'replay')
DSTEP = 300


def fill(series, log=False):
    s = series.copy()
    if log:
        s = np.log(s.clip(lower=1e-4))
    isna = s.isna()
    # length of each NaN run
    grp = (isna != isna.shift()).cumsum()
    runlen = isna.groupby(grp).transform('sum')
    interp = s.interpolate(limit_area='inside')
    held = s.ffill().bfill()
    out = s.copy()
    short = isna & (runlen * DSTEP <= 3600)
    out[short] = interp[short]
    long_ = isna & ~short
    out[long_] = held[long_]
    if log:
        out = np.exp(out)
    return out, int(short.sum()), int(long_.sum())


def episodes(p10, t0):
    eps, run, cur = [], 0, None
    vals = p10.values
    for i, v in enumerate(vals):
        above = np.isfinite(v) and v >= 10
        if cur is None:
            run = run + 1 if above else 0
            if run >= 3 or (i == 2 and run >= 1 and all(np.isfinite(vals[:3])) and all(vals[:3] >= 10)):
                cur = {'start': i * DSTEP}
            elif i == 0 and above:
                pass
        else:
            if np.isfinite(v) and v < 10:
                cur['end'] = i * DSTEP
                eps.append(cur)
                cur, run = None, 0
    if cur is not None:
        cur['end'] = len(vals) * DSTEP + 10 * 86400
        eps.append(cur)
    # an episode under way at the start is declared at the start
    if len(vals) and np.isfinite(vals[0]) and vals[0] >= 10 and eps and eps[0]['start'] <= 2 * DSTEP:
        eps[0]['start'] = 0
    return eps


def main():
    os.makedirs(OUT, exist_ok=True)
    f5 = pd.read_parquet(os.path.join(P, 'sw_5min.parquet')).set_index('time')
    cat = {c['window']: c for c in json.load(open(os.path.join(P, 'trajectories.json')))}
    events = json.load(open(os.path.join(P, 'events.json')))['windows']
    for w in events:
        t0, t1 = pd.Timestamp(w['start']), pd.Timestamp(w['end'])
        grid = pd.date_range(t0, t1, freq=f'{DSTEP}s')
        seg = f5.reindex(grid)
        drv, gaps = {}, {}
        for col, key, lg in [('p10_pfu', 'p10', True), ('p30_pfu', 'p30', True), ('p60_pfu', 'p60', True), ('symh_nT', 'symh', False)]:
            raw = seg[col]
            filled, nshort, nlong = fill(raw, lg)
            drv[key] = [round(float(x), 5) for x in filled.values]
            gaps[key] = {'samples': len(raw), 'missing': int(raw.isna().sum()), 'bridged': nshort, 'held': nlong,
                         'missing_frac': round(float(raw.isna().mean()), 4)}
        eps = episodes(seg['p10_pfu'], t0)
        npz = np.load(os.path.join(P, 'traj', w['id'] + '.npz'))
        r, v = npz['r'], npz['v']
        meta = cat[w['id']]
        hdr = {'window': w['id'], 'kind': w['kind'], 'split': w['split'], 'start': w['start'], 'end': w['end'],
               't0Ms': int(t0.value // 10 ** 6), 'step': int(npz['step']), 'n': int(r.shape[1]), 'nsat': int(r.shape[0]),
               'pole': meta['dipole_pole_deg'], 'satellites': meta['satellites'],
               'drivers': {'step': DSTEP, **drv}, 'driver_gaps': gaps, 'spe_episodes': eps,
               'excluded': any(g['missing_frac'] > 0.10 for g in gaps.values())}
        json.dump(hdr, open(os.path.join(OUT, w['id'] + '.json'), 'w'))
        with open(os.path.join(OUT, w['id'] + '.bin'), 'wb') as f:
            f.write(np.ascontiguousarray(r, dtype='<f4').tobytes())
            f.write(np.ascontiguousarray(v, dtype='<f4').tobytes())
        print(w['id'], hdr['nsat'], 'sats', 'episodes', [(e['start'] // 3600, e['end'] // 3600) for e in eps],
              {k: g['missing_frac'] for k, g in gaps.items()}, 'EXCLUDED' if hdr['excluded'] else '')


if __name__ == '__main__':
    sys.exit(main())

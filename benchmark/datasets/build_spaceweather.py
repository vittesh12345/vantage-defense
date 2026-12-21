"""Turn the raw OMNI CDF files and CelesTrak SW-All.csv into tidy tables.

Outputs (benchmark/data/processed/):
  sw_5min.parquet   time (UTC), symh_nT, ae_nT, v_kms, n_cc, bz_gsm_nT,
                    p10_pfu, p30_pfu, p60_pfu   (GOES integral protons,
                    1/(cm2 sr s); fill values -> NaN, never interpolated here)
  sw_hourly.parquet time, kp (0..9, OMNI stores Kp*10), dst_nT, f107,
                    v_kms, n_cc, bz_gsm_nT, p10_pfu, p30_pfu, p60_pfu
  kp_3h.parquet     time (start of 3-h interval), kp, source 'CelesTrak SW-All'
  sw_quality.json   per-variable missing fractions by year

Every value is an observation from the named source. Missing values stay
missing (NaN) and are counted.
"""
import glob
import json
import os
import sys

import cdflib
import numpy as np
import pandas as pd

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, 'data', 'raw')
OUT = os.path.join(ROOT, 'data', 'processed')


def _read(fn, names):
    c = cdflib.CDF(fn)
    info = c.cdf_info()
    allv = set(info.zVariables) | set(info.rVariables)
    ep = cdflib.cdfepoch.to_datetime(c.varget('Epoch'))
    cols = {'time': pd.to_datetime(ep, utc=True)}
    for out, (v, valid_max) in names.items():
        if v not in allv:
            cols[out] = np.full(len(ep), np.nan)
            continue
        x = np.asarray(c.varget(v), dtype='float64')
        att = c.varattsget(v)
        fill = att.get('FILLVAL')
        bad = ~np.isfinite(x)
        if fill is not None:
            bad |= np.isclose(x, float(np.asarray(fill).ravel()[0]), rtol=1e-6)
        vmin, vmax = att.get('VALIDMIN'), att.get('VALIDMAX')
        if vmin is not None:
            bad |= x < float(np.asarray(vmin).ravel()[0])
        if vmax is not None:
            bad |= x > float(np.asarray(vmax).ravel()[0])
        if valid_max is not None:
            bad |= x >= valid_max
        x[bad] = np.nan
        cols[out] = x
    return pd.DataFrame(cols)


def build_5min():
    names = {'symh_nT': ('SYM_H', None), 'ae_nT': ('AE_INDEX', None), 'v_kms': ('flow_speed', 99999),
             'n_cc': ('proton_density', 999), 'bz_gsm_nT': ('BZ_GSM', 9999),
             'p10_pfu': ('PR-FLX_10', 99999), 'p30_pfu': ('PR-FLX_30', 99999), 'p60_pfu': ('PR-FLX_60', 99999)}
    fs = sorted(glob.glob(os.path.join(RAW, 'omni_5min', '*.cdf')))
    df = pd.concat([_read(f, names) for f in fs], ignore_index=True)
    return df.sort_values('time').drop_duplicates('time').reset_index(drop=True)


def build_hourly():
    names = {'kp10': ('KP', 90), 'dst_nT': ('DST', 99999), 'f107': ('F10_INDEX', 999), 'v_kms': ('V', 9999),
             'n_cc': ('N', 999), 'bz_gsm_nT': ('BZ_GSM', 999), 'p10_pfu': ('PR-FLX_10', 99999),
             'p30_pfu': ('PR-FLX_30', 99999), 'p60_pfu': ('PR-FLX_60', 99999)}
    fs = sorted(glob.glob(os.path.join(RAW, 'omni_hourly', '*.cdf')))
    df = pd.concat([_read(f, names) for f in fs], ignore_index=True)
    df['kp'] = df.pop('kp10') / 10.0
    return df.sort_values('time').drop_duplicates('time').reset_index(drop=True)


def build_kp3h():
    sw = pd.read_csv(os.path.join(RAW, 'celestrak', 'SW-All.csv'))
    rows = []
    for _, r in sw.iterrows():
        d = pd.Timestamp(r['DATE'], tz='UTC')
        for k in range(8):
            v = r.get(f'KP{k + 1}')
            if pd.notna(v):
                rows.append((d + pd.Timedelta(hours=3 * k), float(v) / 10.0))
    return pd.DataFrame(rows, columns=['time', 'kp']).assign(source='CelesTrak SW-All (GFZ Kp)')


def quality(df, name):
    q = {}
    for y, g in df.groupby(df['time'].dt.year):
        q[int(y)] = {c: round(float(g[c].isna().mean()), 4) for c in df.columns if c != 'time'}
        q[int(y)]['rows'] = int(len(g))
    return q


def main():
    os.makedirs(OUT, exist_ok=True)
    f5 = build_5min()
    fh = build_hourly()
    k3 = build_kp3h()
    f5.to_parquet(os.path.join(OUT, 'sw_5min.parquet'), index=False)
    fh.to_parquet(os.path.join(OUT, 'sw_hourly.parquet'), index=False)
    k3.to_parquet(os.path.join(OUT, 'kp_3h.parquet'), index=False)
    q = {'sw_5min': quality(f5, '5min'), 'sw_hourly': quality(fh, 'hourly'),
         'kp_3h': {'rows': len(k3), 'first': str(k3.time.min()), 'last': str(k3.time.max())}}
    json.dump(q, open(os.path.join(OUT, 'sw_quality.json'), 'w'), indent=1)
    print('5min', len(f5), f5.time.min(), f5.time.max())
    print('hourly', len(fh), fh.time.min(), fh.time.max())
    print('kp3h', len(k3), k3.time.min(), k3.time.max())


if __name__ == '__main__':
    sys.exit(main())

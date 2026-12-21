"""Space-weather characterisation of the five named storms, including the
ones that could not be replayed with satellite trajectories.

For each storm: the observations that exist in the downloaded datasets,
and an explicit record of what is missing and why. No value is filled in.
Output: data/processed/named_events.json
"""
import json
import os

import numpy as np
import pandas as pd

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
P = os.path.join(ROOT, 'data', 'processed')

NAMED = [
    ('Gannon storm (May 2024)', '2024-05-09', '2024-05-14',
     'Extreme G5 geomagnetic storm. Kp from CelesTrak SW-All (GFZ). OMNI on the AWS SPDF mirror ends before 2024 and '
     'NOAA NCEI / SWPC archives were not reachable from the run host, so no Dst, SYM-H or GOES proton record was ingested.'),
    ('Starlink loss (February 2022)', '2022-02-02', '2022-02-06',
     'Minor-to-moderate geomagnetic storm (G1-G2). The ~38 Starlink satellites lost after the 3 Feb 2022 launch re-entered '
     'because storm-heated thermospheric DRAG at ~210 km insertion altitude prevented orbit raising. This was not a '
     'processor or radiation failure, there was no solar proton event, and Vantage would not have prevented it. It is '
     'characterised here as a geomagnetic/drag case only; drag is not modelled in this benchmark.'),
    ("St. Patrick's Day storm (March 2015)", '2015-03-16', '2015-03-20', 'Severe G4 geomagnetic storm; no significant SEP.'),
    ('September 2017 storms', '2017-09-05', '2017-09-12', 'X9.3 and X8.2 flares, SEP event (GLE 72 on 10 Sep), G4 storm on 7-8 Sep.'),
    ('Halloween storms (Oct-Nov 2003)', '2003-10-26', '2003-11-02', 'Extreme storms and SEP; replayed with real trajectories.'),
]


def main():
    f5 = pd.read_parquet(os.path.join(P, 'sw_5min.parquet')).set_index('time')
    fh = pd.read_parquet(os.path.join(P, 'sw_hourly.parquet')).set_index('time')
    kp = pd.read_parquet(os.path.join(P, 'kp_3h.parquet')).set_index('time')['kp']
    out = []
    for name, a, b, note in NAMED:
        A, B = pd.Timestamp(a, tz='UTC'), pd.Timestamp(b, tz='UTC')
        s5 = f5[(f5.index >= A) & (f5.index < B)]
        sh = fh[(fh.index >= A) & (fh.index < B)]
        sk = kp[(kp.index >= A) & (kp.index < B)]
        def stat(series, fn):
            s = series.dropna()
            return None if s.empty else float(fn(s))
        rec = {
            'event': name, 'start': a, 'end': b, 'note': note,
            'kp_max': stat(sk, np.max), 'kp_source': 'CelesTrak SW-All (GFZ Potsdam Kp)' if not sk.empty else None,
            'dst_min_nT': stat(sh.get('dst_nT', pd.Series(dtype=float)), np.min),
            'symh_min_nT': stat(s5.get('symh_nT', pd.Series(dtype=float)), np.min),
            'p10_max_pfu': stat(s5.get('p10_pfu', pd.Series(dtype=float)), np.max),
            'p30_max_pfu': stat(s5.get('p30_pfu', pd.Series(dtype=float)), np.max),
            'v_max_kms': stat(s5.get('v_kms', pd.Series(dtype=float)), np.max),
            'bz_min_nT': stat(s5.get('bz_gsm_nT', pd.Series(dtype=float)), np.min),
            'samples_5min': int(len(s5)), 'samples_hourly': int(len(sh)),
        }
        p10 = s5.get('p10_pfu', pd.Series(dtype=float)).dropna()
        if len(p10):
            above = p10[p10 >= 10]
            rec['s1_onset'] = str(above.index[0]) if len(above) else None
            rec['s1_hours_at_or_above_10pfu'] = round(len(above) * 5 / 60, 2)
        rec['trajectory_replay'] = name.startswith('Halloween')
        if not rec['trajectory_replay']:
            rec['exclusion_reason'] = ('No time-matched historical element sets available to this run: CelesTrak\'s public '
                                       'archive ends 2004-12-31 (US PL 108-136 s.913); later elements require a Space-Track '
                                       'account or CelesTrak\'s CAPTCHA e-mail request form. Using today\'s elements '
                                       'propagated backwards is not allowed by the benchmark rules.')
        missing = [k for k in ['dst_min_nT', 'symh_min_nT', 'p10_max_pfu'] if rec[k] is None]
        rec['missing_observations'] = missing
        out.append(rec)
        print(name, {k: rec[k] for k in ['kp_max', 'dst_min_nT', 'symh_min_nT', 'p10_max_pfu']}, 'missing', missing)
    json.dump(out, open(os.path.join(P, 'named_events.json'), 'w'), indent=1)


if __name__ == '__main__':
    main()

"""Export what the website's Historical Replay page needs, into historical/data/.

  windows.json   every replay window: rule-selected period, measured drivers
                 summary, 3-hourly Kp, the satellites of benchmark group 0
                 (main arm), the seeds the benchmark used, and whether the
                 page can re-run it in the browser.
  traj/<id>.bin  for the browser-runnable windows only: the 24 group-0
                 trajectories (float32 r then v, 60 s), the same numbers the
                 benchmark ran on, cut from data/processed/replay/<id>.bin.
  results.json   the benchmark's statistics (from SUMMARY.json) and, for the
                 browser-runnable windows, a fingerprint of every recorded
                 group-0 run so the page can check that a run made in the
                 browser reproduces the benchmark record.
  named.json     characterization of the named events (not all replayable).

The page fetches the measured drivers from benchmark/data/processed/replay/
<id>.json directly, so they are not copied.

Run: benchmark/.venv/bin/python -I benchmark/web/export_site.py
"""
import json
import os
import sys

import numpy as np
import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
REPO = os.path.dirname(ROOT)
sys.path.insert(0, os.path.join(ROOT, 'experiments'))
from runner import groups_for, load_hdr, replayed_trajectories  # noqa: E402
from run_all import SENS_WINDOWS  # noqa: E402

PROC = os.path.join(ROOT, 'data', 'processed')
OUT = os.path.join(REPO, 'historical', 'data')
RUNNABLE = list(SENS_WINDOWS)  # two storms, two quiet periods
CODES = ['A', 'B', 'C', 'D', 'E', 'V']


def fingerprint(r):
    ps = r['perSat']
    return [
        round(sum(p['delivered'] for p in ps), 3),
        round(sum(p['corrupt'] for p in ps), 3),
        round(sum(p['downSec'] for p in ps), 3),
        round(sum(p['totalWh'] for p in ps), 3),
        r['incidents']['total'],
    ]


def main():
    os.makedirs(os.path.join(OUT, 'traj'), exist_ok=True)
    ev = json.load(open(os.path.join(PROC, 'events.json')))
    kp = pd.read_parquet(os.path.join(PROC, 'kp_3h.parquet'))
    tcol = 'time' if 'time' in kp.columns else kp.columns[0]
    kp[tcol] = pd.to_datetime(kp[tcol], utc=True)
    evals = [w['id'] for w in ev['windows'] if w['split'] == 'evaluation']
    out = []
    for w in ev['windows']:
        hdr = load_hdr(w['id'])
        G = (4 if w['kind'] == 'storm' else 2) if w['split'] == 'evaluation' else 1
        slots = groups_for(hdr, G)[0]
        wi = evals.index(w['id']) if w['id'] in evals else None
        seeds = [100000 * (wi + 1) + s for s in range(1, 31)] if wi is not None else []
        start, end = pd.Timestamp(w['start']), pd.Timestamp(w['end'])
        k = kp[(kp[tcol] >= start) & (kp[tcol] < end)]
        kcol = 'kp' if 'kp' in k.columns else [c for c in k.columns if c != tcol][0]
        item = {
            'id': w['id'], 'kind': w['kind'], 'split': w['split'], 'start': w['start'], 'end': w['end'],
            't_star': w.get('t_star'), 'p10_max_pfu': w.get('p10_max_pfu'), 'symh_min_nT': w.get('symh_min_nT'),
            'kp_max': float(k[kcol].max()) if len(k) else None,
            'kp': [[int((t - start).total_seconds()), None if pd.isna(v) else float(v)] for t, v in zip(k[tcol], k[kcol])],
            'group_size': len(slots), 'groups_in_main': G if w['split'] == 'evaluation' else 0,
            'satellites': [{kk: hdr['satellites'][i][kk] for kk in ('norad', 'name', 'owner', 'regime', 'inc', 'alt_mean_km', 'age_max_days')} for i in slots],
            'slots': slots, 'seeds': seeds, 'runnable': w['id'] in RUNNABLE,
            'n_sat_window': hdr['nsat'], 'driver_gaps': hdr['driver_gaps'],
        }
        out.append(item)
        if item['runnable']:
            raw = np.fromfile(os.path.join(PROC, 'replay', w['id'] + '.bin'), dtype='<f4')
            per = hdr['n'] * 3
            r = raw[:hdr['nsat'] * per].reshape(hdr['nsat'], per)
            v = raw[hdr['nsat'] * per:].reshape(hdr['nsat'], per)
            np.concatenate([r[slots].ravel(), v[slots].ravel()]).astype('<f4').tofile(os.path.join(OUT, 'traj', w['id'] + '.bin'))
    json.dump({'rules': ev['rules'], 'windows': out}, open(os.path.join(OUT, 'windows.json'), 'w'), separators=(',', ':'))

    named = json.load(open(os.path.join(PROC, 'named_events.json')))
    json.dump(named, open(os.path.join(OUT, 'named.json'), 'w'), separators=(',', ':'))

    summ_p = os.path.join(ROOT, 'SUMMARY.json')
    summary = json.load(open(summ_p)) if os.path.exists(summ_p) else None
    if summary:
        summary.pop('method', None)
        for a, A in summary['arms'].items():
            if a != 'main':  # the page shows per-period tables for main and calib only
                if a != 'calib':
                    A.pop('by_window', None)
                A.pop('by_kind', None)
    tuned = json.load(open(os.path.join(ROOT, 'results', 'tuned_e.json')))['best']
    res = {'summary': summary, 'tuned': tuned, 'records': {}, 'trajectories': None}
    csv = os.path.join(ROOT, 'RESULTS.csv')
    if os.path.exists(csv):
        tr = replayed_trajectories(pd.read_csv(csv, usecols=['arm', 'window', 'group']))
        allp = set().union(*tr.values())
        mp = tr.get('main', set())
        res['trajectories'] = {'main_pairs': len(mp), 'main_satellites': len({n for _, n in mp}),
                               'all_pairs': len(allp), 'all_satellites': len({n for _, n in allp})}
    main_p = os.path.join(ROOT, 'results', 'runs', 'main.jsonl')
    if os.path.exists(main_p):
        want = {w['id'] for w in out if w['runnable']}
        with open(main_p) as f:
            for line in f:
                r = json.loads(line)
                if r['window'] in want and r['group'] == 0:
                    s = r['id'].split('|')[3]
                    code = r['id'].split('|')[4]
                    res['records'].setdefault(r['window'], {}).setdefault(s, {})[code] = fingerprint(r)
    json.dump(res, open(os.path.join(OUT, 'results.json'), 'w'), separators=(',', ':'))
    print('windows', len(out), 'runnable', RUNNABLE, 'records', {k: len(v) for k, v in res['records'].items()})


if __name__ == '__main__':
    main()

"""Tune baseline E on the CALIBRATION windows only (windows starting in 2000).

Objective, declared before any evaluation run:
    J = completion_rate - 100 * undetected_error_rate
where completion_rate = correct outputs / arrived inputs and
undetected_error_rate = corrupted delivered outputs / arrived inputs (an
undetected wrong answer costs as much as 100 lost answers). Mean over
calibration windows x seeds. Grid below; the best setting is written to
results/tuned_e.json and used unchanged for every evaluation run.
Vantage is NOT tuned: it runs with the repository's defaults.
"""
import itertools
import json
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from runner import ROOT, groups_for, load_hdr, run_jobs  # noqa: E402

OUT = os.path.join(ROOT, 'results')
SEEDS = range(1, 6)
GRID = {'fluxDmr': [50, 200, 1000, 5000], 'fluxTmr': [500, 2000, 10000, 1e12], 'katSec': [240, 600]}


def main():
    ev = json.load(open(os.path.join(ROOT, 'data', 'processed', 'events.json')))['windows']
    cal = [w['id'] for w in ev if w['split'] == 'calibration']
    jobs = []
    combos = [c for c in itertools.product(*GRID.values()) if c[1] > c[0]]
    for ci, c in enumerate(combos):
        params = dict(zip(GRID.keys(), c))
        for wid in cal:
            g = groups_for(load_hdr(wid), 1)[0]
            for s in SEEDS:
                jobs.append({'id': f'tuneE-{ci}-{wid}-{s}', 'window': wid, 'slots': g, 'hw': 'orin-nx', 'policy': 'tuned-scheduler',
                             'seed': 50000 + s, 'tuned': params, 'combo': ci, 'arm': 'tuning'})
    path = os.path.join(OUT, 'tuning_e.jsonl')
    os.makedirs(OUT, exist_ok=True)
    run_jobs(jobs, path, label='tune-E')
    rows = [json.loads(l) for l in open(path)]
    score = {}
    for r in rows:
        ci = int(r['id'].split('-')[1])
        arr = sum(x['arrived'] for x in r['perSat'])
        cor = sum(x['delivered'] - x['corrupt'] for x in r['perSat'])
        bad = sum(x['corrupt'] for x in r['perSat'])
        score.setdefault(ci, []).append(cor / arr - 100 * bad / arr)
    best = max(score, key=lambda k: (np.mean(score[k]), -k))
    res = {'objective': 'mean over calibration windows x seeds of completion_rate - 100 * undetected_error_rate',
           'calibration_windows': cal, 'seeds': list(SEEDS), 'grid': GRID,
           'scores': {json.dumps(dict(zip(GRID.keys(), combos[k]))): round(float(np.mean(v)), 6) for k, v in sorted(score.items())},
           'best': dict(zip(GRID.keys(), combos[best])), 'best_score': float(np.mean(score[best]))}
    json.dump(res, open(os.path.join(OUT, 'tuned_e.json'), 'w'), indent=1)
    print('best', res['best'], res['best_score'])


if __name__ == '__main__':
    main()

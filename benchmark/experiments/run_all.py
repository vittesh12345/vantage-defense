"""The benchmark's experiment plan. Declared here before the evaluation runs.

Arms
  main        Orin NX class, every evaluation window, no crosslinks,
              storms: 4 disjoint satellite groups (96 trajectories),
              quiet:  2 groups (48 trajectories), 30 seeds, 6 policies.
  calib       Orin NX class, calibration windows, 1 group, 10 seeds (reported
              separately; never pooled with evaluation).
  hw-agx      AGX Orin class, every evaluation window, group 0, 30 seeds.
  hw-fpga     Radiation-tolerant FPGA, every evaluation window, group 0, 30 seeds.
  sens-*      One-at-a-time sensitivity, windows SENS_WINDOWS, group 0,
              10 seeds, Orin NX class (see SENS below).
  xlink       HYPOTHETICAL: the same 24 real trajectories treated as one
              fleet that can exchange workloads over modeled crosslinks.
              Real satellites from different operators could not do this.

Policies: A none, B baseline/ride-out, C baseline/safe-payload,
D static-tmr, E tuned-scheduler (parameters from results/tuned_e.json,
tuned on calibration windows only), V vantage (repository defaults).
Seeds are shared across policies (common random numbers).

Run:  benchmark/.venv/bin/python -I benchmark/experiments/run_all.py [arm ...]
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from runner import ROOT, groups_for, load_hdr, run_jobs  # noqa: E402

RES = os.path.join(ROOT, 'results')
POLICIES = [('A', 'none', None), ('B', 'baseline', 'ride-out'), ('C', 'baseline', 'safe-payload'),
            ('D', 'static-tmr', None), ('E', 'tuned-scheduler', None), ('V', 'vantage', None)]
SENS_WINDOWS = ['S20031027', 'S20011103', 'Q20031010', 'Q20020404']
SENS = {
    'sens-sigma-x0.1': {'sigmaScale': 0.1},
    'sens-sigma-x10': {'sigmaScale': 10},
    'sens-gcr-10': {'model': {'gcrFreeIndex': 10}},
    'sens-gcr-1000': {'model': {'gcrFreeIndex': 1000}},
    'sens-cutoff-0': {'model': {'cutoffShiftDegPer100nT': 0}},
    'sens-cutoff-4': {'model': {'cutoffShiftDegPer100nT': 4}},
    'sens-ap8min': {'model': {'ap8': 'min'}},
    'sens-latency-30min': {'model': {'latencySec': 1800}},
    'sens-agent-5W': {'agentW': 5},
    'sens-hidden-gap': {'truthSeuScale': 2},
    'sens-thermal-stress': {'radScale': 0.55},
    'sens-no-latch-weights': {'selScale': 0, 'weightsScale': 0},
    'sens-weights-x10': {'weightsScale': 10},
}


def windows():
    return json.load(open(os.path.join(ROOT, 'data', 'processed', 'events.json')))['windows']


def jobs_for(arm, wids, ngroups, seeds, hw='orin-nx', extra=None, tuned=None, seed_base=0, incidents_for=None):
    jobs = []
    for wi, wid in enumerate(wids):
        hdr = load_hdr(wid)
        G = ngroups(hdr) if callable(ngroups) else ngroups
        for g, slots in enumerate(groups_for(hdr, G)):
            for s in seeds:
                seed = seed_base + 100000 * (wi + 1) + 1000 * g + s
                for code, pol, doc in POLICIES:
                    j = {'id': f'{arm}|{wid}|g{g}|s{s}|{code}', 'arm': arm, 'window': wid, 'group': g, 'slots': slots, 'hw': hw,
                         'policy': pol, 'doctrine': doc, 'code': code, 'seed': seed}
                    if pol == 'tuned-scheduler':
                        j['tuned'] = tuned
                    if extra:
                        j.update(json.loads(json.dumps(extra)))
                    if incidents_for and pol == 'vantage' and incidents_for(wid, g, s):
                        j['incidents'] = True
                    jobs.append(j)
    return jobs


def main(arms):
    tuned = json.load(open(os.path.join(RES, 'tuned_e.json')))['best']
    ev = windows()
    evals = [w['id'] for w in ev if w['split'] == 'evaluation']
    cals = [w['id'] for w in ev if w['split'] == 'calibration']
    storms = {w['id'] for w in ev if w['kind'] == 'storm'}
    plan = {
        'main': lambda: jobs_for('main', evals, lambda h: 4 if h['kind'] == 'storm' else 2, range(1, 31), tuned=tuned,
                                 incidents_for=lambda wid, g, s: s <= 3),
        'calib': lambda: jobs_for('calib', cals, 1, range(1, 11), tuned=tuned),
        'hw-agx': lambda: jobs_for('hw-agx', evals, 1, range(1, 31), hw='agx-orin', tuned=tuned),
        'hw-fpga': lambda: jobs_for('hw-fpga', evals, 1, range(1, 31), hw='rt-fpga', tuned=tuned),
        'xlink': lambda: jobs_for('xlink', SENS_WINDOWS, 1, range(1, 11), extra={'noLinks': False}, tuned=tuned),
    }
    for k, v in SENS.items():
        plan[k] = (lambda k=k, v=v: jobs_for(k, SENS_WINDOWS, 1, range(1, 11), extra=v, tuned=tuned))
    os.makedirs(RES, exist_ok=True)
    for arm in arms or list(plan):
        jobs = plan[arm]()
        print(arm, len(jobs), 'jobs', flush=True)
        run_jobs(jobs, os.path.join(RES, 'runs', f'{arm}.jsonl'), workers=int(os.environ.get('BENCH_WORKERS', os.cpu_count() or 4)), label=arm)


if __name__ == '__main__':
    os.makedirs(os.path.join(RES, 'runs'), exist_ok=True)
    main(sys.argv[1:])

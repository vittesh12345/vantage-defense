"""Automated validation of the executed benchmark. Writes
results/validation_benchmark.json; exits non-zero if any check fails.
The website's Historical Replay page is only published when this passes.

Checks
  completeness    every job in the declared plan (run_all.py) has exactly one
                  line in results/runs/<arm>.jsonl; every line parses
  crn             runs of different policies with the same (arm, window,
                  group, seed) drew identical radiation faults
  split           calibration periods appear only in the calib arm; baseline E
                  was tuned on calibration periods only
  determinism     a random sample of recorded jobs re-run from scratch
                  reproduces its recorded line exactly (runtimeMs excepted)
  data            every replay window's driver gaps are below 1%, every
                  downloaded file matches its manifest checksum
  sanity          conservation: delivered + lost <= arrived (+ backlog),
                  undetected wrong outputs <= delivered, downtime <= duration

Run: benchmark/.venv/bin/python -I benchmark/validation/validate_benchmark.py [--sample N]
"""
import hashlib
import json
import os
import random
import subprocess
import sys
import tempfile
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
REPO = os.path.dirname(ROOT)
sys.path.insert(0, os.path.join(ROOT, 'experiments'))
import run_all  # noqa: E402

RES = os.path.join(ROOT, 'results')


def plan():
    """Rebuild the declared job list per arm, exactly as run_all.main does."""
    tuned = json.load(open(os.path.join(RES, 'tuned_e.json')))['best']
    ev = run_all.windows()
    evals = [w['id'] for w in ev if w['split'] == 'evaluation']
    cals = [w['id'] for w in ev if w['split'] == 'calibration']
    jf = run_all.jobs_for
    P = {
        'main': jf('main', evals, lambda h: 4 if h['kind'] == 'storm' else 2, range(1, 31), tuned=tuned, incidents_for=lambda w, g, s: s <= 3),
        'calib': jf('calib', cals, 1, range(1, 11), tuned=tuned),
        'hw-agx': jf('hw-agx', evals, 1, range(1, 31), hw='agx-orin', tuned=tuned),
        'hw-fpga': jf('hw-fpga', evals, 1, range(1, 31), hw='rt-fpga', tuned=tuned),
        'xlink': jf('xlink', run_all.SENS_WINDOWS, 1, range(1, 11), extra={'noLinks': False}, tuned=tuned),
    }
    for k, v in run_all.SENS.items():
        P[k] = jf(k, run_all.SENS_WINDOWS, 1, range(1, 11), extra=v, tuned=tuned)
    return P, cals


def main():
    n_sample = int(sys.argv[sys.argv.index('--sample') + 1]) if '--sample' in sys.argv else 12
    out = {'checks': {}, 'passed': True}

    def check(name, ok, **detail):
        out['checks'][name] = {'ok': bool(ok), **detail}
        out['passed'] &= bool(ok)
        print(f"[{'PASS' if ok else 'FAIL'}] {name} {json.dumps(detail)[:300]}")

    P, cals = plan()
    recs = {}
    bad_lines = 0
    for arm, jobs in P.items():
        path = os.path.join(RES, 'runs', f'{arm}.jsonl')
        lines = defaultdict(int)
        if os.path.exists(path):
            for line in open(path):
                try:
                    r = json.loads(line)
                except Exception:
                    bad_lines += 1
                    continue
                lines[r['id']] += 1
                recs[r['id']] = r
        want = {j['id'] for j in jobs}
        missing = len(want - set(lines))
        dup = sum(1 for k, v in lines.items() if v > 1)
        extra = len(set(lines) - want)
        check(f'completeness:{arm}', missing == 0 and dup == 0 and extra == 0, planned=len(want), recorded=len(lines), missing=missing, duplicated=dup, unplanned=extra)
    check('parse', bad_lines == 0, unparseable_lines=bad_lines)

    # common random numbers
    groups = defaultdict(set)
    for r in recs.values():
        k = tuple(r['id'].split('|')[:4])
        groups[k].add((r['radiationFaults']['latchup'], r['radiationFaults']['weights']))
    viol = [k for k, v in groups.items() if len(v) > 1]
    check('crn', not viol, unit_sets=len(groups), violations=len(viol))

    # calibration / evaluation separation
    leak = [r['id'] for r in recs.values() if r['window'] in cals and r['arm'] != 'calib']
    tw = set()
    tp = os.path.join(RES, 'tuning_e.jsonl')
    if os.path.exists(tp):
        for line in open(tp):
            tw.add(json.loads(line)['window'])
    check('split', not leak and tw <= set(cals), calibration_windows=cals, tuning_windows=sorted(tw), calibration_runs_outside_calib=len(leak))

    # sanity
    insane = []
    for r in recs.values():
        for p in r['perSat']:
            if p['corrupt'] > p['delivered'] + 1e-6 or p['downSec'] > r['durationSec'] + 1e-6 or p['delivered'] + p['lost'] > p['arrived'] + 1e-6:
                insane.append(r['id'])
                break
    check('sanity', not insane, runs=len(recs), violating_runs=len(insane), examples=insane[:3])

    # determinism: re-run a sample
    rng = random.Random(20261221)
    all_jobs = {j['id']: j for jobs in P.values() for j in jobs if j['id'] in recs}
    ids = sorted(all_jobs)
    sample = rng.sample(ids, min(n_sample, len(ids)))
    with tempfile.TemporaryDirectory() as td:
        jf = os.path.join(td, 'jobs.json')
        of = os.path.join(td, 'out.jsonl')
        json.dump([all_jobs[i] for i in sample], open(jf, 'w'))
        subprocess.run(['node', os.path.join(ROOT, 'replay', 'run.mjs'), jf, of], check=True, cwd=REPO)
        mism = []
        for line in open(of):
            r = json.loads(line)
            a = dict(r)
            b = dict(recs[r['id']])
            a.pop('runtimeMs', None)
            b.pop('runtimeMs', None)
            if json.dumps(a, sort_keys=True) != json.dumps(b, sort_keys=True):
                mism.append(r['id'])
    check('determinism', not mism, rerun=len(sample), mismatched=mism)

    # data
    import glob
    gaps = {}
    for f in glob.glob(os.path.join(ROOT, 'data', 'processed', 'replay', '*.json')):
        h = json.load(open(f))
        gaps[h['window']] = max(v['missing_frac'] for v in h['driver_gaps'].values())
    check('driver_gaps', max(gaps.values()) < 0.01, max_missing_frac=max(gaps.values()), worst=max(gaps, key=gaps.get))
    man = json.load(open(os.path.join(ROOT, 'data', 'raw', 'MANIFEST.json')))
    badsum = []
    for e in man['files']:
        p = os.path.join(ROOT, e['path']) if 'path' in e else None
        if not p or not os.path.exists(p):
            badsum.append(e.get('path') or e.get('url'))
            continue
        h = hashlib.sha256(open(p, 'rb').read()).hexdigest()
        if h != e['sha256']:
            badsum.append(e['path'])
    check('manifest', not badsum and not man['missing'], files=len(man['files']), mismatched_or_absent=len(badsum), missing_downloads=len(man['missing']))

    json.dump(out, open(os.path.join(RES, 'validation_benchmark.json'), 'w'), indent=1)
    print('PASSED' if out['passed'] else 'FAILED')
    return 0 if out['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())

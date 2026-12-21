"""Parallel job runner for the Node replay harness.

Splits a list of jobs into chunks and runs `node benchmark/replay/run.mjs`
on each with a fixed number of worker processes. Every job is deterministic
for its (window, slots, hardware, policy, seed, model) so re-running a job
reproduces its line exactly (except runtimeMs).
"""
import json
import os
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO = os.path.dirname(ROOT)
RUN = os.path.join(ROOT, 'replay', 'run.mjs')


def groups_for(window_hdr, G, size=24):
    """Deterministic satellite groups: satellites sorted by NORAD id, group g
    takes every G-th satellite starting at g, first `size` of them. Groups
    are disjoint."""
    order = sorted(range(len(window_hdr['satellites'])), key=lambda i: window_hdr['satellites'][i]['norad'])
    out = []
    for g in range(G):
        sl = order[g::G][:size]
        if len(sl) < size:
            raise ValueError('not enough satellites for group')
        out.append(sl)
    return out


def replayed_trajectories(df):
    """Satellite-period trajectories actually replayed, per arm, from a
    RESULTS.csv frame: {arm: set((window, norad))}."""
    out = {}
    for arm, d in df.groupby('arm'):
        pairs = set()
        for w, dw in d.groupby('window'):
            hdr = load_hdr(w)
            G = int(dw.group.max()) + 1
            groups = groups_for(hdr, G)
            for g in dw.group.unique():
                for i in groups[int(g)]:
                    pairs.add((w, hdr['satellites'][i]['norad']))
        out[arm] = pairs
    return out


def load_hdr(wid):
    return json.load(open(os.path.join(ROOT, 'data', 'processed', 'replay', wid + '.json')))


def run_jobs(jobs, out_path, workers=4, chunk=6, label=''):
    done = set()
    if os.path.exists(out_path):
        for line in open(out_path):
            try:
                done.add(json.loads(line)['id'])
            except Exception:
                pass
    todo = [j for j in jobs if j['id'] not in done]
    # long Vantage jobs first, spread across chunks
    chunks = [todo[i::max(1, len(todo) // chunk)] for i in range(max(1, len(todo) // chunk))] if todo else []
    os.makedirs(os.path.join(ROOT, 'results', '.work'), exist_ok=True)
    tmpd = tempfile.mkdtemp(prefix='bench-', dir=os.path.join(ROOT, 'results', '.work'))
    t0 = time.time()
    n_done = [0]

    def work(k):
        c = chunks[k]
        jf = os.path.join(tmpd, f'jobs{k}.json')
        of = os.path.join(tmpd, f'out{k}.jsonl')
        json.dump(c, open(jf, 'w'))
        subprocess.run(['node', RUN, jf, of], check=True, cwd=REPO)
        with open(of) as f:
            lines = f.read()
        with open(out_path, 'a') as f:
            f.write(lines)
        n_done[0] += len(c)
        el = time.time() - t0
        print(f'{label} {n_done[0]}/{len(todo)} jobs, {el / 60:.1f} min elapsed', flush=True)

    with ThreadPoolExecutor(workers) as ex:
        list(ex.map(work, range(len(chunks))))
    print(f'{label} done: {len(todo)} new jobs in {(time.time() - t0) / 60:.1f} min ({len(done)} already present)')


if __name__ == '__main__':
    jobs = json.load(open(sys.argv[1]))
    run_jobs(jobs, sys.argv[2], workers=int(os.environ.get('BENCH_WORKERS', '4')))

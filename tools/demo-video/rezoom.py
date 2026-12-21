"""Reframe a recorded scene after the fact.

usage: python rezoom.py SCENE_DIR MAP.json

The zoom is only a crop applied by compose.py, so framing can be fixed
without recording again. MAP.json maps an old hold rectangle "x,y,w,h" to a
new [x, y, w, h]. Holds that match are replaced, and every eased move into
or out of them is recomputed with the same easing and frame count. The
original timeline is kept as timeline.orig.json."""
import json, os, shutil, sys

d, mp = sys.argv[1], json.load(open(sys.argv[2]))
p = os.path.join(d, 'timeline.json')
if not os.path.exists(os.path.join(d, 'timeline.orig.json')): shutil.copy(p, os.path.join(d, 'timeline.orig.json'))
tl = json.load(open(os.path.join(d, 'timeline.orig.json')))
fr = tl['frames']
key = lambda z: ','.join(f'{v:g}' for v in z)
remap = {k: v for k, v in mp.items()}

def ease(u): return 4 * u ** 3 if u < 0.5 else 1 - (-2 * u + 2) ** 3 / 2

# runs of identical zoom (holds), and the moves between them
runs, i = [], 0
while i < len(fr):
    j = i
    while j + 1 < len(fr) and fr[j + 1]['z'] == fr[i]['z']: j += 1
    runs.append((i, j)); i = j + 1
holds = [r for r in runs if r[1] - r[0] >= 2 or key(fr[r[0]]['z']) in remap]
new = [f['z'] for f in fr]
for a, b in holds:
    k = key(fr[a]['z'])
    if k in remap:
        for f in range(a, b + 1): new[f] = remap[k]
# recompute the moves between consecutive holds
for (a0, b0), (a1, b1) in zip(holds, holds[1:]):
    if b0 + 1 >= a1: continue
    A, B = new[b0], new[a1]
    if key(fr[b0]['z']) not in remap and key(fr[a1]['z']) not in remap: continue
    n = a1 - b0
    for s in range(1, n):
        u = ease(s / n)
        new[b0 + s] = [A[q] + (B[q] - A[q]) * u for q in range(4)]
changed = sum(1 for f, z in zip(fr, new) if f['z'] != z)
for f, z in zip(fr, new): f['z'] = [round(v, 1) for v in z]
json.dump(tl, open(p, 'w'))
print('reframed', changed, 'frames')

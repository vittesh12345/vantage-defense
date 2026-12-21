/* Runs one benchmark job in a worker: the same core the benchmark's node
   runner uses (benchmark/replay/core.mjs), on the same trajectories and
   measured drivers, fetched from this site. Nothing is precomputed. */

import { runJob, setProvider, ap8FromJson, windowFromBuffer } from '../../benchmark/replay/core.mjs';

let ap8json = null;
const wins = new Map();

async function loadWindow(id, slots) {
  if (wins.has(id)) return wins.get(id);
  const [hdr, buf] = await Promise.all([
    fetch(`../../benchmark/data/processed/replay/${id}.json`).then((r) => { if (!r.ok) throw new Error(`drivers ${r.status}`); return r.json(); }),
    fetch(`../data/traj/${id}.bin`).then((r) => { if (!r.ok) throw new Error(`trajectories ${r.status}`); return r.arrayBuffer(); }),
  ]);
  // the site ships only the 24 trajectories of benchmark group 0, in slot order
  const sub = { ...hdr, nsat: slots.length, satellites: slots.map((i) => hdr.satellites[i]) };
  const W = windowFromBuffer(sub, new Float32Array(buf));
  wins.set(id, W);
  return W;
}

onmessage = async (e) => {
  const { job, slots } = e.data;
  try {
    postMessage({ type: 'progress', f: 0, stage: 'loading' });
    if (!ap8json) ap8json = await fetch('../../benchmark/data/processed/ap8_p30_grid.json').then((r) => r.json());
    const W = await loadWindow(job.window, slots);
    setProvider({ window: () => W, ap8: (which) => ap8FromJson(ap8json, which) });
    job.slots = slots.map((_, k) => k);
    job.onProgress = (f) => postMessage({ type: 'progress', f, stage: 'running' });
    const res = runJob(job);
    delete res.runtimeMs;
    postMessage({ type: 'done', res });
  } catch (err) {
    postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};

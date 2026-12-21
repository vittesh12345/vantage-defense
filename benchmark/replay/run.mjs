// Historical replay harness (node): reads the replay files from disk and runs
// one job per line of the job list with the shared core (core.mjs), writing
// one JSON line per run. The browser page runs the same core.
//
//   node benchmark/replay/run.mjs <jobs.json> <out.jsonl>
//
// A job: { id, window, slots: [satellite indices in the window file, 24],
//   hw, policy ('vantage'|'baseline'|'none'|'static-tmr'|'tuned-scheduler'),
//   doctrine, seed, noLinks, durationSec, dt, model, sigmaScale, truthSeuScale,
//   tuned, agentW, incidents (bool) }
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runJob as coreRun, setProvider, ap8FromJson, windowFromBuffer } from './core.mjs';

export { MODEL_DEFAULTS } from './core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROC = path.join(HERE, '..', 'data', 'processed');

const windows = new Map();
let ap8json = null;
const fsProvider = {
  window(id) {
    if (!windows.has(id)) {
      const hdr = JSON.parse(fs.readFileSync(path.join(PROC, 'replay', id + '.json'), 'utf8'));
      const buf = fs.readFileSync(path.join(PROC, 'replay', id + '.bin'));
      windows.set(id, windowFromBuffer(hdr, new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)));
    }
    return windows.get(id);
  },
  ap8(which) {
    if (!ap8json) ap8json = JSON.parse(fs.readFileSync(path.join(PROC, 'ap8_p30_grid.json'), 'utf8'));
    return ap8FromJson(ap8json, which);
  },
};

export function runJob(job) {
  setProvider(fsProvider);
  return coreRun(job);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const jobs = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const fd = fs.openSync(process.argv[3], 'a');
  for (const job of jobs) fs.writeSync(fd, JSON.stringify(runJob(job)) + '\n');
  fs.closeSync(fd);
}

/* AI workloads and result verification. MATHEMATICAL MODEL.

   A workload is a stream of tasks (an image tile to classify, a radar frame
   to search, a shard of a fine-tuning batch). Tasks arrive at a fixed rate,
   wait in a buffer, and are processed by whichever satellite hosts the
   workload. The buffer is finite: if processing falls behind for long
   enough, the oldest input is dropped and that data is lost.

   Every result can be protected by a verification mode. Stronger modes catch
   more silent corruption and cost more compute, and compute is heat and
   power: this is the coupling at the centre of the whole simulation. */

/* Verification modes. overhead = compute multiplier; coverage = fraction of
   silent data corruptions caught before the result leaves the satellite.
   ABFT = algorithm-based fault tolerance (checksums carried through the
   matrix arithmetic). A caught corruption is recomputed; TMR votes it out. */
export const VERIF = Object.freeze({
  none: { key: 'none', label: 'None', short: 'NONE', overhead: 1.0, coverage: 0.0, corrects: false },
  abft: { key: 'abft', label: 'Checksums (ABFT)', short: 'ABFT', overhead: 1.15, coverage: 0.90, corrects: false },
  dmr: { key: 'dmr', label: 'Duplicate and compare', short: 'DMR', overhead: 2.05, coverage: 0.999, corrects: false },
  tmr: { key: 'tmr', label: 'Triplicate and vote', short: 'TMR', overhead: 3.1, coverage: 0.99999, corrects: true },
});
export const VERIF_ORDER = ['none', 'abft', 'dmr', 'tmr'];

/* Undetected-corruption tolerance by criticality (expected escaped errors
   per hour). A wildfire alert built on a corrupted inference is worse than a
   slightly wrong compression ratio. */
export const TOLERANCE = Object.freeze({ 1: 1.0, 2: 0.25, 3: 0.05 });

/* Input buffer depth by criticality, in minutes of arrivals. Critical
   streams are time-sensitive and are given short buffers on purpose:
   holding a wildfire tile for an hour defeats the point of detecting it. */
export const BUFFER_MIN = Object.freeze({ 1: 60, 2: 20, 3: 8 });

export const TEMPLATES = {
  wildfire: { name: 'Wildfire detection', crit: 3, taskWork: 600, ckptGB: 16, outMB: 4 },
  flood: { name: 'Flood extent mapping', crit: 3, taskWork: 900, ckptGB: 22, outMB: 12 },
  vessel: { name: 'Maritime vessel detection', crit: 3, taskWork: 450, ckptGB: 14, outMB: 2 },
  methane: { name: 'Methane plume detection', crit: 2, taskWork: 700, ckptGB: 18, outMB: 3 },
  crop: { name: 'Crop stress analytics', crit: 2, taskWork: 800, ckptGB: 20, outMB: 6 },
  change: { name: 'Infrastructure change detection', crit: 2, taskWork: 1000, ckptGB: 24, outMB: 8 },
  airq: { name: 'Air quality retrieval', crit: 2, taskWork: 500, ckptGB: 10, outMB: 2 },
  cloud: { name: 'Cloud masking', crit: 1, taskWork: 300, ckptGB: 6, outMB: 1 },
  compress: { name: 'Imagery compression', crit: 1, taskWork: 250, ckptGB: 4, outMB: 20 },
  finetune: { name: 'Model fine-tune shard', crit: 1, taskWork: 2400, ckptGB: 40, outMB: 50 },
};

/* Build a workload placed on a host. `util` is the share of the host's
   datasheet capacity the stream needs under ABFT, which fixes its arrival
   rate. */
export function makeWorkload(id, tplKey, hostIdx, util, hostCapCU) {
  const t = TEMPLATES[tplKey];
  const rate = util * hostCapCU / (VERIF.abft.overhead * t.taskWork); // tasks per second
  return {
    id,
    tpl: tplKey,
    name: t.name,
    crit: t.crit,
    taskWork: t.taskWork,
    ckptGB: t.ckptGB,
    outMB: t.outMB,
    rate,
    bufferCap: rate * BUFFER_MIN[t.crit] * 60,
    host: hostIdx,
    verif: 'abft',
    state: 'run',          // run | defer | halted
    backlog: 0,
    arrived: 0,
    delivered: 0,          // results that left the satellite (correct or not)
    corrupt: 0,            // GROUND TRUTH: delivered results that were silently wrong
    caught: 0,             // corruptions caught by verification
    lost: 0,               // inputs dropped (buffer overflow, lost in a crash)
    alloc: 0,              // CU/s this step
    weightsBad: false,     // GROUND TRUTH: corrupted model weights (software fault)
    deferUntil: 0,
    migrations: 0,
  };
}

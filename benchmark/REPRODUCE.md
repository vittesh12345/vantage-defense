# Reproducing the benchmark

One command, from the repository root:

```bash
bash benchmark/reproduce.sh
```

It creates `benchmark/.venv`, downloads the public data, builds every dataset, validates orbits, runs the tests, tunes baseline E on the calibration periods (skipped if `results/tuned_e.json` exists), runs every experiment arm, computes statistics, builds the incident dataset and figures, validates the executed benchmark (including a browser reproduction check), and writes the reports. It exits non-zero if any validation fails.

For a check that finishes in minutes (pipeline, validation, tests and one small arm):

```bash
bash benchmark/reproduce.sh --quick
```

## Requirements

- Python 3.13 (`PYTHON=/path/to/python3.13` to choose one), Node.js 20 or later, about 1 GB of disk.
- Playwright with Chromium (only for the browser check and the PDF): `npm i -g playwright && npx playwright install chromium` if it is not already installed.
- Network access to `celestrak.org` (historical element sets, Kp) and `gov-nasa-hdrl-data1.s3.amazonaws.com` (NASA SPDF archive mirror: OMNI). No accounts, keys or payments.
- Time: about 5 hours on 4 cores for every arm (15,120 runs). `BENCH_WORKERS` sets the number of parallel node processes (default: CPU count).

## Determinism

Every run is deterministic in its job specification (period, satellite group, hardware class, policy, seed, model settings). Re-running a job reproduces its line in `results/runs/<arm>.jsonl` exactly, except `runtimeMs`; `validate_benchmark.py` re-runs a random sample to check this. Runs are resumable: an interrupted `run_all.py` skips jobs whose ids are already recorded. The raw logs are large, so the repository keeps gzip copies (`results/runs/<arm>.jsonl.gz`); `bash benchmark/reproduce.sh --from-committed` unpacks them first and runs only missing jobs, while the default runs every job again.

Downloads are pinned by SHA-256 in `data/raw/MANIFEST.json`. If an upstream archive changes, `validate_benchmark.py` reports the mismatch rather than silently using new data.

## Step by step

| Step | Command | Output |
|---|---|---|
| Download | `python download/fetch.py` | `data/raw/`, `MANIFEST.json` |
| Space weather | `python datasets/build_spaceweather.py` | `sw_5min.parquet`, `sw_hourly.parquet`, `kp_3h.parquet` |
| Element sets | `python datasets/build_tles.py` | `tles.parquet` |
| Periods | `python datasets/select_events.py` | `events.json` |
| Named storms | `python datasets/characterize_named_events.py` | `named_events.json` |
| Trajectories | `python orbital/build_trajectories.py` | `traj/*.npz`, `trajectories.json` |
| AP8 grid | `python radiation/build_ap8_grid.py` | `ap8_p30_grid.json` |
| Replay files | `python replay/export_window.py` | `replay/<id>.json`, `replay/<id>.bin` |
| Orbit validation | `python validation/validate_orbits.py` | `results/validation_orbits.json` |
| Tune E | `python experiments/tune_e.py` | `results/tuned_e.json` |
| Experiments | `python experiments/run_all.py [arm ...]` | `results/runs/<arm>.jsonl` |
| Statistics | `python experiments/analyze.py` | `RESULTS.csv`, `SUMMARY.json` |
| Incidents | `python experiments/build_incidents.py` | `INCIDENTS.parquet`, `INCIDENTS.csv` |
| Figures | `python reports/make_figures.py` | `reports/figures/*.png` |
| Validation | `python validation/validate_benchmark.py`, `node validation/browser_check.cjs` | `results/validation_*.json` |
| Website data | `python web/export_site.py` | `historical/data/` |
| Reports | `python reports/make_report.py`, `node reports/make_pdf.cjs` | `BENCHMARK_REPORT.md/.pdf`, `VALIDATION_REPORT.md` |

Paths are relative to `benchmark/`; run Python as `benchmark/.venv/bin/python -I benchmark/<script>` from the repository root.

## A single run by hand

```bash
echo '[{"id":"demo","window":"S20031027","slots":[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23],"hw":"orin-nx","policy":"vantage","seed":1}]' > /tmp/job.json
node benchmark/replay/run.mjs /tmp/job.json /tmp/out.jsonl
```

Or open `historical/` on a local static server (`python3 -m http.server` at the repository root) and use "Run it yourself": the page runs the same core in a Web Worker and checks the result against the recorded run.

#!/usr/bin/env bash
# One command to reproduce the historical benchmark from public data.
#
#   bash benchmark/reproduce.sh            # everything (about 5 h on 4 cores)
#   bash benchmark/reproduce.sh --quick    # pipeline, validation and tests,
#                                          # plus one small experiment arm
#
# Needs: python3.13 (or set PYTHON), node >= 20, network access to
# celestrak.org and gov-nasa-hdrl-data1.s3.amazonaws.com. No credentials.
# Runs are resumable: re-running skips jobs already in results/runs/*.jsonl.
set -euo pipefail
cd "$(dirname "$0")/.."
PY_BOOT="${PYTHON:-python3.13}"
VENV=benchmark/.venv
QUICK=0; [ "${1:-}" = "--quick" ] && QUICK=1

step() { printf '\n== %s\n' "$*"; }

step "Python environment ($VENV)"
[ -x "$VENV/bin/python" ] || "$PY_BOOT" -m venv "$VENV"
"$VENV/bin/pip" install -q -r benchmark/requirements.txt
PY="$VENV/bin/python -I"

step "Download public data (checksummed manifest in benchmark/data/raw/MANIFEST.json)"
$PY benchmark/download/fetch.py

step "Build datasets"
$PY benchmark/datasets/build_spaceweather.py
$PY benchmark/datasets/build_tles.py
$PY benchmark/datasets/select_events.py
$PY benchmark/datasets/characterize_named_events.py

step "Trajectories, radiation grid, replay files"
$PY benchmark/orbital/build_trajectories.py
$PY benchmark/radiation/build_ap8_grid.py
$PY benchmark/replay/export_window.py

step "Validation"
$PY benchmark/validation/validate_orbits.py

step "Tests"
node --test benchmark/tests/*.test.mjs
$PY -m unittest discover -s benchmark/tests -p 'test_*.py'

step "Tune baseline E on calibration periods only"
[ -f benchmark/results/tuned_e.json ] || $PY benchmark/experiments/tune_e.py

step "Experiments"
if [ "$QUICK" = 1 ]; then
  $PY benchmark/experiments/run_all.py sens-no-latch-weights
else
  $PY benchmark/experiments/run_all.py main calib hw-agx hw-fpga \
    sens-no-latch-weights sens-sigma-x0.1 sens-sigma-x10 sens-gcr-10 sens-gcr-1000 \
    sens-cutoff-0 sens-cutoff-4 sens-ap8min sens-latency-30min sens-agent-5W \
    sens-hidden-gap sens-thermal-stress sens-weights-x10 xlink
fi

step "Statistics, incident dataset, figures"
$PY benchmark/experiments/analyze.py
$PY benchmark/experiments/build_incidents.py
$PY benchmark/reports/make_figures.py

step "Validation of the executed benchmark"
VALID=0
$PY benchmark/validation/validate_benchmark.py || VALID=1
node --test benchmark/tests/*.test.mjs > benchmark/results/tests_node.txt 2>&1 || VALID=1
$PY -m unittest discover -s benchmark/tests -p 'test_*.py' > benchmark/results/tests_python.txt 2>&1 || VALID=1
bash tests/run-all.sh > benchmark/results/tests_site.txt 2>&1 || VALID=1
$PY benchmark/web/export_site.py
node benchmark/validation/browser_check.cjs || VALID=1

step "Report"
$PY benchmark/reports/make_report.py
node benchmark/reports/make_pdf.cjs
echo
if [ "$VALID" = 0 ]; then echo "Validation PASSED."; else echo "Validation FAILED: see benchmark/VALIDATION_REPORT.md"; fi
echo "See benchmark/BENCHMARK_REPORT.md and benchmark/SUMMARY.json."
exit $VALID

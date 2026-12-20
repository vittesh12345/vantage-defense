#!/usr/bin/env bash
# Every test, one mode at a time: the engine and data tests, then each
# acceptance suite in a headless browser (Playwright with Chromium).
#   bash tests/run-all.sh
# Live sky and Replay run on fixed inputs (tests/fixtures/live/snapshot and
# data/samples), so their results do not depend on when they are run.
set -u
cd "$(dirname "$0")/.."
fail=0
run() { echo; echo "== $1"; shift; "$@" || fail=1; }
run "Engine, SGP4, snapshots, pipeline, importer, replay" node --test tests/*.test.mjs
run "Guided scenario and sandbox" node tests/acceptance.cjs
run "Live sky (fixed snapshot)" node tests/acceptance-live.cjs
run "Replay (synthetic sample)" node tests/acceptance-replay.cjs
run "Design and usability" node tests/acceptance-ux.cjs
echo
if [ "$fail" = 0 ]; then echo "All suites passed."; else echo "Some suites failed."; fi
exit "$fail"

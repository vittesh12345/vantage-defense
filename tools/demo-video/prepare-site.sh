#!/usr/bin/env bash
# Builds the isolated recording copy of the site: the production tree from a
# git ref (default origin/main), plus one recording-only change that never
# ships: ?capture=1 pins the Live sky globe at full resolution. (Its adaptive
# quality reads frame times, and frame-by-frame capture makes every frame look
# slow.) Usage: prepare-site.sh OUT_DIR [REF]
set -euo pipefail
out=${1:?out dir}; ref=${2:-origin/main}
repo=$(cd "$(dirname "$0")/../.." && pwd)
rm -rf "$out"; mkdir -p "$out"
git -C "$repo" archive "$ref" | tar -x -C "$out"
f="$out/mission-control/js/live/sky-globe.js"
python3 - "$f" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
old = "    if (state.slowFor > 1500 && dpr > 0.75)"
assert s.count(old) == 1, 'sky-globe.js changed: update prepare-site.sh'
s = s.replace(old, "    if (new URLSearchParams(location.search).has('capture')) { renderer.render(scene, camera); return; }\n" + old)
open(p, 'w').write(s)
PY
echo "recording copy of $ref in $out"

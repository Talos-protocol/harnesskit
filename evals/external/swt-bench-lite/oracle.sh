#!/usr/bin/env bash
# Oracle sanity for the SWT-bench Lite adapter: feed the GOLD test patches to the
# OFFICIAL harness (fail-before / pass-after against the gold code patch, in Docker)
# and expect ~100% resolved. This validates our wiring, never a model.
#
# usage: oracle.sh [N=10] [TAG=hk-oracle-v1]
# One instance at a time. Instance images are removed after each instance
# (--cache_level env --clean True); env images too if free disk < MIN_FREE_GB.
set -uo pipefail
N="${1:-10}"
TAG="${2:-hk-oracle-v1}"
HERE="$(cd "$(dirname "$0")" && pwd)"
SWTBENCH_HOME="${SWTBENCH_HOME:-$HOME/bench/swt-bench}"
MIN_FREE_GB="${MIN_FREE_GB:-150}"
WORKERS="${WORKERS:-1}"
OUT="${OUT:-$HERE/cache/oracle-$TAG}"
mkdir -p "$OUT"
# WSL2 hosts often inherit a Docker Desktop credsStore ("desktop.exe") that fails
# when the harness builds images; use a clean client config (public images only).
if [ -z "${DOCKER_CONFIG:-}" ] && grep -q credsStore "$HOME/.docker/config.json" 2>/dev/null; then
  export DOCKER_CONFIG="$HOME/bench/docker-config"
  mkdir -p "$DOCKER_CONFIG"
  [ -f "$DOCKER_CONFIG/config.json" ] || echo '{}' > "$DOCKER_CONFIG/config.json"
fi
cd "$SWTBENCH_HOME"
PY="$SWTBENCH_HOME/.venv/bin/python"

"$PY" "$HERE/select_instances.py" --n "$N" --salt "swtbench-lite-oracle-v1" > "$OUT/instances.txt"
echo "instances: $(tr '\n' ' ' < "$OUT/instances.txt")"

while read -r iid; do
  [ -z "$iid" ] && continue
  run_id="$TAG-$iid"
  if [ -f "evaluation_results/gold.$run_id.json" ]; then echo "skip $iid (done)"; continue; fi
  start=$(date +%s)
  echo "=== $iid ($(date -Is))"
  "$PY" -m src.main \
    --dataset_name princeton-nlp/SWE-bench_Lite \
    --filter_swt \
    --predictions_path gold \
    --instance_ids "$iid" \
    --max_workers "$WORKERS" \
    --cache_level env --clean True \
    --run_id "$run_id" > "$OUT/$iid.log" 2>&1
  echo "exit $? after $(( $(date +%s) - start ))s"
  grep -E "Instances (resolved|unresolved|with errors)" "$OUT/$iid.log" || true
  # disk guard: the instance image is never reused, remove it (the harness's own
  # --clean does not always catch it), then dangling layers
  docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^(exec|sweb|swtb)\.eval\.' | xargs -r docker rmi -f > /dev/null 2>&1 || true
  docker image prune -f > /dev/null 2>&1 || true
  free_gb=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)
  if [ "$free_gb" -lt "$MIN_FREE_GB" ]; then
    echo "disk guard: ${free_gb}G free < ${MIN_FREE_GB}G, removing env images"
    docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^(exec|sweb|swtb)\.env\.' | xargs -r docker rmi -f > /dev/null 2>&1 || true
  fi
done < "$OUT/instances.txt"

"$PY" -I "$HERE/collect_oracle.py" --swtbench "$SWTBENCH_HOME" --tag "$TAG" --instances "$OUT/instances.txt" > "$OUT/summary.json"
cat "$OUT/summary.json"

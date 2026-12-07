#!/usr/bin/env bash
# Install the OFFICIAL SWT-bench evaluation harness (logic-star-ai/swt-bench, MIT)
# into a uv-managed venv. We never reimplement its grader.
#
#   SWTBENCH_HOME   where to clone it (default ~/bench/swt-bench)
#   SWTBENCH_REF    pinned commit (default below; bump deliberately and note it in CHANGELOG.md)
set -euo pipefail
SWTBENCH_HOME="${SWTBENCH_HOME:-$HOME/bench/swt-bench}"
SWTBENCH_REF="${SWTBENCH_REF:-be12d4c}"
UV="${UV:-$(command -v uv || echo "$HOME/.local/bin/uv")}"

if [ ! -d "$SWTBENCH_HOME/.git" ]; then
  mkdir -p "$(dirname "$SWTBENCH_HOME")"
  git clone -q https://github.com/logic-star-ai/swt-bench.git "$SWTBENCH_HOME"
fi
cd "$SWTBENCH_HOME"
git fetch -q origin || true
git checkout -q "$SWTBENCH_REF"
"$UV" sync --frozen
echo "swt-bench $(git rev-parse --short HEAD) installed in $SWTBENCH_HOME/.venv"
docker version --format 'docker {{.Server.Version}}'

#!/bin/sh
# Print the active HarnessKit run for this worktree, then up to five recent runs.
# Usage: sh find-run.sh [repo-root]
# Output lines: "active <run_id>" and "recent <run_id> <harness>". Exit 1 when none.
root="${1:-.}"
found=1
if [ -f "$root/.harness/active.json" ]; then
  id=$(sed -n 's/.*"run_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$root/.harness/active.json" | head -n 1)
  if [ -n "$id" ]; then echo "active $id"; found=0; fi
fi
for j in $(ls -t "$root"/.harness/runs/*/journal.jsonl 2>/dev/null | head -n 5); do
  d=$(dirname "$j")
  h=$(sed -n 's/.*"harness"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$d/session.json" 2>/dev/null | head -n 1)
  echo "recent $(basename "$d") ${h:-unknown}"
  found=0
done
exit $found

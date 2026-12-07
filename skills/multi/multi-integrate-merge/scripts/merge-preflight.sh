#!/bin/sh
# Predict whether a task branch merges cleanly into the integration branch, without
# touching any work tree or index (git merge-tree, git >= 2.38).
# Usage: sh merge-preflight.sh <integration-branch> <task-branch>
# Exit 0 and "CLEAN" when it merges; exit 1 with "CONFLICT <path>" lines otherwise.
[ $# -eq 2 ] || { echo "usage: merge-preflight.sh <integration-branch> <task-branch>" >&2; exit 2; }
out=$(git merge-tree --write-tree --name-only --no-messages "$1" "$2" 2>&1)
code=$?
if [ "$code" -eq 0 ]; then echo "CLEAN"; exit 0; fi
if [ "$code" -eq 1 ]; then
  echo "$out" | sed -n '2,$p' | sed '/^$/d' | sed 's/^/CONFLICT /'
  exit 1
fi
echo "merge-tree failed (exit $code): $out"; exit 2

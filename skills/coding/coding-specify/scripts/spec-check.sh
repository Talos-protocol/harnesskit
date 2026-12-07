#!/bin/sh
# Mirror the coding spec gate: run the spec command twice from the repo root.
# "fail": both runs exit non-zero (bugfix, feature). "pass": both exit 0 (refactor).
# Usage: sh spec-check.sh fail|pass <command>
# Exit 0 when the gate would pass; prints both exit codes and the first run's tail.
[ $# -ge 2 ] || { echo "usage: spec-check.sh fail|pass <command>" >&2; exit 2; }
want="$1"; shift; cmd="$*"
out=$(mktemp) || exit 2
sh -c "$cmd" >"$out" 2>&1; a=$?
sh -c "$cmd" >/dev/null 2>&1; b=$?
echo "exit codes: $a $b"
tail -n 25 "$out"; rm -f "$out"
if [ $((a == 0)) -ne $((b == 0)) ]; then echo "NOT DETERMINISTIC"; exit 1; fi
if [ "$want" = fail ] && [ "$a" -ne 0 ]; then echo "SPEC RED (gate passes); check the tail shows your assertion, not an import or syntax error"; exit 0; fi
if [ "$want" = pass ] && [ "$a" -eq 0 ]; then echo "SPEC GREEN (gate passes for a refactor)"; exit 0; fi
echo "GATE WOULD FAIL: wanted $want"; exit 1

#!/bin/sh
# Mirror the triage repro gate locally: run a command N times from the repo root.
# Red = every run exits non-zero AND the first run's output contains the signature.
# Usage: sh red-check.sh <runs> <signature> <command>
# Exit 0 and "RED n/n" only when red; otherwise exit 1 with the reason and an output tail.
[ $# -ge 3 ] || { echo "usage: red-check.sh <runs> <signature> <command>" >&2; exit 2; }
n="$1"; sig="$2"; shift 2; cmd="$*"
out=$(mktemp) || exit 2
i=0; red=0; codes=""; slow=0
while [ "$i" -lt "$n" ]; do
  t0=$(date +%s)
  if [ "$i" -eq 0 ]; then sh -c "$cmd" >"$out" 2>&1; c=$?; else sh -c "$cmd" >/dev/null 2>&1; c=$?; fi
  [ $(( $(date +%s) - t0 )) -gt 60 ] && slow=1
  codes="$codes $c"; [ "$c" -ne 0 ] && red=$((red + 1)); i=$((i + 1))
done
echo "exit codes:$codes"
[ "$slow" -eq 1 ] && echo "WARNING: a run took over 60s; the gate times out at 60s"
if [ "$red" -ne "$n" ]; then echo "NOT RED: $red/$n runs exited non-zero"; tail -n 20 "$out"; rm -f "$out"; exit 1; fi
if ! grep -qF -- "$sig" "$out"; then echo "NO SIGNATURE: \"$sig\" not in the first run's output"; tail -n 20 "$out"; rm -f "$out"; exit 1; fi
rm -f "$out"
echo "RED $n/$n, signature found"

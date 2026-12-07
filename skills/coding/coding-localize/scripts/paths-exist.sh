#!/bin/sh
# Check that every cited path exists in the work tree (the localize.paths-exist gate).
# Accepts "path", "path:line" or "path#symbol". Usage: sh paths-exist.sh <path>...
# Exit 0 when all exist; otherwise prints "MISSING <path>" lines and exits 1.
[ $# -ge 1 ] || { echo "usage: paths-exist.sh <path>..." >&2; exit 2; }
missing=0
for p in "$@"; do
  f=${p%%#*}; f=${f%%:*}
  if [ -e "$f" ]; then echo "ok $f"; else echo "MISSING $f"; missing=1; fi
done
exit $missing

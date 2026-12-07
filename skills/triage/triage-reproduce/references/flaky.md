# Flaky and timing bugs

Read in step 6 when `red-check.sh` reports fewer red runs than runs.

The gate needs 3/3 red. A 20 % flake is red 3/3 less than 1 % of the time. Raise
the **rate inside one invocation**: loop the trigger and exit non-zero on the first
occurrence of the symptom.

```sh
#!/bin/sh
# .harness/capsules/19/repro.sh: red when any of 200 tries shows the lost update
i=0
while [ $i -lt 200 ]; do
  out=$(node .harness/capsules/19/once.mjs 2>&1) || { echo "$out"; exit 1; }
  i=$((i + 1))
done
echo "no failure in 200 tries"; exit 0
```

With a per-try rate p, 200 tries miss with probability (1-p)^200: about 4e-20 at
p = 0.2, and 13 % at p = 0.01. When p is that low, raise it first:

| Lever | How |
|---|---|
| Concurrency | Run the racing operations in parallel (`Promise.all`, threads, `&` and `wait`) |
| Narrow the window | Add a sleep or yield at the suspected interleaving point, in a capsule copy of the harness only |
| Stress | Smaller pool, lower timeout, more items |
| Pin the rest | `TZ=UTC`, fixed seed, `LC_ALL=C`, sorted iteration |

Keep the whole loop under 60 s; report the rate you measured in `notes`
("fails 41/200 single runs; loop is red 10/10").

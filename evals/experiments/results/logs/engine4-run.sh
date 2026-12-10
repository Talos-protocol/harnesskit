#!/bin/bash
# Engine-4, one benchmark: the warm-up (one shard, so the record builds in order), then the test
# round on two shards sharing the same store, then the merge.
set -u
b="$1"
cd "$(dirname "$0")/../../../.."
export HK_ENGINE_AUTOBUILD=0
export HK_EVAL_EXPERIENCE_DIR="$PWD/evals/experiments/results/experience/engine4"
R=evals/experiments/results
node ts/src/evals/cli.ts lift run evals/experiments/engine4-warmup-$b-claude-code.json --results-root $R/shards-engine4-warmup-$b > $R/logs/engine4-warmup-$b.log 2>&1
for i in 0 1; do
  node ts/src/evals/cli.ts lift run evals/experiments/engine4-test-$b-claude-code.json --shard $i/2 --results-root $R/shards-engine4-test-$b-$i > $R/logs/engine4-test-$b-$i.log 2>&1 &
done
wait
node ts/src/evals/cli.ts lift merge evals/experiments/engine4-test-$b-claude-code.json --from $R/shards-engine4-test-$b-0 --from $R/shards-engine4-test-$b-1 > $R/logs/engine4-test-$b-analysis.txt 2>&1
echo "done $b"

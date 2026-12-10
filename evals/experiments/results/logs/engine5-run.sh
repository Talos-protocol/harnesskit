#!/bin/bash
# Engine-5, one benchmark: the warm-up (one shard, so the record builds in order), then three
# independent seeds on the test tasks, each in its own copy of the warm-up's record, then the merge.
set -u
b="$1"; preset="$2"
cd "$(dirname "$0")/../../../.."
export HK_ENGINE_AUTOBUILD=0
export HK_EVAL_EXPERIENCE_DIR="$PWD/evals/experiments/results/experience/engine5"
R=evals/experiments/results
node ts/src/evals/cli.ts lift run evals/experiments/engine5-warmup-$b-claude-code.json --results-root $R/shards-engine5-warmup-$b > $R/logs/engine5-warmup-$b.log 2>&1
for s in 1 2 3; do
  mkdir -p "$HK_EVAL_EXPERIENCE_DIR/seed-$s"
  rm -rf "$HK_EVAL_EXPERIENCE_DIR/seed-$s/$preset"
  cp -R "$HK_EVAL_EXPERIENCE_DIR/$preset" "$HK_EVAL_EXPERIENCE_DIR/seed-$s/$preset"
done
export HK_EVAL_EXPERIENCE_SEEDED=1
for i in 0 1 2; do
  node ts/src/evals/cli.ts lift run evals/experiments/engine5-test-$b-claude-code.json --shard $i/3 --results-root $R/shards-engine5-test-$b-$i > $R/logs/engine5-test-$b-$i.log 2>&1 &
done
wait
node ts/src/evals/cli.ts lift merge evals/experiments/engine5-test-$b-claude-code.json --from $R/shards-engine5-test-$b-0 --from $R/shards-engine5-test-$b-1 --from $R/shards-engine5-test-$b-2 > $R/logs/engine5-test-$b-analysis.txt 2>&1
echo "done $b"

# Scratch merge: replay the gate without touching its worktree

Read in step 3.

```sh
run=<run_id>; task=<task>-a<n>
tmp="${TMPDIR:-/tmp}/hk-merge-$task"
git worktree add --detach "$tmp" "hk/$run/integration"
git -C "$tmp" merge --no-ff --no-edit "hk/$run/$task" || echo "CONFLICT"
(cd "$tmp" && <task acceptance_command>); echo "task acceptance exit $?"
(cd "$tmp" && <global_acceptance>); echo "global acceptance exit $?"
git worktree remove --force "$tmp"
```

- `--detach` keeps the integration branch ref untouched; the scratch merge commit
  is discarded with the worktree.
- Run each acceptance command exactly as the plan wrote it, from the worktree root.
- If the scratch merge passes where the gate failed, the failure is in the
  environment (a port, a cache, a time-dependent test): attribute it that way.

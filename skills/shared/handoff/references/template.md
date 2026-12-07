# handoff.md template

Read in step 3 if you have not written a handoff before. Sections after the facts
block, in this order:

```markdown
## Doing
Skill `triage-root-cause`, step 3 (rank hypotheses).
Best hypothesis: the export worker reuses a closed DB handle after a pool resize
(`case.observe.summary` onset matches deploy 4812).

## Ruled out
- Cache staleness: `sh .harness/capsules/42/repro.sh` with `CACHE=off` still fails 3/3 → not the cache.
- Config loader: `git log -n 5 -- config/` shows no change in the window → not config.

## Next action
`hk_call_tool(run_id, "code_view", {"path": "src/export/worker.ts", "start": 70, "end": 120}, <new id>)`;
expect `pool.acquire()` outside the retry block near line 88.

## Open questions
- Severity s1 or s2? Recommend s2: one tenant, workaround exists (manual export).
```

Keep it under 60 lines. Reference artifacts, do not paste them.

# Pruning checklist

Read during step 7, one pass per item, over every sentence of the body.

| Hunt for | Test | Action |
|---|---|---|
| No-op | Would the model do this anyway? (`read the file before editing`, `be careful`) | Delete the whole sentence |
| Weak leading word | Is the word too mild to beat the default? (`thorough`) | Replace with a stronger word (`relentless`, `every`) or a number |
| Negation | Does it name the unwanted behaviour first? | Rewrite as the target; keep a ban only for a guardrail, paired with the target |
| Cache | Does it restate a file, a script or `--help` output? | Delete; point at the lookup if it is expensive |
| Duplicate | Does another line, or another skill, carry the same meaning? | Keep one source; shared rules live in `skills/shared/` |
| Exposition | Does it explain instead of instruct? | Delete, or move the reason to `references/` if a branch needs it |
| Stale fact | Does it name a tool, gate or field the recipe no longer has? | Check the recipe source and fix or delete |
| Soft criterion | Is `Done when:` an activity or a feeling (`understood`)? | Rewrite as a state an observer can check |
| Missing gotcha | Is there a rule the gate enforces that no file reveals? | Add it: this is what the agent cannot find itself |

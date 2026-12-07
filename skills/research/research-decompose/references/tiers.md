# Tiers and limits

Read in step 3.

| Tier | Researchers (max sub-questions) | Waves | Tool calls per researcher | Use for |
|---|---|---|---|---|
| `lookup` | 1 | 1 | 8 | One fact: a default, a date, a version |
| `comparison` | 3 | 1 | 14 | Two to four named things on stated dimensions |
| `survey` | 5 | 2 | 14 | The state of a field; options and trade-offs |
| `investigation` | 8 | 3 | 16 | Contested, causal or multi-part questions |

Profile caps applied by code after you submit: `fast` runs every question as
`lookup`; `standard` runs `investigation` as `survey`; `elite` keeps your tier.

Waves after the first come from the gap analysis (`research-cross-check`), which
may also end the run early when the claims are saturated.

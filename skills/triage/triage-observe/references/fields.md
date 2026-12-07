# Query result fields

Read in step 3 when choosing which field to cite. Every tool returns
`{"query_id", "query": {"tool", ...args}, "result": {...}}`. Pointers below are
JSON pointers into `result`, the form classify's `field` takes.

| Tool | Args | `result` fields | Pointer examples |
|---|---|---|---|
| `obs_metrics_query` | `metric`, `from?`, `to?` (RFC 3339) | `points`, `from`, `to`, `min`, `max`, `baseline_mean`, `current_mean`, `change_point_at` | `/current_mean`, `/baseline_mean`, `/max` |
| `obs_logs_search` | `query` (substring), `from?`, `to?` | `matches`, `first_seen`, `templates[{template, count}]`, `exemplars[{t, level, trace_id, message}]` | `/matches`, `/templates/0/count` |
| `obs_changes` | `from?`, `to?` | `changes[{t, kind, ref, service, description?}]` | (timestamps and refs, no numbers) |

Meanings that are easy to confuse:

- `baseline_mean` is before the change point, `current_mean` after it.
- `matches` and `count` are log lines, not users or requests.
- A metric named `..._pct` is already a percent; a ratio metric is 0-1.

Classify names a metric `<metric>.<field>` (`export.error_rate.current_mean`) and
the grounding gate checks the name's last part equals the pointer's last segment.

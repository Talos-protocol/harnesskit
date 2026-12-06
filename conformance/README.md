# Conformance

Every language implementation must produce **identical normalized trajectories** for every case, and must survive crash-and-resume at every journal position, including resuming a run that a *different* language started.

## Fake tools (`tools.json`)

| Tool | Output |
|---|---|
| `add {a,b}` | decimal string of `a+b` |
| `echo {text}` | `text` (max 40 code points, then the truncation notice) |
| `fail {}` | `boom`, `is_error: true` |
| `post_comment {body}` | `posted <key>`; writes `key → body` into the external store; reconcilable by key |
| `page_oncall {who}` | `paged <who>`; external, **no** reconcile |
| `submit {answer}` | `submitted`; terminal |

The external store is a JSON object file at `<journal>.external.json`, shared across processes.

## Scripted model

The model's reply for a request is `script[n]`, where `n` is the number of assistant messages already in the request. This makes scripted runs resume-safe.

## Run protocol (each language's CLI)

```
<cli> run --case <case.json> --journal <path> [--crash-after N] [--crash-in-tool NAME]
```

Exit codes: `0` finished · `75` crashed (simulated) · `76` suspended (unknown outcome).
A run with an existing journal resumes it. `--crash-in-tool NAME` makes that tool crash *after* its side effect, on its first execution.

## Normalization

Each event becomes `canonical({seq, type, data})`, with `data.reconciled` removed. `ts` and `run_id` are dropped (`run_id` is fixed to `conformance` anyway).

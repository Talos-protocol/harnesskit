# HarnessKit

Open-source infrastructure for building reliable AI agent harnesses: composable, source-owned components, complete harness architectures and reproducible benchmarks, in **TypeScript, Python and Rust**.

> Status: early development (milestone M0, foundation). Not ready for use.

## Layout

| Path | Contents |
|---|---|
| `docs/design/` | Architecture design docs (start at `00-overview.md`) |
| `spec/` | Language-neutral spec: JSON Schemas, canonical JSON rules, test vectors |
| `conformance/` | Shared cases every language implementation must pass byte-for-byte |
| `ts/` | TypeScript reference implementation |
| `python/` | Python implementation |
| `rust/` | Rust implementation |

## Development

```bash
make test          # all languages
make conformance   # cross-language conformance
```

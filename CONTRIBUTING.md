# Contributing to HarnessKit

Thank you for helping improve HarnessKit. We welcome bug reports, documentation, tests, kits,
client and engine improvements, and reproducible evaluation results. Small, focused contributions
are often the easiest to review and the most useful to other users.

Start with the [user guide](docs/guide/README.md), the [architecture overview](README.md#architecture)
and the [roadmap](docs/design/29-roadmap.md). See [maintainer guidelines](MAINTAINERS.md) for the
proposed review and release practices.

## Before you start

- Search the [issues](https://github.com/Talos-protocol/harnesskit/issues) and
  [pull requests](https://github.com/Talos-protocol/harnesskit/pulls) for existing work.
- For a bug, include a minimal reproduction, the expected and actual behavior, the operating
  system, the HarnessKit version or commit, and relevant runtime/agent versions. Include
  sanitized logs or a failing test when possible.
- For a new feature, describe the user problem, the proposed behavior, alternatives, and how
  success can be checked. Discuss architecture, public interfaces, security boundaries,
  dependency additions, or substantial evaluation changes in an issue before large changes.
- Keep discussion constructive and specific. Review the change, not the person.

**Security:** Do not publish credentials, private data, or vulnerability details in an issue,
PR, or test fixture. Use GitHub's private vulnerability reporting for this repository if enabled.
If it is unavailable, ask a maintainer for a private reporting channel without disclosing the
vulnerability publicly.

## Development setup

Use Rust 1.89 or newer (stable, with rustfmt and clippy), Node.js 22.18 or newer (CI uses Node 24),
pnpm 10, Python 3.11 or newer, uv, and Git. Native binding builds also require a working
platform linker and Python installation. The following commands use a POSIX shell.

Fork the repository on GitHub, then:

```sh
git clone https://github.com/YOUR_USERNAME/harnesskit.git
cd harnesskit
git remote add upstream https://github.com/Talos-protocol/harnesskit.git
git fetch upstream
git switch -c fix/short-description upstream/main

rustup component add rustfmt clippy
(cd ts && pnpm install --frozen-lockfile)
(cd python && uv sync --locked)
make build
```

The source-built CLI is at `rust/target/release/harnesskit` (`.exe` on Windows).
Run it against a disposable project, not a production workspace. The routine CI checks use
scripted fixtures and do not require a paid model account.

If you are working on the site, also run `(cd site && pnpm install --frozen-lockfile)`.
Follow the [site-specific agent instructions](site/AGENTS.md) when applicable.

## Where to make changes

| Area | Start here |
| --- | --- |
| CLI, harness specs, MCP, hooks, policy, agent installers, conductor, and teams | [rust/crates/hk-harness](rust/crates/hk-harness) |
| Kernel, context, memory, evidence, and engine transports | [rust/crates](rust/crates), [engine design](docs/design/25-harness-engine.md) |
| Python and Node native bindings | [hk-py](rust/crates/hk-py), [hk-node](rust/crates/hk-node) |
| Language clients | [python](python), [ts](ts) |
| Starter skills and example kits | [skills](skills), [guide examples](docs/guide/examples) |
| Evals, graders, fixtures, and experiments | [evals](evals), [ts/src/evals](ts/src/evals) |
| User documentation and website | [docs/guide](docs/guide), [site](site) |

Prefer implementing shared behavior in the Rust engine rather than duplicating it in each
client. See [one engine](docs/design/27-one-engine.md) and
[across languages](docs/design/26-engine-across-languages.md).

## Implementation and testing

- Keep changes scoped to one problem. Preserve existing CLI, spec, MCP, and client behavior
  unless a compatibility change has been discussed and documented.
- Add a regression test that fails before a bug fix and passes afterward. For new behavior,
  test success, rejection, and relevant edge cases. Use temporary workspaces, scripted models,
  and deterministic fixtures where possible.
- Preserve evidence gates, policy enforcement, and provenance. Do not weaken checks, bypass
  protected paths, or turn missing evidence into a verified result just to make a test pass.
- If behavior changes across transports, test both the child-process and native client paths
  where applicable. For agent adapters, cover tool configuration, authentication/error handling,
  result submission, and cleanup; distinguish mock tests from live authenticated runs.
- Update the user guide and examples for public-facing changes. Do not commit build output,
  local `.harness/` state, API keys, OAuth data, or raw private run artifacts. Review any
  sanitized eval artifacts before committing them.

### Local checks

Run the checks relevant to your change and report the results in your PR. These commands
mirror the [PR CI workflow](.github/workflows/ci.yml); CI remains the authoritative full run.

| Area | Command (from the repository root) |
| --- | --- |
| Rust | `(cd rust && cargo fmt --check && cargo clippy --locked --workspace --all-targets -- -D warnings && cargo test --locked --workspace)` |
| TypeScript | `make test-ts` |
| Python | `make test-py` |
| Release graders | `python3 -I evals/release/pluck.py --check && python3 -m unittest discover -s evals/release -p 'test_*.py' && node ts/src/evals/release/sanity.ts` |
| Website and synchronized docs | `(cd site && pnpm sync-data --check && pnpm lint && pnpm build)` |

`make test` runs the Rust and both client suites; `make lint` runs Rust formatting and lint
checks. The client targets build native bindings, so install the development dependencies
for both clients first. If you change a source used by the site (the user guide, README
Results section, or results chart), run `(cd site && pnpm sync-data)` and commit the
generated changes; see [the sync script](site/scripts/sync-data.ts).

For evidence-gate, routing, or evaluation changes, follow the [eval methodology](evals/README.md).
Use the dev split during iteration. Do not tune against frozen holdouts, change graders to
inflate a result, or edit pre-registered fields after trials have begun. For benchmark claims,
provide the experiment ID, baseline, versions, seeds/trials, measured cost and uncertainty,
and a reproducible command. Label partial or unrun experiments honestly.

## Submitting a pull request

1. Review the diff and remove unrelated changes. Run `git diff --check`.
2. Commit with a clear message describing the change (for example, `fix: preserve rejected run evidence`).
3. Push the topic branch to your fork and open a pull request against
   `Talos-protocol/harnesskit:main`. Use a draft if essential work or validation is outstanding.
4. Include the problem, intended behavior, linked issue (if any), design decisions, compatibility
   or security impact, exact tests and outcomes, and any limitations. For a UI change, include
   screenshots; for an eval claim, include reproducible evidence. State what was not run and why.
5. Respond to review feedback on the same PR. Make focused follow-up commits; keep the branch
   current when needed and re-run affected checks. Do not bypass CI for a failing test.

Before requesting review:

- [ ] Scope and rationale are clear; related issue linked where applicable.
- [ ] Relevant tests/docs and any generated documentation are updated.
- [ ] Checks and limitations are reported accurately, including whether a live provider was tested.
- [ ] No secrets, private data, unrelated files, or weakened checks are included.
- [ ] I have read the complete diff and can explain, reproduce, and maintain the change.

AI-assisted contributions are welcome under the same standard: the contributor is responsible
for the entire diff, tests, licenses, and accuracy of claims. Do not treat generated text,
a model's approval, or a mock integration as independent evidence of real-world success.

By contributing, ensure you have the right to submit the work under the repository's
[Apache-2.0 license](LICENSE). Attribute reused work and respect its licensing requirements.

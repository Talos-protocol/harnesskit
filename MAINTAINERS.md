# Maintainer guidelines

This guide is a proposed lightweight operating checklist for HarnessKit maintainers. It does not
assign maintainers, change repository permissions, impose a response-time commitment, or
replace decisions made by the project owners. Adjust it as the project grows.

HarnessKit's north star is [evidence-backed results from one shared engine](README.md#why-harnesskit).
Prefer improvements that protect this contract, have a clear user benefit, and can be measured.
See [contributor guidelines](CONTRIBUTING.md) for the contribution workflow.

## 1. Triage issues

- Acknowledge useful reports and ask for a minimal reproduction or missing context. Link
  duplicates to the canonical issue, and close them with an explanation.
- Separate confirmed bugs from feature proposals, questions, and unconfirmed reports. If
  labels are useful, use or create them consistently rather than requiring a particular taxonomy.
- Prioritize security and data-loss risks, evidence-gate correctness, installation and
  compatibility regressions, then roadmap-aligned work.
- For substantial proposals, agree on scope, the expected behavior, acceptance evidence,
  compatibility, and rollback before requesting implementation.
- Handle suspected vulnerabilities privately. Avoid posting secrets or exploit details; route
  reports through private vulnerability reporting if enabled or a private channel agreed by
  the project owners. Coordinate fixes and disclosure with the affected parties.

## 2. Review pull requests

Start with the problem, then inspect the diff and the evidence; a green CI badge is necessary
but not a substitute for a review. Reviewers should be able to reproduce the claimed outcome.

| Review area | Questions to ask |
| --- | --- |
| Scope and design | Does this solve the stated problem? Does shared behavior belong in the Rust engine? Can the change be simpler? |
| Correctness and compatibility | Are failure paths, CLI/spec/MCP contracts, native and subprocess transports, platform differences and migrations considered? |
| Safety and evidence | Do guards, protected paths, hooks, sandboxing, secret handling and proof checks remain effective? Are irreversible actions deferred and landed only as intended? |
| Tests | Do tests fail when the behavior is wrong, including negative cases? Are expensive, nondeterministic or network-dependent tests isolated? |
| Models and evals | Are model IDs/versions, usage, the baseline and limitations stated? Is unknown usage/cost kept unknown? Are claimed live runs distinct from mocked tests? |
| Documentation | Do user-facing changes have matching docs/examples? Are the website's generated copies current? |

Use specific, actionable feedback that explains why a change matters. Separate blocking
correctness, security, or compatibility concerns from optional style suggestions. Avoid asking
for unrelated refactors. If a change is outside the roadmap, explain the tradeoff and suggest
a narrower contribution or close with a reason.

### Merge checklist

- [ ] Scope and compatibility are understood; the final diff has been reviewed.
- [ ] Relevant tests cover the behavior and failure modes. All applicable checks pass at the
  current revision: Engine (Rust), TypeScript client and eval tooling, Python client,
  Release suite (graders), and Site (lint and build).
- [ ] Any unresolved risks, deferred live validation, or deliberate deviations are explicitly
  recorded and accepted by a maintainer. A lack of evidence is not a passing test.
- [ ] Required reviews and repository rules are satisfied. For high-risk changes to policy,
  credentials, evidence/landing, or release automation, seek a second independent reviewer
  when available before merging.
- [ ] Docs, artifacts, dependencies, and any migration/rollback instructions are appropriate.

Use the repository's configured merge strategy and branch protection rules. Keep reviewable
history and avoid direct pushes to `main` for changes that can go through a PR. Do not change
repository settings or merge a failing PR solely to make progress; the owners decide any
exception, with its risk, justification, and follow-up documented.

### CI failures and flaky tests

Inspect the failing job and exact assertion before retrying. Determine whether the failure is
introduced by the PR, already present on the base, or infrastructure-related. Record the evidence,
including a link to the failed run. A targeted rerun may diagnose an intermittent failure;
a later green run alone does not establish that the underlying problem is fixed. Track confirmed
flakiness and prefer a deterministic regression test over deleting, skipping, or weakening
assertions. See the [CI workflow](.github/workflows/ci.yml).

## 3. Preserve the evaluation contract

Read the [evaluation methodology](evals/README.md), [frozen split rules](evals/components/FROZEN.md)
and [release criteria](evals/release/criteria.json) before changing metrics, graders, fixtures,
routing, or evidence semantics.

- Keep the oracle and null sanity checks meaningful and use the dev split for iteration.
  Treat the frozen test split and unused release holdouts as evaluation data, not tuning data.
- Pre-register meaningful comparison experiments before recording trials. Use the same tasks,
  baseline, model and comparable budget; report uncertainty and failed/inconclusive results.
- Require reproducible provenance for published results. Review recorded trajectories for
  secrets and private data before publication. Do not fabricate cost or model usage.
- For changes affecting performance or correctness guarantees, assess the relevant component
  and benchmark regressions as well as ordinary unit tests. The
  [nightly workflow](.github/workflows/evals-nightly.yml) runs the full deterministic component
  sweep, oracle/null sanity and frozen split generators. Investigate regressions rather than
  updating the baseline to silence them.

## 4. Release checklist

Follow the [release workflow](.github/workflows/engine-release.yml) and
[release eval guide](evals/release/README.md). Package CI verifies distribution;
it does not replace the separate evaluation go/no-go gate for a production release.

1. Choose the release scope and document user-visible changes, fixes, compatibility concerns,
   known limitations, and any migration steps. Review open security and regression issues.
2. For a production release, collect the required evidence using the prescribed release
   holdout and `python3 evals/release/gate.py`. Require GO; NO-GO or INCOMPLETE needs
   investigation, not a passing claim. After a release run, the holdout is spent; follow the
   release guide to re-pluck for the next release.
3. Keep the versions in [hk-harness/Cargo.toml](rust/crates/hk-harness/Cargo.toml),
   [ts/package.json](ts/package.json), and [python/pyproject.toml](python/pyproject.toml)
   aligned, updating relevant lockfiles if needed. Verify the resulting change through normal CI.
4. Dispatch the release workflow without a tag to verify the candidate without publishing.
   It builds and install-tests packages for macOS arm64/x64, Linux arm64/x64 and Windows x64.
   Confirm all verification jobs pass and the expected artifacts are present.
5. An authorized maintainer creates the matching `v<version>` tag only when ready to publish.
   The tag triggers the GitHub release and npm publishing (platform engine packages before
   `@hkkit/cli`), with PyPI `harnesskit-cli` publishing when configured. The existing workflow
   creates prereleases. Do not confuse a successful build with actual registry availability.
6. Verify the published release and install/version of the intended packages from a fresh
   environment. If publishing partially fails, inspect the failed step and use the existing
   workflow's version-aware retry behavior; avoid replacing published versions or moving tags.

For a regression after release, document the impact and mitigation promptly. Revert or fix the
change through the normal review and test path and publish a corrected version as appropriate;
do not silently overwrite benchmark records or existing published packages.

## 5. Maintain project health

- Prefer small reviewable changes, focused maintenance PRs, and documented design decisions.
- Review access to repository and registry publishing credentials periodically; keep tokens
  least-privileged and out of issue/PR logs, CI artifacts, and contributor workspaces. Never
  expose release secrets to untrusted PR code.
- Keep the user guide, architecture docs, roadmap, and these guidelines accurate as workflows
  evolve. Review dependency updates and remove obsolete instructions instead of layering on
  new conflicting processes.
- Recognize contributors and help them learn the project; maintainers are responsible for
  the final merge decision, not for requiring a contributor to have a paid provider account
  to submit a deterministic fix.

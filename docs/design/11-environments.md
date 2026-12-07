# 11 — Environments and Reproducibility

Status: **Revised by ADR-015** · Layer: L7 · Owns: `ts/src/env/` (probe, fingerprint, drift), sandbox drivers, run `env.json`, repro capsules

Agents run tools and code somewhere. That "somewhere" decides whether a result can be trusted, replayed or re-run. **HarnessKit detects environments; it does not manage them** (ADR-015). The harness runs wherever the user's agent runs: a laptop, a devcontainer, a cloud VM or CI. The user owns toolchains, images, secrets and services. HarnessKit's job is to:

1. **Detect** what the environment provides (capabilities, toolchains, dependencies, code state).
2. **Record** a fingerprint of it in every run (`env.json`) and every repro capsule.
3. **Report drift** honestly, classified by severity, instead of pretending two environments are the same.
4. **Reuse** environment definitions the repo already has (`devcontainer.json`, an image the user builds from a Dockerfile) as an *optional* isolated driver.

---

## 1. What changed, and what was dropped

An earlier draft of this document proposed that HarnessKit declare, lock, build and mirror environments. That design is **dropped**, not deferred:

| Proposal | Status | Why |
|---|---|---|
| **EnvSpec** (`harness/env.toml`): toolchains, packages, services, network, runtime | **Dropped** | Repos already declare their environment (`.nvmrc`, `engines`, `rust-toolchain.toml`, `.tool-versions`, `devcontainer.json`, Dockerfiles, CI config). A second, HarnessKit-only format would drift from the real one and ask users to maintain both. |
| **env.lock** (every image, toolchain and package pinned by digest) | **Dropped** | Lockfiles already pin packages; image digests belong to whoever builds the image. We hash what exists instead (§3). |
| **Builder** (`harnesskit env lock` / `env build`, images cached by environment hash) | **Dropped** | Building images is the job of Docker, devcontainer tooling, Nix or CI. Owning a builder means owning base images, CVEs, registries and caches for every user. |
| **Artefact mirror** (caching proxy for packages and images) | **Dropped** | Teams that need one already run one (Artifactory, a registry cache, a pip/npm proxy). The harness uses whatever the environment is configured with. |
| **Service sidecars** declared in EnvSpec | **Dropped** | Services come from the user's compose file, devcontainer or CI. |
| Run manifest `environment.env_lock_ref`, `image_digests[]` | **Replaced** by `env_hash` + `env.json` (§4) | |

What stays: the determinism controls the harness itself owns (§6), the sandbox drivers (§7), the triage reproducibility method (§8) and the repro capsule (§8.4), now carrying a detected fingerprint instead of a lock.

## 2. Concepts

| Concept | What it is |
|---|---|
| **Fingerprint** | Stable facts about an environment: platform, toolchain versions on PATH, lockfile hashes, declared versions, environment definitions, commit and dirty state, locale, sandbox driver (§3) |
| **Environment hash** (`env_hash`) | `sha256(JCS(fingerprint))`, RFC 8785 canonical JSON (`ts/src/core/jcs.ts`). Identical hash ⇒ identical fingerprint |
| **Capabilities** | What the harness can do here: execute commands, use git, write `.harness/`, reach Docker, enforce the network. Not hashed: they describe reachability, not the environment |
| **Drift** | A difference between two fingerprints, with a severity: `code`, `toolchain`, `deps` or `platform` (§5) |
| **Sandbox driver** | Where commands run: `local` (default) or `container` (an image the user provides) |
| **Run env record** | `.harness/runs/<id>/env.json`, written at run start and referenced by `run.started.env_hash` |
| **Repro capsule** | A triage reproduction plus the fingerprint it reproduced in (§8.4) |

## 3. The fingerprint

`probeEnvironment(root, { sandbox? })` in `ts/src/env/probe.ts` returns `{ env_hash, fingerprint, capabilities, probed_at, duration_ms }`.

| Field | Source |
|---|---|
| `platform` | `os`, `arch`, kernel release (inside the container for the container driver) |
| `runtimes` | `node`, `python`, `go`, `rust`, `java` versions found on PATH where commands run; `null` when absent |
| `package_managers` | `npm`, `pnpm`, `yarn`, `bun`, `pip`, `uv`, `poetry`, `cargo`, `bundler` (bundler only when a Gemfile exists) |
| `lockfiles` | sha256 of every `pnpm-lock.yaml`, `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `bun.lock(b)`, `uv.lock`, `poetry.lock`, `requirements*.txt`, `Cargo.lock`, `go.sum`, `Gemfile.lock` in the project (git's view of tracked and untracked-not-ignored files; never `node_modules/`, `vendor/`, `target/`) |
| `declared` | `.nvmrc`, `.node-version`, `.python-version`, `rust-toolchain(.toml)`, `.tool-versions`, `package.json` `engines` / `packageManager`, `go.mod` `go` / `toolchain`, `pyproject.toml` `requires-python` |
| `definitions` | `devcontainer.json` (path, hash, `image`, whether it builds its image) and a `Dockerfile` / `Containerfile` |
| `git` | `commit`, `dirty`, and `diff_sha256` (the hash of `git diff HEAD` plus untracked files) when dirty. `.harness/` is excluded: HarnessKit's own state is never part of the code fingerprint |
| `locale` | `TZ`, `LANG`, `LC_ALL` as sandboxed commands see them (the hermetic env fixes them, so host settings do not leak in) |
| `sandbox` | `driver` and `image` |

**Properties.**

- **Offline.** Every version check runs with downloads disabled (`COREPACK_ENABLE_NETWORK=0`, `RUSTUP_AUTO_INSTALL=0`, `GOTOOLCHAIN=local`, `UV_OFFLINE=1`). macOS install stubs (`/usr/bin/git`, `python3`, `java` without a JDK) are detected and skipped instead of opening an install dialog.
- **Fast.** One shell script runs every version check in parallel, alongside a handful of git calls: typically 0.2–0.5 s locally. The container driver adds one `docker run`.
- **Deterministic.** Only stable facts are hashed. Timestamps, durations and capabilities live outside the fingerprint. Probing twice in an unchanged environment gives the same `env_hash`.

**Capabilities.** `exec`, `git { present, version }`, `harness_writable`, `docker { reachable, version }` (checked on request, and always for the container driver), and `network { enforced, mode }`, derived from the driver name: the local sandbox is `unrestricted`; the container sandbox runs with `--network none`.

## 4. Recording

- **Every run** writes `.harness/runs/<id>/env.json` at start and records its hash in `run.started` as `env_hash`. All four harnesses call the shared helper `recordRunEnv(runDir, sandbox | workdir)` in their `run.started` emit.
- **Replay-safe.** A resumed run reuses the hash its journal (or `env.json`) already recorded, so the replayed `run.started` still matches even if the environment drifted in between. Journals from before fingerprints keep their `run.started` unchanged.
- **Every repro capsule** carries `env` (the same record) in `capsule.json`.

The run manifest (`manifest.json`, not built yet) will reference the environment as `environment: { env_hash, env_ref: "env.json", driver, image }`.

## 5. Drift

`diffFingerprints(a, b)` (`ts/src/env/diff.ts`) returns a list of drifts, each `{ severity, key, from, to, message }`, reported in this order:

| Severity | Covers | Example messages |
|---|---|---|
| `code` | commit, dirty state, uncommitted diff | `commit abc1234 → def5678` · `working tree clean → dirty` |
| `toolchain` | runtimes, package managers, declared versions | `node 22.11.0 → 24.10.0` · `pnpm 9.12.0 → 10.12.1` · `declared .nvmrc 22 → 24` |
| `deps` | lockfiles added, removed or changed | `pnpm-lock.yaml changed` · `uv.lock added` |
| `platform` | OS, arch, kernel, locale, sandbox driver and image, environment definitions | `driver local → container` · `TZ UTC → Europe/Berlin` · `.devcontainer/devcontainer.json changed` |

`harnesskit env diff <run-id|capsule|file> [<other>]` prints it; with one argument it compares against the current environment.

## 6. Determinism controls

Sources of non-determinism, and who handles each. "User" means the user's environment tooling (devcontainer, Dockerfile, CI image, version managers); HarnessKit records and reports it.

| Source | Control | Owner | Default |
|---|---|---|---|
| Dependency drift | Lockfiles and frozen installs; lockfile hashes in the fingerprint, `deps` drift | User installs; HarnessKit detects | Detected on every run |
| Toolchain / base OS drift | Pinned by the user's devcontainer, image or version manager; versions in the fingerprint, `toolchain` / `platform` drift | User pins; HarnessKit detects | Detected on every run |
| Network responses (APIs, web pages) | **HTTP cassettes**: a recording proxy records outbound calls; replay serves them | HarnessKit | Planned, not built |
| Network access | Container driver runs with `--network none`; local driver is unrestricted and says so (`capabilities.network`) | HarnessKit driver | Recorded |
| Model outputs | Model cassettes (03 §6) | HarnessKit | Record on; replay in R1 |
| Wall clock | Journaled clock for orchestration (12 §3); a frozen clock inside commands is the user's (e.g. a test fake) | HarnessKit / user | Real |
| Randomness | The orchestration layer's random source is journaled (12 §3) | HarnessKit | On |
| Timezone / locale | Fixed by the hermetic env for every sandboxed command; recorded in the fingerprint | HarnessKit | UTC, C.UTF-8 |
| Environment variables | Hermetic allowlist (PATH, HOME, TMPDIR, USER, SHELL) plus CI=1; secrets are the user's to inject | HarnessKit / user | On |
| Filesystem ordering | Tools list directories in sorted order | HarnessKit | On |
| Concurrency | Parallel tool results returned in call order (02 §1) | HarnessKit | On |
| Host differences | Reported as `platform` drift; isolate with the container driver and your own image | User chooses | Detected |

**Honest limit.** Tests with genuine non-determinism (races, flaky network-dependent code) can still differ. The runtime detects this (run 3×, flake guard E10) and records it instead of hiding it; `repro run` reports `flaky` when the same code in the same environment stops reproducing.

## 7. Sandbox drivers

```text
interface Sandbox {
  driver: "local" | "container"
  root
  exec(cmd, { cwd, timeoutMs, env }) -> ExecResult     # explicit cwd; never relies on ambient cwd
  resolve / readText / writeText / exists               # confined to the root
  snapshot(label) -> path / restore(path)
}
```

| Driver | Isolation | Where the environment comes from | Snapshot | Ships |
|---|---|---|---|---|
| `local` | None beyond the hermetic env allowlist; network unrestricted | Wherever the agent runs: laptop, devcontainer, VM, CI | Directory copy (git worktrees for per-agent isolation) | **v0 default** |
| `container` | OCI container (Docker / Podman): workspace bind-mounted, `--network none`, read-only root, resource limits | **An image the user provides**: `"environment": "docker"` + `"image"` in `harnesskit.json`, the `image` of the repo's `devcontainer.json` (`"environment": "devcontainer"`), or `--image` | Directory copy | v0, optional |
| `microvm` | VM-level isolation for untrusted code | User-provided image | VM disk snapshot | Later |
| `remote` | User-provided executor speaking the sandbox protocol | Provider-defined; must report a fingerprint | Provider-defined | Later |

**Reusing a devcontainer.** Only `image` is read. A devcontainer that builds its image (`build`, `dockerFile`, compose) is not built by HarnessKit: the CLI says so and asks the user to build it themselves (for example `devcontainer build --image-name my-env`) and set `"image"` in `harnesskit.json`. The container driver applies to the Coding Agent and Bug Triage (`harnesskit run`) and to `repro run`; Multi-Agent and Deep Research run locally.

Snapshots capture **filesystem and repository state**, not running process memory.

**Per-agent isolation.** Every writing agent gets its own git worktree (Coding candidates, Multi-Agent tasks). Shared state (blackboard, memory) is outside sandboxes and accessed through tools.

## 8. Bug Triage: reproducibility in depth

Triage is the hardest reproducibility problem: the bug happened in someone else's environment, at some past version, often with data we can't have. HarnessKit does not rebuild that environment. It makes the gap between the reporter's environment, the recorded one and the current one **visible**.

### 8.1 Reconstructing "the reported version"

```
 report says: "v2.14.1 on Linux, Node 20, crashes when exporting CSV"
   │
   ▼  [code] VERSION RESOLUTION
 tag/commit/package version → commit SHA  (from tags, release notes, lockfile history, error-tracker release)
   │
   ▼  [code] HISTORICAL ENV (detected, not built)
 at that commit, read the repo's OWN declarations: .nvmrc / engines / rust-toolchain /
 .tool-versions / devcontainer image / lockfile hashes
   └─ compare with the environment the harness runs in → toolchain / deps / platform drift
   │
   ▼  [code] REPORTER-SIDE FACTORS
 OS / runtime version / locale / timezone from the report → recorded as expectations;
 a mismatch with the probed environment is reported, not silently ignored
   │
   ▼  [code] SERVICES & DATA
 services from the user's compose / devcontainer · seed = synthetic fixtures (never production data)
 feature-flag state at onset time (from obs_changes) · config from a redacted prod-like template
   │
   ▼
 sandbox (local, or the user's image)  →  P3a reproduce
```

If the bug needs an environment the harness cannot see (a different Node major, a different OS), the verdict says so and names the drift; the user can re-run triage where that environment exists (their devcontainer, a CI job).

### 8.2 Data-dependent and production-only bugs

- **Request reconstruction:** observability exemplars (P3b) give the failing request's shape and parameters. They are sanitised (PII removed, IDs replaced) and turned into a fixture.
- **Synthetic data:** if the bug needs a data condition ("a CSV row with an embedded newline"), the agent writes a minimal synthetic fixture that creates it.
- **Never production data:** production data is never copied into sandboxes. If reproduction needs it, the verdict is "not reproduced; needs human with access", and the evidence is the re-runnable observability queries.

### 8.3 Bisect environments

Each bisect step is fingerprinted. Steps whose lockfiles or declared toolchain differ from the environment the harness runs in are flagged with their drift, so a result caused by the environment is not mistaken for one caused by the code. Commits that don't build are skipped (`git bisect skip`), and the number of skips is recorded. HarnessKit does not build per-commit images.

### 8.4 The repro capsule

A reproduced triage verdict ships a capsule:

```
.harness/capsules/<issue>/
├── capsule.json          # issue, command, files, expected_signature, runs, fail_rate, driver, env
├── repro.sh              # ONE command: exits non-zero with the expected failure signature
├── expected.txt          # the failure signature
└── <repro files>         # the minimal reproduction the agent wrote (fixtures, scripts)
```

`capsule.json.env` is the full env record (`env_hash`, fingerprint, capabilities) at the moment the repro gate passed. The earlier `env.lock` and builder-based rebuild are dropped; recorded HTTP cassettes remain planned.

`harnesskit repro run <id>`:

1. diffs the recorded fingerprint against the current environment and **prints the drift before running**;
2. runs the command N times in the sandbox (the configured driver, or `--image`);
3. returns a verdict:

| Verdict | Meaning | Exit |
|---|---|---|
| `reproduces` | Every run failed with the recorded signature | 0 |
| `fixed` | No run reproduced, and only the code drifted | 1 |
| `env-drift` | No run reproduced while the toolchain, dependencies or platform drifted: the change cannot be credited to the code | 1 |
| `flaky` | Some runs reproduced; or none did although neither code nor environment drifted | 1 |

`--at-recorded` checks out the capsule's recorded commit in a temporary `git worktree` (removed afterwards), which removes code drift, so a non-reproducing result there isolates environment drift. Capsules recorded before fingerprints report `fixed` with the caveat that environment drift cannot be ruled out. The Coding Agent's P3 starts from the capsule, so the fix is verified against exactly the failure triage found.

**Flaky reproductions** record a failure rate (e.g. 7/10). Capsules below a configurable rate are labelled `intermittent` and used with caution in bisect (more runs per step).

## 9. Per-agent environment summary

| Agent | Environment | Reproducibility artefact |
|---|---|---|
| Coding | Wherever it runs, or the user's image; one worktree per candidate | `env.json` + trajectory + cassettes (R1); final diff + tests |
| Bug Triage | Wherever it runs, or the user's image; synthetic fixtures | **Repro capsule** with its fingerprint; query evidence for unreproduced bugs |
| Deep Research | Local; fetch + parse only | `env.json`; HTTP cassettes of fetched sources (planned) |
| Multi-Agent | Local; one worktree per writing agent | Per-run `env.json`; per-task journals |

## 10. Security properties of the environment layer

- **Container driver:** no network (`--network none`), read-only root filesystem except the workspace and `/tmp`, CPU / memory / process limits.
- **Local driver:** no isolation beyond the hermetic env allowlist and path confinement of file tools; the fingerprint records `network: unrestricted` so nobody mistakes it for a sandbox.
- No secrets in fingerprints: only versions, hashes and paths are recorded, never environment variable values. Secrets are injected by the user's environment at exec time (04 §6) and redacted in recordings.
- Sandboxes and temporary worktrees are removed at the end of the command unless kept for a capsule or debugging.

## 11. Tests and conformance

- **Fingerprint determinism:** probing an unchanged repo twice gives the same `env_hash`; `.harness/` changes never alter it; dirty and untracked changes do.
- **Drift:** every severity has a test with exact messages (`ts/test/env.test.ts`).
- **Replay safety:** a run resumed after the environment drifted replays its recorded `env_hash` without a nondeterminism error.
- **Capsule test:** every capsule in `triage-labelled` must reproduce with its signature; `repro run` verdicts, including `env-drift` (a capsule with an edited fingerprint) and `--at-recorded`, are tested in `cli/test/env.test.ts`.
- **Cross-language (later):** the same fingerprint canonicalises to the same `env_hash` in all three implementations (it is plain JCS).

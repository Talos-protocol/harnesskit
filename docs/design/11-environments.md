# 11 — Environments and Reproducibility

Status: **Draft** · Layer: L7 · Owns: `environments/`, `security/sandbox` drivers, repro capsules, run manifests

Agents run tools and code somewhere. That "somewhere" decides whether a result can be trusted, replayed or rebuilt. This layer makes the environment **declared, pinned, isolated and rebuildable**, and records enough about every run that it can be replayed exactly.

---

## 1. Concepts

| Concept | What it is |
|---|---|
| **EnvSpec** | Declarative description of an environment, checked into the repo (`harness/env.toml`) |
| **env.lock** | The fully resolved EnvSpec: every image, toolchain and package pinned by content digest |
| **Environment hash** | `sha256(env.lock)`; identical hash ⇒ identical environment |
| **Sandbox** | A running instance of an environment, created by a driver |
| **Snapshot** | A saved sandbox state that can be forked or restored |
| **Run manifest** | Everything a run depended on, by hash (§2) |
| **Repro capsule** | A portable bundle that re-creates a failure anywhere (§5) |

## 2. The run manifest

Every run writes `manifest.json` at start and seals it at finish:

```text
RunManifest {
  run_id, harness: { name, version, content_hash }, spec_version,
  config_hash, prompt_hashes: { [file]: sha256 },
  models: [{ role, model_ref, capabilities_as_of }],
  environment: { env_hash, env_lock_ref, driver, image_digests[] },
  memory: { snapshot_version, snapshot_hash },          # what memory this run could read (13)
  inputs: { task_hash, fixtures_hash, workspace_base_commit },
  cassettes: { model_ref, http_ref },
  seed, clock: { mode, start },
  repro_level: "R0" | "R1" | "R2" | "R3",
  outputs: { trajectory_ref, artifacts[], capsule_ref? }
}
```

The manifest is what lets anyone answer, for any result: *exactly what produced this?*

## 3. EnvSpec

```toml
# harness/env.toml
[base]
image = "ghcr.io/harnesskit/base-node:22@sha256:…"   # digest required; tags alone are rejected

[toolchains]
node = "22.11.0"
python = "3.12.7"

[packages]
lockfiles = ["pnpm-lock.yaml", "uv.lock"]           # installs must use these lockfiles exactly
system = ["git=1:2.43.*", "ripgrep=14.1.*"]         # resolved to exact versions in env.lock

[setup]
commands = ["pnpm install --frozen-lockfile", "uv sync --frozen"]

[services]                                          # sidecars, each digest-pinned
postgres = { image = "postgres:16@sha256:…", init = "db/schema.sql", seed = "fixtures/seed.sql" }

[network]
mode = "mirror-only"            # none | mirror-only | allowlist | open (open never allowed for R2+)
allow = []
http_recording = "record"       # off | record | replay  (HTTP cassettes, §4)

[runtime]
timezone = "UTC"
locale = "C.UTF-8"
clock = "real"                  # real | frozen | offset (frozen for deterministic tests)
seed_env = "HARNESS_SEED"
resources = { cpus = 4, memory = "8g", disk = "20g", pids = 512 }
```

**Builder.** `harnesskit env lock` resolves the spec into `env.lock` (digests for every image and package). `harnesskit env build` builds the image from `env.lock` only, so two builds from the same lock produce the same digests. Images are cached by environment hash; identical hashes are never rebuilt.

**Artefact mirror.** Packages and images referenced by `env.lock` are pulled through a caching mirror (pluggable: a local cache directory by default, or a registry/proxy the team runs). This is what keeps R2 working when upstream packages are yanked or registries are down.

## 4. Determinism controls

Sources of non-determinism and how each is handled:

| Source | Control | Default |
|---|---|---|
| Dependency drift | Digests and lockfiles only; frozen installs | On |
| Base OS updates | Base image pinned by digest | On |
| Network responses (APIs, web pages) | **HTTP cassettes**: a recording proxy in the sandbox records every outbound request/response; replay mode serves them | Record on; replay in R1 |
| Model outputs | Model cassettes (03 §6) | Record on; replay in R1 |
| Wall clock | `clock = frozen | offset` via the runtime clock and, inside the sandbox, a time-faking shim | Real; frozen for evals |
| Randomness | `HARNESS_SEED` exported; the orchestration layer's random source is journaled (12 §3) | On |
| Timezone / locale | Fixed in EnvSpec | UTC, C.UTF-8 |
| Filesystem ordering | Tools list directories in sorted order | On |
| Concurrency | Parallel tool results returned in call order (02 §1) | On |
| Host differences | Containers only for any claim above R0 | On |

**Honest limit.** Tests with genuine non-determinism (races, flaky network-dependent code) can still differ. The runtime detects this (run 3×, flake guard E10) and records it instead of hiding it.

## 5. Sandbox drivers

```text
interface SandboxDriver {
  create(env_lock, mounts, policy) -> Sandbox
  exec(sandbox, cmd, opts) -> ExecResult        # explicit cwd; never relies on ambient cwd
  snapshot(sandbox) -> SnapshotRef
  restore(snapshot) -> Sandbox / fork(snapshot) -> Sandbox
  destroy(sandbox)
}
```

| Driver | Isolation | Reproducibility | Snapshot | Ships |
|---|---|---|---|---|
| `local` | None (host machine) | R0 only; flagged in manifest | git stash + worktree | v0, dev only |
| `container` | OCI containers (Docker / Podman), rootless where available, no host network, dropped capabilities, resource limits | R1–R3 | Filesystem layer commit + git state; processes restarted by `init` | **v0 default** |
| `microvm` | VM-level isolation (gVisor- or Firecracker-class) for untrusted code | R1–R3 | VM disk snapshot | Later |
| `remote` | User-provided executor speaking the sandbox protocol | Depends on provider; must report digests | Provider-defined | Later |

Snapshots capture **filesystem and repository state**, not running process memory. On restore, services are restarted from the EnvSpec `init` and `setup`. Memory-level checkpointing (CRIU-style) is a possible later optimisation, not a promise.

**Per-agent isolation.** Every writing agent gets its own sandbox and git worktree (Coding candidates, Multi-Agent tasks). Shared state (blackboard, memory) is outside sandboxes and accessed through tools.

## 6. Bug Triage: reproducibility in depth

Triage is the hardest reproducibility problem: the bug happened in someone else's environment, at some past version, often with data we can't have.

### 6.1 Reconstructing "the reported version"

```
 report says: "v2.14.1 on Linux, Node 20, crashes when exporting CSV"
   │
   ▼  [code] VERSION RESOLUTION
 tag/commit/package version → commit SHA  (from tags, release notes, lockfile history, error-tracker release)
   │
   ▼  [code] HISTORICAL ENV
 checkout SHA → read the repo's EnvSpec and lockfiles AT THAT COMMIT
   ├─ EnvSpec exists at that commit  → lock + build from it
   └─ no EnvSpec then               → infer from that commit's lockfiles, engines fields, CI config
                                       → record "inferred environment" in the manifest
   │
   ▼  [code] REPORTER-SIDE FACTORS
 OS / runtime version / locale / timezone from the report → set in EnvSpec overrides
   │
   ▼  [code] SERVICES & DATA
 DB schema = migrations up to SHA · seed = synthetic fixtures (never production data)
 feature-flag state at onset time (from obs_changes) · config from a redacted prod-like template
   │
   ▼
 sandbox at reported version  →  P3a reproduce
```

Dependencies that can no longer be fetched (yanked, deleted) are served from the mirror if cached, otherwise recorded as **environment drift**: the capsule says which packages were substituted.

### 6.2 Data-dependent and production-only bugs

- **Request reconstruction:** observability exemplars (P3b) give the failing request's shape and parameters. They are sanitised (PII removed, IDs replaced) and turned into a fixture.
- **Synthetic data:** if the bug needs a data condition ("a CSV row with an embedded newline"), the agent writes a minimal synthetic fixture that creates it.
- **Never production data:** production data is never copied into sandboxes. If reproduction needs it, the verdict is "not reproduced; needs human with access", and the evidence is the re-runnable observability queries.

### 6.3 Bisect environments

Each bisect step needs the environment of *that* commit. The builder caches environments by hash, so consecutive commits with unchanged lockfiles reuse the same image. Commits that don't build are skipped (`git bisect skip`), and the number of skips is recorded.

### 6.4 The repro capsule

A reproduced triage verdict ships a capsule:

```
capsule-4812/
├── capsule.json          # issue ref, commit SHA, env_hash, failure signature, flake rate, drift notes
├── env.lock              # exact environment
├── repro.sh              # ONE command: exits non-zero with the expected failure signature
├── fixtures/             # synthetic data, sanitised request fixtures
├── http-cassette/        # recorded external calls, if any
└── expected.txt          # normalized failure output (stack signature, exit code)
```

`harnesskit repro run capsule-4812` rebuilds the environment from `env.lock`, runs `repro.sh` N times and checks the failure signature. The Coding Agent's P3 starts from the capsule, so the fix is verified against exactly the failure triage found. The capsule is also attached to the issue, so a human can run it.

**Flaky reproductions** record a failure rate (e.g. 7/10). Capsules below a configurable rate are labelled `intermittent` and used with caution in bisect (more runs per step).

## 7. Per-agent environment summary

| Agent | Environment | Reproducibility artefact |
|---|---|---|
| Coding | Repo's EnvSpec at HEAD; one sandbox per candidate; snapshot S0 after bootstrap | Run manifest + trajectory + cassettes (R1); final diff + tests |
| Bug Triage | EnvSpec reconstructed at reported version; services + synthetic fixtures; mirror-only network | **Repro capsule** + manifest; query evidence for unreproduced bugs |
| Deep Research | Minimal sandbox (fetch + parse only); network allowlisted for sources; HTTP recording on | HTTP cassette of every fetched source → citations re-checkable offline (R1) |
| Multi-Agent | One sandbox + worktree per writing agent, shared mirror and image cache | Per-task manifests + integration manifest |

## 8. Security properties of the environment layer

- No host network; egress only to the mirror and allowlisted domains; all egress logged.
- No secrets in images or env.lock; secrets are injected at exec time per tool (04 §6) and redacted in recordings.
- Resource limits (CPU, memory, disk, process count, wall clock) on every sandbox.
- Sandboxes are destroyed at run end unless kept for a capsule or debugging, with retention limits.

## 9. Conformance and evals

- **L1 conformance:** env.lock resolution is deterministic; the same EnvSpec + lockfiles produce the same env hash in all three language implementations.
- **Rebuild test (nightly):** rebuild a sample of env.locks from scratch and compare digests (detects mirror gaps).
- **Replay test (every PR):** replay recorded runs offline (R1) and compare trajectories.
- **Capsule test:** every capsule in `triage-labelled` must fail with its signature on a clean machine.

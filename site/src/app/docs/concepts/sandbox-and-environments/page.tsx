import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, H3, OL, P, Planned, Table, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";
import { repoFile } from "@/lib/site";

export const metadata = pageMetadata({
  path: "/docs/concepts/sandbox-and-environments",
  title: "Sandbox and environments",
  description:
    "HarnessKit detects environments; it does not manage them. The local and container sandboxes, the environment fingerprint recorded in every run and repro capsule, drift by severity, harnesskit env show and env diff, and repro run verdicts.",
});

const TOC = [
  { id: "detect-not-manage", title: "Detect, record, report" },
  { id: "sandbox", title: "The sandbox interface" },
  { id: "local", title: "Local sandbox" },
  { id: "hermetic", title: "Hermetic environment", depth: 3 as const },
  { id: "container", title: "Your own image" },
  { id: "fingerprint", title: "The environment fingerprint" },
  { id: "env-show", title: "harnesskit env show", depth: 3 as const },
  { id: "recording", title: "Recording" },
  { id: "drift", title: "Drift" },
  { id: "capsules", title: "Repro capsules" },
  { id: "repro-run", title: "repro run verdicts", depth: 3 as const },
  { id: "at-recorded", title: "--at-recorded", depth: 3 as const },
  { id: "not-managed", title: "What HarnessKit does not do" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/concepts/sandbox-and-environments"
      title="Sandbox and environments"
      source="site/src/app/docs/concepts/sandbox-and-environments/page.tsx"
      toc={TOC}
      lead={
        <>
          HarnessKit detects environments; it does not manage them. A harness runs wherever your agent runs: a laptop, a devcontainer, a cloud VM
          or CI. HarnessKit records what that environment provides in every run and every repro capsule, and tells you when it has changed.
        </>
      }
    >
      <H2 id="detect-not-manage">Detect, record, report</H2>
      <P>
        You already own your toolchains, images, secrets and services, and your repository already declares them: <C>.nvmrc</C>,{" "}
        <C>engines</C>, lockfiles, <C>rust-toolchain.toml</C>, <C>.tool-versions</C>, devcontainers, Dockerfiles, CI config. HarnessKit does not add
        a second format on top. Instead it (decision{" "}
        <A href={repoFile("docs/design/00-overview.md")}>ADR-015</A>, design doc{" "}
        <A href={repoFile("docs/design/11-environments.md")}>11</A>):
      </P>
      <OL>
        <li>
          <strong>detects</strong> what the environment provides: platform, toolchains, package managers, lockfiles, declared versions,
          environment definitions, commit and dirty state, locale and sandbox;
        </li>
        <li>
          <strong>records</strong> that fingerprint and its hash (<C>env_hash</C>) in every run (<C>env.json</C>) and every repro capsule;
        </li>
        <li>
          <strong>reports drift</strong> between two fingerprints by severity, so a bug that stops reproducing is not credited to the code when
          the toolchain moved;
        </li>
        <li>
          <strong>reuses your image</strong>, optionally: the coding and triage harnesses can run their commands in a container from an image you
          already have.
        </li>
      </OL>
      <P>
        Reproducibility claims are bounded by your environment. Re-running a recorded result means re-running it in an environment with the same{" "}
        <C>env_hash</C>, not rebuilding one.
      </P>

      <H2 id="sandbox">The sandbox interface</H2>
      <P>
        Every command a harness runs, and every file it reads or writes, goes through a sandbox. The <C>sandbox</C> registry item (
        <C>ts/src/sandbox/sandbox.ts</C>) defines one interface with two drivers:
      </P>
      <CodeBlock
        lang="ts"
        title="ts/src/sandbox/sandbox.ts (abridged)"
        code={`interface Sandbox {
  readonly driver: "local" | "container";
  readonly root: string;
  readonly capabilities: { network: "blocked" | "unrestricted"; filesystem: "workspace-only" | "host" };
  exec(command: string, opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> }): Promise<ExecResult>;
  resolve(path: string): string;        // refuses anything outside root
  readText(path: string): string;
  writeText(path: string, content: string): void;
  exists(path: string): boolean;
  snapshot(label: string): string;
  restore(snapshotPath: string): void;
}`}
      />
      <P>
        <C>exec</C> always runs in an explicit directory inside the root; nothing depends on the ambient working directory. <C>capabilities</C>{" "}
        states only what the driver enforces, and tool descriptions are built from it: <C>shell_run</C> tells the model there is no network only
        when the driver reports <C>network: &quot;blocked&quot;</C>.
      </P>

      <H2 id="local">Local sandbox</H2>
      <P>The default. Commands run on the machine, with whatever toolchains are on its <C>PATH</C>.</P>
      <UL>
        <li>
          <strong>Path confinement.</strong> <C>resolve</C> rejects any path that lands outside the workspace, including absolute paths and{" "}
          <C>..</C> escapes. The code tools use it for every read and write.
        </li>
        <li>
          <strong>Commands</strong> run as <C>sh -c</C> in the workspace with the hermetic environment, a timeout (two minutes by default) and
          capped output.
        </li>
        <li>
          <strong>Snapshots</strong> copy the workspace, excluding <C>.harness/</C> and <C>node_modules</C>, and can be restored.
        </li>
      </UL>
      <Callout tone="warn" title="Not an isolation boundary">
        <p>
          Commands run as your user, with your filesystem permissions, and can reach the network. The local sandbox reports{" "}
          <C>network: &quot;unrestricted&quot;</C> and <C>filesystem: &quot;host&quot;</C>, and every fingerprint records it, so nobody mistakes
          it for isolation. Use your own image (below) when you need a boundary.
        </p>
      </Callout>
      <H3 id="hermetic">Hermetic environment</H3>
      <P>
        Only an allowlist of host variables reaches sandboxed commands: <C>PATH</C>, <C>HOME</C>, <C>TMPDIR</C>, <C>USER</C> and <C>SHELL</C>.
        On top of those the sandbox sets <C>CI=1</C>, <C>TZ=UTC</C>, <C>LC_ALL=C.UTF-8</C>, <C>LANG=C.UTF-8</C> and <C>NO_COLOR=1</C>. Your{" "}
        <C>ANTHROPIC_API_KEY</C> and any other secrets in your shell are not visible to the commands an agent runs, and secrets that do appear in
        tool output are redacted before the model or the journal sees them (see{" "}
        <A href="/docs/concepts/tools-hooks-and-gates#redaction">Redaction</A>).
      </P>

      <H2 id="container">Your own image</H2>
      <P>
        <C>ContainerSandbox</C> runs each command in a fresh OCI container with Docker (or Podman): the workspace bind-mounted at{" "}
        <C>/workspace</C>, <C>--network none</C>, a read-only root filesystem with a writable <C>/tmp</C>, and limits of 2 CPUs, 4 GB of memory and
        512 processes. It reports <C>network: &quot;blocked&quot;</C>. The image is always yours; HarnessKit never builds one.
      </P>
      <Table
        head={["How you select it", "Image"]}
        rows={[
          [<C key="k">{`"environment": "docker", "image": "…"`}</C>, <>The image named in <C>harnesskit.json</C></>],
          [<C key="k">{`"environment": "devcontainer"`}</C>, <>The <C>image</C> of <C>.devcontainer/devcontainer.json</C></>],
          [<C key="k">--image &lt;image&gt;</C>, <>Per command, on <C>run</C> (coding, triage) and <C>repro run</C>; overrides <C>harnesskit.json</C></>],
        ]}
      />
      <CodeBlock
        lang="json"
        title="harnesskit.json (excerpt)"
        code={`{
  "environment": "docker",
  "image": "node:24-alpine"
}`}
      />
      <UL>
        <li>
          Only a devcontainer&apos;s <C>image</C> is read. A devcontainer that builds its own image (<C>build</C>, <C>dockerFile</C>, compose) is
          rejected with a message: build it yourself (for example <C>devcontainer build --image-name my-env</C>) and set <C>&quot;image&quot;</C>.
        </li>
        <li>The container driver applies to the Coding Agent and Bug Triage, and to <C>repro run</C>. Multi-Agent and Deep Research run locally.</li>
        <li>
          <C>harnesskit doctor</C> fails its <C>environment</C> check when the configured driver cannot work: Docker unreachable, or a
          devcontainer that builds its image.
        </li>
      </UL>
      <Callout title="Not exercised in CI yet">
        <p>The container sandbox is implemented and unit-tested, but it needs a Docker daemon, which CI does not have yet.</p>
      </Callout>

      <H2 id="fingerprint">The environment fingerprint</H2>
      <P>
        <C>probeEnvironment</C> (<C>ts/src/env/probe.ts</C>, registry item <C>env-probe</C>) returns the fingerprint, its hash and the
        sandbox&apos;s capabilities. The hash is <C>sha256</C> of the fingerprint&apos;s canonical JSON (RFC 8785), so identical hashes mean
        identical fingerprints.
      </P>
      <Table
        head={["Field", "What it records"]}
        rows={[
          [<C key="f">platform</C>, "OS, architecture and kernel release (inside the container for the container driver)"],
          [<C key="f">runtimes</C>, <>node, python, go, rust and java versions on the <C>PATH</C> where commands run; <C>null</C> when absent</>],
          [<C key="f">package_managers</C>, "npm, pnpm, yarn, bun, pip, uv, poetry, cargo, and bundler when a Gemfile exists"],
          [<C key="f">lockfiles</C>, <>sha256 of each lockfile in the project (<C>pnpm-lock.yaml</C>, <C>package-lock.json</C>, <C>yarn.lock</C>, <C>uv.lock</C>, <C>Cargo.lock</C>, <C>go.sum</C> and others)</>],
          [<C key="f">declared</C>, <><C>.nvmrc</C>, <C>.node-version</C>, <C>.python-version</C>, <C>rust-toolchain(.toml)</C>, <C>.tool-versions</C>, <C>engines</C>, <C>packageManager</C>, <C>go.mod</C>, <C>requires-python</C></>],
          [<C key="f">definitions</C>, <>A <C>devcontainer.json</C> (its hash and <C>image</C>) and a <C>Dockerfile</C> or <C>Containerfile</C></>],
          [<C key="f">git</C>, <>Commit, dirty state and a hash of uncommitted changes. <C>.harness/</C> is excluded</>],
          [<C key="f">locale</C>, <><C>TZ</C>, <C>LANG</C>, <C>LC_ALL</C> as sandboxed commands see them</>],
          [<C key="f">sandbox</C>, "Driver and image"],
        ]}
      />
      <P>
        Capabilities (can it execute commands, use git, write <C>.harness/</C>, reach Docker, enforce the network) are reported next to the
        fingerprint but not hashed: they describe reachability, not the environment. The probe is offline (version checks run with downloads
        disabled), runs its checks in parallel in well under a second, and never records the value of an environment variable.
      </P>
      <H3 id="env-show">harnesskit env show</H3>
      <P>
        Prints the fingerprint of the environment harness commands would run in. Real output from the triage fixture used in the{" "}
        <A href="#capsules">capsule</A> examples below:
      </P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit env show
▲ harnesskit env · . · probed in 215ms

  env hash      b327059c78fa87ed7e1e995d1a34d1290e8fba994742224bd398d3c6e9c6b562
  driver        local (hermetic env, host toolchains)
  platform      darwin · arm64 · kernel 25.6.0
  runtimes      node 24.10.0 · python 3.14.6 · go 1.24.4 · rust 1.93.1 · java 21.0.9
  pkg managers  npm 11.6.1 · pnpm 10.12.1 · yarn 1.22.22 · bun 1.2.17 · pip 26.1.2 · uv 0.11.28 · cargo 1.93.1
  lockfiles     none
  declared      none
  definitions   no devcontainer.json or Dockerfile
  git           db46a89416a8 clean
  locale        TZ UTC · LANG C.UTF-8
  capabilities  ✓ exec  ·  ✓ git 2.50.0  ·  ✓ .harness/ writable  ·  ○ docker not reachable  ·  network unrestricted`}
      />
      <P>
        <C>harnesskit env show --json</C> returns <C>{"{env_hash, fingerprint, capabilities, probed_at, duration_ms, environment}"}</C>.{" "}
        <C>harnesskit doctor</C> runs the same probe and prints an Environment section with the driver, its capabilities and the env hash.
      </P>

      <H2 id="recording">Recording</H2>
      <UL>
        <li>
          <strong>Every run</strong> of every harness writes <C>.harness/runs/&lt;run-id&gt;/env.json</C> at start and records its hash as{" "}
          <C>env_hash</C> in the <C>run.started</C> event. The live log shows the short hash:{" "}
          <C>▲ run started coding 0.1.0 · profile standard · sandbox local · env 70910eb867b0</C>.
        </li>
        <li>
          <strong>Resumed runs</strong> reuse the hash their journal recorded, so a run resumes even if the environment drifted in between.
          Compare the two with <C>harnesskit env diff &lt;run-id&gt;</C>.
        </li>
        <li>
          <strong>Every repro capsule</strong> carries the same record as <C>env</C> in its <C>capsule.json</C>, taken when the repro gate passed.
        </li>
      </UL>

      <H2 id="drift">Drift</H2>
      <P>
        <C>diffFingerprints</C> (<C>ts/src/env/diff.ts</C>) compares two fingerprints and classes each difference:
      </P>
      <Table
        head={["Severity", "Covers", "Example"]}
        rows={[
          [<C key="s">code</C>, "Commit, dirty state, uncommitted diff", <C key="e">commit db46a89 → 6de77bd</C>],
          [<C key="s">toolchain</C>, "Runtimes, package managers, declared versions", <C key="e">declared .nvmrc (none) → 24</C>],
          [<C key="s">deps</C>, "Lockfiles added, removed or changed", <C key="e">pnpm-lock.yaml changed</C>],
          [<C key="s">platform</C>, "OS, arch, kernel, locale, sandbox driver and image, environment definitions", <C key="e">driver local → container</C>],
        ]}
      />
      <P>
        <C>harnesskit env diff &lt;from&gt; [to]</C> takes a run id (or a unique prefix), a capsule id, or a path to an <C>env.json</C> or{" "}
        <C>capsule.json</C>. With one side it compares against the current environment. <C>--exit-code</C> exits 1 on any drift, for CI.
      </P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit env diff 101
▲ harnesskit env diff

  from  capsule 101 (env b327059c78fa)
  to    current environment (env 312f6d7adc98)

▲ 2 drifts 1 code · 1 toolchain
  code       commit db46a89 → 6de77bd
  toolchain  declared .nvmrc (none) → 24`}
      />

      <H2 id="capsules">Repro capsules</H2>
      <P>
        When <A href="/docs/agents/triage">Bug Triage</A> reproduces an issue, the reproduction has to pass a gate: the command runs three times
        and must fail every time with the expected signature in its output. Only then does the harness write a capsule to{" "}
        <C>.harness/capsules/&lt;issue-id&gt;/</C>:
      </P>
      <Table
        head={["File", "Contents"]}
        rows={[
          [<C key="f">repro.sh</C>, "The one command that reproduces the bug, exiting non-zero with the signature"],
          [<C key="f">expected.txt</C>, "The expected failure signature"],
          [<C key="f">capsule.json</C>, <>Issue id, command, files, expected signature, the recorded exit codes, fail rate, sandbox driver, and <C>env</C>: the fingerprint it reproduced in</>],
          ["repro files", "The minimal reproduction the agent wrote (fixtures, scripts)"],
        ]}
      />
      <H3 id="repro-run">repro run verdicts</H3>
      <P>
        <C>harnesskit repro run &lt;capsule&gt;</C> diffs the recorded fingerprint against the current environment and prints the drift before
        anything runs, then runs the command (three times by default, <C>--runs N</C>) in the sandbox <C>harnesskit.json</C> or{" "}
        <C>--image</C> selects, and returns a verdict:
      </P>
      <Table
        head={["Verdict", "Meaning", "Exit"]}
        rows={[
          [<C key="v">reproduces</C>, "Every run failed with the recorded signature", "0"],
          [<C key="v">fixed</C>, "No run reproduced, and only the code drifted", "1"],
          [<C key="v">env-drift</C>, "No run reproduced, but the toolchain, dependencies or platform drifted too, so the change cannot be credited to the code", "1"],
          [<C key="v">flaky</C>, "Some runs reproduced; or none did although neither code nor environment drifted", "1"],
        ]}
      />
      <P>
        The examples use a real capsule: issue 101 of the <C>triage-labelled</C> eval suite (<C>summarize([])</C> crashes on an empty report),
        written by the triage harness in an oracle sanity run. Right after it was recorded, it reproduces:
      </P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit repro run 101
▲ HarnessKit · repro capsule #101
  command   node .harness/capsules/101/repro.mjs
  expects   non-zero exit with "Cannot read properties of undefined"
  recorded  3/3 failing · exit 1,1,1 · local sandbox · env b327059c78fa
  sandbox   local (hermetic env, host toolchains)
  tree      current working tree

✓ Environment matches the recording (env b327059c78fa)

  ✗ run 1  exit 1 · signature found · 24ms
  ✗ run 2  exit 1 · signature found · 23ms
  ✗ run 3  exit 1 · signature found · 24ms

✓ Matches the recording: still fails 3/3 with the expected signature.`}
      />
      <P>Commit a fix, and only the code has drifted:</P>
      <CodeBlock
        lang="console"
        title="after git commit -m 'fix: summarize() on an empty report' (header trimmed)"
        code={`$ harnesskit repro run 101
▲ HarnessKit · repro capsule #101
  …
▲ Environment drift since the capsule was recorded (1)
  code       commit db46a89 → 0b1ee6b

  ✓ run 1  exit 0 · signature missing · 22ms
  ✓ run 2  exit 0 · signature missing · 22ms
  ✓ run 3  exit 0 · signature missing · 21ms

✓ Fixed: the capsule no longer reproduces (0/3) and only the code changed since it was recorded.`}
      />
      <P>
        Now pin Node 24 in an <C>.nvmrc</C> in the next commit. The failure is still gone, but the toolchain declaration changed too, so the
        verdict will not credit the code:
      </P>
      <CodeBlock
        lang="console"
        title="after git commit -m 'chore: pin Node 24' (header trimmed)"
        code={`$ harnesskit repro run 101
▲ HarnessKit · repro capsule #101
  …
▲ Environment drift since the capsule was recorded (2)
  code       commit db46a89 → 6de77bd
  toolchain  declared .nvmrc (none) → 24

  ✓ run 1  exit 0 · signature missing · 21ms
  ✓ run 2  exit 0 · signature missing · 22ms
  ✓ run 3  exit 0 · signature missing · 22ms

▲ Environment drift: no longer reproduces (0/3), but the toolchain drifted too, so the change cannot be credited to the code.
  hint: Separate the two with harnesskit repro run 101 --at-recorded, and restore the recorded toolchain to confirm a fix.`}
      />
      <H3 id="at-recorded">--at-recorded</H3>
      <P>
        <C>--at-recorded</C> checks out the capsule&apos;s recorded commit in a temporary <C>git worktree</C> (removed afterwards, also on
        Ctrl-C), copies the capsule into it and runs there. Code drift disappears, so whatever drift remains is the environment&apos;s. Here the
        old code still fails in today&apos;s environment, which means the commit, not the toolchain pin, fixed the bug:
      </P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit repro run 101 --at-recorded
▲ HarnessKit · repro capsule #101
  command   node .harness/capsules/101/repro.mjs
  expects   non-zero exit with "Cannot read properties of undefined"
  recorded  3/3 failing · exit 1,1,1 · local sandbox · env b327059c78fa
  sandbox   local (hermetic env, host toolchains)
  tree      recorded commit db46a89416a8 (temporary worktree /var/folders/…/T/hk-repro-RlSRoS)

✓ Environment matches the recording (env b327059c78fa)

  ✗ run 1  exit 1 · signature found · 23ms
  ✗ run 2  exit 1 · signature found · 23ms
  ✗ run 3  exit 1 · signature found · 23ms

✓ Matches the recording: still fails 3/3 with the expected signature.`}
      />
      <UL>
        <li>Dependencies are not installed in the temporary worktree; that stays your environment&apos;s job.</li>
        <li>
          <C>--json</C> returns the verdict with the recording, the environment, every drift, a summary per severity and each run&apos;s result.
        </li>
        <li>
          Capsules recorded before fingerprints still run. Their drift is unknown, so one that stops reproducing is reported as <C>fixed</C> with
          that caveat.
        </li>
        <li>
          A <C>flaky</C> verdict is real: tests with races or network dependencies can differ between runs in the same environment, and the
          verdict says so instead of hiding it.
        </li>
      </UL>
      <CodeBlock
        code={`harnesskit repro run 42
harnesskit repro run 42 --at-recorded
harnesskit repro run .harness/capsules/42 --runs 5 --json
harnesskit repro run 42 --image node:24-alpine     # your image: no network, read-only root`}
      />

      <H2 id="not-managed">What HarnessKit does not do</H2>
      <div data-feature-status="dropped" className="my-6 border border-border-strong px-4 py-3.5 text-[14.5px] leading-relaxed text-muted-foreground">
        <p className="mb-1.5 font-mono text-[11px] tracking-[0.12em] text-foreground uppercase">Dropped by design (ADR-015)</p>
        <p>
          An earlier draft of design doc 11 had HarnessKit declare, lock, build and mirror environments: an EnvSpec (<code>harness/env.toml</code>
          ), an <code>env.lock</code> pinning every image and package, an image builder and a package mirror. All of that is dropped, not
          deferred. Building images is the job of Docker, devcontainer tooling, Nix or CI, and lockfiles already pin packages. HarnessKit hashes
          what exists instead.
        </p>
      </div>
      <Planned title="Planned: HTTP cassettes">
        <p>
          Model calls can already be recorded and replayed with <A href="/docs/guides/record-and-replay">cassettes</A>. An HTTP recording proxy,
          so that outbound calls made by commands (APIs, fetched pages) can be replayed too, is designed and not built.
        </p>
      </Planned>
    </DocPage>
  );
}

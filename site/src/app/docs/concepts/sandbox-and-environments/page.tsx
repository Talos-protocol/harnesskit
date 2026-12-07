import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/concepts/sandbox-and-environments",
  title: "Sandbox and environments",
  description:
    "Where HarnessKit tools run: the local sandbox with path confinement and a hermetic environment, the container sandbox, and Bug Triage repro capsules. What is planned for environments.",
});

const TOC = [
  { id: "sandbox", title: "The sandbox interface" },
  { id: "local", title: "Local sandbox" },
  { id: "hermetic", title: "Hermetic environment" },
  { id: "container", title: "Container sandbox" },
  { id: "capsules", title: "Repro capsules" },
  { id: "planned", title: "Planned" },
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
          Every command a harness runs, every file it reads or writes, goes through a sandbox. The sandbox confines paths to the workspace and
          gives commands a fixed, minimal environment, so a run behaves the same on a laptop and in CI.
        </>
      }
    >
      <H2 id="sandbox">The sandbox interface</H2>
      <P>
        The <C>sandbox</C> registry item (<C>ts/src/sandbox/sandbox.ts</C>) defines one interface with two drivers:
      </P>
      <CodeBlock
        lang="ts"
        title="ts/src/sandbox/sandbox.ts (abridged)"
        code={`interface Sandbox {
  readonly driver: "local" | "container";
  readonly root: string;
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
        <C>exec</C> always runs in an explicit directory inside the root; nothing depends on the ambient working directory. Results carry the exit
        code, stdout, stderr and whether the command timed out.
      </P>

      <H2 id="local">Local sandbox</H2>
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
      <P>
        The local sandbox is not an isolation boundary: commands run as your user, with your filesystem permissions. It keeps runs
        reproducible and keeps secrets out of commands; it does not contain a hostile process. Use the container sandbox for that.
      </P>

      <H2 id="hermetic">Hermetic environment</H2>
      <P>
        Only an allowlist of host variables reaches sandboxed commands: <C>PATH</C>, <C>HOME</C>, <C>TMPDIR</C>, <C>USER</C> and <C>SHELL</C>.
        On top of those the sandbox sets <C>CI=1</C>, <C>TZ=UTC</C>, <C>LC_ALL=C.UTF-8</C>, <C>LANG=C.UTF-8</C> and <C>NO_COLOR=1</C>. Your{" "}
        <C>ANTHROPIC_API_KEY</C> and any other secrets in your shell are not visible to the commands an agent runs.
      </P>

      <H2 id="container">Container sandbox</H2>
      <P>
        <C>ContainerSandbox</C> runs each command in a fresh OCI container with Docker (or Podman): the workspace bind-mounted at{" "}
        <C>/workspace</C>, no network, a read-only root filesystem with a writable <C>/tmp</C>, and limits of 2 CPUs, 4 GB of memory and 512
        processes.
      </P>
      <Callout title="Not exercised in CI yet">
        <p>
          The container sandbox is implemented but needs a Docker daemon, which CI does not have yet. Today it is reachable from the CLI through{" "}
          <C>harnesskit repro run &lt;capsule&gt; --image &lt;image&gt;</C>. <C>harnesskit run</C> always uses the local sandbox; code that calls a
          harness directly can pass a <C>ContainerSandbox</C>.
        </p>
      </Callout>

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
          [<C key="f">capsule.json</C>, "Issue id, command, files, expected signature, the recorded exit codes, fail rate and sandbox driver"],
        ]}
      />
      <H3 id="repro-run">Re-running a capsule</H3>
      <CodeBlock
        code={`harnesskit repro run 42                       # still reproduces? exit 0 yes, 1 diverged
harnesskit repro run 42 --runs 5 --json
harnesskit repro run 42 --image node:24-alpine   # container sandbox`}
      />
      <P>
        The command runs from the project root in the hermetic sandbox, as the triage gate ran it. Exit 0 means every run still fails with the
        recorded signature; exit 1 means the result diverged: fixed, flaky or changed. After a fix, divergence is what you want.
      </P>
      <P>
        Capsules pin only the command and the signature. They re-run against your current tree, not against the commit and environment the bug
        was reported on.
      </P>

      <H2 id="planned">Planned</H2>
      <Planned title="Planned: reproducible environments">
        <p>
          Design doc 11 describes an <strong>EnvSpec</strong> (<code>harness/env.toml</code>) resolved into an <strong>env.lock</strong> with exact
          toolchain and dependency versions, a builder that turns the lock into an image, an HTTP recording proxy so external calls can be
          replayed, run manifests, and capsules that carry their <code>env.lock</code> and fixtures. None of this is built.
        </p>
      </Planned>
    </DocPage>
  );
}

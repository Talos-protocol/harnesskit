import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, H3, P, Planned, Table, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";
import { site } from "@/lib/site";

export const metadata = pageMetadata({
  path: "/docs/installation",
  title: "Installation",
  description:
    "Install the harnesskit CLI from a git checkout: requirements (Node 22.18+, git, pnpm), putting it on your PATH, project setup for copied code, and harnesskit doctor.",
});

const TOC = [
  { id: "requirements", title: "Requirements" },
  { id: "from-a-checkout", title: "Install from a checkout" },
  { id: "on-your-path", title: "Put it on your PATH", depth: 3 as const },
  { id: "your-project", title: "Prepare your project" },
  { id: "doctor", title: "Check with harnesskit doctor" },
  { id: "npm", title: "npm (planned)" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/installation"
      title="Installation"
      source="site/src/app/docs/installation/page.tsx"
      toc={TOC}
      lead={<>The CLI is not published to npm yet. You run it from a clone of the repository, directly with Node, with no build step.</>}
    >
      <H2 id="requirements">Requirements</H2>
      <Table
        head={["Tool", "Needed for", "Required"]}
        rows={[
          ["Node.js 22.18 or newer (24 recommended)", "Running the CLI and the copied TypeScript, through Node's built-in type stripping", "Yes"],
          ["git", "Cloning; the Coding and Multi-Agent harnesses work in git repositories and commit their changes", "Yes"],
          ["pnpm (or npm)", "Installing the checkout's dev dependencies", "Yes"],
          [<C key="k">ANTHROPIC_API_KEY</C>, <>Live model runs. Cassette replays run offline without it. <C>ANTHROPIC_AUTH_TOKEN</C> is also accepted.</>, "For live runs"],
          ["Docker (or Podman)", <>Running commands in your own image, e.g. <C>harnesskit run coding --image node:24-alpine</C>. HarnessKit never builds images</>, "No"],
          ["python3, uv, cargo", "Contributors: the Python and Rust implementations and cross-language conformance", "No"],
        ]}
      />

      <H2 id="from-a-checkout">Install from a checkout</H2>
      <Callout title="The repository is not public yet">
        <p>
          The repository is private while HarnessKit is in early development, so cloning needs access. Nothing is published or hosted.
        </p>
      </Callout>
      <CodeBlock
        code={`git clone ${site.github}.git
cd harnesskit
(cd ts && pnpm install) && (cd cli && pnpm install)
node cli/src/index.ts --help`}
      />
      <P>
        <C>ts/</C> holds the reference implementation the CLI imports directly. <C>cli/</C> needs its dev dependencies only for type-checking
        and tests. The CLI&apos;s one runtime dependency, <C>@anthropic-ai/sdk</C>, is loaded only for live <C>anthropic:*</C> runs.
      </P>

      <H3 id="on-your-path">Put it on your PATH</H3>
      <P>Either alias it, or link it globally with pnpm:</P>
      <CodeBlock
        code={`# from the root of the checkout
alias harnesskit="node $PWD/cli/src/index.ts"

# or
cd cli && pnpm link --global
harnesskit --help`}
      />
      <P>
        A linked install resolves to the checkout&apos;s real path, outside <C>node_modules</C>, so Node strips the TypeScript directly. When
        the CLI runs from a checkout, its default registry is that checkout&apos;s <C>registry/</C> directory, so <C>harnesskit add</C> works
        from any project directory. The full resolution order is in the <A href="/docs/cli#registry-resolution">CLI reference</A>.
      </P>

      <H2 id="your-project">Prepare your project</H2>
      <P>
        Copied items are ES modules that import each other with <C>.ts</C> extensions. The project you copy them into needs:
      </P>
      <UL>
        <li>
          <C>&quot;type&quot;: &quot;module&quot;</C> in <C>package.json</C>;
        </li>
        <li>
          either Node 22.18+ running the files directly, or a <C>tsconfig.json</C> with <C>allowImportingTsExtensions</C> (and{" "}
          <C>noEmit</C>) or <C>rewriteRelativeImportExtensions</C>;
        </li>
        <li>
          <C>@types/node</C> for type-checking. <C>harnesskit add</C> prints the install command for your package manager, and{" "}
          <C>--install</C> runs it.
        </li>
      </UL>
      <P>
        <C>harnesskit init</C> warns when <C>package.json</C> is not <C>&quot;type&quot;: &quot;module&quot;</C> or when <C>tsconfig.json</C> will reject{" "}
        <C>.ts</C> import specifiers.
      </P>

      <H2 id="doctor">Check with harnesskit doctor</H2>
      <P>
        <C>harnesskit doctor</C> checks the required tools (Node, git, a package manager), the optional ones, whether{" "}
        <C>ANTHROPIC_API_KEY</C> is set (it never prints the value), <C>harnesskit.json</C>, registry reachability, and that{" "}
        <C>.harness/</C> is writable. It then probes the environment harness commands would run in, the same probe as{" "}
        <C>harnesskit env show</C>, and prints an Environment section: the sandbox driver, what it can do and the environment hash. It exits 1
        only if a required check fails, including an <C>environment</C> check that fails when the configured driver cannot work (Docker
        unreachable for a container image, or a devcontainer that builds its own image). Real output from a project after{" "}
        <C>harnesskit init</C>, with the registry path shortened:
      </P>
      <CodeBlock
        lang="console"
        code={`$ harnesskit doctor
▲ harnesskit doctor

  ✓ Node.js             24.10.0
  ✓ git                 2.50.0
  ✓ pnpm / npm          pnpm 10.12.1, npm 11.6.1
  ✓ python3             3.14.6 (optional)
  ✓ uv                  0.11.28 (optional)
  ✓ cargo               1.93.1 (optional)
  ▲ docker              28.3.3, daemon not reachable (optional)
                        Start Docker to use the container sandbox.
  ▲ ANTHROPIC_API_KEY   not set (optional)
                        Needed for live runs; cassette replays run offline without it.
  ✓ harnesskit.json     valid · installDir harness/ (optional)
  ✓ registry            15 items · ~/code/harnesskit/registry (local checkout) (optional)
  ✓ .harness/ writable  will be created on first run
  ✓ environment         local · network unrestricted · env 782419d2ce70

Environment  (detected, not managed: harnesskit env show for the full fingerprint)
    driver        local (default)
    capabilities  ✓ exec  ·  ✓ git 2.50.0  ·  ✓ .harness/ writable  ·  ○ docker not reachable  ·  network unrestricted
    env hash      782419d2ce70a411b51b21b1a13a47e134ded47112f79083740e33f42a16f380 (243ms)

✓ Ready. Warnings are optional.`}
      />
      <P>
        <C>harnesskit doctor --json</C> returns <C>{"{ok, checks: [{id, label, status, required, detail, hint?}], environment}"}</C> for scripts and
        CI.
      </P>

      <H2 id="npm">npm</H2>
      <Planned title="Planned: npm package and hosted registry">
        <p>
          Once the CLI is published, <code>npx harnesskit@latest init</code> or <code>npm i -D harnesskit</code> will replace the checkout.
          The package build already exists (it ships compiled JavaScript, because Node will not strip types under <code>node_modules</code>), but
          nothing is published, and there is no hosted registry: a published CLI would still need <code>--registry &lt;path|url&gt;</code>.
        </p>
      </Planned>
    </DocPage>
  );
}

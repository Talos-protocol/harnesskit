import { DocPage } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, P, Table, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/contributing",
  title: "Contributing",
  description:
    "How to contribute to HarnessKit: the repository layout, running the tests in every language, conformance, the site harness, commit conventions and what a pull request needs.",
});

const TOC = [
  { id: "layout", title: "Repository layout" },
  { id: "tests", title: "Running the tests" },
  { id: "site", title: "The website" },
  { id: "commits", title: "Commit conventions" },
  { id: "pull-requests", title: "Pull requests" },
  { id: "licence", title: "Licence" },
];

export default function Page() {
  return (
    <DocPage
      path="/docs/contributing"
      title="Contributing"
      source="site/src/app/docs/contributing/page.tsx"
      toc={TOC}
      lead={<>HarnessKit is developed in the open on GitHub. This page covers what you need to change it with confidence.</>}
    >
      <H2 id="layout">Repository layout</H2>
      <Table
        head={["Path", "Contents"]}
        rows={[
          [<C key="p">docs/design/</C>, <>Architecture design docs; start at <C>docs/design/00-overview.md</C></>],
          [<C key="p">spec/</C>, "Language-neutral spec: JSON Schemas, canonical JSON rules, test vectors"],
          [<C key="p">conformance/</C>, "Shared cases every language implementation must pass byte for byte"],
          [<C key="p">ts/</C>, "TypeScript reference implementation, the four harnesses and the eval runner"],
          [<C key="p">python/</C>, "Python implementation (runtime, adapters, conformance)"],
          [<C key="p">rust/</C>, "Rust implementation (runtime, conformance)"],
          [<C key="p">cli/</C>, <>The <C>harnesskit</C> CLI</>],
          [<C key="p">registry/</C>, "Item manifests and schemas"],
          [<C key="p">evals/</C>, "Eval suites, component fixtures and published results"],
          [<C key="p">capabilities/</C>, "Provider model ids and pricing used for cost accounting"],
          [<C key="p">site/</C>, "This website and its verification harness"],
        ]}
      />

      <H2 id="tests">Running the tests</H2>
      <CodeBlock
        code={`make test           # every language: ts, python, rust, cli
make test-ts        # cd ts && pnpm typecheck && pnpm test
make test-py        # cd python && uv run pytest
make test-rs        # cd rust && cargo test
make test-cli       # CLI typecheck and tests, then registry validation
make conformance    # cross-language conformance (165 checks)
make evals          # L2 component evals, then rewrite evals/results/latest.json`}
      />
      <P>
        Tests that need a model use scripted adapters or cassettes; nothing in the test suite calls a live API. See{" "}
        <A href="/docs/guides/run-conformance">Run conformance</A> for the cross-language suite, and{" "}
        <A href="/docs/guides/write-an-eval-task">Write an eval task</A> for evals.
      </P>

      <H2 id="site">The website</H2>
      <CodeBlock
        code={`cd site
pnpm install
pnpm sync-data     # after changing the CLI, registry, eval results, capabilities or README status
pnpm verify        # build, crawl, links, claims, docs-vs-reality, a11y, responsive, console, meta`}
      />
      <P>
        <C>pnpm verify</C> fails if a page shows a number without a source, presents a planned feature as built, documents a CLI command or flag
        that does not exist, names a missing repository path or registry item, or uses data that is out of sync with the repository. The rules
        are in <C>site/harness/README.md</C>.
      </P>

      <H2 id="commits">Commit conventions</H2>
      <P>
        Conventional commits with a scope: <C>feat(ts): …</C>, <C>fix(evals): …</C>, <C>docs(cli): …</C>, <C>chore(site-harness): …</C>,{" "}
        <C>spec: …</C>. One logical change per commit. A bug found by an eval gets its own <C>fix:</C> commit that names the eval. When you change
        a rule, a golden file or a published number, say why in the commit message.
      </P>

      <H2 id="pull-requests">Pull requests</H2>
      <UL>
        <li>Tests pass in every language you touched, and conformance passes if you touched a runtime.</li>
        <li>New behaviour comes with a test; new registry items validate with the registry build.</li>
        <li>
          Numbers are reproducible: an eval result carries the command that produced it, and a live result ships its journals and cassettes.
        </li>
        <li>Docs say what exists. Planned work is labelled as planned.</li>
      </UL>
      <P>
        Report security issues privately; see <A href="/docs/security">Security</A>.
      </P>

      <H2 id="licence">Licence</H2>
      <Callout tone="warn">
        <p>
          The repository has no licence file yet. Choosing one is an open decision in <C>docs/design/00-overview.md</C> and must be settled
          before the first public release. Until then, ask before reusing the code outside the project.
        </p>
      </Callout>
    </DocPage>
  );
}

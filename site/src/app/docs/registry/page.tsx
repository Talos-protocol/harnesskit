import { DocPage, type TocItem } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, H3, OL, P, Planned, Table, UL } from "@/components/docs/prose";
import { pageMetadata } from "@/lib/metadata";
import { TYPE_ORDER, TYPE_TITLES, closure, itemDocsHref, registryItem, registryItems } from "@/lib/registry";
import { repoFile } from "@/lib/site";

export const metadata = pageMetadata({
  path: "/docs/registry",
  title: "Registry reference",
  description:
    "The HarnessKit component registry: the item manifest format, how harnesskit add resolves dependencies and rewrites imports, harnesskit diff, validation rules and how to contribute an item.",
});

const TOC: TocItem[] = [
  { id: "layout", title: "Layout" },
  { id: "item-format", title: "Item format" },
  { id: "add", title: "harnesskit add" },
  { id: "imports", title: "How imports are rewritten", depth: 3 },
  { id: "diff", title: "harnesskit diff" },
  { id: "validation", title: "Validation" },
  { id: "contribute", title: "Contribute an item" },
  { id: "items", title: "All items" },
];

export default function Page() {
  const coding = registryItem("coding-harness");
  return (
    <DocPage
      path="/docs/registry"
      title="Registry"
      source="site/src/app/docs/registry/page.tsx"
      toc={TOC}
      lead={
        <>
          The registry lists every component you can copy into your project: {registryItems.length} TypeScript items today, from canonical JSON
          to complete harnesses. <C>harnesskit add</C> copies an item and everything it depends on; <C>harnesskit diff</C> shows how your copy has
          drifted. Browse them on the <A href="/registry">registry page</A>.
        </>
      }
    >
      <H2 id="layout">Layout</H2>
      <CodeBlock
        lang="text"
        title="registry/"
        code={`registry/
├── registry.json      index: { schemaVersion: 1, name, description, sourceRoot: "../ts/src", items: [...] }
├── items/<name>.json  one manifest per item
├── schema/            JSON Schemas for the index and the manifests
└── r/                 built output (gitignored): the index plus each item with its file contents inlined`}
      />
      <P>
        Items are not copies of the code: their files point into <C>ts/src</C>, the reference implementation, so the registry and the
        implementation cannot drift apart. <C>registry/r/</C> is the form to serve over HTTP.
      </P>

      <H2 id="item-format">Item format</H2>
      <CodeBlock lang="json" title={`registry/items/${coding.name}.json`} code={JSON.stringify(coding, null, 2)} />
      <Table
        head={["Field", "Meaning"]}
        rows={[
          [<C key="f">type</C>, <><C>harness</C>, <C>primitive</C>, <C>adapter</C>, <C>tool</C> or <C>runtime</C>.</>],
          [<C key="f">status</C>, <><C>stable</C> or <C>experimental</C>.</>],
          [<C key="f">files[].path</C>, <>Relative to the registry&apos;s <C>sourceRoot</C> (<C>ts/src</C>).</>],
          [<C key="f">files[].target</C>, "Relative to the install directory in your project."],
          [<C key="f">dependencies</C>, <>npm specs (<C>name</C> or <C>name@range</C>) the files import.</>],
          [<C key="f">devDependencies</C>, <>npm specs needed for type-checking, usually <C>@types/node</C>.</>],
          [<C key="f">registryDependencies</C>, "Other item names, resolved transitively."],
          [<C key="f">docs</C>, "A repository path to the item's design doc."],
        ]}
      />

      <H2 id="add">harnesskit add</H2>
      <OL>
        <li>Resolve the registry (see the <A href="/docs/cli#registry-resolution">resolution order</A>).</li>
        <li>
          Compute the closure: the item plus its transitive <C>registryDependencies</C>. For <C>{coding.name}</C> that is{" "}
          {closure(coding.name).length} items.
        </li>
        <li>
          Copy each file to <C>&lt;installDir&gt;/&lt;target&gt;</C>, rewriting relative imports. Files identical to the registry are skipped.
          Files you have modified are kept unless you pass <C>--overwrite</C> or confirm the prompt.
        </li>
        <li>
          Print the npm packages your <C>package.json</C> is missing, as a command for your package manager (detected from the lockfile, then{" "}
          <C>npm_config_user_agent</C>, then npm). <C>--install</C> runs it.
        </li>
      </OL>
      <CodeBlock
        code={`harnesskit add coding-harness
harnesskit add coding-harness --dry-run          # show the plan, write nothing
harnesskit add anthropic-adapter --install       # also installs @anthropic-ai/sdk
harnesskit add triage-harness --path src/agents --overwrite`}
      />
      <P>Without a <C>harnesskit.json</C>, <C>add</C> offers to create one; <C>--yes</C> creates it.</P>

      <H3 id="imports">How imports are rewritten</H3>
      <P>
        Every relative import in a copied file (static imports and re-exports, <C>import type</C>, side-effect imports and dynamic{" "}
        <C>import(&quot;...&quot;)</C> with a string literal) is resolved against the file&apos;s source path, mapped to the target of the file it points
        at, and rewritten relative to the importing file&apos;s target. The copied tree compiles on its own. From the quickstart:
      </P>
      <CodeBlock
        lang="text"
        title="ts/src/harnesses/coding/index.ts → harness/coding/index.ts"
        code={`- import { hash } from "../../core/jcs.ts";
+ import { hash } from "../core/jcs.ts";
- import { FileJournalStore } from "../../durable/journal.ts";
+ import { FileJournalStore } from "../durable/journal.ts";
  import { CaseFile, PhaseFailed, runPhase, … } from "../common.ts";   (unchanged)`}
      />
      <P>
        Copied files are ES modules that import with <C>.ts</C> extensions; see <A href="/docs/installation#your-project">Prepare your project</A>.
      </P>

      <H2 id="diff">harnesskit diff</H2>
      <P>
        Compares each installed file with the registry version after import rewriting, like <C>shadcn diff</C>. Registry lines are{" "}
        <C>-</C>, your lines are <C>+</C>. With no item it checks every item that has files in your install directory.
      </P>
      <CodeBlock
        code={`harnesskit diff
harnesskit diff coding-harness
harnesskit diff --exit-code     # exit 1 on any drift, for CI
harnesskit diff --json`}
      />

      <H2 id="validation">Validation</H2>
      <P>
        <C>node cli/scripts/build-registry.ts --check</C> validates the registry; without <C>--check</C> it also writes <C>registry/r/</C>.
        Validation fails, and nothing is written, when:
      </P>
      <UL>
        <li>an index entry and its manifest disagree, or a file is missing;</li>
        <li>a file is owned by two items, or two files share a target;</li>
        <li>a registry dependency is unknown, or the dependencies form a cycle;</li>
        <li>a relative import resolves outside the item&apos;s closure;</li>
        <li>an npm import is not declared in the closure&apos;s dependencies, or a <C>node:</C> import has no <C>@types/node</C> in the closure.</li>
      </UL>
      <CodeBlock
        lang="console"
        code={`$ node cli/scripts/build-registry.ts --check
✓ 14 items valid (files exist, imports stay inside each item's closure, no cycles)`}
      />

      <H2 id="contribute">Contribute an item</H2>
      <OL>
        <li>
          Write the code under <C>ts/src/</C>, with tests in <C>ts/test/</C>. Import only from items you will list as dependencies.
        </li>
        <li>
          Add <C>registry/items/&lt;name&gt;.json</C> and an entry with the same name, type, title, description and status in{" "}
          <C>registry/registry.json</C>.
        </li>
        <li>
          Run <C>node cli/scripts/build-registry.ts --check</C> and the CLI tests (<C>cd cli &amp;&amp; pnpm test</C>), which copy items into a
          scratch project and type-check the result.
        </li>
        <li>
          Link a design doc in <C>docs</C>, then open a pull request. See <A href="/docs/contributing">Contributing</A>.
        </li>
      </OL>
      <Planned title="Planned: a hosted registry and other languages">
        <p>
          There is no hosted registry and nothing is published to npm; items are served from a local checkout, a path or a URL you host. The
          registry has TypeScript items only; Python and Rust registries are designed but not built.
        </p>
      </Planned>

      <H2 id="items">All items</H2>
      {TYPE_ORDER.map((type) => {
        const items = registryItems.filter((i) => i.type === type);
        if (items.length === 0) return null;
        return (
          <section key={type} aria-label={TYPE_TITLES[type]}>
            <h3 className="mt-10 mb-2 font-mono text-[12px] tracking-[0.14em] text-subtle-foreground uppercase">{TYPE_TITLES[type]}</h3>
            {items.map((item) => (
              <div key={item.name} id={`item-${item.name}`} data-registry-item={item.name} className="mt-4 scroll-mt-20 border border-border bg-card px-4 py-4">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <h4 className="font-mono text-[14px] font-medium text-foreground">{item.name}</h4>
                  <span className="font-mono text-[11px] text-subtle-foreground uppercase">
                    {item.type} · {item.status}
                  </span>
                </div>
                <p className="mt-1 text-[14px] text-foreground">{item.title}</p>
                <p className="mt-1.5 text-[14px] leading-relaxed text-muted-foreground">{item.description}</p>
                <dl className="mt-3 grid gap-x-4 gap-y-1 font-mono text-[12px] text-muted-foreground sm:grid-cols-[8.5rem_1fr]">
                  <dt className="text-subtle-foreground">files</dt>
                  <dd className="[overflow-wrap:anywhere]">{item.files.map((f) => f.target).join(", ")}</dd>
                  <dt className="text-subtle-foreground">depends on</dt>
                  <dd className="[overflow-wrap:anywhere]">{item.registryDependencies.join(", ") || "—"}</dd>
                  <dt className="text-subtle-foreground">npm</dt>
                  <dd className="[overflow-wrap:anywhere]">{[...item.dependencies, ...item.devDependencies.map((d) => `${d} (dev)`)].join(", ") || "—"}</dd>
                  <dt className="text-subtle-foreground">design doc</dt>
                  <dd className="[overflow-wrap:anywhere]">
                    <a href={repoFile(item.docs)} rel="noreferrer" className="text-foreground underline decoration-border-strong underline-offset-2">
                      {item.docs}
                    </a>
                  </dd>
                </dl>
                {item.type === "harness" && (
                  <p className="mt-3 text-[13.5px]">
                    <A href={itemDocsHref(item.name)}>Read the {item.title} docs</A>
                  </p>
                )}
              </div>
            ))}
          </section>
        );
      })}
      <Callout>
        <p>
          The list is generated from <C>registry/registry.json</C> and <C>registry/items/</C>, synced into the site with <C>pnpm sync-data</C>.
        </p>
      </Callout>
    </DocPage>
  );
}

import { DocPage, type TocItem } from "@/components/docs/doc-page";
import { A, C, Callout, CodeBlock, H2, H3, OL, P, Table } from "@/components/docs/prose";
import { GROUP_TITLES, anchorFor, cli, flagLabel, type CliCommand, type CliFlag } from "@/lib/cli";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata({
  path: "/docs/cli",
  title: "CLI reference",
  description:
    "Every harnesskit command, flag, argument, example and exit code, generated from harnesskit help --json (schema harnesskit-cli-help/1), plus the harnesskit.json reference.",
});

const COMMANDS = cli.commands;

const TOC: TocItem[] = [
  { id: "overview", title: "Overview" },
  { id: "global-options", title: "Global options" },
  ...COMMANDS.map((c) => ({ id: anchorFor(c.path), title: c.name, depth: 3 as const })),
  { id: "exit-codes", title: "Exit codes" },
  { id: "environment", title: "Environment" },
  { id: "config", title: "harnesskit.json" },
  { id: "registry-resolution", title: "Registry resolution" },
];

/** Render help text: backtick spans become code, indented lines stay on their own line. */
function HelpText({ text }: { text: string }) {
  const lines = text.split("\n");
  const blocks: string[] = [];
  for (const line of lines) {
    if (/^\s{2,}/.test(line) || blocks.length === 0) blocks.push(line.trim());
    else blocks[blocks.length - 1] += ` ${line.trim()}`;
  }
  return (
    <>
      {blocks.map((b, i) => (
        <P key={i} className="my-2">
          {inline(b)}
        </P>
      ))}
    </>
  );
}

function inline(text: string): React.ReactNode[] {
  return text.split(/(`[^`]+`)/).map((part, i) => (part.startsWith("`") && part.endsWith("`") ? <C key={i}>{part.slice(1, -1)}</C> : part));
}

/** Descriptions that say a feature is not built are roadmap copy. */
function Desc({ text }: { text: string }) {
  const content = inline(text);
  return /not built/i.test(text) ? <span data-feature-status="planned">{content}</span> : <>{content}</>;
}

function FlagsTable({ flags, caption }: { flags: CliFlag[]; caption: string }) {
  return (
    <Table
      caption={caption}
      head={["Flag", "Description", "Default"]}
      rows={flags.map((f) => [
        <code key="f" className="font-mono text-[12.5px] whitespace-nowrap text-foreground">
          {flagLabel(f)}
        </code>,
        <span key="d">
          <Desc text={f.description} />
          {f.choices && (
            <span className="mt-1 block font-mono text-[11.5px] text-subtle-foreground">one of: {f.choices.join(" · ")}</span>
          )}
          {f.multiple && <span className="mt-1 block font-mono text-[11.5px] text-subtle-foreground">repeatable</span>}
        </span>,
        f.default !== null ? (
          <code key="v" className="font-mono text-[12px]">
            {f.default}
          </code>
        ) : (
          <span key="v" className="text-subtle-foreground">—</span>
        ),
      ])}
    />
  );
}

function Command({ cmd, sub = false }: { cmd: CliCommand; sub?: boolean }) {
  const id = anchorFor(cmd.path);
  const Heading = sub ? "h4" : "h3";
  return (
    <section aria-labelledby={id} className={sub ? "mt-8 border-l border-border pl-4 sm:pl-5" : "mt-12"}>
      <Heading id={id} className={sub ? "text-[1rem] font-semibold" : "text-[1.2rem] font-semibold tracking-[-0.02em]"}>
        <code className="font-mono">harnesskit {cmd.path}</code>
      </Heading>
      <P className="mt-2">
        {cmd.summary}.
        {cmd.passthrough && <> Passthrough: every argument is forwarded unchanged.</>}
        {cmd.defaultSubcommand && (
          <>
            {" "}
            With no subcommand it runs <C>{`harnesskit ${cmd.path} ${cmd.defaultSubcommand}`}</C>.
          </>
        )}
      </P>
      <CodeBlock title="Usage" code={cmd.usage} />
      {cmd.description && <HelpText text={cmd.description} />}

      {cmd.args.length > 0 && (
        <Table
          caption={`Arguments of harnesskit ${cmd.path}`}
          head={["Argument", "Description", "Required"]}
          rows={cmd.args.map((a) => [
            <code key="a" className="font-mono text-[12.5px] whitespace-nowrap text-foreground">
              {a.variadic ? `<${a.name}...>` : `<${a.name}>`}
            </code>,
            <span key="d">
              <Desc text={a.description} />
              {a.choices && <span className="mt-1 block font-mono text-[11.5px] text-subtle-foreground">one of: {a.choices.join(" · ")}</span>}
            </span>,
            <span key="r" className="font-mono text-[11.5px] text-subtle-foreground">
              {a.required ? "required" : "optional"}
            </span>,
          ])}
        />
      )}

      {cmd.flags.length > 0 && <FlagsTable flags={cmd.flags} caption={`Flags of harnesskit ${cmd.path}`} />}

      {cmd.examples.length > 0 && (
        <CodeBlock
          title="Examples"
          copy={cmd.examples.map((e) => e.command).join("\n")}
          code={cmd.examples.map((e) => `# ${e.description}\n${e.command}`).join("\n\n")}
        />
      )}

      {cmd.subcommands.map((s) => (
        <Command key={s.path} cmd={s} sub />
      ))}
    </section>
  );
}

export default function Page() {
  const groups = [...new Set(COMMANDS.map((c) => c.group))];
  return (
    <DocPage
      path="/docs/cli"
      title="CLI reference"
      source="site/src/app/docs/cli/page.tsx"
      toc={TOC}
      lead={
        <>
          Generated from <C>harnesskit help --json</C> (schema <C>{cli.schema}</C>, CLI version <C>{cli.version}</C>). The CLI runs from a
          checkout; see <A href="/docs/installation">Installation</A>.
        </>
      }
    >
      <H2 id="overview">Overview</H2>
      <CodeBlock title="Usage" code={cli.usage} />
      <P>
        Every command takes <C>--help</C>. <C>harnesskit help --json</C> prints this whole reference as JSON, in a schema that is meant to stay
        stable, so scripts and this page can depend on it.
      </P>
      <Table
        head={["Group", "Commands"]}
        rows={groups.map((g) => [
          GROUP_TITLES[g] ?? g,
          <span key="c" className="flex flex-wrap gap-x-3 gap-y-1">
            {COMMANDS.filter((c) => c.group === g).map((c) => (
              <a key={c.path} href={`#${anchorFor(c.path)}`} className="font-mono text-[12.5px] text-foreground underline decoration-border-strong underline-offset-2">
                {c.name}
              </a>
            ))}
          </span>,
        ])}
      />

      <H2 id="global-options">Global options</H2>
      <P>Accepted by every command.</P>
      <FlagsTable flags={cli.globalFlags} caption="Global options" />
      <P>
        Spinners need a TTY on stderr and are off under <C>CI</C>. Prompts need a TTY and are off under <C>CI</C>, <C>--json</C> and{" "}
        <C>--yes</C>; every prompt then takes its default. With <C>--json</C>, errors are printed as{" "}
        <C>{`{"ok": false, "error": {code, message, hint, exitCode}}`}</C>.
      </P>

      <H2 id="commands">Commands</H2>
      {COMMANDS.map((c) => (
        <Command key={c.path} cmd={c} />
      ))}

      <H2 id="exit-codes">Exit codes</H2>
      <Table
        head={["Code", "Meaning"]}
        rows={cli.exitCodes.map((e) => [
          <code key="c" className="font-mono">
            {e.code}
          </code>,
          <Desc key="m" text={e.meaning} />,
        ])}
      />
      <P>
        <C>eval</C> and <C>conformance</C> exit with the wrapped command&apos;s code. Codes 75 and 76 come from durable execution; see{" "}
        <A href="/docs/concepts/durable-execution#exit-codes">Durable execution</A>.
      </P>

      <H2 id="environment">Environment</H2>
      <Table head={["Variable", "Effect"]} rows={cli.environment.map((e) => [<C key="n">{e.name}</C>, <Desc key="d" text={e.description} />])} />

      <H2 id="config">harnesskit.json</H2>
      <P>
        Written by <C>harnesskit init</C> at the root of your project. Unknown keys are rejected, and <C>harnesskit doctor</C> validates the
        file.
      </P>
      <CodeBlock
        lang="json"
        title="harnesskit.json (defaults)"
        code={`{
  "version": 1,
  "language": "ts",
  "installDir": "harness",
  "registry": null,
  "models": {
    "main": "anthropic:claude-opus-5-5",
    "reviewer": "anthropic:claude-sonnet-5-5",
    "worker": "anthropic:claude-haiku-5-5"
  }
}`}
      />
      <Table
        head={["Key", "Type", "Meaning"]}
        rows={[
          [<C key="k">version</C>, <C key="t">1</C>, "Config schema version."],
          [<C key="k">language</C>, <C key="t">&quot;ts&quot;</C>, <span key="m" data-feature-status="planned">Target language. Python and Rust registries are planned, not built.</span>],
          [<C key="k">installDir</C>, "string", "Where add copies items, relative to this file. Must stay inside the project."],
          [<C key="k">registry</C>, "string | null", <>A registry path (relative to this file) or an <C>http(s)</C> URL. <C>null</C> falls through to the next source in the resolution order below.</>],
          [<C key="k">models.main</C>, <C key="t">&lt;provider&gt;:&lt;model-id&gt;</C>, <>Default main model for <C>run</C>.</>],
          [<C key="k">models.reviewer</C>, <C key="t">&lt;provider&gt;:&lt;model-id&gt;</C>, "Default reviewer model (Coding Agent lens review)."],
          [<C key="k">models.worker</C>, <C key="t">&lt;provider&gt;:&lt;model-id&gt;</C>, "Default worker model (cheaper sub-tasks such as duplicate adjudication, researchers and mechanical multi-agent tasks)."],
          [
            <C key="k">environment</C>,
            <C key="t">&quot;local&quot; | &quot;docker&quot; | &quot;devcontainer&quot;</C>,
            <>
              Optional. Where <C>run</C> (coding, triage) and <C>repro run</C> execute commands. <C>local</C> (the default) is the hermetic local
              sandbox; <C>docker</C> is the container sandbox with <C>image</C>; <C>devcontainer</C> reuses the <C>image</C> of{" "}
              <C>.devcontainer/devcontainer.json</C>. HarnessKit never builds images. See{" "}
              <A href="/docs/concepts/sandbox-and-environments#container">Your own image</A>.
            </>,
          ],
          [<C key="k">image</C>, "string", <>Optional. The OCI image for <C>docker</C> (required there), or the image you built from a devcontainer that builds its own.</>],
        ]}
      />
      <Callout title="Providers">
        <p>
          Model refs name a provider, but only <C>anthropic</C> has an adapter today. <C>harnesskit run</C> rejects any other provider before
          anything is journaled.
        </p>
      </Callout>

      <H2 id="registry-resolution">Registry resolution</H2>
      <P>
        <C>add</C>, <C>list</C>, <C>search</C>, <C>view</C>, <C>diff</C> and <C>doctor</C> find the registry in this order:
      </P>
      <OL>
        <li>
          the <C>--registry &lt;path|url&gt;</C> flag;
        </li>
        <li>
          <C>registry</C> in <C>harnesskit.json</C>;
        </li>
        <li>
          the <C>HARNESSKIT_REGISTRY</C> environment variable;
        </li>
        <li>
          the default: the HarnessKit checkout containing the current directory, else the checkout the CLI runs from.
        </li>
      </OL>
      <P>
        Outside any checkout there is no default, and the CLI exits with a hint to pass <C>--registry</C>. A path may point at a source
        registry (<C>registry/</C>) or a built one; a URL must point at a built one. No hosted registry exists. See{" "}
        <A href="/docs/registry">Registry</A> for the item format.
      </P>
      <H3 id="see-also">See also</H3>
      <P>
        The CLI&apos;s README in the repository (<C>cli/README.md</C>) covers publishing and development of the CLI itself.
      </P>
    </DocPage>
  );
}

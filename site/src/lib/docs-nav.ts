/** Docs sidebar, in reading order. Prev/next links follow this order. */
export type DocLink = { title: string; href: string };
export type DocSection = { title: string; items: DocLink[] };

export const DOCS_NAV: DocSection[] = [
  {
    title: "Getting started",
    items: [
      { title: "Introduction", href: "/docs" },
      { title: "Installation", href: "/docs/installation" },
      { title: "Quickstart", href: "/docs/quickstart" },
      { title: "Status and roadmap", href: "/docs/status" },
    ],
  },
  {
    title: "Concepts",
    items: [
      { title: "Protocol", href: "/docs/concepts/protocol" },
      { title: "Durable execution", href: "/docs/concepts/durable-execution" },
      { title: "Sandbox and environments", href: "/docs/concepts/sandbox-and-environments" },
      { title: "Tools, hooks and gates", href: "/docs/concepts/tools-hooks-and-gates" },
      { title: "Models and adapters", href: "/docs/concepts/models-and-adapters" },
      { title: "Memory", href: "/docs/concepts/memory" },
    ],
  },
  {
    title: "Agents",
    items: [
      { title: "Coding Agent", href: "/docs/agents/coding" },
      { title: "Bug Triage", href: "/docs/agents/triage" },
      { title: "Deep Research", href: "/docs/agents/research" },
      { title: "Multi-Agent", href: "/docs/agents/multi-agent" },
    ],
  },
  {
    title: "Reference",
    items: [
      { title: "CLI", href: "/docs/cli" },
      { title: "Registry", href: "/docs/registry" },
      { title: "Evals", href: "/docs/evals" },
    ],
  },
  {
    title: "Guides",
    items: [
      { title: "All guides", href: "/docs/guides" },
      { title: "Record and replay", href: "/docs/guides/record-and-replay" },
      { title: "Crash and resume", href: "/docs/guides/crash-and-resume" },
      { title: "Triage with observability", href: "/docs/guides/triage-with-observability" },
      { title: "Customize a copied harness", href: "/docs/guides/customize-a-copied-harness" },
      { title: "Write an eval task", href: "/docs/guides/write-an-eval-task" },
      { title: "Run conformance", href: "/docs/guides/run-conformance" },
    ],
  },
  {
    title: "Project",
    items: [
      { title: "Contributing", href: "/docs/contributing" },
      { title: "Security", href: "/docs/security" },
    ],
  },
];

export const DOCS_FLAT: (DocLink & { section: string })[] = DOCS_NAV.flatMap((s) =>
  s.items.map((i) => ({ ...i, section: s.title })),
);

export function docNeighbours(href: string) {
  const i = DOCS_FLAT.findIndex((d) => d.href === href);
  if (i < 0) throw new Error(`${href} is not in DOCS_NAV`);
  return { current: DOCS_FLAT[i], prev: DOCS_FLAT[i - 1] ?? null, next: DOCS_FLAT[i + 1] ?? null };
}

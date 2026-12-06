/**
 * Central site config. Links to pages that do not exist yet are
 * intentional placeholders (hash anchors) until those routes ship.
 */
export const site = {
  name: "HarnessKit",
  description:
    "Open-source developer infrastructure for building reliable AI agent harnesses. Composable, source-owned components, complete harness architectures and reproducible benchmarks.",
  // TODO: replace with the public repository URL once it exists.
  github: "#github",
  nav: [
    { label: "Registry", href: "#registry" },
    { label: "Harnesses", href: "#harnesses" },
    { label: "Benchmarks", href: "#benchmarks" },
    { label: "Documentation", href: "#docs" },
    { label: "Pricing", href: "#pricing" },
  ],
} as const;

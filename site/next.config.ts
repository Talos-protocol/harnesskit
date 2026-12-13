import type { NextConfig } from "next";

/**
 * Pages of the earlier, copy-the-source product, sent to what replaced them. Permanent: those
 * pages are not coming back.
 */
const MOVED: [string, string][] = [
  ["/registry", "/docs/kits"],
  ["/harnesses", "/docs/kits"],
  ["/docs/installation", "/docs/install"],
  ["/docs/cli", "/docs/commands"],
  ["/docs/registry", "/docs/kits"],
  ["/docs/evals", "/benchmarks"],
  ["/docs/status", "/benchmarks"],
  ["/docs/agents/coding", "/docs/kits"],
  ["/docs/agents/triage", "/docs/kits"],
  ["/docs/agents/research", "/docs/kits"],
  ["/docs/agents/multi-agent", "/docs/teams"],
  ["/docs/concepts/memory", "/docs/memory-and-board"],
  ["/docs/concepts/models-and-adapters", "/docs/models"],
  ["/docs/concepts/tools-hooks-and-gates", "/docs/hooks-and-policy"],
  ["/docs/concepts/durable-execution", "/docs/runs"],
  ["/docs/concepts/:rest*", "/docs"],
  ["/docs/guides/record-and-replay", "/docs/runs"],
  ["/docs/guides/crash-and-resume", "/docs/runs"],
  ["/docs/guides/:rest*", "/docs"],
  ["/docs/contributing", "/docs"],
  ["/docs/security", "/docs/hooks-and-policy"],
];

const nextConfig: NextConfig = {
  redirects() {
    return MOVED.map(([source, destination]) => ({ source, destination, permanent: true }));
  },
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;

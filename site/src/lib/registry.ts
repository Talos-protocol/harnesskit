import index from "@/data/registry.json";
import items from "@/data/registry-items.json";

/** Registry index and item manifests (synced from registry/ into src/data/). */
export type ItemType = "harness" | "primitive" | "adapter" | "tool" | "runtime";
export type RegistryItem = {
  name: string;
  type: ItemType;
  title: string;
  description: string;
  status: "stable" | "experimental";
  files: { path: string; target: string }[];
  dependencies: string[];
  devDependencies: string[];
  registryDependencies: string[];
  docs: string;
};

export const registryIndex = index as { name: string; description: string; sourceRoot: string; schemaVersion: number };
export const registryItems = items as unknown as RegistryItem[];

export function registryItem(name: string): RegistryItem {
  const item = registryItems.find((i) => i.name === name);
  if (!item) throw new Error(`registry item ${name} not found`);
  return item;
}

/** Transitive registry dependencies, in install order (dependencies first). */
export function closure(name: string): string[] {
  const seen = new Set<string>();
  const visit = (n: string) => {
    for (const d of registryItem(n).registryDependencies) visit(d);
    seen.add(n);
  };
  visit(name);
  return [...seen];
}

export const TYPE_ORDER: ItemType[] = ["harness", "primitive", "adapter", "tool", "runtime"];
export const TYPE_TITLES: Record<ItemType, string> = {
  harness: "Harnesses",
  primitive: "Primitives",
  adapter: "Adapters",
  tool: "Tools",
  runtime: "Runtime",
};

/** Where an item is documented on this site. */
export function itemDocsHref(name: string): string {
  const agent: Record<string, string> = {
    "coding-harness": "/docs/agents/coding",
    "triage-harness": "/docs/agents/triage",
    "research-harness": "/docs/agents/research",
    "multi-agent-harness": "/docs/agents/multi-agent",
  };
  return agent[name] ?? `/docs/registry#item-${name}`;
}

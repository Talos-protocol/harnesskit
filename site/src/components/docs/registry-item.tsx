import { C, Table } from "@/components/docs/prose";
import { registryItem } from "@/lib/registry";
import { repoFile } from "@/lib/site";

/** Summary of one registry item: what `harnesskit add <name>` copies. */
export function RegistryItemSummary({ name }: { name: string }) {
  const item = registryItem(name);
  return (
    <div data-registry-item={item.name}>
      <Table
        head={["Field", "Value"]}
        rows={[
          ["Item", <C key="n">{item.name}</C>],
          ["Type · status", `${item.type} · ${item.status}`],
          ["Files", <span key="f" className="font-mono text-[12.5px]">{item.files.map((f) => f.target).join(", ")}</span>],
          [
            "Registry dependencies",
            item.registryDependencies.length ? (
              <span key="d" className="font-mono text-[12.5px]">{item.registryDependencies.join(", ")}</span>
            ) : (
              "none"
            ),
          ],
          [
            "npm dependencies",
            <span key="p" className="font-mono text-[12.5px]">
              {[...item.dependencies, ...item.devDependencies.map((d) => `${d} (dev)`)].join(", ") || "none"}
            </span>,
          ],
          [
            "Design doc",
            <a key="doc" href={repoFile(item.docs)} rel="noreferrer" className="font-mono text-[12.5px] text-foreground underline decoration-border-strong underline-offset-2">
              {item.docs}
            </a>,
          ],
        ]}
      />
    </div>
  );
}

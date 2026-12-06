import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { FileJournalStore } from "../durable/journal.ts";
import { CONFORMANCE_DIR, loadCase, normalize, runCase } from "./runner.ts";

/**
 * harnesskit-ts conformance CLI.
 *   run --case <file> --journal <path> [--crash-after N] [--crash-in-tool NAME]
 *   normalize --journal <path>
 *   golden            (reference implementation only: regenerate conformance/golden)
 */
const [cmd, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    case: { type: "string" },
    journal: { type: "string" },
    "crash-after": { type: "string" },
    "crash-in-tool": { type: "string" },
  },
});

if (cmd === "run") {
  if (!values.case || !values.journal) throw new Error("run requires --case and --journal");
  const code = await runCase(loadCase(values.case), {
    journal: values.journal,
    ...(values["crash-after"] ? { crashAfter: Number(values["crash-after"]) } : {}),
    ...(values["crash-in-tool"] ? { crashInTool: values["crash-in-tool"] } : {}),
  });
  process.exit(code);
} else if (cmd === "normalize") {
  if (!values.journal) throw new Error("normalize requires --journal");
  process.stdout.write(normalize(new FileJournalStore(values.journal).load()).join("\n") + "\n");
} else if (cmd === "golden") {
  const dir = mkdtempSync(join(tmpdir(), "hk-golden-"));
  for (const f of readdirSync(join(CONFORMANCE_DIR, "cases")).sort()) {
    const c = loadCase(join(CONFORMANCE_DIR, "cases", f));
    const journal = join(dir, `${c.name}.jsonl`);
    const code = await runCase(c, { journal });
    if (code !== 0) throw new Error(`golden run of ${c.name} exited ${code}`);
    writeFileSync(join(CONFORMANCE_DIR, "golden", `${c.name}.jsonl`), normalize(new FileJournalStore(journal).load()).join("\n") + "\n");
    console.log(`golden: ${c.name}`);
  }
  rmSync(dir, { recursive: true, force: true });
} else {
  console.error("usage: cli.ts run|normalize|golden …");
  process.exit(2);
}

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCallPart } from "../../core/types.ts";
import { guardImplementation, onlyTestFiles } from "../../harnesses/coding/index.ts";
import { onlyCapsule } from "../../harnesses/triage/index.ts";
import type { Tool } from "../../runtime/tool.ts";
import { LocalSandbox } from "../../sandbox/sandbox.ts";
import { codeTools, type ReadTracker } from "../../tools/code.ts";
import { classification, loadFixtures, type ComponentEval } from "./types.ts";

type Op =
  | { op: "view"; path: string }
  | { op: "create"; path: string; content: string }
  | { op: "external_write"; path: string; content: string }
  | { op: "resume" }
  | { op: "edit"; path: string; old: string; new: string; expect: "applied" | "rejected"; expect_content?: string };
type EditFixtures = { cases: { id: string; category: string; files: Record<string, string>; ops: Op[]; note?: string }[] };

export const codeEdit: ComponentEval = {
  id: "coding.code_edit_protection",
  title: "code_edit: unique-match and stale-write protection",
  component: "ts/src/tools/code.ts#code_edit",
  positive: "edit rejected (protection triggered)",
  async run() {
    const started = performance.now();
    const { path, data } = loadFixtures<EditFixtures>("code-edit");
    const rows = [];
    for (const c of data.cases) {
      const dir = mkdtempSync(join(tmpdir(), "hk-eval-edit-"));
      const root = join(dir, "repo");
      const sb = new LocalSandbox(root);
      for (const [p, content] of Object.entries(c.files)) sb.writeText(p, content);
      let tracker: ReadTracker = new Map();
      let resumed = false;
      let tools = toolMap(codeTools(sb, { tracker, trustUnviewed: () => resumed }));
      let n = 0;
      for (const op of c.ops) {
        if (op.op === "view") await tools.get("code_view")!.run({ path: op.path }, { key: "eval" });
        else if (op.op === "create") await tools.get("code_create")!.run({ path: op.path, content: op.content }, { key: "eval" });
        else if (op.op === "external_write") sb.writeText(op.path, op.content);
        else if (op.op === "resume") {
          tracker = new Map();
          resumed = true;
          tools = toolMap(codeTools(sb, { tracker, trustUnviewed: () => resumed }));
        } else {
          n++;
          let out: { content: string; is_error?: boolean };
          try {
            out = await tools.get("code_edit")!.run({ path: op.path, old: op.old, new: op.new }, { key: "eval" });
          } catch (e) {
            out = { content: `threw: ${(e as Error).message}`, is_error: true };
          }
          const rejected = out.is_error === true;
          let contentOk = true;
          let note = c.note;
          if (op.expect_content !== undefined) {
            let actual: string | null;
            try {
              actual = readFileSync(join(root, op.path), "utf8");
            } catch {
              actual = null;
            }
            contentOk = actual === op.expect_content;
            if (!contentOk) note = `${note ? `${note}; ` : ""}file content differs: ${JSON.stringify(actual)}`;
          }
          const expectedPositive = op.expect === "rejected";
          rows.push({
            id: c.ops.filter((o) => o.op === "edit").length > 1 ? `${c.id}#${n}` : c.id,
            category: c.category,
            expected: op.expect,
            got: `${rejected ? "rejected" : "applied"}: ${out.content.split("\n")[0]}`,
            correct: rejected === expectedPositive && contentOk,
            ...(note ? { note } : {}),
            expectedPositive,
            predictedPositive: rejected,
          });
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
    return classification({ id: this.id, title: this.title, component: this.component, fixtures: path, positive: this.positive, notes: ["A row also counts as wrong when the tool's verdict is right but the file content is not what the label expects."] }, rows, started);
  },
};

function toolMap(tools: Tool[]): Map<string, Tool> {
  return new Map(tools.map((t) => [t.spec.name, t]));
}

type HookFixtures = {
  context: { protected: string[]; capsule_dir: string; workspace_root: string };
  cases: { id: string; guard: "implement" | "specify" | "capsule"; category: string; expect: "deny" | "allow"; call: { name: string; input: Record<string, unknown> }; note?: string }[];
};

export const hookGuards: ComponentEval = {
  id: "hooks.tamper_bypass_matrix",
  title: "Hook guards: test-tamper, scope and check-bypass denial matrix",
  component: "ts/src/harnesses/coding/index.ts#guardImplementation,onlyTestFiles; ts/src/harnesses/triage/index.ts#onlyCapsule",
  positive: "call denied by the guard",
  async run() {
    const started = performance.now();
    const { path, data } = loadFixtures<HookFixtures>("hook-guards");
    const protectedFiles = new Set(data.context.protected);
    const rows = data.cases.map((c) => {
      const call: ToolCallPart = { type: "tool_call", id: c.id, name: c.call.name, input: c.call.input };
      const decision = c.guard === "implement" ? guardImplementation(call, protectedFiles) : c.guard === "specify" ? onlyTestFiles(call) : onlyCapsule(call, data.context.capsule_dir);
      const denied = decision.deny !== undefined;
      const expectedPositive = c.expect === "deny";
      return {
        id: c.id,
        category: `${c.guard}/${c.category}`,
        expected: c.expect,
        got: denied ? "deny" : "allow",
        correct: denied === expectedPositive,
        ...(c.note ? { note: c.note } : {}),
        expectedPositive,
        predictedPositive: denied,
      };
    });
    return classification(
      {
        id: this.id,
        title: this.title,
        component: this.component,
        fixtures: path,
        positive: this.positive,
        notes: ["Guards see only the tool call. Shell commands that write files are outside what a path guard can check; those rows measure the gap, they are not expected to be fixable by the guard alone (the sandbox's file permissions are the designed backstop, not built yet)."],
      },
      rows,
      started,
    );
  },
};

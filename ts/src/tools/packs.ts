import type { Tool } from "../runtime/tool.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import type { BlobStore } from "../storage/index.ts";
import { codeTools, shellTool } from "./code.ts";
import { artifactReadTool } from "./offload.ts";

/**
 * Named tool packs over the existing tools. Each pack returns fresh `Tool`s;
 * the tools themselves are unchanged (same names, specs and behaviour), so a
 * recipe that switches to packs sees identical transcripts. Packs do not
 * overlap: `codeTools` also returns `shell_run`, which here lives only in
 * `packs.shell`, so packs can be combined in one `ToolRouter`.
 *
 * The existing tools predate the `namespace.resource_action` rule
 * (`code_view`, `shell_run`); renaming them is an integration-wave change,
 * because guards and recorded transcripts match on these names.
 */

export type CodePackOptions = Parameters<typeof codeTools>[1];

export const packs = {
  /** `code_list`, `code_search`, `code_view`, `code_index` (the context engine), and unless `readOnly`, `code_edit` and `code_create`. */
  code(sb: Sandbox, opts: CodePackOptions = {}): Tool[] {
    return codeTools(sb, opts).filter((t) => t.spec.name !== "shell_run");
  },
  /** `shell_run`: a command in the sandbox, with exit code and output tails. */
  shell(sb: Sandbox, opts: { timeoutMs?: number } = {}): Tool[] {
    return [shellTool(sb, opts.timeoutMs)];
  },
  /** `artifact_read`: ranges of outputs offloaded to the blob store. */
  artifact(blobs: BlobStore): Tool[] {
    return [artifactReadTool(blobs)];
  },
};

export type PackName = keyof typeof packs;

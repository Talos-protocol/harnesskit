import { createRedactor, type Redactor } from "../runtime/redact.ts";
import { DEFAULT_MAX_RESULT_CHARS, type Tool, type ToolOutput } from "../runtime/tool.ts";
import { isBlobRef, type BlobRef, type BlobStore } from "../storage/index.ts";
import { defineTool, ToolError } from "./define.ts";

/**
 * Output offload (design doc 16 §3.3). A large tool result goes to the blob
 * store; the model sees its head, its tail and `handle: sha256:…`, and reads
 * any other range with `artifact.read`. Nothing is lost, unlike truncation.
 *
 * Content addressing makes this replay-safe: the same output always gets the
 * same handle, so the text the model saw is reproducible byte for byte.
 */

export type OffloadOptions = {
  /** Outputs longer than this many characters (code points) are offloaded. */
  maxChars: number;
  /** Redaction before the output reaches disk. Default: `createRedactor()`. */
  redact?: Redactor;
};

const HANDLE = /handle: (sha256:[0-9a-f]{64})/;

/** The blob handle inside an offloaded output, if any. */
export function parseHandle(content: string): BlobRef | undefined {
  return HANDLE.exec(content)?.[1];
}

export function offloadOutput(output: ToolOutput, blobs: BlobStore, opts: OffloadOptions): ToolOutput {
  const cps = Array.from(output.content);
  if (cps.length <= opts.maxChars) return output;
  const content = (opts.redact ?? createRedactor())(output.content);
  const all = Array.from(content);
  const ref = blobs.put(content);
  const headLen = snapToLine(all, Math.floor(opts.maxChars * 0.5));
  const tailStart = all.length - Math.floor(opts.maxChars * 0.3);
  const tailLen = all.length - snapForward(all, tailStart);
  const omitted = all.length - headLen - tailLen;
  const marker =
    `[… ${omitted} characters omitted (${all.length} total). Full output stored, handle: ${ref}\n` +
    ` Read any range with artifact.read {"handle":"${ref}","offset":${headLen}}]`;
  const text = `${all.slice(0, headLen).join("")}\n${marker}\n${all.slice(all.length - tailLen).join("")}`;
  return output.is_error ? { content: text, is_error: true } : { content: text };
}

/** Wrap a tool so outputs above `maxChars` (default: the tool's own result limit) are offloaded inside its call. */
export function withOffload<I>(tool: Tool<I>, blobs: BlobStore, opts: Partial<OffloadOptions> = {}): Tool<I> {
  const o: OffloadOptions = { maxChars: opts.maxChars ?? tool.spec.max_result_chars ?? DEFAULT_MAX_RESULT_CHARS, ...(opts.redact ? { redact: opts.redact } : {}) };
  const wrapped: Tool<I> = { ...tool, run: async (input, ctx) => offloadOutput(await tool.run(input, ctx), blobs, o) };
  if (tool.reconcile) {
    const reconcile = tool.reconcile.bind(tool);
    wrapped.reconcile = async (key) => {
      const out = await reconcile(key);
      return out && offloadOutput(out, blobs, o);
    };
  }
  return wrapped;
}

export const ARTIFACT_READ_DEFAULT = 4000;
export const ARTIFACT_READ_MAX = 16_000;

/** `artifact.read(handle, offset, length)`: a character range of an offloaded output. */
export function artifactReadTool(blobs: BlobStore): Tool<{ handle: string; offset?: number; length?: number }> {
  const example = `sha256:${"0".repeat(64)}`;
  return defineTool<{ handle: string; offset?: number; length?: number }>({
    name: "artifact.read",
    description:
      `Read a range of a stored artifact, such as a tool output that was too large to show in full. ` +
      `Pass the handle printed as "handle: sha256:…", a character offset (default 0) and a length (default ${ARTIFACT_READ_DEFAULT}, at most ${ARTIFACT_READ_MAX}).`,
    input: {
      type: "object",
      properties: {
        handle: { type: "string", description: "The artifact handle, sha256:<64 hex>." },
        offset: { type: "integer", minimum: 0 },
        length: { type: "integer", minimum: 1, maximum: ARTIFACT_READ_MAX },
      },
      required: ["handle"],
      additionalProperties: false,
    },
    examples: [{ handle: example }, { handle: example, offset: 8000, length: 4000 }],
    effect: "pure",
    maxResultChars: ARTIFACT_READ_MAX + 400,
    async run({ handle, offset = 0, length = ARTIFACT_READ_DEFAULT }) {
      const ref = handle.trim().replace(/^handle:\s*/, "");
      if (!isBlobRef(ref)) throw new ToolError(`${JSON.stringify(handle)} is not an artifact handle.`, 'Copy the handle exactly as printed after "handle: sha256:…" (sha256: followed by 64 hex characters).');
      const text = blobs.getText(ref);
      if (text === undefined) throw new ToolError(`No artifact is stored under ${ref}.`, "Use a handle from an earlier tool output in this run; handles are not shared across workspaces.");
      const all = Array.from(text);
      const start = Math.max(0, Math.floor(offset));
      if (start >= all.length && all.length > 0) {
        throw new ToolError(`offset ${start} is past the end of ${ref} (${all.length} characters).`, `Use an offset below ${all.length}.`);
      }
      const end = Math.min(all.length, start + Math.min(Math.max(1, Math.floor(length)), ARTIFACT_READ_MAX));
      const more = end < all.length ? `\n[more: call artifact.read with {"handle":"${ref}","offset":${end}}]` : "";
      return `[artifact ${ref} chars ${start}-${end} of ${all.length}]\n${all.slice(start, end).join("")}${more}`;
    },
  });
}

/** Cut at the last newline in the final fifth of the window, so the head ends on a whole line. */
function snapToLine(cps: string[], n: number): number {
  for (let i = n; i > n * 0.8; i--) if (cps[i - 1] === "\n") return i;
  return n;
}

/** Start the tail just after a newline in the first fifth of its window, so it begins on a whole line. */
function snapForward(cps: string[], start: number): number {
  const span = Math.floor((cps.length - start) * 0.2);
  for (let i = start; i < start + span; i++) if (cps[i] === "\n") return i + 1;
  return start;
}

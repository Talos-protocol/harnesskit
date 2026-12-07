import type { Effect, ToolSpec } from "../core/types.ts";
import { Crash } from "../durable/context.ts";
import { createRedactor, identityRedactor, type Redactor } from "../runtime/redact.ts";
import { toolSpec, type Tool, type ToolContext, type ToolOutput } from "../runtime/tool.ts";

/**
 * `defineTool` (design doc 16 §3.3): the tool-design rules built in, so every
 * tool the platform ships follows them without each author remembering.
 *
 * - Names are `namespace.resource_action` (`repro.run`, `web.page_fetch`).
 * - 1–5 `examples` are validated against the schema and rendered into the description.
 * - The `effect` class sets `spec.effect` and consistent annotations.
 * - `responseFormat` adds an optional `response_format: "concise" | "detailed"` input.
 * - Failures come back as `is_error` outputs that say what to do next (`Fix: …`).
 * - Every output, error and reconciled result is redacted.
 *
 * The result is the plain runtime `Tool`, so the loop runs it unchanged.
 */

export type JsonSchema = Record<string, unknown>;
export type ResponseFormat = "concise" | "detailed";

export type DefineToolInit<I> = {
  name: string;
  description: string;
  input: JsonSchema;
  /** 1–5 representative inputs; rendered into the description and used in error fixes. */
  examples?: I[];
  effect: Effect;
  /** Adds `response_format: "concise" | "detailed"` (default "concise") to the input. */
  responseFormat?: boolean;
  /** Override the annotations derived from `effect` (e.g. `destructive: true`). */
  annotations?: Partial<ToolSpec["annotations"]>;
  permission?: ToolSpec["permission"];
  timeoutMs?: number;
  maxResultChars?: number;
  terminal?: boolean;
  /** Redactor applied to every output. Default: `createRedactor()` at definition time. `false` disables it. */
  redact?: Redactor | false;
  run(input: I & { response_format?: ResponseFormat }, ctx: ToolContext): Promise<ToolOutput | string>;
  reconcile?(key: string): Promise<ToolOutput | undefined>;
};

/** An expected failure with the action that fixes it. Thrown from `run`, it becomes an `is_error` output. */
export class ToolError extends Error {
  readonly fix: string;
  constructor(message: string, fix: string) {
    super(message);
    this.name = "ToolError";
    this.fix = fix;
  }
}

/** Build an `is_error` output that names the fix. */
export function fail(message: string, fix: string): ToolOutput {
  return { content: `Error: ${message}\nFix: ${fix}`, is_error: true };
}

const SEGMENT = "[a-z][a-z0-9]*";
const NAME = new RegExp(`^${SEGMENT}(?:_[a-z0-9]+)+$`);
export const MAX_TOOL_NAME = 64;

/**
 * Throws unless `name` is `namespace_resource_action` in lower snake case, at most 64 characters.
 * Underscores, not dots: Anthropic and OpenAI accept only [a-zA-Z0-9_-] in tool names, and MCP
 * tool names travel the same wire. The first segment is the namespace.
 */
export function validateToolName(name: string): void {
  if (NAME.test(name) && name.length <= MAX_TOOL_NAME) return;
  throw new Error(
    `invalid tool name ${JSON.stringify(name)}: names are namespace_resource_action in lower snake case, at most ${MAX_TOOL_NAME} characters ` +
      `(e.g. "repro_run", "web_page_fetch"). Rename it.`,
  );
}

const EFFECT_ANNOTATIONS: Record<Effect, Pick<ToolSpec["annotations"], "read_only" | "idempotent" | "open_world">> = {
  pure: { read_only: true, idempotent: true, open_world: false },
  sandbox: { read_only: false, idempotent: false, open_world: false },
  idempotent_external: { read_only: false, idempotent: true, open_world: true },
  external: { read_only: false, idempotent: false, open_world: true },
};

export function defineTool<I = Record<string, unknown>>(init: DefineToolInit<I>): Tool<I> {
  validateToolName(init.name);
  if (init.examples !== undefined && (init.examples.length < 1 || init.examples.length > 5)) {
    throw new Error(`tool ${init.name}: give 1–5 examples (got ${init.examples.length})`);
  }
  const schema = init.responseFormat ? withResponseFormat(init.input) : init.input;
  init.examples?.forEach((ex, i) => {
    const problem = inputProblem(schema, ex);
    if (problem) throw new Error(`tool ${init.name}: example ${i + 1} is invalid: ${problem}`);
  });

  const description = init.examples?.length
    ? `${init.description}\n\nExamples:\n${init.examples.map((ex) => `- ${JSON.stringify(ex)}`).join("\n")}`
    : init.description;
  const spec = toolSpec({
    name: init.name,
    description,
    input_schema: schema,
    effect: init.effect,
    annotations: { ...EFFECT_ANNOTATIONS[init.effect], ...init.annotations },
    ...(init.permission ? { permission: init.permission } : {}),
    ...(init.timeoutMs !== undefined ? { timeout_ms: init.timeoutMs } : {}),
    ...(init.maxResultChars !== undefined ? { max_result_chars: init.maxResultChars } : {}),
  });
  const redact = init.redact === false ? identityRedactor : (init.redact ?? createRedactor());
  const example = init.examples?.[0];
  const genericFix = example !== undefined
    ? `Check the input against ${init.name}'s schema; a valid call looks like ${JSON.stringify(example)}.`
    : `Check the input against ${init.name}'s schema and retry with corrected arguments.`;
  const clean = (out: ToolOutput): ToolOutput => (out.is_error ? { content: redact(out.content), is_error: true } : { content: redact(out.content) });

  const tool: Tool<I> = {
    spec,
    async run(input, ctx) {
      const problem = inputProblem(schema, input);
      if (problem) return clean(fail(`Invalid input: ${problem}.`, genericFix));
      const args = (init.responseFormat ? { response_format: "concise", ...(input as object) } : input) as I & { response_format?: ResponseFormat };
      try {
        const out = await init.run(args, ctx);
        return clean(typeof out === "string" ? { content: out } : out);
      } catch (err) {
        if (err instanceof Crash) throw err; // process death is not a tool error
        if (err instanceof ToolError) return clean(fail(err.message, err.fix));
        return clean(fail(err instanceof Error ? err.message : String(err), genericFix));
      }
    },
  };
  if (init.terminal) tool.terminal = true;
  if (init.reconcile) {
    const reconcile = init.reconcile;
    tool.reconcile = async (key) => {
      const out = await reconcile(key);
      return out && clean(out);
    };
  }
  return tool;
}

function withResponseFormat(schema: JsonSchema): JsonSchema {
  const props = (schema["properties"] as Record<string, unknown> | undefined) ?? {};
  return {
    ...schema,
    properties: {
      ...props,
      response_format: {
        type: "string",
        enum: ["concise", "detailed"],
        description: 'How much detail to return. "concise" (default) saves context; ask for "detailed" only when you need IDs or full records.',
      },
    },
  };
}

/**
 * A shallow check of an input against an object schema: required fields and the
 * primitive types of declared properties. Returns the first problem, or undefined.
 */
export function inputProblem(schema: JsonSchema, input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return "the input must be a JSON object";
  const obj = input as Record<string, unknown>;
  const required = Array.isArray(schema["required"]) ? (schema["required"] as string[]) : [];
  for (const k of required) if (!(k in obj) || obj[k] === undefined) return `missing required field "${k}"`;
  const props = (schema["properties"] as Record<string, Record<string, unknown>> | undefined) ?? {};
  for (const [k, v] of Object.entries(obj)) {
    const prop = props[k];
    if (!prop || v === undefined) continue;
    const want = prop["type"];
    if (typeof want === "string" && !hasType(v, want)) return `field "${k}" must be ${want === "integer" || want === "array" || want === "object" ? "an" : "a"} ${want}`;
    const allowed = prop["enum"];
    if (Array.isArray(allowed) && !allowed.includes(v)) return `field "${k}" must be one of ${allowed.map((a) => JSON.stringify(a)).join(", ")}`;
  }
  return undefined;
}

function hasType(v: unknown, type: string): boolean {
  switch (type) {
    case "string": return typeof v === "string";
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "integer": return Number.isInteger(v);
    case "boolean": return typeof v === "boolean";
    case "array": return Array.isArray(v);
    case "object": return typeof v === "object" && v !== null && !Array.isArray(v);
    case "null": return v === null;
    default: return true;
  }
}

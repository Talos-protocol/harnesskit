import { hash } from "../core/jcs.ts";
import type { ModelAdapter, StepRequest, StepResult, ToolSpec } from "../core/types.ts";

/**
 * Model stand-ins for sanity runs (design doc 06: graders must be validated
 * before any model number is trusted). Usage is reported as zero so scripted
 * runs never produce token or cost figures.
 */

export const ORACLE_MODEL = "scripted:oracle";
export const NULL_MODEL = "scripted:null";

const ZERO = { input_tokens: 0, output_tokens: 0 };

/** A scripted tool call. The id is derived from the call itself so re-built scripts replay identically. */
export function call(name: string, input: unknown, model = ORACLE_MODEL): StepResult {
  const id = `call_${hash({ name, input }).slice(0, 12)}`;
  return { message: { role: "assistant", parts: [{ type: "tool_call", id, name, input }] }, stop: "tool_use", usage: { ...ZERO }, model };
}

export function say(text: string, model = ORACLE_MODEL): StepResult {
  return { message: { role: "assistant", parts: [{ type: "text", text }] }, stop: "end_turn", usage: { ...ZERO }, model };
}

/** The smallest value that satisfies a JSON schema: empty strings and arrays, zero, false, first enum member, null when allowed. */
export function minimalFromSchema(schema: Record<string, unknown> | undefined): unknown {
  if (!schema) return null;
  if (Array.isArray(schema["enum"])) return (schema["enum"] as unknown[])[0];
  const t = schema["type"];
  const types = Array.isArray(t) ? (t as string[]) : t ? [t as string] : [];
  if (types.includes("null")) return null;
  switch (types[0]) {
    case "string":
      return "";
    case "number":
    case "integer":
      return 0;
    case "boolean":
      return false;
    case "array":
      return [];
    case "object":
    default: {
      const props = (schema["properties"] ?? {}) as Record<string, Record<string, unknown>>;
      const required = Array.isArray(schema["required"]) ? (schema["required"] as string[]) : [];
      return Object.fromEntries(required.map((k) => [k, minimalFromSchema(props[k])]));
    }
  }
}

/**
 * The null model: submits immediately with the emptiest schema-valid output,
 * or says nothing when no submit tool is offered. A grader that scores this
 * above ~0% is broken.
 */
export class NullAdapter implements ModelAdapter {
  readonly provider = "scripted";
  async step(req: StepRequest): Promise<StepResult> {
    const submit = req.tools.find((t: ToolSpec) => t.name.startsWith("submit_"));
    const already = req.messages.some((m) => m.role === "assistant");
    if (!submit || already) return say("", NULL_MODEL);
    return call(submit.name, minimalFromSchema(submit.input_schema), NULL_MODEL);
  }
}

/** First user message text of a request (phase input), used by oracles to route. */
export function firstUserText(req: StepRequest): string {
  const m = req.messages.find((x) => x.role === "user");
  return m ? m.parts.map((p) => (p.type === "text" ? p.text : "")).join("") : "";
}

export function phaseOf(req: StepRequest): string {
  return /^\[phase:([\w.-]+)\]/.exec(req.system)?.[1] ?? "main";
}

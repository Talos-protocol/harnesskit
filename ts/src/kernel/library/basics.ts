import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalize } from "../../core/jcs.ts";
import type { ModelRef } from "../../core/types.ts";
import type { DurableContext } from "../../durable/context.ts";
import { toolSpec, type Tool } from "../../runtime/tool.ts";

/** Primitives every recipe and the session share: profiles, PhaseFailed, the submit tool, the case file. */

export type Profile = "fast" | "standard" | "elite";
export type Mode = "interactive" | "autonomous";

export type Models = { main: ModelRef; worker?: ModelRef; reviewer?: ModelRef };

/** A terminal failure of a phase: the run ends as failed with `<phase>: <message>`. */
export class PhaseFailed extends Error {
  readonly phase: string;
  constructor(phase: string, message: string) {
    super(`${phase}: ${message}`);
    this.name = "PhaseFailed";
    this.phase = phase;
  }
}

/** A terminal tool the model calls to hand back a phase's structured output. */
export function submitTool(name: string, description: string, schema: Record<string, unknown>, validate?: (input: any) => string | null): Tool {
  return {
    spec: toolSpec({ name, description, input_schema: { type: "object", additionalProperties: false, ...schema } }),
    terminal: true,
    async run(input) {
      const problem = validate?.(input);
      if (problem) return { content: `Not accepted: ${problem}`, is_error: true };
      return { content: "Accepted." };
    },
  };
}

/**
 * Case file: externalized structured state (08 E8). Every update is a journal
 * event, so the case file can always be rebuilt from the trajectory.
 */
export class CaseFile<T extends Record<string, unknown>> {
  readonly data: T;
  private readonly ctx: DurableContext;
  private readonly path: string;

  constructor(ctx: DurableContext, path: string, initial: T) {
    this.ctx = ctx;
    this.path = path;
    this.data = initial;
  }

  set<K extends keyof T & string>(field: K, value: T[K]): void {
    this.data[field] = value;
    this.ctx.emit("case.updated", { field, value: value as unknown });
    this.flush();
  }

  flush(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify(JSON.parse(canonicalize(this.data)), null, 2) + "\n");
  }
}

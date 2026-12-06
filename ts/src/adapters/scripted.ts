import type { ModelAdapter, StepRequest, StepResult } from "../core/types.ts";

/**
 * Returns pre-written StepResults in order. Used by conformance cases and
 * harness tests, where the model's behaviour is part of the fixture.
 * A function entry can inspect the request (e.g. to echo a computed value).
 */
export type ScriptEntry = StepResult | ((req: StepRequest) => StepResult);

export class ScriptedAdapter implements ModelAdapter {
  readonly provider = "scripted";
  private i = 0;
  readonly requests: StepRequest[] = [];

  private readonly script: ScriptEntry[];
  constructor(script: ScriptEntry[]) {
    this.script = script;
  }

  async step(req: StepRequest): Promise<StepResult> {
    this.requests.push(structuredClone(req));
    const entry = this.script[this.i++];
    if (entry === undefined) throw new Error(`ScriptedAdapter: script exhausted after ${this.i - 1} steps`);
    return structuredClone(typeof entry === "function" ? entry(req) : entry);
  }

  get calls(): number {
    return this.i;
  }
}

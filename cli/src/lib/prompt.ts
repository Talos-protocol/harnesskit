import { createInterface } from "node:readline/promises";
import type { Ui } from "./output.ts";

/**
 * Minimal prompts over node:readline. When the session is not interactive
 * (no TTY, CI, --json) or --yes was passed, every prompt returns its default.
 */
export class Prompter {
  private readonly ui: Ui;
  private readonly enabled: boolean;

  constructor(ui: Ui, yes: boolean) {
    this.ui = ui;
    this.enabled = ui.opts.interactive && !yes;
  }

  get interactive(): boolean {
    return this.enabled;
  }

  async text(question: string, def: string, hint?: string): Promise<string> {
    if (!this.enabled) return def;
    const c = this.ui.c;
    const answer = await this.ask(`${c.cyan("?")} ${c.bold(question)}${hint ? ` ${c.dim(hint)}` : ""} ${c.dim(`› ${def || "(none)"}`)} `);
    return answer.trim() === "" ? def : answer.trim();
  }

  async confirm(question: string, def: boolean): Promise<boolean> {
    if (!this.enabled) return def;
    const c = this.ui.c;
    for (;;) {
      const a = (await this.ask(`${c.cyan("?")} ${c.bold(question)} ${c.dim(def ? "(Y/n)" : "(y/N)")} `)).trim().toLowerCase();
      if (a === "") return def;
      if (a === "y" || a === "yes") return true;
      if (a === "n" || a === "no") return false;
    }
  }

  private async ask(q: string): Promise<string> {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(q);
    } finally {
      rl.close();
    }
  }
}

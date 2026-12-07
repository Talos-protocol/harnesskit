/** Exit codes. 75/76 match the harness runtime (ts/src/cli.ts): EX_TEMPFAIL for a crash, 76 for a suspension. */
export const EXIT = {
  OK: 0,
  FAILURE: 1,
  USAGE: 2,
  CRASHED: 75,
  SUSPENDED: 76,
  INTERRUPTED: 130,
} as const;

export const EXIT_CODES: { code: number; meaning: string }[] = [
  { code: EXIT.OK, meaning: "Success." },
  { code: EXIT.FAILURE, meaning: "The command failed (a run failed, a check failed, a repro diverged, a file was missing)." },
  { code: EXIT.USAGE, meaning: "Usage error: unknown command or flag, missing argument, invalid value." },
  { code: EXIT.CRASHED, meaning: "A harness run crashed; its journal is intact. Resume with `harnesskit runs resume <id>`." },
  { code: EXIT.SUSPENDED, meaning: "A harness run suspended on an external side effect with an unknown outcome; a human must confirm it." },
  { code: EXIT.INTERRUPTED, meaning: "Interrupted (Ctrl-C). Runs remain resumable." },
];

/** An expected failure: printed as a message plus a hint, never as a stack trace (unless --debug). */
export class CliError extends Error {
  readonly hint: string | undefined;
  readonly exitCode: number;
  readonly code: string;

  constructor(message: string, opts: { hint?: string; exitCode?: number; code?: string } = {}) {
    super(message);
    this.name = "CliError";
    this.hint = opts.hint;
    this.exitCode = opts.exitCode ?? EXIT.FAILURE;
    this.code = opts.code ?? "failure";
  }
}

export function usageError(message: string, hint?: string): CliError {
  return new CliError(message, { exitCode: EXIT.USAGE, code: "usage", ...(hint ? { hint } : {}) });
}

/** Damerau-free Levenshtein distance, for "did you mean" suggestions. */
export function distance(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]!;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length]!;
}

export function suggest(input: string, candidates: string[]): string | undefined {
  let best: { c: string; d: number } | undefined;
  for (const c of candidates) {
    const d = c.startsWith(input) || input.startsWith(c) ? 1 : distance(input, c);
    if (!best || d < best.d) best = { c, d };
  }
  return best && best.d <= Math.max(2, Math.floor(input.length / 3)) ? best.c : undefined;
}

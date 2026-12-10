/**
 * Host subagents for smaller-model phases (Claude Code and Antigravity).
 *
 * Recipes mark some phases with a driver role other than "main": research's
 * per-sub-question researcher and triage's investigation run as "worker",
 * coding's review as "reviewer". The embedded driver runs those phases on the
 * role's model. In host mode the host's own model runs every phase unless the
 * host can hand one to a cheaper model. `harnesskit init` therefore writes one
 * subagent per role, and the server tells the host to delegate each such phase
 * to it (views.ts, `delegate`):
 *
 *   Claude Code   .claude/agents/harnesskit-<role>.md   model: a Claude model id or alias
 *   Antigravity   .agents/agents/harnesskit-<role>.md   model: a tier (flash | pro | inherit)
 *
 * The subagent inherits every tool, the HarnessKit MCP tools included, so it
 * reads the phase with hk_status, works it through hk_call_tool and submits it
 * with hk_submit. The server runs the same gates whichever model submits.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const DELEGATE_ROLES = ["worker", "reviewer"] as const;
export type DelegateRole = (typeof DELEGATE_ROLES)[number];

/** Hosts whose subagents can take a model: the ones `init` writes delegates for. */
export const DELEGATE_HOSTS = ["claude-code", "antigravity"] as const;
export type DelegateHost = (typeof DELEGATE_HOSTS)[number];

/** Model refs per role, as in harnesskit.json ("anthropic:claude-haiku-5-5"), Claude Code aliases ("haiku") or Antigravity tiers ("flash"). */
export type DelegateModels = Partial<Record<DelegateRole, string>>;

export const delegateName = (role: DelegateRole): string => `harnesskit-${role}`;
export const delegatePath = (role: DelegateRole, host: DelegateHost = "claude-code"): string =>
  host === "antigravity" ? `.agents/agents/${delegateName(role)}.md` : `.claude/agents/${delegateName(role)}.md`;

const ALIASES = new Set(["haiku", "sonnet", "opus", "inherit"]);

/** The model id Claude Code takes, or null when the ref is not a Claude model (Claude Code subagents run Claude only). */
export function claudeModel(ref: string): string | null {
  const m = ref.trim();
  if (ALIASES.has(m)) return m;
  const bare = m.startsWith("anthropic:") ? m.slice("anthropic:".length) : m.includes(":") ? null : m;
  return bare && /^claude-[a-z0-9.-]+$/.test(bare) ? bare : null;
}

/**
 * The Antigravity subagent tier for a ref, or null. Antigravity subagents take a tier relative to the
 * session, not a model id: "flash" (the small model; measured 2026-12-10: Gemini 4 Hydrogen), "pro"
 * or "inherit". Small-model refs (flash, lite, haiku, hydrogen) map to "flash"; the explicit tiers
 * pass through; anything else has no smaller tier and gets no subagent.
 */
export function antigravityTier(ref: string): "flash" | "pro" | "inherit" | null {
  const m = ref.trim().toLowerCase();
  if (m === "flash" || m === "pro" || m === "inherit") return m;
  return /flash|lite|haiku|hydrogen/.test(m) ? "flash" : null;
}

/** The model value a host's subagent file takes for `ref`, or null when the host cannot run it. */
export function hostModel(ref: string, host: DelegateHost): string | null {
  return host === "antigravity" ? antigravityTier(ref) : claudeModel(ref);
}

const PURPOSE: Record<DelegateRole, string> = {
  worker: "reading, searching and gathering evidence for one sub-task",
  reviewer: "reviewing another agent's work against the phase's criteria",
};

/** The subagent file for one role (the same Markdown-with-frontmatter shape on both hosts). */
export function delegateFile(role: DelegateRole, model: string): string {
  const name = delegateName(role);
  return [
    "---",
    `name: ${name}`,
    `description: HarnessKit ${role} on a smaller model, for ${PURPOSE[role]}. Use it only when hk_status names ${name} as the delegate for the current phase.`,
    `model: ${model}`,
    "---",
    "",
    `You work one phase of a HarnessKit run for the agent that called you. Its prompt names the run and the phase.`,
    "",
    `1. Call hk_status with the run_id and detail "full". It gives the phase's instructions, brief, tools and submission schema. Ignore its advice to delegate: you are the ${name} it names, so you work the phase yourself.`,
    "2. Do the phase's work with its tools (through hk_call_tool) and your own read-only tools. Stay within the phase's instructions.",
    "3. Call hk_submit with the payload. If a gate fails, fix what the feedback reports and submit again with a new request_id.",
    "4. Stop when the phase is accepted or the run has moved past it. Do not open, finish or restart runs, and do not work on later phases.",
    "",
    "Reply with a short summary: what you submitted and each gate's result.",
    "",
  ].join("\n");
}

/** The marker that makes a file ours, for updates and removal. */
export function isDelegateFile(text: string, role: DelegateRole): boolean {
  return text.startsWith("---\n") && text.includes(`\nname: ${delegateName(role)}\n`);
}

/** HarnessKit's default worker and reviewer models (serve/config.ts DEFAULT_MODELS). */
export const DEFAULT_DELEGATES: Required<DelegateModels> = { worker: "anthropic:claude-haiku-5-5", reviewer: "anthropic:claude-sonnet-5-5" };

/** The worker and reviewer models `<root>/harnesskit.json` names, else the defaults. An unreadable file gives the defaults. */
export function configuredDelegates(root: string): DelegateModels {
  const out: DelegateModels = { ...DEFAULT_DELEGATES };
  const path = join(root, "harnesskit.json");
  if (!existsSync(path)) return out;
  try {
    const models = (JSON.parse(readFileSync(path, "utf8")) as { models?: Record<string, unknown> }).models ?? {};
    for (const role of DELEGATE_ROLES) if (typeof models[role] === "string" && models[role]) out[role] = models[role] as string;
  } catch {
    // An invalid harnesskit.json is reported by the server; the subagents keep the defaults.
  }
  return out;
}

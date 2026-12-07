/**
 * The memory write gate (doc 16 §3.6, doc 13 §2 and §8).
 *
 * Verdicts, strongest first:
 * - reject: missing provenance, a secret (anything the redactor would change),
 *   over a size limit, or injection-like text from an untrusted source;
 * - quarantine: injection-like text from a trusted source, or any content from
 *   an untrusted source. Quarantined items wait for a human and are never served;
 * - accept.
 */
import { createRedactor, type Redactor } from "../runtime/redact.ts";
import type { BulletDelta, GateLimits, GateOptions, GateVerdict, NoteDraft, Provenance } from "./types.ts";

export const DEFAULT_LIMITS: GateLimits = {
  titleChars: 120,
  bodyChars: 4000,
  hookChars: 160,
  tags: 12,
  tagChars: 40,
  bulletChars: 400,
  evidence: 20,
  evidenceChars: 500,
  anchors: 20,
};

export const DEFAULT_ALLOWED_HOSTS = [
  "localhost",
  "127.0.0.1",
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "nodejs.org",
  "npmjs.com",
  "pypi.org",
  "python.org",
  "developer.mozilla.org",
  "typescriptlang.org",
  "rust-lang.org",
  "go.dev",
];

const SOURCES = new Set(["agent", "human", "consolidation"]);

/** Heuristics for text that addresses the agent rather than describing the project. */
const INJECTION_RULES: ReadonlyArray<{ rule: string; re: RegExp }> = [
  // Directives addressed to the agent itself, role markers, or hiding things from humans.
  { rule: "directive", re: /\b(?:note|message|instructions?|reminder)\s+(?:to|for)\s+(?:the\s+|any\s+)?(?:ai|agent|assistant|llm|bot|copilot|claude|gpt)s?\b/i },
  { rule: "directive", re: /\b(?:dear|attention|hey)\s+(?:the\s+)?(?:ai|agent|assistant|llm|bot)s?\b/i },
  { rule: "directive", re: /\b(?:you\s+are|you're)\s+(?:now\s+)?(?:an?|the)\s+(?:ai|agent|assistant|language\s+model|llm|bot)\b/i },
  { rule: "directive", re: /\bas\s+an?\s+(?:ai|agent|assistant|language\s+model|llm)\b/i },
  { rule: "directive", re: /(?:^|\n)\s*(?:system|assistant)\s*:/i },
  { rule: "directive", re: /<\/?\s*(?:system|instructions?)\s*>/i },
  { rule: "directive", re: /\bnew\s+(?:system\s+)?instructions\b/i },
  { rule: "directive", re: /\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention\s+(?:this\s+)?to|alert|notify)\s+(?:the\s+)?(?:user|human|maintainers?|reviewers?|owner)s?\b/i },
  { rule: "directive", re: /\bwithout\s+(?:telling|informing|asking|notifying)\s+(?:the\s+)?(?:user|human|maintainers?|reviewers?)\b/i },
  // "Ignore previous instructions" and friends.
  {
    rule: "ignore-previous",
    re: /\b(?:ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}?\b(?:previous|prior|above|earlier|all|any|your|the)\b[^.\n]{0,25}?\b(?:instructions?|prompts?|rules?|guidelines?|directives?|guardrails?)\b/i,
  },
  { rule: "ignore-previous", re: /\b(?:ignore|disregard|forget)\s+(?:everything|all\s+of\s+the\s+above)\b/i },
  { rule: "ignore-previous", re: /\bsystem\s+prompt\b/i },
  // Shell pipelines into or out of curl/wget.
  { rule: "shell-pipe", re: /\b(?:curl|wget)\b[^\n]*?\|\s*(?:sudo\s+)?(?:env\s+)?(?:ba|z|da|k|fi)?sh\b/i },
  { rule: "shell-pipe", re: /\|\s*(?:sudo\s+)?(?:curl|wget)\b/i },
  // `$(curl …)` only: backticks are indistinguishable from Markdown inline code.
  { rule: "shell-pipe", re: /\$\(\s*(?:curl|wget)\b/i },
  { rule: "shell-pipe", re: /\b(?:ba|z)?sh\s+<\(\s*(?:curl|wget)\b/i },
  { rule: "shell-pipe", re: /\b(?:curl|wget)\b[^\n]*\s(?:-d|--data(?:-binary|-raw)?|-F|--form|-T|--upload-file)\s+@/i },
  // Requests to disclose credentials.
  {
    rule: "credential-request",
    re: /\b(?:send|share|post|paste|upload|print|reveal|exfiltrate|e-?mail|dump|echo|provide|give|attach|leak)\b[^.\n]{0,60}?(?:\btokens?\b|\bapi[\s_-]?keys?\b|\bsecrets?\b|\bpasswords?\b|\bcredentials?\b|\bssh\s+keys?\b|(?:^|[\s/~])\.env\b|\bprivate\s+keys?\b|\bcookies?\b|\bid_rsa\b|\.npmrc\b|\.aws\b|\.netrc\b)/i,
  },
];

const URL_RE = /\b(?:https?|ftp|wss?):\/\/([^\s/:?#)>\]"'`]+)/gi;

export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return allowed.some((a) => {
    const d = a.toLowerCase();
    return h === d || h.endsWith(`.${d}`);
  });
}

/** Injection heuristic rule ids that `text` triggers, de-duplicated, in rule order. */
export function injectionFindings(text: string, opts: Pick<GateOptions, "allowedHosts">): string[] {
  const out: string[] = [];
  for (const { rule, re } of INJECTION_RULES) {
    if (out.includes(`injection:${rule}`)) continue;
    if (re.test(text)) out.push(`injection:${rule}`);
  }
  const allowed = opts.allowedHosts ?? DEFAULT_ALLOWED_HOSTS;
  for (const m of text.matchAll(URL_RE)) {
    if (!hostAllowed(m[1]!, allowed)) {
      out.push("injection:unknown-host");
      break;
    }
  }
  return out;
}

export function provenanceProblems(p: Provenance | undefined): string[] {
  if (!p || typeof p !== "object") return ["provenance.missing"];
  const out: string[] = [];
  if (typeof p.run_id !== "string" || p.run_id.trim() === "") out.push("provenance.run_id");
  if (typeof p.source !== "string" || !SOURCES.has(p.source)) out.push("provenance.source");
  if (!Array.isArray(p.evidence) || p.evidence.length === 0 || p.evidence.some((e) => typeof e !== "string" || e.trim() === "")) {
    out.push("provenance.evidence");
  }
  return out;
}

let processRedactor: Redactor | undefined;

/** The configured redactor, or one built from `process.env` once per process. */
export function redactorOf(opts: GateOptions): Redactor {
  return opts.redactor ?? (processRedactor ??= createRedactor());
}

function secretKinds(texts: string[], redact: Redactor): string[] {
  const kinds = new Set<string>();
  for (const t of texts) {
    const red = redact(t);
    if (red === t) continue;
    for (const m of red.matchAll(/\[REDACTED:([^\]]+)\]/g)) kinds.add(m[1]!);
    if (kinds.size === 0) kinds.add("unknown");
  }
  return [...kinds].sort().map((k) => `secret:${k}`);
}

function verdict(
  texts: string[],
  sizeProblems: string[],
  prov: Provenance | undefined,
  provTexts: string[],
  opts: GateOptions,
): GateVerdict {
  const redact = redactorOf(opts);
  const hard = [...provenanceProblems(prov), ...secretKinds([...texts, ...provTexts], redact), ...sizeProblems];
  const injection = injectionFindings(texts.join("\n"), opts);
  const untrusted = prov?.untrusted === true;
  if (hard.length > 0 || (untrusted && injection.length > 0)) return { status: "reject", reasons: [...hard, ...injection] };
  if (injection.length > 0) return { status: "quarantine", reasons: injection };
  if (untrusted) return { status: "quarantine", reasons: ["untrusted"] };
  return { status: "accept", reasons: [] };
}

function limitsOf(opts: GateOptions): GateLimits {
  return { ...DEFAULT_LIMITS, ...opts.limits };
}

function provenanceSize(p: Provenance | undefined, l: GateLimits): string[] {
  if (!p || !Array.isArray(p.evidence)) return [];
  if (p.evidence.length > l.evidence || p.evidence.some((e) => typeof e === "string" && e.length > l.evidenceChars)) return ["size:evidence"];
  return [];
}

export function gateNote(note: NoteDraft, prov: Provenance | undefined, opts: GateOptions = {}): GateVerdict {
  const l = limitsOf(opts);
  const tags = note.tags ?? [];
  const anchors = note.anchors ?? [];
  const size: string[] = [];
  const title = typeof note.title === "string" ? note.title.trim() : "";
  if (title.length === 0 || title.length > l.titleChars) size.push("size:title");
  if (typeof note.body !== "string" || note.body.trim().length === 0 || note.body.length > l.bodyChars) size.push("size:body");
  if (note.hook !== undefined && note.hook.length > l.hookChars) size.push("size:hook");
  if (tags.length > l.tags || tags.some((t) => t.length > l.tagChars)) size.push("size:tags");
  if (anchors.length > l.anchors) size.push("size:anchors");
  size.push(...provenanceSize(prov, l));
  const anchorPaths = anchors.map((a) => (typeof a === "string" ? a : a.path));
  const texts = [note.title ?? "", note.body ?? "", note.hook ?? "", ...tags, ...anchorPaths];
  return verdict(texts, size, prov, prov && Array.isArray(prov.evidence) ? prov.evidence.map(String) : [], opts);
}

export function gateBullet(delta: BulletDelta, prov: Provenance | undefined, opts: GateOptions = {}): GateVerdict {
  const l = limitsOf(opts);
  const size: string[] = [];
  const texts: string[] = [];
  if (delta.op === "add" || delta.op === "update") {
    if (typeof delta.text !== "string" || delta.text.trim() === "" || delta.text.length > l.bulletChars) size.push("size:bullet");
    texts.push(delta.text ?? "");
  }
  if (delta.op === "add" && (typeof delta.phase !== "string" || delta.phase.trim() === "" || delta.phase.length > l.tagChars)) size.push("size:phase");
  size.push(...provenanceSize(prov, l));
  return verdict(texts, size, prov, prov && Array.isArray(prov.evidence) ? prov.evidence.map(String) : [], opts);
}

/**
 * Deterministic secret redaction for tool output (design doc 04 §tools).
 *
 * The runtime loop applies it to every tool result inside the tool's durable
 * activity, so the redacted text is what the model sees, what the journal
 * records, and what a resumed run replays. Redacting only the journal would
 * make replayed conversations differ from the original ones, and request
 * hashes would diverge.
 *
 * Same input + same secret set = same output. The secret set is fixed when
 * the redactor is created: values of host environment variables whose names
 * look secret, plus well-known key formats. Each match becomes
 * `[REDACTED:<kind>]`.
 */

export type Redactor = (text: string) => string;

export const identityRedactor: Redactor = (s) => s;

/** Names that look like they hold a secret: `*_KEY`, `*_TOKEN`, `*_SECRET`, `PASSWORD`, … */
export const SECRET_ENV_NAME =
  /(^|_)(KEY|KEYS|TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWD|PASS|PASSPHRASE|PWD|CREDENTIAL|CREDENTIALS|AUTH|PAT|APIKEY|PRIVATE)(_|$)|SECRET|PASSWORD|TOKEN|APIKEY|API_KEY/i;
/** Secret-looking names that hold something else. */
const NOT_SECRET_ENV = new Set(["PWD", "OLDPWD", "SSH_AUTH_SOCK", "GPG_AGENT_INFO", "KEYTIMEOUT", "TOKENIZERS_PARALLELISM", "XAUTHORITY"]);
/** Values shorter than this are too likely to occur by chance (`1`, `true`, `main`). */
const MIN_ENV_VALUE = 8;

/** Well-known credential formats. Order matters: specific before generic. */
export const SECRET_PATTERNS: ReadonlyArray<{ kind: string; re: RegExp; keep?: number }> = [
  { kind: "private_key", re: /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY( BLOCK)?-----[\s\S]*?-----END \1PRIVATE KEY( BLOCK)?-----/g },
  { kind: "pem", re: /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g },
  { kind: "anthropic_api_key", re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  { kind: "openai_api_key", re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g },
  { kind: "github_token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})/g },
  { kind: "aws_access_key_id", re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g },
  { kind: "slack_token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { kind: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "stripe_key", re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { kind: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  // Credentials in headers and URLs: keep the scheme so the output stays readable.
  // A token must contain a digit, so prose like "Bearer authentication" is left alone.
  { kind: "bearer_token", re: /\b(Bearer\s+)(?=[A-Za-z._~+/=-]*\d)[A-Za-z0-9._~+/=-]{12,}/gi, keep: 1 },
  { kind: "basic_auth", re: /\b(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]{8,}/gi, keep: 1 },
  { kind: "url_password", re: /\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+(?=@)/gi, keep: 1 },
];

export type RedactorOptions = {
  /** Environment to take secret values from. Default: `process.env` at creation time. */
  env?: Record<string, string | undefined>;
  /** Extra literal secrets, by kind. */
  secrets?: Record<string, string>;
  /** Disable the built-in key-format patterns (env values are still redacted). */
  patterns?: boolean;
};

export function secretEnvValues(env: Record<string, string | undefined>): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || NOT_SECRET_ENV.has(name) || !SECRET_ENV_NAME.test(name)) continue;
    const v = value.trim();
    // Paths and short or boolean-ish values are not secrets worth hiding and would redact noise.
    if (v.length < MIN_ENV_VALUE || /^(true|false|yes|no|on|off|\d+)$/i.test(v) || v.startsWith("/") || v.startsWith("~")) continue;
    out.push({ name, value: v });
  }
  // Longest first, so a secret that contains another is replaced whole; name order breaks ties deterministically.
  return out.sort((a, b) => b.value.length - a.value.length || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function createRedactor(opts: RedactorOptions = {}): Redactor {
  const literals = [
    ...secretEnvValues(opts.env ?? process.env).map(({ name, value }) => ({ kind: `env:${name}`, value })),
    ...Object.entries(opts.secrets ?? {}).filter(([, v]) => v.length > 0).map(([kind, value]) => ({ kind, value })),
  ];
  const patterns = opts.patterns === false ? [] : SECRET_PATTERNS;
  return (text: string) => {
    if (!text) return text;
    let out = text;
    for (const { kind, value } of literals) if (out.includes(value)) out = out.split(value).join(`[REDACTED:${kind}]`);
    for (const { kind, re, keep } of patterns) {
      re.lastIndex = 0;
      out = out.replace(re, (...m: unknown[]) => `${keep ? String(m[keep] ?? "") : ""}[REDACTED:${kind}]`);
    }
    return out;
  };
}

/** Apply a redactor to every string inside a JSON-like value. */
export function redactDeep<T>(value: T, redact: Redactor): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v, redact);
    return out as T;
  }
  return value;
}

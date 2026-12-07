import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { hash } from "../core/jcs.ts";
import { Crash } from "../durable/context.ts";
import { ContainerSandbox, LocalSandbox, type Sandbox } from "../sandbox/sandbox.ts";

/**
 * Environment detection (design doc 11, ADR-015). HarnessKit does not manage
 * environments: the harness runs wherever the user's agent runs. This module
 * only *detects* what that environment provides and fingerprints it, so runs
 * and repro capsules can record it and report drift honestly.
 *
 * The probe is offline (no command it runs may download anything), fast (one
 * shell for every version check, run in parallel, plus a few git calls) and
 * deterministic: the fingerprint holds only stable facts, and `env_hash` is
 * the sha256 of its RFC 8785 canonical JSON.
 */

export const ENV_SCHEMA = "harnesskit.env/1";
export const ENV_FILE = "env.json";

export type DriverName = "local" | "container";

export const RUNTIMES = ["node", "python", "go", "rust", "java"] as const;
export const PACKAGE_MANAGERS = ["npm", "pnpm", "yarn", "bun", "pip", "uv", "poetry", "cargo", "bundler"] as const;

/** Lockfile basenames that are hashed wherever they appear in the project (requirements*.txt matched separately). */
export const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb", "uv.lock", "poetry.lock", "Cargo.lock", "go.sum", "Gemfile.lock"] as const;

export type EnvFingerprint = {
  schema: string;
  platform: { os: string | null; arch: string | null; kernel: string | null };
  /** Versions found on PATH where commands run (null: not found). */
  runtimes: Record<string, string | null>;
  package_managers: Record<string, string | null>;
  /** Project-relative posix path → sha256 of every lockfile present. */
  lockfiles: Record<string, string>;
  /** Toolchain versions the repo declares (`.nvmrc`, `package.json#engines.node`, `.tool-versions#nodejs`, …). */
  declared: Record<string, string>;
  /** Environment definitions the repo already has; HarnessKit can reuse an image from them, never builds one. */
  definitions: {
    devcontainer: { path: string; sha256: string; image: string | null; builds: boolean } | null;
    dockerfile: { path: string; sha256: string } | null;
  };
  git: { commit: string | null; dirty: boolean; diff_sha256: string | null } | null;
  /** What sandboxed commands see (the hermetic env fixes these, so host settings do not leak in). */
  locale: { tz: string | null; lang: string | null; lc_all: string | null };
  sandbox: { driver: DriverName; image: string | null };
};

export type EnvCapabilities = {
  /** A command could be executed in the sandbox. */
  exec: boolean;
  git: { present: boolean; version: string | null };
  /** `.harness/` (or the root, if it does not exist yet) is writable. */
  harness_writable: boolean;
  /** null when not checked. */
  docker: { reachable: boolean; version: string | null } | null;
  /** Derived from the driver: the local sandbox is unrestricted; the container sandbox runs with --network none. */
  network: { enforced: boolean; mode: "unrestricted" | "none" };
};

/** What `env.json` (and a capsule's `env`) holds. Only `fingerprint` feeds `env_hash`. */
export type EnvRecord = {
  env_hash: string;
  fingerprint: EnvFingerprint;
  capabilities: EnvCapabilities;
  probed_at: string;
  duration_ms: number;
};

export type ProbeOptions = {
  /** Probe through this sandbox (its driver decides where version checks run). Default: a LocalSandbox on `root`. */
  sandbox?: Sandbox;
  /** Without a sandbox: which driver to construct. */
  driver?: DriverName;
  /** Container image (required for the container driver without a sandbox; recorded in the fingerprint). */
  image?: string;
  /** Also check whether a Docker daemon is reachable (always checked for the container driver). */
  docker?: boolean;
  /** Per-probe timeout. */
  timeoutMs?: number;
};

/** The canonical environment hash of a fingerprint. */
export function envHash(fp: EnvFingerprint): string {
  return hash(fp);
}

/** Network enforcement follows from the driver name alone (see ts/src/sandbox/sandbox.ts). */
export function networkFor(driver: DriverName): EnvCapabilities["network"] {
  return driver === "container" ? { enforced: true, mode: "none" } : { enforced: false, mode: "unrestricted" };
}

export async function probeEnvironment(root: string, opts: ProbeOptions = {}): Promise<EnvRecord> {
  const t0 = Date.now();
  root = resolve(root);
  const sb = opts.sandbox ?? (opts.driver === "container" ? new ContainerSandbox(root, requireImage(opts.image)) : new LocalSandbox(root));
  const driver: DriverName = sb.driver;
  const image = opts.image ?? (driver === "container" ? sandboxImage(sb) : null);
  const timeoutMs = opts.timeoutMs ?? (driver === "container" ? 20_000 : 10_000);

  const [tools, git, files, docker] = await Promise.all([
    sb.exec(PROBE_SCRIPT, { timeoutMs, env: OFFLINE_ENV }).catch((err: unknown) => {
      if (err instanceof Crash) throw err; // a simulated process death must not be swallowed
      return { exit_code: 127, stdout: "", stderr: "", timed_out: false };
    }),
    gitState(root),
    projectFiles(root),
    opts.docker || driver === "container" ? dockerState() : Promise.resolve(null),
  ]);
  const kv = parseKv(tools.stdout);
  const exec = kv.get("__ok") === "1";

  const runtimes: Record<string, string | null> = {};
  for (const r of RUNTIMES) runtimes[r] = version(kv.get(r));
  const package_managers: Record<string, string | null> = {};
  for (const p of PACKAGE_MANAGERS) package_managers[p] = version(kv.get(p));

  const fingerprint: EnvFingerprint = {
    schema: ENV_SCHEMA,
    platform: driver === "local" ? { os: process.platform, arch: process.arch, kernel: release() } : unamePlatform(kv.get("__uname")),
    runtimes,
    package_managers,
    lockfiles: lockfileHashes(root, files),
    declared: declaredVersions(root),
    definitions: environmentDefinitions(root),
    git,
    locale: { tz: kv.get("__tz") || null, lang: kv.get("__lang") || null, lc_all: kv.get("__lc_all") || null },
    sandbox: { driver, image },
  };
  const capabilities: EnvCapabilities = {
    exec,
    git: { present: kv.has("git") && kv.get("git") !== "", version: version(kv.get("git")) },
    harness_writable: harnessWritable(root),
    docker,
    network: networkFor(driver),
  };
  return { env_hash: envHash(fingerprint), fingerprint, capabilities, probed_at: new Date().toISOString(), duration_ms: Date.now() - t0 };
}

/**
 * Record the environment at run start: write `<runDir>/env.json` and return its
 * hash for `run.started.env_hash`. Replay-safe: a resumed run reuses the hash its
 * journal (or env.json) already recorded, so the replayed `run.started` matches
 * even if the environment drifted in between; a journal from before env
 * fingerprints keeps its `run.started` without the field.
 */
export async function recordRunEnv(runDir: string, where: string | Sandbox): Promise<string | undefined> {
  const started = firstJournalEvent(join(runDir, "journal.jsonl"));
  if (started?.type === "run.started") {
    const h = started.data?.["env_hash"];
    return typeof h === "string" ? h : undefined;
  }
  const path = join(runDir, ENV_FILE);
  const prior = readEnvRecord(path);
  if (prior) return prior.env_hash;
  try {
    const rec = typeof where === "string" ? await probeEnvironment(where) : await probeEnvironment(where.root, { sandbox: where });
    mkdirSync(runDir, { recursive: true });
    writeFileSync(path, `${JSON.stringify(rec, null, 2)}\n`);
    return rec.env_hash;
  } catch (err) {
    if (err instanceof Crash) throw err;
    return undefined; // never fail a run because the environment could not be fingerprinted
  }
}

/** Read an env record (env.json) if present and well-formed. */
export function readEnvRecord(path: string): EnvRecord | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const r = JSON.parse(readFileSync(path, "utf8")) as EnvRecord;
    return typeof r?.env_hash === "string" && r.fingerprint && typeof r.fingerprint === "object" ? r : undefined;
  } catch {
    return undefined;
  }
}

/** Minimal JSONC (comments, trailing commas) reader for devcontainer.json. */
export function parseJsonc(text: string): unknown {
  let out = "";
  let i = 0;
  let inStr = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (inStr) {
      out += ch;
      if (ch === "\\") {
        out += text[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (ch === '"') inStr = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      i++;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

export type Devcontainer = { path: string; image: string | null; builds: boolean };

/** The repo's devcontainer definition, if any. `builds` is true when it builds its image (build / dockerFile / compose). */
export function readDevcontainer(root: string): Devcontainer | null {
  for (const rel of [".devcontainer/devcontainer.json", ".devcontainer.json"]) {
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    let doc: Record<string, unknown> = {};
    try {
      doc = (parseJsonc(readFileSync(abs, "utf8")) as Record<string, unknown>) ?? {};
    } catch {
      doc = {};
    }
    const image = typeof doc["image"] === "string" && doc["image"] ? doc["image"] : null;
    return { path: rel, image, builds: !image && ("build" in doc || "dockerFile" in doc || "dockerfile" in doc || "dockerComposeFile" in doc) };
  }
  return null;
}

// ------------------------------------------------------------------ internals

function requireImage(image: string | undefined): string {
  if (!image) throw new Error("probeEnvironment: the container driver needs an image");
  return image;
}

/** ContainerSandbox keeps its image private; read it without changing sandbox.ts. */
function sandboxImage(sb: Sandbox): string | null {
  const img = (sb as unknown as { image?: unknown }).image;
  return typeof img === "string" ? img : null;
}

/** Keep version checks offline: no corepack, rustup or Go toolchain downloads. */
const OFFLINE_ENV: Record<string, string> = {
  COREPACK_ENABLE_NETWORK: "0",
  COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  COREPACK_ENABLE_STRICT: "0",
  RUSTUP_AUTO_INSTALL: "0",
  GOTOOLCHAIN: "local",
  UV_OFFLINE: "1",
  NO_UPDATE_NOTIFIER: "1",
  npm_config_update_notifier: "false",
};

/**
 * One POSIX shell script for every version check, each in the background so the
 * slowest check bounds the probe. Each line is `key=first line of output` (empty
 * when absent or failing). macOS stubs (/usr/bin/git, python3, java without a
 * JDK or the command line tools) would open an install dialog, so they are skipped.
 */
const PROBE_SCRIPT = String.raw`
os=$(uname -s 2>/dev/null)
stub() { [ "$os" = Darwin ] && [ "$(command -v "$1")" = "/usr/bin/$1" ] && ! xcode-select -p >/dev/null 2>&1; }
v() { k=$1; shift; if command -v "$1" >/dev/null 2>&1 && ! stub "$1"; then if o=$("$@" 2>&1 </dev/null); then echo "$k=$(printf '%s\n' "$o" | head -n 1)"; else echo "$k="; fi; else echo "$k="; fi; }
py=python3; command -v python3 >/dev/null 2>&1 || py=python
v node node --version &
v python "$py" --version &
v go go version &
v rust rustc --version &
if [ "$os" = Darwin ] && [ "$(command -v java)" = /usr/bin/java ] && ! /usr/libexec/java_home >/dev/null 2>&1; then echo "java="; else v java java -version & fi
v npm npm --version &
v pnpm pnpm --version &
v yarn yarn --version &
v bun bun --version &
v pip "$py" -c "import importlib.metadata as m; print(m.version('pip'))" &
v uv uv --version &
v poetry poetry --version &
v cargo cargo --version &
if [ -f Gemfile ] || [ -f Gemfile.lock ]; then v bundler bundle --version & else echo "bundler="; fi
v git git --version &
wait
echo "__uname=$(uname -s -r -m 2>/dev/null)"
echo "__tz=$TZ"
echo "__lang=$LANG"
echo "__lc_all=$LC_ALL"
echo "__ok=1"
`;

function parseKv(stdout: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) m.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  return m;
}

/** Normalize a version line: "v22.11.0" → "22.11.0", "go version go1.22.0 …" → "1.22.0". */
export function version(raw: string | undefined): string | null {
  if (!raw) return null;
  const go = /\bgo(\d+\.\d+(?:\.\d+)?)/.exec(raw);
  if (go && /^go version/.test(raw)) return go[1]!;
  const m = /(\d+\.\d+(?:\.\d+)?(?:[-_][0-9A-Za-z.]+)?)/.exec(raw);
  return m ? m[1]! : raw.slice(0, 60);
}

function unamePlatform(raw: string | undefined): EnvFingerprint["platform"] {
  const [os, kernel, arch] = (raw ?? "").split(/\s+/);
  const archMap: Record<string, string> = { x86_64: "x64", amd64: "x64", aarch64: "arm64", arm64: "arm64" };
  return { os: os ? os.toLowerCase() : null, arch: arch ? (archMap[arch] ?? arch) : null, kernel: kernel || null };
}

type Run = { code: number; stdout: Buffer };

function runFile(cmd: string, args: string[], cwd: string, timeoutMs = 5000): Promise<Run> {
  return new Promise((done) => {
    execFile(
      cmd,
      args,
      { cwd, timeout: timeoutMs, encoding: "buffer", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" } },
      (err, stdout) => done({ code: err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0, stdout: stdout ?? Buffer.alloc(0) }),
    );
  });
}

const EXCLUDE_HARNESS = ":(exclude).harness";

async function gitState(root: string): Promise<EnvFingerprint["git"]> {
  const inside = await runFile("git", ["rev-parse", "--is-inside-work-tree"], root);
  if (inside.code !== 0 || inside.stdout.toString().trim() !== "true") return null;
  const head = await runFile("git", ["rev-parse", "--verify", "-q", "HEAD"], root);
  const commit = head.code === 0 ? head.stdout.toString().trim() || null : null;
  // .harness/ is HarnessKit's own state (runs, capsules, worktrees): never part of the code fingerprint.
  const [status, diff, untracked] = await Promise.all([
    runFile("git", ["-c", "core.quotepath=off", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ".", EXCLUDE_HARNESS], root),
    commit ? runFile("git", ["diff", "HEAD", "--binary", "--no-color", "--no-ext-diff", "--", ".", EXCLUDE_HARNESS], root) : Promise.resolve({ code: 0, stdout: Buffer.alloc(0) }),
    runFile("git", ["ls-files", "-o", "--exclude-standard", "-z", "--", ".", EXCLUDE_HARNESS], root),
  ]);
  const dirty = status.stdout.length > 0;
  if (!dirty) return { commit, dirty: false, diff_sha256: null };
  const h = createHash("sha256");
  h.update(commit ? diff.stdout : status.stdout);
  h.update("\0untracked\0");
  const paths = untracked.stdout.toString("utf8").split("\0").filter(Boolean).sort().slice(0, 2000);
  for (const p of paths) h.update(`${p}\0${fileSha(join(root, p), 16 * 1024 * 1024) ?? "?"}\n`);
  return { commit, dirty: true, diff_sha256: h.digest("hex") };
}

function fileSha(path: string, maxBytes = Infinity): string | null {
  try {
    const st = statSync(path);
    if (!st.isFile()) return null;
    if (st.size > maxBytes) return `size:${st.size}`;
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

const SKIP_DIRS = new Set([".git", ".harness", "node_modules", "target", "vendor", "dist", "build", ".venv", "venv", "__pycache__"]);

/** Every project file path (posix, relative): git's view when available, else a shallow walk. */
async function projectFiles(root: string): Promise<string[]> {
  const ls = await runFile("git", ["-c", "core.quotepath=off", "ls-files", "-co", "--exclude-standard", "-z"], root);
  if (ls.code === 0) return ls.stdout.toString("utf8").split("\0").filter(Boolean);
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const abs = join(dir, name);
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth < 3 && !SKIP_DIRS.has(name)) walk(abs, depth + 1);
      } else out.push(relative(root, abs).split(sep).join("/"));
    }
  };
  walk(root, 0);
  return out;
}

function isLockfile(name: string): boolean {
  return (LOCKFILES as readonly string[]).includes(name) || /^requirements.*\.txt$/.test(name);
}

function lockfileHashes(root: string, files: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of [...new Set(files)].sort()) {
    if (!isLockfile(basename(rel))) continue;
    if (rel.split("/").some((seg) => SKIP_DIRS.has(seg))) continue;
    const sha = fileSha(join(root, rel));
    if (sha) out[rel] = sha;
  }
  return out;
}

function readSmall(path: string): string | null {
  try {
    const st = statSync(path);
    return st.isFile() && st.size < 1024 * 1024 ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

function firstLine(s: string): string {
  return (s.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#")) ?? "").slice(0, 200);
}

function declaredVersions(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of [".nvmrc", ".node-version", ".python-version", "rust-toolchain"]) {
    const t = readSmall(join(root, f));
    if (t !== null) out[f] = firstLine(t);
  }
  const rt = readSmall(join(root, "rust-toolchain.toml"));
  if (rt !== null) out["rust-toolchain.toml"] = /^\s*channel\s*=\s*["']([^"']+)["']/m.exec(rt)?.[1] ?? "present";
  const tv = readSmall(join(root, ".tool-versions"));
  if (tv !== null) {
    for (const line of tv.split("\n")) {
      const [tool, ...vs] = line.replace(/#.*/, "").trim().split(/\s+/);
      if (tool && vs.length) out[`.tool-versions#${tool}`] = vs.join(" ");
    }
  }
  const pkg = readSmall(join(root, "package.json"));
  if (pkg !== null) {
    try {
      const p = JSON.parse(pkg) as { engines?: Record<string, unknown>; packageManager?: unknown };
      for (const [k, v] of Object.entries(p.engines ?? {})) if (typeof v === "string") out[`package.json#engines.${k}`] = v;
      if (typeof p.packageManager === "string") out["package.json#packageManager"] = p.packageManager.split("+")[0]!;
    } catch {
      // not our file to validate
    }
  }
  const gomod = readSmall(join(root, "go.mod"));
  if (gomod !== null) {
    const go = /^go\s+(\S+)/m.exec(gomod)?.[1];
    const tc = /^toolchain\s+(\S+)/m.exec(gomod)?.[1];
    if (go) out["go.mod#go"] = go;
    if (tc) out["go.mod#toolchain"] = tc;
  }
  const py = readSmall(join(root, "pyproject.toml"));
  const rp = py && /^\s*requires-python\s*=\s*["']([^"']+)["']/m.exec(py)?.[1];
  if (rp) out["pyproject.toml#requires-python"] = rp;
  return out;
}

function environmentDefinitions(root: string): EnvFingerprint["definitions"] {
  const dc = readDevcontainer(root);
  const dcSha = dc ? fileSha(join(root, dc.path)) : null;
  const dockerfile = ["Dockerfile", "Containerfile", ".devcontainer/Dockerfile"].find((p) => existsSync(join(root, p)));
  const dfSha = dockerfile ? fileSha(join(root, dockerfile)) : null;
  return {
    devcontainer: dc && dcSha ? { path: dc.path, sha256: dcSha, image: dc.image, builds: dc.builds } : null,
    dockerfile: dockerfile && dfSha ? { path: dockerfile, sha256: dfSha } : null,
  };
}

function harnessWritable(root: string): boolean {
  const dir = join(root, ".harness");
  try {
    accessSync(existsSync(dir) ? dir : root, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function dockerState(): Promise<EnvCapabilities["docker"]> {
  const r = await runFile("docker", ["version", "--format", "{{.Server.Version}}"], process.cwd(), 3000);
  const v = r.stdout.toString().trim();
  return r.code === 0 && v ? { reachable: true, version: v } : { reachable: false, version: null };
}

function firstJournalEvent(path: string): { type?: string; data?: Record<string, unknown> } | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const line = readFileSync(path, "utf8").split("\n").find((l) => l.trim() !== "");
    return line ? (JSON.parse(line) as { type?: string; data?: Record<string, unknown> }) : undefined;
  } catch {
    return undefined;
  }
}

/** The reproducible part of a probe (no timestamps), for artefacts compared across runs such as repro capsules. */
export function stableEnv(rec: EnvRecord): Pick<EnvRecord, "env_hash" | "fingerprint" | "capabilities"> {
  return { env_hash: rec.env_hash, fingerprint: rec.fingerprint, capabilities: rec.capabilities };
}

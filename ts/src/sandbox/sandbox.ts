import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Sandboxes (design doc 11 §5). `exec` always takes an explicit working
 * directory inside the sandbox root; nothing relies on the ambient cwd.
 */
export type ExecResult = { exit_code: number; stdout: string; stderr: string; timed_out: boolean };

/**
 * What the driver actually enforces, so tool descriptions never promise more
 * than the sandbox delivers. `network: "blocked"` only when the driver cuts
 * the network itself (ContainerSandbox runs with `--network none`).
 */
export type SandboxCapabilities = {
  network: "blocked" | "unrestricted";
  /** Writes outside the workspace are prevented (read-only root filesystem). */
  filesystem: "workspace-only" | "host";
};

/** Where ContainerSandbox mounts the workspace inside the container. */
export const CONTAINER_WORKDIR = "/workspace";

export interface Sandbox {
  readonly driver: "local" | "container";
  readonly root: string;
  readonly capabilities: SandboxCapabilities;
  exec(command: string, opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> }): Promise<ExecResult>;
  /** Resolve a sandbox path, refusing anything outside the root. */
  resolve(path: string): string;
  readText(path: string): string;
  writeText(path: string, content: string): void;
  exists(path: string): boolean;
  snapshot(label: string): string;
  restore(snapshotPath: string): void;
}

const MAX_OUTPUT = 200_000;

export class LocalSandbox implements Sandbox {
  get driver(): "local" | "container" {
    return "local";
  }
  /** A local sandbox is a working directory and a hermetic env; it does not isolate the network or the filesystem. */
  get capabilities(): SandboxCapabilities {
    return { network: "unrestricted", filesystem: "host" };
  }
  readonly root: string;
  private readonly snapshotsDir: string;

  constructor(root: string, snapshotsDir?: string) {
    this.root = resolve(root);
    this.snapshotsDir = snapshotsDir ?? join(this.root, ".harness", "snapshots");
  }

  resolve(path: string): string {
    const abs = isAbsolute(path) ? resolve(path) : resolve(this.root, path);
    const rel = relative(this.root, abs);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`path is outside the workspace: ${path}`);
    return abs;
  }

  readText(path: string): string {
    return readFileSync(this.resolve(path), "utf8");
  }

  writeText(path: string, content: string): void {
    const abs = this.resolve(path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }

  exists(path: string): boolean {
    try {
      return existsSync(this.resolve(path));
    } catch {
      return false;
    }
  }

  exec(command: string, opts: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {}): Promise<ExecResult> {
    const cwd = opts.cwd ? this.resolve(opts.cwd) : this.root;
    return run("sh", ["-c", command], cwd, opts.timeoutMs ?? 120_000, { ...hermeticEnv(), ...opts.env });
  }

  snapshot(label: string): string {
    const dest = join(this.snapshotsDir, label);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    cpSync(this.root, dest, {
      recursive: true,
      filter: (src) => !relative(this.root, src).startsWith(".harness") && !relative(this.root, src).split("/").includes("node_modules"),
    });
    return dest;
  }

  restore(snapshotPath: string): void {
    if (!existsSync(snapshotPath) || !statSync(snapshotPath).isDirectory()) throw new Error(`no snapshot at ${snapshotPath}`);
    cpSync(snapshotPath, this.root, { recursive: true, force: true });
  }
}

/**
 * OCI container sandbox: the workspace is bind-mounted, the container has no
 * network, a read-only root filesystem except the workspace and /tmp, and
 * resource limits. Requires a running Docker or Podman daemon.
 */
export class ContainerSandbox extends LocalSandbox {
  override get driver(): "local" | "container" {
    return "container";
  }
  override get capabilities(): SandboxCapabilities {
    return { network: "blocked", filesystem: "workspace-only" };
  }
  private readonly image: string;
  private readonly runtime: string;

  constructor(root: string, image: string, runtime = "docker") {
    super(root);
    this.image = image;
    this.runtime = runtime;
  }

  override exec(command: string, opts: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {}): Promise<ExecResult> {
    const workdir = `${CONTAINER_WORKDIR}/${relative(this.root, opts.cwd ? this.resolve(opts.cwd) : this.root)}`;
    const args = [
      "run", "--rm", "--network", "none", "--read-only", "--tmpfs", "/tmp",
      "--cpus", "2", "--memory", "4g", "--pids-limit", "512",
      "-e", "CI=1", "-e", "TZ=UTC", "-e", "LC_ALL=C.UTF-8",
      ...Object.entries(opts.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      "-v", `${this.root}:${CONTAINER_WORKDIR}`, "-w", workdir, this.image, "sh", "-c", command,
    ];
    return run(this.runtime, args, this.root, opts.timeoutMs ?? 120_000, hermeticEnv());
  }
}

/**
 * Hermetic environment (design doc 11 §4): only an allowlist of host variables
 * reaches sandboxed commands, plus fixed locale, timezone and CI settings.
 */
const PASSTHROUGH = ["PATH", "HOME", "TMPDIR", "USER", "SHELL"];
export function hermeticEnv(): Record<string, string> {
  const env: Record<string, string> = { CI: "1", TZ: "UTC", LC_ALL: "C.UTF-8", LANG: "C.UTF-8", NO_COLOR: "1" };
  for (const k of PASSTHROUGH) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

function run(cmd: string, args: string[], cwd: string, timeoutMs: number, env: Record<string, string>): Promise<ExecResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += d.toString("utf8");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ exit_code: code ?? (timedOut ? 124 : 1), stdout, stderr, timed_out: timedOut });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({ exit_code: 127, stdout, stderr: `${stderr}${err.message}`, timed_out: false });
    });
  });
}

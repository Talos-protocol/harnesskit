import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { repoRustDir } from "../engine/binary.ts";

/**
 * How effects travel between this process and the engine. Two drivers, one interface:
 *
 * - NativeDriver: the engine in this process (N-API, `native/harnesskit.<platform>-<arch>.node`).
 *   `next` runs on the libuv thread pool and resolves a Promise.
 * - ProcessDriver: the engine in a child process (`harnesskit serve`, JSON-RPC on stdio).
 *   A crash in the engine cannot take this process down. One child serves every session of
 *   this process; it does not keep Node alive while idle; if it dies, waiting calls reject
 *   with its stderr and the next session starts a new one.
 */

export const PROTOCOL = "hk-harness/1";

export class HarnessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessError";
  }
}

export interface Driver {
  next(reply: unknown, first: boolean): Promise<Record<string, unknown>>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

const EXE = process.platform === "win32" ? "harnesskit.exe" : "harnesskit";
const HERE = dirname(fileURLToPath(import.meta.url));

/** A file in the released platform package (`@harnesskit/engine-<platform>-<arch>/bin/`), when installed. */
function fromPlatformPackage(file: string): string | undefined {
  try {
    return createRequire(import.meta.url).resolve(`@harnesskit/engine-${process.platform}-${process.arch}/bin/${file}`);
  } catch {
    return undefined;
  }
}

type NativeModule = { NativeSession: new (spec: string) => { next(reply: string | null): Promise<string>; cancel(): void; close(): void }; protocol(): string };
let nativeModule: NativeModule | null | undefined;

/** The in-process engine, when its extension is present for this platform. */
export function loadNative(): NativeModule | null {
  if (nativeModule !== undefined) return nativeModule;
  const candidates = [process.env["HK_HARNESS_NATIVE"], join(HERE, "native", `harnesskit.${process.platform}-${process.arch}.node`), fromPlatformPackage("harnesskit.node")].filter((p): p is string => !!p);
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const m = createRequire(import.meta.url)(p) as NativeModule;
      if (m.protocol() === PROTOCOL) return (nativeModule = m);
    } catch {
      /* a broken or foreign build: fall through to the process transport */
    }
  }
  return (nativeModule = null);
}

let resolvedBinary: string | undefined;

/** `HARNESSKIT_BIN` (or `HK_HARNESS_BIN`), else the platform package, else the repository's build (built on demand), else `harnesskit` on PATH. */
export function harnessBinary(): string {
  if (resolvedBinary) return resolvedBinary;
  const env = process.env["HARNESSKIT_BIN"] ?? process.env["HK_HARNESS_BIN"];
  if (env) {
    if (!existsSync(env)) throw new HarnessError(`HARNESSKIT_BIN points at ${env}, which does not exist`);
    return (resolvedBinary = env);
  }
  const packaged = fromPlatformPackage(EXE);
  if (packaged && existsSync(packaged)) return (resolvedBinary = packaged);
  const rust = repoRustDir();
  if (rust) {
    const release = join(rust, "target", "release", EXE);
    if (process.env["HK_ENGINE_AUTOBUILD"] !== "0" && spawnSync("cargo", ["--version"], { stdio: "ignore" }).status === 0) {
      // cargo decides whether anything changed; an up-to-date build returns at once.
      const r = spawnSync("cargo", ["build", "--release", "-q", "-p", "hk-harness"], { cwd: rust, stdio: ["ignore", "inherit", "inherit"] });
      if (r.status !== 0) throw new HarnessError("cargo build --release -p hk-harness failed (see the output above)");
    }
    if (existsSync(release)) return (resolvedBinary = release);
  }
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, EXE))) return (resolvedBinary = join(dir, EXE));
  }
  throw new HarnessError("harnesskit was not found: install the package for your platform (npm i -D harnesskit), build it with `cargo build --release -p hk-harness` in rust/, or set HARNESSKIT_BIN");
}

class NativeDriver implements Driver {
  private readonly s;
  constructor(m: NativeModule, spec: unknown) {
    this.s = new m.NativeSession(JSON.stringify(spec));
  }
  async next(reply: unknown, first: boolean) {
    return JSON.parse(await this.s.next(first ? null : JSON.stringify(reply ?? null))) as Record<string, unknown>;
  }
  async cancel() {
    this.s.cancel();
  }
  async close() {
    this.s.close();
  }
}

class Server {
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  private stderr = "";
  private readonly binary: string;

  constructor(binary: string) {
    this.binary = binary;
  }

  private ensure(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) return this.child;
    const child = spawn(this.binary, ["serve"], { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    this.stderr = "";
    createInterface({ input: child.stdout }).on("line", (line) => {
      let msg: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const p = this.pending.get(msg.id ?? -1);
      if (!p) return;
      this.pending.delete(msg.id!);
      this.idleCheck();
      if (msg.error) p.reject(new HarnessError(msg.error.message ?? "engine error"));
      else p.resolve(msg.result);
    });
    child.stderr.on("data", (d: Buffer) => (this.stderr = (this.stderr + d.toString()).slice(-4000)));
    child.on("exit", (code) => {
      if (this.child === child) this.child = undefined;
      const tail = this.stderr.trim();
      for (const [, p] of this.pending) p.reject(new HarnessError(`the engine process exited (${code})${tail ? `: ${tail}` : ""}`));
      this.pending.clear();
    });
    child.on("error", (e) => {
      for (const [, p] of this.pending) p.reject(new HarnessError(`cannot run ${this.binary}: ${e.message}`));
      this.pending.clear();
    });
    return child;
  }

  /** Keep Node alive only while a request is waiting. */
  private idleCheck() {
    const c = this.child;
    if (!c) return;
    const streams = [c.stdin, c.stdout, c.stderr] as unknown as { ref?(): void; unref?(): void }[];
    if (this.pending.size === 0) {
      c.unref();
      for (const s of streams) s.unref?.();
    } else {
      c.ref();
      for (const s of streams) s.ref?.();
    }
  }

  request(method: string, params: unknown): Promise<unknown> {
    const child = this.ensure();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.idleCheck();
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (err) => {
        if (err && this.pending.delete(id)) reject(new HarnessError(`the engine process is gone: ${err.message}`));
      });
    });
  }

  close() {
    this.child?.stdin.end();
    this.child = undefined;
  }
}

const servers = new Map<string, Server>();

function server(): Server {
  const bin = harnessBinary();
  let s = servers.get(bin);
  if (!s) servers.set(bin, (s = new Server(bin)));
  return s;
}

/** Stop the shared engine processes (they also stop when this process exits). */
export function closeServers(): void {
  for (const s of servers.values()) s.close();
  servers.clear();
}

class ProcessDriver implements Driver {
  private readonly srv = server();
  private session: number | undefined;
  private readonly spec: unknown;
  constructor(spec: unknown) {
    this.spec = spec;
  }
  async next(reply: unknown, first: boolean) {
    if (first) {
      const r = (await this.srv.request("session.start", this.spec)) as { session: number; effect: Record<string, unknown> };
      this.session = r.session;
      return r.effect;
    }
    return ((await this.srv.request("session.next", { session: this.session, reply: reply ?? null })) as { effect: Record<string, unknown> }).effect;
  }
  async cancel() {
    if (this.session !== undefined) await this.srv.request("session.cancel", { session: this.session });
  }
  async close() {
    if (this.session === undefined) return;
    const id = this.session;
    this.session = undefined;
    await this.srv.request("session.close", { session: id }).catch(() => undefined);
  }
}

export type Transport = "auto" | "native" | "process";

export function driverFor(spec: unknown, transport?: Transport): Driver {
  const choice = transport ?? (process.env["HK_HARNESS_TRANSPORT"] as Transport | undefined) ?? "auto";
  const native = choice === "process" ? null : loadNative();
  if (choice === "native" && !native) throw new HarnessError(`the native engine is not built for ${process.platform}-${process.arch} (cargo build --release -p hk-node, then node scripts/build-native.ts)`);
  if (native) return new NativeDriver(native, spec);
  if (choice === "auto" || choice === "process") return new ProcessDriver(spec);
  throw new HarnessError(`unknown transport ${String(choice)} (auto, native, process)`);
}

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { DRIFT_SEVERITIES, type Drift } from "../../../ts/src/env/diff.ts";
import { ENV_FILE, readDevcontainer, readEnvRecord, type EnvCapabilities, type EnvFingerprint, type EnvRecord } from "../../../ts/src/env/probe.ts";
import { ContainerSandbox, LocalSandbox, type Sandbox } from "../../../ts/src/sandbox/sandbox.ts";
import type { HarnessKitConfig } from "./config.ts";
import { CliError } from "./errors.ts";
import type { Ui } from "./output.ts";
import { displayPath } from "./paths.ts";
import { findRun, RUNS_DIR } from "./runs.ts";

/**
 * Where harness commands run (ADR-015). HarnessKit does not manage
 * environments: by default commands run locally, in whatever environment the
 * CLI itself runs in. A repo can opt into an isolated container driver by
 * pointing at an image it already has: `"environment": "docker"` with
 * `"image"`, or `"environment": "devcontainer"`, which reuses the `image`
 * from .devcontainer/devcontainer.json. We never build images.
 */
export type EnvChoice = {
  driver: "local" | "container";
  image: string | null;
  source: "default" | "--image" | "harnesskit.json" | "devcontainer";
  /** One line for headers, e.g. "container node:24 (harnesskit.json)". */
  label: string;
};

export function resolveEnvironment(opts: { root: string; config: HarnessKitConfig | null | undefined; image?: string | undefined }): EnvChoice {
  if (opts.image) return { driver: "container", image: opts.image, source: "--image", label: `container ${opts.image} (--image)` };
  const env = opts.config?.environment ?? "local";
  if (env === "docker") {
    const image = opts.config!.image!;
    return { driver: "container", image, source: "harnesskit.json", label: `container ${image} (harnesskit.json)` };
  }
  if (env === "devcontainer") {
    if (opts.config?.image) return { driver: "container", image: opts.config.image, source: "harnesskit.json", label: `container ${opts.config.image} (harnesskit.json, devcontainer)` };
    const dc = readDevcontainer(opts.root);
    if (!dc) {
      throw new CliError(`harnesskit.json sets "environment": "devcontainer", but ${displayPath(opts.root)} has no .devcontainer/devcontainer.json.`, {
        hint: 'Add one with an "image", or set "environment": "docker" with "image" in harnesskit.json.',
        code: "env_devcontainer_missing",
      });
    }
    if (dc.image) return { driver: "container", image: dc.image, source: "devcontainer", label: `container ${dc.image} (${dc.path})` };
    throw new CliError(
      dc.builds
        ? `${dc.path} builds its image (build / dockerFile / compose). HarnessKit does not build images: build it yourself, then set "image" in harnesskit.json (or pass --image).`
        : `${dc.path} has no "image". HarnessKit only reuses a devcontainer's "image"; set "image" in harnesskit.json (or pass --image).`,
      {
        hint: dc.builds ? 'e.g. `devcontainer build --workspace-folder . --image-name my-env`, then add "image": "my-env" to harnesskit.json.' : 'Add "image" to the devcontainer, or set "image" in harnesskit.json.',
        code: "env_devcontainer_build",
      },
    );
  }
  return { driver: "local", image: null, source: "default", label: "local (hermetic env, host toolchains)" };
}

export function makeSandbox(root: string, choice: EnvChoice): Sandbox {
  return choice.driver === "container" ? new ContainerSandbox(root, choice.image!) : new LocalSandbox(root);
}

/** Fail early, with a hint, when the configured container driver cannot work. */
export function ensureDriverAvailable(choice: EnvChoice): void {
  if (choice.driver !== "container") return;
  const r = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
  if (r.status === 0 && r.stdout.trim()) return;
  throw new CliError(`The container sandbox (${choice.label}) needs Docker, and the Docker daemon is not reachable.`, {
    hint: choice.source === "--image" ? "Start Docker, or drop --image to run locally." : 'Start Docker, or set "environment": "local" in harnesskit.json.',
    code: "docker_unreachable",
  });
}

// ------------------------------------------------------------------ env refs

export type EnvRef = { ref: string; kind: "run" | "capsule" | "file" | "current"; path: string | null; env: Pick<EnvRecord, "env_hash" | "fingerprint"> & { capabilities?: EnvCapabilities } };

/** Pull an env record out of an env.json, a capsule.json (its `env`) or a bare fingerprint. */
function envFromJson(raw: unknown): EnvRef["env"] | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o["env_hash"] === "string" && o["fingerprint"] && typeof o["fingerprint"] === "object") return o as EnvRef["env"];
  if (o["env"] && typeof o["env"] === "object") return envFromJson(o["env"]);
  if (typeof o["schema"] === "string" && o["platform"]) return { env_hash: "", fingerprint: o as unknown as EnvFingerprint };
  return undefined;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new CliError(`${displayPath(path)} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`, { code: "file_invalid" });
  }
}

function fromCapsule(ref: string, capsuleJson: string, cwd: string): EnvRef {
  const env = envFromJson(readJson(capsuleJson));
  if (!env) {
    throw new CliError(`Capsule ${ref} has no recorded environment (${displayPath(capsuleJson, cwd)} predates environment fingerprints).`, {
      hint: "Re-run the triage to record a new capsule.",
      code: "env_missing",
    });
  }
  return { ref, kind: "capsule", path: capsuleJson, env };
}

function fromRun(ref: string, dir: string, cwd: string): EnvRef {
  const p = join(dir, ENV_FILE);
  const env = readEnvRecord(p);
  if (!env) {
    throw new CliError(`Run ${basename(dir)} has no ${ENV_FILE} (${displayPath(p, cwd)}); it was started before runs recorded their environment.`, { code: "env_missing" });
  }
  return { ref, kind: "run", path: p, env };
}

/**
 * Resolve `<run-id|capsule|file>`: a path (an env.json, capsule.json, run dir or
 * capsule dir), then an exact run id, a capsule id, and finally a run id prefix.
 */
export function loadEnvRef(cwd: string, ref: string): EnvRef {
  const abs = resolve(cwd, ref);
  if (existsSync(abs)) {
    if (statSync(abs).isDirectory()) {
      if (existsSync(join(abs, ENV_FILE))) return fromRun(ref, abs, cwd);
      if (existsSync(join(abs, "capsule.json"))) return fromCapsule(ref, join(abs, "capsule.json"), cwd);
    } else {
      const env = envFromJson(readJson(abs));
      if (!env) throw new CliError(`${displayPath(abs, cwd)} holds no environment fingerprint.`, { hint: "Pass an env.json, a capsule.json, a run id or a capsule id.", code: "env_missing" });
      return { ref, kind: basename(abs) === "capsule.json" ? "capsule" : "file", path: abs, env };
    }
  }
  if (existsSync(join(cwd, RUNS_DIR, ref, "journal.jsonl")) || existsSync(join(cwd, RUNS_DIR, ref, ENV_FILE))) return fromRun(ref, join(cwd, RUNS_DIR, ref), cwd);
  const capsule = join(cwd, ".harness", "capsules", ref, "capsule.json");
  if (existsSync(capsule)) return fromCapsule(ref, capsule, cwd);
  try {
    return fromRun(ref, findRun(cwd, ref).dir, cwd);
  } catch (err) {
    if (err instanceof CliError && err.code === "run_not_found") {
      throw new CliError(`No run, capsule or file "${ref}".`, { hint: "Pass a run id (harnesskit runs ls), a capsule id (.harness/capsules/<id>) or a path to env.json / capsule.json.", code: "env_ref_not_found" });
    }
    throw err;
  }
}

// ------------------------------------------------------------------ rendering

export function shortHash(h: string | null | undefined): string {
  return h ? h.slice(0, 12) : "unknown";
}

export function renderDrift(ui: Ui, drifts: Drift[], indent = "  "): void {
  const c = ui.c;
  const color = { code: c.cyan, toolchain: c.yellow, deps: c.magenta, platform: c.red };
  const w = Math.max(...DRIFT_SEVERITIES.map((s) => s.length));
  for (const d of drifts) ui.log(`${indent}${color[d.severity](d.severity.padEnd(w))}  ${d.message}`);
}

export function capabilityLine(ui: Ui, caps: EnvCapabilities): string {
  const c = ui.c;
  const yes = (b: boolean) => (b ? c.green("✓") : c.red("✗"));
  const docker = caps.docker === null ? c.dim("docker not checked") : caps.docker.reachable ? `${c.green("✓")} docker ${caps.docker.version}` : `${c.dim("○")} docker not reachable`;
  return [
    `${yes(caps.exec)} exec`,
    `${yes(caps.git.present)} git${caps.git.version ? ` ${caps.git.version}` : ""}`,
    `${yes(caps.harness_writable)} .harness/ writable`,
    docker,
    `network ${caps.network.enforced ? c.green("enforced (none)") : c.yellow("unrestricted")}`,
  ].join(c.dim("  ·  "));
}

export function renderFingerprint(ui: Ui, rec: EnvRecord, choice: EnvChoice): void {
  const c = ui.c;
  const fp = rec.fingerprint;
  const found = (m: Record<string, string | null>) =>
    Object.entries(m)
      .filter(([, v]) => v !== null)
      .map(([k, v]) => `${k} ${v}`)
      .join(c.dim(" · ")) || c.dim("none found");
  const lockfiles = Object.entries(fp.lockfiles);
  const declared = Object.entries(fp.declared);
  const defs = [fp.definitions.devcontainer && `${fp.definitions.devcontainer.path}${fp.definitions.devcontainer.image ? ` (image ${fp.definitions.devcontainer.image})` : fp.definitions.devcontainer.builds ? " (builds its image)" : ""}`, fp.definitions.dockerfile?.path].filter(Boolean);
  const rows: [string, string][] = [
    ["env hash", c.bold(rec.env_hash)],
    ["driver", choice.label],
    ["platform", [fp.platform.os, fp.platform.arch, fp.platform.kernel && `kernel ${fp.platform.kernel}`].filter(Boolean).join(" · ")],
    ["runtimes", found(fp.runtimes)],
    ["pkg managers", found(fp.package_managers)],
    ["lockfiles", lockfiles.length ? lockfiles.map(([p, h]) => `${p} ${c.dim(h.slice(0, 12))}`).join("\n") : c.dim("none")],
    ["declared", declared.length ? declared.map(([k, v]) => `${k} ${v}`).join(c.dim(" · ")) : c.dim("none")],
    ["definitions", defs.length ? defs.join(c.dim(" · ")) : c.dim("no devcontainer.json or Dockerfile")],
    ["git", fp.git ? `${fp.git.commit ? fp.git.commit.slice(0, 12) : c.dim("no commits")}${fp.git.dirty ? c.yellow(` dirty (diff ${fp.git.diff_sha256?.slice(0, 12)})`) : c.dim(" clean")}` : c.dim("not a git repository")],
    ["locale", `TZ ${fp.locale.tz ?? "unset"} · LANG ${fp.locale.lang ?? "unset"}`],
    ["capabilities", capabilityLine(ui, rec.capabilities)],
  ];
  const w = Math.max(...rows.map(([k]) => k.length));
  for (const [k, v] of rows) {
    const [first, ...more] = v.split("\n");
    ui.log(`  ${c.dim(k.padEnd(w))}  ${first}`);
    for (const m of more) ui.log(`  ${" ".repeat(w)}  ${m}`);
  }
}

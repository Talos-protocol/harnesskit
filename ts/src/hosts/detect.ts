import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { HOST_IDS, HOSTS, type HostId } from "./specs.ts";

/**
 * Host detection (doc 14 §5.2): a host's binary on PATH, its home config
 * directory, its project directory, or (macOS) its app bundle. Advisory:
 * `init --agent <host>` works whether or not the host is detected, because
 * a repository is often configured for teammates' tools.
 */

export type DetectedHost = { id: HostId; label: string; detected: boolean; evidence: string[] };

export type DetectOptions = {
  cwd: string;
  home?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  /** macOS application directories. Default /Applications and ~/Applications. */
  appDirs?: string[];
};

export function detectHosts(opts: DetectOptions): DetectedHost[] {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  // HARNESSKIT_APP_DIRS overrides where app bundles are looked for ("" turns app detection off: tests, sandboxes).
  const fromEnv = env["HARNESSKIT_APP_DIRS"];
  const appDirs = opts.appDirs ?? (fromEnv !== undefined ? fromEnv.split(delimiter).filter(Boolean) : platform === "darwin" ? ["/Applications", join(home, "Applications")] : []);
  return HOST_IDS.map((id) => {
    const spec = HOSTS[id];
    const evidence: string[] = [];
    for (const b of spec.detect.binaries) {
      const p = which(b, env["PATH"] ?? "", platform);
      if (p) evidence.push(`binary ${p}`);
    }
    for (const h of spec.detect.homes(home, env)) if (isDir(h)) evidence.push(`home ${h}`);
    for (const p of spec.detect.project) if (existsSync(join(opts.cwd, p))) evidence.push(`project ${join(opts.cwd, p)}`);
    for (const a of spec.detect.apps) for (const d of appDirs) if (isDir(join(d, a))) evidence.push(`app ${join(d, a)}`);
    return { id, label: spec.label, detected: evidence.length > 0, evidence };
  });
}

/** The first executable called `name` on `path`, or undefined. */
export function which(name: string, path: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const exts = platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, name + ext);
      try {
        if (!statSync(p).isFile()) continue;
        accessSync(p, constants.X_OK);
        return p;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

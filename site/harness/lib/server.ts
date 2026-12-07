import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { freePort } from "./util.ts";

export interface RunningServer {
  base: string;
  stop: () => Promise<void>;
}

/** Start `next start` on a free port and wait until it answers. */
export async function startServer(siteDir: string): Promise<RunningServer> {
  const port = await freePort();
  const nextBin = path.join(siteDir, "node_modules", ".bin", "next");
  const child: ChildProcess = spawn(nextBin, ["start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: siteDir,
    env: { ...process.env, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let output = "";
  child.stdout?.on("data", (d) => (output += d));
  child.stderr?.on("data", (d) => (output += d));

  const base = `http://127.0.0.1:${port}`;
  const stop = () =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", () => resolve());
      try {
        // Kill the whole process group (next start forks a worker).
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        resolve();
      }
      setTimeout(() => {
        try {
          if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
        resolve();
      }, 3000).unref();
    });

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`next start exited (${child.exitCode}):\n${output}`);
    try {
      const res = await fetch(base + "/", { redirect: "manual" });
      if (res.status > 0) return { base, stop };
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  await stop();
  throw new Error(`next start did not answer on ${base} within 30s:\n${output}`);
}

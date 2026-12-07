import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkProtectedUnchanged, snapshotWorkspace } from "../src/kernel/library/workspace.ts";
import { LocalSandbox } from "../src/sandbox/sandbox.ts";

// Guards the `cp -p` in WRITE_TREE. On filesystems with nanosecond mtimes (APFS, ext4) git sees the edit
// either way; the race needs 1-second timestamps, so this cannot go red on every machine.
test("backstop: a same-size edit in the same second as the commit is still caught (racy-clean index)", async () => {
  for (let round = 0; round < 5; round++) {
    const dir = mkdtempSync(join(tmpdir(), "hk-racy-"));
    const git = (c: string) => execSync(`git ${c}`, { cwd: dir, stdio: "pipe" });
    git("init -q");
    git("config user.email t@t");
    git("config user.name t");
    writeFileSync(join(dir, "a.test.js"), "expect(1).toBe(1);\n");
    git("add -A");
    git("commit -qm init");
    const sb = new LocalSandbox(dir);
    const base = await snapshotWorkspace(sb, "spec");
    assert.ok(base);
    writeFileSync(join(dir, "a.test.js"), "expect(1).toBe(2);\n"); // same size, same second
    const r = await checkProtectedUnchanged(sb, base!, ["a.test.js"]);
    assert.equal(r.ok, false, `round ${round}: the edit was missed`);
  }
});

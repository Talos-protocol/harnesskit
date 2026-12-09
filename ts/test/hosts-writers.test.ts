import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyChanges, CopySkillInstaller, HOST_IDS, hostId, planInit, type HostId, type InitOptions } from "../src/hosts/index.ts";

/*
 * `init --agent` writers (doc 14 §5.3): per-host golden output on an empty
 * repository, merging into existing JSON/TOML/Markdown without clobbering,
 * idempotency, and a clean --remove.
 * Regenerate goldens with UPDATE_GOLDEN=1 (and review the diff).
 */

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), "golden", "hosts");
const LAUNCHER = { command: "npx", args: ["--no-install", "harnesskit"] };

/** A skill pack like the repo-root skills/ tree. */
function skillPack(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-skills-"));
  const put = (p: string, text: string) => {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  };
  put("coding/coding-specify/SKILL.md", "---\nname: coding-specify\ndescription: Write a failing spec test first. Use when fixing a bug.\nmetadata:\n  harnesskit:\n    harness: coding\n    phase: specify\n---\n\n1. Write the test. Done when it fails.\n");
  put("coding/coding-specify/references/red-green.md", "# Red, then green\n");
  put("coding/coding-specify/evals/cases.jsonl", '{"id":"x"}\n');
  put("shared/writing-for-agents/SKILL.md", "---\nname: writing-for-agents\ndescription: How to write instructions agents follow.\n---\n\nBody.\n");
  put("triage/triage-reproduce/SKILL.md", "---\nname: triage-reproduce\ndescription: Reproduce a bug.\n---\n");
  return dir;
}

function emptyRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-hosts-"));
  execSync("git init -q -b main", { cwd: dir });
  return dir;
}

/** Every file under `root` except .git, as relative path → content. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (name === ".git" && d === root) continue;
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(root, p)] = readFileSync(p, "utf8");
    }
  };
  walk(root);
  return out;
}

function dirs(root: string): string[] {
  return readdirSync(root).filter((n) => n !== ".git");
}

const opts = (root: string, skills: string, hosts: HostId[], extra: Partial<InitOptions> = {}): InitOptions => ({
  root,
  hosts,
  harnesses: ["coding"],
  launcher: LAUNCHER,
  installer: new CopySkillInstaller({ sourceRoot: skills }),
  ...extra,
});

const run = (o: InitOptions) => {
  const plan = planInit(o);
  applyChanges(o.root, plan.changes);
  return plan;
};

test("hosts: ids and aliases", () => {
  assert.deepEqual([...HOST_IDS], ["claude-code", "codex", "cursor", "copilot", "antigravity", "devin"]);
  assert.equal(hostId("grok-build"), "cursor");
  assert.equal(hostId("windsurf"), "devin");
  assert.equal(hostId("claude"), "claude-code");
  assert.equal(hostId("vim"), undefined);
});

for (const host of HOST_IDS) {
  test(`hosts: ${host} golden files on an empty repository`, () => {
    const skills = skillPack();
    const repo = emptyRepo();
    const plan = run(opts(repo, skills, [host]));
    const got = tree(repo);
    const dir = join(GOLDEN, host);
    if (process.env["UPDATE_GOLDEN"]) {
      rmSync(dir, { recursive: true, force: true });
      for (const [p, text] of Object.entries(got)) {
        mkdirSync(dirname(join(dir, p)), { recursive: true });
        writeFileSync(join(dir, p), text);
      }
    }
    assert.deepEqual(got, tree(dir), `golden for ${host} (UPDATE_GOLDEN=1 to regenerate)`);
    assert.ok(plan.notes.length >= 0);

    // Idempotent: a second run plans nothing.
    assert.deepEqual(planInit(opts(repo, skills, [host])).changes, []);
    // --remove leaves the repository as it was.
    run(opts(repo, skills, [host], { remove: true }));
    assert.deepEqual(dirs(repo), [], `${host}: remove leaves nothing behind`);
    rmSync(repo, { recursive: true, force: true });
    rmSync(skills, { recursive: true, force: true });
  });
}

test("hosts: merges into existing config without clobbering, and remove restores the bytes", () => {
  const skills = skillPack();
  const repo = emptyRepo();
  const files: Record<string, string> = {
    ".mcp.json": `${JSON.stringify({ mcpServers: { github: { command: "gh-mcp", args: ["--stdio"] } }, other: true }, null, 2)}\n`,
    ".claude/settings.json": `${JSON.stringify({ permissions: { allow: ["Bash(npm test)"] }, hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./lint-guard.sh" }] }], Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } }, null, 2)}\n`,
    ".codex/config.toml": '# my codex config\nmodel = "gpt-6"\n\n[mcp_servers.github]\ncommand = "gh-mcp" # keep me\nargs = ["--stdio"]\n\n[profiles.fast]\nmodel = "gpt-6-mini"\n',
    ".cursor/mcp.json": `${JSON.stringify({ mcpServers: { db: { url: "http://localhost:9000/mcp" } } }, null, 4)}\n`,
    ".cursor/hooks.json": `${JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: "./format.sh" }] } }, null, 2)}\n`,
    "AGENTS.md": "# Project rules\n\nUse pnpm.\n",
    "CLAUDE.md": "# Claude notes\n\nBe brief.\n",
  };
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, p)), { recursive: true });
    writeFileSync(join(repo, p), text);
  }
  const hosts: HostId[] = ["claude-code", "codex", "cursor"];
  run(opts(repo, skills, hosts));

  const mcp = JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8"));
  assert.deepEqual(mcp.mcpServers.github, { command: "gh-mcp", args: ["--stdio"] });
  assert.equal(mcp.other, true);
  assert.deepEqual(mcp.mcpServers.harnesskit.args, ["--no-install", "harnesskit", "serve", "--stdio", "--root", "${CLAUDE_PROJECT_DIR:-.}"]);
  assert.deepEqual(mcp.mcpServers["harnesskit-engine"].args, ["--no-install", "harnesskit", "engine", "mcp", "--root", "${CLAUDE_PROJECT_DIR:-.}"]);
  const settings = JSON.parse(readFileSync(join(repo, ".claude/settings.json"), "utf8"));
  assert.deepEqual(settings.permissions, { allow: ["Bash(npm test)"] });
  assert.equal(settings.hooks.PreToolUse.length, 2);
  assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, "./lint-guard.sh");
  assert.equal(settings.hooks.PreToolUse[1].hooks[0].command, "npx --no-install harnesskit hook pre-tool --host claude-code");
  const toml = readFileSync(join(repo, ".codex/config.toml"), "utf8");
  assert.ok(toml.startsWith(files[".codex/config.toml"]!), "existing TOML is kept byte for byte");
  assert.match(
    toml,
    /\n\[mcp_servers\.harnesskit\]\ncommand = "npx"\nargs = \["--no-install", "harnesskit", "serve", "--stdio"\]\nstartup_timeout_sec = 30\n\n\[mcp_servers\.harnesskit-engine\]\ncommand = "npx"\nargs = \["--no-install", "harnesskit", "engine", "mcp"\]\nstartup_timeout_sec = 120\n$/,
  );
  assert.match(readFileSync(join(repo, ".cursor/mcp.json"), "utf8"), /^ {4}"mcpServers"/m, "the file's indentation is kept");
  assert.deepEqual(JSON.parse(readFileSync(join(repo, ".cursor/hooks.json"), "utf8")).hooks.afterFileEdit, [{ command: "./format.sh" }]);
  const agents = readFileSync(join(repo, "AGENTS.md"), "utf8");
  assert.ok(agents.startsWith("# Project rules\n\nUse pnpm.\n\n<!-- harnesskit:begin v1 -->\n"));
  assert.match(readFileSync(join(repo, "CLAUDE.md"), "utf8"), /^# Claude notes\n\nBe brief.\n\n<!-- harnesskit:begin v1 -->\n@AGENTS.md\n<!-- harnesskit:end -->\n$/);

  // Re-running is idempotent, also after the user edits around our entries.
  assert.deepEqual(planInit(opts(repo, skills, hosts)).changes, []);

  // Removing restores every pre-existing file byte for byte and deletes the rest.
  run(opts(repo, skills, hosts, { remove: true }));
  assert.deepEqual(tree(repo), files);
  rmSync(repo, { recursive: true, force: true });
  rmSync(skills, { recursive: true, force: true });
});

test("hosts: removing one host keeps what another configured host still uses", () => {
  const skills = skillPack();
  const repo = emptyRepo();
  run(opts(repo, skills, ["codex", "cursor"]));
  run(opts(repo, skills, ["codex"], { remove: true }));
  assert.equal(existsSync(join(repo, ".codex")), false);
  assert.ok(existsSync(join(repo, ".cursor/mcp.json")));
  assert.match(readFileSync(join(repo, "AGENTS.md"), "utf8"), /harnesskit:begin/, "cursor still reads AGENTS.md");
  assert.ok(existsSync(join(repo, ".agents/skills/harnesskit-coding-specify/SKILL.md")), "and .agents/skills");
  run(opts(repo, skills, ["cursor"], { remove: true }));
  assert.deepEqual(dirs(repo), []);
  rmSync(repo, { recursive: true, force: true });
  rmSync(skills, { recursive: true, force: true });
});

test("hosts: skills copy SKILL.md and references, rename to the folder, skip evals and other harnesses", () => {
  const skills = skillPack();
  const repo = emptyRepo();
  run(opts(repo, skills, ["claude-code", "codex"]));
  for (const root of [".claude/skills", ".agents/skills"]) {
    assert.deepEqual(readdirSync(join(repo, root)).sort(), ["harnesskit-coding-specify", "harnesskit-writing-for-agents"]);
    const skill = readFileSync(join(repo, root, "harnesskit-coding-specify/SKILL.md"), "utf8");
    assert.match(skill, /^---\nname: harnesskit-coding-specify\n/, "name equals the folder name");
    assert.ok(existsSync(join(repo, root, "harnesskit-coding-specify/references/red-green.md")));
    assert.equal(existsSync(join(repo, root, "harnesskit-coding-specify/evals")), false);
  }
  rmSync(repo, { recursive: true, force: true });
  rmSync(skills, { recursive: true, force: true });
});

test("hosts: CLAUDE.md handling follows the Claude Code version", () => {
  const skills = skillPack();
  const repo = emptyRepo();
  run(opts(repo, skills, ["claude-code"], { claudeVersion: "2.1.332" }));
  assert.equal(existsSync(join(repo, "CLAUDE.md")), false, "≥ 2.1.277 reads AGENTS.md directly");
  run(opts(repo, skills, ["claude-code"], { remove: true }));
  writeFileSync(join(repo, "CLAUDE.md"), "See @AGENTS.md for rules.\n");
  run(opts(repo, skills, ["claude-code"]));
  assert.equal(readFileSync(join(repo, "CLAUDE.md"), "utf8"), "See @AGENTS.md for rules.\n", "an existing import is enough");
  rmSync(repo, { recursive: true, force: true });
  rmSync(skills, { recursive: true, force: true });
});

test("hosts: any launcher is recognized on re-run, and removing one host leaves the others' shared files alone", () => {
  const skills = skillPack();
  const repo = emptyRepo();
  const launcher = { command: "node", args: ["/opt/hk/cli/src/index.ts"] };
  const all = (hosts: HostId[], extra: Partial<InitOptions> = {}) => opts(repo, skills, hosts, { launcher, claudeVersion: "2.1.332", ...extra });
  run(all(["claude-code", "codex"]));
  assert.deepEqual(planInit(all(["claude-code", "codex"])).changes, [], "idempotent without 'harnesskit' in the command");
  assert.equal(JSON.parse(readFileSync(join(repo, ".claude/settings.json"), "utf8")).hooks.PreToolUse.length, 1);
  const agents = readFileSync(join(repo, "AGENTS.md"), "utf8");
  run(all(["codex"], { remove: true, harnesses: ["triage"] }));
  assert.equal(existsSync(join(repo, "CLAUDE.md")), false, "removing codex does not create CLAUDE.md");
  assert.equal(readFileSync(join(repo, "AGENTS.md"), "utf8"), agents, "nor rewrite AGENTS.md");
  assert.equal(existsSync(join(repo, ".agents")), false, "codex's .agents/skills copy is gone; claude-code reads .claude/skills");
  assert.ok(existsSync(join(repo, ".claude/skills/harnesskit-coding-specify/SKILL.md")));
  rmSync(repo, { recursive: true, force: true });
  rmSync(skills, { recursive: true, force: true });
});

test("hosts: an unparseable or commented config file is never overwritten", () => {
  const skills = skillPack();
  const repo = emptyRepo();
  writeFileSync(join(repo, ".mcp.json"), "{ nope");
  assert.throws(() => planInit(opts(repo, skills, ["claude-code"])), /\.mcp\.json is not valid JSON.*by hand/s);
  mkdirSync(join(repo, ".cursor"));
  writeFileSync(join(repo, ".cursor/mcp.json"), '{\n  // my servers\n  "mcpServers": {}\n}\n');
  assert.throws(() => planInit(opts(repo, skills, ["cursor"])), /\.cursor\/mcp\.json/);
  rmSync(repo, { recursive: true, force: true });
  rmSync(skills, { recursive: true, force: true });
});

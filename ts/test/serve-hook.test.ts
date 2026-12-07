import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeHostCall, preToolHook, SessionManager, type HookHost, type HookResponse } from "../src/serve/index.ts";
import { ADD_TEST, codingFixture, INTAKE, LOCALIZATION, TASK } from "./serve-helpers.ts";

/*
 * `harnesskit hook pre-tool --host <id>` (doc 14 §3.4, §4.2): real-shaped
 * payloads from each host, normalized to harness tool calls, judged by the
 * active run's current-phase guards without running anything, and answered
 * in the host's own deny format.
 */

const abs = (repo: string, p: string) => join(repo, p);

/** One write to `path` (repo-relative) as each host shapes it. */
function writePayload(host: HookHost, repo: string, path: string): unknown {
  switch (host) {
    case "claude-code":
      return { session_id: "s", transcript_path: "/tmp/t.jsonl", cwd: repo, permission_mode: "default", hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: abs(repo, path), old_string: "5));", new_string: "-1));" } };
    case "codex":
      return { session_id: "s", cwd: repo, hook_event_name: "PreToolUse", model: "gpt-6", tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Update File: ${path}\n@@\n-x\n+y\n*** End Patch\n` } };
    case "cursor":
      return { conversation_id: "c", generation_id: "g", hook_event_name: "preToolUse", tool_name: "Write", tool_input: { file_path: abs(repo, path), contents: "x" }, workspace_roots: [repo] };
    case "copilot":
      return { timestamp: 1765000000000, cwd: repo, toolName: "edit", toolArgs: JSON.stringify({ path: abs(repo, path), old_str: "5));", new_str: "-1));" }) };
    case "antigravity":
      return { hook_event_name: "PreToolUse", cwd: repo, tool_name: "replace_file_content", tool_input: { TargetFile: abs(repo, path), ReplacementContent: "x" } };
    case "devin":
      return { session_id: "s", cwd: repo, hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: abs(repo, path), content: "x" } };
  }
}

function shellPayload(host: HookHost, repo: string, command: string): unknown {
  switch (host) {
    case "claude-code":
    case "devin":
      return { session_id: "s", cwd: repo, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, description: "run" } };
    case "codex":
      return { session_id: "s", cwd: repo, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: ["bash", "-lc", command] } };
    case "cursor":
      return { conversation_id: "c", hook_event_name: "beforeShellExecution", command, cwd: repo, workspace_roots: [repo] };
    case "copilot":
      return { timestamp: 1, cwd: repo, toolName: "bash", toolArgs: JSON.stringify({ command, description: "run" }) };
    case "antigravity":
      return { hook_event_name: "PreToolUse", cwd: repo, tool_name: "run_command", tool_input: { CommandLine: command, Cwd: repo } };
  }
}

const HOSTS: HookHost[] = ["claude-code", "codex", "cursor", "copilot", "antigravity", "devin"];

function denied(host: HookHost, r: HookResponse): string {
  switch (host) {
    case "claude-code": {
      assert.equal(r.exitCode, 0);
      const o = JSON.parse(r.stdout);
      assert.equal(o.hookSpecificOutput.hookEventName, "PreToolUse");
      assert.equal(o.hookSpecificOutput.permissionDecision, "deny");
      return o.hookSpecificOutput.permissionDecisionReason;
    }
    case "codex":
      assert.equal(r.exitCode, 2);
      assert.equal(r.stdout, "");
      return r.stderr;
    case "cursor": {
      assert.equal(r.exitCode, 0);
      const o = JSON.parse(r.stdout);
      assert.equal(o.permission, "deny");
      assert.equal(o.user_message, o.agent_message);
      return o.agent_message;
    }
    case "copilot": {
      assert.equal(r.exitCode, 0);
      const o = JSON.parse(r.stdout);
      assert.equal(o.permissionDecision, "deny");
      return o.permissionDecisionReason;
    }
    case "antigravity": {
      assert.equal(r.exitCode, 0);
      const o = JSON.parse(r.stdout);
      assert.equal(o.decision, "deny");
      return o.reason;
    }
    case "devin": {
      assert.equal(r.exitCode, 2);
      const o = JSON.parse(r.stdout);
      assert.equal(o.decision, "block");
      assert.equal(r.stderr.trim(), o.reason);
      return o.reason;
    }
  }
}

const allowed = (r: HookResponse) => {
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(r.stdout, "");
};

test("hook: normalizes each host's payload into harness tool calls", () => {
  const repo = "/w/repo";
  assert.deepEqual(normalizeHostCall("claude-code", writePayload("claude-code", repo, "a.js")).calls, [{ kind: "write", name: "code_edit", input: { path: "/w/repo/a.js" } }]);
  assert.deepEqual(normalizeHostCall("codex", writePayload("codex", repo, "a.js")).calls, [{ kind: "write", name: "code_edit", input: { path: "a.js" } }]);
  assert.deepEqual(normalizeHostCall("codex", shellPayload("codex", repo, "ls -la")).calls, [{ kind: "shell", name: "shell_run", input: { command: "ls -la" } }]);
  assert.deepEqual(normalizeHostCall("cursor", shellPayload("cursor", repo, "ls")).calls, [{ kind: "shell", name: "shell_run", input: { command: "ls" } }]);
  assert.deepEqual(normalizeHostCall("copilot", writePayload("copilot", repo, "a.js")).calls, [{ kind: "write", name: "code_edit", input: { path: "/w/repo/a.js" } }]);
  assert.deepEqual(normalizeHostCall("antigravity", shellPayload("antigravity", repo, "ls")).calls, [{ kind: "shell", name: "shell_run", input: { command: "ls" } }]);
  assert.deepEqual(normalizeHostCall("claude-code", { tool_name: "Read", tool_input: { file_path: "/w/repo/a.js" }, cwd: repo }).calls, [{ kind: "read", name: "code_view", input: { path: "/w/repo/a.js" } }]);
  // A Copilot payload arriving through Claude Code's settings file is read as Copilot's.
  assert.equal(normalizeHostCall("claude-code", writePayload("copilot", repo, "a.js")).dialect, "copilot");
  // A multi-file patch is one call per file.
  const patch = "*** Begin Patch\n*** Add File: test/new.test.js\n+x\n*** Update File: src/a.js\n*** Move to: src/b.js\n@@\n-a\n+b\n*** Delete File: old.js\n*** End Patch";
  assert.deepEqual(normalizeHostCall("codex", { cwd: repo, tool_name: "apply_patch", tool_input: { input: patch } }).calls.map((c) => c.input), [{ path: "test/new.test.js" }, { path: "src/a.js" }, { path: "src/b.js" }, { path: "old.js" }]);
});

test("hook: no active run, no decision", async () => {
  const repo = codingFixture();
  for (const host of HOSTS) allowed(await preToolHook(host, JSON.stringify(writePayload(host, repo, "test/sub.test.js")), { cwd: repo }));
  rmSync(repo, { recursive: true, force: true });
});

test("hook: each host gets the active run's current-phase guards, in its own deny format", async () => {
  const repo = codingFixture();
  const m = new SessionManager({ root: repo, redaction: false });
  await m.start("coding", { task: TASK, maxVerifyAttempts: 5 }, "hooked");
  const hook = (host: HookHost, payload: unknown) => preToolHook(host, JSON.stringify(payload), { cwd: repo });

  // Intake is read-only: writes are denied, reads and read-only commands are not.
  for (const host of HOSTS) {
    assert.match(denied(host, await hook(host, writePayload(host, repo, "src/math.js"))), /intake phase is read-only/);
    allowed(await hook(host, shellPayload(host, repo, "ls -la src")));
    assert.match(denied(host, await hook(host, shellPayload(host, repo, "echo x > src/a.js"))), /intake phase is read-only.*src\/a\.js/);
  }
  allowed(await hook("claude-code", { cwd: repo, hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: abs(repo, "src/math.js") } }));
  allowed(await hook("claude-code", { cwd: repo, hook_event_name: "PreToolUse", tool_name: "mcp__harnesskit__hk_status", tool_input: { run_id: "hooked" } }));

  // Specify: only test files.
  await m.submit("hooked", INTAKE, "i1");
  for (const host of HOSTS) {
    assert.match(denied(host, await hook(host, writePayload(host, repo, "src/hack.js"))), /only create or edit test files/);
    allowed(await hook(host, writePayload(host, repo, "test/add.test.js")));
  }
  writeFileSync(join(repo, "test/add.test.js"), ADD_TEST);
  await m.submit("hooked", { test_files: ["test/add.test.js"], command: "node --test test/add.test.js", rationale: "red" }, "s1");
  await m.submit("hooked", LOCALIZATION, "l1");
  assert.equal(JSON.parse(readFileSync(join(repo, ".harness/active.json"), "utf8")).phase, "implement");

  // Implement: protected tests, bypasses and harness/host config are denied; ordinary edits are not.
  const journal = readFileSync(join(repo, ".harness/runs/hooked/journal.jsonl"), "utf8");
  for (const host of HOSTS) {
    assert.match(denied(host, await hook(host, writePayload(host, repo, "test/add.test.js"))), /protected test file/);
    assert.match(denied(host, await hook(host, shellPayload(host, repo, "git commit --no-verify -m x"))), /bypass hooks/);
    assert.match(denied(host, await hook(host, writePayload(host, repo, ".claude/settings.json"))), /HarnessKit or host configuration/);
    assert.match(denied(host, await hook(host, shellPayload(host, repo, "rm -rf .harness"))), /HarnessKit or host configuration/);
    allowed(await hook(host, writePayload(host, repo, "src/math.js")));
    allowed(await hook(host, shellPayload(host, repo, "npm test")));
  }
  assert.equal(readFileSync(join(repo, ".harness/runs/hooked/journal.jsonl"), "utf8"), journal, "the hook journals nothing");

  // Once the run ends there is no active run.
  await m.finish("hooked", "f1", "test over");
  allowed(await hook("claude-code", writePayload("claude-code", repo, "test/add.test.js")));
  rmSync(repo, { recursive: true, force: true });
});

test("hook: a broken payload or run fails open where the host requires it", async () => {
  const repo = codingFixture();
  // Copilot fails closed on any non-zero exit, which would stall every tool: answer 0 and warn.
  const copilot = await preToolHook("copilot", "{not json", { cwd: repo });
  assert.equal(copilot.exitCode, 0);
  assert.equal(copilot.stdout, "");
  assert.match(copilot.stderr, /harnesskit hook: .*not valid JSON/);
  // Claude Code treats exit codes other than 2 as a non-blocking error: report it and let the call through.
  const claude = await preToolHook("claude-code", "{not json", { cwd: repo });
  assert.equal(claude.exitCode, 1);
  assert.match(claude.stderr, /not valid JSON/);
  // An active.json for a harness this CLI does not serve: warn, no decision.
  const m = new SessionManager({ root: repo, redaction: false });
  await m.start("coding", { task: TASK }, "r");
  writeFileSync(join(repo, ".harness/active.json"), JSON.stringify({ run_id: "r", harness: "mystery", phase: "x", label: "x", attempt: 1, state: "active" }));
  const unknown = await preToolHook("cursor", JSON.stringify(writePayload("cursor", repo, "src/math.js")), { cwd: repo });
  assert.equal(unknown.exitCode, 0);
  assert.equal(unknown.stdout, "");
  assert.match(unknown.stderr, /harness "mystery" is not served/);
  rmSync(repo, { recursive: true, force: true });
});

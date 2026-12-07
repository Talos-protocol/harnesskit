import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { serveConfig } from "../src/commands/host.ts";
import { webSources } from "../src/commands/run.ts";
import { defaultConfig, validateConfig } from "../src/lib/config.ts";
import { cleanup, cli, tempDir } from "./helpers.ts";

/** harnesskit.json `github.repo` and `search.order`, and where they go (serve's resource factories, run research). */

test("github.repo and search.order are valid config keys, checked for shape", () => {
  assert.deepEqual(validateConfig({ ...defaultConfig(), github: { repo: "octo/widgets" }, search: { order: ["tavily", "brave"] } }), []);
  assert.deepEqual(validateConfig({ ...defaultConfig(), github: {}, search: {} }), []);
  const bad = validateConfig({ ...defaultConfig(), github: { repo: "widgets", token: "x" }, search: { order: "brave" } });
  assert.ok(bad.some((p) => /"github\.repo" must be "owner\/name"/.test(p)), bad.join("\n"));
  assert.ok(bad.some((p) => /"github": unknown key "token"/.test(p)), bad.join("\n"));
  assert.ok(bad.some((p) => /"search\.order" must be a list of provider ids/.test(p)), bad.join("\n"));
  assert.ok(validateConfig({ ...defaultConfig(), search: { order: ["Brave Search"] } }).some((p) => /search\.order/.test(p)));
  assert.ok(validateConfig({ ...defaultConfig(), github: "octo/widgets" }).some((p) => /"github" must be an object/.test(p)));
});

test("serve gets models, openaiCompatible, github.repo and search.order from harnesskit.json", () => {
  const dir = tempDir("serve-config");
  assert.equal(serveConfig(dir).config, undefined, "no file: serve reads its own default");
  writeFileSync(join(dir, "harnesskit.json"), JSON.stringify({ ...defaultConfig(), github: { repo: "octo/widgets" }, search: { order: ["exa", "brave"] } }));
  const { config, warning } = serveConfig(dir);
  assert.equal(warning, undefined);
  assert.deepEqual(config, { models: defaultConfig().models, github: { repo: "octo/widgets" }, search: { order: ["exa", "brave"] } });

  writeFileSync(join(dir, "harnesskit.json"), JSON.stringify({ ...defaultConfig(), github: { repo: "nope" } }));
  const bad = serveConfig(dir);
  assert.equal(bad.config, undefined, "an invalid file is not passed on");
  assert.match(bad.warning ?? "", /github\.repo/);
  cleanup(dir);
});

test("run research without --sources searches the web in search.order", async () => {
  const keys = { BRAVE_API_KEY: "b", EXA_API_KEY: "e" };
  const w = await webSources({ ...defaultConfig(), search: { order: ["exa", "brave"] } }, keys);
  assert.equal(w.label, "web search: exa → brave");
  assert.equal(typeof w.provider.fetch, "function");
  const env = await webSources(defaultConfig(), keys);
  assert.equal(env.label, "web search: brave → exa");

  const dir = tempDir("research-web");
  const r = cli(["run", "research", "--question", "What changed in Node 26?", "--cwd", dir], { env: { BRAVE_API_KEY: undefined, TAVILY_API_KEY: undefined, EXA_API_KEY: undefined, SEARXNG_URL: undefined, HARNESSKIT_WEB_SEARCH: undefined } });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /needs --sources, or a web search key/);
  assert.match(r.stderr, /BRAVE_API_KEY/);
  cleanup(dir);
});

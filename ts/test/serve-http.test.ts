import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { request } from "node:http";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { serveHttp, TOOL_NAMES } from "../src/serve/index.ts";
import { lookup, tempRepo, tinyHarness } from "./serve-helpers.ts";

/* Streamable HTTP: loopback by default, bearer token when set, required off loopback. */

const connect = async (url: string, token?: string) => {
  const client = new Client({ name: "http-test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}));
  return client;
};

test("http: stateless Streamable HTTP on 127.0.0.1, state on disk across requests", async () => {
  const repo = tempRepo("serve-http");
  const h = await serveHttp({ root: repo, port: 0, harnesses: lookup({ tiny: tinyHarness(repo) }), redaction: false });
  assert.match(h.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  const client = await connect(h.url);
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name), [...TOOL_NAMES]);
  const opened = (await client.callTool({ name: "hk_open", arguments: { harness: "tiny", input: { task: "t" }, run_id: "h1" } })) as unknown as { structuredContent: { phase: string } };
  assert.equal(opened.structuredContent.phase, "draft");
  const status = (await client.callTool({ name: "hk_status", arguments: { run_id: "h1" } })) as unknown as { structuredContent: { run_id: string } };
  assert.equal(status.structuredContent.run_id, "h1");
  await client.close();

  // DNS rebinding: a foreign Host header is refused.
  const forged = await new Promise<number>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: h.port, path: "/mcp", method: "POST", headers: { Host: "evil.example", "content-type": "application/json" } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end("{}");
  });
  assert.equal(forged, 403);
  await h.close();
  rmSync(repo, { recursive: true, force: true });
});

test("http: a bearer token is enforced when set, and required off loopback", async () => {
  const repo = tempRepo("serve-http-auth");
  const h = await serveHttp({ root: repo, port: 0, token: "s3cret", harnesses: lookup({ tiny: tinyHarness(repo) }) });
  const anon = await fetch(h.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(anon.status, 401);
  assert.match(anon.headers.get("www-authenticate") ?? "", /Bearer/);
  await assert.rejects(connect(h.url, "wrong"));
  const client = await connect(h.url, "s3cret");
  assert.equal((await client.listTools()).tools.length, TOOL_NAMES.length);
  await client.close();
  await h.close();

  const saved = process.env["HARNESSKIT_MCP_TOKEN"];
  delete process.env["HARNESSKIT_MCP_TOKEN"];
  await assert.rejects(serveHttp({ root: repo, port: 0, host: "0.0.0.0" }), /without a bearer token: set HARNESSKIT_MCP_TOKEN/);
  if (saved !== undefined) process.env["HARNESSKIT_MCP_TOKEN"] = saved;
  rmSync(repo, { recursive: true, force: true });
});

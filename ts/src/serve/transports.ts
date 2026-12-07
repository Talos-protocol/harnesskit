import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "./server.ts";
import { SessionManager, type SessionManagerOptions } from "./sessions.ts";

/** The env var that holds the bearer token for the HTTP transport. Required when binding to a non-loopback address. */
export const TOKEN_ENV = "HARNESSKIT_MCP_TOKEN";

export type ServeOptions = SessionManagerOptions & { version?: string };

/** Serve over stdio (what every host's `command`/`args` entry starts). Resolves when the transport closes. */
export async function serveStdio(opts: ServeOptions): Promise<void> {
  const server = createMcpServer(new SessionManager(opts), opts.version !== undefined ? { version: opts.version } : {});
  const transport = new StdioServerTransport();
  const closed = new Promise<void>((resolve) => {
    transport.onclose = () => resolve();
  });
  await server.connect(transport);
  await closed;
}

export type HttpServeOptions = ServeOptions & {
  port: number;
  /** Bind address. Default 127.0.0.1. */
  host?: string;
  /** Bearer token. Default: process.env.HARNESSKIT_MCP_TOKEN. Required off loopback. */
  token?: string;
};

export type HttpHandle = { url: string; port: number; close(): Promise<void> };

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * Serve over Streamable HTTP at `/mcp`, stateless (no MCP session ids: every
 * request carries its run_id, and run state is on disk). Loopback by default,
 * with Host-header checking against DNS rebinding. Any other bind address
 * needs a bearer token; with a token set, every request must present it.
 */
export async function serveHttp(opts: HttpServeOptions): Promise<HttpHandle> {
  const host = opts.host ?? "127.0.0.1";
  const token = opts.token ?? process.env[TOKEN_ENV] ?? undefined;
  const loopback = LOOPBACK.has(host);
  if (!loopback && !token) throw new Error(`Refusing to serve on ${host} without a bearer token: set ${TOKEN_ENV}, or bind to 127.0.0.1.`);
  const manager = new SessionManager(opts);
  let port = opts.port;

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/mcp") return send(res, 404, "Not found: the MCP endpoint is /mcp.");
      if (loopback && !allowedHost(req.headers.host, port)) return send(res, 403, "Forbidden host.");
      if (token && !bearerOk(req.headers.authorization, token)) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="harnesskit"');
        return send(res, 401, `Unauthorized: send "Authorization: Bearer <${TOKEN_ENV}>".`);
      }
      const server = createMcpServer(manager, opts.version !== undefined ? { version: opts.version } : {});
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      if (!res.headersSent) send(res, 500, err instanceof Error ? err.message : String(err));
    }
  };

  const http: HttpServer = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(opts.port, host, () => resolve());
  });
  port = (http.address() as AddressInfo).port;
  const shown = host.includes(":") ? `[${host}]` : host;
  return {
    url: `http://${shown}:${port}/mcp`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  };
}

function send(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

function allowedHost(header: string | undefined, port: number): boolean {
  if (!header) return false;
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(header.toLowerCase());
}

function bearerOk(header: string | undefined, token: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!m) return false;
  const a = Buffer.from(m[1]!.trim());
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

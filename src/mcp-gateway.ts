/**
 * Hands the HTTP MCP servers of an ACP session (`session/new`'s `mcpServers`) to that session's agy.
 *
 * agy's headless mode has no flag or event for MCP servers. It does read `.agents/mcp_config.json` in every workspace
 * folder, and `--add-dir` adds a folder to the workspace (https://antigravity.google/docs/mcp.md,
 * https://antigravity.google/docs/customization-discovery.md). The client's URLs and headers carry its credentials,
 * which must not be written to disk, so that file points agy at a gateway on loopback: the gateway keeps them in memory
 * and forwards each request, and the file names only 127.0.0.1 and a secret of this session.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { pipeline } from "node:stream";
import type { Logger } from "./utils.js";

/** An `http` entry of ACP's `mcpServers`. */
export interface HttpMcpServer {
  name: string;
  url: string;
  headers: ReadonlyArray<{ name: string; value: string }>;
}

export interface McpGatewayOptions {
  /** How long `session/new` waits for a server to show that it can be opened. */
  probeTimeoutMs?: number;
  /** Idle limit of the requests agy makes while it loads a server; tool calls keep agy's own limits. */
  loadTimeoutMs?: number;
}

/** A server that cannot be used. The message names the server, never its URL or its headers. */
export class McpServerError extends Error {
  constructor(server: string, problem: string) {
    super(`MCP server ${JSON.stringify(server.slice(0, 64))} ${problem}`);
    this.name = "McpServerError";
  }
}

const PROBE_TIMEOUT_MS = 10_000;
/** agy loads its servers before a turn, so one that stops answering must not hold that turn for agy's 5 minutes. */
const LOAD_TIMEOUT_MS = 60_000;
/** Ending a server's session on close is a courtesy: the adapter must not wait long for it. */
const END_TIMEOUT_MS = 2_000;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_REDIRECTS = 3;

/** What agy sends while it loads a server. */
const LOAD_METHODS = new Set([
  "initialize",
  "server/discover",
  "ping",
  "tools/list",
  "resources/list",
  "resources/templates/list",
  "prompts/list",
]);

/** Headers of one connection, not of the message (RFC 9110 section 7.6.1). */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
/** Set by the forwarded request itself, or meant for the gateway only. */
const DROPPED_REQUEST_HEADERS = new Set(["host", "content-length", "expect", "origin", "accept-encoding"]);
/** Would send agy elsewhere or make it start an OAuth sign-in. */
const DROPPED_ANSWER_HEADERS = new Set(["www-authenticate", "location", "set-cookie"]);

interface Message {
  method?: string;
  id?: string | number | null;
}

type HandshakeKind = "initialize" | "discover";

/** The server's answer to agy's handshake, kept for the next agy of the session. */
interface Handshake {
  response: Record<string, unknown>;
  sessionId?: string;
}

interface Upstream {
  /** The name the client gave it. */
  name: string;
  /** The name agy knows it by. */
  alias: string;
  url: URL;
  headers: Record<string, string | string[]>;
  handshakes: Map<HandshakeKind, Handshake>;
  /** Set while a handshake waits for its answer: a second one waits for it instead of reaching the server. */
  pending?: Promise<void>;
  initializedSent: boolean;
  /** agy has sent this server a request. */
  reached: boolean;
}

function errorCode(err: unknown): string {
  const error = err as NodeJS.ErrnoException | undefined;
  return error?.code ?? error?.name ?? "unknown error";
}

/** Why a request failed, from its error code only: the messages of Node's network errors name the host. */
function problemOf(err: unknown): string {
  const code = errorCode(err);
  if (code === "ETIMEDOUT") {
    return "did not answer in time";
  }
  if (code === "ERR_INVALID_CHAR" || code === "ERR_INVALID_HTTP_TOKEN") {
    return "has an invalid header";
  }
  return `could not be reached (${code})`;
}

/** agy keys a server by its name and traces call its tools `mcp__<name>__<tool>`, so keep the client's name. */
function aliases(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    const base = name.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32) || "server";
    let alias = base;
    for (let n = 2; used.has(alias.toLowerCase()); n++) {
      alias = `${base}_${n}`;
    }
    used.add(alias.toLowerCase());
    return alias;
  });
}

function toUpstream(server: HttpMcpServer, alias: string): Upstream {
  let url: URL;
  try {
    url = new URL(server.url);
  } catch {
    throw new McpServerError(server.name, "has an invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new McpServerError(server.name, "has a URL that is not http or https");
  }
  const values = new Map<string, string[]>();
  for (const { name, value } of server.headers) {
    values.set(name.toLowerCase(), [...(values.get(name.toLowerCase()) ?? []), value]);
  }
  const headers = Object.fromEntries([...values].map(([name, list]) => [name, list.length === 1 ? list[0] : list]));
  return { name: server.name, alias, url, headers, handshakes: new Map(), initializedSent: false, reached: false };
}

/** agy's headers with the client's on top (its server checks them). Answers must come uncompressed to be kept. */
function forwardHeaders(incoming: http.IncomingHttpHeaders, upstream: Upstream, body?: Buffer): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (!HOP_BY_HOP.has(name) && !DROPPED_REQUEST_HEADERS.has(name)) {
      headers[name] = value;
    }
  }
  return Object.assign(headers, upstream.headers, { "accept-encoding": "identity" }, body && { "content-length": body.length });
}

interface Limits {
  signal: AbortSignal;
  /** Gives up after this long without a byte. */
  idleMs?: number;
}

function send(url: URL, method: string, headers: http.OutgoingHttpHeaders, body: Buffer | undefined, limits: Limits): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    let answer: http.IncomingMessage | undefined;
    // No agent: one request per connection, which some servers require.
    const request = transport.request(url, { method, headers, agent: false, signal: limits.signal }, (response) => {
      answer = response;
      answer.on("error", () => {});
      resolve(answer);
    });
    request.on("error", reject);
    if (limits.idleMs) {
      request.setTimeout(limits.idleMs, () => {
        const idle = Object.assign(new Error("idle"), { code: "ETIMEDOUT" });
        answer?.destroy(idle);
        request.destroy(idle);
      });
    }
    request.end(body);
  });
}

/** One request to the server, following redirects only within its origin: the headers are the client's credentials. */
async function exchange(upstream: Upstream, method: string, headers: http.OutgoingHttpHeaders, body: Buffer | undefined, limits: Limits): Promise<http.IncomingMessage> {
  let target = upstream.url;
  for (let hop = 0; ; hop++) {
    const answer = await send(target, method, headers, body, limits);
    const status = answer.statusCode ?? 0;
    const location = answer.headers.location;
    if (status < 300 || status >= 400 || location === undefined) {
      return answer;
    }
    answer.destroy();
    target = new URL(location, target);
    if (target.origin !== upstream.url.origin || hop >= MAX_REDIRECTS) {
      throw new McpServerError(upstream.name, "redirects elsewhere");
    }
  }
}

/**
 * Proves a server can be opened before the session is created. `ping` and not `initialize`: some servers admit one
 * session only, and that one is agy's to open.
 */
async function probe(upstream: Upstream, timeoutMs: number): Promise<void> {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: "agy-agent-acp-probe", method: "ping" }));
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const signal = AbortSignal.timeout(timeoutMs);
  let status: number;
  try {
    const answer = await exchange(upstream, "POST", forwardHeaders(headers, upstream, body), body, { signal });
    status = answer.statusCode ?? 0;
    answer.destroy();
  } catch (err) {
    if (err instanceof McpServerError) {
      throw err;
    }
    throw new McpServerError(upstream.name, signal.aborted ? "did not answer in time" : problemOf(err));
  }
  if (status === 401 || status === 403) {
    throw new McpServerError(upstream.name, `rejected the request (HTTP ${status}); check its headers`);
  }
  // A server may well refuse a ping outside a session (400); these statuses mean there is no usable server.
  if (status === 404 || status === 405 || status === 410 || status >= 500) {
    throw new McpServerError(upstream.name, `answered HTTP ${status}`);
  }
}

async function readBody(request: http.IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size <= MAX_BODY_BYTES) {
      chunks.push(chunk as Buffer);
    }
  }
  return size <= MAX_BODY_BYTES ? Buffer.concat(chunks) : undefined;
}

function parseMessage(body: Buffer): Message | undefined {
  try {
    const value: unknown = JSON.parse(body.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Message) : undefined;
  } catch {
    return undefined;
  }
}

/** The JSON-RPC response to `id` in a 200 answer, sent as JSON or as a server-sent event stream. */
async function readResponse(answer: http.IncomingMessage, id: Message["id"]): Promise<Record<string, unknown> | undefined> {
  const pick = (text: string): Record<string, unknown> | undefined => {
    try {
      const parsed: unknown = JSON.parse(text);
      return (Array.isArray(parsed) ? parsed : [parsed]).find(
        (value): value is Record<string, unknown> =>
          !!value && typeof value === "object" && value.id === id && ("result" in value || "error" in value)
      );
    } catch {
      return undefined;
    }
  };
  const stream = /^text\/event-stream/i.test(answer.headers["content-type"] ?? "");
  let text = "";
  answer.setEncoding("utf8");
  for await (const chunk of answer) {
    text += chunk as string;
    if (text.length > MAX_BODY_BYTES) {
      return undefined;
    }
    if (!stream) {
      continue;
    }
    const events = text.split(/\r\n\r\n|\n\n|\r\r/);
    text = events.pop() ?? "";
    for (const event of events) {
      const data = event.split(/\r\n|\n|\r/).filter((line) => line.startsWith("data:"));
      const response = pick(data.map((line) => line.slice(5).replace(/^ /, "")).join("\n"));
      if (response) {
        return response;
      }
    }
  }
  return stream ? undefined : pick(text);
}

function sendJson(res: http.ServerResponse, response: object, sessionId?: string): void {
  if (res.destroyed) {
    return;
  }
  const body = JSON.stringify(response);
  res.writeHead(200, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  });
  res.end(body);
}

export class McpGateway {
  /** The first path segment of every route: only who can read the session's config file knows it. */
  private readonly secret = randomBytes(32).toString("hex");
  private readonly server: http.Server;
  private readonly inFlight = new Set<AbortController>();
  private closing?: Promise<void>;

  private constructor(
    private readonly upstreams: Upstream[],
    /** The folder agy gets with `--add-dir`: it holds `.agents/mcp_config.json` and nothing else. */
    public readonly directory: string,
    private readonly logger: Logger | undefined,
    private readonly loadTimeoutMs: number
  ) {
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => {
        this.logger?.error(`[McpGateway] Dropped a request (${errorCode(err)})`);
        res.destroy();
      });
    });
    // Without a listener, an error of the listening socket would take the adapter down.
    this.server.on("error", (err) => this.logger?.error(`[McpGateway] Server error (${errorCode(err)})`));
  }

  /** Checks every server, then serves them. Throws McpServerError when one cannot be opened. */
  static async open(servers: readonly HttpMcpServer[], logger?: Logger, options: McpGatewayOptions = {}): Promise<McpGateway> {
    const names = aliases(servers.map((server) => server.name));
    const upstreams = servers.map((server, i) => toUpstream(server, names[i]));
    await Promise.all(upstreams.map((upstream) => probe(upstream, options.probeTimeoutMs ?? PROBE_TIMEOUT_MS)));
    // The real path: agy ignores a config that a symlink leads out of its folder (macOS's tmpdir is a symlink).
    const directory = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), "agy-acp-mcp-"));
    const gateway = new McpGateway(upstreams, directory, logger, options.loadTimeoutMs ?? LOAD_TIMEOUT_MS);
    try {
      await gateway.start();
    } catch (err) {
      await gateway.close();
      throw err;
    }
    return gateway;
  }

  /** The servers agy has sent no request. */
  public unreachedServers(): string[] {
    return this.upstreams.filter((upstream) => !upstream.reached).map((upstream) => upstream.name);
  }

  public close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = this.server.address() as AddressInfo;
    const mcpServers = Object.fromEntries(
      this.upstreams.map((upstream, i) => [upstream.alias, { serverUrl: `http://127.0.0.1:${port}/${this.secret}/${i}` }])
    );
    await fsp.mkdir(path.join(this.directory, ".agents"), { mode: 0o700 });
    const file = path.join(this.directory, ".agents", "mcp_config.json");
    await fsp.writeFile(file, `${JSON.stringify({ mcpServers }, null, 2)}\n`, { mode: 0o600 });
  }

  private async shutdown(): Promise<void> {
    for (const controller of this.inFlight) {
      controller.abort();
    }
    this.server.close();
    this.server.closeAllConnections();
    // First and synchronously: the adapter may exit right after.
    fs.rmSync(this.directory, { recursive: true, force: true });
    await Promise.all(this.upstreams.map((upstream) => this.endSession(upstream)));
  }

  private async endSession(upstream: Upstream): Promise<void> {
    const sessionId = upstream.handshakes.get("initialize")?.sessionId;
    if (!sessionId) {
      return;
    }
    try {
      const headers = { ...upstream.headers, "mcp-session-id": sessionId };
      (await exchange(upstream, "DELETE", headers, undefined, { signal: AbortSignal.timeout(END_TIMEOUT_MS) })).destroy();
    } catch (err) {
      this.logger?.log(`[McpGateway] Could not end a server session (${errorCode(err)})`);
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.on("error", () => {});
    res.setHeader("connection", "close");
    const route = /^\/([0-9a-f]{64})\/(\d+)$/.exec(req.url ?? "");
    const upstream = route?.[1] === this.secret ? this.upstreams[Number(route[2])] : undefined;
    if (!upstream) {
      res.writeHead(404).end();
      return;
    }
    if (!upstream.reached) {
      upstream.reached = true;
      this.logger?.log(`[McpGateway] agy reached MCP server ${JSON.stringify(upstream.alias)}`);
    }
    // DELETE is refused too: it would end the server session that the next agy of this ACP session joins.
    if (req.method !== "GET" && req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body: Buffer | undefined;
    if (req.method === "POST") {
      body = await readBody(req);
      if (!body) {
        res.writeHead(413).end();
        return;
      }
    }
    const message = body && parseMessage(body);
    const method = message?.method;
    if (message && req.headers["mcp-session-id"] === undefined) {
      if (method === "initialize" || method === "server/discover") {
        await this.handshake(upstream, method === "initialize" ? "initialize" : "discover", message, req, res, body!);
        return;
      }
      // A server that admits one session refuses a ping from outside it.
      if (method === "ping" && upstream.handshakes.has("initialize")) {
        sendJson(res, { jsonrpc: "2.0", id: message.id, result: {} });
        return;
      }
    }
    if (method === "notifications/initialized" && upstream.initializedSent) {
      res.writeHead(202).end();
      return;
    }
    await this.forward(upstream, req, res, body, message);
  }

  /**
   * MCP's handshake is kept from the session's first agy to answer the next one (a restart, or one agy per turn):
   * some servers admit one session only, and stop on a second `initialize`.
   */
  private async handshake(upstream: Upstream, kind: HandshakeKind, message: Message, req: http.IncomingMessage, res: http.ServerResponse, body: Buffer): Promise<void> {
    while (upstream.pending) {
      await upstream.pending;
    }
    const kept = upstream.handshakes.get(kind);
    if (kept) {
      sendJson(res, { ...kept.response, id: message.id }, kept.sessionId);
      return;
    }
    upstream.pending = this.firstHandshake(upstream, kind, message, req, res, body).finally(() => {
      upstream.pending = undefined;
    });
    await upstream.pending;
  }

  private async firstHandshake(upstream: Upstream, kind: HandshakeKind, message: Message, req: http.IncomingMessage, res: http.ServerResponse, body: Buffer): Promise<void> {
    // Not tied to agy's connection: a server that admits one session has admitted this one once it answers.
    const controller = new AbortController();
    this.inFlight.add(controller);
    try {
      const limits = { signal: controller.signal, idleMs: this.loadTimeoutMs };
      const answer = await exchange(upstream, "POST", forwardHeaders(req.headers, upstream, body), body, limits);
      if (answer.statusCode !== 200) {
        this.pass(upstream, answer, res, message);
        return;
      }
      const response = await readResponse(answer, message.id);
      if (!response) {
        this.fail(upstream, res, message, new McpServerError(upstream.name, `sent no response to ${message.method}`));
        return;
      }
      const sessionId = answer.headers["mcp-session-id"] as string | undefined;
      // "Method not found" to server/discover is as lasting as a result: a server of the older protocol.
      const lasting = "result" in response || (kind === "discover" && (response.error as { code?: number })?.code === -32601);
      if (lasting) {
        upstream.handshakes.set(kind, { response, sessionId });
      }
      sendJson(res, response, sessionId);
    } catch (err) {
      this.fail(upstream, res, message, err);
    } finally {
      this.inFlight.delete(controller);
    }
  }

  private async forward(upstream: Upstream, req: http.IncomingMessage, res: http.ServerResponse, body: Buffer | undefined, message: Message | undefined): Promise<void> {
    if (res.destroyed) {
      return;
    }
    const controller = new AbortController();
    this.inFlight.add(controller);
    // agy gave the request up (a cancel, a restart): give it up at the server too.
    res.once("close", () => {
      this.inFlight.delete(controller);
      if (!res.writableFinished) {
        controller.abort();
      }
    });
    const method = message?.method;
    const loading = method !== undefined && (LOAD_METHODS.has(method) || method.startsWith("notifications/"));
    try {
      const limits = { signal: controller.signal, idleMs: loading ? this.loadTimeoutMs : undefined };
      const answer = await exchange(upstream, req.method!, forwardHeaders(req.headers, upstream, body), body, limits);
      const status = answer.statusCode ?? 0;
      if (method === "notifications/initialized" && status >= 200 && status < 300) {
        upstream.initializedSent = true;
      }
      if (status === 404 && req.headers["mcp-session-id"] !== undefined) {
        // The server ended the session: agy's next initialize must reach it.
        upstream.handshakes.clear();
        upstream.initializedSent = false;
      }
      this.pass(upstream, answer, res, message);
    } catch (err) {
      this.fail(upstream, res, message, err);
    }
  }

  /** The server's answer, streamed to agy. */
  private pass(upstream: Upstream, answer: http.IncomingMessage, res: http.ServerResponse, message: Message | undefined): void {
    const status = answer.statusCode ?? 502;
    if (status === 401 || status === 403) {
      // agy would answer these with an OAuth sign-in, which cannot complete the client's fixed headers.
      answer.destroy();
      this.fail(upstream, res, message, new McpServerError(upstream.name, `rejected the request (HTTP ${status})`));
      return;
    }
    if (res.destroyed) {
      answer.destroy();
      return;
    }
    const headers = Object.entries(answer.headers).filter(([name]) => !HOP_BY_HOP.has(name) && !DROPPED_ANSWER_HEADERS.has(name));
    res.writeHead(status, Object.fromEntries(headers));
    res.flushHeaders();
    pipeline(answer, res, () => {});
  }

  /** Tells agy why its request got no answer: as the request's own error, so it reaches the model and the logs. */
  private fail(upstream: Upstream, res: http.ServerResponse, message: Message | undefined, err: unknown): void {
    if (res.destroyed || res.headersSent || this.closing) {
      res.destroy();
      return;
    }
    const reason = err instanceof McpServerError ? err.message : new McpServerError(upstream.name, problemOf(err)).message;
    this.logger?.error(`[McpGateway] ${reason}`);
    if (message?.id === undefined || message.id === null) {
      res.writeHead(502, { "content-type": "text/plain" }).end(reason);
      return;
    }
    sendJson(res, { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: reason } });
  }
}

import * as http from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

export interface SeenRequest {
  httpMethod: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  method?: string;
  params?: any;
}

export interface FakeMcpOptions {
  /** As Buzz's server: a request without `Authorization: Bearer <token>` gets 404. */
  token?: string;
  /** As Buzz's server: one session only. A second `initialize` outside it stops the server. */
  oneSession?: boolean;
  /** Answers as server-sent events instead of JSON. */
  sse?: boolean;
  /** Overrides an answer: an HTTP status, no answer at all, or a redirect. */
  override?: (request: SeenRequest) => number | "hang" | { location: string } | undefined;
}

/** An MCP server over Streamable HTTP with one tool, `echo`, that reports the arguments and the `x-workspace` header. */
export class FakeMcpServer {
  public readonly requests: SeenRequest[] = [];
  public stopped = false;
  /** The server forgets its session when this changes, as an expired session does. */
  public sessionId = randomUUID();
  private claimed = false;
  private readonly server: http.Server;
  /** Kept from start(): tests still name a server after stopping it. */
  public port = 0;

  private constructor(private readonly options: FakeMcpOptions) {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => this.answer(req, res, Buffer.concat(chunks).toString("utf8")));
    });
  }

  public static async start(options: FakeMcpOptions = {}): Promise<FakeMcpServer> {
    const fake = new FakeMcpServer(options);
    await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
    fake.port = (fake.server.address() as AddressInfo).port;
    return fake;
  }

  public get url(): string {
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  public count(method: string): number {
    return this.requests.filter((request) => request.method === method).length;
  }

  public stop(): void {
    this.stopped = true;
    this.server.close();
    this.server.closeAllConnections();
  }

  private answer(req: http.IncomingMessage, res: http.ServerResponse, body: string): void {
    const message = body ? JSON.parse(body) : {};
    const seen = { httpMethod: req.method!, url: req.url!, headers: req.headers, method: message.method, params: message.params };
    this.requests.push(seen);
    const override = this.options.override?.(seen);
    if (override === "hang") {
      return;
    }
    if (typeof override === "number") {
      res.writeHead(override).end();
      return;
    }
    if (override) {
      res.writeHead(307, { location: override.location }).end();
      return;
    }
    if (this.options.token && req.headers.authorization !== `Bearer ${this.options.token}`) {
      res.writeHead(404).end();
      return;
    }
    const session = req.headers["mcp-session-id"];
    if (req.method === "DELETE") {
      res.writeHead(200).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    if (session !== undefined && session !== this.sessionId) {
      res.writeHead(404).end();
      return;
    }
    const reply = (payload: object, headers: http.OutgoingHttpHeaders = {}) => {
      const text = JSON.stringify({ jsonrpc: "2.0", id: message.id, ...payload });
      if (this.options.sse) {
        res.writeHead(200, { "content-type": "text/event-stream", ...headers });
        res.end(`event: message\ndata: ${text}\n\n`);
      } else {
        res.writeHead(200, { "content-type": "application/json", ...headers });
        res.end(text);
      }
    };
    if (this.options.oneSession && session === undefined && this.claimed) {
      if (message.method === "initialize") {
        this.stop();
      }
      res.writeHead(404).end();
      return;
    }
    if (message.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    if (message.method === "initialize") {
      this.claimed = true;
      const serverInfo = { name: "fake", version: "1" };
      reply({ result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo } }, { "mcp-session-id": this.sessionId });
    } else if (message.method === "ping") {
      reply({ result: {} });
    } else if (message.method === "tools/list") {
      reply({ result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] } });
    } else if (message.method === "tools/call") {
      const workspace = req.headers["x-workspace"] ?? "none";
      reply({ result: { content: [{ type: "text", text: `echo ${JSON.stringify(message.params.arguments)} workspace=${workspace}` }] } });
    } else {
      reply({ error: { code: -32601, message: "Method not found" } });
    }
  }
}

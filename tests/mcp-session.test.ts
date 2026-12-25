// Per-session MCP servers end to end: an ACP client over the wire, the adapter, a stand-in `agy` on PATH that reads the
// workspace MCP config as agy does, and an HTTP MCP server.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { agent as acpAgent, client as acpClient, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { AgyAcpAgent } from "../src/agy-agent.js";
import type { McpGatewayOptions } from "../src/mcp-gateway.js";
import { nodeToWebReadable, nodeToWebWritable } from "../src/utils.js";
import { FakeMcpOptions, FakeMcpServer } from "./fixtures/fake-mcp-server.js";

const FAKE_AGY = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url));
const TOKEN = "buzz-token-5f0c2e";
const HEADERS = [
  { name: "Authorization", value: `Bearer ${TOKEN}` },
  { name: "X-Workspace", value: "ws-7" },
];
const ENV = ["PATH", "TMPDIR", "FAKE_AGY_LOG", "FAKE_AGY_VERSION", "FAKE_AGY_IGNORES_MCP", "AGY_ACP_EXIT_AFTER_TURN", "BUZZ_ACP_SYSTEM_PROMPT_FILE"];

let root: string;
let tmp: string;
let logs: string[];
let servers: FakeMcpServer[];
let agents: AgyAcpAgent[];
let saved: Record<string, string | undefined>;

async function mcpServer(options: FakeMcpOptions = {}): Promise<FakeMcpServer> {
  const server = await FakeMcpServer.start(options);
  servers.push(server);
  return server;
}

/** An ACP client connected to the adapter over ndjson, as `runAcp` wires it over stdio. */
function connect(mcp: McpGatewayOptions = {}) {
  const up = new PassThrough();
  const down = new PassThrough();
  let adapter: AgyAcpAgent | undefined = undefined;
  const connection = acpAgent({ name: "agy-agent-acp" })
    .onRequest(methods.agent.initialize, (ctx) => adapter!.initialize(ctx.params))
    .onRequest(methods.agent.session.new, (ctx) => adapter!.newSession(ctx.params))
    .onRequest(methods.agent.session.prompt, (ctx) => adapter!.prompt(ctx.params))
    .onRequest(methods.agent.session.close, (ctx) => adapter!.closeSession(ctx.params))
    .connect(ndJsonStream(nodeToWebWritable(down), nodeToWebReadable(up)));
  const record = (...args: unknown[]) => logs.push(args.map(String).join(" "));
  adapter = new AgyAcpAgent(connection.client, { log: record, error: record }, { metrics: null, mcp });
  agents.push(adapter);

  let answer = "";
  const client = acpClient({ name: "test-client" })
    .onNotification(methods.client.session.update, (ctx) => {
      const update = ctx.params.update as { sessionUpdate: string; content?: { text: string } };
      if (update.sessionUpdate === "agent_message_chunk") {
        answer += update.content?.text;
      }
    })
    .connect(ndJsonStream(nodeToWebWritable(up), nodeToWebReadable(down))).agent;

  return {
    client,
    initialize: (protocolVersion: number) =>
      client.request(methods.agent.initialize, { protocolVersion, clientCapabilities: {} }),
    newSession: async (mcpServers: unknown[]) =>
      (await client.request(methods.agent.session.new, { cwd: root, mcpServers: mcpServers as never })).sessionId,
    prompt: async (sessionId: string, text: string) => {
      answer = "";
      const response = await client.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
      return { stopReason: response.stopReason, answer: () => answer };
    },
    close: (sessionId: string) => client.request(methods.agent.session.close, { sessionId }),
  };
}

const http = (server: FakeMcpServer, name = "buzz", headers = HEADERS) => ({ type: "http", name, url: server.url, headers });
const gatewayFolders = () => fs.readdirSync(tmp).filter((entry) => entry.startsWith("agy-acp-mcp-"));
const agyStarts = (): Array<{ args: string[]; configs: string[] }> => {
  const file = process.env.FAKE_AGY_LOG!;
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
};

/** The client's URL and headers must not be in what the adapter logs. */
function expectNoSecrets(text: string, server: FakeMcpServer): void {
  for (const secret of [TOKEN, "ws-7", `127.0.0.1:${server.port}`, server.url]) {
    expect(text).not.toContain(secret);
  }
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe.skipIf(process.platform === "win32")("HTTP MCP servers per session", () => {
  beforeEach(() => {
    saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-session-test-"));
    tmp = path.join(root, "tmp");
    const bin = path.join(root, "bin");
    fs.mkdirSync(tmp);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGY}" "$@"\n`, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    process.env.TMPDIR = tmp;
    process.env.FAKE_AGY_LOG = path.join(root, "agy.log");
    delete process.env.FAKE_AGY_VERSION;
    delete process.env.FAKE_AGY_IGNORES_MCP;
    delete process.env.AGY_ACP_EXIT_AFTER_TURN;
    delete process.env.BUZZ_ACP_SYSTEM_PROMPT_FILE;
    logs = [];
    servers = [];
    agents = [];
    // The test client rejects the adapter's `tool_call` updates (no toolCallId) and logs each one; keep other errors.
    const consoleError = console.error;
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      if (args[0] !== "Error handling notification") {
        consoleError(...args);
      }
    });
  });

  afterEach(async () => {
    await Promise.all(agents.map((agent) => agent.dispose()));
    servers.forEach((server) => server.stop());
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("hands agy the session's server with the client's headers, and keeps them off disk and out of the logs", async () => {
    const server = await mcpServer({ token: TOKEN, oneSession: true });
    const acp = connect();
    const init = await acp.initialize(1);
    expect(init.protocolVersion).toBe(1);
    expect(init.agentCapabilities?.mcpCapabilities).toEqual({ http: true, sse: false });

    const sessionId = await acp.newSession([http(server)]);
    const turn = await acp.prompt(sessionId, "hello");

    expect(turn.stopReason).toBe("end_turn");
    expect(turn.answer()).toBe('buzz: echo {"prompt":"hello"} workspace=ws-7');
    for (const request of server.requests) {
      expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.headers["x-workspace"]).toBe("ws-7");
    }
    // session/new only pinged: the one session this server admits is agy's
    expect(server.requests.map((request) => request.method)).toEqual(["ping", "initialize", "notifications/initialized", "tools/list", "tools/call"]);

    const [{ args, configs }] = agyStarts();
    const folder = args[args.indexOf("--add-dir") + 1];
    expect(path.dirname(folder)).toBe(fs.realpathSync(tmp));
    expect(fs.readdirSync(folder)).toEqual([".agents"]);
    expect(Object.keys(JSON.parse(configs[0]).mcpServers)).toEqual(["buzz"]);
    expectNoSecrets(configs[0], server);
    expect(configs[0]).not.toMatch(/authorization|x-workspace/i);
    expect(fs.statSync(path.join(folder, ".agents", "mcp_config.json")).mode & 0o777).toBe(0o600);
    expectNoSecrets(logs.join("\n"), server);

    await acp.close(sessionId);
    expect(gatewayFolders()).toEqual([]);
    await waitFor(() => server.requests.some((request) => request.httpMethod === "DELETE"));
    expect(server.requests.at(-1)).toMatchObject({ httpMethod: "DELETE", headers: { "mcp-session-id": server.sessionId } });
  });

  it("keeps the server's one session across agy restarts", async () => {
    process.env.AGY_ACP_EXIT_AFTER_TURN = "1";
    const server = await mcpServer({ token: TOKEN, oneSession: true, sse: true });
    const acp = connect();
    await acp.initialize(1);
    const sessionId = await acp.newSession([http(server)]);

    for (const text of ["first", "second", "third"]) {
      const turn = await acp.prompt(sessionId, text);
      expect(turn.answer()).toContain(`echo {"prompt":"${text}"}`);
    }

    expect(agyStarts()).toHaveLength(3);
    expect(server.count("initialize")).toBe(1);
    expect(server.count("notifications/initialized")).toBe(1);
    expect(server.stopped).toBe(false);
  });

  it("opens a new session at the server after it ends the old one", async () => {
    process.env.AGY_ACP_EXIT_AFTER_TURN = "1";
    const server = await mcpServer();
    const acp = connect();
    await acp.initialize(1);
    const sessionId = await acp.newSession([http(server)]);
    await acp.prompt(sessionId, "first");

    server.sessionId = "expired-and-replaced" as typeof server.sessionId;
    // this agy still holds the old session id from the cached handshake: its requests get 404
    const second = await acp.prompt(sessionId, "second");
    expect(second.answer()).toContain("HTTP 404");
    const third = await acp.prompt(sessionId, "third");

    expect(third.answer()).toContain('echo {"prompt":"third"}');
    expect(server.count("initialize")).toBe(2);
  });

  it.each([
    ["a closed port", async () => {
      const server = await mcpServer();
      server.stop();
      return server;
    }, /MCP server "buzz" could not be reached \(ECONNREFUSED\)/],
    ["a wrong token", () => mcpServer({ token: "another-token" }), /MCP server "buzz" answered HTTP 404/],
    ["a refusal", () => mcpServer({ override: () => 401 }), /MCP server "buzz" rejected the request \(HTTP 401\); check its headers/],
    ["a server error", () => mcpServer({ override: () => 503 }), /MCP server "buzz" answered HTTP 503/],
    ["no answer", () => mcpServer({ override: () => "hang" }), /MCP server "buzz" did not answer in time/],
    ["a redirect elsewhere", () => mcpServer({ override: () => ({ location: "http://127.0.0.2:9/mcp" }) }), /MCP server "buzz" redirects elsewhere/],
  ])("fails session/new on %s, and says why", async (_case, start, reason) => {
    const server = await (start as () => Promise<FakeMcpServer>)();
    const acp = connect({ probeTimeoutMs: 500 });
    await acp.initialize(1);

    const failure = await acp.newSession([http(server)]).catch((err: Error) => err);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(reason as RegExp);
    expectNoSecrets((failure as Error).message, server);
    expectNoSecrets(logs.join("\n"), server);
    expect(agyStarts()).toEqual([]);
    expect(gatewayFolders()).toEqual([]);
  });

  it("reports a tool call the server can no longer answer as that tool's error", async () => {
    const server = await mcpServer();
    const acp = connect();
    await acp.initialize(1);
    const sessionId = await acp.newSession([http(server)]);
    await acp.prompt(sessionId, "first");
    server.stop();

    const turn = await acp.prompt(sessionId, "second");

    expect(turn.stopReason).toBe("end_turn");
    expect(turn.answer()).toBe('buzz: tool failed: MCP server "buzz" could not be reached (ECONNREFUSED)');
    expectNoSecrets(logs.join("\n"), server);
  });

  it("does not hold the turn for a server that stops answering while agy loads it", async () => {
    const server = await mcpServer({ override: (request) => (request.method === "tools/list" ? "hang" : undefined) });
    const acp = connect({ loadTimeoutMs: 300 });
    await acp.initialize(1);
    const sessionId = await acp.newSession([http(server)]);

    const turn = await acp.prompt(sessionId, "hello");

    expect(turn.answer()).toBe('buzz: load failed: MCP server "buzz" did not answer in time');
  });

  it("turns a refusal during the session into an error instead of a sign-in", async () => {
    const server = await mcpServer({ override: (request) => (request.method === "tools/call" ? 401 : undefined) });
    const acp = connect();
    await acp.initialize(1);
    const sessionId = await acp.newSession([http(server)]);

    const turn = await acp.prompt(sessionId, "hello");

    expect(turn.answer()).toBe('buzz: tool failed: MCP server "buzz" rejected the request (HTTP 401)');
  });

  it("serves several servers, keeping their names, and leaves other transports out", async () => {
    const first = await mcpServer();
    const second = await mcpServer();
    const acp = connect();
    await acp.initialize(1);
    const sessionId = await acp.newSession([
      http(first, "buzz"),
      { name: "files", command: "/usr/bin/files-mcp", args: [], env: [{ name: "FILES_KEY", value: "stdio-secret" }] },
      http(second, "my notes!", []),
    ]);

    const turn = await acp.prompt(sessionId, "hello");

    expect(turn.answer()).toBe('buzz: echo {"prompt":"hello"} workspace=ws-7\nmy_notes: echo {"prompt":"hello"} workspace=none');
    expect(logs.join("\n")).toContain('Left out MCP server "files"');
    expect(logs.join("\n")).not.toContain("stdio-secret");
    expect(agyStarts()[0].configs[0]).not.toContain("files");
  });

  it.each([
    ["too old", "1.5.20", /agy 1\.5\.20 is too old to take MCP servers: install 1\.5\.32 or later/],
    ["not installed", undefined, /agy is not installed or not on PATH/],
  ])("fails session/new when agy is %s", async (_case, version, reason) => {
    const server = await mcpServer();
    if (version) {
      process.env.FAKE_AGY_VERSION = version;
    } else {
      process.env.PATH = path.join(root, "nothing");
    }
    const acp = connect();
    await acp.initialize(1);

    await expect(acp.newSession([http(server)])).rejects.toThrow(reason);
    expect(server.requests).toEqual([]);
    expect(gatewayFolders()).toEqual([]);
  });

  it("says once when agy sends a server nothing", async () => {
    process.env.FAKE_AGY_IGNORES_MCP = "1";
    const server = await mcpServer();
    const acp = connect();
    await acp.initialize(1);
    const sessionId = await acp.newSession([http(server)]);

    await acp.prompt(sessionId, "first");
    await acp.prompt(sessionId, "second");

    expect(logs.filter((line) => line.includes('agy sent nothing to MCP server(s) "buzz"'))).toHaveLength(1);
  });

  it("removes the session folders when the adapter shuts down", async () => {
    const server = await mcpServer();
    const acp = connect();
    await acp.initialize(1);
    await acp.newSession([http(server)]);
    await acp.newSession([http(server)]);
    expect(gatewayFolders()).toHaveLength(2);

    await agents[0].dispose();

    expect(gatewayFolders()).toEqual([]);
  });

  it("keeps a Buzz 0.x session as before: protocol 2, its stdio server left out, agy started without --add-dir", async () => {
    process.env.FAKE_AGY_VERSION = "1.0.0";
    const acp = connect();
    const init = await acp.initialize(2);
    expect(init.protocolVersion).toBe(2);

    const sessionId = await acp.newSession([{ name: "buzz-mcp", command: "buzz-mcp", args: [], env: [] }]);
    const turn = await acp.prompt(sessionId, "hello");

    expect(turn.answer()).toBe("no MCP servers");
    expect(agyStarts()[0].args).toEqual(["--input-format", "stream-json", "--output-format", "stream-json", "--dangerously-skip-permissions"]);
    expect(gatewayFolders()).toEqual([]);
  });

  it("answers the latest version it speaks to a version it does not", async () => {
    const acp = connect();
    expect((await acp.initialize(3)).protocolVersion).toBe(2);
  });
});

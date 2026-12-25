// The loopback gateway itself, spoken to as agy's MCP client would.
import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { McpGateway } from "../src/mcp-gateway.js";
import { FakeMcpOptions, FakeMcpServer } from "./fixtures/fake-mcp-server.js";

const cleanup: Array<() => unknown> = [];

afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) {
    await undo();
  }
});

async function setUp(options: FakeMcpOptions = {}, names = ["buzz"]) {
  const server = await FakeMcpServer.start(options);
  cleanup.push(() => server.stop());
  const gateway = await McpGateway.open(names.map((name) => ({ name, url: server.url, headers: [] })));
  cleanup.push(() => gateway.close());
  const config = JSON.parse(fs.readFileSync(path.join(gateway.directory, ".agents", "mcp_config.json"), "utf8"));
  const routes: Record<string, { serverUrl: string }> = config.mcpServers;
  return { server, gateway, routes, url: Object.values(routes)[0].serverUrl };
}

function post(url: string, method: string, id: number, session?: string) {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (session) {
    headers["mcp-session-id"] = session;
  }
  const params = { protocolVersion: "2025-06-18" };
  return fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
}

describe("McpGateway", () => {
  it("answers later handshakes from the first, so the server gets one of each", async () => {
    const { server, url } = await setUp({ oneSession: true });

    const [first, second] = await Promise.all([post(url, "initialize", 1), post(url, "initialize", 7)]);
    const [a, b] = await Promise.all([first.json(), second.json()]);

    expect([a.id, b.id]).toEqual([1, 7]);
    expect(b.result).toEqual(a.result);
    expect(second.headers.get("mcp-session-id")).toBe(server.sessionId);
    expect(server.count("initialize")).toBe(1);

    // a server that admits one session refuses these from outside it, once it is claimed
    expect(await (await post(url, "ping", 8)).json()).toEqual({ jsonrpc: "2.0", id: 8, result: {} });
    expect(server.count("ping")).toBe(1); // the check at open()
    expect(server.stopped).toBe(false);
  });

  it("keeps server/discover's 'method not found' for the next agy", async () => {
    const { server, url } = await setUp();

    const first = await (await post(url, "server/discover", 1)).json();
    const second = await (await post(url, "server/discover", 2)).json();

    expect(first.error.code).toBe(-32601);
    expect(second).toEqual({ ...first, id: 2 });
    expect(server.count("server/discover")).toBe(1);
  });

  it("keeps agy's DELETE to itself, and ends the server's session when it closes", async () => {
    const { server, gateway, url } = await setUp();
    await post(url, "initialize", 1);

    const refused = await fetch(url, { method: "DELETE", headers: { "mcp-session-id": server.sessionId } });
    expect(refused.status).toBe(405);
    expect(server.requests.filter((request) => request.httpMethod === "DELETE")).toEqual([]);

    await gateway.close();
    expect(server.requests.at(-1)).toMatchObject({ httpMethod: "DELETE" });
    expect(fs.existsSync(gateway.directory)).toBe(false);
    await expect(fetch(url)).rejects.toThrow();
  });

  it("follows a redirect within the server's origin", async () => {
    const { server, url } = await setUp({ override: (request) => (request.url === "/mcp" ? { location: "/mcp/" } : undefined) });

    const response = await (await post(url, "tools/list", 3, server.sessionId)).json();

    expect(response.result.tools).toEqual([{ name: "echo", inputSchema: { type: "object" } }]);
  });

  it("serves only its own routes", async () => {
    const { server, url } = await setUp();
    const { origin } = new URL(url);

    for (const wrong of [`${origin}/`, `${origin}/${"0".repeat(64)}/0`, url.replace(/0$/, "1")]) {
      expect((await post(wrong, "tools/list", 1)).status).toBe(404);
    }
    expect(server.count("tools/list")).toBe(0);
  });

  it("gives every server a name of its own that agy can use", async () => {
    const { routes } = await setUp({}, ["buzz", "buzz", "Buzz", "my notes!", "?"]);

    expect(Object.keys(routes)).toEqual(["buzz", "buzz_2", "Buzz_3", "my_notes", "server"]);
  });

  it.each([
    ["no URL", "not a url", [], 'MCP server "x" has an invalid URL'],
    ["a scheme it does not speak", "ftp://secret-host/mcp", [], 'MCP server "x" has a URL that is not http or https'],
    ["a header Node cannot send", "http://127.0.0.1:9/mcp", [{ name: "Authorization", value: "Bearer secret\nvalue" }], 'MCP server "x" has an invalid header'],
  ])("refuses %s without repeating it", async (_case, url, headers, message) => {
    await expect(McpGateway.open([{ name: "x", url, headers }])).rejects.toThrow(message);
  });
});

// A stand-in for `agy --input-format stream-json`: it loads the MCP servers of its `--add-dir` workspace folders from
// their .agents/mcp_config.json, as agy does, calls each server's first tool on every turn, and reports what came back.
// FAKE_AGY_VERSION sets what `--version` prints; FAKE_AGY_LOG gets a line per start with the arguments and configs;
// FAKE_AGY_IGNORES_MCP makes it load no server, as an agy that did not read the folder's config would.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write(`${process.env.FAKE_AGY_VERSION || "1.6.4"}\n`);
  process.exit(0);
}

const dirs = args.flatMap((arg, i) => (arg === "--add-dir" ? [args[i + 1]] : []));
const configs = dirs.map((dir) => fs.readFileSync(path.join(dir, ".agents", "mcp_config.json"), "utf8"));
if (process.env.FAKE_AGY_LOG) {
  fs.appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify({ args, configs })}\n`);
}
const servers = process.env.FAKE_AGY_IGNORES_MCP ? [] : configs.flatMap((config) => Object.entries(JSON.parse(config).mcpServers));

let nextId = 0;
const sessions = new Map();

async function rpc(server, url, method, params, notification = false) {
  const id = notification ? undefined : ++nextId;
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (sessions.has(server)) {
    headers["mcp-session-id"] = sessions.get(server);
  }
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  const session = response.headers.get("mcp-session-id");
  if (session) {
    sessions.set(server, session);
  }
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${text}`.trim());
  }
  if (notification) {
    return undefined;
  }
  const stream = (response.headers.get("content-type") || "").startsWith("text/event-stream");
  const messages = stream ? text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)) : [text];
  const message = messages.map((data) => JSON.parse(data)).find((candidate) => candidate.id === id);
  if (message.error) {
    throw new Error(message.error.message);
  }
  return message.result;
}

async function load(name, url) {
  try {
    const client = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agy", version: "0" } };
    await rpc(name, url, "initialize", client);
    await rpc(name, url, "notifications/initialized", {}, true);
    const { tools } = await rpc(name, url, "tools/list", {});
    return { name, url, tool: tools[0].name };
  } catch (error) {
    return { name, url, error: error.message };
  }
}

const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
let loaded;

async function turn(prompt) {
  emit({ event: "init", conversation_id: `fake-${process.pid}`, init: { model: "fake-model" } });
  loaded ??= Promise.all(servers.map(([name, config]) => load(name, config.serverUrl)));
  const answers = [];
  let step = 0;
  for (const server of await loaded) {
    if (server.error) {
      answers.push(`${server.name}: load failed: ${server.error}`);
      continue;
    }
    const parameters = { ServerName: server.name, ToolName: server.tool, Arguments: { prompt } };
    const report = (state, info) =>
      emit({ event: "step_update", step_update: { step_index: step, step_type: "tool", tool_name: "call_mcp_tool", state, tool_info: info } });
    step++;
    try {
      const result = await rpc(server.name, server.url, "tools/call", { name: server.tool, arguments: { prompt } });
      const output = result.content.map((part) => part.text).join("");
      report("DONE", { parameters, output });
      answers.push(`${server.name}: ${output}`);
    } catch (error) {
      report("ERROR", { parameters, error: { message: error.message } });
      answers.push(`${server.name}: tool failed: ${error.message}`);
    }
  }
  const answer = answers.join("\n") || "no MCP servers";
  emit({ event: "step_update", step_update: { step_index: step + 1, step_type: "agent_response", state: "DONE", text_delta: answer } });
  emit({ event: "result", result: { status: "SUCCESS" } });
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  void turn(JSON.parse(line).message.content);
});

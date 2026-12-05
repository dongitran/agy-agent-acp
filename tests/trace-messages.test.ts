import { describe, it, expect } from "vitest";
import {
  boundMessages,
  buildTurn,
  describeTool,
  groupCalls,
  mcpArguments,
  messageAttributes,
  renderAnswer,
  renderMessages,
  toolOutputCaptured,
  type ModelCallRecord,
  type ToolRecord,
  type TraceMessage,
} from "../src/trace-messages.js";

const call = (stepIndex: number, text = ""): ModelCallRecord => ({ stepIndex, endedAtMs: 1000 + stepIndex, text });
const tool = (stepIndex: number, over: Partial<ToolRecord> = {}): ToolRecord => ({
  stepIndex,
  agyName: "run_command",
  displayName: "run_command",
  callId: `call_${stepIndex}`,
  params: { CommandLine: `cmd-${stepIndex}` },
  output: `out-${stepIndex}`,
  startedAtMs: 1,
  outputCaptured: true,
  ...over,
});

describe("describeTool", () => {
  it("names the tool behind agy's one MCP door in the mcp__server__tool form", () => {
    const params = { ServerName: "knowledge", ToolName: "knowledge_search", Arguments: { query: "x" } };
    expect(describeTool("call_mcp_tool", params)).toEqual({
      displayName: "mcp__knowledge__knowledge_search",
      mcpTool: "knowledge_search",
      mcpServer: "knowledge",
    });
  });

  it("reads the quoted strings agy's transcript uses and keeps agy's own name for anything else", () => {
    expect(describeTool("call_mcp_tool", { ServerName: '"meeting-gate"', ToolName: '"meeting_wait"' }).displayName).toBe(
      "mcp__meeting-gate__meeting_wait"
    );
    expect(describeTool("call_mcp_tool", { ServerName: "x" }).displayName).toBe("call_mcp_tool");
    expect(describeTool("run_command", { CommandLine: "ls" }).displayName).toBe("run_command");
  });

  it("makes a name no attribute or message can be confused by", () => {
    expect(describeTool("call_mcp_tool", { ServerName: "a b/c", ToolName: "d.e" }).displayName).toBe("mcp__a_b_c__d_e");
  });
});

describe("mcpArguments", () => {
  it("returns the arguments of an MCP call whether agy sent an object or JSON text", () => {
    expect(mcpArguments({ Arguments: { text: "ping" } })).toEqual({ text: "ping" });
    expect(mcpArguments({ Arguments: '{"text":"ping"}' })).toEqual({ text: "ping" });
    expect(mcpArguments({ Arguments: "not json" })).toBe("not json");
    expect(mcpArguments(undefined)).toBeUndefined();
  });
});

describe("toolOutputCaptured", () => {
  const names = ["call_mcp_tool", "mcp__knowledge__knowledge_search", "knowledge_search"];

  it("is off unless asked for", () => {
    for (const setting of [undefined, "", "false", "  "]) {
      expect(toolOutputCaptured(setting, names)).toBe(false);
    }
  });

  it("is on for every tool when the setting is true", () => {
    expect(toolOutputCaptured("true", names)).toBe(true);
  });

  it("matches a list against agy's name, the MCP tool's own name and its mcp__server__tool form", () => {
    expect(toolOutputCaptured("run_command,knowledge_*", names)).toBe(true);
    expect(toolOutputCaptured("mcp__knowledge__*", names)).toBe(true);
    expect(toolOutputCaptured("call_mcp_tool", names)).toBe(true);
    expect(toolOutputCaptured("meeting_screen_look", names)).toBe(false);
    expect(toolOutputCaptured("run_command", ["run_command"])).toBe(true);
  });

  it("matches whole names only, and treats regex characters literally", () => {
    expect(toolOutputCaptured("knowledge", ["knowledge_search"])).toBe(false);
    expect(toolOutputCaptured("a.c", ["abc"])).toBe(false);
    expect(toolOutputCaptured("a.c", ["a.c"])).toBe(true);
  });
});

describe("groupCalls", () => {
  it("puts the tools between two calls under the first", () => {
    const groups = groupCalls([call(5), call(1), call(3)], [tool(4), tool(2), tool(6)]);
    expect(groups.map((g) => [g.call?.stepIndex, g.tools.map((t) => t.stepIndex)])).toEqual([
      [1, [2]],
      [3, [4]],
      [5, [6]],
    ]);
  });

  it("keeps tools that came before any call in a group of their own", () => {
    const groups = groupCalls([call(3)], [tool(1), tool(4)]);
    expect(groups.map((g) => [g.call?.stepIndex, g.tools.map((t) => t.stepIndex)])).toEqual([
      [undefined, [1]],
      [3, [4]],
    ]);
  });
});

describe("buildTurn", () => {
  const base: TraceMessage[] = [
    { role: "system", content: "be brief" },
    { role: "user", content: "list files" },
  ];

  it("gives each call the messages before it: the base, then every earlier answer and tool result", () => {
    const groups = groupCalls([call(1), call(3, "done")], [tool(2)]);
    const built = buildTurn(base, groups);
    expect(built.inputs).toHaveLength(2);
    expect(built.inputs[0]).toEqual(base);
    expect(built.inputs[1].map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    const asked = built.inputs[1][2];
    expect(asked.toolCalls).toEqual([{ id: "call_2", name: "run_command", arguments: '{"CommandLine":"cmd-2"}' }]);
    expect(built.inputs[1][3]).toEqual({ role: "tool", name: "run_command", toolCallId: "call_2", content: "out-2" });
    expect(built.outputs[1]).toEqual({ role: "assistant", content: "done" });
    expect(built.produced.map((m) => m.role)).toEqual(["assistant", "tool", "assistant"]);
  });

  it("shows an MCP call by the tool behind it, with its own arguments", () => {
    const mcp = tool(2, {
      agyName: "call_mcp_tool",
      displayName: "mcp__knowledge__knowledge_search",
      mcpTool: "knowledge_search",
      params: { ServerName: "knowledge", ToolName: "knowledge_search", Arguments: { query: "bp" } },
    });
    const built = buildTurn(base, groupCalls([call(1)], [mcp]));
    expect(built.outputs[0].toolCalls).toEqual([
      { id: "call_2", name: "mcp__knowledge__knowledge_search", arguments: '{"query":"bp"}' },
    ]);
  });

  it("replaces a withheld output with its size and never leaks it", () => {
    const secret = tool(2, { displayName: "mcp__meeting-gate__meeting_screen_look", outputCaptured: false, output: "SCREEN TEXT" });
    const built = buildTurn(base, groupCalls([call(1), call(3)], [secret]));
    const result = built.inputs[1][3];
    expect(result.content).toBe("[output not captured: mcp__meeting-gate__meeting_screen_look, 11 bytes]");
    expect(JSON.stringify([built.inputs, built.outputs, built.produced])).not.toContain("SCREEN TEXT");
  });

  it("shows an error as the tool's message and redacts secrets in arguments and results", () => {
    const failing = tool(2, { output: undefined, error: { message: "denied" }, params: { token: "glpat-abcdefghijklmnop1234" } });
    const built = buildTurn(base, groupCalls([call(1), call(3)], [failing]));
    expect(built.inputs[1][3].content).toBe("denied");
    expect(built.outputs[0].toolCalls?.[0].arguments).not.toContain("glpat-abcdefghijklmnop1234");
  });

  it("gives a call that answered only with text no tool calls", () => {
    const built = buildTurn(base, groupCalls([call(1, "hello")], []));
    expect(built.outputs[0]).toEqual({ role: "assistant", content: "hello" });
    expect(built.produced).toEqual([{ role: "assistant", content: "hello" }]);
  });
});

describe("boundMessages", () => {
  const many = (n: number): TraceMessage[] => [
    { role: "system", content: "sys" },
    ...Array.from({ length: n }, (_, i) => ({ role: "user" as const, content: `m${i}` })),
  ];

  it("keeps everything that fits", () => {
    expect(boundMessages(many(3), 10)).toEqual({ kept: many(3), omitted: 0 });
  });

  it("keeps the system message and the newest of the rest", () => {
    const { kept, omitted } = boundMessages(many(10), 4);
    expect(kept.map((m) => m.content)).toEqual(["sys", "m7", "m8", "m9"]);
    expect(omitted).toBe(7);
  });

  it("keeps the newest messages when there is no system message", () => {
    const { kept, omitted } = boundMessages(many(10).slice(1), 3);
    expect(kept.map((m) => m.content)).toEqual(["m7", "m8", "m9"]);
    expect(omitted).toBe(7);
  });
});

describe("rendering", () => {
  const messages: TraceMessage[] = [
    { role: "system", content: "be brief" },
    { role: "assistant", toolCalls: [{ id: "c1", name: "run_command", arguments: '{"a":1}' }] },
    { role: "tool", name: "run_command", toolCallId: "c1", content: "ok" },
  ];

  it("flattens messages into OpenInference attributes", () => {
    const attrs = messageAttributes("llm.input_messages", messages, 100);
    expect(attrs).toMatchObject({
      "llm.input_messages.0.message.role": "system",
      "llm.input_messages.0.message.content": "be brief",
      "llm.input_messages.1.message.role": "assistant",
      "llm.input_messages.1.message.tool_calls.0.tool_call.id": "c1",
      "llm.input_messages.1.message.tool_calls.0.tool_call.function.name": "run_command",
      "llm.input_messages.1.message.tool_calls.0.tool_call.function.arguments": '{"a":1}',
      "llm.input_messages.2.message.role": "tool",
      "llm.input_messages.2.message.name": "run_command",
      "llm.input_messages.2.message.tool_call_id": "c1",
      "llm.input_messages.2.message.content": "ok",
    });
  });

  it("bounds each content field", () => {
    const attrs = messageAttributes("m", [{ role: "user", content: "x".repeat(50) }], 10);
    expect(attrs["m.0.message.content"]).toBe("xxxxxxxxxx... [TRUNCATED]");
  });

  it("renders a conversation and an answer as the text a trace viewer shows", () => {
    expect(renderMessages(messages, 1000)).toBe(
      "[system]\nbe brief\n\n[assistant]\n→ run_command({\"a\":1})\n\n[tool run_command]\nok"
    );
    expect(renderAnswer(messages[1])).toBe('→ run_command({"a":1})');
    expect(renderAnswer({ role: "assistant", content: "hi", toolCalls: messages[1].toolCalls })).toBe('hi\n→ run_command({"a":1})');
  });
});

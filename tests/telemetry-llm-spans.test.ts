import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { SpanStatusCode } from "@opentelemetry/api";
import type { AgentContext } from "@agentclientprotocol/sdk";
import { initTelemetry, _resetProcessSecretsCache, type TelemetryService } from "../src/telemetry.js";
import { AgyAcpAgent } from "../src/agy-agent.js";

class KeepingExporter extends InMemorySpanExporter {
  override shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

const THREAD = "a".repeat(64);
const SENDER = "b".repeat(64);
const nostr = {
  threadRootId: THREAD,
  eventId: "c".repeat(64),
  channelId: "01fd5ea1-0089-471b-9aac-96e54993a4ab",
  channelName: "eval-canary",
  replyToId: THREAD,
  senderName: "Elio Tran",
  senderPubkey: SENDER,
};

const byName = (spans: ReadableSpan[], prefix: string): ReadableSpan[] =>
  spans.filter((s) => s.name.startsWith(prefix)).sort((a, b) => a.startTime[0] - b.startTime[0] || a.startTime[1] - b.startTime[1]);
const attr = (span: ReadableSpan, key: string): unknown => span.attributes[key];

describe("per-call LLM spans", () => {
  let exporter: KeepingExporter;
  let service: TelemetryService;

  beforeEach(async () => {
    vi.stubEnv("AGENT_ID", "agy-canary");
    vi.stubEnv("AGENT_COMMUNITY", "agent-infra");
    vi.stubEnv("OTEL_CAPTURE_LLM_MESSAGES", "true");
    vi.stubEnv("OTEL_CAPTURE_TOOL_OUTPUT", "run_command,knowledge_*");
    _resetProcessSecretsCache();
    exporter = new KeepingExporter();
    service = (await initTelemetry(undefined, { exporter }))!;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** A two-call turn: the model asks for a shell command and an MCP search, then answers. */
  function runTurn(
    options: { tools?: Array<{ step: number; name: string; params: unknown; output: string; savedBytes?: number }>; end?: "OK" | "ERROR" | "CANCELLED" } = {}
  ) {
    const system: { role: "system"; content: string } = { role: "system", content: "You are the canary." };
    const user: { role: "user"; content: string } = { role: "user", content: "How many agents?" };
    const turn = service.startTurnSpan("acp-1", "[SYSTEM INSTRUCTIONS]\nYou are the canary.\n[END]\n\nHow many agents?", "gemini-4-hydrogen-medium", nostr, {
      userText: "How many agents?",
      messages: [system, user],
      acpSessionId: "acp-1",
    });
    const t0 = Date.now();
    const tools = options.tools ?? [
      { step: 2, name: "run_command", params: { CommandLine: "ls | wc -l", Cwd: "/home/agent" }, output: "43\n" },
      {
        step: 3,
        name: "call_mcp_tool",
        params: { ServerName: "knowledge", ToolName: "knowledge_search", Arguments: { query: "agents" } },
        output: "page A",
      },
    ];
    turn.recordModelCall({
      stepIndex: 1,
      endedAtMs: t0 + 3000,
      durationSeconds: 3,
      usage: { input_tokens: 1000, output_tokens: 90, thinking_tokens: 40, cache_read_tokens: 200, total_tokens: 1090 },
      text: "",
    });
    for (const t of tools) {
      turn.startToolSpan(t.step, t.name, t.params, t0 + 3000);
      turn.endToolSpan(t.step, t.name, t.output, undefined, t0 + 3100, t.savedBytes);
    }
    turn.recordModelCall({
      stepIndex: 4,
      endedAtMs: t0 + 5000,
      durationSeconds: 1.5,
      usage: { input_tokens: 50, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 1300, total_tokens: 60 },
      text: "There are 43 agents.",
    });
    const planner = new Map([
      [1, { thinking: "I should count the files.", model: "gemini-4-hydrogen-medium" }],
      [4, { thinking: "The count is 43.", model: "gemini-4-hydrogen-medium" }],
    ]);
    const produced = turn.end(options.end ?? "OK", "There are 43 agents.", undefined, undefined, { planner });
    return { produced, spans: exporter.getFinishedSpans(), t0 };
  }

  it("makes one LLM span per model call under the turn, with the start and end agy reported", () => {
    const { spans } = runTurn();
    const root = byName(spans, "agent_turn")[0];
    const llms = byName(spans, "llm:");
    expect(llms).toHaveLength(2);
    for (const llm of llms) {
      expect(llm.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
      expect(llm.status.code).toBe(SpanStatusCode.OK);
      expect(attr(llm, "openinference.span.kind")).toBe("LLM");
      expect(attr(llm, "llm.model_name")).toBe("gemini-4-hydrogen-medium");
      expect(attr(llm, "llm.provider")).toBe("google");
      expect(attr(llm, "llm.invocation_parameters")).toBe('{"model":"gemini-4-hydrogen-medium"}');
      expect(attr(llm, "session.id")).toBe(THREAD);
    }
    const [first, second] = llms;
    const ms = (t: [number, number]): number => t[0] * 1000 + t[1] / 1e6;
    expect(ms(first.endTime) - ms(first.startTime)).toBeCloseTo(3000, -1);
    expect(ms(second.endTime) - ms(second.startTime)).toBeCloseTo(1500, -1);
    expect(attr(first, "agy.llm_call.index")).toBe(1);
    expect(attr(second, "agy.llm_call.index")).toBe(2);
    expect(ms(first.startTime)).toBeGreaterThanOrEqual(ms(root.startTime));
  });

  it("counts each call's tokens from its own usage: prompt with the cache, completion with the reasoning", () => {
    const { spans } = runTurn();
    const [first, second] = byName(spans, "llm:");
    expect(attr(first, "llm.token_count.prompt")).toBe(1200);
    expect(attr(first, "llm.token_count.completion")).toBe(90);
    expect(attr(first, "llm.token_count.total")).toBe(1290);
    expect(attr(first, "llm.token_count.prompt_details.cache_read")).toBe(200);
    expect(attr(first, "llm.token_count.completion_details.reasoning")).toBe(40);
    expect(attr(first, "agy.usage.raw_total_tokens")).toBe(1090);
    expect(attr(second, "llm.token_count.prompt")).toBe(1350);
    expect(attr(second, "llm.token_count.completion")).toBe(10);
    const root = byName(spans, "agent_turn")[0];
    expect(attr(root, "agy.llm_calls")).toBe(2);
    expect(attr(root, "agy.turn.token_count.prompt")).toBe(2550);
    expect(attr(root, "agy.turn.token_count.completion")).toBe(100);
    expect(attr(root, "agy.turn.token_count.total")).toBe(2650);
  });

  it("records the messages each call received and what it answered", () => {
    const { spans } = runTurn();
    const [first, second] = byName(spans, "llm:");
    expect(attr(first, "llm.input_messages.0.message.role")).toBe("system");
    expect(attr(first, "llm.input_messages.0.message.content")).toBe("You are the canary.");
    expect(attr(first, "llm.input_messages.1.message.role")).toBe("user");
    expect(attr(first, "llm.input_messages.1.message.content")).toBe("How many agents?");
    expect(attr(first, "llm.input_messages.2.message.role")).toBeUndefined();
    expect(attr(first, "llm.output_messages.0.message.role")).toBe("assistant");
    expect(attr(first, "llm.output_messages.0.message.tool_calls.0.tool_call.function.name")).toBe("run_command");
    expect(attr(first, "llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments")).toBe(
      '{"CommandLine":"ls | wc -l","Cwd":"/home/agent"}'
    );
    expect(attr(first, "llm.output_messages.0.message.tool_calls.1.tool_call.function.name")).toBe(
      "mcp__knowledge__knowledge_search"
    );
    expect(attr(first, "llm.output_messages.0.message.tool_calls.1.tool_call.function.arguments")).toBe('{"query":"agents"}');
    // the second call sees the first's answer and both results
    expect(attr(second, "llm.input_messages.2.message.role")).toBe("assistant");
    expect(attr(second, "llm.input_messages.3.message.role")).toBe("tool");
    expect(attr(second, "llm.input_messages.3.message.content")).toBe("43\n");
    expect(attr(second, "llm.input_messages.3.message.name")).toBe("run_command");
    expect(attr(second, "llm.input_messages.4.message.content")).toBe("page A");
    expect(attr(second, "llm.output_messages.0.message.content")).toBe("There are 43 agents.");
    expect(attr(second, "output.value")).toBe("There are 43 agents.");
    expect(String(attr(first, "input.value"))).toContain("[system]\nYou are the canary.");
    expect(String(attr(first, "output.value"))).toContain("→ run_command(");
    expect(attr(second, "agy.input_messages.count")).toBe(5);
    expect(attr(second, "agy.messages.reconstructed")).toBe(true);
  });

  it("ties a tool call in a message to its tool span by id", () => {
    const { spans } = runTurn();
    const [first] = byName(spans, "llm:");
    const tools = byName(spans, "tool:");
    expect(tools.map((t) => t.name)).toEqual(["tool:run_command", "tool:mcp__knowledge__knowledge_search"]);
    expect(attr(tools[0], "tool.call_id")).toBe(attr(first, "llm.output_messages.0.message.tool_calls.0.tool_call.id"));
    expect(attr(tools[1], "tool.call_id")).toBe(attr(first, "llm.output_messages.0.message.tool_calls.1.tool_call.id"));
    expect(attr(tools[0], "tool.call_id")).not.toBe(attr(tools[1], "tool.call_id"));
  });

  it("records the reasoning of a call as agy.thinking", () => {
    const { spans } = runTurn();
    const [first, second] = byName(spans, "llm:");
    expect(attr(first, "agy.thinking")).toBe("I should count the files.");
    expect(attr(second, "agy.thinking")).toBe("The count is 43.");
  });

  it("makes tool spans with parameters, a call id, an error flag, the output size and the captured output", () => {
    const { spans } = runTurn();
    const [shell, mcp] = byName(spans, "tool:");
    expect(attr(shell, "openinference.span.kind")).toBe("TOOL");
    expect(attr(shell, "tool.name")).toBe("run_command");
    expect(attr(shell, "tool.parameters.CommandLine")).toBe("ls | wc -l");
    expect(attr(shell, "tool.parameters.Cwd")).toBe("/home/agent");
    expect(attr(shell, "tool.is_error")).toBe(false);
    expect(attr(shell, "tool.output_bytes")).toBe(3);
    expect(attr(shell, "output.value")).toBe("43\n");
    expect(shell.status.code).toBe(SpanStatusCode.OK);
    expect(attr(mcp, "tool.name")).toBe("mcp__knowledge__knowledge_search");
    expect(attr(mcp, "agy.tool.name")).toBe("call_mcp_tool");
    expect(attr(mcp, "tool.mcp.server")).toBe("knowledge");
    expect(attr(mcp, "tool.mcp.tool")).toBe("knowledge_search");
    expect(attr(mcp, "tool.parameters.query")).toBe("agents");
    expect(attr(mcp, "input.value")).toBe('{"query":"agents"}');
    expect(attr(mcp, "output.value")).toBe("page A");
  });

  it("withholds an output the capture setting does not name, and the reasoning that follows it", () => {
    const { spans, produced } = runTurn({
      tools: [{ step: 2, name: "call_mcp_tool", params: { ServerName: "meeting-gate", ToolName: "meeting_screen_look", Arguments: {} }, output: "SECRET SCREEN" }],
    });
    const shell = byName(spans, "tool:")[0];
    expect(attr(shell, "tool.output_bytes")).toBe(13);
    expect(attr(shell, "output.value")).toBeUndefined();
    const [first, second] = byName(spans, "llm:");
    expect(attr(first, "agy.thinking")).toBe("I should count the files.");
    expect(attr(second, "agy.thinking")).toBeUndefined();
    expect(attr(second, "llm.input_messages.3.message.content")).toBe(
      "[output not captured: mcp__meeting-gate__meeting_screen_look, 13 bytes]"
    );
    expect(JSON.stringify(spans.map((s) => s.attributes))).not.toContain("SECRET SCREEN");
    expect(JSON.stringify(produced)).not.toContain("SECRET SCREEN");
  });

  it("records an output read from the file agy kept it in, with the size of the whole file", () => {
    const search = { ServerName: "knowledge", ToolName: "knowledge_search", Arguments: { query: "agents" } };
    const { spans } = runTurn({
      tools: [{ step: 2, name: "call_mcp_tool", params: search, output: "first part of a long result", savedBytes: 24363 }],
    });
    const mcp = byName(spans, "tool:mcp__knowledge__knowledge_search")[0];
    expect(attr(mcp, "output.value")).toBe("first part of a long result");
    expect(attr(mcp, "tool.output_bytes")).toBe(24363);
    expect(attr(mcp, "agy.tool.output_from_file")).toBe(true);
    const [, second] = byName(spans, "llm:");
    expect(attr(second, "llm.input_messages.3.message.content")).toBe("first part of a long result");
  });

  it("gives the size of the whole file, not of what was read, for an output it withholds", () => {
    const look = { ServerName: "meeting-gate", ToolName: "meeting_screen_look", Arguments: {} };
    const { spans } = runTurn({ tools: [{ step: 2, name: "call_mcp_tool", params: look, output: "SECRET SCREEN", savedBytes: 5000 }] });
    const [, second] = byName(spans, "llm:");
    expect(attr(second, "llm.input_messages.3.message.content")).toBe("[output not captured: mcp__meeting-gate__meeting_screen_look, 5000 bytes]");
    expect(attr(byName(spans, "tool:")[0], "tool.output_bytes")).toBe(5000);
    expect(JSON.stringify(spans.map((s) => s.attributes))).not.toContain("SECRET SCREEN");
  });

  it("describes the agent and the Buzz thread on the turn span", () => {
    const { spans } = runTurn();
    const root = byName(spans, "agent_turn")[0];
    expect(attr(root, "openinference.span.kind")).toBe("AGENT");
    expect(attr(root, "session.id")).toBe(THREAD);
    expect(attr(root, "user.id")).toBe(SENDER);
    expect(attr(root, "tag.tags")).toEqual(["buzz", "eval-canary"]);
    expect(attr(root, "agent.name")).toBe("agent-infra-agy-canary");
    expect(attr(root, "input.value")).toBe("How many agents?");
    expect(attr(root, "output.value")).toBe("There are 43 agents.");
    expect(attr(root, "metadata.agent")).toBe("agent-infra-agy-canary");
    expect(attr(root, "metadata.project")).toBe("agent-infra");
    expect(attr(root, "metadata.model")).toBe("gemini-4-hydrogen-medium");
    expect(attr(root, "metadata.acp_session_id")).toBe("acp-1");
    expect(attr(root, "metadata.adapter_version")).toMatch(/^\d+\.\d+\.\d+/);
    expect(attr(root, "metadata.channel_name")).toBe("eval-canary");
    expect(attr(root, "metadata.thread_root_id")).toBe(THREAD);
    expect(attr(root, "metadata.sender_name")).toBe("Elio Tran");
    expect(attr(root, "nostr.thread_root_id")).toBe(THREAD);
    expect(attr(root, "nostr.reply_to_id")).toBe(THREAD);
    expect(attr(root, "nostr.event_id")).toBe(nostr.eventId);
    expect(attr(root, "nostr.sender_name")).toBe("Elio Tran");
  });

  it("returns what the turn added to agy's conversation, for the next turn's inputs", () => {
    const { produced } = runTurn();
    expect(produced?.map((m) => m.role)).toEqual(["assistant", "tool", "tool", "assistant"]);
    expect(produced?.[3]).toEqual({ role: "assistant", content: "There are 43 agents." });
  });

  it("leaves the messages and the reasoning out unless OTEL_CAPTURE_LLM_MESSAGES is true", () => {
    vi.stubEnv("OTEL_CAPTURE_LLM_MESSAGES", "false");
    const { spans } = runTurn();
    for (const llm of byName(spans, "llm:")) {
      const keys = Object.keys(llm.attributes);
      expect(keys.filter((k) => k.startsWith("llm.input_messages") || k.startsWith("llm.output_messages"))).toEqual([]);
      expect(keys).not.toContain("input.value");
      expect(keys).not.toContain("output.value");
      expect(keys).not.toContain("agy.thinking");
      expect(keys).toContain("llm.token_count.prompt");
    }
  });

  it("bounds the messages one call shows, keeping the system message and the newest", () => {
    vi.stubEnv("AGY_ACP_TRACE_MAX_MESSAGES", "4");
    const turn = service.startTurnSpan("acp-2", "p", "gemini-4-hydrogen-low", nostr, {
      userText: "now",
      messages: [
        { role: "system", content: "sys" },
        ...Array.from({ length: 10 }, (_, i) => ({ role: "user" as const, content: `old-${i}` })),
        { role: "user", content: "now" },
      ],
    });
    turn.recordModelCall({ stepIndex: 1, endedAtMs: Date.now(), durationSeconds: 0.1, usage: { input_tokens: 5, output_tokens: 1 }, text: "ok" });
    turn.end("OK", "ok");
    const llm = byName(exporter.getFinishedSpans(), "llm:")[0];
    expect(attr(llm, "agy.input_messages.count")).toBe(12);
    expect(attr(llm, "agy.input_messages.omitted")).toBe(8);
    expect(attr(llm, "llm.input_messages.0.message.content")).toBe("sys");
    expect(attr(llm, "llm.input_messages.3.message.content")).toBe("now");
    expect(attr(llm, "llm.input_messages.4.message.role")).toBeUndefined();
  });

  it("redacts a secret that reaches the prompt, a tool's arguments or its output", () => {
    const token = "glpat-abcdefghijklmnopqrst";
    const turn = service.startTurnSpan("acp-3", "p", "gemini-4-hydrogen-low", nostr, {
      userText: `use ${token}`,
      messages: [{ role: "user", content: `use ${token}` }],
    });
    turn.recordModelCall({ stepIndex: 1, endedAtMs: Date.now(), durationSeconds: 0.1, usage: { input_tokens: 5, output_tokens: 1 }, text: "" });
    turn.startToolSpan(2, "run_command", { CommandLine: `curl -H "PRIVATE-TOKEN: ${token}"` });
    turn.endToolSpan(2, "run_command", `echo ${token}`);
    turn.recordModelCall({ stepIndex: 3, endedAtMs: Date.now(), durationSeconds: 0.1, usage: { input_tokens: 5, output_tokens: 1 }, text: `done ${token}` });
    turn.end("OK", `done ${token}`);
    expect(JSON.stringify(exporter.getFinishedSpans().map((s) => s.attributes))).not.toContain(token);
  });

  it("makes one span for the turn when agy reported no model call, and none when there is nothing to show", () => {
    const turn = service.startTurnSpan("acp-4", "p", "gemini-4-hydrogen-low", nostr);
    turn.recordUsage({ input_tokens: 7, output_tokens: 3, cache_read_tokens: 1 });
    turn.end("OK", "answer");
    const llms = byName(exporter.getFinishedSpans(), "llm:");
    expect(llms).toHaveLength(1);
    expect(attr(llms[0], "llm.token_count.prompt")).toBe(8);
    expect(attr(llms[0], "llm.output_messages.0.message.content")).toBe("answer");

    exporter.reset();
    const empty = service.startTurnSpan("acp-5", "p", "gemini-4-hydrogen-low", nostr);
    empty.end("ERROR", undefined, "exited", "agy died");
    expect(byName(exporter.getFinishedSpans(), "llm:")).toHaveLength(0);
    expect(byName(exporter.getFinishedSpans(), "agent_turn")[0].status.code).toBe(SpanStatusCode.ERROR);
  });

  it("falls back to AGY_MODEL, then to the model of agy's init event, when the transcript names none", () => {
    vi.stubEnv("AGY_MODEL", "gemini-4-hydrogen-high");
    const turn = service.startTurnSpan("acp-6", "p", undefined, nostr);
    turn.recordModelCall({ stepIndex: 1, endedAtMs: Date.now(), durationSeconds: 0.1, usage: { input_tokens: 5, output_tokens: 1 }, text: "a" });
    turn.end("OK", "a");
    expect(byName(exporter.getFinishedSpans(), "llm:")[0].name).toBe("llm:gemini-4-hydrogen-high");

    exporter.reset();
    const second = service.startTurnSpan("acp-7", "p", undefined, nostr);
    second.recordModelCall({ stepIndex: 1, endedAtMs: Date.now(), durationSeconds: 0.1, usage: { input_tokens: 5, output_tokens: 1 }, text: "a" });
    second.end("OK", "a", undefined, undefined, { model: "gemini-4-hydrogen-xhigh" });
    expect(byName(exporter.getFinishedSpans(), "llm:")[0].name).toBe("llm:gemini-4-hydrogen-xhigh");
  });
});

describe("AgyAcpAgent keeps the conversation a trace shows", () => {
  let exporter: KeepingExporter;

  beforeEach(() => {
    vi.stubEnv("OTEL_CAPTURE_LLM_MESSAGES", "true");
    vi.stubEnv("OTEL_CAPTURE_TOOL_OUTPUT", "true");
    exporter = new KeepingExporter();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const step = (extra: Record<string, unknown>): string => JSON.stringify({ event: "step_update", step_update: extra });

  it("shows the second turn the first's messages, and starts again when agy was replaced", async () => {
    const service = (await initTelemetry(undefined, { exporter }))!;
    vi.stubEnv("BUZZ_ACP_SYSTEM_PROMPT_FILE", "");
    const agent = new AgyAcpAgent({ notify: vi.fn() } as unknown as AgentContext, undefined, { metrics: null });
    (agent as unknown as { telemetry: TelemetryService }).telemetry = service;
    const { sessionId } = await agent.newSession({ cwd: "/workspace", _meta: { systemPrompt: "You are the canary." } } as never);
    const session = (agent as any).sessions.get(sessionId);
    const proc = session.process;

    const play = (userText: string, answer: string, firstIndex: number) => {
      proc.sendPrompt = vi.fn().mockImplementation(async (_prompt: string, callbacks: unknown) => {
        proc.currentTurnCallbacks = callbacks;
        await proc.handleLine(step({ step_index: firstIndex, state: "ACTIVE", step_type: "agent_response", text_delta: answer }));
        await proc.handleLine(
          step({
            step_index: firstIndex,
            state: "DONE",
            step_type: "agent_response",
            duration_seconds: 1,
            usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 0, total_tokens: 12 },
          })
        );
        return "end_turn";
      });
      return agent.prompt({ sessionId, prompt: [{ type: "text", text: userText }] });
    };

    await play("first question", "first answer", 1);
    await play("second question", "second answer", 3);

    const llms = byName(exporter.getFinishedSpans(), "llm:");
    expect(llms).toHaveLength(2);
    const roles = (span: ReadableSpan): unknown[] =>
      Array.from({ length: 8 }, (_, i) => attr(span, `llm.input_messages.${i}.message.role`)).filter(Boolean);
    expect(roles(llms[0])).toEqual(["system", "user"]);
    expect(roles(llms[1])).toEqual(["system", "user", "assistant", "user"]);
    expect(attr(llms[1], "llm.input_messages.0.message.content")).toBe("You are the canary.");
    expect(attr(llms[1], "llm.input_messages.1.message.content")).toBe("first question");
    expect(attr(llms[1], "llm.input_messages.2.message.content")).toBe("first answer");
    expect(attr(llms[1], "llm.input_messages.3.message.content")).toBe("second question");

    // an agy that is replaced remembers nothing: the third turn shows only itself (and the system instructions again)
    proc.onExit();
    await play("third question", "third answer", 5);
    const third = byName(exporter.getFinishedSpans(), "llm:")[2];
    expect(roles(third)).toEqual(["system", "user"]);
    expect(attr(third, "llm.input_messages.1.message.content")).toBe("third question");
  });
});

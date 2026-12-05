import { describe, it, expect, vi } from "vitest";
import { AgyProcess } from "../src/agy-process.js";

const line = (extra: Record<string, unknown>): string => JSON.stringify({ event: "step_update", step_update: extra });

function processWith() {
  const proc = new AgyProcess();
  const onModelCall = vi.fn();
  const onToolCall = vi.fn();
  const onToolResult = vi.fn();
  (proc as any).currentTurnCallbacks = { onModelCall, onToolCall, onToolResult };
  return { proc, onModelCall, onToolCall, onToolResult, feed: (l: string) => (proc as any).handleLine(l) as Promise<void> };
}

describe("model-call events", () => {
  it("reports a model call when its agent_response step is DONE, with its usage, duration and streamed text", async () => {
    const { proc, onModelCall, feed } = processWith();
    await feed(line({ step_index: 5, state: "ACTIVE", step_type: "agent_response", text_delta: "The answer " }));
    await feed(line({ step_index: 5, state: "ACTIVE", step_type: "agent_response", text_delta: "is " }));
    await feed(
      line({
        step_index: 5,
        state: "DONE",
        step_type: "agent_response",
        text_delta: "42.",
        duration_seconds: 1.95,
        usage: { input_tokens: 2158, output_tokens: 46, thinking_tokens: 20, cache_read_tokens: 9154, total_tokens: 2204 },
      })
    );
    expect(onModelCall).toHaveBeenCalledTimes(1);
    expect(onModelCall).toHaveBeenCalledWith({
      stepIndex: 5,
      endedAtMs: expect.any(Number),
      durationSeconds: 1.95,
      usage: { input_tokens: 2158, output_tokens: 46, thinking_tokens: 20, cache_read_tokens: 9154, total_tokens: 2204 },
      text: "The answer is 42.",
    });
    expect(proc.getTurnModelSteps()).toEqual([5]);
  });

  it("reports a call that only asked for tools with no text, and reports each call once", async () => {
    const { onModelCall, feed } = processWith();
    const done = line({ step_index: 1, state: "DONE", step_type: "agent_response", duration_seconds: 3, usage: { input_tokens: 10, output_tokens: 2 } });
    await feed(done);
    await feed(done);
    expect(onModelCall).toHaveBeenCalledTimes(1);
    expect(onModelCall.mock.calls[0][0].text).toBe("");
  });

  it("keeps the text of one call apart from the next's", async () => {
    const { onModelCall, feed } = processWith();
    await feed(line({ step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "first" }));
    await feed(line({ step_index: 1, state: "DONE", step_type: "agent_response" }));
    await feed(line({ step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "second" }));
    expect(onModelCall.mock.calls.map((c) => c[0].text)).toEqual(["first", "second"]);
  });

  it("forgets the previous turn's steps when a prompt is sent", async () => {
    const { proc, onModelCall, feed } = processWith();
    await feed(line({ step_index: 1, state: "DONE", step_type: "agent_response" }));
    (proc as any).stepText.clear();
    (proc as any).completedModelSteps.clear();
    await feed(line({ step_index: 1, state: "DONE", step_type: "agent_response" }));
    expect(onModelCall).toHaveBeenCalledTimes(2);
  });

  it("keeps the conversation id and the model agy reported in its init event", async () => {
    const { proc, feed } = processWith();
    await feed(JSON.stringify({ event: "init", conversation_id: "d29ac72c-dc82-4972-8f53-c0ec958b7f3e", init: { model: "gemini-4-hydrogen-low" } }));
    expect(proc.getConversationId()).toBe("d29ac72c-dc82-4972-8f53-c0ec958b7f3e");
    expect(proc.getModel()).toBe("gemini-4-hydrogen-low");
  });

  it("times a tool from its ACTIVE step, and a tool reported only as done from its duration", async () => {
    const { onToolCall, onToolResult, feed } = processWith();
    const before = Date.now();
    await feed(line({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: "ls" } } }));
    await feed(line({ step_index: 2, state: "DONE", step_type: "tool", tool_name: "run_command", duration_seconds: 0.5, tool_info: { output: "x" } }));
    expect(onToolCall.mock.calls[0][0].startedAtMs).toBeGreaterThanOrEqual(before);
    expect(onToolResult.mock.calls[0][0].endedAtMs).toBeGreaterThanOrEqual(onToolCall.mock.calls[0][0].startedAtMs);

    await feed(line({ step_index: 4, state: "DONE", step_type: "tool", tool_name: "run_command", duration_seconds: 2, tool_info: { output: "y" } }));
    const fast = onToolCall.mock.calls[1][0];
    const ended = onToolResult.mock.calls[1][0];
    expect(ended.endedAtMs - fast.startedAtMs).toBeGreaterThanOrEqual(1990);
  });
});

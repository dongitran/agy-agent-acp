import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyAcpAgent } from "../src/agy-agent.js";
import { initTelemetry } from "../src/telemetry.js";
import type { AgentContext } from "@agentclientprotocol/sdk";

// docs/028-05 & 028-07: Tool span wiring tests between AgyProcess, AgyAcpAgent, and TelemetryEngine.
const step = (step_index: number, state: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    event: "step_update",
    step_update: {
      step_index,
      state,
      step_type: "tool",
      tool_name: "run_command",
      tool_info: { parameters: { CommandLine: `cmd-${step_index}` }, ...extra },
    },
  });

describe("tool span wiring between AgyProcess and AgyAcpAgent", () => {
  it("opens and closes every tool span under its own step index", async () => {
    const agent = new AgyAcpAgent({ notify: vi.fn() } as unknown as AgentContext);
    const turnHandle = { startToolSpan: vi.fn(), endToolSpan: vi.fn(), recordModelCall: vi.fn(), recordUsage: vi.fn(), end: vi.fn() };
    (agent as any).telemetry = { startTurnSpan: () => turnHandle, backgroundFlush: vi.fn(), shutdown: vi.fn() };
    const { sessionId } = await agent.newSession({ cwd: "/workspace" });
    const proc = (agent as any).sessions.get(sessionId).process;
    proc.sendPrompt = vi.fn().mockImplementation(async (_prompt: string, callbacks: unknown) => {
      proc.currentTurnCallbacks = callbacks;
      for (const idx of [2, 4, 6]) {
        await proc.handleLine(step(idx, "ACTIVE"));
        await proc.handleLine(step(idx, "DONE", { output: `out-${idx}` }));
      }
      return "end_turn";
    });

    await agent.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] });

    expect(turnHandle.startToolSpan.mock.calls.map((c) => c[0])).toEqual([2, 4, 6]);
    expect(turnHandle.endToolSpan.mock.calls.map((c) => [c[0], c[2]])).toEqual([
      [2, "out-2"],
      [4, "out-4"],
      [6, "out-6"],
    ]);
    expect(turnHandle.end).toHaveBeenCalledWith("OK", "", undefined, undefined, expect.anything());
  });

  it("handles fast tools that emit DONE directly without preceding ACTIVE", async () => {
    const agent = new AgyAcpAgent({ notify: vi.fn() } as unknown as AgentContext);
    const turnHandle = { startToolSpan: vi.fn(), endToolSpan: vi.fn(), recordModelCall: vi.fn(), recordUsage: vi.fn(), end: vi.fn() };
    (agent as any).telemetry = { startTurnSpan: () => turnHandle, backgroundFlush: vi.fn(), shutdown: vi.fn() };
    const { sessionId } = await agent.newSession({ cwd: "/workspace" });
    const proc = (agent as any).sessions.get(sessionId).process;
    proc.sendPrompt = vi.fn().mockImplementation(async (_prompt: string, callbacks: unknown) => {
      proc.currentTurnCallbacks = callbacks;
      // Fast tool: directly DONE without ACTIVE
      await proc.handleLine(step(10, "DONE", { output: "fast-out" }));
      return "end_turn";
    });

    await agent.prompt({ sessionId, prompt: [{ type: "text", text: "fast tool test" }] });

    expect(turnHandle.startToolSpan).toHaveBeenCalledWith(10, "run_command", { CommandLine: "cmd-10" }, expect.any(Number));
    expect(turnHandle.endToolSpan).toHaveBeenCalledWith(10, "run_command", "fast-out", undefined, expect.any(Number));
  });

  describe("a tool output agy kept in a file", () => {
    const conversation = "d29ac72c-dc82-4972-8f53-c0ec958b7f3e";
    let brain: string | undefined;
    afterEach(() => {
      vi.unstubAllEnvs();
      if (brain) {
        rmSync(brain, { recursive: true, force: true });
        brain = undefined;
      }
    });

    const run = async (done: Record<string, unknown>, saved?: string) => {
      brain = mkdtempSync(join(tmpdir(), "agy-brain-"));
      vi.stubEnv("AGY_ACP_BRAIN_DIR", brain);
      if (saved !== undefined) {
        const steps = join(brain, conversation, ".system_generated", "steps", "5");
        mkdirSync(steps, { recursive: true });
        writeFileSync(join(steps, "output.txt"), saved);
      }
      const agent = new AgyAcpAgent({ notify: vi.fn() } as unknown as AgentContext);
      const turnHandle = { startToolSpan: vi.fn(), endToolSpan: vi.fn(), recordModelCall: vi.fn(), recordUsage: vi.fn(), end: vi.fn() };
      (agent as any).telemetry = { startTurnSpan: () => turnHandle, backgroundFlush: vi.fn(), shutdown: vi.fn() };
      const { sessionId } = await agent.newSession({ cwd: "/workspace" });
      const proc = (agent as any).sessions.get(sessionId).process;
      proc.conversationId = conversation;
      proc.sendPrompt = vi.fn().mockImplementation(async (_prompt: string, callbacks: unknown) => {
        proc.currentTurnCallbacks = callbacks;
        await proc.handleLine(step(5, "ACTIVE"));
        await proc.handleLine(step(5, "DONE", done));
        return "end_turn";
      });
      await agent.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] });
      return turnHandle;
    };

    it("takes the output and its size from the file when the stream reports none", async () => {
      const handle = await run({}, "the long result");
      expect(handle.endToolSpan).toHaveBeenCalledWith(5, "run_command", "the long result", undefined, expect.any(Number), 15);
    });

    it("keeps the stream's output when it has one", async () => {
      const handle = await run({ output: "short" }, "the long result");
      expect(handle.endToolSpan).toHaveBeenCalledWith(5, "run_command", "short", undefined, expect.any(Number));
    });

    it("reports no output when the stream has none and agy saved none", async () => {
      const handle = await run({});
      expect(handle.endToolSpan).toHaveBeenCalledWith(5, "run_command", undefined, undefined, expect.any(Number));
    });
  });

  it("records error when tool fails with ERROR state", async () => {
    const agent = new AgyAcpAgent({ notify: vi.fn() } as unknown as AgentContext);
    const turnHandle = { startToolSpan: vi.fn(), endToolSpan: vi.fn(), recordModelCall: vi.fn(), recordUsage: vi.fn(), end: vi.fn() };
    (agent as any).telemetry = { startTurnSpan: () => turnHandle, backgroundFlush: vi.fn(), shutdown: vi.fn() };
    const { sessionId } = await agent.newSession({ cwd: "/workspace" });
    const proc = (agent as any).sessions.get(sessionId).process;
    proc.sendPrompt = vi.fn().mockImplementation(async (_prompt: string, callbacks: unknown) => {
      proc.currentTurnCallbacks = callbacks;
      await proc.handleLine(step(2, "ACTIVE"));
      await proc.handleLine(step(2, "ERROR", { error: { message: "Command timed out" } }));
      return "end_turn";
    });

    await agent.prompt({ sessionId, prompt: [{ type: "text", text: "error test" }] });

    expect(turnHandle.startToolSpan).toHaveBeenCalledWith(2, "run_command", { CommandLine: "cmd-2" }, expect.any(Number));
    expect(turnHandle.endToolSpan).toHaveBeenCalledWith(2, "run_command", undefined, { message: "Command timed out" }, expect.any(Number));
  });

  it("records CANCELLED on turn span when turn is cancelled", async () => {
    const agent = new AgyAcpAgent({ notify: vi.fn() } as unknown as AgentContext);
    const turnHandle = { startToolSpan: vi.fn(), endToolSpan: vi.fn(), recordModelCall: vi.fn(), recordUsage: vi.fn(), end: vi.fn() };
    (agent as any).telemetry = { startTurnSpan: () => turnHandle, backgroundFlush: vi.fn(), shutdown: vi.fn() };
    const { sessionId } = await agent.newSession({ cwd: "/workspace" });
    const proc = (agent as any).sessions.get(sessionId).process;
    proc.sendPrompt = vi.fn().mockImplementation(async () => {
      return "cancelled";
    });

    const stopReason = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "cancel test" }] });

    expect(stopReason.stopReason).toBe("cancelled");
    expect(turnHandle.end).toHaveBeenCalledWith("CANCELLED", "", undefined, undefined, expect.anything());
  });

  it("guarantees fail-open behavior in initTelemetry when endpoint is missing", async () => {
    const originalEndpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    const originalGeneral = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

    try {
      const tel = await initTelemetry();
      expect(tel).toBeNull();
    } finally {
      if (originalEndpoint) {
        process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = originalEndpoint;
      }
      if (originalGeneral) {
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = originalGeneral;
      }
    }
  });
});

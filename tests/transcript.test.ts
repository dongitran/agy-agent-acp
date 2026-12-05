import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brainDir, readPlannerDetails } from "../src/transcript.js";

describe("readPlannerDetails", () => {
  let dir: string;
  const conversation = "d29ac72c-dc82-4972-8f53-c0ec958b7f3e";

  const write = (lines: unknown[]): void => {
    const logs = join(dir, conversation, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "transcript.jsonl"), lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agy-brain-"));
    vi.stubEnv("AGY_ACP_BRAIN_DIR", dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the model and the reasoning of the model calls asked for", async () => {
    write([
      { step_index: 0, type: "USER_INPUT", content: "hi" },
      { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-low", thinking: "  look first\n\n", tool_calls: [] },
      { step_index: 2, type: "GENERIC", content: "tool output" },
      { step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-low", content: "done" },
      { step_index: 5, type: "PLANNER_RESPONSE", model: "other", thinking: "not asked for" },
    ]);
    const details = await readPlannerDetails(conversation, new Set([1, 3]));
    expect([...details.keys()]).toEqual([1, 3]);
    expect(details.get(1)).toEqual({ thinking: "look first", model: "gemini-4-hydrogen-low" });
    expect(details.get(3)).toEqual({ model: "gemini-4-hydrogen-low" });
  });

  it("skips a line that is not JSON yet", async () => {
    write(['{"step_index": 1, "type": "PLANNER_RESPONSE", "thinking": "ok"}', '{"step_index": 3, "type": "PLANNER_RESP']);
    const details = await readPlannerDetails(conversation, new Set([1, 3]));
    expect([...details.keys()]).toEqual([1]);
  });

  it("returns nothing when there is no transcript, no step asked for, or a conversation id that is not one", async () => {
    expect((await readPlannerDetails(conversation, new Set([1]))).size).toBe(0);
    write([{ step_index: 1, type: "PLANNER_RESPONSE", thinking: "x" }]);
    expect((await readPlannerDetails(conversation, new Set())).size).toBe(0);
    expect((await readPlannerDetails("../../etc", new Set([1]))).size).toBe(0);
  });

  it("defaults to the brain folder under agy's home", () => {
    vi.unstubAllEnvs();
    vi.stubEnv("HOME", "/home/agent");
    expect(brainDir()).toBe("/home/agent/.gemini/antigravity-cli/brain");
  });
});

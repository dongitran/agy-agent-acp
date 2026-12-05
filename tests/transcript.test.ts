import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brainDir, readPlannerDetails, readStepOutput } from "../src/transcript.js";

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

describe("readStepOutput", () => {
  let dir: string;
  const conversation = "d29ac72c-dc82-4972-8f53-c0ec958b7f3e";
  const stepDir = (step: number): string => join(dir, conversation, ".system_generated", "steps", String(step));
  const save = (step: number, text: string): void => {
    mkdirSync(stepDir(step), { recursive: true });
    writeFileSync(join(stepDir(step), "output.txt"), text);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agy-brain-"));
    vi.stubEnv("AGY_ACP_BRAIN_DIR", dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the output agy saved for a step, and its size", async () => {
    save(7, "<result>é ✓</result>");
    expect(await readStepOutput(conversation, 7, undefined, 0)).toEqual({
      text: "<result>é ✓</result>",
      bytes: Buffer.byteLength("<result>é ✓</result>", "utf8"),
    });
  });

  it("reads only the start of a file larger than the limit but reports its whole size", async () => {
    save(7, "a".repeat(1000));
    expect(await readStepOutput(conversation, 7, 100, 0)).toEqual({ text: "a".repeat(100), bytes: 1000 });
  });

  it("returns nothing for a step with no file, a conversation id that is not one, or a bad step index", async () => {
    expect(await readStepOutput(conversation, 7, undefined, 0)).toBeUndefined();
    save(7, "x");
    expect(await readStepOutput("../../etc", 7, undefined, 0)).toBeUndefined();
    expect(await readStepOutput(conversation, -1, undefined, 0)).toBeUndefined();
    expect(await readStepOutput(conversation, 1.5, undefined, 0)).toBeUndefined();
  });

  it("waits once for a file agy is still writing", async () => {
    setTimeout(() => save(3, "late"), 30);
    expect(await readStepOutput(conversation, 3, undefined, 200)).toEqual({ text: "late", bytes: 4 });
  });
});

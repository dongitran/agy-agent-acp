import { homedir } from "node:os";
import { join } from "node:path";
import { open } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * What agy keeps about a model call that its stream-json output leaves out. Every conversation has a transcript,
 * `<brain>/<conversation id>/.system_generated/logs/transcript.jsonl`, with one JSON line per step; a `PLANNER_RESPONSE`
 * line is a model call and carries the model's id and its reasoning text (`thinking`). The line's `step_index` is the
 * stream's.
 */
export interface PlannerDetail {
  thinking?: string;
  model?: string;
}

/** agy's conversation folders: `AGY_ACP_BRAIN_DIR` (tests, or an agy with another home), else `~/.gemini/antigravity-cli/brain`. */
export function brainDir(): string {
  return process.env.AGY_ACP_BRAIN_DIR || join(process.env.HOME || homedir(), ".gemini", "antigravity-cli", "brain");
}

/** A transcript larger than this is read from its end: the steps of the turn that just ended are the newest. */
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;

async function readTail(path: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(path, "r");
    const { size } = await handle.stat();
    const length = Math.min(size, MAX_TRANSCRIPT_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const text = buffer.toString("utf8");
    // a read that starts mid-file begins inside a line: drop it
    return size > length ? text.slice(text.indexOf("\n") + 1) : text;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** The model and the reasoning of each model call of a conversation, by step index; empty when there is no transcript. */
export async function readPlannerDetails(conversationId: string, steps: ReadonlySet<number>): Promise<Map<number, PlannerDetail>> {
  const details = new Map<number, PlannerDetail>();
  if (!/^[A-Za-z0-9-]+$/.test(conversationId) || steps.size === 0) {
    return details;
  }
  const text = await readTail(join(brainDir(), conversationId, ".system_generated", "logs", "transcript.jsonl"));
  if (!text) {
    return details;
  }
  for (const line of text.split("\n")) {
    if (!line.includes('"PLANNER_RESPONSE"')) {
      continue;
    }
    try {
      const entry = JSON.parse(line) as { step_index?: unknown; type?: unknown; thinking?: unknown; model?: unknown };
      if (entry.type !== "PLANNER_RESPONSE" || typeof entry.step_index !== "number" || !steps.has(entry.step_index)) {
        continue;
      }
      details.set(entry.step_index, {
        ...(typeof entry.thinking === "string" && entry.thinking.trim() ? { thinking: entry.thinking.trim() } : {}),
        ...(typeof entry.model === "string" && entry.model ? { model: entry.model } : {}),
      });
    } catch {
      // a line that is not JSON (a write in progress) is skipped
    }
  }
  return details;
}

/** What agy kept of a tool step's output in a file of its own. */
export interface SavedStepOutput {
  /** The start of the file, at most `maxBytes` of it. */
  text: string;
  /** The size of the whole file. */
  bytes: number;
}

/** The most of an output file read for a trace: a recorded value is cut far below this anyway (`AGY_ACP_TRACE_VALUE_CHARS`). */
export const MAX_SAVED_OUTPUT_BYTES = 1024 * 1024;

async function readFileHead(path: string, maxBytes: number): Promise<SavedStepOutput | undefined> {
  let handle;
  try {
    handle = await open(path, "r");
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return { text: buffer.subarray(0, bytesRead).toString("utf8"), bytes: size };
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * The output of a tool step that agy's stream left out. agy keeps the output of a command or an MCP tool in
 * `<brain>/<conversation id>/.system_generated/steps/<step index>/output.txt`, and reports it in its stream only when it is
 * short: a long one (a search result, a page) is "saved to" that file and the step's `output` is missing. Undefined when
 * the step has no such file; a file that is not there yet is waited for once, since agy writes it as the step ends.
 */
export async function readStepOutput(
  conversationId: string,
  stepIndex: number,
  maxBytes: number = MAX_SAVED_OUTPUT_BYTES,
  retryDelayMs = 100
): Promise<SavedStepOutput | undefined> {
  if (!/^[A-Za-z0-9-]+$/.test(conversationId) || !Number.isInteger(stepIndex) || stepIndex < 0) {
    return undefined;
  }
  const path = join(brainDir(), conversationId, ".system_generated", "steps", String(stepIndex), "output.txt");
  const first = await readFileHead(path, maxBytes);
  if (first || retryDelayMs <= 0) {
    return first;
  }
  await sleep(retryDelayMs);
  return readFileHead(path, maxBytes);
}

import { execFile, spawn, ChildProcess } from "node:child_process";
import * as readline from "node:readline";
import { Logger } from "./utils.js";

export interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export interface AgyEvent {
  event: string;
  conversation_id?: string;
  init?: {
    model?: string;
    cwd?: string;
    tools?: string[];
    permission_mode?: string;
  };
  step_update?: {
    conversation_id?: string;
    step_index?: number;
    state?: string;
    step_type?: string;
    text_delta?: string;
    duration_seconds?: number;
    tool_name?: string;
    tool_info?: {
      name?: string;
      parameters?: Record<string, unknown>;
      output?: string;
      error?: {
        type?: string;
        message?: string;
      };
    };
    usage?: AgyUsage;
  };
  result?: {
    conversation_id?: string;
    status?: string;
    /** Set by agy 1.4.11 and later when a turn ended early: `print_timeout`, `interrupted` or `error`. */
    finished_reason?: string;
    response?: string;
    error?: string;
    duration_seconds?: number;
    num_turns?: number;
    usage?: AgyUsage;
  };
}

export interface ToolCallEvent {
  stepIndex: number;
  toolName: string;
  parameters?: Record<string, unknown>;
  /** When the tool started: agy's ACTIVE step arrived, or (a tool agy reports only as done) its end less its duration. */
  startedAtMs: number;
}

/** A call of the model that finished: an `agent_response` step, which carries the call's usage and duration. */
export interface ModelCallEvent {
  stepIndex: number;
  /** When agy reported the call done. */
  endedAtMs: number;
  durationSeconds?: number;
  usage?: AgyUsage;
  /** The text the call produced; empty for a call that only asked for tools. */
  text: string;
}

export interface ToolResultEvent {
  stepIndex: number;
  toolName: string;
  durationSeconds?: number;
  endedAtMs: number;
  output?: string;
  error?: {
    type?: string;
    message?: string;
  };
}

export type ToolCallCallback = (event: ToolCallEvent) => Promise<void> | void;

export interface TurnCallbacks {
  onTextDelta?: (text: string) => Promise<void> | void;
  onToolCall?: ToolCallCallback;
  onToolResult?: (event: ToolResultEvent) => Promise<void> | void;
  onUsage?: (usage: AgyUsage) => Promise<void> | void;
  onModelCall?: (event: ModelCallEvent) => Promise<void> | void;
}

/**
 * How an agy run failed: a sign-in that did not finish, a result for a run that errored or did not finish, or an agy
 * that died before it answered.
 */
export type AgyFailureKind = "sign-in" | "error-result" | "exited";

/**
 * A turn that agy could not run. `beforeOutput` is true when agy reported nothing for the turn (no step, no text, no
 * tool call), so running the same prompt again cannot repeat anything the agent already did.
 */
export class AgyRunError extends Error {
  public readonly kind: AgyFailureKind;
  public readonly beforeOutput: boolean;

  constructor(message: string, kind: AgyFailureKind, beforeOutput: boolean) {
    super(message);
    this.name = "AgyRunError";
    this.kind = kind;
    this.beforeOutput = beforeOutput;
  }
}

/**
 * agy (1.3.1 through 1.4.8) gives its silent sign-in a fixed 10 seconds, with no flag, variable or setting to change
 * it. When the stored access token has expired, that window holds a token refresh and a user-info call; on a slow
 * network they can take longer, and agy ends the run with this error although the stored login is still valid.
 */
const SIGN_IN_ERROR = /authentication (failed|required)|not logged in|silent auth failed/i;

export function isSignInError(message: string | undefined): boolean {
  return typeof message === "string" && SIGN_IN_ERROR.test(message);
}

/**
 * Statuses of a run that stopped short of an answer without failing: it was canceled or interrupted, or agy is waiting
 * for input. A failed turn would make the client run the same prompt again. CANCELLED is kept beside the documented
 * CANCELED.
 */
const UNFINISHED_NOT_FAILED = new Set(["CANCELED", "CANCELLED", "INTERRUPTED", "WAITING"]);

/**
 * The ACP stop reason for agy's result, or null when the turn is to fail. Only a SUCCESS without finished_reason is an
 * answer; a status this does not know fails rather than passing for one.
 */
function stopReasonOf(status = "", finishedReason = ""): "end_turn" | "cancelled" | null {
  if (status === "ERROR" || (finishedReason && finishedReason !== "interrupted")) {
    return null;
  }
  if (finishedReason === "interrupted" || UNFINISHED_NOT_FAILED.has(status)) {
    return "cancelled";
  }
  return status === "SUCCESS" ? "end_turn" : null;
}

/**
 * Sessions with MCP servers give agy a second workspace folder with `--add-dir`. Before 1.5.32 such a folder took the
 * working directory's place as the primary workspace when it sorted first (agy's changelog,
 * https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md).
 */
export const MIN_AGY_VERSION_FOR_MCP = "1.5.32";

/** The x.y.z of `agy --version`, undefined when it printed none. Rejects when agy could not be run. */
export function readAgyVersion(): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    execFile("agy", ["--version"], { timeout: 10_000, env: process.env }, (err, stdout, stderr) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(/\d+\.\d+\.\d+/.exec(`${stdout}\n${stderr}`)?.[0]);
    });
  });
}

const withTimeout = <T>(promise: Promise<T> | void, ms = 3000): Promise<T | void> => {
  if (!promise || typeof (promise as Promise<T>).then !== "function") {
    return Promise.resolve(promise);
  }
  return Promise.race([
    promise as Promise<T>,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`Callback execution timed out after ${ms}ms`)), ms)
    ),
  ]);
};

export class AgyProcess {
  private child: ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private cwd: string;
  private logger?: Logger;
  /** Folders agy adds to its workspace (`--add-dir`). */
  private addDirs: readonly string[];
  private conversationId?: string;
  private model?: string;
  private currentTurnResolve: ((stopReason: string) => void) | null = null;
  private currentTurnReject: ((err: Error) => void) | null = null;
  private currentTurnCallbacks: TurnCallbacks | null = null;
  private isKilled = false;
  private hasEmittedTextThisTurn = false;
  /** agy reported a step (text, tool call or other) for the current turn. */
  private hasOutputThisTurn = false;
  private activeToolSteps = new Set<number>();
  /** Tool steps whose DONE or ERROR this turn already handled: agy may repeat it. */
  private completedToolSteps = new Set<number>();
  /** The text each model call of this turn has streamed so far, by step index. */
  private stepText = new Map<number, string>();
  /** Model calls whose DONE this turn already reported. */
  private completedModelSteps = new Set<number>();
  /** Sequential queue for lifecycle-altering lines (tool, result, init) to prevent microtask races. */
  private lineQueue: Promise<void> = Promise.resolve();
  private pendingLines = 0;
  public onExit?: () => void;

  /**
   * Waits for all queued stdout lines to be fully processed by callbacks.
   */
  public async drainQueue(): Promise<void> {
    await this.lineQueue;
  }

  /** The id of agy's conversation (its `init` event), whose transcript holds what the stream leaves out. */
  public getConversationId(): string | undefined {
    return this.conversationId;
  }

  /** The step indices of the model calls this turn has finished, for reading their details from agy's transcript. */
  public getTurnModelSteps(): number[] {
    return [...this.completedModelSteps];
  }

  /** The model agy reported in its `init` event. */
  public getModel(): string | undefined {
    return this.model;
  }

  constructor(cwd: string, logger?: Logger, addDirs: readonly string[] = []) {
    this.cwd = cwd;
    this.logger = logger;
    this.addDirs = addDirs;
  }

  public start(): void {
    if (this.child && !this.child.killed) {
      return;
    }

    const args = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      ...this.addDirs.flatMap((dir) => ["--add-dir", dir]),
    ];

    this.logger?.log(`[AgyProcess] Spawning agy in ${this.cwd} with args: ${args.join(" ")}`);

    this.child = spawn("agy", args, {
      cwd: this.cwd,
      env: process.env,
      stdio: ["pipe", "pipe", "inherit"],
    });

    if (!this.child.stdout || !this.child.stdin) {
      throw new Error("Failed to create pipes for agy process");
    }

    this.rl = readline.createInterface({
      input: this.child.stdout,
      terminal: false,
    });

    // An agy's listeners act only while it is this session's agy: once endProcess() has let it go (a restart, or the
    // end of a turn), its late output or exit must not touch the next agy's turn.
    const child = this.child;
    this.lineQueue = Promise.resolve();
    this.pendingLines = 0;

    this.rl.on("line", (line: string) => {
      if (this.child !== child) {
        return;
      }

      // Fast-path: agent_response text_delta does not alter lifecycle state, so dispatch directly
      // to eliminate streaming latency penalties without blocking on sequential queue.
      if (line.includes('"agent_response"') && line.includes('"text_delta"')) {
        this.handleLine(line).catch((err) => {
          this.logger?.error("[AgyProcess] Unhandled error in fast-path handleLine:", err);
        });
        return;
      }

      // Lifecycle events (tool, result, init, etc.) are strictly sequenced.
      this.pendingLines++;
      if (this.pendingLines > 50 && this.child?.stdout && !this.child.stdout.isPaused()) {
        this.child.stdout.pause();
      }

      this.lineQueue = this.lineQueue
        .then(() => (this.child === child ? this.handleLine(line) : undefined))
        .catch((err) => {
          this.logger?.error("[AgyProcess] Unhandled error in queued handleLine:", err);
        })
        .finally(() => {
          this.pendingLines--;
          if (this.pendingLines < 10 && this.child?.stdout && this.child.stdout.isPaused()) {
            this.child.stdout.resume();
          }
        });
    });

    this.child.on("error", (err: Error) => {
      if (this.child !== child) {
        return;
      }
      this.logger?.error("[AgyProcess] Child process error:", err);
      if (this.currentTurnReject) {
        this.currentTurnReject(err);
        this.currentTurnReject = null;
        this.currentTurnResolve = null;
      }
    });

    this.child.on("exit", (code: number | null, signal: string | null) => {
      if (this.child !== child) {
        return;
      }
      this.logger?.log(`[AgyProcess] Child exited with code ${code}, signal ${signal}`);
      if (this.currentTurnReject && !this.isKilled && signal !== "SIGINT" && code !== 0) {
        // agy died with the turn still open: fail the turn rather than end it as if agy had answered
        const reject = this.currentTurnReject;
        this.currentTurnResolve = null;
        this.currentTurnReject = null;
        this.currentTurnCallbacks = null;
        reject(new AgyRunError(`agy exited with code ${code}, signal ${signal} before it answered`, "exited",
          !this.hasOutputThisTurn));
      } else if (this.currentTurnResolve && !this.isKilled) {
        const stopReason = signal === "SIGINT" ? "cancelled" : "end_turn";
        this.currentTurnResolve(stopReason);
        this.currentTurnResolve = null;
        this.currentTurnReject = null;
      }
      this.child = null;
      this.rl = null;
      this.onExit?.();
    });
  }

  /**
   * Lets the current agy go at once and stops it: the next prompt starts a fresh agy, and onExit tells the session to
   * send the system prompt again. Its listeners stop acting the moment it is let go.
   */
  public endProcess(reason: string): void {
    const child = this.child;
    if (!child) {
      return;
    }
    this.child = null;
    this.rl = null;
    this.onExit?.();
    this.logger?.log(`[AgyProcess] Ending agy: ${reason}`);
    if (!child.killed) {
      child.kill("SIGTERM");
    }
  }

  private async handleLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    let event: AgyEvent;
    try {
      event = JSON.parse(trimmed) as AgyEvent;
    } catch {
      this.logger?.error("[AgyProcess] Failed to parse JSON line from agy:", trimmed);
      return;
    }

    if (event.event === "init") {
      this.conversationId = event.conversation_id;
      this.model = typeof event.init?.model === "string" ? event.init.model : this.model;
      this.logger?.log(`[AgyProcess] Init event: conversation_id=${this.conversationId}`);
    } else if (event.event === "step_update" && event.step_update) {
      const step = event.step_update;
      this.hasOutputThisTurn = true;
      if (step.step_type === "agent_response" && step.text_delta) {
        this.hasEmittedTextThisTurn = true;
        const stepIndex = step.step_index ?? 0;
        this.stepText.set(stepIndex, (this.stepText.get(stepIndex) ?? "") + step.text_delta);
        if (this.currentTurnCallbacks?.onTextDelta) {
          await this.currentTurnCallbacks.onTextDelta(step.text_delta);
        }
      } else if (step.step_type === "tool" && step.tool_name) {
        const stepIndex = step.step_index ?? 0;
        const toolName = step.tool_name;
        const isDone = step.state === "DONE" || step.state === "ERROR";
        const isActive =
          step.state === "ACTIVE" ||
          (!step.state && step.tool_info?.output === undefined && step.tool_info?.error === undefined);

        if (isActive && this.currentTurnCallbacks?.onToolCall) {
          this.activeToolSteps.add(stepIndex);
          await withTimeout(
            this.currentTurnCallbacks.onToolCall({
              stepIndex,
              toolName,
              parameters: step.tool_info?.parameters,
              startedAtMs: Date.now(),
            })
          ).catch((err) => this.logger?.error(`[AgyProcess] Error in onToolCall for step ${stepIndex}:`, err));
        } else if (isDone && this.completedToolSteps.has(stepIndex)) {
          this.logger?.log(`[AgyProcess] Ignoring repeated ${step.state} for tool step ${stepIndex}`);
        } else if (isDone) {
          this.completedToolSteps.add(stepIndex);
          // Fast-tool safeguard: if DONE arrives without a preceding ACTIVE, synthesize onToolCall first
          if (!this.activeToolSteps.has(stepIndex) && this.currentTurnCallbacks?.onToolCall) {
            await withTimeout(
              this.currentTurnCallbacks.onToolCall({
                stepIndex,
                toolName,
                parameters: step.tool_info?.parameters,
                startedAtMs: Date.now() - Math.round((step.duration_seconds ?? 0) * 1000),
              })
            ).catch((err) => this.logger?.error(`[AgyProcess] Error in fast-tool onToolCall for step ${stepIndex}:`, err));
          }
          this.activeToolSteps.delete(stepIndex);

          if (this.currentTurnCallbacks?.onToolResult) {
            await withTimeout(
              this.currentTurnCallbacks.onToolResult({
                stepIndex,
                toolName,
                durationSeconds: step.duration_seconds,
                endedAtMs: Date.now(),
                output: step.tool_info?.output,
                error: step.tool_info?.error,
              })
            ).catch((err) => this.logger?.error(`[AgyProcess] Error in onToolResult for step ${stepIndex}:`, err));
          }
        }
      }

      if (step.step_type === "agent_response" && step.state === "DONE") {
        const stepIndex = step.step_index ?? 0;
        if (!this.completedModelSteps.has(stepIndex)) {
          this.completedModelSteps.add(stepIndex);
          const text = this.stepText.get(stepIndex) ?? "";
          this.stepText.delete(stepIndex);
          if (this.currentTurnCallbacks?.onModelCall) {
            await withTimeout(
              this.currentTurnCallbacks.onModelCall({
                stepIndex,
                endedAtMs: Date.now(),
                durationSeconds: step.duration_seconds,
                usage: step.usage,
                text,
              })
            ).catch((err) => this.logger?.error(`[AgyProcess] Error in onModelCall for step ${stepIndex}:`, err));
          }
        }
      }

      if (step.usage && this.currentTurnCallbacks?.onUsage) {
        await this.currentTurnCallbacks.onUsage(step.usage);
      }
    } else if (event.event === "result" && event.result) {
      const res = event.result;
      const early = res.finished_reason ? `, finished_reason=${res.finished_reason}` : "";
      this.logger?.log(`[AgyProcess] Result event: status=${res.status}${early}`);
      if (res.error) {
        this.logger?.error(`[AgyProcess] Result error: ${res.error}`);
      }

      const stopReason = stopReasonOf(res.status, res.finished_reason);
      if (!stopReason && this.currentTurnReject) {
        // agy could not run or finish the turn (a sign-in that did not finish, a 401 or 503 from the model API, …):
        // fail it with agy's own message, so the ACP client can retry it or say so, instead of ending it as if agy had
        // answered
        const reject = this.currentTurnReject;
        this.currentTurnResolve = null;
        this.currentTurnReject = null;
        this.currentTurnCallbacks = null;
        const fallback = res.status === "ERROR"
          ? "agy ended the run with an error"
          : `agy did not finish the run (status=${res.status}${early})`;
        const message = String(res.error || fallback).slice(0, 500);
        reject(new AgyRunError(message, isSignInError(res.error) ? "sign-in" : "error-result", !this.hasOutputThisTurn));
      } else {
        // If text was not streamed via text_delta but arrived in res.response, deliver it
        if (!this.hasEmittedTextThisTurn && res.response && this.currentTurnCallbacks?.onTextDelta) {
          this.logger?.log(`[AgyProcess] Emitting response from result event (${res.response.length} chars)`);
          await this.currentTurnCallbacks.onTextDelta(res.response);
        }

        if (res.usage && this.currentTurnCallbacks?.onUsage) {
          await this.currentTurnCallbacks.onUsage(res.usage);
        }

        if (this.currentTurnResolve && stopReason) {
          this.currentTurnResolve(stopReason);
          this.currentTurnResolve = null;
          this.currentTurnReject = null;
          this.currentTurnCallbacks = null;
        }
      }

      // AGY_ACP_EXIT_AFTER_TURN=1: one agy per turn. An ACP client may keep every session for good, and each idle agy
      // holds 75-100 MB; the next prompt starts a fresh agy, which gets the system prompt again.
      if (process.env.AGY_ACP_EXIT_AFTER_TURN === "1") {
        this.endProcess("turn over (AGY_ACP_EXIT_AFTER_TURN)");
      }
    }
  }

  public async sendPrompt(prompt: string, callbacks: TurnCallbacks): Promise<string> {
    this.hasEmittedTextThisTurn = false;
    this.hasOutputThisTurn = false;
    this.activeToolSteps.clear();
    this.completedToolSteps.clear();
    this.stepText.clear();
    this.completedModelSteps.clear();
    this.start();

    if (!this.child || !this.child.stdin) {
      throw new Error("Agy process is not running");
    }

    this.currentTurnCallbacks = callbacks;

    const payload = JSON.stringify({
      event: "user",
      message: {
        content: prompt,
      },
    }) + "\n";

    return new Promise<string>((resolve, reject) => {
      this.currentTurnResolve = resolve;
      this.currentTurnReject = reject;

      this.child!.stdin!.write(payload, (err) => {
        if (err) {
          this.logger?.error("[AgyProcess] Failed to write prompt to agy stdin:", err);
          reject(err);
        }
      });
    });
  }

  public cancel(): void {
    const resolve = this.currentTurnResolve;
    this.currentTurnResolve = null;
    this.currentTurnReject = null;
    this.currentTurnCallbacks = null;

    if (this.child && !this.child.killed) {
      this.logger?.log("[AgyProcess] Cancelling active turn via SIGINT");
      this.child.kill("SIGINT");
    }

    if (resolve) {
      resolve("cancelled");
    }
  }

  public dispose(): void {
    this.isKilled = true;
    if (this.child && !this.child.killed) {
      this.logger?.log("[AgyProcess] Disposing agy process");
      this.child.kill("SIGTERM");
    }
  }
}

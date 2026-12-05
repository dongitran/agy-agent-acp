import {
  agent as acpAgent,
  AgentContext,
  InitializeRequest,
  InitializeResponse,
  methods,
  ndJsonStream,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  StopReason,
  CloseSessionRequest,
  CloseSessionResponse,
  DeleteSessionRequest,
  DeleteSessionResponse,
  RequestError,
} from "@agentclientprotocol/sdk";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { AgyProcess, AgyRunError, ModelCallEvent, ToolCallEvent, ToolResultEvent } from "./agy-process.js";
import { getPackageVersion, Logger, nodeToWebReadable, nodeToWebWritable, sleep } from "./utils.js";
import { captureLlmMessages, initTelemetry, parseNostrContext, TelemetryEngine, TurnEndDetails } from "./telemetry.js";
import { readPlannerDetails, readStepOutput, type SavedStepOutput } from "./transcript.js";
import type { TraceMessage } from "./trace-messages.js";
import { initMetrics, MetricsService, RunRecord } from "./metrics.js";
import type { AgyUsage } from "./agy-process.js";

interface SessionData {
  sessionId: string;
  cwd: string;
  process: AgyProcess;
  isFirstPrompt: boolean;
  systemPrompt?: string;
  /** Set by cancel(); a prompt waiting to retry a sign-in stops instead. */
  cancelRequested: boolean;
  /**
   * What the session's agy holds in its conversation, as far as a trace needs it: system instructions, user messages,
   * answers and tool results of the earlier turns. Cleared whenever that agy is replaced (it remembers nothing then).
   */
  history: TraceMessage[];
}

/** Messages kept per session for the traces' inputs (the first one, the system instructions, always stays). */
const MAX_HISTORY_MESSAGES = 400;

/** JSON-RPC code of a failed turn: an implementation-defined server error, which ACP clients pass on with its message. */
const AGY_FAILED_TURN_CODE = -32000;

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const value = Number(raw);
  return Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

/**
 * How often a turn whose agy could not finish its sign-in is run again on a fresh agy, and the first wait before it
 * (doubled for each further retry). agy's own sign-in limit is a fixed 10 seconds; the refresh it was waiting for
 * often lands just after it, so a second agy a few seconds later usually starts at once. Retried only when agy reported
 * nothing for the turn, so nothing the agent did can run twice.
 */
export function signInRetryPolicy(): { retries: number; firstDelayMs: number } {
  return {
    retries: envInt("AGY_ACP_SIGNIN_RETRIES", 2, 0, 5),
    firstDelayMs: envInt("AGY_ACP_SIGNIN_RETRY_DELAY_MS", 2000, 0, 30000),
  };
}

export class AgyAcpAgent {
  private client: AgentContext;
  private logger?: Logger;
  private sessions = new Map<string, SessionData>();
  private telemetry?: TelemetryEngine;
  private telemetryInitPromise?: Promise<TelemetryEngine | undefined>;
  private metrics?: MetricsService;
  private metricsInitPromise?: Promise<MetricsService | undefined>;

  /** `options.metrics` replaces the env-built metrics (tests); null turns them off. */
  constructor(client: AgentContext, logger?: Logger, options: { metrics?: MetricsService | null } = {}) {
    this.client = client;
    this.logger = logger;
    if (options.metrics !== undefined) {
      this.metrics = options.metrics ?? undefined;
      this.metricsInitPromise = Promise.resolve(this.metrics);
    }
  }

  /** Run metrics (src/metrics.ts): built once from the env, undefined when off or when they could not start. */
  private async getMetrics(): Promise<MetricsService | undefined> {
    if (!this.metricsInitPromise) {
      this.metricsInitPromise = initMetrics(this.logger)
        .then((m) => {
          this.metrics = m ?? undefined;
          return this.metrics;
        })
        .catch((err) => {
          this.logger?.error("[AgyAcpAgent] Metrics init exception caught, running without metrics:", err);
          this.metrics = undefined;
          return undefined;
        });
    }
    return this.metricsInitPromise;
  }

  private async getTelemetry(): Promise<TelemetryEngine | undefined> {
    if (this.telemetry) {return this.telemetry;}
    if (!this.telemetryInitPromise) {
      this.telemetryInitPromise = initTelemetry(this.logger)
        .then((tel) => {
          this.telemetry = tel ?? undefined;
          return this.telemetry;
        })
        .catch((err) => {
          this.logger?.error("[AgyAcpAgent] Telemetry init exception caught, running without telemetry:", err);
          this.telemetry = undefined;
          return undefined;
        });
    }
    return this.telemetryInitPromise;
  }

  public async initialize(params: InitializeRequest): Promise<InitializeResponse> {
    this.logger?.log("[AgyAcpAgent] Initialize called with params:", params);
    this.telemetry = await this.getTelemetry();
    await this.getMetrics();
    const version = getPackageVersion();
    return {
      protocolVersion: 2,
      capabilities: {
        loadSession: false,
      },
      info: {
        name: "agy-agent-acp",
        version,
      },
      // Backward-compatible fields
      agentCapabilities: {
        loadSession: false,
      },
      agentInfo: {
        name: "agy-agent-acp",
        version,
      },
    } as unknown as InitializeResponse;
  }

  public async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    const sessionId = randomUUID();
    const cwd = params.cwd || process.cwd();

    this.logger?.log(`[AgyAcpAgent] New session requested: id=${sessionId}, cwd=${cwd}`);

    let systemPrompt: string | undefined;
    const systemPromptFile = process.env.BUZZ_ACP_SYSTEM_PROMPT_FILE;
    if (systemPromptFile && fs.existsSync(systemPromptFile)) {
      try {
        systemPrompt = fs.readFileSync(systemPromptFile, "utf8");
        this.logger?.log(`[AgyAcpAgent] Loaded system prompt from ${systemPromptFile} (${systemPrompt.length} chars)`);
      } catch (err) {
        this.logger?.error(`[AgyAcpAgent] Failed to read system prompt file ${systemPromptFile}:`, err);
      }
    }

    const agyProc = new AgyProcess(cwd, this.logger);

    // ACP protocol & buzz-acp system prompt support:
    // Extract incoming system prompt from top-level params.systemPrompt or _meta.systemPrompt
    const pAny = params as unknown as Record<string, unknown>;
    const metaObj = pAny._meta as Record<string, unknown> | undefined;
    const metaSystemPrompt = metaObj?.systemPrompt;
    const incomingPrompt =
      (typeof pAny.systemPrompt === "string" && pAny.systemPrompt) ||
      (typeof metaSystemPrompt === "string" && metaSystemPrompt) ||
      (typeof (metaSystemPrompt as Record<string, unknown>)?.append === "string" &&
        (metaSystemPrompt as Record<string, unknown>).append as string) ||
      undefined;

    if (incomingPrompt) {
      this.logger?.log(`[AgyAcpAgent] Loaded system prompt from ACP params (${incomingPrompt.length} chars)`);
      if (!systemPrompt) {
        systemPrompt = incomingPrompt;
      } else if (!incomingPrompt.includes(systemPrompt)) {
        systemPrompt = `${systemPrompt}\n\n${incomingPrompt}`;
      } else {
        systemPrompt = incomingPrompt;
      }
    }

    const sessionData: SessionData = {
      sessionId,
      cwd,
      process: agyProc,
      isFirstPrompt: true,
      systemPrompt,
      cancelRequested: false,
      history: [],
    };

    agyProc.onExit = () => {
      sessionData.isFirstPrompt = true;
      sessionData.history = [];
    };

    this.sessions.set(sessionId, sessionData);

    return {
      sessionId,
    };
  }

  public async prompt(params: PromptRequest): Promise<PromptResponse> {
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      this.logger?.error(`[AgyAcpAgent] Session not found: ${params.sessionId}`);
      throw new Error(`Session ${params.sessionId} not found`);
    }

    const rawText = params.prompt
      .map((block) => {
        if (block.type === "text") {
          return block.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");

    session.cancelRequested = false;
    const { retries, firstDelayMs } = signInRetryPolicy();
    for (let attempt = 0; ; attempt++) {
      try {
        const stopReasonStr = await this.runTurn(session, params.sessionId, rawText);
        return {
          stopReason: (stopReasonStr as StopReason) || "end_turn",
        };
      } catch (err) {
        const retryable = err instanceof AgyRunError && err.kind === "sign-in" && err.beforeOutput;
        if (retryable && attempt < retries && !session.cancelRequested) {
          const delayMs = firstDelayMs * 2 ** attempt;
          this.logger?.error(
            `[AgyAcpAgent] agy could not sign in (${err.message}); retry ${attempt + 1} of ${retries} on a fresh agy in ${delayMs} ms`
          );
          session.process.endProcess("its sign-in did not finish");
          await sleep(delayMs);
          if (!session.cancelRequested) {
            continue;
          }
        }
        if (session.cancelRequested) {
          return { stopReason: "cancelled" };
        }
        // A plain Error would reach the client as "Internal error"; this keeps agy's reason, so buzz-acp can retry the
        // turn with backoff and, when its retries are spent, tell the thread why.
        const message = err instanceof Error ? err.message : String(err);
        this.logger?.error(`[AgyAcpAgent] Turn failed: ${message}`);
        throw new RequestError(AGY_FAILED_TURN_CODE, `agy: ${message}`);
      }
    }
  }

  /** One run of a prompt on the session's agy; the system prompt goes first whenever that agy is new. */
  private async runTurn(session: SessionData, sessionId: string, rawText: string): Promise<string> {
    let fullPrompt = rawText;
    if (session.isFirstPrompt && session.systemPrompt) {
      fullPrompt = `[SYSTEM INSTRUCTIONS]\n${session.systemPrompt}\n[END SYSTEM INSTRUCTIONS]\n\n${rawText}`;
      session.isFirstPrompt = false;
      session.history = [{ role: "system", content: session.systemPrompt }];
    }

    this.logger?.log(`[AgyAcpAgent] Sending prompt to agy (length: ${fullPrompt.length})`);

    const nostrMeta = parseNostrContext(rawText);
    const telemetry = await this.getTelemetry();
    // The messages agy holds when the turn starts, for the trace of each model call (agy reports none of them).
    const turnMessages: TraceMessage[] = [...session.history, { role: "user", content: rawText }];
    const turnHandle = telemetry?.startTurnSpan(sessionId, fullPrompt, process.env.AGY_MODEL, nostrMeta, {
      userText: rawText,
      messages: turnMessages,
      acpSessionId: sessionId,
    });
    const metrics = await this.getMetrics();
    const startedAt = performance.now();
    let lastUsage: AgyUsage | undefined;
    let assistantResponseText = "";

    const params = { sessionId };
    try {
      const stopReason = await session.process.sendPrompt(fullPrompt, {
        onTextDelta: async (text: string): Promise<void> => {
          assistantResponseText += text;
          await this.client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text,
              },
            },
          } as unknown as Parameters<AgentContext["notify"]>[1]);
        },
        onToolCall: async (event: ToolCallEvent): Promise<void> => {
          this.logger?.log(`[AgyAcpAgent] Tool call: ${event.toolName} (step ${event.stepIndex})`);
          turnHandle?.startToolSpan(event.stepIndex, event.toolName, event.parameters, event.startedAtMs);
          await this.client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "tool_call",
              title: event.toolName,
              kind: "tool",
              toolInput: event.parameters,
            },
          } as unknown as Parameters<AgentContext["notify"]>[1]);
        },
        onToolResult: async (event: ToolResultEvent): Promise<void> => {
          this.logger?.log(`[AgyAcpAgent] Tool result: ${event.toolName} (step ${event.stepIndex})`);
          if (turnHandle && event.output === undefined && !event.error) {
            // agy's stream carries a short output only: a long one is in a file of its conversation's folder
            const saved = await this.savedToolOutput(session, event.stepIndex);
            if (saved) {
              turnHandle.endToolSpan(event.stepIndex, event.toolName, saved.text, undefined, event.endedAtMs, saved.bytes);
              return;
            }
          }
          turnHandle?.endToolSpan(event.stepIndex, event.toolName, event.output, event.error, event.endedAtMs);
        },
        onModelCall: (event: ModelCallEvent): void => {
          turnHandle?.recordModelCall(event);
        },
        onUsage: async (usage): Promise<void> => {
          lastUsage = usage;
          turnHandle?.recordUsage(usage);
          await this.client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "usage_update",
              usage: {
                inputTokens: usage.input_tokens ?? 0,
                outputTokens: usage.output_tokens ?? 0,
                totalTokens: usage.total_tokens ?? 0,
              },
            },
          } as unknown as Parameters<AgentContext["notify"]>[1]);
        },
      });

      await session.process.drainQueue();

      const details = await this.turnDetails(session, turnHandle !== undefined);
      const produced = turnHandle?.end(stopReason === "cancelled" ? "CANCELLED" : "OK", assistantResponseText, undefined, undefined, details);
      this.remember(session, turnMessages, produced);
      telemetry?.backgroundFlush(1000);
      this.recordRun(metrics, {
        outcome: stopReason === "cancelled" ? "cancelled" : "ok",
        durationSeconds: (performance.now() - startedAt) / 1000,
        usage: lastUsage,
      });
      return stopReason;
    } catch (err: unknown) {
      const failureKind = err instanceof AgyRunError ? err.kind : "error";
      const failureMessage = err instanceof Error ? err.message : String(err);
      const details = await this.turnDetails(session, turnHandle !== undefined).catch(() => undefined);
      const produced = turnHandle?.end("ERROR", undefined, failureKind, failureMessage, details);
      this.remember(session, turnMessages, produced);
      telemetry?.backgroundFlush(1000);
      this.recordRun(metrics, {
        // a run that ends in an error after a cancel is the cancel's, as prompt() reports it
        outcome: session.cancelRequested ? "cancelled" : "error",
        durationSeconds: (performance.now() - startedAt) / 1000,
        errorMessage: failureMessage,
        failureKind,
        usage: lastUsage,
      });
      throw err;
    }
  }

  /**
   * What agy keeps about the turn's model calls and its stream leaves out: the model and the reasoning text of each call,
   * from its conversation's transcript. Read only when the trace records the messages.
   */
  private async turnDetails(session: SessionData, tracing: boolean): Promise<TurnEndDetails | undefined> {
    if (!tracing) {
      return undefined;
    }
    const conversationId = session.process.getConversationId();
    const model = session.process.getModel();
    if (!captureLlmMessages() || !conversationId) {
      return { model };
    }
    try {
      const calls = new Set(session.process.getTurnModelSteps());
      return { model, planner: await readPlannerDetails(conversationId, calls) };
    } catch (err) {
      this.logger?.error(`[AgyAcpAgent] Could not read agy's transcript for the trace: ${err instanceof Error ? err.message : String(err)}`);
      return { model };
    }
  }

  /** The output agy kept in a file for a tool step its stream reported without one; undefined when there is none. */
  private async savedToolOutput(session: SessionData, stepIndex: number): Promise<SavedStepOutput | undefined> {
    const conversationId = session.process.getConversationId();
    if (!conversationId) {
      return undefined;
    }
    try {
      return await readStepOutput(conversationId, stepIndex);
    } catch (err) {
      this.logger?.error(`[AgyAcpAgent] Could not read the output of step ${stepIndex}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** Adds a turn's messages to what the session's agy holds: the next turn's calls receive them. */
  private remember(session: SessionData, turnMessages: TraceMessage[], produced: TraceMessage[] | void): void {
    if (!produced) {
      return;
    }
    const history = [...turnMessages, ...produced];
    if (history.length > MAX_HISTORY_MESSAGES) {
      const head = history[0]?.role === "system" ? [history[0]] : [];
      history.splice(head.length, history.length - MAX_HISTORY_MESSAGES);
    }
    session.history = history;
  }

  /** Records a run and exports it now, in the background: metrics never fail, delay or change a turn. */
  private recordRun(metrics: MetricsService | undefined, run: RunRecord): void {
    if (!metrics) {
      return;
    }
    try {
      metrics.recordRun(run);
      void metrics.flush().catch(() => {});
    } catch (err) {
      this.logger?.error(`[AgyAcpAgent] Could not record run metrics: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public cancel(params: { sessionId: string }): void {
    this.logger?.log(`[AgyAcpAgent] Cancel called for session ${params.sessionId}`);
    const session = this.sessions.get(params.sessionId);
    if (session) {
      session.cancelRequested = true;
      session.process.cancel();
    }
  }

  public async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
    this.logger?.log(`[AgyAcpAgent] Close session: ${params.sessionId}`);
    const session = this.sessions.get(params.sessionId);
    if (session) {
      session.process.dispose();
      this.sessions.delete(params.sessionId);
    }
    return {};
  }

  public async deleteSession(params: DeleteSessionRequest): Promise<DeleteSessionResponse> {
    this.logger?.log(`[AgyAcpAgent] Delete session: ${params.sessionId}`);
    return this.closeSession(params);
  }

  public async dispose(): Promise<void> {
    for (const [, session] of this.sessions) {
      session.process.dispose();
    }
    this.sessions.clear();
    await Promise.all([this.telemetry?.shutdown(), this.metrics?.shutdown()]);
  }
}

export function runAcp(logger?: Logger): {
  connection: ReturnType<ReturnType<typeof acpAgent>["connect"]>;
  agent: AgyAcpAgent;
} {
  const input = nodeToWebWritable(process.stdout);
  const output = nodeToWebReadable(process.stdin);
  const stream = ndJsonStream(input, output);

  let agentInstance: AgyAcpAgent | undefined = undefined;
  const connection = acpAgent({ name: "agy-agent-acp" })
    .onRequest(methods.agent.initialize, (ctx) => agentInstance!.initialize(ctx.params))
    .onRequest(methods.agent.session.new, (ctx) => agentInstance!.newSession(ctx.params))
    .onRequest(methods.agent.session.prompt, (ctx) => agentInstance!.prompt(ctx.params))
    .onRequest(methods.agent.session.close, (ctx) => agentInstance!.closeSession(ctx.params))
    .onRequest(methods.agent.session.delete, (ctx) => agentInstance!.deleteSession(ctx.params))
    .onNotification(methods.agent.session.cancel, (ctx) => agentInstance!.cancel(ctx.params))
    .connect(stream);

  agentInstance = new AgyAcpAgent(connection.client, logger);

  return { connection, agent: agentInstance };
}

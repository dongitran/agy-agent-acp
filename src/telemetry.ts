import type { AgyUsage, ModelCallEvent } from "./agy-process.js";
import type { Span } from "@opentelemetry/api";
import type { SpanExporter } from "@opentelemetry/sdk-trace-node";
import { Logger, getPackageVersion } from "./utils.js";
import { redactSecrets, truncatePayload } from "./redact.js";
import type { PlannerDetail } from "./transcript.js";
import {
  boundMessages,
  buildTurn,
  describeTool,
  groupCalls,
  mcpArguments,
  messageAttributes,
  renderAnswer,
  renderMessages,
  toJson,
  toolOutputCaptured,
  type ModelCallRecord,
  type ToolRecord,
  type TraceMessage,
} from "./trace-messages.js";

export { _resetProcessSecretsCache, redactSecrets, truncatePayload } from "./redact.js";

/** What the turn's trace needs beyond the prompt: the conversation agy holds when the turn starts. */
export interface TurnTraceInit {
  /** The user's message of this turn, without the system instructions that may precede it. */
  userText: string;
  /** System instructions (when this agy is new), the earlier messages of its conversation, and this turn's user message. */
  messages: TraceMessage[];
  /** The ACP session's id (the Buzz thread's `session.id` is the thread root). */
  acpSessionId?: string;
}

/** What is known only when the turn ends. */
export interface TurnEndDetails {
  /** agy's transcript: the model and the reasoning of each model call, by step index. */
  planner?: ReadonlyMap<number, PlannerDetail>;
  /** The model agy reported in its `init` event. */
  model?: string;
}

export interface TurnSpanHandle {
  startToolSpan(stepIndex: number, toolName: string, toolParams: unknown, startedAtMs?: number): void;
  endToolSpan(
    stepIndex: number,
    toolName: string,
    output?: string,
    error?: { type?: string; message?: string },
    endedAtMs?: number,
    /** The output was read from the file agy kept it in (the stream left it out): the size of the whole file. */
    savedOutputBytes?: number
  ): void;
  /** A model call finished: the span of the call is made when the turn ends, with its messages rebuilt. */
  recordModelCall(call: ModelCallEvent): void;
  recordUsage(usage: AgyUsage): void;
  /**
   * CANCELLED leaves the spans' status unset (a cancel is not an error) and sets agy.stop_reason. Returns the messages
   * the turn added to agy's conversation (its answers and the tool results), for the next turn's inputs.
   */
  end(
    status: "OK" | "ERROR" | "CANCELLED",
    outputValue?: string,
    failureKind?: string,
    errorMessage?: string,
    details?: TurnEndDetails
  ): TraceMessage[] | void;
}

export interface NostrMetadata {
  threadRootId?: string;
  eventId?: string;
  channelId?: string;
  channelName?: string;
  replyToId?: string;
  senderName?: string;
  senderPubkey?: string;
}

export function parseNostrContext(text: string): NostrMetadata {
  const result: NostrMetadata = {};
  if (!text) {
    return result;
  }

  // 1. Thread Root ID: "Thread root: <64-hex>" or "root=<64-hex>"
  const rootMatch = text.match(/Thread root:\s*([a-f0-9]{64})/i) || text.match(/\broot=([a-f0-9]{64})\b/i);
  if (rootMatch) {
    result.threadRootId = rootMatch[1].toLowerCase();
  }

  // 2. Event ID: "Event ID: <64-hex>"
  const eventMatch = text.match(/Event ID:\s*([a-f0-9]{64})/i);
  if (eventMatch) {
    result.eventId = eventMatch[1].toLowerCase();
    if (!result.threadRootId) {
      result.threadRootId = result.eventId;
    }
  }

  // 3. Channel ID: "(#<UUID>)"
  const channelMatch = text.match(/#([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i);
  if (channelMatch) {
    result.channelId = channelMatch[1].toLowerCase();
  }

  // 4. Channel Name: "Channel: <name> (#...)"
  const channelNameMatch = text.match(/Channel:\s*([a-zA-Z0-9_\-]+)\s*\(/i);
  if (channelNameMatch) {
    result.channelName = channelNameMatch[1];
  }

  // 5. Parent / Reply-To ID: "parent=<64-hex>"
  const parentMatch = text.match(/\bparent=([a-f0-9]{64})\b/i);
  if (parentMatch) {
    result.replyToId = parentMatch[1].toLowerCase();
  }

  // 6. Sender info: "From: Name (npub: ..., hex: <64-hex>)"
  const fromMatch = text.match(/From:\s*([^(]+?)\s*\(.*?hex:\s*([a-f0-9]{64})\)/i);
  if (fromMatch) {
    result.senderName = fromMatch[1].trim();
    result.senderPubkey = fromMatch[2].toLowerCase();
  }

  return result;
}

export interface TelemetryService {
  startTurnSpan(
    sessionId: string,
    promptText: string,
    modelName?: string,
    nostrMeta?: NostrMetadata,
    trace?: TurnTraceInit
  ): TurnSpanHandle;
  backgroundFlush(timeoutMs?: number): void;
  shutdown(): Promise<void>;
}

export type TelemetryEngine = TelemetryService;

// Throttled error logger for export errors
let exportErrorCount = 0;
function logExportError(logger: Logger | undefined, err: unknown): void {
  exportErrorCount++;
  if (exportErrorCount === 1 || exportErrorCount % 100 === 0) {
    const msg = err instanceof Error ? err.message : String(err);
    logger?.error(`[Telemetry] Trace export failed (occurrence #${exportErrorCount}): ${msg}`);
  }
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const value = Number(raw);
  return Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

/** Bounds of what a trace records, read when a turn starts: one recorded field, and the messages one model call shows. */
function traceLimits(): { valueChars: number; maxMessages: number } {
  return {
    valueChars: envInt("AGY_ACP_TRACE_VALUE_CHARS", 16384, 512, 262144),
    maxMessages: envInt("AGY_ACP_TRACE_MAX_MESSAGES", 60, 4, 500),
  };
}

/** OTEL_CAPTURE_LLM_MESSAGES=true: the model calls' messages and reasoning are in the trace. */
export function captureLlmMessages(): boolean {
  return process.env.OTEL_CAPTURE_LLM_MESSAGES === "true";
}

const scalarParameters = (value: unknown): Array<[string, string]> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return [];
  }
  const out: Array<[string, string]> = [];
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out.push([key, truncatePayload(redactSecrets(String(v)), 1024)]);
    }
  }
  return out;
};

export async function initTelemetry(logger?: Logger, options: { exporter?: SpanExporter } = {}): Promise<TelemetryService | null> {
  const tracesEndpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!tracesEndpoint && !options.exporter) {
    return null;
  }

  try {
    const serviceName = process.env.OTEL_SERVICE_NAME || "agy-agent";
    const projectName = process.env.PHOENIX_PROJECT_NAME || "default";
    const apiKey = process.env.PHOENIX_API_KEY;

    // Dynamic lazy import to ensure 0ms and 0MB overhead when telemetry is disabled
    const [
      api,
      sdkTrace,
      resources,
      exporterProto,
      semconv
    ] = await Promise.all([
      import("@opentelemetry/api"),
      import("@opentelemetry/sdk-trace-node"),
      import("@opentelemetry/resources"),
      import("@opentelemetry/exporter-trace-otlp-proto"),
      import("@opentelemetry/semantic-conventions")
    ]);

    const { trace, context, SpanStatusCode } = api;
    const { NodeTracerProvider, BatchSpanProcessor, SimpleSpanProcessor } = sdkTrace;
    const { resourceFromAttributes } = resources;
    const { OTLPTraceExporter } = exporterProto;
    const { ATTR_SERVICE_NAME } = semconv;

    const headers: Record<string, string> = {
      "x-project-name": projectName
    };
    if (apiKey) {
      headers["Authorization"] = `Bearer ${apiKey}`;
    }

    // A turn's trace carries whole messages: the export gets a few seconds, in the background (a turn never waits for it).
    const spanProcessor = options.exporter
      ? new SimpleSpanProcessor(options.exporter)
      : new BatchSpanProcessor(
          new OTLPTraceExporter({
            url: tracesEndpoint,
            headers,
            timeoutMillis: 5000
          }),
          {
            maxQueueSize: 512,
            maxExportBatchSize: 32,
            scheduledDelayMillis: 2000,
            exportTimeoutMillis: 5000
          }
        );

    const resource = resourceFromAttributes({
      [ATTR_SERVICE_NAME]: serviceName,
      "openinference.project.name": projectName
    });

    const provider = new NodeTracerProvider({
      resource,
      spanProcessors: [spanProcessor],
      // Every recorded field is bounded by the adapter (truncatePayload); the SDK's own limits only stop a runaway.
      spanLimits: {
        attributeValueLengthLimit: 1048576,
        attributeCountLimit: 8192
      }
    });

    if (!options.exporter) {
      provider.register();
    }
    const adapterVersion = getPackageVersion();
    const tracer = provider.getTracer("agy-agent-acp", adapterVersion);

  return {
    startTurnSpan(
      sessionId: string,
      promptText: string,
      modelName?: string,
      nostrMeta?: NostrMetadata,
      traceInit?: TurnTraceInit
    ): TurnSpanHandle {
      const limits = traceLimits();
      const capture = captureLlmMessages();
      const userText = traceInit?.userText ?? promptText;
      const sanitizedPrompt = truncatePayload(redactSecrets(userText), limits.valueChars);
      const resolvedSessionId = nostrMeta?.threadRootId || sessionId;
      const community = process.env.AGENT_COMMUNITY;
      const agentId = process.env.AGENT_ID;
      const agentName = community && agentId ? `${community}-${agentId}` : agentId || serviceName;
      const resolvedModel = modelName || process.env.AGY_MODEL || "";
      const startedAtMs = Date.now();
      const rootSpan = tracer.startSpan("agent_turn", {
        startTime: startedAtMs,
        attributes: {
          "openinference.span.kind": "AGENT",
          "session.id": resolvedSessionId,
          "input.value": sanitizedPrompt,
          "input.mime_type": "text/plain",
          "agent.name": agentName,
          "tag.tags": ["buzz", ...(nostrMeta?.channelName ? [nostrMeta.channelName] : [])],
          "metadata.adapter_version": adapterVersion,
          "metadata.agent": agentName,
          ...(traceInit?.acpSessionId ? { "metadata.acp_session_id": traceInit.acpSessionId } : {}),
          ...(resolvedModel ? { "metadata.model": resolvedModel } : {}),
          ...(community ? { "metadata.project": community } : {}),
          ...(nostrMeta?.threadRootId
            ? { "nostr.thread_id": nostrMeta.threadRootId, "nostr.thread_root_id": nostrMeta.threadRootId,
                "metadata.thread_root_id": nostrMeta.threadRootId }
            : {}),
          ...(nostrMeta?.eventId ? { "nostr.event_id": nostrMeta.eventId, "metadata.event_id": nostrMeta.eventId } : {}),
          ...(nostrMeta?.channelId ? { "nostr.channel_id": nostrMeta.channelId, "metadata.channel_id": nostrMeta.channelId } : {}),
          ...(nostrMeta?.channelName
            ? { "nostr.channel_name": nostrMeta.channelName, "metadata.channel_name": nostrMeta.channelName }
            : {}),
          ...(nostrMeta?.replyToId
            ? { "nostr.reply_to": nostrMeta.replyToId, "nostr.reply_to_id": nostrMeta.replyToId,
                "metadata.reply_to_id": nostrMeta.replyToId }
            : {}),
          ...(nostrMeta?.senderName ? { "nostr.sender_name": nostrMeta.senderName, "metadata.sender_name": nostrMeta.senderName } : {}),
          ...(nostrMeta?.senderPubkey ? { "nostr.sender_pubkey": nostrMeta.senderPubkey, "user.id": nostrMeta.senderPubkey } : {}),
          ...(agentId ? { "agent.id": agentId } : {}),
          ...(community ? { "agent.community": community } : {}),
        }
      });

      // Context with rootSpan active for children
      const rootContext = trace.setSpan(context.active(), rootSpan);
      const callPrefix = `call_${rootSpan.spanContext().traceId.slice(0, 8)}`;

      const activeToolSpans = new Map<number, Span>();
      const toolRecords = new Map<number, ToolRecord>();
      const modelCalls: ModelCallRecord[] = [];
      let lastUsage: AgyUsage | undefined;

      const closeTool = (stepIndex: number, endedAtMs: number, cancelled: boolean): void => {
        const toolSpan = activeToolSpans.get(stepIndex);
        if (!toolSpan) {
          return;
        }
        if (cancelled) {
          toolSpan.setAttribute("agy.stop_reason", "cancelled");
        } else {
          toolSpan.setStatus({ code: SpanStatusCode.ERROR, message: "Turn ended before tool completed" });
          toolSpan.setAttribute("tool.is_error", true);
        }
        toolSpan.end(endedAtMs);
        activeToolSpans.delete(stepIndex);
      };

      return {
        startToolSpan(stepIndex: number, toolName: string, toolParams: unknown, toolStartedAtMs: number = Date.now()): void {
          if (toolRecords.has(stepIndex)) {
            return; // Deduplicate
          }
          const described = describeTool(toolName, toolParams);
          const args = described.mcpTool ? mcpArguments(toolParams) : toolParams;
          const sanitizedParams = truncatePayload(redactSecrets(toJson(args) || "{}"), limits.valueChars);
          const callId = `${callPrefix}_${stepIndex}`;
          const toolSpan = tracer.startSpan(`tool:${described.displayName}`, {
            startTime: toolStartedAtMs,
            attributes: {
              "openinference.span.kind": "TOOL",
              "session.id": resolvedSessionId,
              "tool.name": described.displayName,
              "tool.call_id": callId,
              "input.value": sanitizedParams,
              "input.mime_type": "application/json",
              ...(described.mcpTool
                ? { "agy.tool.name": toolName, "tool.mcp.server": described.mcpServer ?? "", "tool.mcp.tool": described.mcpTool }
                : {}),
              ...(agentId ? { "agent.id": agentId } : {}),
              ...Object.fromEntries(scalarParameters(args).map(([key, value]) => [`tool.parameters.${key}`, value])),
            }
          }, rootContext);

          activeToolSpans.set(stepIndex, toolSpan);
          toolRecords.set(stepIndex, {
            stepIndex,
            agyName: toolName,
            displayName: described.displayName,
            ...(described.mcpTool ? { mcpTool: described.mcpTool } : {}),
            callId,
            params: toolParams,
            startedAtMs: toolStartedAtMs,
            outputCaptured: toolOutputCaptured(
              process.env.OTEL_CAPTURE_TOOL_OUTPUT,
              [toolName, described.displayName, ...(described.mcpTool ? [described.mcpTool] : [])]
            ),
          });
        },

        endToolSpan(
          stepIndex: number,
          _toolName: string,
          output?: string,
          error?: { type?: string; message?: string },
          toolEndedAtMs: number = Date.now(),
          savedOutputBytes?: number
        ): void {
          const toolSpan = activeToolSpans.get(stepIndex);
          const record = toolRecords.get(stepIndex);
          if (!toolSpan || !record) {
            rootSpan.addEvent("unmapped_tool_result", {
              "step.index": stepIndex,
              "tool.name": _toolName,
            });
            return;
          }
          record.output = output;
          record.outputBytes = savedOutputBytes;
          record.error = error;
          record.endedAtMs = toolEndedAtMs;

          toolSpan.setAttribute("tool.is_error", Boolean(error));
          if (error) {
            toolSpan.setStatus({
              code: SpanStatusCode.ERROR,
              message: error.message || error.type || "Tool execution error"
            });
            if (error.message) {
              toolSpan.setAttribute("tool.error", truncatePayload(redactSecrets(error.message), limits.valueChars));
            }
          } else {
            toolSpan.setStatus({ code: SpanStatusCode.OK });
          }

          if (output !== undefined) {
            toolSpan.setAttribute("tool.output_bytes", savedOutputBytes ?? Buffer.byteLength(output, "utf8"));
            if (savedOutputBytes !== undefined) {
              toolSpan.setAttribute("agy.tool.output_from_file", true);
            }
            if (record.outputCaptured) {
              toolSpan.setAttribute("output.value", truncatePayload(redactSecrets(output), limits.valueChars));
              toolSpan.setAttribute("output.mime_type", "text/plain");
            }
          }

          toolSpan.end(toolEndedAtMs);
          activeToolSpans.delete(stepIndex);
        },

        recordModelCall(call: ModelCallEvent): void {
          modelCalls.push(call);
        },

        recordUsage(usage: AgyUsage): void {
          lastUsage = usage;
        },

        end(
          status: "OK" | "ERROR" | "CANCELLED",
          outputValue?: string,
          failureKind?: string,
          errorMessage?: string,
          details?: TurnEndDetails
        ): TraceMessage[] {
          const cancelled = status === "CANCELLED";
          const endedAtMs = Date.now();
          // Close any lingering tool spans
          for (const idx of [...activeToolSpans.keys()]) {
            closeTool(idx, endedAtMs, cancelled);
          }

          const sanitizedOutput = outputValue ? truncatePayload(redactSecrets(outputValue), limits.valueChars) : "";
          // Everything a message holds is redacted here, once per turn: the conversation the agent passes in is raw.
          const base: TraceMessage[] = (traceInit?.messages ?? [{ role: "user" as const, content: userText }]).map((m) =>
            m.content === undefined ? m : { ...m, content: redactSecrets(m.content) }
          );
          const planner = details?.planner;
          const turnModel = details?.model || resolvedModel;

          // One LLM span per model call, with the start and end agy reported, and the messages that call received.
          const groups = groupCalls(modelCalls, [...toolRecords.values()]);
          const built = buildTurn(base, groups);
          let prompt = 0;
          let completion = 0;
          const makeLlmSpan = (
            index: number,
            record: { stepIndex?: number; startMs: number; endMs: number },
            usage: AgyUsage | undefined,
            input: TraceMessage[],
            answer: TraceMessage | undefined,
            thinking: string | undefined,
            model: string,
            wholeTurn = false
          ): void => {
            const llmSpan = tracer.startSpan(`llm:${model}`, {
              startTime: record.startMs,
              attributes: {
                "openinference.span.kind": "LLM",
                "session.id": resolvedSessionId,
                "llm.model_name": model,
                "llm.provider": "google",
                "llm.system": "vertexai",
                "llm.invocation_parameters": JSON.stringify({ model }),
                "agy.llm_call.index": index + 1,
                ...(record.stepIndex !== undefined ? { "agy.step_index": record.stepIndex } : {}),
              }
            }, rootContext);
            if (usage) {
              const promptTokens = (usage.input_tokens || 0) + (usage.cache_read_tokens || 0);
              // agy's output_tokens already hold the reasoning tokens (its total is input + output).
              const completionTokens = usage.output_tokens || 0;
              prompt += promptTokens;
              completion += completionTokens;
              llmSpan.setAttribute("llm.token_count.prompt", promptTokens);
              llmSpan.setAttribute("llm.token_count.completion", completionTokens);
              llmSpan.setAttribute("llm.token_count.total", promptTokens + completionTokens);
              if (usage.total_tokens !== undefined) {
                llmSpan.setAttribute("agy.usage.raw_total_tokens", usage.total_tokens);
              }
              llmSpan.setAttribute("llm.token_count.prompt_details.cache_read", usage.cache_read_tokens || 0);
              if (usage.thinking_tokens) {
                llmSpan.setAttribute("llm.token_count.completion_details.reasoning", usage.thinking_tokens);
              }
            }
            if (capture) {
              const bounded = boundMessages(input, limits.maxMessages);
              llmSpan.setAttributes({
                "agy.messages.reconstructed": true,
                "agy.input_messages.count": input.length,
                ...(bounded.omitted > 0 ? { "agy.input_messages.omitted": bounded.omitted } : {}),
                ...messageAttributes("llm.input_messages", bounded.kept, limits.valueChars),
                "input.value": renderMessages(bounded.kept, limits.valueChars),
                "input.mime_type": "text/plain",
              });
              if (answer) {
                llmSpan.setAttributes({
                  ...messageAttributes("llm.output_messages", [answer], limits.valueChars),
                  "output.value": truncatePayload(renderAnswer(answer), limits.valueChars),
                  "output.mime_type": "text/plain",
                });
              }
              if (thinking) {
                llmSpan.setAttribute("agy.thinking", truncatePayload(redactSecrets(thinking), limits.valueChars));
              }
            }
            // A call that finished is OK whatever happened to the turn after it; the one span of a turn that reported no
            // call stands for the turn, and shares its status (a cancel leaves it unset).
            if (!wholeTurn) {
              llmSpan.setStatus({ code: SpanStatusCode.OK });
            } else if (status === "ERROR") {
              llmSpan.setStatus({ code: SpanStatusCode.ERROR, message: errorMessage || "LLM turn error" });
            } else if (cancelled) {
              llmSpan.setAttribute("agy.stop_reason", "cancelled");
            } else {
              llmSpan.setStatus({ code: SpanStatusCode.OK });
            }
            llmSpan.end(record.endMs);
          };

          built.calls.forEach((group, i) => {
            const call = group.call as ModelCallRecord;
            const previous = built.calls[i - 1];
            // reasoning is dropped after a tool whose output the trace withholds: it may describe what that tool returned
            const afterWithheld = previous?.tools.some((t) => !t.outputCaptured) ?? false;
            const detail = planner?.get(call.stepIndex);
            const duration = Math.round((call.durationSeconds ?? 0) * 1000);
            const startMs = Math.max(startedAtMs, call.endedAtMs - duration);
            makeLlmSpan(
              i,
              { stepIndex: call.stepIndex, startMs, endMs: Math.max(startMs, call.endedAtMs) },
              call.usage,
              built.inputs[i],
              built.outputs[i],
              afterWithheld ? undefined : detail?.thinking,
              detail?.model || turnModel || "agy"
            );
          });
          let produced = built.produced;
          if (built.calls.length === 0 && (lastUsage || sanitizedOutput)) {
            // agy reported no model-call step (an older agy, or a run that ended at once): one span for the whole turn
            const answer: TraceMessage | undefined = outputValue ? { role: "assistant", content: redactSecrets(outputValue) } : undefined;
            makeLlmSpan(0, { startMs: startedAtMs, endMs: endedAtMs }, lastUsage, base, answer, undefined, turnModel || "agy", true);
            produced = answer ? [answer] : [];
          }

          const reportedModel = details?.model || [...(planner?.values() ?? [])].find((d) => d.model)?.model || resolvedModel;
          if (reportedModel) {
            rootSpan.setAttribute("metadata.model", reportedModel);
          }
          rootSpan.setAttributes({
            "agy.llm_calls": built.calls.length || (lastUsage || sanitizedOutput ? 1 : 0),
            "agy.turn.token_count.prompt": prompt,
            "agy.turn.token_count.completion": completion,
            "agy.turn.token_count.total": prompt + completion,
          });
          if (sanitizedOutput) {
            rootSpan.setAttribute("output.value", sanitizedOutput);
            rootSpan.setAttribute("output.mime_type", "text/plain");
          }

          if (status === "ERROR") {
            rootSpan.setStatus({ code: SpanStatusCode.ERROR, message: errorMessage || "Agent turn error" });
            if (failureKind) {
              rootSpan.setAttribute("agy.failure_kind", failureKind);
            }
          } else if (cancelled) {
            rootSpan.setAttribute("agy.stop_reason", "cancelled");
          } else {
            rootSpan.setStatus({ code: SpanStatusCode.OK });
          }
          rootSpan.end(endedAtMs);
          return produced;
        }
      };
    },

    backgroundFlush(timeoutMs = 1000): void {
      Promise.race([
        provider.forceFlush().catch(err => logExportError(logger, err)),
        new Promise(resolve => setTimeout(resolve, timeoutMs))
      ]).catch(err => logExportError(logger, err));
    },

    async shutdown(): Promise<void> {
      try {
        await Promise.race([
          provider.shutdown(),
          new Promise(resolve => setTimeout(resolve, 1500))
        ]);
      } catch (err) {
        logExportError(logger, err);
      }
    }
  };
  } catch (err) {
    logger?.error(`[Telemetry] Failed to initialize OpenTelemetry SDK, running in fail-open mode: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

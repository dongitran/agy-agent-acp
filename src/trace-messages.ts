import type { ModelCallEvent } from "./agy-process.js";
import { redactSecrets, truncatePayload } from "./redact.js";

/**
 * What a trace says about the model calls of a turn. agy reports a run as steps (stream-json): a model call is an
 * `agent_response` step that carries its own token usage and duration, a tool call is a `tool` step. It never reports the
 * messages it sent to the model, so the input of every call is rebuilt here from what agy did report: the system
 * instructions, the earlier messages of the conversation, this turn's user message, and each earlier call's answer
 * (its text and the tool calls it made) with the results those tools returned.
 */

export type TraceRole = "system" | "user" | "assistant" | "tool";

export interface TraceToolCall {
  id: string;
  name: string;
  /** JSON text of the call's arguments. */
  arguments: string;
}

export interface TraceMessage {
  role: TraceRole;
  content?: string;
  /** Tool messages: the tool that answered. */
  name?: string;
  toolCallId?: string;
  toolCalls?: TraceToolCall[];
}

/** One `agent_response` step that finished: a call of the model. */
export type ModelCallRecord = ModelCallEvent;

/** One `tool` step. */
export interface ToolRecord {
  stepIndex: number;
  /** agy's name for the tool (`call_mcp_tool` for every MCP tool). */
  agyName: string;
  /** What a trace calls it: `mcp__<server>__<tool>` for an MCP tool, else agy's name. */
  displayName: string;
  /** The MCP tool's own name, when it is one. */
  mcpTool?: string;
  callId: string;
  params: unknown;
  output?: string;
  /** The size of the output when `output` holds only the start of it (agy kept it in a file). */
  outputBytes?: number;
  error?: { type?: string; message?: string };
  startedAtMs: number;
  endedAtMs?: number;
  /** The tool's output is in the trace (OTEL_CAPTURE_TOOL_OUTPUT names it). */
  outputCaptured: boolean;
}

/** A call of the model with the tools it asked for, in the order agy ran them. */
export interface CallGroup {
  call?: ModelCallRecord;
  tools: ToolRecord[];
}

const MCP_META_TOOL = "call_mcp_tool";

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** agy's transcript quotes some parameters as JSON strings (`"\"echo\""`); the stream does not. */
function plainString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") {
        return parsed;
      }
    } catch {
      // not a quoted string
    }
  }
  return value;
}

const nameSafe = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, "_");

/** `call_mcp_tool` is agy's one door to every MCP server: a trace names the tool behind it, in the `mcp__server__tool` form. */
export function describeTool(agyName: string, params: unknown): { displayName: string; mcpTool?: string; mcpServer?: string } {
  if (agyName !== MCP_META_TOOL) {
    return { displayName: agyName };
  }
  const record = asRecord(params);
  const server = plainString(record?.ServerName);
  const tool = plainString(record?.ToolName);
  if (!server || !tool) {
    return { displayName: agyName };
  }
  return { displayName: `mcp__${nameSafe(server)}__${nameSafe(tool)}`, mcpTool: tool, mcpServer: server };
}

/** The arguments an MCP call passes on: `call_mcp_tool` carries them as an object or as JSON text. */
export function mcpArguments(params: unknown): unknown {
  const raw = asRecord(params)?.Arguments;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

export function toJson(value: unknown): string {
  if (value === undefined) {
    return "";
  }
  return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * OTEL_CAPTURE_TOOL_OUTPUT: `true` records every tool's output, nothing (or `false`) none, and a comma-separated list the
 * tools it names; `*` matches any run of characters. A name is matched against agy's tool name (`run_command`), the MCP
 * tool's own name (`knowledge_search`) and its `mcp__server__tool` form, so a list written for any of them works.
 */
export function toolOutputCaptured(setting: string | undefined, names: readonly string[]): boolean {
  const value = (setting ?? "").trim();
  if (!value || value === "false") {
    return false;
  }
  if (value === "true") {
    return true;
  }
  const patterns = value
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => new RegExp(`^${p.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`));
  return names.some((name) => patterns.some((pattern) => pattern.test(name)));
}

/** Groups the tools between two model calls under the first: they are what that call asked for. */
export function groupCalls(calls: readonly ModelCallRecord[], tools: readonly ToolRecord[]): CallGroup[] {
  const sortedCalls = [...calls].sort((a, b) => a.stepIndex - b.stepIndex);
  const sortedTools = [...tools].sort((a, b) => a.stepIndex - b.stepIndex);
  const groups: CallGroup[] = [];
  const before = sortedTools.filter((t) => sortedCalls.length === 0 || t.stepIndex < sortedCalls[0].stepIndex);
  if (before.length > 0) {
    groups.push({ tools: before });
  }
  sortedCalls.forEach((call, i) => {
    const next = sortedCalls[i + 1]?.stepIndex ?? Infinity;
    groups.push({ call, tools: sortedTools.filter((t) => t.stepIndex > call.stepIndex && t.stepIndex < next) });
  });
  return groups;
}

export function toolCallOf(tool: ToolRecord): TraceToolCall {
  const args = tool.agyName === MCP_META_TOOL && tool.mcpTool ? mcpArguments(tool.params) : tool.params;
  return { id: tool.callId, name: tool.displayName, arguments: redactSecrets(toJson(args) || "{}") };
}

export function toolResultOf(tool: ToolRecord): TraceMessage {
  let content: string;
  if (!tool.outputCaptured) {
    const bytes = tool.outputBytes ?? (tool.output === undefined ? 0 : Buffer.byteLength(tool.output, "utf8"));
    content = `[output not captured: ${tool.displayName}, ${bytes} bytes]`;
  } else if (tool.error) {
    content = redactSecrets(tool.error.message || tool.error.type || "tool error");
  } else {
    content = redactSecrets(tool.output ?? "");
  }
  return { role: "tool", name: tool.displayName, toolCallId: tool.callId, content };
}

export interface BuiltTurn {
  /** The messages each model call received, in the order of `groups` that have a call. */
  inputs: TraceMessage[][];
  /** What each model call answered: its text and the tools it asked for. */
  outputs: TraceMessage[];
  /** The groups that have a call, matching `inputs` and `outputs`. */
  calls: CallGroup[];
  /** Everything the turn added after `base`: the answers and the tool results, in order. */
  produced: TraceMessage[];
}

export function buildTurn(base: readonly TraceMessage[], groups: readonly CallGroup[]): BuiltTurn {
  const ledger: TraceMessage[] = [...base];
  const built: BuiltTurn = { inputs: [], outputs: [], calls: [], produced: [] };
  for (const group of groups) {
    const answer: TraceMessage = { role: "assistant" };
    if (group.call?.text) {
      answer.content = redactSecrets(group.call.text);
    }
    if (group.tools.length > 0) {
      answer.toolCalls = group.tools.map(toolCallOf);
    }
    if (group.call) {
      built.inputs.push([...ledger]);
      built.outputs.push(answer);
      built.calls.push(group);
    }
    if (answer.content !== undefined || answer.toolCalls) {
      ledger.push(answer);
    }
    for (const tool of group.tools) {
      ledger.push(toolResultOf(tool));
    }
  }
  built.produced = ledger.slice(base.length);
  return built;
}

/** Keeps the system message and the newest `max - 1` of the rest; `omitted` counts what was left out. */
export function boundMessages(messages: readonly TraceMessage[], max: number): { kept: TraceMessage[]; omitted: number } {
  if (messages.length <= max) {
    return { kept: [...messages], omitted: 0 };
  }
  const head = messages[0]?.role === "system" ? [messages[0]] : [];
  const tail = messages.slice(Math.max(head.length, messages.length - (max - head.length)));
  return { kept: [...head, ...tail], omitted: messages.length - head.length - tail.length };
}

/** OpenInference's flat attributes for a list of messages (`llm.input_messages.N.message.content`, …). */
export function messageAttributes(prefix: string, messages: readonly TraceMessage[], maxContent: number): Record<string, string> {
  const attrs: Record<string, string> = {};
  messages.forEach((m, i) => {
    const base = `${prefix}.${i}.message`;
    attrs[`${base}.role`] = m.role;
    if (m.content !== undefined) {
      attrs[`${base}.content`] = truncatePayload(m.content, maxContent);
    }
    if (m.name) {
      attrs[`${base}.name`] = m.name;
    }
    if (m.toolCallId) {
      attrs[`${base}.tool_call_id`] = m.toolCallId;
    }
    m.toolCalls?.forEach((call, j) => {
      const callBase = `${base}.tool_calls.${j}.tool_call`;
      attrs[`${callBase}.id`] = call.id;
      attrs[`${callBase}.function.name`] = call.name;
      attrs[`${callBase}.function.arguments`] = truncatePayload(call.arguments, maxContent);
    });
  });
  return attrs;
}

/** The text of a list of messages as one value (a span's `input.value`), the way a trace viewer's text view shows it. */
export function renderMessages(messages: readonly TraceMessage[], maxChars: number): string {
  const text = messages
    .map((m) => {
      const parts: string[] = [];
      if (m.content !== undefined) {
        parts.push(m.content);
      }
      for (const call of m.toolCalls ?? []) {
        parts.push(`→ ${call.name}(${call.arguments})`);
      }
      const label = m.role === "tool" && m.name ? `tool ${m.name}` : m.role;
      return `[${label}]\n${parts.join("\n")}`;
    })
    .join("\n\n");
  return truncatePayload(text, maxChars);
}

/** An answer as one value (a span's `output.value`): its text, then one `→ tool(args)` line per call. */
export function renderAnswer(message: TraceMessage): string {
  const lines: string[] = [];
  if (message.content) {
    lines.push(message.content);
  }
  for (const call of message.toolCalls ?? []) {
    lines.push(`→ ${call.name}(${call.arguments})`);
  }
  return lines.join("\n");
}

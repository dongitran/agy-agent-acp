<div align="center">

# ⚡ agy-agent-acp

**Agent Client Protocol (ACP) Adapter for Google Antigravity CLI (`agy`)**

[![npm version](https://img.shields.io/npm/v/agy-agent-acp.svg?style=flat-square&color=blue)](https://www.npmjs.com/package/agy-agent-acp)
[![CI](https://github.com/dongitran/agy-agent-acp/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/dongitran/agy-agent-acp/actions/workflows/ci.yml)
[![CodeQL](https://github.com/dongitran/agy-agent-acp/actions/workflows/codeql.yml/badge.svg?branch=master)](https://github.com/dongitran/agy-agent-acp/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg?style=flat-square)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.x-blue?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Protocol: ACP](https://img.shields.io/badge/Protocol-ACP%20(JSON--RPC%202.0)-purple?style=flat-square)](https://agentclientprotocol.org)

<p align="center">
  Bridge Google Antigravity CLI's native reasoning engine with any headless agent orchestration harness over standard Agent Client Protocol (ACP).
</p>

</div>

---

## 🌟 Overview

**`agy-agent-acp`** is an [Agent Client Protocol (ACP)](https://agentclientprotocol.org) adapter for **Google Antigravity CLI (`agy`)**.

It bridges headless orchestrators (relays, bots, multi-agent frameworks) with `agy` over `stdio` JSON-RPC, streaming reasoning deltas, tool calls, and token usage in real time.

---

## 🏗 System Architecture

```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                              AGENT ORCHESTRATOR / HARNESS                               │
│              (e.g., Solace Buzz `buzz-acp`, custom ACP clients, MCP hubs)              │
└───────────────────────────────────────────┬────────────────────────────────────────────┘
                                            │ Standard Input / Output (stdio)
                                            │ Protocol: ACP (JSON-RPC 2.0)
                                            ▼
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                                   agy-agent-acp                                        │
│  ┌──────────────────────────────────────────────────────────────────────────────────┐  │
│  │ 1. ACP Protocol Router (`src/agy-agent.ts`)                                      │  │
│  │    • Handles: initialize, session/new, session/prompt, session/cancel, etc.      │  │
│  │    • Translates internal stream events -> `sessionUpdate` ACP notifications      │  │
│  └────────────────────────────────────────┬─────────────────────────────────────────┘  │
│                                           │                                            │
│  ┌────────────────────────────────────────┴─────────────────────────────────────────┐  │
│  │ 2. Process Manager (`src/agy-process.ts`)                                        │  │
│  │    • Spawns & supervises: `agy --input-format stream-json --output-format ...`   │  │
│  │    • Line-buffered parser for `init`, `step_update`, `tool`, and `result`        │  │
│  │    • Graceful process tree lifecycle & cancellation handling                     │  │
│  └────────────────────────────────────────┬─────────────────────────────────────────┘  │
└───────────────────────────────────────────┼────────────────────────────────────────────┘
                                            │ stdin / stdout (stream-json line protocol)
                                            ▼
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                            GOOGLE ANTIGRAVITY CLI (`agy`)                              │
│                   DeepMind Agentic Reasoning & Tool Execution Engine                   │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## ✨ Features

- ⚡ **Zero-Latency Streaming**: Transforms `agent_response` text deltas into real-time ACP `agent_message_chunk` updates as tokens are generated.
- 🛠 **Tool Execution Telemetry**: Captures tool calls, inputs, and outputs from `agy` and emits structured ACP `tool_call` updates.
- 🔄 **Full ACP Lifecycle Support**: Complete implementation of `initialize`, `session/new`, `session/prompt`, `session/cancel`, and `session/close`.
- 🧠 **Context & Prompt Injection**: Automatically mounts custom system prompt files (e.g. `system-prompt.md`) and preserves workspace directories (`cwd`).
- 📊 **Token Usage Metrics**: Tracks prompt, completion, and total tokens across conversational turns.
- 🛡 **Resilient Process Supervision**: Robust JSON line buffering, error recovery, signal escalation (`SIGTERM` $\rightarrow$ `SIGKILL`), and crash isolation.
- ✅ **Only a Finished Run Ends the Turn**: `end_turn` means `agy` reported `SUCCESS` with no `finished_reason`. A run reported as `CANCELED`, `INTERRUPTED`, `WAITING` or `finished_reason: interrupted` ends as `cancelled`; `INVALID`, `RUNNING`, `print_timeout` and any other result fail the turn (below).
- 🚨 **Failed Runs Fail the Turn**: When `agy` cannot run a turn (an `ERROR` result such as a 401 or 503 from the model API, or an `agy` that exits before answering), the prompt fails with a JSON-RPC error (message `agy: <agy's reason>`) instead of ending as if `agy` had answered, so the ACP client can retry it or tell the user. The code is `-32000`, ACP's "authentication required", only when `agy` could not sign in or its login was rejected (401, 403), and `-32603` for every other failure.
- 🔌 **MCP Servers per Session**: HTTP MCP servers that the client passes in `session/new` are handed to that session's `agy`, without writing their URLs or headers to disk. See [MCP servers](#-mcp-servers).
- 🔑 **Sign-in Retry**: `agy` gives its silent sign-in a fixed 10 seconds (no flag or setting changes it). When the stored access token has expired and the token refresh is slower than that, `agy` fails with `authentication failed or timed out` although the login is fine. If that happens before `agy` reported anything for the turn, the adapter runs the same prompt again on a fresh `agy` (twice by default, after 2 s and 4 s), sending the system prompt again.
- 🔭 **Traces (OpenInference / Arize Phoenix)**: With `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` set, every turn is one trace: an `AGENT` span with the Buzz thread as `session.id`, one `LLM` span for each model call (its own start, end, tokens, model and — when `OTEL_CAPTURE_LLM_MESSAGES=true` — the messages it received, its answer with the tool calls it made, and its reasoning) and one `TOOL` span for each tool call. See [Traces](#-traces).
- 📈 **Run Metrics (OTLP)**: With `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` set, every `agy` run is counted by how it ended — `ok`, `cancelled`, or `error` with a fixed class (`capacity`, `quota`, `unavailable`, `auth`, `timeout`, `network`, …) and its HTTP status — with its duration and tokens, pushed as OpenTelemetry metrics. See [Run metrics](#-run-metrics).
- 🌐 **Docker & Multi-Arch Ready**: Built to operate seamlessly across Linux (x86_64 / arm64) and macOS environments.

---

## 🔁 Sequence Flow

```mermaid
sequenceDiagram
    autonumber
    actor Harness as ACP Client / Orchestrator
    participant Adapter as agy-agent-acp
    participant Engine as Google Antigravity (agy CLI)

    Harness->>Adapter: initialize { protocolVersion: 1, capabilities: {...} }
    Adapter-->>Harness: { agentInfo: { name: "agy-agent-acp" }, capabilities: {...} }

    Harness->>Adapter: session/new { cwd: "/workspace", mcpServers: [...] }
    Note over Adapter: HTTP MCP servers: check them, serve them to agy on loopback
    Adapter-->>Harness: { sessionId: "uuid-v4" }

    Harness->>Adapter: session/prompt { sessionId: "uuid-v4", prompt: "Build feature X" }
    Adapter->>Engine: Spawn agy --input-format stream-json --output-format stream-json
    Adapter->>Engine: stdin: {"event":"user","message":{"content":"..."}}

    loop Real-Time Generation
        Engine-->>Adapter: stdout: {"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"..."}}
        Adapter->>Harness: Notification: session/update (sessionUpdate: "agent_message_chunk")
    end

    opt Tool Execution
        Engine-->>Adapter: stdout: {"event":"step_update","step_update":{"step_type":"tool","tool_name":"..."}}
        Adapter->>Harness: Notification: session/update (sessionUpdate: "tool_call")
    end

    Engine-->>Adapter: stdout: {"event":"result","result":{"status":"SUCCESS","usage":{...}}}
    Adapter-->>Harness: Response: session/prompt { stopReason: "end_turn" }
```

---

## 🚀 Quick Start

### 1. Prerequisites

- **Node.js**: `v20.0.0` or higher
- **Google Antigravity CLI**: `agy` installed and authenticated on your machine (`agy auth login`); 1.5.32 or later for [MCP servers](#-mcp-servers)

### 2. Global Installation

Install globally via npm:

```bash
npm install -g agy-agent-acp
```

Or run directly using `npx`:

```bash
npx agy-agent-acp
```

### 3. Build From Source

```bash
# Clone repository
git clone https://github.com/dongitran/agy-agent-acp.git
cd agy-agent-acp

# Install dependencies
npm install

# Compile TypeScript
npm run build

# Package and link locally
npm link
```

---

## ⚙️ Configuration

`agy-agent-acp` can be customized via environment variables:

| Variable | Description | Default |
| :--- | :--- | :--- |
| `BUZZ_ACP_SYSTEM_PROMPT_FILE` | Optional path to a system instructions file, sent before the first prompt of each `agy` process (merged with a system prompt the client passes in `session/new`) | unset |
| `AGY_AGENT_LOGS` (or `BUZZ_ACP_LOG_DIR`) | Directory for `agy-acp.log`; logs always go to `stderr` as well | unset |
| `AGY_ACP_SIGNIN_RETRIES` | How many times a turn whose `agy` could not finish its sign-in is run again on a fresh `agy` (0 turns it off; at most 5) | `2` |
| `AGY_ACP_SIGNIN_RETRY_DELAY_MS` | Wait before the first such retry, doubled for each further one (at most 30000) | `2000` |
| `AGY_ACP_EXIT_AFTER_TURN` | `1`: end the `agy` process after each turn and start a fresh one for the next prompt (an idle `agy` holds 75-100 MB; useful when the client keeps many sessions open) | unset |

`agy` itself is spawned as `agy` from `$PATH`, with the adapter's environment.

---

## 🔌 MCP servers

The adapter advertises `agentCapabilities.mcpCapabilities.http`: the `http` (Streamable HTTP) servers of `session/new`'s
`mcpServers` are loaded by that session's `agy`. `agy`'s headless mode has no per-session option for them, so the adapter
uses a workspace folder ([MCP](https://antigravity.google/docs/mcp.md),
[customization discovery](https://antigravity.google/docs/customization-discovery.md)):

- Each session with servers gets a temporary folder that `agy` adds to its workspace (`--add-dir`). Its
  `.agents/mcp_config.json` names a gateway on `127.0.0.1` behind a random per-session path, never the server itself.
- The gateway runs in the adapter. It keeps the client's URLs and headers in memory only, forwards `agy`'s requests with
  those headers, and removes the folder when the session ends. They reach neither disk, nor the logs, nor the traces.
- MCP's handshake is kept for the session, so a restarted `agy` (a cancel, a sign-in retry, `AGY_ACP_EXIT_AFTER_TURN`)
  does not open a second session at a server that allows only one.
- `session/new` fails when a server cannot be opened (unreachable, refused, HTTP 404 or 5xx, or no answer within 10
  seconds), or when `agy` is older than 1.5.32. Later failures come back as errors of the tool calls.
- Servers of other kinds (stdio, SSE) are not passed to `agy`. The MCP servers in your own `agy` configuration load as
  before.

---

## 🔭 Traces

Off unless `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (or `OTEL_EXPORTER_OTLP_ENDPOINT`) is set; the OpenTelemetry SDK is not even
loaded then. The spans follow the OpenInference conventions, so Arize Phoenix shows the turn, its calls, its tools and its
session (`x-project-name` is `PHOENIX_PROJECT_NAME`, the bearer token `PHOENIX_API_KEY`). A turn's trace:

```
agent_turn                      AGENT  the Buzz thread's session.id, user.id (the sender), tag.tags, metadata.*, nostr.*, token totals
├── llm:<model>                 LLM    model call 1: its messages in and out, tokens, reasoning
├── tool:run_command            TOOL   a tool call: parameters, call id, error flag, output size, output (when captured)
├── tool:mcp__knowledge__knowledge_search   an MCP tool, named by the tool behind agy's `call_mcp_tool`
└── llm:<model>                 LLM    model call 2 …
```

`agy` reports a run as steps, not as messages. A model call is an `agent_response` step with its own token usage and
duration, so each call gets an `LLM` span that starts when `agy` began it (the end less the duration) and ends when `agy`
reported it done, with `llm.token_count.prompt` (input plus cache reads), `completion`, `total`, `prompt_details.cache_read`
and `completion_details.reasoning` of that call alone. `agy` never reports what it sent to the model, so the messages of a
call are rebuilt from what it did report — the system instructions, the earlier messages of the same `agy` conversation, this
turn's user message, and each earlier call's answer (its text and its tool calls) with the results of those tools
(`agy.messages.reconstructed` is true). The model and the reasoning text of a call come from `agy`'s own transcript
(`~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript.jsonl`, or `AGY_ACP_BRAIN_DIR`): the
reasoning is `agy.thinking`, and is left out for a call that follows a tool whose output is not captured, since it may
describe that output. A tool call in a message and its `TOOL` span share one id (`tool.call_id`).

`agy` puts a tool's output in its stream only when it is short; the output of a long one (a search result, a page) is
saved to `<brain>/<conversation>/.system_generated/steps/<step>/output.txt` and the step's `output` is missing. The adapter
reads that file (its first MiB) for such a step, so the `TOOL` span and the messages show the result; `tool.output_bytes` is
the size of the whole file and `agy.tool.output_from_file` is true.

Every recorded text is redacted (known tokens and the process's own secrets) and cut to `AGY_ACP_TRACE_VALUE_CHARS`.

| Variable | Description | Default |
| :--- | :--- | :--- |
| `OTEL_CAPTURE_LLM_MESSAGES` | `true`: the `LLM` spans carry `llm.input_messages.*`, `llm.output_messages.*`, `input.value`, `output.value` and `agy.thinking`. Anything else: only the model, tokens and timing | unset |
| `OTEL_CAPTURE_TOOL_OUTPUT` | `true`: every tool's output is on its `TOOL` span and in the messages. A comma-separated list (`run_command,knowledge_*`; `*` matches any run of characters) names the tools whose output is captured, by `agy`'s name, by the MCP tool's own name or by `mcp__server__tool`. Otherwise the output's size only (`tool.output_bytes`) | unset |
| `AGY_ACP_TRACE_VALUE_CHARS` | Longest text one recorded field holds before `... [TRUNCATED]` (512 – 262144) | `16384` |
| `AGY_ACP_TRACE_MAX_MESSAGES` | Most messages one `LLM` span shows as its input: the system message and the newest of the rest (`agy.input_messages.omitted` counts the others) (4 – 500) | `60` |
| `AGENT_ID`, `AGENT_COMMUNITY` | `agent.name` (`<community>-<id>`), `agent.id`, `metadata.project` | empty |
| `AGY_MODEL` | The model name when neither `agy` nor its transcript names one | unset |
| `AGY_ACP_BRAIN_DIR` | Where `agy` keeps its conversations | `~/.gemini/antigravity-cli/brain` |

---

## 📈 Run metrics

Off unless `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` is set; the OpenTelemetry metrics SDK is not even loaded then. When on,
the adapter pushes OTLP/HTTP (protobuf, cumulative temporality) every `OTEL_METRIC_EXPORT_INTERVAL` ms and right after
each run, and never lets an export fail, delay or change a turn. The resource is empty, so a receiver such as
VictoriaMetrics (`/opentelemetry/v1/metrics`) stores only the labels below.

| Series | Labels | What it counts |
| :--- | :--- | :--- |
| `agy_runs_total` | `outcome`, `error_class`, `http_code` + common | One per `agy` run (a sign-in retry is a run of its own) |
| `agy_run_duration_seconds` (histogram) | `outcome` + common | Wall-clock time of a run; buckets 1 s … 2 h |
| `agy_tokens_total` | `type` (`input`, `output`, `cache_read`, `thinking`) + common | The run's last usage report |

Common labels: `agent` (`AGENT_ID`), `community` (`AGENT_COMMUNITY`), `model` (`AGY_MODEL`), `account` (`AGY_ACCOUNT`, a
number naming the `agy` login — never the token or its e-mail). An empty label is left out.

`error_class` reduces `agy`'s message to a fixed set (the message itself is never exported):

| `error_class` | `agy` said, for example |
| :--- | :--- |
| `capacity` | `UNAVAILABLE (code 503): No capacity available for model … on the server` |
| `quota` | `Individual quota reached … Resets in 5h44m` (`http_code` 429), `RESOURCE_EXHAUSTED` |
| `unavailable` | any other 503 |
| `auth` | `authentication failed or timed out`, 401, 403 |
| `invalid_request` | `INVALID_ARGUMENT (code 400)` |
| `server_error` | another 5xx |
| `malformed_output` | `improperly formatted function call` |
| `timeout` | `stream idle timeout`, `deadline exceeded` |
| `network` | `dial tcp …`, `There was a network issue`, `The stream was interrupted` |
| `exited` | `agy` exited before it answered |
| `other` | anything else |

A run that `agy` retried internally (`Run: attempt N failed … retrying`) and then finished counts once, by how it ended.

| Variable | Description | Default |
| :--- | :--- | :--- |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | Full OTLP/HTTP metrics URL, e.g. `http://vmagent:8429/opentelemetry/v1/metrics` | unset (off) |
| `OTEL_METRIC_EXPORT_INTERVAL` | Periodic export interval, ms | `15000` |
| `OTEL_METRIC_EXPORT_TIMEOUT` / `OTEL_EXPORTER_OTLP_METRICS_TIMEOUT` | Export timeout, ms | `5000` |
| `AGENT_ID`, `AGENT_COMMUNITY`, `AGY_MODEL`, `AGY_ACCOUNT` | The common labels | empty |

---

## 🐳 Docker Deployment

To containerize `agy-agent-acp` inside headless production environments (such as Kubernetes or Docker Compose):

```dockerfile
FROM node:22-slim

# Install system dependencies
RUN apt-get update -qq && apt-get install -y -qq ca-certificates git bash curl \
    && rm -rf /var/lib/apt/lists/*

# Install agy-agent-acp
RUN npm install -g agy-agent-acp

# Set non-root user
USER node
WORKDIR /workspace

ENTRYPOINT ["agy-agent-acp"]
```

> [!TIP]
> Mount your host's authenticated `~/.gemini` folder and `agy` binary for zero-configuration authentication:
> ```yaml
> volumes:
>   - ~/.local/bin/agy:/usr/local/bin/agy:ro
>   - ~/.gemini:/home/node/.gemini:rw
> ```

---

## 🧪 ACP Protocol Methods

| ACP Method | Wire Type | Description |
| :--- | :--- | :--- |
| `initialize` | Request / Response | Negotiates capabilities and the protocol version (1 or 2). |
| `session/new` | Request / Response | Allocates a new session and checks the HTTP MCP servers it is given. |
| `session/prompt` | Request / Response | Dispatches user instruction into `agy` and triggers turn execution. |
| `session/update` | Notification | Streams `agent_message_chunk`, `tool_call`, and `usage_update` events. |
| `session/cancel` | Request / Response | Interrupts running generation turns via process signals. |
| `session/close` | Request / Response | Cleans up session resources and terminates background processes. |

---

## 🛠 Development and releases

```bash
npm install && npm run lint && npm run typecheck && npm test && npm run build && npm run verify:package
```

- **CI** (`.github/workflows/ci.yml`) runs on every pull request and push. It lints and typechecks, runs the tests on Node
  20, 22, 24 and 26, then builds the tarball and verifies it: only `dist/`, the README, the licence and `package.json` may
  ship, and the tarball, installed from the registry, must answer an ACP `initialize`. The `CI gate` check stands for all of it.
- **Releases** are a merged version bump. `master` publishes 0.2.x under the npm dist-tag `latest`. `support/0.1.x`
  publishes 0.1.x under `latest-0.1`. Publishing goes through npm trusted publishing with provenance, from a job that installs
  nothing and publishes the exact tarball CI verified. Each release gets a `vX.Y.Z` tag and a GitHub Release.
- **Dependencies** are updated by Dependabot every week, each release at least seven days old. Dependency review checks every
  pull request, and a weekly audit checks both lines. `@agentclientprotocol/sdk`, pinned to 1.7.0, and OpenTelemetry, whose
  packages move in lockstep, are updated by hand.
- **Code and workflows** are scanned by CodeQL and zizmor, and every action is pinned to a commit SHA.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the workflow and [SECURITY.md](./SECURITY.md) to report a vulnerability.

---

## 📄 License

Distributed under the **MIT License**. See [`LICENSE`](./LICENSE) for more information.

---

<div align="center">
  <sub>Built with ❤️ by <a href="https://github.com/dongitran">@dongitran</a> for the Decentralized Agentic AI Ecosystem.</sub>
</div>


# MCP server

`ach mcp` runs a stdio MCP server that exposes the harness to any MCP
client (opencode, Claude Code, ...): launch coding-agent runs, emit ATIF/OTel/
Langfuse trajectories, render comparison reports, and read stats over JSON-RPC
2.0 instead of shelling out to the CLI. Install the package and run
`ach mcp` (or `npx -y agentic-coding-harness mcp`); from a repo checkout,
`bun src/mcp/index.ts` still works. Protocol contract lives in
[`src/mcp/contract.ts`](../src/mcp/contract.ts) (MCP `2025-06-18`, newline-
delimited stdio).

## Client config

Installed `ach` (or npx) — run `ach mcp` as a child process:

opencode (`opencode.json`) — local server, `command` array:

```json
{
  "mcp": {
    "agentic-coding-harness": {
      "type": "local",
      "command": ["npx", "-y", "agentic-coding-harness", "mcp"],
      "enabled": true
    }
  }
}
```

Claude Code (`.mcp.json`):

```json
{
  "mcpServers": {
    "agentic-coding-harness": {
      "command": "npx",
      "args": ["-y", "agentic-coding-harness", "mcp"]
    }
  }
}
```

From a checkout, point the same shapes at the source instead: opencode
`"command": ["bun", "/absolute/path/to/agentic-coding-harness/src/mcp/index.ts"]`,
Claude Code `"command": "bun", "args": ["/absolute/path/to/.../src/mcp/index.ts"]`.

Both shapes accept a per-server `env` key; set `AGENTIC_CODING_HARNESS_STATE_DIR` there
to move state off the default `~/.agentic-coding-harness`.

## Transports

`ach mcp` serves stdio: newline-delimited JSON-RPC (Content-Length framing
tolerated) on stdin/stdout, spawned locally by the client — no port, host, or
token. stdout carries protocol messages only, diagnostics go to stderr, and
JSON-RPC batch arrays are supported.

- stdio — `ach mcp`; locally spawned, protocol-only stdout, batch arrays supported.
- streamable HTTP — `ach serve`; `POST /mcp`, `GET /health` probe, optional
  bearer token (`--token` or `AGENTIC_CODING_HARNESS_HTTP_TOKEN`).
- Shared-host / gateway deployment behind ToolHive: [docs/TOOLHIVE.md](TOOLHIVE.md).

## Tools

`tools/list` exposes these tools across transports: `harness_run`, `harness_run_async`,
`harness_run_status`, `harness_run_events`, `harness_run_cancel`,
`harness_kiro_preflight`, `harness_agy_preflight`, `harness_report`, `harness_emit`, `harness_stats`,
`harness_agents`. Sections below cover the main ones; the async job tools
(`harness_run_async` / `_status` / `_events` / `_cancel`) submit a long run and
poll, page, or cancel it — see [docs/TOOLHIVE.md](TOOLHIVE.md).
Trusted local stdio also exposes `harness_workflow_run`, `harness_workflow_status`
and `harness_workflow_cancel`. `harness_workflow_run` takes a `prompt` for several models or a script. Until a run ends, `harness_workflow_status` adds `live`: whether the worker is alive and when each model last printed something. If the worker is gone, `live.failure` says why the run will never finish; a run that never started then has the state `error`. See [Model panel workflows](WORKFLOW.md#mcp).

### harness_run

Run one task on one agent. Each run is persisted to `<stateDir>/runs/<runId>.json` (same record as `ach run` and `harness_run_async`).

| name | type | required | description |
|---|---|---|---|
| agent | string | yes | claude / codex / opencode / gemini / agy / kiro |
| prompt | string | yes | task prompt |
| model | string | no | model override |
| effort | string | no | `low` \| `medium` \| `high` \| `xhigh` \| `max`; mapped to the agent's native mechanism through the same table as `ach run --effort` ([EFFORT.md](EFFORT.md)), recorded as `effort {requested, applied, mechanism}`. Also on `harness_run_async` |
| cwd | string | no | working directory |
| budgetUsd | number | no | spend cap |
| maxTurns | number | no | turn cap |
| extraArgs | string[] | no | passthrough CLI flags |
| kiro | object | no | Kiro-only config (see below); ignored by other agents |
| sandbox | object | no | typed permission policy (see below) |

`kiro` accepts: `transport` (`headless` \| `acp`), `agent` (native agent / ACP
mode id), `engine` (`v1` \| `v2` \| `v3`), `effort` (`low` \| `medium` \|
`high` \| `xhigh` \| `max`), `tools` (`"all"` \| `"none"` \| `string[]`;
omit to leave the native agent config in charge), `requireMcpStartup`
(boolean), `mcpServers` (ACP only: `{name, command, args?, env?}[]` forwarded
to `session/new`), `startupMs` (number, default 60000) and `requireModelAck`
(boolean). Unknown keys are rejected by name.

The same `kiro` object is accepted by `harness_run_async` (docs/TOOLHIVE.md).

`sandbox` carries the same four fields as the `ach run` flags `--permission-mode`,
`--allowed-tools`, `--disallowed-tools` and `--mcp-config`: `permissionMode` (string; `ask` and
`dontAsk` are portable, anything else is the agent's native mode), `allowedTools` (string[]),
`disallowedTools` (string[]) and `mcpConfig` (a file path, or an inline object; a string starting
with `{` is parsed as inline JSON). Unknown keys, empty lists and an empty `permissionMode` are
rejected as `invalid harness_run arguments: bad field 'sandbox...'`. The support table is in the
README ("Permission and sandbox flags"): a field the agent cannot honor is dropped, and the result's
`warnings` array gains `sandbox.<field> is not supported by agent '<agent>' and was dropped ...`
(no stderr output). When `sandbox` is set the result also echoes it as `sandbox`, with inline MCP
JSON replaced by `<inline JSON, N bytes>` since it can carry credentials. `harness_run_async`
accepts the same object and returns the warnings and the echo in its start response.

Returns the run summary: agent, status, tokens, cost, duration, run/trial dir.

### harness_kiro_preflight

Prove a Kiro run's configuration **without spending a token**: it runs
`kiro-cli --version` and `kiro-cli whoami`, then a real ACP handshake
(`initialize` → `session/new` → `session/set_model`) and closes the session.
It never sends `session/prompt`.

| name | type | required | description |
|---|---|---|---|
| cwd | string | no | working directory for the kiro-cli subprocess |
| model | string | no | model whose availability and `set_model` ack to verify |
| kiro | object | no | same Kiro config object as `harness_run` |
| extraArgs | string[] | no | passthrough CLI flags (gateway-filtered) |

Returns `{ ok, checks[], unproven[], receipt }`. Each check is
`{ name, status, detail, ms }` with `name` one of `executable`, `version`,
`auth`, `agent`, `model`, `modelAck`, `mcp`, `extraArgs` and `status` one of
`verified` / `failed` / `unproven`; `ok` is true only when nothing failed.
`unproven` always lists `task success` and `downstream tool dependencies` — a
green preflight is a statement about configuration, never about outcome.

Note on `mcp`: kiro-cli 2.21.2 emits `_kiro.dev/mcp/governance_disabled` on
every session, including healthy ones with no MCP servers, so the notice alone
reports `unproven`. It only fails the check when the caller asked for MCP to
matter (`kiro.requireMcpStartup`, or `kiro.mcpServers` actually forwarded).

CLI equivalent: `harness preflight --agent kiro [--model M] [--kiro-agent A] [--json]`.

### harness_agy_preflight

Prove an Antigravity (`agy`) run's setup **without sending a prompt** (#301):

| check | how | fails when |
|---|---|---|
| `executable` | `agy --version` | the binary is missing or exits non-zero |
| `keychain` | macOS only: `<home>/Library/Keychains` resolves to a dir with a login keychain | the run HOME cannot reach the login keychain, where agy keeps its Google sign-in (keychain search follows HOME). `unproven` off macOS |
| `auth` | `agy models` with `HOME=<home>` lists models (a model-list call, no tokens) | agy is signed out under that HOME ("Please sign in ...") |

An API key in env does not replace the sign-in: with `GEMINI_API_KEY` set and a fresh HOME, agy 1.5.21 still ends a run with "authentication failed or timed out".
| `model` | the requested id is in that list | never: an unlisted id is `unproven`, since agy also accepts some ids it does not list (`gemini-4-neon`); `unproven` too when auth failed |

| name | type | required | description |
|---|---|---|---|
| cwd | string | no | working directory for the agy subprocess |
| model | string | no | model id that must be listed by `agy models` |
| home | string | no | the HOME the run will use (default: the server's HOME); in gateway mode it must resolve under the gateway root |

Returns `{ ok, checks[], unproven[], receipt: { cliVersion, home, models } }`.
Each failed check carries a `hint`. `ach bakeoff` runs this once before any agy
cell (or an agy judge) starts, against a probe HOME set up the way a cell's is,
and stops with the failed checks instead of failing every cell late.

CLI equivalent: `ach preflight --agent agy [--model M] [--home DIR] [--json]`.

### harness_report

Render a finished trial as the single-file HTML comparison report.

| name | type | required | description |
|---|---|---|---|
| dir | string | yes | trials dir, e.g. `trials/20260910-091011` |
| out | string | no | output path (default `<dir>/report.html`) |
| open | boolean | no | open in browser after render |

Returns `{ path }`.

### harness_emit

Emit a recorded run as an artifact.

| name | type | required | description |
|---|---|---|---|
| runFile | string | yes | recorded events file |
| format | string | yes | `atif` \| `otel` \| `langfuse` |
| out | string | no | write to path |
| endpoint | string | no | POST target (langfuse) |
| attributes | object | no | static custom attributes (#95): every OTel/Langfuse span + OTLP resource, ATIF `extra.attributes`; no env mapping and no `enricher` module over MCP (an `enricher` argument is ignored with a warning) ([CONFIG.md](CONFIG.md#export-enrichers)) |

Returns `{ path }`, or the artifact body when no `out`.

### harness_stats

Usage stats across recorded runs.

| name | type | required | description |
|---|---|---|---|
| sinceDays | number | no | time window |
| agent | string | no | filter to one agent |

Returns per-agent rows: runs, tokens, cost. A row has `unpricedRecords` when some of its records
state no cost. `costUsd` leaves those out: it is `null` when no record has a cost, and
`costPartial: true` marks a sum over only some of them.

### harness_agents

List installed agents (CLI + adapter both present). No args. Returns one row
per agent with its name and adapter kind.

## Worked example

Prompt to your MCP client:

> Run a snake-game build on claude and on kiro, then render the comparison report.

The client resolves it into three `tools/call` invocations:

```json
{"tool": "harness_run", "args": {"agent": "claude", "prompt": "build a snake game"}}
{"tool": "harness_run", "args": {"agent": "kiro", "prompt": "build a snake game"}}
{"tool": "harness_report", "args": {"dir": "trials/<newest-dir-containing-both>", "open": true}}
```

## Troubleshooting

- Protocol on **stdout only**, diagnostics on **stderr**. If the client parses
  garbage, something is printing to stdout.
- Client hangs at startup: check `bun --version` >= 1.3 (NDJSON stdio framing).
- `ach mcp` needs Node >= 22 only — the `bun --version` note applies to the
  `bun src/mcp/index.ts` checkout form.

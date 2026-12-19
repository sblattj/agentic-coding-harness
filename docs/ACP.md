# Generic ACP adapter

`src/adapters/acp/` is the host-agnostic [Agent Client Protocol](https://agentclientprotocol.com)
layer (#329): one transport, one update parser, one token tap, one normalizer and one launch
path for every ACP-speaking CLI. Kiro runs on it today (`KiroAcpClient extends AcpClient`);
other hosts wire to `launchAcp`, opencode as an opt-in transport (below).

ACP is newline-delimited JSON-RPC 2.0 over the agent's stdio. Shapes here follow the ACP v1
schema (`schema/v1/schema.json`, crate 1.39.0) and, where marked UNSTABLE, its unstable
extension.

## Modules

| File | What it owns |
|---|---|
| `acp/client.ts` | `AcpClient`: spawn in its own process group, line framing, request/response routing, per-phase startup deadlines, agent->client requests (permission policy, `-32601` for fs/terminal), staged shutdown (stdin end, TERM, KILL), the session methods, `openSession`, the wire tap and `observe` |
| `acp/updates.ts` | `parseSessionUpdate` (typed `session/update` views, unknown kinds kept whole), the token tap: `tokenUsageOf`, `contextFromUsageUpdate`, `usageFromPromptResult`, `acpTokensToRecord` |
| `acp/normalize.ts` | `createAcpNormalizer()`: ACP notifications to house events (`message`, `tool`, `usage`, `session`, `step`) |
| `acp/launch.ts` | `launchAcp(spec, opts)`: `RunSpec` to `AgentHandle` for any host |
| `acp/index.ts` | re-exports |

## Protocol coverage

| ACP method | Client API | Notes |
|---|---|---|
| `initialize` | `initialize()` | `protocolVersion: 1`, `clientInfo`, `clientCapabilities` (default: no fs, no terminal; pass `clientCapabilities` to opt in to UNSTABLE `session.tokenUsage`) |
| `session/new` | `newSession()` | |
| `session/load` | `loadSession()` | history replayed during the load is swallowed and counted (`replayedCount`), never re-emitted |
| `session/resume` | `resumeSession()` | restores without replay |
| `session/set_mode` | `setMode()` | the agent confirms with `current_mode_update` |
| `session/set_config_option` | `setConfigOption()` | returns the options after the change; verify them, some agents accept unknown values |
| `session/set_model` | `setModel()` | NOT in the v1 schema; Kiro 2.21 implements it |
| `session/prompt` | `prompt(id, text \| ContentBlock[])` | no deadline: the driver's budgets own prompt duration |
| `session/cancel` | `cancel(id)` | a notification, no response |
| `session/request_permission` (agent->client) | `onPermission` option | default denies (`{outcome: cancelled}`); a throwing policy also denies |
| `fs/*`, `terminal/*` (agent->client) | | answered `-32601`, matching the advertised capabilities |

`openSession({cwd, mcpServers, resume, resumeMethod})` runs the whole lifecycle:
`initialize` then `session/new`, or with `resume` either `session/resume` or `session/load`.
`resumeMethod: 'auto'` (default) prefers `session/resume` when the agent advertises
`agentCapabilities.sessionCapabilities.resume`, then `session/load` when it advertises
`loadSession: true`, else fails in phase `session/resume`. It never falls back to a silent new
session. Kiro forces `'load'`.

Every failure is an `AcpError` with a `phase` and the stderr tail, message
`<label> [<phase>]: ...` (label `acp` by default, `kiro acp` for Kiro). A JSON-RPC error keeps
the agent's `data` detail: `session/prompt failed: Internal error: model quota exhausted (code -32603)`.

## Token tap

| ACP source | Becomes | Notes |
|---|---|---|
| `token_usage` update (UNSTABLE) | one `usage` event per model call | ACP `inputTokens` include cached input, so the record's `inputTokens` = input minus `cachedReadTokens` minus `cachedWriteTokens`; `thoughtTokens` to `reasoningTokens`; `extra.source: 'acp'`, `extra.model` |
| `usage_update` update | a `context` step (`used`, `size`, `cost`) | context window plus cumulative cost: never summed as tokens |
| `usage` on the `session/prompt` result | one `usage` event | not in v1, read when an agent sends it, and only when the turn sent no `token_usage` (no double count) |

A count the agent did not send is `null`, never 0. When the input or output split is missing the
record carries zeros with `extra.tokensAvailable: false`, the same honesty flag Kiro's
credits-only metering uses.

## Wiring a host

```ts
import { launchAcp } from './acp/index.ts';

const handle = await launchAcp(spec, {
  agent: 'myhost',          // stamped on every event, used in error text
  command: 'myhost-cli',
  args: ['acp'],            // host argv that starts its ACP server; spec.extraArgs is appended
  // optional: onPermission, startupMs, clientCapabilities, mcpServers, mode, model,
  // resumeMethod, normalizer, decorate (last touch on each core event, e.g. a model stamp)
});
```

`launchAcp` follows the same terminal-artifact rule as Kiro: it never throws for a protocol
failure. A failed handshake is exactly one `error` event
`<agent> acp failed in phase '<phase>': ...`, no prompt is sent, and `wait()` resolves `error`.
`abort()` sends `session/cancel` and the run ends `aborted`. Stop reasons `end_turn`,
`max_tokens`, `max_turn_requests` and `refusal` are success.

`model` is applied through the `model` config option when the session offers one, else
`session/set_model` when it lists models, else the run fails in phase `session/set_model`. A host
that picks its model on argv leaves it unset.

## Hosts on the generic client

### opencode (opt-in)

`ach run --agent opencode --opencode-transport acp` (or `RunSpec.opencode.transport: 'acp'`, or
`new OpenCodeAdapter({ transport: 'acp' })`; the spec wins over the adapter option) runs
`opencode acp` through `launchAcp` (`src/adapters/opencode-acp.ts`). Headless
`opencode run --format json` stays the default until parity is proven.

Checked against the real opencode 1.19.0 (`tests/fixtures/opencode/acp-prompt-1.19.0.jsonl`, one
recorded turn, scrubbed):

- argv is just `opencode acp`: the subcommand takes no model, session or prompt flags (only
  `--cwd`, `--port`, `--hostname`, `--log-level`, `--print-logs`, `--pure`, `--mdns*`, `--cors`),
  so `spec.extraArgs` lands after `acp`.
- `initialize` advertises `loadSession`, `sessionCapabilities` `resume`, `list`, `fork`, `close`,
  MCP over http and sse, and one auth method (`opencode auth login`).
- `session/new` answers `configOptions` only (`model`, a `provider/model` select, and `mode`:
  `build`, `plan` and any custom agents), no `modes` or `models` fields. `spec.model` goes through
  `session/set_config_option {configId: 'model'}`.
- `spec.resume` goes through `session/resume`.
- Tokens: the client asks for UNSTABLE `session.tokenUsage`, but 1.19.0 sends no `token_usage`.
  It sends `usage_update` (context `used`/`size` and `cost`) and `usage` on the `session/prompt`
  result (`inputTokens`, `outputTokens`, `totalTokens`), which becomes the turn's one `usage`
  event.

| | headless (`opencode run --format json`) | ACP (`opencode acp`) |
|---|---|---|
| Session id | from the first event | from `session/new`, before the prompt |
| Resume | `-s <id>` | `session/resume` |
| Model | `--model` on argv | `session/set_config_option`, offered list visible up front |
| Tokens | per step, with cache read/write and reasoning | per turn total only; no cache or reasoning split |
| Context window | not reported | `usage_update` `used`/`size` per turn |
| Cost | per step | cumulative `usage_update.cost` |
| Permissions | the CLI's own config | `session/request_permission` to the client (denied by default) |
| Cancel | kill the process | `session/cancel`, then staged shutdown |

Gaps before ACP can become the default: the turn usage has no cache or reasoning split, so cached
input counts as plain input; `set_config_option` is not checked against the returned
`currentValue`; `preferServer` (the `opencode serve` path) does not apply; tool calls and
permission prompts are covered by the generic client's fake agent but not yet by an opencode
recording.

### Copilot over ACP (opt-in)

`ach run --agent copilot --copilot-transport acp` (RunSpec `copilot: { transport: 'acp' }`, MCP
`copilot: { transport: 'acp' }`) runs `copilot --acp --no-auto-update` through `launchAcp`
(`src/adapters/copilot-acp.ts`). Headless (`--prompt --output-format json`) stays the default; no
flag, or `--copilot-transport headless`, runs exactly as before.

Recorded against copilot 1.0.94 (the version `--no-auto-update` runs, and what the ACP
`agentInfo.version` reports): `tests/fixtures/copilot/acp-prompt-1.0.94.jsonl`, one scrubbed real
session with a trivial prompt.

What the client sends:

- `initialize` with fs and terminal off, `session.tokenUsage` on, and Copilot's
  `_meta['github.com/copilot']` block: `interactive: false` and the session events
  `assistant.turn_start`, `assistant.idle`, `session.idle`, `session.usage_checkpoint`.
- argv: `--model M` (the session offers no model option or model list, so `session/set_model` is
  never called), and the headless tool flags (`--allow-all-tools`, `--available-tools`,
  `--excluded-tools`, `--additional-mcp-config`). `spec.extraArgs` is appended, so effort's
  `--reasoning-effort` rides along.
- `permissionMode` `plan` or `autopilot` goes over `session/set_mode` with Copilot's mode ids,
  which are ACP URLs (`https://agentclientprotocol.com/protocol/session-modes#plan`).
- Resume: `session/load` (the agent advertises `loadSession`, not `sessionCapabilities.resume`).

Token tap: 1.0.94 sends no `token_usage` update even with `session.tokenUsage` on. Usage comes
from the vendor notification `github.com/copilot/sessionEvent` type `session.usage_checkpoint`,
whose `accountingSnapshot` has the shape of the headless usage summary (`totalNanoAiu`,
`modelMetrics`). It goes through the same `copilotUsageEvents` as headless, so an ACP record
matches a headless one: AIU cost at 1 AIU = $0.01, `vendorMetered`, `extra.aiuSource:
'acp-checkpoint'`, the model on the record, `finalAccounting: true`. Usage is emitted once, at
the end of the run. The prompt-result `usage` is only the fallback when no checkpoint arrived:
tokens only, cost `n/a`, never estimated from tokens.

| | headless | ACP |
|---|---|---|
| Permission prompts | none: every mode but plan/interactive pre-approves all tools | answered over `session/request_permission`: allow once where headless would pass `--allow-all-tools`, cancelled in plan and interactive |
| Mode | `--mode=` on argv | `session/set_mode` (plan, autopilot); `interactive` is not an ACP session mode |
| Context window | not reported | `usage_update` becomes a `context` step (used, size) |
| Usage and cost | `--usage-output-file` or `events.jsonl` `session.shutdown` after exit | `session.usage_checkpoint` during the run, emitted at the end |
| Resume baseline | the prior `session.shutdown` in `events.jsonl` is subtracted | the same file, read before launch |
| Events | Copilot's JSON stream | the shared ACP normalizer (message chunks, tool calls, plans) plus vendor notifications as steps |

Gaps and UNVERIFIED:

- UNVERIFIED with `--acp`: whether `--model`, `--allow-all-tools`, `--available-tools`,
  `--excluded-tools`, `--additional-mcp-config` and `--reasoning-effort` take effect. All are
  verified for headless, and a handshake-only probe of 1.0.94 (`initialize`, no session, no
  prompt) accepted `--acp --no-auto-update --model M --allow-all-tools --available-tools=...
  --excluded-tools=... --reasoning-effort low` while rejecting an unknown flag; the recorded
  session passed none of them.
- UNVERIFIED: resume. The recording is one fresh session, and the replay agent's `session/load`
  answer is synthetic. Two open questions: whether a loaded session's first checkpoint includes
  the totals from before the resume (if it restarts at zero, subtracting the `session.shutdown`
  baseline under-bills), and whether Copilot replays history as `session/update` notifications
  during `session/load`, as the ACP spec expects. `launchAcp` starts its notification pump before
  the session opens, so replayed chunks would show up as this run's messages.
- UNVERIFIED: the checkpoint is treated as cumulative for the session (the last one wins, never
  summed), inferred from its `accountingSnapshot` matching the cumulative shutdown summary. One
  recorded turn cannot prove it.
- 1.0.94 has no `copilot help acp` topic; the `_meta` events are documented in 1.0.117's help and
  were emitted by 1.0.94 in the recording.
- No per-model-call usage (no `token_usage`), so a usd cap still only warns at the end, the same
  as headless.
- MCP servers go on argv (`--additional-mcp-config`), not ACP `mcpServers`; the `allow_all` config
  option is not set.

## Tests

- `tests/fixtures/acp/fake-acp-agent.ts`: a fake agent over stdio speaking only standard ACP v1,
  with scenarios for resume, load-only, permission, fs requests, cancel, crash, silent
  initialize, prompt-result usage and JSON-RPC errors. No real CLI is ever called.
- `tests/fixtures/acp/prompt-turn-synth.jsonl`: a SYNTHETIC prompt turn written from the schema
  (plan, tool call, `token_usage`, `usage_update`), labeled as such in its header.
- `tests/acp-client.test.ts` also drives the bare `AcpClient` against the REAL kiro-cli 2.21.2
  recording (`tests/fixtures/kiro/acp-prompt-2.21.2.jsonl`).
- `tests/kiro-on-acp-client.test.ts` proves Kiro runs through the generic client.
- `tests/opencode-acp.test.ts` runs `OpenCodeAdapter` over ACP against
  `tests/fixtures/opencode/fake-opencode-acp.ts`, which replays the REAL opencode 1.19.0 recording.
- `tests/copilot-acp.test.ts` runs the copilot adapter over ACP against the REAL copilot 1.0.94
  recording, replayed by `tests/fixtures/copilot/fake-copilot-acp.ts` (plus SYNTHETIC edits of
  it: no checkpoint, two checkpoints, a permission request).

## Gemini

Gemini runs on `launchAcp` as a per-host lane choice; headless (`gemini -p ... --output-format
stream-json`) stays the default until parity is proven.

| Choose ACP with | |
|---|---|
| RunSpec | `gemini: { transport: 'acp' }` (also `mcpServers`, `startupMs`, `trustWorkspace`) |
| CLI | `ach run --agent gemini --gemini-transport acp [--gemini-trust-workspace] "<prompt>"` |
| MCP | `gemini: { transport: 'acp' }` on `harness_run` / `harness_run_async` |
| Library | `new GeminiAdapter({ transport: 'acp' })` (a RunSpec `gemini.transport` overrides it) |

Checked against the installed gemini-cli 0.56.0 (`gemini --help` and three recorded sessions in
`tests/fixtures/gemini/`: `acp-prompt-0.56.0.jsonl` (plain prompt),
`acp-yolo-model-0.56.0.jsonl` (`--skip-trust -m`, `set_mode yolo`, prompt) and
`acp-set-mode-untrusted-0.56.0.jsonl` (`set_mode yolo` refused in an untrusted folder)):

- **Argv**: `gemini --acp [--skip-trust] [-m <model>] [adapter extraArgs] [spec.extraArgs]`. `--acp` is the
  current flag; `--experimental-acp` is its deprecated alias. The model rides on `-m`, as on the
  headless lane.
- **Handshake**: `initialize` advertises `loadSession: true` and no `sessionCapabilities.resume`,
  so `spec.resume` goes through `session/load`. It lists four `authMethods`
  (`oauth-personal`, `gemini-api-key`, `vertex-ai`, `gateway`); the harness never sends
  `authenticate`, so gemini uses whatever auth its own settings select.
- **Approval**: `session/new` starts in mode `default` (prompts for approval), and the client
  denies permission requests by default. To match headless (`--approval-mode yolo`), the lane
  sends `session/set_mode` before the prompt: unset or `dontAsk` -> `yolo`, `ask` -> `default`,
  `auto_edit` -> `autoEdit`, `plan` -> `plan` (the ids `session/new` advertises).
- **Folder trust**: gemini 0.56.0 has folder trust on by default. In a folder it does not trust,
  it refuses `session/set_mode yolo` (and `autoEdit`) with `-32603` and
  `data.details: "Cannot enable privileged approval modes in an untrusted folder."`, so the run
  fails in phase `session/set_mode` with that reason. Headless refuses an untrusted folder
  outright. `gemini.trustWorkspace: true` (`--gemini-trust-workspace`) passes `--skip-trust` on
  both lanes; it is off by default, so the harness never trusts a folder on its own. A folder
  the user already trusted in gemini needs nothing.
- **Mode notice**: after `session/set_mode`, gemini sends an `agent_message_chunk` with the
  text `[MODE_UPDATE] yolo` rather than a `current_mode_update`. The gemini normalizer drops it,
  so it never lands in the run's text.
- **Token tap**: gemini sends **no** `token_usage` update, even when the client advertises
  `session.tokenUsage`, and no `usage` on the prompt result. It reports
  `_meta.quota.token_count {input_tokens, output_tokens}` plus `model_usage[]` on the
  `session/prompt` result. `createGeminiAcpNormalizer()` maps that to one `usage` event
  (`extra.usageSource: '_meta.quota'`, `extra.perModel`, `extra.model` when one model ran), and
  only when the turn produced no other usage.

### What ACP gives over headless

- A live session the client controls: `session/cancel` instead of SIGTERM, mode changes
  confirmed by the agent, and `session/load` by id.
- MCP servers passed per session on `session/new` (`gemini.mcpServers`) instead of a settings file.
- Typed streaming updates (message chunks, tool calls with status, plans) through the shared
  normalizer.
- The agent's own advertised model list on `session/new`.

### Gaps and what one recording does not prove

- **Tokens**: no cached-input or thought split (both `null`; headless `stats.models` has them),
  no `durationMs`. Whether `_meta.quota` counts one turn or the session so far is unverified (the
  recording has one turn).
- **Cost**: the usage record's model is `extra.model` (`houseEventToCore` in
  `src/adapters/shared.ts`), so a single-model turn prices. A turn where `model_usage` lists
  several models has no single model and still prices as `unknown`.
- **Sandbox**: `sandbox.allowedTools`, `disallowedTools` and `mcpConfig` have no ACP equivalent;
  `validateProfile` refuses them on this lane rather than dropping them.
- **No model-call boundaries** (`model_call_start/end`, which the headless lane derives) and no
  stdout tap (`onOutput`).
- **Unverified on the real CLI**: `session/load` replay, tool calls and permission requests;
  the replay agent answers `session/load` synthetically (marked in
  `tests/fixtures/gemini/acp-replay-agent.ts`). `-m` with `--acp` is accepted, but the
  recording asked for the model gemini picks by default, so it does not show `-m` changing the
  model.
- **Auth errors surface late**: a missing or rejected key is not seen at `initialize` or
  `session/new`; the first `session/prompt` fails with a 401, as one `error` event in phase
  `session/prompt`.

Tests: `tests/gemini-acp.test.ts` drives the adapter against the replay of the real recording.

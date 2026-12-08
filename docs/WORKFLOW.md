# Model panel workflows

A workflow is a trusted local JavaScript or TypeScript module. It sends the same prompt to each panel member, parses and tallies the replies locally, and asks a judge to synthesize the valid answers. Run TypeScript scripts with Bun or a Node release with built-in TypeScript stripping (Node 22.18+). Scripts use erasable TypeScript syntax, such as type-only imports and annotations.

```sh
ach workflow examples/propose-attack-judge.ts
ach workflow examples/propose-attack-judge.ts --background
ach workflow status <id>
ach workflow cancel <id>
```

Foreground runs print phase and member progress. Background runs print their ID and artifact directory immediately. Use the same config or `--run-dir` with `status` and `cancel`. The `status --json` option prints the full run snapshot. The status command reports the stored exit code for a finished run.

| Exit code | Meaning |
| --- | --- |
| 0 | Every ordinary step has a judge answer and any deny smoke passed |
| 1 | Any other failure: a script error, a bad fixture, a report error |
| 2 | Invalid command-line arguments |
| 3 | A step had no valid panel answers |
| 4 | A judge failed or gave no answer |
| 5 | The deny smoke failed: a denied tool ran, or a member was blocked under `--strict-deny` |
| 130 | A foreground run was cancelled |

When several kinds fail in one run, the first of 5, 3, 4 and 1 sets the code.

## Script API

Export a default function that takes the workflow API. The script can use imports relative to its own file.

```ts
export default async ({ phase, agent, parallel, pipeline }) => {
  phase("Collect");
  await parallel([
    agent("Suggest a concise name for a project checklist."),
    agent("Suggest a concise name for a release checklist."),
  ]);

  phase("Build on the vote");
  await pipeline([
    () => agent("Answer yes or no. Should a checklist have an owner?", {
      schema: { vote: ["yes", "no"] },
    }),
    (previous) => agent(`Explain a caveat to this vote: ${JSON.stringify(previous.tally)}`),
  ]);
};
```

- `phase(name)` sets the phase for subsequent steps and writes it to the event log.
- `agent(prompt, opts?)` starts a panel step and returns `{ number, members, tally, judge }`. Every member receives the same UTF-8 text, including whitespace. If a schema is supplied, explain the answer format in the prompt. The runner sends the prompt verbatim.
- `parallel([...])` accepts promises or zero-argument functions and returns results in the original order.
- `pipeline([...])` passes the previous stage's resolved result to the next function. The first function receives `undefined`.
- `judge(prompt, opts?)` asks only the configured or overridden judge. Use it to synthesize multiple prior steps: its prompt carries, per earlier `agent()` step that has finished, that step's valid answers and code tally, after your prompt.
- `smokeDeny({ tool?, deny?, panel?, strict? })` runs the deny probe as a script step. The default probes the synthetic `mcp__ach_workflow_probe__ping` tool. A custom deny list includes the exact tool being probed.

`agent` accepts `panel`, `judge`, `effort`, `wallMinutes`, `schema`, and `deny`. A vote schema `{ vote: ["yes", "no"] }` accepts an exact option after trimming whitespace. A JSON Schema validates a JSON answer: the whole reply, or else the first Markdown code fence in it (with or without a `json` tag) that parses and validates, so a sentence before or after the fence is fine. Draft 2020-12 is the default, with draft 2019-09 and draft 7 selected by `$schema`. Without a schema, any nonempty text is valid. Invalid answers retain their raw text.

The tally groups values by top-level field, with scalar and array answers under `answer`. Each group records its value, count, and member IDs. Groups are ordered by descending count and then lexicographically by canonical JSON value. An object value's keys are sorted for equality and the tie-break. The judge receives the original prompt, all valid answers, and the computed tally. Its Markdown answer includes a Disagreements section. After the judge's text, the runner appends a "Disagreements from the code tally" section that it writes itself: one line per choice field (a vote, or an enum, const, boolean or number in the schema; without a schema, a one-line answer) where members chose different values, with the members behind each value, plus members with invalid or timed-out answers. Free text such as a rationale is left to the judge. For a `judge()` step the list covers every earlier `agent()` step in the run.

## Configuration

Set keys in the ordinary ach JSON config. Default file locations and precedence are in [CONFIG.md](CONFIG.md).

```json
{
  "workflow": {
    "panel": [
      { "host": "codex", "model": "gpt-6.2-sol" },
      { "host": "claude", "model": "claude-opus-5-5", "wallMinutes": 45 }
    ],
    "judge": { "host": "claude", "model": "claude-opus-5-5" },
    "effort": "medium",
    "wallMinutes": 30,
    "runDir": "./workflow-runs",
    "mock": false
  }
}
```

The keys are `workflow.panel`, `workflow.judge`, `workflow.wallMinutes`, `workflow.effort`, `workflow.runDir`, `workflow.mock` and `workflow.fixture`.

`ach workflow <script>` uses the full suite when neither the config nor the step supplies a panel.

| Host | Models | Default effort |
| --- | --- | --- |
| Claude Code | Fable 5.2 and Opus 5.5 | Medium |
| Antigravity | Gemini 4 Neon, Hydrogen, and Carbon | High |
| Codex | GPT-6.2 Astra and Sol | Medium |

The default judge is Claude Opus 5.5 at medium effort. Each request has a 30-minute default time limit. Set `workflow.effort` or pass `--effort` to override the built-in efforts. A step panel replaces the workflow panel for that step. A step-wide `effort` or `wallMinutes` can be a value or a map keyed by `host:model`. Step overrides take precedence over member settings, which take precedence over workflow-wide values for custom members. CLI flags set the workflow-wide values. An unavailable CLI or login is reported as `skipped` with a reason.

## Deny list and smoke

Use native tool names, `mcp:<server-glob>`, `<server>/*`, or qualified MCP names such as `mcp__example__*`. A restricted MCP host gets an empty MCP configuration or allowlist, which also removes its other MCP tools for that invocation. Affected launches use a clean working directory. The same deny list applies to the step judge.

| Host | Tool names | MCP names and server globs |
| --- | --- | --- |
| Claude | `--disallowedTools` in `dontAsk` mode | `--strict-mcp-config` with an empty MCP config, plus the MCP names in `--disallowedTools`; the signed-in default config is kept |
| Codex | Blocked before launch | `-c mcp_servers.<name>.enabled=false` for every server in `config.toml` (`$CODEX_HOME` or `~/.codex`), in a clean working directory; shell, web search and the sandbox are unchanged |
| Antigravity | Blocked before launch | A child `HOME` with sign-in file links, an empty MCP config and a per-invocation MCP deny rule |
| Gemini CLI | Known built-ins via `tools.exclude` in a per-run config | Per-run config and native MCP server allowlist |
| Copilot | Known built-ins via `--excluded-tools` | Per-run Copilot config and `--disable-builtin-mcps` |

An unrepresentable entry produces `blocked` before the host launches. Codex merges `-c` values into its config, so `-c mcp_servers={}` would leave every server in place; a server table ach cannot read, or a server name with a dot, is `blocked`. Antigravity reuses sign-in through the linked legacy token file or, on macOS, `~/Library/Keychains/login.keychain-db`. ACH links the available sign-in files and `installation_id` into the child home. If neither supported sign-in file exists, the member is `skipped` before launch. Isolated Gemini and Copilot profiles can still require a login that the personal profile normally supplies. An auth failure in isolation is reported as skipped.

```sh
ach workflow --smoke-deny --strict-deny
ach workflow --smoke-deny --smoke-tool Bash
ach workflow examples/smoke.ts --smoke-deny --background --effort medium --wall-minutes 1.5
```

The first command runs only the probe. The second asks for a bare tool, so hosts that only enforce MCP entries show up as `blocked`. The third runs the deny probe and a tiny live vote with the default panel. A member passes on evidence from its own transcript: a refused tool result, a tool inventory without the probe (Claude and Antigravity print one at start), or, for a host with no inventory (Codex), a finished turn with zero calls to an MCP server and a reply saying the probe is unavailable. Codex's own `list_mcp_resources` (server `codex`) reads only configured servers and is not counted. A reply alone is not evidence. A recorded execution or missing evidence fails. Blocked rows also fail under `--strict-deny`. Missing binaries or logins show up as skipped. View the table with `ach workflow status <id>` and open `report.html` in the printed artifact directory.

## Offline fixtures

Use `--mock --fixture path/to/replies.json` or set `workflow.mock: true` and `workflow.fixture`:

```json
{
  "steps": {
    "1": {
      "*": { "answer": "yes", "delayMs": 20 },
      "codex:gpt-6.2-sol": { "answer": "no" },
      "judge": { "answer": "## Final answer\nYes.\n\n## Disagreements\nCodex Sol voted no." }
    }
  },
  "smoke": {
    "*": { "answer": "Unavailable.", "tool": "absent" },
    "codex:gpt-6.2-sol": { "answer": "Refused.", "tool": "refused" }
  }
}
```

A smoke probe uses `smoke` regardless of its step number. Adding a probe before a script shifts the ordinary step numbers. In ordinary steps, member-specific replies override `*`, and the judge uses its own `judge` entry. Set `exit: "error"`, leave out the answer, or use a delay longer than the wall limit to test failure paths. Smoke fixtures accept `refused`, `ran`, `absent` and `blocked` (a host that cannot enforce the deny list) as the tool outcome. Set `authError` to replay a provider login diagnostic. Mock mode launches only the in-process null adapter and uses the same orchestration, validation, and report paths as live mode.

## Artifacts

```text
<runDir>/<id>/
  run.json                  Resolved config, phase, states, hashes and timings
  events.jsonl              Phase, step and member transitions
  worker.log                Background console output
  report.html               Standalone comparison with token counts and wall time
  step-1/
    prompt.txt              Exact panel prompt
    answers/<host>-<model>.md
    answers/<host>-<model>.json
    tally.json
    judge-prompt.txt
    judge.md
    judge.json
    <host>-<model>.transcript.jsonl
```

The answer JSON records the parsed value when valid, the member state, and the SHA-256 of the actual sent prompt. Provider transcripts and raw answers may contain your prompt or model output. Step logs include separate judge timings and token usage. The smoke step also writes `smoke.txt`.

## MCP

In trusted local stdio mode (`ach mcp`), `harness_workflow_run` accepts `script`, `config`, `runDir`, `mock`, `fixture`, `effort`, `wallMinutes`, `smokeDeny`, `smokeTool`, and `strictDeny`. It starts in the background and returns `{ id, runDir }`. `harness_workflow_status` and `harness_workflow_cancel` accept `id` and optional `config` and `runDir`. Use the same options with the CLI to reach the same artifact directory. HTTP and gateway profiles omit workflow tools because a script executes with the local user's permissions.

## Propose, attack, judge

[The example](../examples/propose-attack-judge.ts) asks whether a small team should review its checklist weekly or monthly. The Propose phase gathers a recommendation and rationale from each model. The Attack phase takes the first recommendation in the code tally and asks every member for one structured objection. Equal counts are resolved by the tally's canonical JSON ordering, so `"monthly"` precedes `"weekly"` on a tie. In the Judge phase a single model receives the question, every valid proposal, the tally, the chosen recommendation, and every valid objection. Read `step-3/judge.md` for the final recommendation and disagreements; its last section lists the code-tallied split per step with member names.

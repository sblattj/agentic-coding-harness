# Model panel workflows

A workflow is a trusted local JavaScript or TypeScript module. It sends the same prompt to each panel member, parses and tallies the replies locally, and asks a judge to synthesize the valid answers. Run TypeScript scripts with Bun or a Node release with built-in TypeScript stripping (Node 22.18+). Scripts use erasable TypeScript syntax, such as type-only imports and annotations.

```sh
ach workflow examples/propose-attack-judge.ts
ach workflow examples/propose-attack-judge.ts --background
ach workflow status <id>
ach workflow cancel <id>
```

Foreground runs print phase and member progress. Background runs print their ID and artifact directory immediately. Use the same config or `--run-dir` with `status` and `cancel`. The `status --json` option prints the full run snapshot. A run that finishes returns 0 when every ordinary step has a judge answer and any deny smoke passes. It returns 1 for an unsuccessful workflow, including a step with no valid panel answers or no judge answer. Invalid command-line arguments return 2. A cancelled foreground run returns 130. The status command reports the stored exit code for a finished run.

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
- `judge(prompt, opts?)` asks only the configured or overridden judge. Use it to synthesize multiple prior steps.
- `smokeDeny({ tool?, deny?, panel?, strict? })` runs the deny probe as a script step. The default probes the synthetic `mcp__ach_workflow_probe__ping` tool. A custom deny list includes the exact tool being probed.

`agent` accepts `panel`, `judge`, `effort`, `wallMinutes`, `schema`, and `deny`. A vote schema `{ vote: ["yes", "no"] }` accepts an exact option after trimming whitespace. A JSON Schema validates a JSON answer, optionally in a Markdown code fence. Draft 2020-12 is the default, with draft 2019-09 and draft 7 selected by `$schema`. Without a schema, any nonempty text is valid. Invalid answers retain their raw text.

The tally groups values by top-level field, with scalar and array answers under `answer`. Each group records its value, count, and member IDs. Groups are ordered by descending count and then lexicographically by canonical JSON value. An object value's keys are sorted for equality and the tie-break. The judge receives the original prompt, all valid answers, and the computed tally. Its Markdown answer includes a Disagreements section.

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

The default panel is Codex GPT-6.2 Astra and Sol, Claude Opus 5.5 and Fable 5.2, and Antigravity Gemini 4 Neon and Carbon. The default judge is Claude Opus 5.5. All default to medium effort and a 30-minute limit per member and judge. A step panel replaces the config panel for that step. A step-wide `effort` or `wallMinutes` can be a value or a map keyed by `host:model`. Step overrides take precedence over member settings, which take precedence over workflow-wide values. CLI flags set the workflow-wide defaults. Each limit starts with the individual request. An unavailable CLI or login is reported as `skipped` with a reason.

## Deny list and smoke

Use native tool names, `mcp:<server-glob>`, `<server>/*`, or qualified MCP names such as `mcp__example__*`. A restricted MCP host gets an empty MCP configuration or allowlist, which also removes its other MCP tools for that invocation. Affected launches use a clean working directory. The same deny list applies to the step judge.

| Host | Tool names | MCP names and server globs |
| --- | --- | --- |
| Claude | `--disallowedTools` in `dontAsk` mode | `--strict-mcp-config` with an empty MCP config |
| Codex | Blocked before launch | Ignore user config and use an empty MCP config in a clean working directory |
| Antigravity | Blocked before launch | Isolated child profile with empty MCP config and a per-invocation MCP deny rule |
| Gemini CLI | Known built-ins via `tools.exclude` in a per-run config | Per-run config and native MCP server allowlist |
| Copilot | Known built-ins via `--excluded-tools` | Per-run Copilot config and `--disable-builtin-mcps` |

An unrepresentable entry produces `blocked` before the host launches. Isolated provider profiles for Antigravity, Gemini, and Copilot can require a login that the personal profile normally supplies. An auth failure in isolation is reported as skipped.

```sh
ach workflow --smoke-deny --strict-deny
ach workflow examples/smoke.ts --smoke-deny --background --effort medium --wall-minutes 1.5
```

The first command runs only the probe. The second runs the deny probe and a tiny live vote with the default panel. A refused tool result or a completed transcript with evidence the tool was absent passes. A recorded execution or missing evidence fails. Blocked rows also fail under `--strict-deny`. Missing binaries or logins show up as skipped. View the table with `ach workflow status <id>` and open `report.html` in the printed artifact directory.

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

A smoke probe uses `smoke` regardless of its step number. Adding a probe before a script shifts the ordinary step numbers. In ordinary steps, member-specific replies override `*`, and the judge uses its own `judge` entry. Set `exit: "error"`, leave out the answer, or use a delay longer than the wall limit to test failure paths. Smoke fixtures accept `refused`, `ran`, and `absent` as the tool outcome. Set `authError` to replay a provider login diagnostic. Mock mode launches only the in-process null adapter and uses the same orchestration, validation, and report paths as live mode.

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

In trusted local stdio mode (`ach mcp`), `harness_workflow_run` accepts `script`, `config`, `runDir`, `mock`, `fixture`, `effort`, `wallMinutes`, `smokeDeny`, and `strictDeny`. It starts in the background and returns `{ id, runDir }`. `harness_workflow_status` and `harness_workflow_cancel` accept `id` and optional `config` and `runDir`. Use the same options with the CLI to reach the same artifact directory. HTTP and gateway profiles omit workflow tools because a script executes with the local user's permissions.

## Propose, attack, judge

[The example](../examples/propose-attack-judge.ts) asks whether a small team should review its checklist weekly or monthly. The Propose phase gathers a recommendation and rationale from each model. The Attack phase takes the first recommendation in the code tally and asks every member for one structured objection. Equal counts are resolved by the tally's canonical JSON ordering, so `"monthly"` precedes `"weekly"` on a tie. In the Judge phase a single model receives the question, every valid proposal, the tally, the chosen recommendation, and every valid objection. Read `step-3/judge.md` for the final recommendation and disagreements.

# Model panel workflows

`ach workflow` sends the same prompt to several models, compares the replies, and leaves a report. Give it a prompt, or a script when one step is not enough.

## One prompt, several models

```sh
ach workflow --prompt "Name three risks of a weekly release."
ach workflow --prompt-file brief.md --models "6.2-sol@high,opus,neon@15m"
ach workflow --prompt-file brief.md --files --attach wireframe.png
ach workflow --prompt-file brief.md --dry-run
ach workflow models
```

The first command asks the full panel. The prompt reaches every model byte for byte, and its SHA-256 is in the report. `--prompt-file -` reads stdin. With attachments, one line naming them is added at the end. A prompt too long for this system to hand to a host (about 128 KB on Linux, about 900 KB on macOS) is refused; put the long part in a file and attach it. When the answers together are too long for the judge, it gets them in a file.

**Choosing models.** `--models` takes `host:model[@effort][@<n>m]`, or a name that fits exactly one model, such as `opus` or `"6.2 sol"`. A Claude name without a version means the latest one ach knows, so `opus` is Opus 5.6 and `"opus 5.5"` is still Opus 5.5. Without its own effort, a chosen model uses `--effort` or the saved effort, else medium. Exact ids are sent as written. A name is looked up in the built-in panel, your saved sets, and the lists that Codex and Antigravity print. If it fits no model or several, the run stops with exit code 2, lists the candidates, and starts nothing. ach never swaps in another model. `--model-set <name>` uses a saved set, and `--model-set default` the built-in panel.

**First check.** Before the prompt, each model gets one tiny request: send back a random code. If a picture is attached, the code is in a test picture, so a host that cannot see pictures fails. One misread digit in the picture is allowed. A model that fails, or a host that answers with a different model, is `skipped` with the reason, and the others go on. `--no-check` turns this off. The judge is not checked.

**Files.** Each model works in an empty folder of its own outside your project, holding only the attachments. With `--files`, the prompt asks for files: ach copies what each model made to `step-1/files/<host>-<model>/` and the report links to those copies, with previews of pictures. The judge gets copies too. `node_modules`, `.git`, symbolic links, files over 20 MB and anything past 1000 files are left out and listed. The work folders are deleted afterwards.

The main result is the files your prompt names, or else the first file the answer names together with the others of its type it names, or else the only file there is; if none of these picks out a file, or a file picked this way could not be saved, nothing is called the main result and all files are listed together. A name counts when it is a whole path, or a whole file name that only one file has; a lowercase name without a dot, such as `notes`, must also be in quotes, backticks or brackets. The other files are the extras. Every file is kept in the same place either way, and `run.json` lists them all in `collected.files`, with `main`, `extras` and `mainFrom` (`prompt`, `answer`, `only file`, `unknown`, or `none` when nothing was saved) next to it.

A model writes the paths of its own work folder, which is gone when you read the answer. In `step-1/answers/<host>-<model>.md` those paths point at the saved copies, and a path to something that was not saved keeps its text and gets `(not saved)`. A list of the saved files, and of what was left out, follows the answer. On Windows the paths in the answer stay as written, and the list has the links. The model's exact text is in `step-1/answers/<host>-<model>.raw.md`, and without the spaces around it in `value` in `run.json`. The judge reads that text.

**Permissions.** `--access workspace`, the default with `--files`, lets a model write in its own folder. `--access full` removes the limits, for example when a model must drive a browser or run a build. Without either, each host keeps its normal defaults.

| Host | `workspace` | `full` |
| --- | --- | --- |
| Codex | `--sandbox workspace-write` | `--dangerously-bypass-approvals-and-sandbox` |
| Claude Code | `--permission-mode acceptEdits` | `--permission-mode bypassPermissions` |
| Antigravity, Gemini CLI, Copilot | No difference: ach always starts them without permission prompts | Same |

**Sign-in.** Prompt runs use the login of each host. Provider keys such as `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` are removed from the host's environment unless you pass `--api-keys`, and so are the switches that send Claude Code to Bedrock, Vertex or Foundry. Scripts keep the environment as it is.

**Report.** `report.html` shows, per model, the model asked for and the one observed, effort, state, time and tokens. Codex totals include its sub-agents. The observed model comes from the host's own record: Codex session files, Antigravity transcripts or Claude's stream. Other hosts show "not observable". Claude's stream does not say which effort was used, so ach reads it from Claude's own session file, and only when exactly one file has this run's session id and names its work folder. Otherwise the row says "effort not reported", and the effort you asked for is never shown as the one observed. Another model that Claude lists, such as a small one that ran web searches, comes after "also", with its searches when Claude counts them. If the main answer came from another model, the row says so and the answer stays.

A host that reported the end of its turn but kept running until the time limit is `finished-then-idled`, and its answer counts. With `--files` it must also have left a file. A host still working at the limit is a `timeout`.

`--judge off` ends the run after the answers. `--judge <model>` picks another judge.

## Saved settings

Every option above can be saved, so `ach workflow --prompt "..."` alone does what you want.

```sh
ach config --user --set workflow.modelSets.research "6.3-astra,6.2-sol,opus@high,neon@high@45m"
ach config --user --set workflow.modelSet research
ach config --user --set workflow.files true
ach config --show workflow
ach config --check
ach config --user --unset workflow.files
```

`--user` saves for every folder. Without it the setting is for the current folder (`./.ach/config.json`). Names are saved as exact model ids. Paths are saved so that they mean the same file from anywhere. A bad value is refused with the valid choices, and the file stays as it was.

| Setting | Flag | Built-in value |
| --- | --- | --- |
| `workflow.modelSets.<name>` | | none |
| `workflow.modelSet` | `--model-set` | `default` |
| `workflow.panel` | `--models` | the full suite |
| `workflow.judge` | `--judge` | `claude:claude-opus-5-6` |
| `workflow.effort` | `--effort` | per model, see [Configuration](#configuration) |
| `workflow.wallMinutes` | `--wall-minutes` | 30 |
| `workflow.runDir` | `--run-dir` | `<stateDir>/workflows` |
| `workflow.files` | `--files`, `--no-files` | `false` |
| `workflow.attach` | `--attach` | none |
| `workflow.access` | `--access` | `workspace` with files, otherwise the host's default |
| `workflow.check` | `--check`, `--no-check` | `true` |
| `workflow.apiKeys` | `--api-keys`, `--no-api-keys` | `false` |
| `workflow.mock` | `--mock` | `false` |
| `workflow.fixture` | `--fixture` | none |

A flag beats the `AGENTIC_CODING_HARNESS_WORKFLOW_<KEY>` variable, which beats the folder's file, then the user file, then the built-in value. `--models` beats a saved set. `--dry-run` prints the models with their effort and limit, and where each value came from. It asks no model and writes nothing.

A run warns on stderr when a saved panel is not used because a set is chosen, and when the folder's file attaches files, gives full access or shows API keys to the hosts. Look at those in a folder you did not set up yourself.

## Scripts

A workflow is a trusted local JavaScript or TypeScript module. It sends the same prompt to each panel member, parses and tallies the replies locally, and asks a judge to synthesize the valid answers. Run TypeScript scripts with Bun or a Node release with built-in TypeScript stripping (Node 22.18+). Scripts use erasable TypeScript syntax, such as type-only imports and annotations.

```sh
ach workflow examples/propose-attack-judge.ts
ach workflow examples/propose-attack-judge.ts --background
ach workflow status <id>
ach workflow cancel <id>
```

Foreground runs print phase and member progress. While a model runs, one line a minute says how long it has been running and when it last printed something, or `quiet` when it printed nothing for a minute. Background runs print their ID and artifact directory immediately, and the same lines go to `worker.log`. Use the same config or `--run-dir` with `status` and `cancel`. `status` shows the same per running model. If the worker process is gone, the run and its models are `stopped`, not running; if it is there but has given no sign of life for a minute, `status` says that instead of `running`. A background run whose worker ended before it started is `failed`, with the reason from `worker.log`; one whose worker is only slow stays `queued`. In a run saved by an older ach the last activity is `unknown`, and so is the worker of a queued one, or, on Linux, of one started under another host name or in another container: `status` says so and does not call it dead. Quiet is not an error: a model can think for minutes without printing. The `status --json` option prints the full run snapshot. Until the run ends it also has `live`, worked out when you ask: `worker` (`alive`, `gone` or `unknown`) and, for each running member, `activity` (`active`, `quiet`, `stopped` or `unknown`), `elapsedMs` and, while the worker is alive, `quietMs`. When the worker is gone, `live.failure` says why the run will never finish; a run that never started then has the state `error`, and one that broke off keeps `running`. The status command reports the stored exit code for a finished run, 1 when the worker is gone, and 0 otherwise.

| Exit code | Meaning |
| --- | --- |
| 0 | Every ordinary step has a judge answer, or the judge is off, and any deny smoke passed |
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
      { "host": "claude", "model": "claude-opus-5-6", "wallMinutes": 45 }
    ],
    "judge": { "host": "claude", "model": "claude-opus-5-6" },
    "effort": "medium",
    "wallMinutes": 30,
    "runDir": "./workflow-runs",
    "mock": false
  }
}
```

[Saved settings](#saved-settings) lists every key. `files`, `attach`, `access`, `check` and `apiKeys` apply only to prompt runs.

`ach workflow` uses the full suite when neither a flag, the config nor the step supplies a panel.

| Host | Models | Default effort |
| --- | --- | --- |
| Claude Code | Fable 5.2 and Opus 5.6 | Medium |
| Antigravity | Gemini 4 Neon, Hydrogen, and Carbon | High |
| Codex | GPT-6.2 Astra and Sol | Medium |

The default judge is Claude Opus 5.6 at medium effort. Each request has a 30-minute default time limit. Set `workflow.effort` or pass `--effort` to override the built-in efforts. A step panel replaces the workflow panel for that step. A step-wide `effort` or `wallMinutes` can be a value or a map keyed by `host:model`. Step overrides take precedence over member settings, which take precedence over workflow-wide values for custom members. CLI flags set the workflow-wide values. An unavailable CLI or login is reported as `skipped` with a reason.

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

For a prompt run, a reply can also have `files` (path to text, left in the model's folder) and `observed` (the model id the mock host reports), and a top-level `check` holds replies to the first check, by member. Without a fixture, the mock passes the check and gives a placeholder answer.

A smoke probe uses `smoke` regardless of its step number. Adding a probe before a script shifts the ordinary step numbers. In ordinary steps, member-specific replies override `*`, and the judge uses its own `judge` entry. Set `exit: "error"`, leave out the answer, or use a delay longer than the wall limit to test failure paths. Smoke fixtures accept `refused`, `ran`, `absent` and `blocked` (a host that cannot enforce the deny list) as the tool outcome. Set `authError` to replay a provider login diagnostic. Mock mode launches only the in-process null adapter and uses the same orchestration, validation, and report paths as live mode.

## Artifacts

```text
<runDir>/<id>/
  run.json                  The settings used, phase, states, hashes and timings
  launch.json               The background worker's process
  events.jsonl              Phase, step and member transitions
  worker.log                Background console output
  report.html               Standalone comparison with token counts and wall time
  prompt.txt                The prompt as given (prompt runs)
  attachments/              Copies of the attached files
  step-1/
    prompt.txt              Exact panel prompt
    files/<host>-<model>/   Files the model made (prompt runs)
    <host>-<model>.check.jsonl
    answers/<host>-<model>.md       The answer, with saved paths in prompt runs
    answers/<host>-<model>.raw.md   The model's exact text (prompt runs)
    answers/<host>-<model>.json
    tally.json
    judge-prompt.txt
    judge.md
    judge.raw.md            The judge's text before saved paths (prompt runs)
    judge.json
    <host>-<model>.transcript.jsonl
```

`config` in `run.json` holds the settings the run used. `judge` is left out when the judge is off and for a smoke test alone. `effort` is about the panel: the default effort if a panel model ran at it, or else the one effort they all ran at; when they ran at several others it is left out. The judge has its own effort, in `judge` and in the step. In a script run `effort` is always the default, because a step can name more models. Each model's own effort is in `panel` and in the steps.

The answer JSON records the parsed value when valid, the member state, and the SHA-256 of the actual sent prompt. Provider transcripts and raw answers may contain your prompt or model output. Step logs include separate judge timings and token usage. The smoke step also writes `smoke.txt`.

## MCP

In trusted local stdio mode (`ach mcp`), `harness_workflow_run` accepts `prompt` or `script`, `models`, `modelSet`, `judge`, `files`, `attach`, `access`, `check`, `apiKeys`, `dryRun`, `config`, `runDir`, `mock`, `fixture`, `effort`, `wallMinutes`, `smokeDeny`, `smokeTool`, and `strictDeny`. It starts in the background and returns `{ id, runDir }`, with `warnings` when a saved setting is worth a look, or the plan when `dryRun` is true. `harness_workflow_status` and `harness_workflow_cancel` accept `id` and optional `config` and `runDir`. Use the same options with the CLI to reach the same artifact directory. HTTP and gateway profiles omit workflow tools because a script executes with the local user's permissions.

## Propose, attack, judge

[The example](../examples/propose-attack-judge.ts) asks whether a small team should review its checklist weekly or monthly. The Propose phase gathers a recommendation and rationale from each model. The Attack phase takes the first recommendation in the code tally and asks every member for one structured objection. Equal counts are resolved by the tally's canonical JSON ordering, so `"monthly"` precedes `"weekly"` on a tie. In the Judge phase a single model receives the question, every valid proposal, the tally, the chosen recommendation, and every valid objection. Read `step-3/judge.md` for the final recommendation and disagreements; its last section lists the code-tallied split per step with member names.

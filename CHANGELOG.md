# Changelog

Sections for 0.2.0 through 0.8.0 were backfilled from the GitHub release notes and commit history.

## [Unreleased]

## [0.54.3] - 2026-12-29

### Fixed

- `ach dash` stops reading the whole transcript history again every 30 seconds. It keeps the per-file index `ach web` has, in memory only, and a refresh reads just the transcripts that changed. (#356)
- `ach dash` no longer opens every run record twice a second. A redraw checks each record's file stamp and reads only the records that changed; the folder is listed again only when it changed. (#356)
- The live page of a run (`ach web`) reads only the new part of the transcript every half second, not the whole file. It gets each event once, as before, also when the last line is still being written, when the log is hash-chained, and when the file is replaced or cut short. (#356)

### Changed

Small differences you may notice:

- `ach dash` prints a parser or price warning when a transcript is read, so not again every 30 seconds for a file that has not changed. A file that gives only a warning and no usage is still tried, and warned about, on each refresh. The cost of a session spread over several files can differ in the last digits of the floating-point sum, which also shows in `ach web` for sessions merged in another order than before. (#356)
- `ach web` prices its transcripts again when the price override file changes while it runs. It used to keep the old prices until a restart. (#356)
- An event written just before a run ends always reaches the live page. It could be missed when the run record said "done" between the two reads. (#356)

## [0.54.2] - 2026-12-28

### Fixed

- A background `ach workflow` whose worker ended before it started the run is shown as failed, with the reason from its log, by `ach workflow status` and MCP `harness_workflow_status`. Both said `queued` forever. `ach workflow cancel` now says at once that such a run has stopped, instead of waiting 10 seconds. A worker that is only slow to start stays `queued`, and a run saved by an older version is never called dead. (#354)
- A reader that closes early, as in `ach workflow status <id> --json | head -1`, ends the command quietly. It printed a stack trace and exited 1, in every command that prints to a pipe. A command that has already finished keeps its own exit code. One that is still at work, such as `ach watch` or a foreground workflow, stops the way it does on SIGTERM: the workflow is saved as cancelled and exits 130, without a message. Any other write error, such as a full disk, is still reported, and now stops the child processes too. (#354)
- The settings saved in a workflow's `run.json` are the ones it used. With the judge off, `config.judge` is left out. `config.effort` no longer says `medium` when every panel model ran at another effort. Which model and effort a run uses has not changed. (#354)

### Changed

What a script that reads workflow runs may notice:

- A run whose worker never started it has `state: "error"`, `error` and `exitCode: 1` in `status --json`, where it had `queued`. A run that broke off midway keeps `state: "running"`. Both have the new field `live.failure`, and `ach workflow status` exits 1 for them, where it exited 0. A queued run now has `live` too.
- `config.judge` is missing in a run with the judge off and in a smoke test alone, and `config.effort` when the panel models of a prompt run used several efforts and none was the default. Runs saved by older versions open as before.
- A background run has one more file, `launch.json`.

## [0.54.1] - 2026-12-27

### Fixed

- `ach workflow --prompt --files` no longer marks a saved folder `(not saved)` in the answer when a file name or a number follows it in the sentence, as in "the files are in out and index.html is the start". A path to a file that was not saved, with a name that starts with a symbol such as `~` or `{id}`, is marked instead of becoming a saved path that doesn't exist. Saved names with `#` or `?`, code blocks with a list line in them, and links left behind by a tool are handled too. (#352)

## [0.54.0] - 2026-12-27

### Fixed

- `ach workflow` records the effort Claude really used, from Claude's own session file for that run. When that file can't be found for sure, the record and the report say `not reported`. Before, the effort was missing without a word. Another model that Claude used, such as a small one for web search, is listed apart, with its number of web searches when Claude gives it. (#350)
- A running `ach workflow` shows a sign of life. The log has one line a minute per running model with the time so far and when it last printed something, and `ach workflow status` shows the same. A silent model is called `quiet`. When the worker process is gone, `status` says `stopped`, and `cancel` says so at once; `status` used to say `running` forever. (#350)
- Answers of `ach workflow --prompt --files` point at the saved files, not at a work folder that is already deleted. A path to something that was not saved is marked `(not saved)`. The model's exact text is kept next to it as `<host>-<model>.raw.md`. (#350)
- The files of a prompt run are listed as the main result and the extras, in `run.json`, the output, `status`, the report and below the answer. All files are still kept, in the same place. When nothing tells which file is the main one, ach says so and lists them all. It also says when a model left no files, and which ones were not saved. (#350)

### Changed

- New fields only, in `run.json` and `ach workflow status --json`: `worker`, `lastActivityAt`, `answerFiles`, `observed.effortSource`, `observed.others`, and `collected.main`, `extras` and `mainFrom`. While a run is going, `status --json` and MCP `harness_workflow_status` add `live`. Runs saved by older versions open as before.
- In prompt runs, `answers/<host>-<model>.md` and `judge.md` are now the text with saved paths, and the answer has the list of saved files below it. A script that needs the exact text reads `.raw.md` or `value`. Script runs keep their `.md` files as they were.

## [0.53.0] - 2026-12-24

### Fixed

- Codex cache-write tokens are counted once. Codex's `input_tokens` already includes the tokens it wrote to the cache, and ach added them again, so a Codex run with cache writes showed too many input tokens and too high a computed cost. Live runs, session files, `ach audit` and the raw normalizer all subtract them now. Runs without cache writes keep their numbers, and so does every other CLI. `ach stats` also corrects usage lines ach recorded earlier, from the Codex counts kept beside them. A run record keeps its stored totals until `ach audit --fix`; `ach audit` reports the difference. (#347)
- A cost total says it is unknown when nothing in it has a price, instead of `0`, and says so when it covers only some of its parts. In JSON the total is `null`, or the known sum with `costPartial: true` and a count of what is missing (`unpricedRecords`, `unpricedRuns` or `unpricedAttempts`). In text it is `n/a (+2 unpriced)` or `$2.0000 (partial, +1 unpriced)`; `key=value` lines add `unpriced=1 costPartial=true`. A total that really is zero, or that has nothing in it, still says `0`. (#348)

### Changed

What a script that reads these totals now has to handle:

- `ach stats --json`: `costUsd` in `total`, `byAgent`, `byDay`, `byWeek`, `byMonth` and the `--by` rows can be `null` in the default cost mode, where it was `0`. A partial one has `costPartial: true`. `unpricedModels` also lists a model that is priced in only some records.
- `ach stats --json --blocks`, `--plan` and `pace`: `costUsd`, `spentUsd` and `usdPct` can be `null` or partial, and `pace.budget` can be `"unknown"`. A budget is called `ok` only when all of the spend is known.
- `ach stats --compare` and `--spark`: totals, deltas and unexplained days follow the same rule. Days with an unknown cost are `null` in `spark.values` and `·` in the line.
- `ach status --json` and `--write-state`: `schemaVersion` is now `2`. `today.costUsd`, `budget.remainingUsd` and `budget.usedFraction` can be `null`, and `budget.state` can be `"unknown"`. `--compact` prints `cost_today=n/a` and `budget_left=n/a` where it printed `$0.0000`, and adds `costPartial=true` after `unpriced`.
- `stats.csv` has a new last column, `costPartial`.
- `ach watch`: a session's line and its `--event-webhook` post give the known part of the cost, marked partial (`costPartial`, `unpricedRecords`), when only some of the new tokens have a price. They said `n/a` and `null` before.
- MCP `harness_stats`: `costUsd` can be `null` or partial.
- Repeat groups in `ach stats`: `totalCostUsd` is the known sum, with `costPartial` and `unpricedRuns`, when only some repeats have a price. It was left out before. The mean still needs a price for every run.
- `ach audit --json`: in `total`, `costUsd` can be `null` or partial on both sides, with `unpricedRuns`. A placeholder `0` is no longer added to the recorded side, and one run without a price no longer hides the recomputed total.
- Judge results: `costUsd` of an attempt and of the whole judge can be `null`, with `costPartial` and `unpricedAttempts`. A stored run record now keeps the judge's `costEstimate` too.
- `ach import --agent cursor --usage-export --json`: a partial `costUsd` has `costPartial` and `unpricedRecords`.
- ATIF export: `cost_usd` and `final_metrics.total_cost_usd` can be `null`, and `final_metrics.extra` holds `unpriced_usages` and `cost_partial`. A step whose usage is only partly priced has the same two fields in its own `metrics.extra`.
- `ach dash`: a credits-only run (Kiro) counts as a run without a dollar price in the footer, trend and title. It was left out without a word.
- The `ach stats` warning about unpriced models now reads `models with unpriced usage (tokens counted, missing from cost totals)`, because part of a listed model's usage can have a price.
- `GET /api/stats`: `costUsd` in the total, `byAgent` and `byModel` is `null` when no run has a price, where it was `0`, and has `costPartial: true` when only some do. `perRun.costUsd` no longer counts placeholder zeros.
- `GET /api/compare` and `leaderboard.json`: a desk run without a price now counts in `unpricedRuns`, so `avgCostUsd` and `medianCostUsd` are `null` where such a run used to count as $0.
- `ach report --json`: with `--registry`, `result.totalCost` is `null` for a run without a price, where it was `0`. A run whose messages do not all state a cost shows the run's own total, or none if a message can't be priced. It used to show only the stated part.
- Report tables and the compare page sort an unknown cost last in both directions, not as the cheapest. The report's cost chart draws no bar for it and says how many runs are left out.
- The dashboard's run filter and `GET /api/runs?minCost=&maxCost=` leave out every run without a price. A run that stored a placeholder `0` used to pass `maxCost`.
- `ach desk roster` and `ach desk costs`, their `--json`, `/api/desks` and `/api/desks/costs`: `treeCostUsd`, and the `costUsd` of a desk with several runs, are now the known sum when only some runs have a price, where they were `null`. The new keys `costPartial`, `unpricedRuns`, `treeCostPartial` and `treeUnpricedRuns` mark it, and the text adds `(partial, +1 unpriced)`.
- The desks page and the Ach Desk app: totals say how many runs have no price instead of counting them as $0, and a budget whose spend is unknown says so instead of showing 0% used.

## [0.52.0] - 2026-12-22

### Added

- `claude-haiku-5-5` is priced at Anthropic's list rates, with its 1M context window. It has two price steps. Prompts up to 100,000 tokens: input 0.10, output 0.50, cache read 0.01, 5m cache write 0.125, 1h cache write 0.20 USD per MTok. Longer prompts: 0.50, 2.50, 0.05, 0.625 and 1 for every token of that request.
- `gpt-5.6`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna` and `gpt-6-astra` use their higher price when a request's prompt is over 272,000 tokens, as OpenAI's price page says. Long requests were priced too low before.
- The price table can hold a second price step per model (`price_step_prompt_tokens` with the `*_above_<N>k_tokens` fields, in the bundled data or a local cost map). The step is chosen per request, by input plus cache reads plus cache writes.
- When a run reports only totals and they are over a model's limit, the step is unknown. ach then uses the cost the CLI stated, or else marks its own cost as an estimate (`≈`) and says why where it shows the cost: run and budget warnings, dash, stats, status, watch, desks, web, report, notifications, webhooks and exports. JSON gains `costEstimate` (the reason), `estimatedRecords`, `estimatedRuns` and `block.estimated`, present only when a cost is an estimate.

### Changed

- `stats.csv` has a new last column, `estimatedRecords`.
- `gpt-5.6` and `gpt-5.6-sol` are priced at OpenAI's current list rates: input 5, output 30, cache read 0.50, cache write 6.25 USD per MTok (they were 4, 20, 0.40 and 5, a promotion). Costs ach computes on read, such as `ach stats` over transcripts, use the new rates for older runs too.
- Text output shows `n/a` instead of `$0.0000` when no record in the row has a price. `ach status --compact` still prints `$0.0000`, with `unpriced=<n>` beside it, and gains a last key, `estimated=<n>`, present only when a cost is an estimate.
- A run whose tokens could not be priced shows no cost instead of `$0` in notifications, dash, `ach stats --compare` (its `unexplained` days too) and `ach audit`, and the `usage` webhook sends `costUsd: null`. `harness_stats` rows gain `unpricedRecords` when some records state no cost.
- A stated cost of 0 for used tokens no longer counts as a price on a two-step or removed-price model, in `ach stats`, `status`, `dash`, `report`, `audit`, `harness_stats`, the web run page, notifications and webhooks. Subscription logins state 0 for every run.

### Removed

- Prices of 18 old two-step models: `claude-4-sonnet-20250514`, `claude-sonnet-4-20250514`, `claude-sonnet-4-5` (and its two dated ids), `gemini-2.5-computer-use-preview-10-2025`, `gemini-3-pro-preview`, `gemini-3.1-pro-preview` (and `-customtools`), `gemini-pro-latest`, `gpt-5.4`, `gpt-5.4-pro`, `gpt-5.5` and `gpt-5.5-pro` (and their dated ids). A run on one shows no price and a warning that says why. A cost the CLI stated is still used, and a local cost map can still price them.

## [0.51.0] - 2026-12-21

### Added

- `claude-opus-5-6` and `claude-sonnet-5-6` are priced at Anthropic's list rates (input 4 and 2, output 20 and 10, cache read 0.20 and 0.10, 5m cache write 5 and 2.50, 1h cache write 8 and 4 USD per MTok), with their 1M context window. The 5.5 entries stay.

### Changed

- The built-in `ach workflow` panel and judge use Claude Opus 5.6 instead of Opus 5.5. A saved panel, set or judge keeps the model it names.
- `ach workflow models` lists Opus 5.6 and Sonnet 5.6 next to 5.5. A Claude name without a version, such as `opus` or `sonnet`, means the latest one; `"opus 5.5"` and the full 5.5 ids still work.

### Fixed

- `claude-sonnet-5-5` cache reads are priced at 0.10 USD per MTok, Anthropic's list rate (0.05x input). They were counted at 0.20, copied from `claude-sonnet-5`. Costs already written to a record stay as recorded.

## [0.50.0] - 2026-12-19

### Added

- `ach workflow --prompt <text>` or `--prompt-file <path>` sends one prompt to the full panel, or to `--models`, with no script (Fixes #342). Each model gets an empty folder of its own, the prompt byte for byte, and a tiny first check that skips a model that cannot answer. `--files` collects what each model made, `--attach` hands every model a picture or file, `--access` sets its permissions, and `--judge off` stops after the answers. Provider API keys are hidden from the hosts unless `--api-keys` is given.
- `--models` takes exact ids or a name that fits one model (`opus`, `"6.2 sol"`). A name that fits none or several stops the run with the candidates. `ach workflow models` lists the known ids.
- Every workflow setting can be saved from the command line: `ach config --set workflow.<key>`, named sets with `workflow.modelSets.<name>`, `--user` for every folder, `--show workflow` for values and sources, and `--check` for mistakes. `ach workflow --prompt ... --dry-run` prints the models, limits and the source of each value, and starts nothing.
- The workflow report shows the model each host really used, effort, collected files with picture previews, and the first check. Codex totals include its sub-agents.
- A host that reported the end of its turn but kept running until the time limit is `finished-then-idled` and its answer counts.
- `harness_workflow_run` takes the same options over MCP, with `dryRun`.

### Fixed

- A prompt that starts with a dash, such as a Markdown list, is no longer read as a flag by Claude Code and Gemini CLI.
- On macOS a workflow no longer crashes with `EPERM` when a host's processes are already dead at the time limit.

## [0.49.1] - 2026-12-19

### Fixed

- Kiro over ACP keeps the last streamed message whole on a slow host (Fixes #340). `launchKiroAcp` emitted the prompt result, which flushes the open text segment, before its update pump had normalized the updates the client queued ahead of the `session/prompt` response, so "Let me " + "look." came out as two messages. It now lets the pump settle first, the same fix 0.49.0 made in `launchAcp` (#329).

## [0.49.0] - 2026-12-19

### Added

- A host-agnostic ACP adapter in `src/adapters/acp/` (#329): `AcpClient` covers `initialize`, `session/new`, `session/load`, `session/resume`, `session/set_mode`, `session/set_config_option`, `session/prompt`, streamed updates, tool calls, permission requests and `session/cancel`, with a raw wire tap; `parseSessionUpdate` and a token tap read the UNSTABLE `token_usage` update, `usage_update` and prompt-result usage; `createAcpNormalizer` and `launchAcp(spec, {agent, command, args})` give any ACP host a `RunSpec` to `AgentHandle` path. Kiro's ACP client now extends `AcpClient`, with behavior unchanged. See `docs/ACP.md`.
- Gemini can run over the generic ACP client (#329), a per-host lane choice: `RunSpec.gemini.transport: 'acp'`, `ach run --agent gemini --gemini-transport acp`, or `gemini: {transport: 'acp'}` on `harness_run` / `harness_run_async`. It spawns `gemini --acp` (the 0.56.0 flag), sets approval through `session/set_mode` (default `yolo`, like headless), resumes through `session/load`, and reads tokens from the prompt result's `_meta.quota`. Headless stays the default. gemini 0.56.0 refuses yolo in a folder it does not trust, so `gemini.trustWorkspace` (`--gemini-trust-workspace`) passes `--skip-trust` on either lane; it is off by default. The `[MODE_UPDATE] <mode>` chunk gemini sends after a mode switch is dropped from the run text. Tests replay three real gemini-cli 0.56.0 recordings in `tests/fixtures/gemini/`.
- ACP usage records now carry the model the token tap names, so `launchAcp` runs price instead of showing model `unknown`, and a JSON-RPC error whose `data` is an object (`{details}`, as gemini sends) keeps that reason in the error message (#329).
- opencode can run over the generic ACP client (#329): `ach run --agent opencode --opencode-transport acp`, `RunSpec.opencode.transport: 'acp'` or `new OpenCodeAdapter({ transport: 'acp' })` runs `opencode acp` through `launchAcp`, with the model set by `session/set_config_option` and resume by `session/resume`. Headless `opencode run` stays the default. Checked against a real opencode 1.19.0 recording, which sends turn usage on the prompt result and no `token_usage`; parity notes and gaps are in `docs/ACP.md`.
- Copilot over ACP (#329): `ach run --agent copilot --copilot-transport acp` (RunSpec and MCP `copilot: { transport: 'acp' }`, config `copilotTransport`) runs `copilot --acp` through `launchAcp`; headless stays the default. Usage comes from Copilot's `session.usage_checkpoint` event through the same AIU pricing as headless (`extra.aiuSource: 'acp-checkpoint'`), plan and autopilot go over `session/set_mode`, permission requests are answered like headless, and resume uses `session/load`. Tested on a real copilot 1.0.94 recording. `launchAcp` gains an optional `decorate` hook. See `docs/ACP.md` "Copilot over ACP".

### Fixed

- Sandboxed headless gemini runs start again on gemini 0.56.0 (Fixes #330). The adapter passed `--blocked-tools` (`disallowedTools`) and `--mcp-config` (`mcpConfig`), which 0.56.0 rejects with "Unknown arguments" and exit 1. Tool blocking is now a per-run `--policy` TOML of deny rules (priority 999, above yolo's allow-all; `run_shell_command(<prefix>)` maps to `commandPrefix`), passed with `~/.gemini/policies` when that dir exists so the user's own rules still load. MCP servers go into a per-run system settings file named by `GEMINI_CLI_SYSTEM_SETTINGS_PATH`, built on top of any existing system settings file. Both files are 0600 and removed when the run ends. A string `mcpConfig` is now read by ach (relative to the run's cwd) and must hold an `mcpServers` object.

## [0.48.0] - 2026-12-13

### Fixed

- `ach web`'s `/grid` page scrolls with the wheel and trackpad again (Fixes #325). Each tile body had `overscroll-behavior: contain`, and tiles fill the viewport, so a wheel over any tile was swallowed and the page could only be moved with the scrollbar or keys. A tile now scrolls its own output while it has more to show, and at its edge (or with nothing to scroll) the wheel scrolls the page.

### Added

- `/grid` filters to one group of runs by URL, with a filter bar and a **clear filter** link (Fixes #326): `?experiment=<label>`, `?suite=<name>` (the `suite/<name>` experiment from `ach trial suite`), `?run=<runId>,...` (run or session ids), plus every existing `/api/runs` filter. The filtered list is fetched from `/api/runs`, so runs older than the recent window still show, and each live update refetches it, so the filter holds while runs start and finish. `/api/runs` gains the `run`, `experiment` and `suite` filter params. `ach run --experiment/--variant` (and every trial runner) now writes those labels on the run's first registry record, not only after it settles, so a run shows up under `?experiment=` while it is still running.

## [0.47.1] - 2026-12-08

### Fixed

- Restricted Antigravity workflows on macOS reuse the existing login keychain when the legacy OAuth token file is absent. MCP tool restrictions still apply. (#323)

## [0.47.0] - 2026-12-08

### Changed

- The default `ach workflow` full suite runs Claude Code Fable 5.2 and Opus 5.5 at medium effort, Antigravity Gemini 4 Neon, Hydrogen, and Carbon at high effort, and Codex GPT-6.2 Astra and Sol at medium effort. Workflow and step overrides still apply. (#321)

## [0.46.0] - 2026-12-01

### Fixed

- `ach bakeoff` token measure: only the claude, codex and agy builders got a measured `tokens` total; every other builder had `recordTokens` only (Fixes #313). The measure now covers every builder in the registry: opencode from `opencode.db` (the run's root session by its `ses_` id plus child task sessions, reasoning folded into output; an ambiguous cwd and time window falls back to the raw log with a note instead of summing another run), gemini from its own per-model result stats in ach's raw log (every model including the CLI's routing and compression calls, anchored on `total_tokens`; a killed run falls back to the chat log), copilot from this run's `session.shutdown` metrics, prime from the root session plus `session-artifacts` children, and cursor, null and agents.d descriptors from ach's raw log. `TokenMeasure` gains `source` (`host` or `ach-raw`) and `notes`.
- kiro, kiro-ide and `metering: "none"` descriptors report no token counts at all: the attempt now records `tokensUnavailable` (reason, plus kiro's credits) instead of a zero, and the comparison page shows "n/a (no token data)". Partly measured cells are marked partial, each cell's hover shows the source and notes, and no-token attempts no longer trip the effort badge. `docs/BAKEOFF.md` has the per-builder source table.
- claude run records over-counted tokens and cost on runs with more than one `result` line (Fixes #315). When the model starts background tasks (sub-agents with `run_in_background`, background Bash), `claude -p` runs one extra turn per task notification and ends each turn with its own `result` line. Every one of those lines carries the process-cumulative `modelUsage` and `total_cost_usd`, not that turn's usage, and ach added them all up. The adapter now counts only what each line's snapshot grew by over the previous one in the same session; a snapshot that went down is a counter reset and counts in full, and a line with no growth adds nothing.
  - Which numbers were wrong: claude runs recorded by every ach version up to and including 0.45.1 (the result-line summing dates from 0.2.0; 0.11.0 only dropped byte-identical repeats, #14), and only runs whose claude process printed two or more result lines, which in practice means `claude -p` runs where the model started background tasks. Runs made with `--claude-no-background-tasks` print one result line and were correct, as were all other one-result runs, the common case. Every run kind that drives the claude adapter was affected the same way: `ach run`, `ach trial` and `ach bakeoff` cells, `ach judge`, and the MCP `harness_run` / `harness_run_async` tools. The run's token totals, per-model `byModel` tokens and cost were each N times too large for N result lines; the CLIs seen (2.1.330, 2.1.334) print every result line at the end with the final snapshot, so the error is exactly N x.
  - Re-measured on the maintainer's machine: of 525 local claude raw logs (249 in `~/.agentic-coding-harness`, 276 in 91 scratch ach homes left by tests), one run had repeated result lines, five of them: recorded 34,433,680 tokens, correct 6,886,736 (the transcript measure), over by 27,546,944 tokens (5x). The other 524 are unchanged. Twelve older claude records have no raw log left and could not be re-checked. Records and raw logs already on disk are not rewritten, and the raw log stores the five usage events as recorded, so `ach audit` agrees with the over-counted record; divide an affected run's totals by its number of result lines.
  - 1h cache writes: CLI 2.1.334 reports them per model in `modelUsage`, cumulative like the rest, and ach now uses that sum. Older CLIs only report them per turn in each line's `usage`, so on a multi-result run ach keeps the first line's split and the later lines' 1h writes are not counted. This changes only how cache writes are priced when the CLI reports no cost; token totals are exact either way.
- gemini run records under-counted tokens (Fixes #314). gemini's `result.stats` never reports thoughts tokens, and its top-level `input`/`cached` slices leave out the uncached input of models that put it in `input_tokens` (seen as `input_tokens` smaller than `cached`, with `input: 0`), so the run's totals missed both. When `stats.models` is present, each model is now anchored on its own `total_tokens`: output and cache read as reported, uncached input clamped to what is left, and the remainder is thoughts, counted inside output (`reasoningTokens` carries it too). The usage event sums every model, keeps the stats verbatim in `raw`, and carries the per-model split in `extra.perModel`. Without a per-model breakdown, an explicit `stats.thoughts` is now counted inside output (before, it was only in `reasoningTokens`). `ach audit`'s gemini slice uses the same anchoring, so it no longer agrees with the old numbers.
  - Which numbers were wrong: gemini runs recorded by every ach version up to and including 0.45.1 whose result line had any thoughts tokens or a model with `input_tokens` below `cached`, which in practice is nearly every gemini CLI run that called a model (the CLI's routing and compression calls on other models often make up most of the spend). Every run kind that drives the gemini adapter was affected the same way: `ach run`, `ach trial` and `ach bakeoff` cells, `ach judge`, and the MCP `harness_run` / `harness_run_async` tools. Runs through `agy` (Antigravity) use a different adapter and are not affected.
  - Re-measured on the maintainer's machine, read-only: of 17 local gemini run records, 13 change, and each now equals the sum of its models' `total_tokens`; the largest went from 14,922,509 to 18,610,035 tokens. The other 4 had no usage line (killed runs) or reported 0. Records already on disk are not rewritten; the raw log keeps the stats verbatim, so a record can be recomputed by summing `usage.extra.raw.models[*].total_tokens` for the run.

## [0.45.1] - 2026-12-01

### Fixed

- `ach bakeoff` token measure: cells and judges run on the `agy` (Antigravity) builder got only `recordTokens`, no `tokens` measure, so token comparisons across builders had no agy `tokens.total` and every agy cell showed as unmeasured (Fixes #302). agy keeps no plain-text transcript, so the measure now sums the run's canonical `usage` events from ach's own raw log, per model, by the same rule as the run's recorded totals (lines of a resumed run in the same session file are skipped; thinking tokens stay inside output). agy reports no effort, so `effortSeen` stays empty for agy cells.

## [0.45.0] - 2026-12-01

### Fixed

- agy preflight (Fixes #301). `ach preflight --agent agy [--model M] [--home DIR]` and the new `harness_agy_preflight` MCP tool check, without sending a prompt: the `agy` binary, on macOS that the run HOME can reach the login keychain (`<HOME>/Library/Keychains`, where agy's Google sign-in lives), the sign-in under that HOME (`agy models` lists models), and whether `--model` is listed (an unlisted id is `unproven`: agy accepts some ids it does not list). Each failed check carries a fix hint. `ach bakeoff` runs it once before any agy builder cell or agy judge starts, against a probe HOME seeded like a cell's, and stops with the failed checks instead of every agy cell failing late inside its run.

## [0.44.3] - 2026-12-01

### Fixed

- `ach bakeoff` no longer reports another session's edits to a watched global dir (such as `~/.claude/skills`) as per-cell `unrelated` noise (Fixes #304). A cell under the `seatbelt` write policy cannot write outside its cell dir and `<outDir>/cache`, so a non-marker change that lands outside them came from another process: it now goes to `contamination.outsideCell`, with a log line and one collapsed line for the whole run on the page, and no cell warning. The leak check is unchanged: a marker or traceWord path stays in `globalNew` and contaminates the cell whoever wrote it, and `home` / `off` cells keep the old `unrelated` behavior. Resume re-classification includes `outsideCell`, so a marker added later still flips those lines.

## [0.44.2] - 2026-12-01

### Fixed

- `ach bakeoff` agy cells no longer report expected blocked writes as sandbox violations (Fixes #303). The keychain library's `login.keychain-db.sb-*` shadow file, written through the cell HOME's read-only `Library/Keychains` link, is still denied but quietly (a `no-log` rule on the real keychains dir, every other write out of the cell stays logged), and every cell shim now exports `AGY_CLI_DISABLE_AUTO_UPDATE=true` (agy honours only the literal `true`), so agy never probes or rewrites its install dir (`~/.local/bin/.update_test*`) from inside a cell. The keychain link itself was already made by ach since #296.

## [0.44.1] - 2026-12-01

### Fixed

- `ach bakeoff` token measure: a confined codex run (a #296 builder cell or a #298 judge) had its `tokens.visibleNames` listed from the operator's real `~/.agents/skills` and `~/.codex/prompts`, not from the HOME it ran under (Fixes #298). The run itself never saw them; the record said it did, and the foreign-marker check for codex cells read the operator's dirs. The measure now lists from the cell or judge HOME.

## [0.44.0] - 2026-12-01

### Fixed

- `ach bakeoff` blind-review judges now run in the same cell sandbox as the builders (Fixes #298). Before, every judge got the real HOME: it saw your global skills, commands and `CLAUDE.md` (so a review depended on whose machine ran it), and it could write `~/.claude`, `~/.codex`, `~/.agents`, `~/.config` and `~` unchecked. Each judge attempt now gets a throwaway HOME / XDG / TMPDIR / CODEX_HOME at `blind/judge-<letter>/` with only its read-only login, starts through the agent CLI shim under the deny-by-default Seatbelt write policy (writable: its own dir and its work dir), and fails closed if it bypassed the shim. Denials and what its HOME caught are recorded in `results.json` `review.judges[].sandbox` and logged. The cell shim now also drops `CLAUDE_CONFIG_DIR`, which pointed a confined claude back at the real config.

## [0.43.0] - 2026-12-01

### Fixed

- `ach bakeoff` confines every cell to its own dir (Fixes #296). A method installer, or a method CLI a builder called, could write the real `~/.claude`, `~/.codex`, `~/.agents` and `~/.kittify`: builders got the real HOME, and a per-cell HOME never stopped absolute paths, symlinks or the passwd-database home. On macOS every setup, init, builder, versionCmd, harness git step and scoring command now runs under `sandbox-exec` with a deny-by-default write policy (only the cell dir and `<outDir>/cache` are writable; `.git/hooks`, the policy and the shims are not). Builders start through per-cell agent CLI shims and get a cell HOME with read-only logins (claude via `CLAUDE_CODE_OAUTH_TOKEN`, codex via an `auth.json` copy with the refresh token blanked and deleted afterwards). A cell whose builder bypassed its shim fails closed. Blocked writes are recorded in `cell.json` `sandbox.violations` (best effort: the kernel does not report every writer), and global agent dirs an installer created in the cell HOME in `sandbox.caught`. New plan key `sandbox`: `auto` (default), `seatbelt`, `home` (per-cell HOME/XDG/TMPDIR only; the default off macOS) or `off`. See docs/BAKEOFF.md, Cell sandbox.

## [0.42.3] - 2026-12-01

### Fixed

- `KiroAcpClient.close()` no longer hangs when kiro-cli leaves a process holding its stdio (Fixes #294). kiro-cli now runs in its own process group, `close()` sends SIGTERM and then SIGKILL to the whole group, and after the SIGKILL a bounded drain settles `close()` even if a process outside the group still holds the pipes.
- Ctrl-C, a hangup or a group SIGTERM no longer orphans the agent when the host is not `ach run` (`ach workflow`, `ach bakeoff`, the MCP server, a script using the library). This was a regression in 0.42.2 (Fixes #294). The terminal signals only its foreground group, which no longer includes the agent. The host now forwards SIGINT, SIGTERM and SIGHUP to every live agent group, then dies of the signal as before unless it handles the signal itself.

## [0.42.2] - 2026-12-01

### Fixed

- A run whose agent CLI forks a worker that shares its stdio no longer outlives `--wall-ms` (Fixes #292). gemini-cli's launcher ignores SIGTERM and relaunches itself with inherited stdio, so killing only the launcher left the worker holding ach's pipes: the run never settled, printed no RunResult and left its record at "running". Every `runJsonlCli` adapter (gemini, agy, codex, kiro, ...) and the claude adapter now start the agent in its own process group and signal the group (SIGTERM, then SIGKILL after the grace); after the SIGKILL a bounded drain stops reading any stdio still held open, so the run always ends.
- `ach run` now aborts its run on SIGTERM, SIGINT or SIGHUP (the agent's process group no longer receives the terminal's signal), still prints the RunResult and finalizes the record as aborted. Under `--repeat` the signal is re-raised once the in-flight children settle, so an interrupted repeat stops as before.

## [0.42.1] - 2026-11-29

### Fixed

- `ach workflow`: a JSON Schema answer with a sentence before or after its Markdown code fence is no longer marked invalid (Fixes #286). The parser tries the whole reply, then each fenced block in order, and takes the first one that parses and validates.
- `ach workflow`: a standalone `judge()` step now sends the judge every earlier `agent()` step's valid answers and code tally, instead of its own empty panel (Fixes #287).

## [0.42.0] - 2026-11-29

### Added

- `ach bakeoff <plan.json>` compares SDLC methods across agent builders (Fixes #281). It runs methods x builders x runs against one frozen contract, each cell in a fresh clone at a pinned SHA with refs past the base removed, and scores every build black-box with a hidden acceptance suite plus an optional live smoke, shown in its own column. A judge blind-reviews one diff per call with method traces redacted, and a finding counts only when its quote is found at the cited line. Method plugins (`init`, `preamble`, `markers`, `traceGlobs`, `traceWords`) install under an isolated per-cell HOME. The page is self-contained HTML with the grid and spread per cell, ranking, per-run results, verified defects, an acceptance checks matrix, tool versions, and tokens and wall time per cell (tokens only, never currency). See docs/BAKEOFF.md.
- Tokens and effort are read from transcripts for claude and codex builders; a cell whose transcript shows another effort is flagged. Advisor tokens are split out (`advisor`, `excludingAdvisor`) with their own page columns.
- Leak guard: watched global dirs are diffed per cell. A change counts as contamination only when a path segment matches a method marker or trace word; other changes become a warning. `watch.ignore` (default `~/.claude/skills/synced/**`) and `watch.strict` tune it. Contaminated cells are still scored but kept out of the grid and ranking.
- Re-running the same command resumes: finished cells are skipped, re-classified and re-scored on the checkout as built, without a rebuild. Work left on a side branch is noted on the page.
- `parallelBy: "agent"` runs one lane per builder agent, and `maxTokens` stops new launches once spend reaches the cap (exit 1, spent vs cap on the page).

## [0.41.0] - 2026-11-29

### Added

- `ach workflow <script>` runs a scripted workflow across a multi-frontier model panel (Fixes #279). Scripts use `phase`, `agent`, `parallel` and `pipeline`. The default panel is codex `gpt-6.2-astra` and `gpt-6.2-sol`, claude `claude-opus-5-5` and `claude-fable-5-2`, agy `gemini-4-neon` and `gemini-4-carbon`, each at `medium`; `workflow.panel` replaces it and a step can override it. Answers are validated against a JSON schema or a vote list and tallied in code (`tally.json`), and a judge model (default `claude-opus-5-5`) writes `judge.md`, with the code tally's disagreements on choice fields appended. Each run writes `run.json`, per-step prompts, raw and parsed answers, and a self-contained `report.html`. `--background` returns a run id; status and cancel work from the CLI and over MCP (`harness_workflow_run`, `harness_workflow_status`, `harness_workflow_cancel`). New config keys: `workflow.panel`, `workflow.judge`, `workflow.wallMinutes`, `workflow.effort`, `workflow.runDir`, `workflow.mock`. See docs/WORKFLOW.md.
- Per-step deny lists, enforced natively per host: claude gets an empty strict MCP config plus `disallowedTools`; codex switches off every server in its `config.toml` with `-c mcp_servers.<name>.enabled=false`; agy runs in an isolated HOME with only its sign-in token linked. An entry a host cannot enforce fails that member before launch as `blocked`.
- `ach workflow --smoke-deny [--smoke-tool <name>]` asks every member to call a denied tool and passes a member only on evidence from its own transcript. The repo has two examples, `examples/smoke.ts` and `examples/propose-attack-judge.ts`.
- `--mock` and `--fixture` run a workflow on scripted fake hosts, with no CLI binaries or sign-in.
- Exit codes: 3 no valid answers, 4 judge failed, 5 smoke failed (2 stays usage, 1 other failures).

## [0.40.0] - 2026-11-28

### Added

- LLM judge (#50): `ach judge <run-id> --rubric rubric.md` and `ach run --judge rubric.md` grade a run against a markdown rubric. Each criterion is scored in [0,1] with partial credit, and the record gets a weighted `judge.score`. A malformed reply is retried up to `--judge-retries`, then recorded as status `error`, never a guessed number. The judge is its own metered run (`judgeRunId`). `outcome` blends the judge and checker scores with `--weight`, and `--threshold` sets pass/fail. **A failed checker always fails the run**: when `--verify` fails, `outcome.pass` is false with `failedBy: "verify"`, whatever the judge or blended score says, and the exit code is 1. The blend and threshold decide only among runs whose checker passed or that have none. See docs/JUDGE.md.
- New mask sink `judge`, built-in default `all`: the transcript sent to the judge leaves the machine, like otel, langfuse and webhook. Opt out with `ach config --set mask.judge none` or `ach judge --mask none`.

### Changed

- Bun is the primary dev and test runtime (#272). `npm test` / `bun run test` run `bun test --parallel`, and `npm run test:node` runs the same file list under node:test. Node stays fully supported: the npm package's bin is still `#!/usr/bin/env node`, and npx and MCP configs that start `ach` with Node work without Bun installed.
- Release binaries are compiled with Bun 1.4.3 (was 1.3.14, #275). CI runs the full suite on Bun 1.4.3 and on the latest Bun (ubuntu and macOS), next to the unchanged Node 22/24/26 matrix (ubuntu and macOS). The Bun legs run in parallel with the Node ones, each well under the 40-minute job timeout (the whole CI run took 24 minutes: under 10 per Bun job, up to 23 per Node job). On macOS the Bun legs retry a test twice, because `bun test --parallel` there sometimes never delivers a child process's exit (oven-sh/bun#49704, fixed in Bun 1.4.6-canary). A real failure still fails all three attempts, and the retry goes once a Bun release has the fix.
- The test suites run in a throwaway HOME (`scripts/test-sandbox.mjs`, #274). A guard refuses any run outside that sandbox, so tests no longer write the real `~/.config/agentic-coding-harness` or leave empty `claude-runs` dirs in the real state dir.

### Fixed

- `--offline` now refuses DNS queries in every import form under Bun and in the standalone binary (#273): named, namespace and `dns/promises` imports, `Resolver` instances, and `Bun.dns`. Wrapped calls keep their receiver, so loopback Resolver queries still work. A test also checks that the shipped bundle reaches `node:net`/`tls`/`http(s)` only through each module's default export, since that is the only form the guard can see under Bun.
- `ach report` shows trial-dir stamps as written (local wall time) instead of labelling them UTC.
- Under Bun, a `$HOME` change at runtime is honored for the default state and config dirs (#272).

## [0.39.0] - 2026-11-27

### Added

- `ach trial new <name> [--with-tests]` scaffolds a task directory under `./tasks` (or `--tasks-dir`): `task.md`, `task.json` and a `verify.sh` that fails until you write the check; `--with-tests` adds a failing example test and a verifier that runs every `tests/*.sh`. An existing name is refused and left untouched, and the new task is validated and its verifier run once in expect-fail mode. `loadTaskDir` now reads `task.json` as well as `meta.json` (both at once is a usage error). See docs/TRIALS.md. Fixes #88.
- `ach report` opens with a league table (one row per experiment and variant: runs, success rate, mean and median cost, tokens, wall time, folded run ids with their seal verdict), also written as a versioned `leaderboard.json` next to the HTML and passed through the same export mask and privacy gate. `ach report --registry [--limit N]` builds the run set from the registry with no trial paths. Regenerating the same data is byte-identical: the footer says "data as of" instead of a wall-clock "generated at". See docs/LEADERBOARD.md. Fixes #90.
- Chat-style transcript view on the run page: a feed | transcript toggle (`?view=transcript`) groups each user turn with its replies, reasoning, tool calls (collapsed rows with duration and status that expand to arguments and result) and errors, live over the same socket. Content capture tiers render as "not captured", never the raw `[STRIPPED]` marker. Fixes #93.
- Prompt-cache TTL panel in `ach stats` (text and `--json`, overall and per session) and the web run view, with every TTL tagged by honesty tier: `est` (the 5m default), `reported` (from the provider, including the Anthropic 5m/1h write split) or `measured` (the longest observed write-to-read gap on a matching prefix, a lower bound). n/a with no cache tokens. Display only; cost math is unchanged. See docs/CACHE-TTL.md. Fixes #83.
- `ach context <runId> [--json]` breaks the latest model call's context window into prompt, assistant text, reasoning, tool calls, tool results (per tool) and the unattributed remainder, offline from the stored events. Components the adapter or capture tier did not record read n/a, never 0; estimates that overshoot the measured total are judged against a 10% tolerance. The /trio metrics pane gets a matching context composition card. See docs/CONTEXT.md. Fixes #87.
- Versioned task packs: an `ach-pack.json` names a semver-versioned task list with a sha256 hash per task and per pack. `ach pack lock|add|list|show` lock, publish to the local registry (versions coexist), list and inspect packs. `ach trial --pack <path|name@version>` checks every hash before anything launches; drift fails unless `--allow-drift`. Each run records its pack name, version and hash, and the HTML report cites `name@version` with the hash. See docs/TASK-PACKS.md. Fixes #91.

### Changed

- `ach trial --pack name@version` with a bare `name@version` always resolves from the local pack registry. This departs from #91's text, which asked for a folder of that name to win first: a bare spec now never reads a folder. To run a pack from a folder, spell it as a path: `--pack ./name@1.0.0` reads the folder `./name` and requires its manifest to say version 1.0.0, and `--pack ./packs/name` reads that folder at whatever version it holds.

## [0.38.0] - 2026-11-27

### Added

- Event webhook: `ach run --event-webhook <url>` (or env `AGENTIC_CODING_HARNESS_EVENT_WEBHOOK`) POSTs start, exit, budget and periodic usage events as JSON in a versioned envelope `{schemaVersion, runId, type, timestamp, payload}`. `--webhook-events` filters the types (the default never posts per token), and `ach watch --event-webhook` posts each live usage delta. Delivery is queued off the event stream with 4 attempts (250/500/1000ms backoff); the end-of-run flush waits at most 5s, and a webhook failure never changes the exit status or RunResult. With `AGENTIC_CODING_HARNESS_EVENT_WEBHOOK_SECRET` set, every POST carries `X-Ach-Signature-256: sha256=<HMAC>`. See docs/EVENT-WEBHOOK.md. Fixes #64.
- Alert rules: an `alerts` key in the config file holds `error_rate` rules (N of the last M runs failed, or K in a row) and `idle` rules (an in-flight run records no event for X seconds), each with webhook and desktop destinations and a per-rule cooldown. `ach watch` evaluates them on every poll; `ach alerts` validates them, `--dry-run` replays them over the registry history without sending anything, and `--once` evaluates them now for cron use. Webhook alerts reuse the event-webhook delivery as envelope type `alert`. Runs now record `lastEventAt`. See docs/ALERTS.md. Fixes #74.

### Changed

- Webhook payloads (event and alert webhooks) are an outbound mask sink, `webhook`, and mask secrets by default like otel and langfuse. Opt out with `ach config --set mask.webhook none`, or `--mask none` for one run.

## [0.37.0] - 2026-11-26

### Changed

- **Smaller npm package (#249).** The dashboard pages and `vendor/xterm` files are no longer copied next to `dist/cli/ach.js`. The bundle already embeds them as text imports, and the web server serves the embedded copy, so each one used to ship twice (1.03 MB). `dist/cli/ach.js` and `dist/index.js` are now minified (4.15 MB to 2.89 MB, and 1.46 MB to 0.88 MB). The packed tarball drops from 1.52 MB to 1.05 MB, and the installed package from 6.9 MB to 4.2 MB. Bins, exports and served pages are unchanged.
- The bare-import guard in `tests/package-deps.test.ts` matches minified imports and checks that both bundles are minified.

## [0.36.0] - 2026-11-26

### Added

- Secret masking before export: `--mask none|preview|all` (with `--mask-style`, `--mask-entropy`, `--mask-pattern`) on `ach emit` (atif, otel, langfuse, sft), `ach report`, the trial-suite report and the MCP `harness_emit` / `harness_report` tools. Detectors cover API keys and tokens, private keys, connection-string credentials, credential assignments, secret-named JSON fields, emails and home paths, plus an opt-in high-entropy detector. `preview` lists findings and writes or sends nothing. `ach scrub <file|dir>... --mask preview|all` lists findings in already exported files or writes `.masked` copies, leaving the originals untouched. Config: a top-level `mask` key, env `AGENTIC_CODING_HARNESS_MASK`. Local outputs default to `none` and are unchanged unless you ask; outbound otel and langfuse default to `all` (see Changed). See docs/MASKING.md. Fixes #71.
- Privacy modes for shared output: `--privacy off|redact|anon` on `ach report` (HTML and the new `--json`), `ach emit` and the MCP report and emit tools. `redact` shortens paths to basenames and collapses `$HOME` to `~`; `anon` also drops prompt and message text and turns run and session ids into stable `anon-<12 hex>` hashes. Numbers are never touched, and a non-off mode is stamped into every output. `off` is the default and stays byte-identical. Fixes #46.
- `ach export --out <dir>`: a full data dump of runs, raw events, archived transcripts, `stats.json`, `stats.csv` and a `manifest.json` with a sha256 per file, record counts and the ach version. Re-runs skip identical files, and `--mask` applies the masking policy (default raw). See docs/EXPORT.md. Fixes #96.
- Content-capture tiers: `--capture-mode full|metadata|off` on `ach run` and `ach trial`, env `ACH_CAPTURE_MODE`, `run.captureMode`, or `contentCapture { default, agents }` in the config file, where a per-agent entry beats the global tier. `metadata` keeps event types, ids, timings, models, tool names, tokens and costs and strips every other string at record time; `off` keeps the run lifecycle and the stripped token lines so `ach stats` and `ach audit` totals match across tiers. `full` stays the default. See docs/CAPTURE.md. Fixes #72.
- Export enrichers: repeatable `--attr key=value` and `--attr-env key=ENVVAR` on `ach emit` (or the config file's `emit` section) stamp custom attributes on every OTel and Langfuse span and the OTLP resource, and in ATIF `extra.attributes`. `--enricher <path>` loads a JS module for per-span attributes; it is CLI and config only and is never accepted over MCP. Enrichers fail open with one warning. Fixes #95.
- W3C trace context: a run joins an incoming `TRACEPARENT` (or starts a trace), records `trace` on its RunRecord and RunResult, and hands its agent child and `--verify` checker a `TRACEPARENT` naming the run's span. `ach emit` otel and langfuse exports adopt those ids; inputs without `trace` export the same ids as before. The run summary and `ach web` show the traceparent. See docs/TRACE-CONTEXT.md. Fixes #73.

### Changed

- Outbound exports now mask secrets by default: `ach emit` otel and langfuse output (files, stdout and the Langfuse POST) and the MCP `harness_emit` tool resolve to `--mask all` when nothing else is set, and print a one-line mask note on stderr. Local outputs (atif, sft, report, scrub, export) keep the `none` default and stay byte-identical. A global `mask.mode`, `mask.<sink>`, the env var and `--mask` still win. To opt out: `ach config --set mask.otel none` and `ach config --set mask.langfuse none`. Privacy (`--privacy`) stays `off`. Refs #71.


## [0.35.0] - 2026-11-26

### Added

- `ach update --check [--json] [--offline]` asks the GitHub release feed whether a newer version exists and prints `up to date` or `new version X available: <url>`. It never downloads or changes anything; it only writes `<state>/update-check.json`. An automatic once-per-24h stderr line is available behind `AGENTIC_CODING_HARNESS_UPDATE_CHECK=1` and is off by default, so ach makes no network call unless asked. See docs/UPDATE-CHECK.md. Fixes #98.
- `ach stats --compare prev` compares the selected window with the same-length window right before it, and `--compare prev:<dur>` shifts it back by `<dur>`. Windows are calendar-exact in `--tz` (Sep 1-7 vs Aug 25-31). The text output adds tokens, cost and runs with delta and signed percent; `--json` adds a top-level `compare` object only when asked. A zero base shows `n/a` / `null`, and days whose transcripts were pruned are listed as unexplained. Fixes #42.
- `ach stats` and `ach watch` read several data dirs at once: a repeatable `--state-dir` on stats, and repeatable `--dir` / `--transcript-dir` on both. Duplicates merge by run id, usage file path and session id; identical copies collapse, and a conflicting copy prints one warning naming every path and keeps the newest. `--rewrite <from>=<to>` maps paths in the output (`/mnt/c=C:` turns `/mnt/c/Users/x/proj` into `C:\Users\x\proj`). With one dir and no rule the output is unchanged. `ach watch --dir A --dir B` tails both in one stream. See docs/MULTI-DIR.md. Fixes #99.
- `--effort low|medium|high|xhigh|max` on `ach run`, `ach trial`, plan files and the MCP `harness_run` / `harness_run_async` tools, mapped to each agent's own setting (claude, agy and kiro `--effort`, codex `model_reasoning_effort`, copilot `--reasoning-effort`, opencode `--variant`, cursor's model slug). Agents without one still run and record `applied: false` with a warning. Every such run records `effort {requested, applied, mechanism}`. `--kiro-effort` keeps working. See docs/EFFORT.md. Fixes #54.
- Agent profiles: named sets of run flags under `profiles.<name>` in the config file, picked with `ach run --profile <name>` (precedence: flag, env, profile, run section, default). A profile can also set env vars on the agent process only. `ach profiles list [--json]` shows each expansion, `ach config --set profiles.<name>.<key>` edits them and rejects bad adapter combinations at save time, and the run record keeps enough to re-run without the profile (never env values). Profiles carry `--effort` too. Fixes #77.
- `ach init`, a first-run setup: it finds agent CLIs on PATH, runs the doctor checks for the one you pick and writes `run.agent`, `run.model`, `run.budgetUsd` and `run.maxTurns` to the user config file (`--project` writes `./.ach/config.json`). Flags: `--agent --model --budget-usd --max-turns --yes --dry-run --show --project`. A terminal gets a short wizard; piped input never prompts. A missing agent binary refuses to write and prints the install hint. Fixes #80.

## [0.34.0] - 2026-11-26

### Added

- `ach stats --spark cost|tokens` appends a 14-day trend bar to the totals line (`spark(cost,14d)=▁▂▃▅█`). The bar ends at the window's last day (today unless `--until`), so quiet recent days show as low bars, and `--cost-mode` applies to the cost series. `--json` adds a top-level `spark: {metric, days, values}` only when `--spark` is given. `ach dash --spark` adds a `cost trend:` line under the footer, built from the visible runs' cost per UTC day over the days they span (at most 30). Both are off by default. `--no-spark`, `TERM=dumb`/`linux`, or a non-UTF locale print plain `min=.. max=..` text instead of block characters, and all-zero or single-day inputs render a flat bar. No new dependency. Fixes #85.

## [0.33.0] - 2026-11-26

### Changed

- Smaller install (#236). `dist/cli/ach.js` and `dist/index.js` already bundle OpenTelemetry, zod, ws and yaml, so those seven packages move from `dependencies` to `devDependencies` and an install no longer downloads them a second time. `bun-pty` stays: the bundles load it lazily for PTY features under Bun. A scratch `npm install` drops from 27 packages and about 62 MB to 2 packages and about 11 MB. `tests/package-deps.test.ts` rebuilds both bundles and fails if one imports a package that is not a runtime dependency.

### Removed

- `dist/bun/ach.js`, the second full `--target bun` build of the CLI (about 4.1 MB), is no longer built or shipped (#236). Nothing used it: `bin` and the Homebrew formula run `dist/cli/ach.js`, which also runs under Bun (`bun dist/cli/ach.js`).

## [0.32.1] - 2026-11-22

### Fixed

- opencode adapter: `--extra-arg` / `--extra-args` (and `extraArgs` in the library and MCP `harness_run`) now reach `opencode run`. They were silently dropped: `buildRunArgs` never appended them and `launch()` never passed them on, so flags like `--agent <name>` never took effect. The `opencode serve` path, which spawns no child, now says the extra args were not applied instead of dropping them silently. A cross-adapter test proves every other CLI adapter (claude, codex, gemini, agy, prime, copilot, cursor, kiro) already forwarded them.
- opencode adapter: tool calls now become ach tool events. `opencode run --format json` reports each call as a `tool_use` line, which the parser skipped, so a run showed no `tool_call` / `tool_result` at all. Each finished call now yields a `tool_call` (name, call id, input, title) and a `tool_result` (output, or the error text with `isError: true`), stamped with opencode's own `state.time` start and end, so per-tool latency is real. The same mapping covers the 1.x `opencode serve` path.

## [0.32.0] - 2026-11-20

### Added

- New agent `agy`, the Antigravity CLI: `ach run --agent agy` drives `agy -p --output-format stream-json`, with tool calls, per-call usage (uncached input, cache reads, output including thinking), time to first token per model call, `--resume` via `agy --conversation`, and `--permission-mode` mapped to `--dangerously-skip-permissions` / `--mode` (other sandbox fields are dropped with a warning). `ach stats`, `ach watch` and `ach archive` read agy's conversation logs under `~/.gemini/antigravity-cli/brain`, and a run's own conversation is counted once. `ach doctor`, the context meter, ancestor instruction files (`AGENTS.md`, `GEMINI.md` up to the git root), MCP `harness_run` and `ach smoke` know it too. The `gemini` adapter stays; the README notes Google's move of free and Google AI Pro / Ultra users from Gemini CLI to Antigravity CLI. Without `--model` the run still names its model: agy's stream leaves it out, so each call's model is read from agy's own conversation log. `ach doctor` treats a `serverUrl` entry in `~/.gemini/config/mcp_config.json` as a remote MCP server. `gemini-4-*` models have no list rates yet, so their cost is n/a, and no agy model has a known context window yet, so the context gauge shows tokens only. Fixes #231.

## [0.31.0] - 2026-11-19

### Added

- Desks: `ach desk off | on | toggle | status | auto <NAME>` turn any desk fully off and on again (host, feed and the panes ach opened), with `ach listener on|off|toggle|status|auto` as shorthand for LISTENER. `auto` follows the desk feed's `activeCheck`: a live call turns the desk on, and no call for `--grace` seconds (default 300) turns it off. An off desk stays in the roster as `off`, and `desk_send` to it returns a typed `desk_off` error. `off` is refused while a call is live, and a desk may turn itself off after its end-of-call handoff. A failing or timed-out check, or one that prints no boolean `active`, counts as unknown and changes nothing; the watcher backs off up to 120 s and logs when the check starts failing and when it recovers. New MCP tool `desk_power`; the web desks page and the macOS app show off desks. Fixes #214. (#229)
- Desks: `ach desk reload <NAME>` (and `--all`, `--stale`) restarts a desk's host on the current build while keeping its session, pane and marker, so new tools and role prompt changes reach a running desk. A busy desk is refused unless `--force`, and so is a desk on a live call. Desk hosts also reload themselves after an upgrade, once the desk is idle and no call is live. Fixes #214. (#223, #229)
- Desks: hard role boundaries. Every built-in role file (`roles/orchestrator.md`, `decisions.md`, `listener.md`, `lane.md`) opens with a "Your role, and only this" block, and `roles/common.md` states the division of labor: LISTENER hears (read-only, the single inbound channel), DECISIONS steers (runs, researches and drafts nothing), ORCHESTRATOR orchestrates (forwards every open call to DECISIONS as `open: <call> | context | asked by`, never asks the human directly), lanes do the work. Fixes #214. (#224)
- Desks: the host records a `boundary` warning event `{rule, detail, tool}` when a desk acts outside its role: DECISIONS or LISTENER calling an edit, write or shell tool (or `lane_new`), or ORCHESTRATOR calling `decision_open` or `desk_send` to the human. Nothing is blocked. Warnings show in `ach desk events`, `ach desk chat`, the web desks page and the macOS app. See docs/DESKS.md "Roles". (#224)

### Fixed

- `ach desk up` works with opencode 2.x serves (`GET /mcp` now returns the web UI there, which was read as thousands of leaked MCPs), and fails closed on an HTML answer. The opencode adapter's `preferServer` mode supports 2.x serves too. Fixes #217. (#219, #220)
- `ach doctor` no longer exits 1 on a healthy machine when optional agents are not installed, and an expired claude access token with a refresh token still counts as a login. Fixes #216. (#218)
- Desks: follow-ups to the 0.30.0 review warnings: `/mcps` counts `layout.agent` only through a desk or lane that uses it, bodyless non-GET `/api` requests pass the content-type check, and the macOS app ignores stale boot completions and refreshes from the previous server. (#221)
- `--isolate`: concurrent runs no longer read a half-made git worktree entry, and a stale-lock takeover can no longer delete a successor's lock. (#222)
- Desks: a feed that exits now flushes the events queued behind an in-flight active check. (#225)
- opencode adapter: the deadline timer firing now always counts as the timeout, so a stalled poll reports the timeout and interrupts the run. (#226)
- Interactive runs: PTY output written before ach subscribes (the TUI's banner on a loaded machine) is no longer lost from the scrollback, the cast, `ach web` and `ach attach`. (#228)
- Tests: de-flaked the Ghostty slow-exit close test. (#227)

## [0.30.0] - 2026-11-18

### Added

- Desks and lanes: a small team of agent sessions that message each other, every one metered by ach. A **desk** is a long-lived named session with a role prompt and a fixed set of MCP servers; a **lane** is a short-lived session that runs one goal and reports to the desk that launched it. Messages arrive as user turns prefixed `[desk-msg from <NAME>]`; the roster (one JSON file) is the source of truth for who is alive. The default layout (`desks.default.yaml`) starts ORCHESTRATOR, DECISIONS and LISTENER. Spec: `docs/DESKS.md`. Fixes #204.
  - `ach desk up | down | attach | roster | send | inbox | events | chat | engine | decisions | answer | close | costs` and `ach lane new | status | stop | approve | reject`. Each desk and lane is one detached host process (HTTP + SSE on a per-start bearer token) running the opencode or driver engine; `ach desk engine <name> <agent>` switches a desk's engine.
  - Terminals: tmux (one window per lane, panes tagged so ach only kills or respawns panes it opened) or Ghostty (the launched process's start time is checked before it is signaled); `--term none` runs headless.
  - MCP desk tools on `ach mcp`: `desk_roster`, `desk_send`, `desk_inbox`, `lane_new`, `lane_status`, `lane_stop`, `lane_approve`, `lane_reject`, `decision_open`, `decision_list`, `decision_close`.
  - Feeds: a desk can follow a JSON-lines command (a live call transcript, CI) with batching, a closing message, and restarts with backoff that give up after 20 failures in a row without a heartbeat.
  - Cost: `ach stats --by desk` (per desk and lane, keyed `<stack>/<name>`) and `costUsd` / `treeCostUsd` in `ach desk roster --json`. Lane cost rolls up under the launching desk; a usage that cannot be priced stays unknown (null), not zero.
- `ach web`: a Desks view at `/desks` (desk layout, lane strip with goal, plan progress and cost, message timeline, one-click decision cards, cost tree) and the `/api/desks` routes. Fixes #205.
- ach Desk, a native SwiftUI macOS app (macOS 14+, `apps/ach-desk`) over the same Web API: starts the default layout without a terminal, shows pending decisions in the menu bar, answers them from notification banners, and starts lanes from a sheet. CI runs its tests and builds the app bundle. Fixes #205.

### Changed

- `ach web` refuses cross-site requests on every route and WebSocket upgrade: on a loopback bind the `Host` must be a loopback name or the bound loopback address with the bound port (421), a present `Origin` must match the `Host` (403), and a non-GET `/api/*` request with a body must be `application/json` (415). `/api/pty` now needs the web token. A POST with no body still passes.
- The web token file is replaced only under a lock when it is invalid, so concurrent `ach web` starts agree on one token.
- `ach web` with no `--token` now generates one, stores it in `<stateDir>/web/token` (0600) and reuses it; the printed URL carries it, and `/api/pty`, the PTY WebSockets, `/api/desks`, `/api/live` and the queue routes answer 401 without it.
- On a non-loopback bind, `ach web` accepts as `Host` only IP literals, `localhost`, the `--host` name and this machine's hostname (full, short and `.local`), else 421. New env `AGENTIC_CODING_HARNESS_WEB_ALLOWED_HOSTS` (comma-separated names, any port) adds names for a reverse proxy or LAN DNS, on either kind of bind.

## [0.29.0] - 2026-11-16

### Added

- `ach run --agent claude --interactive` (alias `--tui`): runs the Claude Code TUI in a PTY owned by ach, with the run's model, permission mode, tool policy, first prompt and a fixed `--session-id`, instead of `claude -p`. Tokens and cost come from the session transcript (the records `ach watch` reads); budget, wall and idle caps, `--verify` and the `.cast` replay work as for a headless run, and a budget abort sends SIGINT, then kills. The raw TUI is recorded to `<stateDir>/casts/<runId>.cast`. Other agents print "not yet supported"; Node and standalone builds print "interactive runs need the npm/bun install". See README "Interactive runs". Fixes #195.
- `ach web`: the grid tile (**TUI**) and the trio LIVE drawer attach to an interactive run's own PTY by run id, with scrollback replay; closing the pane detaches. Runs without a live PTY keep the spawn-a-new-session terminal, now labelled as a new, separate session. New `/api/live` routes list live runs and release `--pause-between` steps.
- `ach attach <runId>`: mirrors a live interactive run in the terminal; `Ctrl-] d` detaches and leaves the run going.
- `--then "<prompt>"` (repeatable) types each next prompt into the TUI once the agent finishes a turn; `--pause-between` waits for `Ctrl-] n` or the web NEXT STEP button. `--trust-workspace` answers Claude's "trust this folder?" prompt.
- Adapters can set `registryKeepaliveMs`: the driver then rewrites the RunRecord at least that often while the run is going, so a run that sits quiet by design (the interactive TUI waiting for a person) stays live in `ach web` instead of reading as interrupted after 15s. The interactive Claude adapter uses 5s.

### Changed

- `ach smoke` browser sign-in: the default CDP endpoint is now `http://127.0.0.1:9222` (was `:9333`) when `--cdp` and `$CDP_BASE` are unset. Electron endpoints are still refused before any tab opens.
- `ach web`: bare `GET /api/runs` and the `/ws?runs=1` messages now carry one page (`{records, total, nextOffset, window}`) instead of the whole snapshot, and runs older than `--recent` (default 7 days) are off page one, including runs from a `--source` feed. Pass `--recent all` (or set `web.recent`) for the old age-free view, and page with `?order=newest&offset=&limit=`. `startWebServer` without `listWindow` is unchanged.

### Fixed

- `ach web` no longer sends every local session to the browser. With a few hundred Claude Code sessions the run list was about 18 MB (26k records) and the `/grid` tab crashed. Every list view (`/api/runs`, the runs socket snapshot and its pushes) now carries the newest `--page-size` runs (default 200) started within `--recent` (default `7d`, or `all`), plus any running run, as slim records (no verify output tail, seal or corrections). The grid's and the run list's **load older** buttons page back through the rest with the new `order=newest` param, and tiles open their event feed only when scrolled into view. New `GET /api/runs/<runId>` returns one full record (the trio view uses it). `ach web --help` now lists `--state-only`, `--recent` and `--page-size`; config keys `web.recent` / `web.pageSize`. Fixes #198.
- `ach web` no longer re-reads every machine transcript on start and every 30s. On about 25k local sessions (15 GB of Claude Code history) the server took 37s to show any transcript row and held 5.2 GB RSS, and each refresh parsed everything again. Transcripts are now indexed per file (path, mtime, size): the server parses files touched within `--recent` first (first page in about 6s cold), backfills older ones in the background (`scan` progress on `/api/runs`, `transcriptScan` on `/api/stats` and `/health`, "indexing older sessions" under the list), and each refresh re-reads only changed files. The index persists in `<stateDir>/cache/transcript-index.json`, so a restart re-reads only what changed (full list in about 2s). JSONL transcripts are streamed instead of read whole, Claude lines without a usage object are skipped before `JSON.parse`, and Codex `response_item` bodies are not kept while a rollout is parsed. Peak RSS went from 5.2 GB to 1.5 GB cold and 0.9 GB warm. Fixes #202.
- RunRecord heartbeats: an event that landed inside the 500ms write throttle was not written until the next event or the end of the run, so a run that went quiet right after a usage event showed stale totals (often 0) while running. A trailing write now lands it.
- Interactive runs (`--interactive`): memory no longer grows with the transcript. The adapter's queue releases each event once the driver has consumed it, and the driver keeps only the last 2000 events in `RunResult.events` (so in `--json` output and `result.json`), with a new `eventSummary` (event count, turns, latency) covering the whole run. Tokens, cost, the RunRecord, `maxTurns` fractions, latency and the `unavailable` verdict still count every event, and the raw transcript and `events.jsonl` still have all of them. Headless runs keep every event as before; the headless Claude adapter also stops holding a second copy. Fixes #197, #199.

## [0.28.3] - 2026-11-10

### Fixed

- `--agent kiro-ide` on Kiro IDE 1.4.154: that version replaced the Autopilot switch (`#autopilot-toggle`) with a "Permission mode" picker (Supervised, Accept file changes, Approve for me), so every run printed "could not read the Autopilot switch" and could not stop on a Supervised chat. The adapter now reads the picker: Supervised fails fast like Autopilot off (the error names the mode), and the other two count as on, with a warning for "Accept file changes" because it still asks before running commands. The old switch is still read on older IDEs.
- `--agent kiro-ide --kiro-ide-no-new-session`: on a chat that already showed earlier turns, the run took the first turn's credits and elapsed time and ran the reply past its own footer (live on 1.4.154: `ready Est. Credits Used: 0 Elapsed time: 2s ...`). The parser now reads the footer after this turn's prompt.

## [0.28.2] - 2026-11-09

### Added

- Pricing for `claude-fable-5-2` (Fable 5.2): $8 input, $40 output, $10 5-minute cache write, $16 1-hour cache write, $0.20 cache read per 1M tokens, from Anthropic's list prices. Fable 5.2 runs used to fall back to the Fable 5.1 rates and came out 25% too high.

## [0.28.1] - 2026-11-08

### Fixed

- Trio page cost: the header total and COST card now carry the same provenance marker as the run list (`*` computed by ach, `≈` estimated, unmarked reported), with a legend under the chart. When the run's usage events sum to a different amount than the record, the COST card shows it as a second line and the header tooltip names it. Fixes #186.
- Trio page per-tool table: it no longer cuts rows off behind the chart in a box with a hidden scrollbar. It shows the four slowest tools plus a `+K more` toggle, and scrolls only when expanded. Fixes #187.

## [0.28.0] - 2026-11-07

### Added

- Layered config file: `.ach/config.json` in the project and a user file, read with flag > env > project file > user file > default precedence. `ach config --show` prints every value with its source, `--set` / `--unset` edit a file (values are typed by key, and a file with a bad key can still be repaired), and `--schema` prints the JSON Schema shipped as `docs/config.schema.json`. Relative paths in a config file resolve against that file's directory. See `docs/CONFIG.md`. Fixes #41.
- `--isolate` on `ach run` and `ach trial --matrix` / `--suite`: each run or cell works in a throwaway git worktree cut from HEAD, so parallel agents never share a checkout. `--allow-dirty` skips the clean-tree check (the harness's own ledger, work root and `.ach/` never count as dirty), `--cleanup` removes the worktree afterwards (also on SIGINT/SIGTERM), and `--isolate-node-modules` links `node_modules`, `.bin` included. Task `setup` runs inside the worktree. The run record gains `worktree {path, branch, baseSha, cleanup}`. Fixes #75.
- `ach web` run filters: `GET /api/runs` accepts `agent`, `status`, `since`, `until`, `q`, `qin`, `offset` and `limit`, and returns `{records,total,offset,limit}` only when a param is given (the unfiltered response is unchanged). The dashboard gets a filter bar whose URL is shareable and keeps `?token=`. Fixes #68.
- Spend by pull request: run records carry `pr` and `prSource`, taken from `--pr <n|auto>`, `AGENTIC_CODING_HARNESS_PR`, a `<n>-slug` branch name or `gh pr view` (looked up once per branch per process, and against the original checkout under `--isolate`). `ach stats --by pr` and the compare view's `by=pr` group by it. Fixes #48.
- Raw JSON inspector on the trio page: a `{}` button on every event and span opens it as formatted JSON, with long or multi-line string fields also shown unescaped, each with a copy button. Fixes #66.
- Span tree on the trio page: model calls, tool calls and sub-agents nest into a collapsible tree with durations. Events carry no parent id, so nesting is inferred from timing, with event order breaking ties. Fixes #65.
- `ach emit --format sft` writes OpenAI chat-format JSONL for supervised fine-tuning: one sample per assistant turn, or one per run with `--full-conversation`, filtered by `--min-score` and `--exit`. Run results now carry the user's `prompt` (the registry still stores only its hash), so samples open with the user turn; reasoning events are left out, and tool calls always have unique ids and JSON-object arguments. See `docs/SFT-EXPORT.md`. Fixes #78.
- Offline pricing: `--offline` on `ach stats`, `watch`, `dash` and `web` prices from the bundled snapshot (now dated, with its source URL) and refuses any non-loopback fetch, http/https, net, tls or dns call with exit code `OFFLINE_VIOLATION`. `ach stats --json` and `/api/stats` report the same pricing source, and a notice warns when the snapshot is older than 180 days. Fixes #40.

## [0.27.5] - 2026-11-03

### Fixed

- `ach run --agent kiro-ide` records the real reply and every tool call when Kiro thinks or narrates before using a tool. Kiro IDE 1.4.86 can show "Thought complete" with a thought, a line like "I'll read it before overwriting", then the tool block, or a second tool block after a thought. The parser took that first line as the reply and stopped after the first block, so a write turn recorded no tool calls. It now skips thoughts, reads every tool block (the tool call count is their sum) and takes the reply from the text after the last block.

## [0.27.4] - 2026-11-03

### Fixed

- `ach run --agent kiro-ide` no longer reports "the prompt was not submitted" for a prompt that ran. In a workspace with prompt-submit or session-start hooks, Kiro IDE 1.4.86 can send the prompt into another session tab, and a re-selected tab took well over 250ms to render its conversation, so the tab scan read the empty view once, missed the echo, and every run failed after 15s. The scan now polls each re-selected tab for up to 2s.
- `ach run --agent kiro-ide` now detects a pending tool approval when Kiro shows the first sub-command on its own line between the command and Allow (Kiro IDE 1.4.86). The run fails after `approvalTimeoutMs` naming the command, instead of waiting out the whole turn.
- `ach run --agent kiro-ide` now records the real reply in a workspace with steering files and hooks. Kiro IDE 1.4.86 shows an "Included Steering" list after the Kiro marker and labels the tool block "1 tool call · N hooks triggered"; the parser took the steering list as the reply (and missed the tool call), so the recorded answer was "Included Steering ..." instead of "DONE". It now skips the steering list, accepts the hooks suffix, and records tool-time hooks from inside the tool block. `ACH_KIRO_IDE_DEBUG=1` also prints the final chat text.
- `ach run --agent kiro-ide` in launch mode no longer refuses a free debugging port as "a listener that does not identify itself" in the release binary. Bun reports a refused connection as `code: "ConnectionRefused"`, while the check only read Node's `cause.code` (`ECONNREFUSED`), so ach could never launch Kiro itself. Both forms now count as nothing listening.

## [0.27.3] - 2026-11-01

### Fixed

- `ach stats` and the compare view (`/api/compare`) now use the same success-rate rule as the `ach web` header: successes over runs that reached a verdict (success, error, aborted). Interrupted and still-running runs no longer count as failures; they stay in `runs` and a new `noVerdict` count shows them (`noVerdict=N` in the `ach stats` text line, `noVerdict` on a compare row, both only when above 0). `--include-unavailable` adds back only unavailable runs. A status-less record that carries only `exitStatus` now counts as no verdict in compare.

## [0.27.2] - 2026-11-01

### Changed

- `ach web` stats header defaults to the last 24h, with a 24h / 7d / all selector and the window shown beside the numbers. `GET /api/stats?window=24h|7d|all` backs it; with no param the API still rolls up all runs, and any other value returns 400. The window filters on `updatedAt`, then `endedAt`, then `startedAt` (#170).
- The `ach web` sidebar is 380px wide (was 300px), so run labels stay readable.

### Fixed

- `ach web` success rate counts only runs with a verdict: success / (success + error + aborted). `interrupted` runs, which include passive transcript rows, and live `running` runs no longer sink it; the header shows them as `no verdict N`, a new `noVerdictRuns` field in `/api/stats` (#170).
- `/api/stats` `byModel` no longer reads `unknown` for nearly every run: new harness runs record the models their usage events name plus the requested model in `usage.model`, and transcript rows keep theirs. Existing records are not backfilled, and the header hides `models` when every run is unknown (#170).
- `ach web` shows the reconciled `usage.credits.value` with its source for a run's credits instead of the tap total, which undercounts Kiro V3 runs by 1000x or more. The tooltip carries the tap figure and disagreement ratio, the strip marks the per-event series partial when the tap is incomplete, and the observability route returns the reconciled `totalCredits` plus `creditsPartial` (#169).
- `ach web` runs from one batch can be told apart: sidebar rows lead with `variant` or the basename of `cwd`, with the agent as a chip and the full prompt preview as a tooltip. The meta strip adds `experiment / variant` and `cwd`, and a sidebar filter narrows the list by experiment (#168).

## [0.27.1] - 2026-11-01

### Fixed

- `--agent kiro-ide` no longer waits 60 s and fails when every chat session tab is closed (the chat then shows Session History instead of an input). After two consecutive polls of that view, `ach run` opens a new session once and carries on; with `newSession: false` it fails at once, saying the chat has no open session.
- `--agent kiro-ide` no longer hangs silently when Kiro asks for approval to run a command it does not trust, even with Autopilot on. `ach run` prints which command is waiting and fails after `approvalTimeoutMs` (default 120 s) naming it, so you can approve or trust it in Kiro. It never clicks Allow or Deny; approving in the IDE keeps the run going.
- `ach doctor --agent kiro-ide` no longer reports "selectors no longer match" when the chat is just showing Session History with no open session (the chat and model rows are now unproven, and doctor still clicks nothing). An empty chat whose model picker has not appeared yet is also unproven, not failed; a chat with content and no picker still fails.
- `--agent kiro-ide --model <name>` works on Kiro IDE 1.4.62. There the model popup is a dialog with the listbox as a child list, so 0.27.0's selector matched nothing and every `--model` failed with "the model picker listed no models". The selector now matches both 1.2.4 and 1.4.62, verified live on 1.4.62. (#160, #162)

## [0.27.0] - 2026-11-01

### Added

- kiro-ide: the adapter now reads the chat's model picker and records that model instead of the placeholder `kiro-ide`. `--model <name>` selects the matching option (case-insensitive, punctuation ignored, exact, never a substring) and reads the label back. It fails before any prompt is typed on no match or a disabled option (both list the available models, as `InvalidRequest`), and on an unchanged label or a missing picker (these name the problem). `ach doctor --agent kiro-ide` gains a read-only `model` row. Selectors were observed on Kiro IDE 1.2.4 and are unverified on 1.4.x. (#160)

### Fixed

- Kiro: `usage.credits` now carries `disagreement { ratio, note }` when reported credit sources differ by more than 5% (`ratio` is null when a source is 0), and `incompleteSources: ["tap"]` when the MITM tap total is more than 5% below the reported value, or when the tap attached but saw no metering frames (kiro-cli 2.36 V3 tap under-counted about 56x). The warning says the tap may have missed traffic or the store may hold turns from before the run. `credits.complete` still describes the reported value. `totals.credits` stays sealed but its provenance becomes `estimated`, `ach dash` marks it, and the `ach run` summary prints `usage.credits.value` for kiro. Documented by version in docs/KIRO.md. (#158)
- `metrics.json` (`ach.metrics/1`) now carries Kiro credits as an additive `credits: { value, source, complete } | null` field matching `run.json`, and writes `null` instead of `0` for `cost.usd` and `tokens` when the run's usage says they are unavailable. `--evidence-dir` metrics.json tokens now equal the run's usage totals when usage reports them (Kiro session-store counts no longer show as zero), and the help text and README list `credits` among the sidecar fields. (#159)
- `kiro-ide`: `ach doctor` and `ach run` now check that the CDP endpoint is Kiro IDE (User-Agent contains `Kiro/`; a workbench page target is the fallback only when the User-Agent is absent). A browser or other Electron app on the port fails the `cdp` row with "port N is a <Browser>, not Kiro IDE; pass --kiro-ide-port", and the run errors before spawning, connecting or sending any input, in attach and launch mode. Default port unchanged. (#161)
- `ach doctor --agent kiro-ide`: on Kiro's sign-in screen, the `chat` and `model` rows say "not attempted: Kiro is signed out" instead of reporting selector drift when the chat input or model picker is missing.
- Two CI timing flakes on slow runners: the cross-process alert-lock test now waits up to 10s for the lock (new `lockWaitMs` option on `createRunAlerts`, default still 250ms), and the `computeGlobalStats` speed check times the best of 5 warm runs instead of one cold run.
- The run-to-directory abort test could hang until its 300s timeout when `driver.abort()` landed before the fake handle's `attach()` was waiting; the fake now honors an earlier abort.
- `--agent kiro-ide`: a prompt Kiro IDE refuses (for example "You've reached your monthly usage limit") now fails the run with Kiro's own message instead of "prompt not submitted". The adapter reads the workbench "Error sending prompt" notification while submitting and waiting.
- `--agent kiro-ide`: the prompt echo is matched ignoring markdown (list numbers, bullets, headings, code marks, punctuation), so a prompt with a numbered list counts as submitted and the reply no longer starts with the echoed prompt.
- `ach doctor --agent kiro-ide`: waits for late execution contexts after `Runtime.enable` before looking for the chat input, so the chat row no longer reports "selectors no longer match" when the input's nested frame loads a few hundred ms late.

## [0.26.0] - 2026-10-20

### Added

- `--claude-no-background-tasks` (on `ach run` and `ach trial`; env `AGENTIC_CODING_HARNESS_CLAUDE_DISABLE_BACKGROUND_TASKS=1`; plan `"claude": {"disableBackgroundTasks": true}`) sets `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` on the child, so headless `claude -p` waits for the sub-agents it spawned instead of exiting while they still run. Off by default. (#152)
- `ach trial --matrix` records a cell that died on a provider usage or rate limit (`hit your session limit`, `usage limit reached`, `rate limit`, HTTP 429, `overloaded`) as `skipped-provider-limit`: no verdict, not a failure, and run again next time, like an unavailable CLI. Detection reads only the error lane, never agent messages or tool output. The summary appends ` provider-limit=N`, and the ledger row's `error` holds the matched line. (#152)

### Fixed

- Claude's tagged error events are now recognized. The adapter puts the event body on `payload`, but the provider-limit and not-logged-in checks read only `data`, so a claude run that hit a usage limit was never `skipped-provider-limit` and a not-logged-in claude run was never classified unavailable. Both checks now read `payload` or `data`. (#152)

## [0.25.0] - 2026-10-15

### Added

- `ach dash --set-terminal-title[=FORMAT]` writes the run state to the terminal tab title on every redraw, so a busy dash is visible from the tab bar. The default format is `{active} running · {done}/{total}`; tokens are `{active}`, `{done}`, `{total}`, `{pct}` (done over total) and `{spend}` (USD of runs started today). An unknown token renders as written. Quitting writes a final summary title from a fresh scan. Off by default, so output without the flag is unchanged; a non-TTY stdout and `--json` never get the sequence. `watch` streams deltas to stderr and has no run counts, so it does not take the flag. (#92)

## [0.24.0] - 2026-10-13

### Added

- `ach dash` has a `?` key-help overlay: every active key with a one-line description, the status glyph legend, and the flag-driven behaviors (`--all`, `--json`, `--dir`). Any key closes it and the table redraws. The first launch in a fresh state dir shows it once; dismissal is remembered in `<stateDir>/dash-help-seen` (delete the file to see it again). `--help-keys` forces the overlay, `--no-help` never auto-shows it; with `NO_COLOR` or a non-TTY stdout it is plain text. The footer now reads `? help  q quit`. Keys live in one table (`KEY_TABLE` in `src/cli/dash.ts`), so a new key is one line. (#97)

## [0.23.0] - 2026-10-12

### Added

- Multi-model runs show per-model cost chips. A run that used two or more models (for example an opus main loop with haiku sub-agent calls) records `totals.byModel`. The web run header shows one chip per model (`model $cost · tokens`), and `ach dash` prints a `models` line under the table. An unpriced model shows `n/a` with the usual unknown-model warning, never an invented cost. Single-model runs and runs recorded before this release keep the plain aggregate. (#67)
- `ach gc` reclaims disk in the state dir. Transcripts under `raw/` expire after 30 days by default, and run records under `runs/` are kept forever unless you say otherwise. Flags: `--dry-run` (every path with its size, plus the total), `--before <date|duration>`, `--keep-summaries` (prune transcripts only), per-class `--transcripts-ttl` / `--runs-ttl` or `AGENTIC_CODING_HARNESS_GC_TRANSCRIPTS_TTL` / `AGENTIC_CODING_HARNESS_GC_RUNS_TTL`, and `--json`. It refuses symlinks and anything outside `raw/` and `runs/`, never touches a run whose process is alive or a file written in the last minute, and appends each real pass to `gc-log.jsonl`. (#70)
- `GET /api/stats` returns global totals across all runs: run and active counts, tokens by type, USD (priced runs only, with unpriced runs counted separately), success rate (outage `unavailable` runs excluded), per-agent and per-model breakdowns, status counts, and avg / p50 / p95 per-run duration, tokens and cost. The `ach web` dashboard shows them in a stats bar at the top. (#94)

### Changed

- The release workflow publishes to npm with trusted publishing (GitHub OIDC) instead of an `NPM_TOKEN` secret, upgrading the job to npm 11 first.

## [0.22.0] - 2026-10-12

### Added

- Codex runs now show which model actually ran next to the one you asked for. `codex exec --json` never names the model, so after `ach run --agent codex` the harness reads the thread's own rollout file and records the observed model and reasoning effort from its `turn_context` lines. Usage records whose model was `unknown` get the observed model. The run verdict (`usage.model`) keeps requested and observed apart, flags a mismatch as a warning, and when no rollout is found it says the requested model is unverified instead of passing it off as observed. The run summary, `ach dash`, `ach web` and `ach report` show it. Codex transcript records (`ach stats`) now carry their model and effort, so `--by model` has real codex rows. A run's own cost is still computed from the stream, before the session file is read, so a codex run without `-m` shows cost n/a; its pricing warning now names the observed model instead of `unknown model "unknown"`, and `ach stats` prices the session by that model. (#140)
- Codex token counters now say what they include and whether anything is missing. Transcript reading supports the modern `event_msg`/`token_count` lines (with the latest call's tokens and the stated context window), still reads the legacy `token_usage_record`, and never counts the same usage twice when a file has both. A child session's file no longer takes its parent's id, and history it replays from its parent is not counted again. Child sessions are linked to their parents, and `ach stats` reports how many session trees are complete, child-inclusive, or missing children, whose usage stays unknown rather than zero. A codex run's verdict marks its stream totals `parent-only` when the run spawned child sessions, adds child-inclusive totals from the child rollouts it finds, and lists the missing ones. The run summary, `ach dash`, `ach web` and `ach report` show a partial/complete badge, and a run that has not reported usage yet shows `n/a` instead of zeros. (#142)

### Fixed

- Context meter: aggregate usage (codex `turn.completed`, gemini `result.stats`, a claude result with no per-message usage) is no longer shown as context occupancy. A synthetic codex turn that summed 3,000 tokens against a 1,000-token window reported `300%`. Such a `turn-total` reading now has no `percentage`; it carries the count as `cumulativeTokens` and every surface shows occupancy as n/a beside a labelled cumulative count: the dash `n/a (cum 3.0k)`, the HTML report `ctx n/a · cumulative 3,000 tok`, the run summary `ctx n/a (cumulative 3,000 tok, not occupancy)`, the `ach web` feed `Σ3.0k cum` with no gauge bar and the run detail `ctx n/a (cumulative 3,000 tok, not occupancy)`, and `ach stats --json` with `contextPercentage`/`contextTokens` null and a new `cumulativeTokens` field. Records written before this release that stored a turn-total percentage render the same way. Nothing is clamped to 100, and the overflow warning still fires only on a latest-call reading. `totals.contextTokens` is now set only for an occupancy reading (#141).
- Context meter: native latest-call usage and a reported context window are now used when an agent provides them. A usage record's `extra.lastTokenUsage` (`{ inputTokens, cacheReadTokens?, cacheWriteTokens? }`) is read as a `last-call` occupancy reading, and `extra.modelContextWindow` sets the window with the new `windowSource: 'reported'` (`estimated: false`). Each latest-call reading replaces the previous one, so a smaller call after compaction lowers the reading (#141).
- `ach run --agent codex` now gets a real context-occupancy reading when the thread's rollout has one. The driver feeds the rollout's latest call of this run (`last_token_usage`, uncached input plus cache read) and its stated window to the context meter before the run's final reading is sealed, so the summary, registry, report, `ach stats --json` and `totals.contextTokens` show a `last-call` percentage against a `reported` window instead of `n/a (cumulative)`. A rollout without per-call usage stays cumulative, and compaction is handled because the newest call wins. Rollout records whose `token_count` line states no window take it from the turn's `task_started` event (`contextWindowSource: 'task_started'`). (#141, #142)

## [0.21.0] - 2026-10-12

### Added

- Opt-in desktop notifications when a run finishes, fails or hits its budget (#63). Set `AGENTIC_CODING_HARNESS_NOTIFY=finish,fail,budget` (or `all`), and `AGENTIC_CODING_HARNESS_NOTIFY_SOUND=1` for the alert sound. Nothing is sent by default.
- macOS uses `osascript` and Linux uses `notify-send`; a missing tool is a silent no-op. The text comes from run metadata only (prompt's first line, agent, run id, status, cost), never the transcript.

### Changed

- `ach queue run --notify` shares the same helper, so it now also works on Linux.

## [0.20.3] - 2026-10-12

### Fixed

- README Quickstart (#139, found by running `ach smoke` on it): it now says what you need before the first command. That is Node.js 22+ and an agent CLI that is installed and signed in, with the Claude Code and Codex installs as commands you can copy. It explains that each `ach run` gives Claude Code a fresh config dir, so the examples pass `--claude-default-config` (or you set `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`). It also says `ach web` keeps running, so start it in its own terminal (`--no-open` skips the browser).
- `ach smoke`: `spawn claude ENOENT` is reported as a missing prerequisite that names the agent CLI, not as a bare failure. Friction evidence skips npm `notice`/`warn` lines. A command missing because an earlier Homebrew install was skipped (host-level) now says so, and no fix is planned for it.
- `ach smoke`: opening a loopback URL (`127.x`, `localhost`, `[::1]`, `0.0.0.0`) is never treated as a browser login. It is recorded as `localUrls`. A step that is still running after 8 s while listening on a TCP port (`ach web`, a dev server) passes as a service and is stopped at teardown, instead of failing on the step timeout.
- `ach smoke`: an agent CLI that runs but is not signed in ("Not logged in", "please run /login", "not authenticated") is `auth-needs-human` friction. A step that refuses to run outside a git repository (codex: "Not inside a trusted directory") is an `unstated-assumption`.
- `ach smoke`: the sandbox pre-creates `.codex`, because codex exits when `CODEX_HOME` points at a missing directory.

## [0.20.2] - 2026-10-12

### Fixed

- `ach smoke` on macOS (#139): a step, or a program it runs, that called `/usr/bin/open URL` (or `/usr/bin/osascript`, which Python's `webbrowser` uses) by absolute path bypassed the PATH shims and opened your real browser. A literal `/usr/bin/open` in the step text is now caught by a zsh function that runs the sandbox shim, so the URL is recorded. Shell steps also run under `sandbox-exec` denying exec of those two binaries, so child processes are blocked with `Operation not permitted`, reported as a specific `denied` friction. `sandbox-exec` is probed once per sandbox and skipped (plain `/bin/zsh`) when it is unavailable. Prompt steps are unchanged.
- `ach smoke --fix-agent claude` and `--fix-tool` with claude failed with "Not logged in": the fix agent ran `ach run --agent claude` with a fresh per-run config dir, which cannot see your Claude login. The fix agent works on the host on your behalf, so with claude it now passes `--claude-default-config` and uses your login. Found in a live run.
- `ach smoke --copy` on macOS put only RTF on the clipboard (`pbcopy -Prefer rtf`), so `pbpaste` and plain-text fields got nothing and Chrome pages such as Gmail could not paste it as rich text. It now writes HTML, RTF and the plain markdown in one pasteboard write.
- `ach smoke --fix-agent`: when the agent wrapped its replacement step in a markdown fence (```` ```sh ````), the fence was kept. The revised message then had nested fences, and the rerun passed the backticks to zsh as a command substitution. A fence around the whole replacement is now dropped, and the prompt asks for plain command text. Found in a live run.
- `ach smoke`: tokens spent by the `--fix-agent` / `--fix-tool` agents were dropped, so the footer said `total tokens: 0` after a run that called Claude. They are now in the report as `fixAgentTokens` and in the footer as `(+ N fix-agent)`.

## [0.20.1] - 2026-10-12

### Fixed

- `ach smoke` on macOS (#139): the sandbox keychain no longer fails to set up on GitHub's macOS 26 runners. It now gets a random password, kept in the sandbox's `state/keychain-password` (mode 0600), instead of an empty one. The separate `unlock-keychain` call is gone: a freshly created keychain is already unlocked, and on those runners `unlock-keychain` rejected even the correct password. The "real missing command" runner test, which needs the macOS sandbox shell, now skips on Linux.

## [0.20.0] - 2026-10-12

### Added

- `ach smoke <message-file>` (#139): before you send someone setup or how-to steps, the harness runs those exact steps itself as a brand-new user and reports the friction. The steps come from the message's `sh`/`bash`/`zsh`/`console` fences, `prompt` fences (typed into an agent through `ach run`, with tokens counted) and `open` fences or "Open https://..." lines. Each step runs literally in one sandboxed terminal session: a fresh `HOME`, config dirs for the common CLIs (npm, git, gh, Claude Code, Codex, Gemini, Azure, gcloud, AWS, Docker, kube and more), a minimal `PATH` with none of your installs (`--allow-path` adds a dir), and on macOS its own `login.keychain-db`, so CLIs inside no longer raise "A keychain cannot be found" popups on the host. The host keychain search list and default are read before the run, checked after, and restored if they changed; measured byte-identical. Every process a step starts is killed on exit, including on Ctrl-C: tracked process groups, then any escapee with the sandbox's `HOME` in its environment or its cwd under the sandbox. Browser logins run in your real browser over CDP (`--cdp`, default `$CDP_BASE` or `http://127.0.0.1:9333`) in a new background tab that is always closed. Device codes are filled in, and Continue/Authorize is clicked only when the page shows the account the step needs (`--account` or a fence's `account=`). If the browser is signed in to a different account, or the step names none, nothing is clicked and you get a one-line login command instead. Electron endpoints such as an IDE are refused. A device-code login blocked by policy (for example `AADSTS53003` conditional access) is rerun as the normal browser login. Outward writes go to local stubs (`--stub jira=JIRA_BASE_URL`, presets for Jira, GitHub, Linear and Slack, `--stub host:*.atlassian.net` or `--block-host` refused through a local proxy), so the run creates nothing real. Each step records pass/fail, time, tokens, prompts and denials. Fixes are made in place and the step is rerun in the same sandbox: a missing install is inserted before the first step that needs it (with its own prerequisites), a health check that says a binary is installed when it is not on `PATH` is flagged as `tool-lied`, a policy-blocked device-code login becomes the browser login, and a confirm prompt gets its non-interactive flag. `--fix-agent A` hands other failures to a coding agent to rewrite the step, and `--fix-tool REPO` lets it patch the lying tool (uncommitted, reported as a diffstat). Host-level commands (sudo, Homebrew, xcode-select, writes under `/usr/local`, `/opt` and so on) are never run, because the sandbox shares the OS. The output is the friction table, the details, and `<name>.smoked.md` with every fix applied; `--copy` copies it as rich text, and `--json` prints the report. Exit 0 clean, 1 friction left, 2 usage. macOS only for now. See docs/SMOKE.md.

## [0.19.1] - 2026-10-10

### Fixed

- kiro: the context window is now derived instead of assumed (#137). A v3 run's `context_usage` breakdown gives the window from its largest category (`tokens / percent`), snapped to a known size, so Opus 5.5 and `auto` runs read a 1M window (`windowSource: 'derived'`) instead of the assumed 200k, which read context about 5x low. Summing the breakdown's token counts is wrong after the first update, because kiro zeroes some category tokens while keeping their percent. `usage.context` also gains `startPercentage`/`startTokens` (the first reading, the session's start size) and an optional `breakdown`; `percentage`/`tokens` stay the end reading, and the run summary prints both. Window precedence: session store, then derived, then assumed.
- npm stuck at 0.16.1 (#126): the release workflow now publishes the tagged version to npm (`npm` job, provenance, idempotent, fails loudly without the `NPM_TOKEN` secret), and the homebrew job waits on it. A backfill of an older tag (`gh workflow run release-binaries.yml -f tag=vX.Y.Z`) publishes under the `backfill` dist-tag, so `latest` never moves backwards. See docs/PACKAGING.md.
- The nonzero-exit reason no longer picks routine log lines (#135). A headless kiro-cli run that exited 1 read `kiro-cli exited with code 1: [INFO] [KRS] <-- GenerateAssistantResponseCommand done totalEvents=9`, because the fallback took the last stderr line. `pickStderrReason` (`src/adapters/shared.ts`) now never picks INFO/DEBUG/TRACE-tagged lines (`[INFO]`, ` DEBUG `, `level=trace`). It prefers the last line that looks like a failure (`error`, `failed`, `not offered`, `denied`, `exceeded`, `unauthorized`, `forbidden`), then the last WARN line, then the last other non-empty line. When only routine lines remain, the message stays bare. The stderr tail grew from 5 to 20 lines (still 4 KB per line), so trailing INFO lines no longer push the real error out.
- A CLI child that exits nonzero now reports why (#133). The exit error used to say only `kiro-cli exited with code 1`, so a kiro-cli headless run that stopped on `The monthly usage limit has been reached` looked like a crash. The shared run loop (`src/adapters/shared.ts`) keeps the last few stderr lines and appends the most relevant one, ANSI codes stripped: the last line matching `error`, else the last non-empty line, as in `kiro-cli exited with code 1: Error: Internal error (code -32603): ... The monthly usage limit has been reached`. The message prefix is unchanged, so existing matchers still work. When an adapter's own stderr hook already raised a specific error (cursor), the exit message stays bare, so the reason is not reported twice. Exit 0 is unchanged.
- kiro: the MITM credit tap no longer breaks HTTPS from the agent's shell tools (#131). kiro-cli hands the tap env (`HTTPS_PROXY`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`) to every command the agent runs, and mitmdump intercepted every host. A host whose certificate chain mitmdump could not verify (for example behind a TLS-inspecting network proxy) came back as HTTP 502, so another vendor's CLI run from the agent's shell failed on every call. mitmdump now gets `--allow-hosts` for the metered hosts only (`codewhisperer.*.amazonaws.com`, `runtime.*.kiro.dev`, extendable with `ACH_KIRO_TAP_HOSTS`), and other hosts are tunneled raw to their origin. `SSL_CERT_FILE` now points at the system roots plus the tap CA instead of the bare tap CA, so OpenSSL clients can still verify tunneled hosts. See docs/KIRO.md.
- Piped stdout is no longer truncated under Bun (#128). `ach dash --json --all | wc -c` stopped at 64 KiB in the compiled binaries and 128 KiB from source, because the CLI called `process.exit` before the pipe drained: under Bun the empty `write("", cb)` guard fires its callback while earlier output is still queued. The CLI now records stdout/stderr backpressure (a `write()` that returns false) and waits for `drain` before every forced exit (`src/cli/stdio-flush.ts`), including `watch`, `serve` and the live `dash` shutdown paths.
- kiro: `--kiro-transport acp --kiro-engine v3` no longer dies in `initialize` (#127). kiro-cli rejects `--agent`, `--model`, `--effort`, `--trust-all-tools` and `--trust-tools` with `--agent-engine v3` on `acp`, so for v3 only `--agent-engine v3` is passed. After `session/new` (or `session/load`) the agent (a mode), model and effort are set with `session/set_config_option`, because v3 does not implement `session/set_model`. Each value is checked against the options v3 sends back, since v3 accepts unknown values without an error. An agent the session does not offer fails before any prompt, and the error suggests `--kiro-transport headless`. A fresh workspace can load its model catalog after `session/new`, so the handshake waits up to 15 s for it. `kiro.tools` is applied by answering `session/request_permission` (`all` allows, a list allows the listed tool ids or ACP kinds, `none` or unset denies). The run evidence records `engine`, `effortAck`, `currentEffort` and `toolTrust`. Verified live on kiro-cli 2.29.0.

## [0.19.0] - 2026-10-09

### Changed

- **BREAKING:** Node.js 22 or newer is now required (`engines.node` is `>=22`; Node 18 and 20 are end of life). The Python wrapper rejects Node older than 22.0.
- CI now runs on Node 22, 24 and 26.
- Tests: `npm test` preloads `tests/support/spawn-timeout.mjs`, which gives every `spawnSync`, `execFileSync` and `execSync` call in a test a 90 s time limit when the call sets none (override with `ACH_TEST_SPAWN_TIMEOUT_MS`). A hung child now fails the test that spawned it and prints `[spawn-timeout] <test file>: child timed out …`, instead of blocking the file until the CI job is cancelled. Each test also has a 300 s limit (`--test-timeout`).
- The context-diet kit now lives in its own repo, [sblattj/context-diet](https://github.com/sblattj/context-diet), which also installs as a Claude Code plugin. The copy in `context-diet/` stays for now but is frozen, and new fixes land in the new repo. See docs/CONTEXT-DIET.md.

## [0.18.0] - 2026-10-09

### Added

- cursor: support cursor-agent 2026.10.x stream-json. Usage is read from the nested camelCase `result.usage` (input is already net of cache), with top-level and snake_case (`cached_input_tokens`) fallbacks that are never summed. `thinking` events become one reasoning message per block. The CLI-internal `interaction_query`, `retry`, `connection` and `system/task_notification` events are ignored without warnings.
- cursor: specific errors for stderr-only failures (workspace trust, a `--resume` id with no chat, and, when the run produced no `result`, any other `Error: <msg>` or `<Name>Error: <msg>` such as the free plan's `ActionRequiredError: Named models unavailable`), one per run, instead of only `exited with code 1`.
- cursor IDE: recent `state.vscdb` stores parse. Epoch-ms timestamps are accepted. The model falls back to the composer's `modelConfig.modelName`, and `default` (auto-routing) means unknown. A store whose conversations carry no token counts (`{0,0}` bubbles, `agentKv` rows) now warns once, pointing at `ach run --agent cursor` or the Cursor dashboard export, instead of returning nothing silently.
- cursor: a run on the default model `Auto` records its tokens with cost unavailable and one warning, instead of pricing as `unknown model` next to a contradictory "cost computed" warning. Verified live on cursor-agent 2026.10.01: ach's tokens equal the CLI's `result.usage` exactly.
- cursor: `ach import --agent cursor --usage-export <file>` validates a Cursor dashboard usage export (CSV or JSON, live captures of 2026-10-09) and stores a verbatim copy under `<stateDir>/cursor-dashboard/<sha256>.<ext>`. Re-importing is `unchanged`; `--dry-run` and `--json` are supported; no RunRecords and nothing under `raw/` are written. The parser (`src/monitors/cursor-dashboard.ts`) checks the CSV `Total Tokens` against its four counters, reports `chargedCents/100` as the JSON cost, and de-duplicates a request that appears in several exports.
- cursor: `ach stats` now counts imported dashboard exports (also with `--state-only`), at the billed cost. A JSON row replaces every `ach run` cursor record of its session; a CSV row replaces one `ach run` cursor record with identical input, cache-read and output tokens within 10 minutes (each record used once) and takes over its session and project; Cursor IDE-store rows inside the export's time span are replaced, rows outside it are kept. The rules are pure functions in `src/cli/cursor-dashboard-merge.ts`.

### Fixed

- cursor IDE: large stores were skipped as unreadable (`stdout maxBuffer length exceeded`) because whole message values were piped out of SQLite. Only the counted fields are extracted now.
- cursor: a tool counts as failed only when a failure member (`error`, `failure`, `rejected`, `timeout`, `spawnError`, `permissionDenied`) is present and non-empty, so an empty default-valued field never marks a tool failed.

## [0.17.2] - 2026-10-09

### Fixed

- kiro (#121): kiro-cli 2.28.0 stopped sending `tokenUsage` and moved `contextUsagePercentage` to a new `contextUsageEvent`, so every tapped run read 0 tokens. The MITM tap now captures `contextUsageEvent`. Tap frames with no `tokenUsage` object are marked `tokensAvailable: false` instead of producing zero-token records. `frameToMitmLine` also reads `meteringEvent.usage` credits.
- kiro (#121): ach now reads the v3 engine session store (`~/.kiro/sessions/<hex>/sess_<id>/`) for credits and context %. Tokens are reported unavailable there, because kiro 2.28 exposes no real token counts on any surface. Context tokens are derived from the percentage and an assumed window.

## [0.17.1] - 2026-10-08

### Fixed

- `ach run --agent claude` on a keychain-login Mac with no `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` ended `error` with no reason. The adapter now recognises the CLI's "Not logged in" stream, emits one error event naming the fix (set a token or API key, or pass `--claude-default-config`), and the run settles `unavailable` like an unauthenticated Cursor run.
- `ach run --agent copilot --disallowed-tools shell` blocked nothing: copilot ignores tool names it does not know (its shell is `bash`). A sandbox tool name that is not a copilot built-in now prints a `[warn]` with a "did you mean" hint; the name is still passed through.
- kiro: the v3 engine now trusts the MITM tap's CA via `NODE_EXTRA_CA_CERTS` (#119).
- `ach queue` under node + tsx: a queued run in a directory without tsx installed failed with `ERR_MODULE_NOT_FOUND`; bare `--import`/`--require` specifiers are now resolved before spawning.
- Tests: node 18 compatibility (`import.meta.dirname`), a longer stats spawn timeout, a hermetic transcript scan that ignores real `~/.copilot` sessions, and a 30 s per-fetch limit in the binary smoke.

## [0.17.0] - 2026-10-08

### Added

- `copilot` agent (#23): `ach run --agent copilot` drives the GitHub Copilot CLI headlessly (`COPILOT_CLI_BIN` overrides the binary). The four sandbox fields map to Copilot flags (`--available-tools`, `--excluded-tools`, `--additional-mcp-config` and the permission modes). Copilot session logs are also a native transcript source, so `ach stats`, `ach watch` and `ach dash` meter Copilot sessions that ach did not launch.
- `cursor` agent (#24): `ach run --agent cursor` drives the Cursor CLI (`cursor-agent --print --output-format stream-json`; `CURSOR_AGENT_BIN`, `--resume <chatId>`). A `cursor-agent status` preflight fails an unauthenticated CLI with a specific error ("Run `cursor-agent login`, or set CURSOR_API_KEY") and records the run `unavailable`. Cost is the CLI's stated figure when it gives one (provenance `reported`), otherwise it is computed from the CLI's reported tokens with a warning (`computed`), otherwise n/a. `--permission-mode dontAsk|plan|ask` is honoured; the other sandbox fields are reported as not applied. The stream shapes come from Cursor's docs and have not yet been checked against an authenticated CLI.
- Sandbox flags on `ach run` (#13): `--permission-mode`, `--allowed-tools`, `--disallowed-tools` (repeatable, comma-separated) and `--mcp-config` (a file path, or inline JSON starting with `{`, which is redacted in output). The resolved policy prints as a `[sandbox]` header line and is added to `--json`. Each field an agent cannot honour prints a `[warn]` naming it (see the README table). `--evidence-dir` writes a metrics-only `metrics.json` sidecar (`metrics-<i>.json` with `--repeat`) with the sandbox, totals and provenance, and no prompt text.
- The same sandbox policy on every other surface (#13): matrix plans accept `sandbox` at plan, agent-entry and task level, merged per field; `ach trial --suite` takes the four flags; the MCP `harness_run` and `harness_run_async` tools take a `sandbox` object. A sandbox is recorded on ledger rows but is not part of cell identity, so use a new `--ledger` to compare policies.
- `ach queue` (#115): `ach queue run <plan>` launches a plan's slices as detached `ach run` processes, keeping the live `ach run` count on the machine at or below `--max-concurrent`, with `--max-hours`, per-slice `--pre`/`--post` hooks, `--resume <queueId>`, `--dry-run` and `--notify`. `ach queue status` reports progress. Exit codes: 0 drained, 1 a slice failed, 40 `--max-hours` reached, 130 interrupted. See docs/QUEUE.md.
- Queues on the dashboard (#115): `ach dash --json --queues` prints `{records, queues}` (plain `--json` is still a bare array), and the web dashboard serves `GET /api/queues` and a `/queues` page, both behind the dashboard token.
- `ach replay vet <pr>` (#115): read-only checks for whether a merged PR makes a usable replay case. It checks merged/approved state, whether the diff matches, rebase-vs-squash merges, test and ticket heuristics, and whether a fallback clone (for example a release branch) holds the commits. It prints a draft case entry and exits 40 on a failing verdict. `--json` is supported. See docs/REPLAY.md.
- Context-diet kit (#118): `context-diet/ablate.sh` measures how many startup tokens each component (skills, MCP, instructions, tool set) adds to a Claude Code session. `skill-usage.py` reports which skills are actually used, `skill-lint.py` flags descriptions over the 600-character cap, and `agents/lean.md` is a 6-tool subagent. `context-diet/ab/` is a skill-trigger A/B pipeline (mine, filter, make arms, run, report) over prompts mined from your own transcripts. It bills the subscription, not `ANTHROPIC_API_KEY`. See docs/CONTEXT-DIET.md.

### Changed

- `cursor` is now both a launch agent and the read-only Cursor IDE transcript source; `ach run --agent cursor` no longer fails with `READ_ONLY_SOURCE` (`amp`, `goose` and `qwen` still do).
- Kiro credits and Copilot AI credits are different units and are no longer summed: once a Copilot figure is present, totals name each vendor (`credits (kiro) 12.30cr · AI credits (copilot) 4.00cr`).
- docs/EXIT-CODES.md has a new section for commands outside the run ladder. Exit code 40 means `--max-hours` reached for `ach queue run`, and a failing verdict for `ach replay vet`.

## [0.16.1] - 2026-10-07

### Fixed

- `ach run --agent kiro --kiro-transport acp --resume <id>` no longer fails with `child already exited (code 0)` in phase `session/prompt`. The `session/load` request was sent without `cwd`, and kiro-cli (2.21.2 and 2.28.0) exits silently on that. Resume now does `initialize` → `session/load` (no `session/new`), always sends `cwd`, and drops the history kiro replays during the load. A load that fails stops the run with a `session/load` error carrying kiro's reason, instead of quietly starting a new session. Fixes #117.
- A resumed kiro run (headless and ACP) no longer warns `credit sources disagree` and no longer over-reports tokens: the kiro session store, which holds every earlier run's turns, is now scoped to the turns the current run produced.
- `ach dash` (and `stats`, `watch`, `import`) no longer warns about Claude Code's `<synthetic>` pseudo-model, used for locally generated messages such as "Not logged in". Those messages are non-billable: priced at $0, dropped by the Claude transcript reader, and never in a per-model breakdown. Repeated unknown-model pricing warnings now collapse into one line with a count (`pricing: unknown model "x" (alias "x") in 11 sessions; cost not computed`), so a genuinely unknown model still shows once. Fixes #116.

## [0.16.0] - 2026-10-06

### Added

- `ach quota wait` blocks until an agent's vendor-reported quota windows have headroom, then optionally runs a command: `ach quota wait [--agent A=claude] [--max-used PCT=95] [--window 5h,7d] [--poll-s S=60] [--grace-s S=60] [--timeout-s S] [--allow-unknown] [-- <cmd> ...]`. A window counts as clear when it is under `--max-used` or has reset since it was observed; otherwise it waits until the latest blocking `resets_at` plus `--grace-s`, re-reading the snapshot every `--poll-s`. Every check uses the wall clock, so a laptop that sleeps through the reset starts the job on wake. It exits with the command's code, `0` with no command, and `1` on `--timeout-s` or when the agent has no vendor number (unless `--allow-unknown`). The decision is the exported `quotaWaitDecision(rows, opts)`.

## [0.15.2] - 2026-10-06

### Fixed

- A hermetic sync-back failure no longer drops the run in `ach trial --matrix` or the MCP run tools (#113, completing the 0.15.1 fix for `ach run`). A matrix cell whose sync-back fails becomes an `error` row that keeps its `runId`, `exitStatus`, `verify` (graded on the kept temp copy) and `errorInfo: {code, message, keptDir, source}`, and the other cells still run. `harness_run` returns the full run with `error` attached instead of throwing. `harness_run_async` records the failure on the job, so `harness_run_status` reports it with usage and totals intact. The registry record of a run whose sync-back failed now has `status: "error"`.
- Kiro runs in separate `ach` processes no longer race for a MITM tap port (#114). mitmdump now picks a free port itself (`--listen-port 0`), and ach reads the bound port from its startup line before injecting `HTTPS_PROXY`. Concurrent runs, in one process or many, each get their own working tap. The port probe is gone. If mitmdump does not report a port, the run still goes untapped with a warning.
- The npm `bin` path is normalized to `dist/cli/ach.js` (the `npm pkg fix` form), which silences a publish warning.

## [0.15.1] - 2026-10-06

### Fixed

- `--hermetic` sync-back no longer fails with `EACCES` when the run touched a read-only file (#113), such as a git loose object under `.git/objects` (mode 0444). A non-writable destination is removed and re-copied, and its mode is restored. A file whose size and sha256 match the destination is not copied at all, so git object freshening (an mtime-only change) is skipped. If sync-back still fails, `ach run --json` writes the run record (usage, events, `verify`) with `error: {code, message, keptDir, source}` attached and exits 1. `--verify` grades the kept temp copy, which holds the agent's edits.
- Parallel `ach run --agent kiro` runs no longer share one MITM tap port (#114). The port probe now detects a wildcard (`*:port`) listener, mitmdump is pinned to `--listen-host 127.0.0.1`, and concurrent launches in one process claim distinct ports. `HTTPS_PROXY` is injected only after this run's own mitmdump reports that it is listening. If mitmdump exits, fails to bind, or stays silent for 8 s, the run goes untapped with a `[warn] kiro: MITM tap skipped …` line instead of pointing at another run's proxy.
- `ach run` prints `progress` and `error` event lines in full (#111), with continuation lines aligned under the first. `text` and tool previews are still clipped.

## [0.15.0] - 2026-10-01

### Added

- `kiro-ide` agent (#110): `ach run --agent kiro-ide` drives the Kiro IDE desktop app over Chrome DevTools Protocol, so workspace `.kiro/hooks/*.json` hooks, which `kiro-cli` does not load, actually fire and can be A/B tested. Flags: `--kiro-ide-cdp host:port` (attach to a running IDE), `--kiro-ide-port`, `--kiro-ide-bin`, `--kiro-ide-user-data-dir` (default profile `~/.local/state/ach-kiro-ide/profile`, signed in once) and `--kiro-ide-no-new-session`. Metering is credits only (`Est. Credits Used`); tokens are unavailable. `ach doctor --agent kiro-ide` checks the binary, CDP reachability, sign-in state and the chat input, and fails when the UI selectors no longer match the installed Kiro version. See the README section "Kiro IDE (desktop app)".
- `kiro-ide` is wired everywhere an agent is named: `AGENTS`, `defaultAdapters()`, the package exports (`KiroIdeAdapter`), the MCP run tools (`agent` enum, a `kiroIde` argument), `ach run`/`ach preflight`/`ach doctor` flags, and the dashboard pane maps. `ach preflight --agent kiro-ide` runs the same read-only CDP rows as doctor. A `--budget-usd` cap on `kiro-ide` warns that it cannot fire (credits only), as for `kiro`.
- `kiro-ide` runs in the folder `ach run` was started from: ach points the IDE window at it with `--reuse-window` and waits for the chat to settle after the switch. A prompt counts as submitted only when the chat pane (not a session tab label) echoes it in full, a turn is bounded at 15 minutes, a second concurrent run against the same IDE is refused (one lock per CDP endpoint), and `ACH_KIRO_IDE_DEBUG=1` emits the adapter's readiness and submit checkpoints as `progress` events. Verified live on Kiro IDE 1.2.4 (macOS) with a two-workspace hook A/B: the `PreToolUse` marker hook fired only in the workspace that has it, in both switch directions.

## [0.14.0] - 2026-10-01

### Added

- `prime` agent: Prime Intellect's Prime Agent CLI (`prime-agent`). `ach run --agent prime` and the MCP run tools (`harness_run`, the jobs tool) launch `prime-agent -p --mode json`; `--model` passes through verbatim (`<provider>/<model>`) and `--resume` uses `-r`. Each model call carries start and end events, so per-call latency is measured. Usage is counted once per assistant message, a provider-reported cost of 0 is shown as `n/a` rather than $0, and subagent (`rlm.spawn`) usage, which is not in the JSON stream, is added at the end of the run from the child session files under `~/.prime/agent/session-artifacts/`. `ach doctor --agent prime` checks the `prime-agent` binary (with an install hint), auth (`PRIME_API_KEY`, `~/.prime/agent/auth.json`, or a provider `apiKey` in `~/.prime/agent/models.json`) and the MCP servers in `~/.prime/agent/settings.json`. Ancestor instruction detection and `--hermetic` cover `AGENTS.md` and `CLAUDE.md` all the way up to `/`, because prime does not stop at the git root. `ach stats`, `ach watch` and `ach archive` meter `~/.prime/agent/sessions/*.jsonl` and its subagent sessions without double counting (the parent's `child_usage_attributed` summary is ignored). `--agent` filters on `ach stats` and `ach archive` now validate against the transcript registry. There is no vendor quota source, so quota is `n/a`.

## [0.13.0] - 2026-09-30

### Added

- `ach run` and `ach preflight` take a new repeatable `--extra-arg <token>`, which passes ONE verbatim argv token to the launched agent and never splits it. A value with spaces now works, for example a codex config override `--extra-arg -c --extra-arg 'developer_instructions="a b"'`. Tokens from `--extra-arg` and `--extra-args` reach the agent in command-line order. Both flags are now listed in `ach run --help`, `ach preflight --help` and the README ("Passing extra CLI args to the agent"); `--extra-args` was previously undocumented in the usage text.

### Fixed

- `npm run typecheck` is green again: three `AtifWriter.fromEvents` calls added in `tests/kiro-events.test.ts` for #107 passed only `agent`.

## [0.12.1] - 2026-09-30

### Fixed

- Kiro ACP tool calls are no longer recorded with empty arguments (#107). kiro-cli announces each tool call twice for one `toolCallId`: first with the id only, then with `title`, `kind`, `locations[]`, `rawInput` and `_meta.kiro.toolName`. The normalizer now holds back the tool start until `rawInput` arrives and emits ONE `tool_call` per id whose `arguments` are the richest `rawInput` seen, with `title` and `locations` as optional display fields. If the input never arrives, the start is emitted on the first `tool_call_update` for that id (merging its input), on the next streamed chunk, at the end of the turn, or at end of stream. This fallback is driven by events, not timers. Metadata frames between the two announcements do not trigger it. Both raw announcements stay in the transcript as `toolCallPending` / `toolCallDuplicate` steps. The dashboard feed shows the kiro title (for example `Reading notes.md:1`) on the tool card, with the full input in the detail. Tool counts and durations are unchanged: there is still one `tool_call` per id.
- Kiro streamed chunks now become canonical message events, and Kiro ACP runs get a per-request structure (#108). The normalizer joins each contiguous run of same-kind chunks into one `message`. Assistant text becomes a normal agent message. Thought chunks become a message flagged `reasoning: true`, the same form codex uses. A run is ended by a change of chunk kind, a tool announcement, the metering frame, the end of the turn, or end of stream. So text → tool → text → tool → text gives 3 assistant messages, not 1. The raw `chunk` steps are kept. The final message now holds only the last text segment, never the whole response, so no text is emitted twice; the whole text is still `state().messageText`. On ACP only, each request that streams text gets a derived `model_call_start` / `model_call_end` span, from its first chunk to the next tool announcement, metering frame or end of turn. Both events are marked with the new optional `provenance: 'estimated'` and never carry `usage` or `outputTokens`, so web metrics, otel, langfuse and ATIF totals are unchanged. `deriveLatency` leaves them out of TTFT, model-call latency and throughput. The web span view labels them `llm call (estimated)`, and the `ach run` live stream labels them `estimated`. Headless kiro keeps its existing first-request boundary and gets no derived spans. In the dashboard feed, a coalesced message (or reasoning message) whose text matches the streamed row confirms that row in place instead of adding a duplicate row. A message flagged `reasoning` (kiro or codex) now renders as a dim reasoning row, never as the answer.

## [0.12.0] - 2026-09-29

### Added

- Ancestor instruction files and `ach run --hermetic` (#106). Before launch, `ach run` lists the instruction files the agent would load from ANCESTOR directories of its cwd: claude `CLAUDE.md`/`CLAUDE.local.md` up to `/`, codex `AGENTS.override.md`/`AGENTS.md` and gemini `GEMINI.md` up to the git root. For example, a workspace under `$HOME` loads `~/CLAUDE.md` despite `--setting-sources project,local`. `ach run` warns about them on stderr, shows an `ancestors` summary line, and records them as the optional `ancestorInstructions` on the RunRecord and RunResult. MCP `harness_run` also adds them to its `warnings`. `--hermetic` copies the workspace to a fresh `mkdtemp` under `os.tmpdir()` (or `$AGENTIC_CODING_HARNESS_HERMETIC_ROOT`) and fails with a non-zero exit before launch if that copy still has ancestor instruction files. Otherwise the agent runs there, and the edits and deletions sync back before `--verify`; deletions apply only to paths that existed in the copy. The temp dir is then removed, and kept only if the sync-back fails. The run records `hermetic: {tempDir, source, avoided?, synced}` while keeping the original `cwd`. `--hermetic` is also available on `ach trial --matrix`/`--suite` and MCP `harness_run`/`harness_run_async` (`hermetic: true`); it cannot be combined with `--resume` or `--parallel > 1`.
- Spend by git branch (#47): the driver records the git `branch` and short `commit` of the run's working directory on the RunRecord at run start (one `git rev-parse`, 1.5 s timeout, errors swallowed; a non-repo records nothing, a detached HEAD records `commit` only). `ach stats --by branch` adds a per-branch table and an additive `byBranch` key in `--json`; runs and transcript rows with no recorded branch fall into an explicit `(no branch)` bucket, detached runs into `(detached <sha>)`. Transcript rows are attributed only through their matching run record's session id; no git call per row.
- Latency metrics (#32): `deriveLatency` in `src/core/latency.ts` (re-exported from `src/web/derive.ts`) derives time to first token (TTFT), end-to-end model-call latency, generation throughput (output tokens/s) and time per output token (TPOT), and a per-tool duration breakdown (count, avg, p50, p95, max, total, errors) from event timestamps. Shown as `ttft` / `tok/s` / `tpot` cards and a tool table in the `/trio` metrics pane (`latency` on `/api/runs/:runId/observability`), as `ttft` / `throughput` / `tools` lines in the `ach run` summary, recorded as an optional `latency` field on the RunRecord at finalize, and copied onto each `ach stats --json` `runs[]` row. Unmeasurable metrics are `null` / `n/a`, never 0 or NaN. TTFT and throughput need `model_call_start`/`model_call_end` events, which no built-in adapter emits yet; built-in runs with tool events get the per-tool breakdown.
- `ach import --agent claude [--days N=30] [--transcript-dir <root>] [--state-dir <stateDir>] [--dry-run] [--json]` records existing Claude Code sessions as RunRecords with the new `source: "imported"` value, so dash/web/compare show history from day one. Re-imports are idempotent (deterministic run id, no wall-clock fields), a session already owned by a native run is skipped and reported, sessions older than the window are reported as `skipped-outside-window`, and a corrupt transcript is an error line while the import continues with exit 0. `ach stats` totals are unchanged by import. Stats never sums RunRecord totals, so each session is still counted once from its transcript (#25).
- `ach stats --origin all|native|imported|transcript` filters rows by provenance. Once imported sessions exist, text output shows `origin:` lines and `--json` shows `origin` and `origins` (#25).
- Tamper-evident metering (#59). Every event line the driver writes to a run's raw transcript (`<stateDir>/raw/<agent>-<session>.jsonl`) and to run-to-directory `events.jsonl` now carries a per-run sha256 hash chain (`{"ach_chain":{v,run,seq,prev,hash}, ...event}`). Each run ends with an `ach.seal` record over the event count, the last hash, and the sealed metering totals. The seal is mirrored into the new optional `RunRecord.seal` and into `status.json`. The new `ach verify-run <runId|runDir> [--json] [--records]` recomputes the chain and exits 0 when intact, 2 when tampered (naming the first bad line), 3 for an unsealed legacy log, and 4 for an open, never-sealed chain. `ach audit` rows gain a `chain` verdict, and `ach report` gains a per-run `seal` column. `ach audit --fix` corrections are undone and disclosed, not reported as tampering. The README documents the chain format and threat model: tamper-evident, not tamper-proof. `stripChain`, `parseFramedLine`, and `verifyChainText` are exported from the library.
- `/api/compare?by=branch` (alias `by=git.branch`) groups the rollup by git branch, and the `ach report` HTML gains a "spend by git branch" table (branch, runs, cost, tokens). Runs with no branch fall in `(no branch)` and detached HEADs in `(detached <sha>)`, matching `ach stats --by branch` (#47).
- `ach web` feed rows now end in a context-window gauge. It shows tokens and % of the model's window, with a tick at the 85% warn threshold and teal/yellow/red at 50%/80%. Tool rows carry the last model call's value dimmed. A yellow `+Δ` marks the call that grew the context. Hovering shows the input · cache-read · cache-write breakdown. The value comes from the same server-side context meter as `usage.context` and travels as an optional per-event `ctx` field. Unmetered agents show no gauge, and an unknown window shows tokens only.
- `ach trial --matrix plan.json [--dry-run] [--retry-failed] [--json]` runs a declared grid of agents × tasks × models × trials. Each child run is labelled with `experiment`, `variant` (default `{agent}:{model}`), and a deterministic `cellId = agent:task:model:trialN` (new optional RunRecord field). An append-only `<plan>.ledger.jsonl` gets one row per finalized cell, so a killed run resumes where it stopped. Cells end as `passed`, `verify-failed`, `error`, or `skipped-unavailable`. A verify failure, including a budget or turn-limit stop, is a verdict: it is resumed and never retried. `--retry-failed` re-runs only infrastructure errors. The exit code is 1 only on errors or an interrupted run. Tasks are inline prompts or task directories (`task.md`, `setup.sh`, `verify.sh`, `meta.json`). The plan schema is in `docs/TRIALS.md`, with an example at `examples/trial-matrix.json` (#56).
- `ach trial --suite core` runs 12 bundled self-checking tasks from `tasks/`: shell, JavaScript and Python; implement, bug-fix and refactor, two of them multi-file. They run as a resumable matrix with `--agent`, `--task`, `--model`, `--repeat`, `--tasks-dir`, and `--ledger`. By default every installed agent runs. Missing CLIs are skipped with a printed reason and never counted as failures. Records carry experiment `suite/core` and variant `{agent}:{model}`. The ledger, per-cell results, and an HTML report go to `<stateDir>/suites/`. In CI, `scripts/verify-tasks.sh` checks every task both ways: its check must fail on the starter and the `broken/` variant and pass on the reference solution (#51).
- Latency (#32): built-in adapters now emit `model_call_start`/`model_call_end`, so TTFT is measured for claude (every call, main loop and sub-agents, first completed content block), gemini (every call, first streamed chunk), codex (first request of each turn) and headless kiro (first request, first streamed chunk). Output tokens/s and TPOT are measured for claude only, from per-message `output_tokens`; the figure is an upper bound because it counts at content-block granularity. opencode and kiro ACP streams carry no request timing and get no boundaries. Boundary events carry a new non-summed `model_call_end.outputTokens` rather than `usage`, so run totals, web token series and otel/langfuse/atif spans are unchanged. `deriveLatency` reads `outputTokens` and counts kiro chunk steps as output. The `ach run` live stream folds each boundary pair into one `model` row (model · output tokens · duration).

### Changed

- The ccusage hint after `ach stats` now suggests `ach import` first and keeps ccusage as the alternative (#25).
- Imported sessions have no task verdict. They show `?` in `ach dash` (`effectiveStatus: null` in `--json`), are left out of the `ach stats` run-outcome, repeat-group, and unmetered rollups and the `ach status` run counts, are never live, and have no PTY in `ach web` (#25).
- Readers of `events.jsonl` and raw transcripts: lines now start with an `ach_chain` key, and the file ends in an `ach.seal` record. Every other event field is unchanged, and `stripChain(line)` returns the exact pre-chain line.
- Removed the unused `safePrice` helper. Added a regression test confirming `ach watch` bills 1h cache writes at the 1h rate (#105).

### Fixed

- `claude-opus-5-5` is priced at Anthropic's list rates (input $4, output $20, cache read $0.20, 5m cache write $5, 1h cache write $8 per MTok) instead of the `estimated` copy of `claude-opus-5`, which overstated real runs by about 47% (#105).
- Cache writes are billed per TTL. Claude usage records split writes in `usage.cache_creation` (`ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens`), and Claude Code writes with the 1h TTL, which costs 2x input rather than the 1.25x 5m rate. The stream adapter, transcript monitor, normalizer, `ach stats` / `status` / `watch`, and `ach audit` now carry the 1h count as the new optional `CanonicalTokenRecord.cacheWrite1hTokens` (`cacheWriteTokens` stays the 5m + 1h total). The pricer bills each bucket at its own rate. Every Claude model has a 1h rate (`cache_creation_1h`, or the LiteLLM field `cache_creation_input_token_cost_above_1hr` in override files). When a record has no split, writes are billed at the 5m rate. Two real opus-5-5 runs now reproduce the CLI-reported cost to the micro-dollar (#105).
- When a CLI-reported slice cost is not used, per-model slices of a multi-model claude run apportion the run-level 1h share by each slice's writes, because `result.modelUsage` carries no TTL split (#105).
- The context meter no longer treats claude `<synthetic>` messages (CLI-written, zero usage) as model calls. Previously they reset occupancy to 0 and reported the run's context as n/a.
- Web run replay (`RunEventHub.readTranscript`) and MCP `harness_run_events` no longer expose the `ach_chain` framing or the `ach.seal` record, so their output matches the pre-#59 view (#59). New export `unchainedLines`.

## [0.11.2] - 2026-09-28

### Fixed

- `ach <subcommand> --help` / `-h` prints that subcommand's usage block and exits 0 for every subcommand, instead of crashing with `ERR_PARSE_ARGS_UNKNOWN_OPTION`. After `--`, a `--help` token stays a literal positional. Unknown options still error, but as a one-line usage error instead of a stack trace (#101).
- `--extra-args "--flag value"` (space-separated) now works, not just `--extra-args="..."`; the flag may be repeated, accumulating one argv token per occurrence, and a valueless trailing `--extra-args` is a one-line usage error (#104).
- The claude adapter forwards `--model <m>` to the Claude Code CLI; previously `ach run --agent claude --model <m>` silently ran on the account default model (#102).
- `claude-opus-5-5` and `claude-sonnet-5-5` are priced (mirrored from the `-5` family, provenance `estimated`), and a missing exact entry now falls back to the nearest family entry as an estimate instead of `cost n/a`; models with no family match still warn and stay unpriced (#103).

### Added

- `AGENTIC_CODING_HARNESS_PRICING_OVERRIDE` env var: path to a JSON pricing-override file that extends/overrides bundled prices at lookup time, so new models can be priced without waiting for a release. Missing file is a no-op; a malformed file warns once and never crashes (#103).

## [0.11.1] - 2026-09-28

### Fixed

- `ach status` / `ach statusline` "today" spend now prices harness state records exactly as `ach stats` does (reported cost first, an explicit $0 kept, otherwise tokens × bundled price). Previously a state record with no stored cost counted as $0, so `cost_today` can rise for affected users.
- Records with no obtainable price (unknown model, nothing reported) are counted instead of silently omitted: `unpricedRecords` on every `ach stats --json` bucket and on `ach status` `today` / `today.byAgent`, with `unpriced=N` / `(+N unpriced)` in text output and the statusline, so a total that excludes them reads as a lower bound.
- Run records whose `usage` lacks `credits` are no longer silently dropped (`credits` reads as unknown, rendered n/a). Run-record files that still fail to parse are counted and reported: `skippedRunRecords` in `ach stats --json`, a `skipped` line in text stats and the live `ach dash`, and a `[warn] registry:` stderr line naming each file.
- `ach run --repeat N --exit-codes ladder`: a child whose agent launch was unavailable now scores 20 like a single run (was 1); the group exits with the most severe child code (1 > 20 > 11 > 10 > 0). `docs/EXIT-CODES.md` documents `--verify` and `--repeat` in both modes.
- `ach archive --agent` lists the read-only transcript sources (cursor, amp, goose, qwen) in its unknown-agent error. Scanning, `watch --dir`, `archive`, and `stats`/`archive --agent` validation now derive from one transcript-source registry, with a test pinning every entry against every consumer.
- `ach doctor --json` marks checks produced from agents.d descriptors with `"source": "agents.d"`.
- The PyPI package now tracks the npm release: the vendored bundle is rebuilt from source (`npm run build:python`) and a test pins its version, `pyproject.toml`, and `__version__` to `package.json`.

### Added

- Unambiguous directory flags: `--transcript-dir` for `stats`/`watch`, `--state-dir` for `archive`/`audit`/`dash`/`web`. `--dir` keeps working; help says which it means per command, and passing both with different directories is a usage error.
- Regression tests that every `ach stats` section honors `--project`/`--until`/`--agent`, and that the adapter list in the driver test derives from `AGENTS`.

### Docs

- The `ach stats` window is `[--since, --until)`: `--until` is exclusive.

## [0.11.0] - 2026-09-27

### Added

- `ach audit` replays raw transcripts to check recorded tokens and costs, with JSON output and an explicit correction history for `--fix` (#34).
- Cost modes (`auto`, `calculate`, `display`) and reported/computed/unavailable provenance labels (#28, #33).
- Time windows (`--since`, `--until`, `--last`), timezone-aware day/week/month buckets, model/project breakdowns, and cache-hit ratios (#26, #84, #44, #27, #43, #69).
- `ach status`, compact output, atomic status snapshots, and `ach statusline` with current-block cost (#45, #62, #61).
- Provider-reported quota, Claude five-hour blocks, burn rates, budget projections, and explicitly estimated plan presets (#17–#19, #36).
- Persisted threshold alerts with cooldown, context-window pressure across adapters, and explicit opt-in budget aborts (#20, #21).
- `ach archive` snapshots transcripts and run records into a reusable warehouse (#79).
- Custom command templates and `agents.d` descriptors, including meter-only sources and explicit unmetered runs (#37, #38).
- `ach doctor` checks agent/runtime configuration without sending a prompt; `null` provides an offline negative-control adapter (#35, #55).
- Verifier commands, fresh-session repeat groups, pass@k/Wilson statistics, and regrading with preserved score history (#29, #57, #30, #89).
- Read-only Cursor, Amp, Goose, and Qwen transcript adapters. Cursor consumes explicit stored token counts where available; token counts are never estimated from text length (#22).
- Optional exit-code ladder and a separate unavailable status (#31, #60).
- Linux/macOS CI, standalone binaries for arm64/x64, and a Homebrew tap with release-driven formula updates (#39, #81, #82).

### Fixed

- Identical repeated Claude final result records count once; final accounting is distinguished from mid-run budget enforcement (#14).
- Integrated stats filters, cost selection, report history, transcript dashboards, and archive coverage across the new features.
- Flush queued CLI output before exit so older Node runtimes preserve complete help and large JSON responses in pipes.
- Reconcile missed filesystem notifications so dashboards observe newly created and updated run records on macOS.

### Changed

- Spending thresholds now warn and continue by default. Add `--on-budget abort` to enforce a hard spending cap. Wall-clock, idle, and turn limits retain enforcement.
- `--exit-codes ladder` is opt-in; binary exit codes remain the default.
- npm, Homebrew, and GitHub binaries carry this release. The separately published PyPI wrapper remains at 0.7.4.

## [0.10.1] - 2026-09-21

### Fixed

- The sync `harness_run` MCP tool now persists its per-run RunRecord to `<stateDir>/runs/<runId>.json`, restoring parity with `ach run` and `harness_run_async` (the file was never written on the sync MCP path; downstream clients reading it back got ENOENT). Closes #16.

## [0.10.0] - 2026-09-20

### Added

- `ach mcp` — MCP over stdio (newline-delimited JSON-RPC on stdin/stdout, Content-Length framing tolerated): the same 10-tool surface, handshake, and `--gateway` profile flags as `ach serve --http`, for MCP clients that spawn the CLI as a child process (no port, token, or health probe).
- Stdio transport now answers JSON-RPC batch arrays (all-notification batches reply `[]`), mirroring the HTTP batch semantics.

### Fixed

- A JSON-RPC object missing (or with an empty) `method` now answers `-32600 Invalid request` on both transports; previously the HTTP lane crashed with a 500 and the stdio lane was the only one to answer.
- `ach mcp` no longer drops in-flight responses when a client half-closes stdin (request, then stdin end): async tool replies (e.g. `harness_stats`) raced the CLI's exit and were lost entirely.

## [0.9.0] - 2026-09-18

### Added

- `ach web --source <url>` points the dashboard at an external run feed instead of (or alongside) the local state dir, with `--source-token`, `--source-mode poll|sse|ws`, `--source-poll-ms`, and `--source-merge state|only` flags (env: `AGENTIC_CODING_HARNESS_SOURCE`, `_SOURCE_TOKEN`, `_SOURCE_MODE`, `_SOURCE_POLL_MS`, `_SOURCE_MERGE`).
- External feed contract: `GET {source}/runs` returns `{"records": [...]}`; optional live pushes via SSE (`GET {source}/runs/stream`, `event: runs`) or WebSocket (`GET {source}/runs/ws`, `{"type":"runs","records":[...]}`); malformed records are dropped with a counted warning.
- `--source-merge state` unions the external feed with the local state dir (external wins on `runId` collision); the default `only` serves the external feed alone.
- External producers can push runs locally: parse a record with the exported `RunRecordSchema` and persist it with `writeRunRecord` from the public API.
- Public API additions: `RunRecordSchema`, `CanonicalTokenRecordSchema`, `ExternalRunFeedSchema`, `writeRunRecord`, `readRunRecord`, `listRunIds`, `listRunRecords`, `registryDir`, and the `RunRecord`/`CanonicalTokenRecord`/`ExternalRunFeed`/`RunSource` types.
- `GET /api/compare` groups runs by `by=experiment,variant` (also `by=workflow,agent`), returning per-group `runs`, `avgTotalTokens`, `avgCostUsd`, `avgDurationMs`, and `successRate`; `GET /compare` renders the same rollups as a sortable table.
- `GET /health` reports the configured run source and its health (`source`, `sourceHealthy`).
- `RunRecord` gained additive provenance fields: `experiment`, `variant`, `workflow`, `source` (`"local"` default, or `"external"`), `producer`, `endedAt`, and `metadata`.
- PTY attach (`POST /api/pty`, `/ws/pty/*`) is refused with `409` for external runs — there is no local process to attach to — and the LIVE button is hidden on external run tiles.
- Report variant grouping: runs recorded with a `variant` on their RunSpec group the comparison table by variant (same experiment/agent); legacy runs without a variant keep the by-agent grouping.

## [0.8.1] - 2026-09-16

### Added

- mcpName registry marker for MCP publication (`io.github.sblattj/agentic-coding-harness`).

## [0.8.0] - 2026-09-15

### Added

- Run-to-directory mode: `driver.run(agent, { ..., outputDir })` and the `runToDirectory()` helper mirror a run into a caller-provided directory (`invocation.json`, `events.jsonl`, `stdout.txt`, `stderr.txt`, `result.json`, `status.json`). `status.json` is written atomically with `{runId, status, updatedAt, eventCount}` and moves `running` to `success`, `error`, `timeout`, `idle-timeout`, or `aborted`. It is persisted on every exit path, including watchdog timeout, idle timeout, abort, and crash (#6).
- Normalized usage and cost on the run result: `result.usage.cost = { costAvailability, reportedCostUsd }`. Claude reports whole-run `total_cost_usd` and opencode sums per-step costs. Codex, gemini, and kiro report `"unavailable"` with `null` (#7).
- Typed sandbox and permission policy: `RunSpec.sandbox = { allowedTools?, disallowedTools?, permissionMode?, mcpConfig?, scrubEnv? }`, translated per adapter. Claude and gemini map all fields, codex maps `permissionMode`, opencode omits it (use `extraArgs`), and kiro folds `allowedTools` into its trust policy. `scrubEnv: true | string[]` strips provider credential environment variables before spawn on every adapter, including kiro ACP (#8).
- Workspace confinement: `createDriver({ confineToWorkspace: true, workspaceRoot })` rejects a `spec.cwd` or `spec.stateDir` that escapes the workspace through `..` or symlinks, before launch (#9).
- Adapter-owned profile validation: `AgentAdapter.validateProfile(spec)`. Kiro validates its config (strict schema, MCP server sanity); claude, codex, gemini, and opencode share CLI-argument checks. Errors fail fast with `INVALID_PROFILE`; warnings are added to `result.warnings` (#9).
- Typed run-options schema: `RunSpecSchema`, `RunResultSchema`, `parseRunSpec`, and the full type surface are exported from the package entry. Invalid specs fail with `INVALID_SPEC` and field paths: non-finite, zero, or negative timeouts are rejected, the budget shape is strict, and models must be pinned where the adapter requires it (kiro ACP `requireModelAck`) (#10).
- `driver.installSignalAbort(runId, signals?)` wires SIGTERM/SIGINT to `driver.abort(runId)` and returns a disposer. The first signal aborts and uninstalls, so later signals keep Node's default behavior (#11).
- Prompt attachment API: `composePrompt(prompt, files, { maxTotalBytes? })` (default 1 MiB cap) returns `{ prompt, manifest }` with per-file `{path, sha256, bytes}`, `promptSha256`, and `totalBytes`. It is wired into `RunSpec.attachments` and `attachmentsMaxBytes`, and the manifest is on `result.attachments` (#12).

## [0.7.4] - 2026-09-14

### Added

- Library entry `dist/index.js` (from `src/index.ts`), wired through package.json `main`/`exports`, exporting `createDriver`, `defaultAdapters`, `ClaudeCodeAdapter`, `KiroAdapter`, `CodexAdapter`, `GeminiAdapter`, `OpenCodeAdapter`, and `VERSION`. `import('agentic-coding-harness')` works as a drop-in replacement for the SDLC runtime patch (#5).
- `RunSpec.timeoutMs` and `RunSpec.idleTimeoutMs` as top-level aliases for `budget.wallMs` and `budget.idleMs` (an explicit `budget.*` value wins). Hitting either resolves `{ exitStatus: 'timeout' }`.
- README section "Use as a library".

### Changed

- Importing the package, or the legacy path `dist/cli/ach.js`, no longer runs the CLI: `main()` runs only when the module is the process entry. `ach` with no arguments still prints usage and exits 1.

### Fixed

- `driver.abort(runId)` out-of-band cancellation now has test coverage; the run settles `aborted`, and an unknown id returns `false`.

## [0.7.3] - 2026-09-14

### Added

- `DriverOptions.onOutput`: a driver-wide tap that receives each chunk of the agent CLI's raw stdout as received.
- `RunSpec.onOutput` / `RunOptions.onOutput`: a per-run tap that overrides the driver-wide default. Non-function values are ignored.
- The tap fires before line parsing for the codex, gemini, opencode, and kiro headless adapters, and claude taps its native spawn path the same way. A throwing tap never breaks a run. Childless transports (kiro ACP, `opencode preferServer`) have no stdout to tap.
- Consumers pinned to 0.7.2 with a byte-range patch to repopulate raw stdout can depend on the published package and drop the patch (#4).

## [0.7.2] - 2026-09-13

### Fixed

- Dashboard feed: Kiro `agent_thought_chunk` deltas now coalesce into their own dim italic reasoning row. Only `agent_message_chunk` text lands in the agent row; before, both were concatenated into one row.
- Dashboard feed: dim advisory rows (`progress`, `modelAck`, `stderrNotice`) no longer close the streamed block, so a heartbeat between chunks no longer splits one message into a row per delta. Message, tool-card, and terminal rows still end the stream.
- `resolveRawTranscript` relocates a run record's absolute `rawTranscript` path under the current `<stateDir>/raw/` when the stored path is gone. Records written before the v0.7.0 rename pointed at `~/.agent-harness/raw/`, so the dashboard backlog and the `harness_run_events` MCP tool returned nothing for those runs.

### Changed

- The vendored Python bundle was rebuilt from this release.

## [0.7.1] - 2026-09-12

### Added

- Node-compatible build and npm packaging, with publish-ready package metadata and an MIT license.
- `ach serve` and `ach web` run on a runtime-agnostic HTTP and WebSocket layer, giving Node parity with Bun.
- `agentic-coding-harness` PyPI wrapper package.

## [0.7.0] - 2026-09-12

### Changed

- **Breaking:** the package `agent-harness` is renamed `agentic-coding-harness`, and the CLI binary `harness` / `agh` is renamed `ach`. There is no compatibility shim.
- Environment variables `AGENT_HARNESS_*` are now `AGENTIC_CODING_HARNESS_*` (state dir, HTTP token, default claude config, and others).
- The state dir `~/.agent-harness` is now `~/.agentic-coding-harness`. To keep prior run history visible, run `mv ~/.agent-harness ~/.agentic-coding-harness`.
- The MCP server name, README, docs, and CLI banner use the new name. The GitHub repo moved to `sblattj/agentic-coding-harness`; the old URL redirects.
- No feature changes relative to v0.6.2.

## [0.6.2] - 2026-09-12

### Fixed

- The terminal grid's per-tile PTY button is renamed from `LIVE` to `TERM ➜`, with the tooltip "spawn a live interactive terminal (PTY)". The bare `LIVE` label read as a run-status badge even when the header pill showed `0 runs live`; the per-tile status dot is now the only liveness signal.

## [0.6.1] - 2026-09-12

### Added

- One shared live feed (`/feed.js`, `HarnessFeed`) renders in `/`, the `/grid` tiles, and the `/trio` drawer: agent/user messages, coalesced output chunks, warnings, usage lines, and exit status. It streams over the existing run websocket and backfills from the persisted transcript.
- Each `tool_call`/`tool_result` pair renders as a card (glyph, name, argument summary, success or failure mark, duration). Click a card to expand the input JSON and the output; failed calls are red with the real error text.
- The Claude adapter persists `tool_use` and `tool_result` blocks from the CLI's JSON stream as `tool_call` and `tool_result` events, so Claude runs show tool spans in the feed and in trio traces.

### Changed

- When a run ends, the feed latches with "— stream ended —" and stays scrollable. The asciinema replay player and its vendor bundle are removed; `/cast` remains for external consumers.
- The v0.6.0 interactive terminals stay: the grid `LIVE` button and the trio `LIVE TERMINAL` tab now sit beside the feed instead of a replay.

### Fixed

- The trio view no longer reserves an empty fatal box.
- Kiro usage rows with all-zero values are skipped in the feed.

## [0.6.0] - 2026-09-12

### Added

- PTY relay (`bun-pty`) for the web dashboard: agents spawn under a real PTY via `POST /api/pty`, `GET /api/pty`, `POST /api/pty/:id/kill`, and `WS /ws/pty/:id`, which provides scrollback catch-up, verbatim live bytes, keystroke injection, and resize (SIGWINCH).
- A `LIVE` button on each grid tile expands to a full-size xterm.js pane running the agent CLI, and the trio view gains a replay / live-terminal toggle.
- PTY sessions carry a `runId`, so the live terminal and the traces, metrics, and logs describe the same run.
- Agents spawned from the dashboard boot non-interactively so they do not stall on a trust prompt: Claude `--dangerously-skip-permissions`, Kiro `--trust-all-tools`, Codex `--full-auto`, Gemini `--yolo`.

### Fixed

- The grid and trio views show Kiro metering credits and no longer report a false $0 for credits-only runs.

## [0.5.2] - 2026-09-12

### Added

- Opt-in `harness run --agent claude --claude-default-config`, also available as env `AGENT_HARNESS_DEFAULT_CLAUDE_CONFIG=1` (the route for the MCP tools and ToolHive) and the adapter option `useDefaultClaudeConfig: true`. The child gets no `CLAUDE_CONFIG_DIR` (an inherited override is dropped too), no per-run config dir is created, and the RunRecord still comes from stdout. The transcript file lands under `~/.claude/projects` instead of the state dir, and concurrent Claude runs share one config, so pair it with sequential runs when isolation matters.

### Fixed

- On a Mac whose Claude Code login is keychain-bound OAuth (no `~/.claude/.credentials.json`), the per-run `CLAUDE_CONFIG_DIR` could not see the token, so every `harness run --agent claude` ended with `Not logged in · Please run /login`, exit 1, and zero tokens. `--claude-default-config` avoids this (#3).

## [0.5.1] - 2026-09-12

### Changed

- `harness serve` now defaults to port 8398 (`harness web` stays on 8399); both previously defaulted to 8399, so a running dashboard blocked the MCP endpoint. `docs/TOOLHIVE.md` is updated.
- A port that is already in use now fails with `serve: port N on HOST is already in use (another harness serve or harness web?); pass --port to choose another` instead of a stack trace.
- The ACP client's `clientInfo.version` now reads `VERSION` from `src/version.ts` instead of a literal.

### Fixed

- A `--model` that Kiro CLI rejects is now a run warning. Kiro CLI 2.21.2's headless lane answers `--model` with `Method not found` and runs its default; the run already recorded `modelAck: "unsupported"` but `warnings` stayed empty. It now carries `kiro: requested model '<m>' was not applied (kiro-cli rejected --model: Method not found); the run used the CLI default`. A session-store model that differs from the request also warns, with one warning per cause and the rejection taking precedence.
- Kiro's `Dynamic registration failed: …` stderr line (OAuth dynamic client registration against an MCP server in `~/.kiro/settings/mcp.json` or the agent's `mcpServers`) becomes a `stderrNotice` step and a warning naming the cause, and the raw `progress` line is kept. Headless only; the ACP transport has no per-line stderr hook. `docs/KIRO.md` gains a "stderr notices" subsection with the remedy.
- `package-lock.json` is bumped along with the other version sites; 0.5.0 had bumped only `package.json` and `src/version.ts`.

## [0.5.0] - 2026-09-12

### Added

- `harness web` serves a browser dashboard with a terminal-grid home at `/grid`: one live terminal tile per run, plus live aggregates (runs live, tokens, estimated spend), driven by the runs WebSocket and per-run streams.
- A per-run Observability Trio at `/trio?run=<id>`, reached through a TRIO button on each tile: span-waterfall traces, stat cards with SVG time-series metrics, and a leveled log console. The panels are synced (clicking a span filters the logs and shades the metric window), and an asciinema replay drawer is included.
- `derive.ts` turns `AgentEvent[]` into spans, cumulative token and cost metrics, and leveled logs.
- New route `/api/runs/:id/observability`; the existing `/`, `/api/runs`, `/cast`, and `/ws` are unchanged.

## [0.4.2] - 2026-09-12

### Added

- CLI flags for the remaining `KiroConfig` keys on `harness run` and `harness preflight --agent kiro`: `--kiro-startup-ms <ms>` (positive integer; anything else is a usage error), `--kiro-require-model-ack` (run only; preflight never sends a prompt), and a repeatable `--kiro-mcp-server '<json>'` taking one `{name, command, args?, env?}` object per occurrence, validated by the same schema as the MCP tool. Invalid JSON or shape names the flag and value in the error. `preflight` forwards `--kiro-startup-ms` and `--kiro-mcp-server` into the handshake.
- Opt-in paid calibration test (`tests/kiro-calibration.test.ts`), skipped unless `KIRO_CALIBRATION=1`. It drives the real CLI once per transport, re-sums `metering_usage[].value` from `~/.kiro/sessions/cli/<id>.json`, and asserts the harness, stream, session-store, and tap credit figures are identical.
- `docs/KIRO.md` gains a "Paid calibration" section and the new flag rows.

### Fixed

- `result.kiro.cliVersion` is now the bare version number (`2.21.2`) on both transports. The headless lane previously reported the raw `kiro-cli 2.21.2` line while ACP reported `2.21.2`. One shared parser, `parseKiroCliVersion`, serves the headless probe and preflight, and falls back to the verbatim output when the version is unparseable.

## [0.4.1] - 2026-09-12

### Added

- The headless Kiro lane (`kiro-cli chat --no-interactive`) forwards `--model`, `--agent`, `--effort`, and `--trust-tools`. The argv passed (minus the prompt) is recorded in `result.kiro.effective.argv` and covered by `configHash`.
- `result.kiro` is populated on the headless lane (`cliVersion`, `transport: 'headless'`, `requested`, `effective`, `nativeSessionId`, `modelAck`, `configHash`). `modelAck` is `unsupported` on the 2.21.x `Method not found` warning and the new `unverified` when the CLI says nothing.
- The native session id is read from the first `runStarted` envelope, so the session store is found and context is derived (`ctx ≈ N tok`).

### Changed

- The headless lane no longer passes an implicit `--trust-all-tools`. With `tools` unset, neither lane passes a trust flag and the native agent config decides.
- The `kiro-cli --version` probe runs concurrently with the spawn and is capped at 3 s (`KIRO_VERSION_PROBE_MS`; adapter option `versionProbeMs`). A binary that hangs on `--version` yields `cliVersion: 'unknown'` instead of holding `wait()` open.
- `docs/KIRO.md` transports table and limitations are rewritten for the headless lane.

### Fixed

- Kiro's own metadata frame (`extra.source: 'native'`) is no longer summed into the tap figure. A tapped headless run previously reported `tap = 2 × stream` and a false disagreement warning; stream, session store, and tap now agree and the registry total is the native figure.
- A credits-only record (`tokensAvailable: false`) is no longer sent to the pricer, removing the spurious `pricing: unknown model "unknown"` warning.
- The MITM record listener is attached synchronously at tap start.
- `package-lock.json` root version corrected (it had been `0.1.0` since the first release).

## [0.4.0] - 2026-09-12

### Added

- Kiro ACP transport (`src/adapters/kiro-acp.ts`, `kiro-acp-launch.ts`): newline-delimited JSON-RPC over `kiro-cli acp` (`initialize`, `session/new`, `session/set_model`, `session/prompt`), with mode and model verified from the `session/new` result. `result.kiro` reports `{ cliVersion, transport, requested, effective, nativeSessionId, modelAck, configHash }`. Permission requests are denied by policy and recorded; abort sends `session/cancel`, then SIGTERM, then SIGKILL; startup is bounded and names the failing phase (#2).
- Typed `kiro` config on `harness_run`, `harness_run_async`, and `RunSpec`, with CLI flags `--kiro-transport`, `--kiro-agent`, `--kiro-engine`, `--kiro-effort`, `--kiro-tools`, and `--kiro-require-mcp-startup`. With `tools` unset on the ACP lane, no trust flag is passed.
- `harness preflight --agent kiro` and the MCP tool `harness_kiro_preflight` check binary/version, auth, agent, model plus `set_model` ack, and MCP state, each reported as `verified`, `failed`, or `unproven`. No prompt is sent.
- Kiro event normalizer (`kiro-events.ts`) for the `runStarted` / `metadata` / `sessionUpdate` / `runFinished` envelopes: tool starts deduplicated by `toolCallId`, results on `completed|failed`, chunks coalesced, `_kiro.dev/*` preserved as non-turn steps, native `stopReason` surfaced.
- `result.usage = { tokens, credits, usd, context }`, each with `available/source/scope/cumulative/complete`. Credits are reconciled to one charge across stream, session store, and MITM tap; a disagreement becomes a warning. Context occupancy is derived (`ctx ≈ N tok`) from `contextUsagePercentage × context_window_tokens`. A Kiro session-store reader (`kiro-session-store.ts`) backfills the effective model.
- `harness web`, a live and replay run dashboard in the browser.
- Langfuse emitter splits multi-model usage events into per-slice generations.
- The MCP server exposes 10 tools.
- `docs/KIRO.md` guide and sanitized kiro-cli 2.21.2 fixtures under `tests/fixtures/kiro/`.

### Changed

- On kiro-cli 2.21.x every token counter in every source is `0`, so tokens render as `n/a` rather than `0`, and USD renders `n/a` rather than `$0.0000`. `--budget-usd` warns that it is unenforceable for Kiro.
- The version now has a single source in `src/version.ts`.

### Fixed

- `harness emit` inherits `sessionId`, `agent`, and `model` from the `RunResult` input.

### Known limitations

- The headless Kiro lane did not yet forward `agent/engine/effort/tools`, still passed `--trust-all-tools`, reported `result.kiro = null`, and did not normalize the new envelopes. Use `--kiro-transport acp`; headless support followed in 0.4.1.
- `--trust-tools` on kiro-cli 2.21.2 did not block a `read`; tool restrictions are recorded per tool from evidence rather than asserted from the flag.
- `mcpServers`, `startupMs`, and `requireModelAck` had no CLI flag yet (MCP and library only); flags followed in 0.4.2.

## [0.3.0] - 2026-09-11

### Added

- `harness serve --http`: Streamable HTTP MCP on loopback (`POST /mcp`, single and batch JSON-RPC), bearer-token auth via `--token` or `AGENT_HARNESS_HTTP_TOKEN` (never argv), unauthenticated `GET /health` readiness, and graceful SIGTERM shutdown. It shares tool implementations with the stdio lane (#1).
- Async job tools: `harness_run_async` returns `{ runId }` promptly; `harness_run_status`; `harness_run_events` (cursor/limit transcript paging); `harness_run_cancel` (in-process abort, live-pid SIGTERM, honest `cancelled:false`). Synchronous `harness_run` is unchanged.
- Job IDs are run-registry IDs (`<stateDir>/runs/<runId>.json`). After a restart, in-flight runs report `interrupted` (pid dead or heartbeat stale); terminal states are preserved; runs are not resumed implicitly.
- Gateway profile: `harness serve --gateway --root <dir> [--max-jobs N] [--max-output-bytes N] [--allow-extra-args ...]` constrains cwd under the root, artifact paths under the state dir, async concurrency, and `extraArgs` (fail-closed allowlist), and disables Langfuse emit. `AGENT_HARNESS_*` env variables mirror the flags.
- Wall-clock and idle run budgets (`wallMs`, `idleMs`) alongside `usd` and `maxTurns`, all applying to async runs.
- `docs/TOOLHIVE.md`: topology, secret forwarding, client configs (Claude Code, OpenCode, Kiro, Codex), host PATH/auth inheritance, restart semantics, and a no-paid-tasks verification path. Linked from the README.

### Changed

- The claude adapter's default `maxTurns` goes from 10 to 250.
- README rewritten with a demo; architecture and token docs updated.

## [0.2.2] - 2026-09-10

### Added

- `harness dash` / `agh dash`: a live terminal dashboard (ANSI alt-screen, `q` quits; `--json` for machine output, `--all` for history). The driver now writes per-run registry records (`<stateDir>/runs/*.json`) with atomic heartbeats carrying token, cost, and credit totals and a last-event preview. The bin gains the `agh` alias.
- Kiro runs surface the bare native session id (in the token record extra and the CLI summary) for grepping `~/.kiro/sessions/`. Harness session IDs are namespaced `kiro-<uuid>`, while Kiro's on-disk sessions are bare UUIDs.

### Fixed

- The `pricing: unknown model "unknown"` warning, which repeated about 8 times per Kiro run, is suppressed for credit-metered records. Costs are unchanged.

## [0.2.1] - 2026-09-10

### Added

- MCP stdio server (protocolVersion 2025-06-18) exposing `harness_run`, `harness_agents`, `harness_report`, `harness_emit`, and `harness_stats` to any MCP client. Configuration is documented in `docs/MCP.md`.

### Fixed

- `harness stats` now counts per-turn usage from driver-run transcripts. A routing condition previously sent `{type:"usage"}` lines past the event parser into the canonical path, where they were discarded. Driver runs contribute to stats without `harness watch`.

## [0.2.0] - 2026-09-10

First tagged release: a cross-agent CLI driver and token/credit meter for Claude Code, OpenCode, Kiro CLI, Codex, and Gemini.

### Added

- Langfuse sink: OTLP ingest with usage and cost details, verified against a live Langfuse v4 instance.
- `harness report`: a single-file HTML trial comparison with token and cost charts and per-agent timelines.
- Kiro MITM auto-tap: per-run credits are captured automatically from the EventStream wire (`meteringEvent`), with a credits parser for the kiro-cli 2.21.2 wire shape and a `KIRO_MITM_DEBUG` frame dump.
- `--extra-args` CLI passthrough for agent-specific flags.
- Pricing coverage, a codex `--model` option, and `stats --state-only`.

### Fixed

- kiro: `--engine v3` is replaced by `--agent-engine v2`. kiro-cli 2.21.2 removed `--engine`, and the old spelling exited with code 2 on every launch. v2 is the default because v3's model-catalog fetch fails under the MITM tap (`ModelRegistryUnavailableError`).
- claude: `--extra-args` are forwarded; the adapter previously dropped them silently.
- claude: multi-model runs are priced per model instead of every model as haiku, which had undercosted opus runs about 5x (one real run went from $0.0214 to $0.1028).

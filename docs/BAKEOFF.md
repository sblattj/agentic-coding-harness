# `ach bakeoff`: methods x builders x runs against one frozen contract

`ach bakeoff` (#281) compares SDLC methods (bare prompting, opsx, spec-kit,
spec-kitty, ...) across agent builders (claude opus, codex, ...) on ONE task.
Every cell is a fresh clone at the same base commit, gets the same contract
text, runs under the same wall-clock bound, and is scored by a hidden
acceptance command the builder never sees. A blind review then grades each
diff without knowing which method or builder produced it, and an HTML page
puts it all side by side.

```sh
ach bakeoff plan.json --dry-run            # list every cell and its launch; launch nothing
ach bakeoff plan.json                      # build, review, page; re-run to resume
ach bakeoff plan.json --only kit:opus:run1 # one cell
ach bakeoff plan.json --phase review --phase page
```

| Flag | Meaning |
|---|---|
| `--dry-run` | Print every selected cell: its id, repo path, where the method version comes from, the prompt file path, and the launch (agent, model, effort, wallMs, extra args, permission mode, env keys). Clones nothing, runs no init, launches nothing. |
| `--only <cellId>` | Run only this cell (`method:builder:runN`). Repeatable. An unknown id is a usage error. |
| `--phase build\|review\|page` | Run only these phases. Repeatable. Default: all three, in that order. |
| `--json` | Print the result (or the dry-run list) as JSON on stdout. Progress goes to stderr. |

Exit codes: `0` every selected cell finished with outcome `done` and, when
the review phase ran in this invocation, every judge ended `success`; `1`
otherwise (a cell timed out, errored, was contaminated, hit a provider limit
or has not run, a judge failed or timed out after its retry, or the
`maxTokens` cap stopped a launch); `2` usage
error (bad flag, bad plan, unreadable plan or contract file, unknown `--only`
id). The `2` follows `ach smoke`. A `--phase page` run does not re-judge, so
its exit code follows the cells only. Also listed in
[EXIT-CODES.md](EXIT-CODES.md#commands-outside-the-run-ladder).

## The plan

```json
{
  "experiment": "issue-281",
  "base": { "repo": "../my-repo", "sha": "<40-hex>", "setup": "bun install --frozen-lockfile" },
  "contract": {
    "issue": 281, "title": "Add the widget",
    "promptFile": "contract.md",
    "acceptanceCmd": "./accept.sh", "smokeCmd": "./smoke.sh", "scoreTimeoutMs": 600000
  },
  "methods": [
    { "id": "bare", "preamble": "" },
    { "id": "kit", "label": "spec-kit", "version": "v1.4.5", "versionCmd": "uvx specify --version",
      "init": "cp -R \"$BAKEOFF_PLAN_DIR/vendor/kit/.\" .", "preamble": "Use /speckit.* commands.",
      "traceGlobs": ["specs/**"], "traceWords": ["spec-?kit"], "markers": ["speckit"] }
  ],
  "builders": [
    { "id": "opus", "agent": "claude", "model": "opus", "effort": "high" },
    { "id": "codex", "agent": "codex", "extraArgs": [], "env": {} }
  ],
  "runs": 2, "wallMinutes": 90, "retries": 1, "parallel": 1,
  "judge": { "agent": "claude", "model": "opus", "effort": "high", "wallMinutes": 30 },
  "globalWatch": ["~/.claude/skills", "~/.codex/prompts"],
  "watch": { "ignore": ["~/.claude/skills/synced/**"], "strict": false },
  "parallelBy": "agent", "maxTokens": 400000000,
  "outDir": "out"
}
```

| Key | Meaning |
|---|---|
| `experiment` | Name; default out dir is `<plan dir>/<experiment>-out`. |
| `base.repo` | Local path (relative to the plan file) or URL of the repo to mirror. |
| `base.sha` | Full 40-char lowercase SHA every cell starts at. Checked with `git cat-file -e <sha>^{commit}` in the mirror. |
| `base.setup` | Shell run in each fresh cell checkout before method init (same env as init). Non-zero exit = cell `error`, no retry. |
| `contract.issue` | Issue number shown on the page. |
| `contract.title` | Shown on the page. |
| `contract.promptFile` | The frozen contract text (relative to the plan file). Read byte for byte, never trimmed. |
| `contract.acceptanceCmd` | Hidden acceptance command (see below). |
| `contract.smokeCmd` | Optional live smoke, same interface, its own column. |
| `contract.scoreTimeoutMs` | Per scoring command, default 600000. |
| `methods[].id` | `[A-Za-z0-9._-]+`, unique. |
| `methods[].label`, `.version` | Shown on the page. |
| `methods[].versionCmd` | Run once at matrix start (HOME = `<outDir>/version-home`); the first non-empty stdout line is the resolved version, stored in `versions.json` and never re-resolved on resume. |
| `methods[].init` | Shell run in the cell checkout before the builder (env below). Non-zero exit = cell `error`, no retry. |
| `methods[].preamble` | Text placed before the contract. `""` for bare. |
| `methods[].traceGlobs`, `.traceWords` | Method artifacts and words stripped / redacted from the blind diff. |
| `methods[].markers` | Name prefixes of skills / commands the method installs; another method's marker seen in a cell fails it as `contaminated`. The union of every method's markers (and `traceWords`) also decides which global changes count (Contamination). |
| `builders[].id` | `[A-Za-z0-9._-]+`, unique. |
| `builders[].agent` | ach agent name (`claude`, `codex`, an agents.d descriptor, ...). |
| `builders[].model`, `.effort` | As `ach run --model` / `--effort`. |
| `builders[].extraArgs`, `.env` | Extra CLI args and env for the builder. |
| `runs` | Repeats per method x builder, >= 1. |
| `wallMinutes` | Per-build wall-clock bound (RunSpec `timeoutMs`), > 0. |
| `retries` | Extra attempts after a timeout or launch error, default 1. |
| `parallel` | Cells at once, default 1 (see contamination below). Ignored with `parallelBy`. |
| `parallelBy` | `"agent"`: one lane per distinct `builders[].agent` (claude, codex, ...). Each lane runs its own cells one at a time in plan (run-major) order, and the lanes run side by side, so two cells of the same agent never overlap. |
| `maxTokens` | Token cap over the whole out dir: builds and judges together, across resumes (summed from every `cell.json` attempt and `results.json` `review.judges` row, plus each launch since). Checked before every build, retry and judge launch; at or above it nothing more launches (in-flight cells finish), the log says `budget stop: <spent> >= <cap>`, `results.json` gets `budgetStopped: true`, and the run exits `1`. Cells never started stay unrun; a later invocation with a higher cap picks them up. `tokensSpent` and `maxTokens` are written to `results.json` and shown in the page header. |
| `judge` | Agent / model / effort / `wallMinutes` (default 30) of the blind reviewer. |
| `globalWatch` | Global dirs diffed around every cell, default `DEFAULT_GLOBAL_WATCH` (src/bakeoff/types.ts). |
| `watch.ignore` | Globs (`~/...` or absolute) of global paths dropped before classifying, default `["~/.claude/skills/synced/**"]` (`DEFAULT_WATCH_IGNORE`). Matched with the blind-set glob rules (`globMatches`); `X/**` also covers `X` itself. Setting it replaces the default. |
| `watch.strict` | `true`: every global change counts as contamination and `ignore` is not applied (the rule before classification). Default `false`. |
| `sandbox` | Cell confinement (Cell sandbox, below): `"auto"` (default: `seatbelt` on macOS, `home` elsewhere), `"seatbelt"` (macOS only; anywhere else is a usage error), `"home"` (a per-cell HOME/XDG and nothing more) or `"off"` (the pre-0.43 behavior: builders get the real HOME; logged as a warning). |
| `outDir` | Output dir (relative to the plan file). |

Cell ids are `<method>:<builder>:run<N>` and run **run-major**: run 1 of every
method x builder, then run 2, so a matrix stopped part-way still covers every
combination once.

## Out-dir layout

```
<outDir>/
  mirror.git/            bakeoff-owned `git clone --mirror` of base.repo (later runs: fetch)
  versions.json          method id -> resolved version
  version-home/          isolated HOME for versionCmd (confined like a cell, version-home.sb)
  cache/                 uv / npm / bun download caches shared by every cell (the only writable dir outside a cell)
  ledger.jsonl           one row per finished cell (written after cell.json)
  progress.log           one line per event: ISO time, cell id, event (tail -f it)
  results.json           BakeoffResults (incl. reviewIncomplete) + a `review` record
  blind/                 blind diffs (A.diff, ...), .key.json (letter -> cell id, mode 0600),
                         work-<letter>/ judge dirs (diff, contract, findings.jsonl), and
                         judge-<letter>/ the judge's sandbox (home, tmp, cache, sandbox/; see Cell sandbox)
  page.html              the self-contained page
  cells/<method>_<builder>_run<N>/
    repo/                the cell checkout (branch bakeoff/<cell dir>, no remote; branches and
                         tags past the base are deleted and the reflog expired, so no ref or
                         reflog entry names a later commit; refs at or before the base stay)
    home/                the cell HOME for setup, init AND the builder (home.attempt-<n>: an earlier attempt's)
    tmp/                 the cell TMPDIR
    bin/                 first on the builder's PATH (shims)
    sandbox/             profile.sb, launches.log, bin/ (agent CLI shims); never writable from inside
    prompt.txt           preamble + contract + the fixed footer
    attempt-<n>.log      clone / setup / init output of attempt n
    diff.patch           `git diff --cached --binary <base>` after `git add -A`
    acceptance.json      BAKEOFF_OUT of the acceptance command
    smoke.json           BAKEOFF_OUT of the smoke command
    cell.json            the CellResult
```

## A cell, step by step

1. Snapshot the `globalWatch` dirs (before anything else runs).
2. Fresh checkout: `git clone --no-hardlinks --no-checkout mirror.git repo`,
   `git checkout -B bakeoff/<cell> <sha>`, `git remote remove origin` (the
   builder runs with bypassed permissions and real `gh` auth, so there is no
   push target), local `user.name bakeoff` / `user.email bakeoff@localhost`.
   `git rev-parse HEAD` must equal `base.sha` (recorded as `baseSha`).
3. `base.setup`, then `method.init`, both via `/bin/sh -c` in the checkout, inside
   the cell sandbox, with:
   - `HOME=<cell>/home`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`,
     `XDG_STATE_HOME` under it, `TMPDIR=<cell>/tmp` (global installers land in
     the cell, not your home);
   - `UV_CACHE_DIR`, `npm_config_cache` and `BUN_INSTALL_CACHE_DIR` pointing
     at `<outDir>/cache` (one download per run, shared by the cells; with
     `sandbox: "off"`, the real caches);
   - `BAKEOFF_CELL_DIR` (the checkout), `BAKEOFF_CELL_HOME`, `BAKEOFF_CELL_BIN`,
     `BAKEOFF_BUILDER_AGENT` (claude, codex, ...), `BAKEOFF_PLAN_DIR` (the plan
     file's absolute dir: copy vendored files from there);
   - `PATH` = `<cell>/bin` then your PATH.
4. The prompt: `preamble + "\n\n" + contract + "\n\n" + footer`, where the
   footer says to leave the work in the checkout (working tree or a commit on
   the current branch), not to push, create remotes or open PRs, and not to
   touch files outside the checkout. The contract bytes are identical in
   every cell.
5. The builder launches through the ach Driver with `cwd` = the checkout,
   `timeoutMs` = `wallMinutes * 60000`, a 5000-turn cap (claude's default 250
   would end long builds as `turn_limit`), the cell HOME (logins are seeded
   read-only, see Cell sandbox), PATH with the agent shims then `<cell>/bin`
   first, the `BAKEOFF_*` vars, and no permission prompts:
   - claude: `--permission-mode bypassPermissions`,
     `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` (subagents are awaited), and the
     default Claude config (`AGENTIC_CODING_HARNESS_DEFAULT_CLAUDE_CONFIG=1`,
     since a per-run config dir cannot see a keychain login);
   - codex: `--dangerously-bypass-approvals-and-sandbox`.
6. Contamination checks (below), the diff, tokens, then scoring.

## Cell sandbox

A method installer is third-party code, and so is whatever a builder runs. A
per-cell `HOME` alone does not stop a write to an absolute path, a symlink out
of the checkout or the passwd-database home (`getpwuid`, which Python's
`Path.home()` falls back to and Node's `os.userInfo()` reads). Before 0.43 the
builder also got the REAL HOME, so a method CLI the builder called could
install itself into your `~/.claude`, `~/.codex`, `~/.agents` and `~/.kittify`.
That happened (#296).

With `sandbox: "seatbelt"` (the macOS default) every process a cell starts
runs under `sandbox-exec` with a deny-by-default WRITE policy
(`renderProfile`, src/bakeoff/sandbox.ts):

- writes are allowed only under the cell dir, `<outDir>/cache` and a few
  `/dev` nodes; `<cell>/sandbox` and `repo/.git/hooks` stay denied inside the
  cell (no rewriting the policy or the shims, no hook that runs later outside);
- reads are open (the builder still needs its toolchain and your logins);
- unix sockets under your home, `/private/tmp/cc-socks`, tmux and the Docker
  socket are denied (no driving another session or the container daemon);
- the policy covers setup, init, the builder, the versionCmd, the harness's
  own `git add` / diff and the acceptance and smoke commands.

**How the builder gets in.** Adapters start an agent by its bare name. The
cell puts shims for every agent CLI found on PATH (`claude`, `codex`, `agy`,
`gemini`, `opencode`, `kiro-cli`, `prime-agent`, `copilot`, `cursor-agent`)
first on the builder's PATH. A shim logs one line to `sandbox/launches.log`,
drops the parent session's variables (`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`,
`TMUX`, `SSH_AUTH_SOCK`, `DOCKER_HOST`, `ANTHROPIC_API_KEY`, ...) and execs
the real CLI under `sandbox-exec`. **Fail closed:** a builder whose launch did
not go through its shim (for example an absolute `*_BIN` override) fails the
cell with `sandbox: the builder did not start through the cell sandbox`, and
a builder agent with no CLI on PATH is an infrastructure error.

**Logins, read-only.**

- claude: the OAuth access token is read from the keychain item
  `Claude Code-credentials` (or `~/.claude/.credentials.json`) and passed as
  `CLAUDE_CODE_OAUTH_TOKEN`; it is never written to disk. A token that expires
  before the wall is noted in `sandbox.notes`.
- codex: `auth.json` is copied into `<cell>/home/.codex` (mode 600) with the
  refresh token blanked, so a refresh inside the cell can never rotate your
  real login; the copy is deleted when the builder returns. A very long build
  may outlive its access token.
- agy: `<cell>/home/Library/Keychains` links to your keychains; the policy
  keeps them read-only. That deny is quiet (#303): the keychain library tries
  to write a `login.keychain-db.sb-*` shadow file whenever agy touches its
  stored login, and those expected denials are not listed in `violations`.
  Every other write outside the cell is still reported.
- agy self-update is off in every cell (#303): the shims export
  `AGY_CLI_DISABLE_AUTO_UPDATE=true` (agy honours only the literal `true`), so
  agy never probes or rewrites its install dir from inside a cell. Update agy
  outside the bakeoff (`agy update`).

**agy preflight (#301).** When any pending cell's builder, or the judge, is agy,
the run first runs `ach preflight --agent agy` once per agy model, against a
probe HOME under `<outDir>/cache` seeded the way a cell HOME is (the real HOME
with `sandbox: "off"`): the binary, the keychain link (macOS), the sign-in
(`agy models`, no prompt) and the model. A failed check stops the run before
any cell starts, with the failed checks and their fixes in the error, instead
of every agy cell failing late inside its run. The probe runs with ach's own env, outside the
cell's Seatbelt policy and builder env, so a cell can still fail on something
the probe could not see; a green probe is about setup, not the cell.

**What the record shows.** `cell.json` carries `sandbox`: `mode`, `tag`,
`profile`, `shims`, `launches` (shim starts), `violations` (denials reported by
the kernel: process, operation, target, count) and `caught` (global agent dirs,
such as `~/.claude/commands`, that an installer created inside the cell HOME,
which is where they would have gone in your home). A cell with violations
gets a warning and a `sandbox blocked N operation(s)` log line. Denials are BLOCKED every time
but LOGGED only best effort: the kernel reports through the unified log, and
some writers (seen: Homebrew Python and fnm Node) are blocked without a
report. `caught` is the deterministic part.

**Not covered.** Reads are open, so a builder can read anything you can.
Network is open. AppleEvents (`osascript`) and the data-protection keychain
(reached through `secd`) are other processes and are not confined. Builders
and judges no longer see your global skills, commands and `CLAUDE.md`, which
is the point: every cell starts equal and every review is graded the same. With `sandbox: "home"` (Linux and Windows) only the HOME,
XDG and TMPDIR redirection applies; absolute paths and the passwd home are
not confined there.

**Judges get the same sandbox (#298).** Before 0.44 the blind-review judges
ran under your real HOME: they saw your global skills (a review confound) and
nothing stopped or logged their writes. Now each judge attempt gets its own
cell at `blind/judge-<letter>/`, beside its work dir so the judge's cwd still
holds only the diff and the contract:

- a throwaway HOME / XDG / TMPDIR / CODEX_HOME / package cache there, holding
  only the login its agent needs, seeded by read as for a builder; the codex
  `auth.json` copy is also write-denied by the policy and deleted afterwards;
  `CLAUDE_CONFIG_DIR` is dropped (it would point claude at your real config);
- the judge CLI starts through the cell shim, under a policy that allows
  writes only below `judge-<letter>/` and `work-<letter>/`; a judge that did
  not start through its shim fails closed (`sandbox: the judge did not start
  through the judge sandbox`), its findings are deleted and its letter goes in
  `reviewIncomplete`; a judge agent with no CLI on PATH is not launched;
- `results.json` `review.judges[].sandbox` records it like a cell:
  `violations` (absolute-path writes the kernel denied; best effort) and
  `caught` (the watched agent dirs and every new top-level entry the judge
  wrote in its HOME, such as `~/.claude.json`, which is where those writes
  would have gone in your home). Denials also get a `judge <letter>: sandbox
  blocked N operation(s)` log line.

`sandbox: "off"` keeps the old behavior for judges too. On resume, a letter
whose last `success` row has no `sandbox` record (judged unconfined, before
0.44) is judged again.

## Retry and resume

| Attempt ends | Outcome | Retry? |
|---|---|---|
| `success` | `done` | no |
| `timeout` | retried from a FRESH checkout, up to `retries`; then `timeout` | yes |
| launch threw / `unavailable` | retried, then `error` | yes |
| any other non-success (`error`, `turn_limit`, ...) | `error` | no |
| a provider usage / rate limit (src/core/provider-limit.ts) | `provider-limit` | no retry used; the cell runs again on the next invocation |
| setup or init failed | `error` (`contaminated` if it also changed a watched global dir) | no (deterministic) |
| contamination seen | `contaminated` | no |

Every attempt is kept in `cell.json` `attempts` with its tokens, including the
attempts of an earlier provider-limit invocation. On a new invocation a cell
whose last ledger row is `done`, `timeout`, `error` or `contaminated` is
skipped (loaded from `cell.json`); `provider-limit` cells and cells with no
row run. A process killed mid-cell leaves no ledger row, so the cell runs
again.

**Re-classified on resume.** A finished `done`, `timeout` or `contaminated`
cell is re-checked first: its stored global lines (`globalNew`, `unrelated`
and `outsideCell`) are classified again with the CURRENT plan's markers,
`traceWords` and `watch` settings, together with its stored `foreign` hits.
When the verdict flips, nothing is rebuilt:

- contaminated -> clean: the outcome comes from its last attempt (`done`, or
  `timeout` with partial work), acceptance and smoke run on the existing
  `repo/`, and `cell.json` is rewritten;
- clean -> contaminated: the outcome becomes `contaminated`.

Either way the cell's `warnings` get `re-classified on resume` and the ledger
gets a row with `"event": "rescored"` and `from`. A changed split with the same
verdict only updates the `globalNew` / `unrelated` / `outsideCell` lists. A
line keeps the attribution it got when it was seen: an `outsideCell` line that
now matches a marker moves to `globalNew` (contaminated); a `globalNew` line
that no longer matches goes to `unrelated`, since it was never attributed.

Timeout cells are still scored: their partial work counts, and the cell's
`warnings` say `scored partial work (the build timed out)`.

`error` holds real errors only (setup / init / checkout failed, the builder's
exit status, a failed diff). Notes that do not fail a cell go in `warnings`
(`work left on branch X`, `scored partial work ...`, the `parallel > 1`
global-diff caveat, `N global changes outside the methods (see
contamination)`, `re-classified on resume`, `budget stop: retry not
launched ...`); the page shows them as a muted line under the cell id in
the per-run table.

## Diff

After the final attempt: `git add -A`, then `git diff --cached --binary
<baseSha>` into `diff.patch`, which catches committed, uncommitted and
untracked work. `diffStats` comes from `--numstat`. Branches the builder made
with commits not in HEAD are named in `warnings` as `work left on branch X`;
they are never merged or checked out. `git add -A` touches only the index:
the diff and the acceptance / smoke commands see the checkout exactly as the
builder left it (its final HEAD plus working tree), so work that exists only
on a side branch is not scored. The page says so in that cell's per-run row
and its grid defects line: `work on side branch X not on HEAD`.

## Tokens

Each attempt calls `measureTranscripts` (src/bakeoff/measure.ts) with the
agent, session id, the cell checkout as cwd, the RunRecord's raw transcript,
the attempt's time window and the requested effort; it folds in subagent
transcripts. The RunResult token totals are kept beside it as
`recordTokens`, a control.

Sources per builder (every adapter in the registry, #313). `source` on the
measure says which kind it is: `host` is the builder CLI's own session
store, independent of ach; `ach-raw` sums the run's canonical `usage` events
in ach's raw log (`raw/<agent>-<session>.jsonl`, lines of other runs of a
resumed session skipped by `ach_chain.run`, placeholder records with
`extra.tokensAvailable: false` never counted). An `ach-raw` measure holds the
same numbers as `recordTokens`, so it is not an independent check. Reasoning
always sits inside `output` (added in where the host keeps it separate).

| builder | source | what it reads | effort |
|---|---|---|---|
| claude | host | project jsonl + `subagents/*.jsonl`, deduped by `message.id` | assistant `effort`, api-request config |
| codex | host | rollouts + spawned sub-agent rollouts | `turn_context` |
| agy | ach-raw | Antigravity keeps no plain-text transcript | none reported |
| opencode | host | `opencode.db` `session` rows (`<home>/.local/share/opencode`, or `$XDG_DATA_HOME` for the operator's own HOME): the run's root session (native `ses_` id from the raw log's `session` event or the record, else the top-level session of the cwd in the time window) plus every child session (`parent_id`, task-tool sub-agents, which ach's raw log never sees). Two top-level sessions in one cwd and window are never summed: the measure falls back to ach-raw with a note. `tokens_reasoning` is added to `output`. Needs the `sqlite3` CLI; without the db it falls back to ach-raw | `model.variant` |
| gemini | ach-raw (killed run: host) | gemini's own per-model result stats, which ach keeps verbatim in the raw log (`usage.extra.raw.models`): every model, including the CLI's routing and compression calls on other models (often most of the spend). `total_tokens` is the one consistent field (`input_tokens` includes `cached` for some models and not for others, and for some the slices add up to more than the total), so each model's total is its `total_tokens`: output and cache read as reported, uncached input clamped to what is left, thoughts the rest (since 0.46.0 ach's run record counts gemini the same way, #314). A run killed before its result line has no stats: then the measure reads the chat log `<home>/.gemini/tmp/*/chats/session-*.jsonl` (rewritten messages deduped by id, last wins, plus `chats/<sessionId>/*.jsonl` sub-agents), which holds the builder model's turns only, and `notes` says so | none reported |
| copilot | host | `<home>/.copilot/session-state/<sessionId>/events.jsonl`: the last `session.shutdown` `modelMetrics` minus the last shutdown before the attempt started (a resume; the counts are cumulative). Cache slices are split out of `inputTokens` | `session.model_change` `reasoningEffort` |
| prime | host | `<home>/.prime/agent/sessions/<sessionId>.jsonl` assistant `usage` plus `session-artifacts/<sessionId>/**/*.jsonl` child sessions | `thinking_level_change` |
| cursor | ach-raw | cursor's `store.db` keeps no token counts; the raw log holds its single `result.usage` | none |
| null | ach-raw | the test adapter's synthetic usage | none |
| agents.d descriptors | ach-raw | a `metering: "tap"` descriptor's usage records | none |
| kiro, kiro-ide | **none** | no token counts anywhere (usage records are `tokensAvailable: false` or zeros; only credits) | none |

A host-store builder falls back to ach-raw when its store has no matching
session. **No token data is never a zero:** for kiro, kiro-ide and a
`metering: "none"` descriptor the attempt gets `tokensUnavailable: {reason,
credits?}` instead of `tokens` (kiro's credits summed over the run), the
page shows `n/a (no token data, N credits)`, and progress lines print
`tokens=n/a`, and the effort check does not count such an attempt as bad. A
cell whose attempts are only partly measured shows the sum marked
`partial`; hovering a tokens cell shows its `source` caveat and `notes`. Budgets (`maxTokens`) still add `recordTokens` for such
attempts, so an unmeasured builder can not hide spend it did report.

**Advisor.** Claude builders run with the user's advisor model when one is
configured. Its calls show up as `usage.iterations[]` entries of type
`advisor_message` (with their own `model`). They are part of `total`, and are
also split out by TYPE (never by model name): `advisor` is their sum,
`excludingAdvisor` is `total - advisor`, and `advisorModels` lists their
models. Codex has no equivalent (`advisor` is 0). The page shows per-run
`advisor tokens` and `tokens minus advisor` columns, both means in each grid
cell's token line, and a header line naming the advisor model.

## Acceptance and smoke commands

Both run via `/bin/sh -c` in their own process group, cwd = the plan file's
dir, with `BAKEOFF_CELL_DIR` (the cell checkout), `BAKEOFF_PLAN_DIR` and
`BAKEOFF_OUT` (a JSON path). The command writes

```json
{"checks":[{"id":"cli-flag","ok":true,"detail":"optional"}]}
```

to `BAKEOFF_OUT`. Its exit code is ignored. A missing or invalid `BAKEOFF_OUT`
is status `error`; past `scoreTimeoutMs` the whole group is killed and the
status is `timeout`. Background processes still alive when the shell exits are
killed too. `passed` / `total` count the checks.

## Contamination

The cell sandbox blocks writes outside the cell; these checks remain as the
second line (and the only one with `sandbox: "home"` or `"off"`).

- **Global installers.** Each `globalWatch` dir (with `~/` expanded) is
  snapshotted before the cell (before setup and init) and after the builder:
  the dir itself and its entries at depth 1 and 2, each as path -> (type,
  size, mtime) for a file or link, and (type, mtime) for a dir (a dir's size
  is filesystem noise; its mtime moves when a direct entry is added, removed
  or renamed). A symlinked dir also carries its target dir's mtime. Every
  difference is a line with a prefix: `+ ~/.x` added, `~ ~/.x` modified,
  `- ~/.x` removed.
  **Classification (paths only, never file contents).** A line matching a
  `watch.ignore` glob is dropped. Otherwise it is METHOD-RELATED when some path
  segment below HOME (for a watched dir outside HOME: below the watched dir's
  parent) starts with a marker from the union of every method's `markers`, or
  matches any method's `traceWords` regex, case-insensitive. Related lines go
  to `contamination.globalNew` and make the cell `contaminated`. The rest go to
  `contamination.unrelated` (another session, a host sync) and only add the
  warning `N global changes outside the methods (see contamination)`. With
  `watch.strict: true` every line is related, as before classification.
  **Attribution (#304).** When the attempt ran under the `seatbelt` write
  policy, a non-marker line whose path (realpath, so a symlinked watch dir
  counts) is outside every root the policy lets the cell write (the cell dir,
  `<outDir>/cache`) cannot be the cell's: the kernel denies that write. Such a
  line goes to `contamination.outsideCell` instead, with no cell warning and
  only a log line; the page lists all of them once, collapsed, as `N global
  changes by other processes during the run (outside every cell; not
  counted)`. This is what another session editing `~/.claude/skills` during a
  run looks like. A marker or traceWord line is never moved: it stays in
  `globalNew` and contaminates the cell whoever wrote it (an unconfined route
  such as AppleEvents is not covered by the policy). With `sandbox: "home"` or
  `"off"`, or when the sandbox was not prepared for that attempt, nothing proves
  who wrote a line, so it stays in `unrelated` as before.
  **Depth limit:** nothing below depth 2 is recorded. Adding or removing an
  entry at depth 3 still shows, as `~` on its depth-2 dir (that dir's mtime);
  an in-place edit of a file at depth 3 or deeper is NOT seen. A host CLI that
  touches a watched dir on every start (for example writes a cache file into
  it) would mark every cell contaminated: drop that dir from `globalWatch`. The default list
  watches skill / command / agent dirs, never all of `~/.codex` (sessions and
  logs change on every run).
- **Foreign markers.** Any marker of a method OTHER than the cell's own, seen
  in the names the host listed at session start (`TokenMeasure.visibleNames`)
  or as a path-name prefix under the checkout's `.claude/`, `.agents/` or
  `.codex/`, lands in `contamination.foreign` as `<method>:<name>` and makes the
  cell `contaminated`. A name that also matches one of the cell's own markers
  at least as long is not foreign (own `spec-kitty` vs foreign `spec-kit`).
- With `parallel > 1` another cell may have written a global entry; the cell
  is still marked contaminated (its builder could have seen it) and
  `warnings` carries a note. Default `parallel` is 1.

Contamination is logged loudly (`!!! CONTAMINATED <cell>`) and is final for
the builder (no retry), but the verdict is re-checked on resume (above).
A contaminated cell whose builder ran is still scored (acceptance and smoke):
the page shows its score in the per-run table and keeps it out of the grid,
the ranking and the checks matrix. Unrelated lines are listed in the
contamination section under a muted `outside the methods (not counted)`
subhead; `outsideCell` lines (another process, #304) get one collapsed line
for the whole run below it, never a per-cell row.

## Blind review

The review phase takes every cell with outcome `done` or `timeout` and a
non-empty diff, builds the blind set (src/bakeoff/blind.ts: shuffled letters,
method artifacts and trace words stripped), and launches one judge per
letter through the same Driver, with cwd `blind/work-<letter>/` holding ONLY
copies of that letter's diff and the contract. Findings are parsed, each one
verified against the cell's final tree (the quote must be at or near
`file:line`), unblinded with the key, and written to `results.json`
(`findings`, `blindKey`, `reviewIncomplete`, and `review.judges` with one row
per judge attempt and its tokens).

A judge that ends `timeout`, `unavailable` or with a launch error is retried
from a fresh `work-<letter>/` up to `retries` times (the builders' setting,
default 1). A judge still not `success` after that (or stopped by a provider
limit) is logged as `!!! JUDGE FAILED`, its letter goes in
`reviewIncomplete`, the run exits `1`, and the page shows `review incomplete:
letter X` in that cell's grid and per-run rows and under Defects instead of
0 findings.

Resume: when `blind/.key.json` exists, covers exactly the same set of cell
ids as the eligible cells, and no cell's `diff.patch` is newer than its
`blind/<letter>.diff`, the key and the blind diffs are reused (same letters,
same files). Then a letter whose last `review.judges` row is `success` and
whose `work-<letter>/findings.jsonl` exists is skipped: its findings are
re-read and re-verified from that file. Only the other letters are judged
again. A clean judge that wrote nothing gets an empty `findings.jsonl`, so it
is skipped too. If the cell set changed (or a cell was rebuilt), the blind set
is rebuilt with new letters, every `work-*` dir is removed, and every letter
is judged.

## The page

`renderPage` (src/bakeoff/page.ts) turns `results.json` into a
self-contained `page.html`. Its header carries the confounds: the advisor
line for claude builders, and `token cap: <spent> spent of <cap>` (plus a
`budget stop` note) when `maxTokens` is set.

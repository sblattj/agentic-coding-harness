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
or has not run, or a judge failed or timed out after its retry); `2` usage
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
| `methods[].markers` | Name prefixes of skills / commands the method installs; another method's marker seen in a cell fails it as `contaminated`. |
| `builders[].id` | `[A-Za-z0-9._-]+`, unique. |
| `builders[].agent` | ach agent name (`claude`, `codex`, an agents.d descriptor, ...). |
| `builders[].model`, `.effort` | As `ach run --model` / `--effort`. |
| `builders[].extraArgs`, `.env` | Extra CLI args and env for the builder. |
| `runs` | Repeats per method x builder, >= 1. |
| `wallMinutes` | Per-build wall-clock bound (RunSpec `timeoutMs`), > 0. |
| `retries` | Extra attempts after a timeout or launch error, default 1. |
| `parallel` | Cells at once, default 1 (see contamination below). |
| `judge` | Agent / model / effort / `wallMinutes` (default 30) of the blind reviewer. |
| `globalWatch` | Global dirs diffed around every cell, default `DEFAULT_GLOBAL_WATCH` (src/bakeoff/types.ts). |
| `outDir` | Output dir (relative to the plan file). |

Cell ids are `<method>:<builder>:run<N>` and run **run-major**: run 1 of every
method x builder, then run 2, so a matrix stopped part-way still covers every
combination once.

## Out-dir layout

```
<outDir>/
  mirror.git/            bakeoff-owned `git clone --mirror` of base.repo (later runs: fetch)
  versions.json          method id -> resolved version
  version-home/          isolated HOME for versionCmd
  ledger.jsonl           one row per finished cell (written after cell.json)
  progress.log           one line per event: ISO time, cell id, event (tail -f it)
  results.json           BakeoffResults (incl. reviewIncomplete) + a `review` record
  blind/                 blind diffs (A.diff, ...), .key.json (letter -> cell id, mode 0600),
                         work-<letter>/ judge dirs (diff, contract, findings.jsonl)
  page.html              the self-contained page
  cells/<method>_<builder>_run<N>/
    repo/                the cell checkout (branch bakeoff/<cell dir>, no remote; branches and
                         tags past the base are deleted and the reflog expired, so no ref or
                         reflog entry names a later commit; refs at or before the base stay)
    home/                isolated HOME for setup + init
    bin/                 first on the builder's PATH (shims)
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
3. `base.setup`, then `method.init`, both via `/bin/sh -c` in the checkout with:
   - `HOME=<cell>/home`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`
     under it (global installers land in the cell, not your home);
   - `UV_CACHE_DIR`, `npm_config_cache` and `BUN_INSTALL_CACHE_DIR` pointing
     at the REAL caches (no re-download per cell);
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
   would end long builds as `turn_limit`), the REAL HOME (logins), PATH with
   `<cell>/bin` first, the `BAKEOFF_*` vars, and no permission prompts:
   - claude: `--permission-mode bypassPermissions`,
     `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` (subagents are awaited), and the
     default Claude config (`AGENTIC_CODING_HARNESS_DEFAULT_CLAUDE_CONFIG=1`,
     since a per-run config dir cannot see a keychain login);
   - codex: `--dangerously-bypass-approvals-and-sandbox`.
6. Contamination checks (below), the diff, tokens, then scoring.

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

Timeout cells are still scored: their partial work counts, and the cell's
`warnings` say `scored partial work (the build timed out)`.

`error` holds real errors only (setup / init / checkout failed, the builder's
exit status, a failed diff). Notes that do not fail a cell go in `warnings`
(`work left on branch X`, `scored partial work ...`, the `parallel > 1`
global-diff caveat); the page shows them as a muted line under the cell id in
the per-run table.

## Diff

After the final attempt: `git add -A`, then `git diff --cached --binary
<baseSha>` into `diff.patch`, which catches committed, uncommitted and
untracked work. `diffStats` comes from `--numstat`. Branches the builder made
with commits not in HEAD are named in `warnings` as `work left on branch X`;
they are never merged.

## Tokens

Each attempt calls `measureTranscripts` (src/bakeoff/measure.ts) with the
agent, session id, the cell checkout as cwd, the RunRecord's raw transcript,
the attempt's time window and the requested effort; it folds in subagent
transcripts. The RunResult token totals are kept beside it as
`recordTokens`, a control.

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

- **Global installers.** Each `globalWatch` dir (with `~/` expanded) is
  snapshotted before the cell (before setup and init) and after the builder:
  the dir itself and its entries at depth 1 and 2, each as path -> (type,
  size, mtime) for a file or link, and (type, mtime) for a dir (a dir's size
  is filesystem noise; its mtime moves when a direct entry is added, removed
  or renamed). A symlinked dir also carries its target dir's mtime. Every
  difference lands in `contamination.globalNew` with a prefix: `+ ~/.x`
  added, `~ ~/.x` modified, `- ~/.x` removed. Any entry makes the cell
  `contaminated`.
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

Contamination is logged loudly (`!!! CONTAMINATED <cell>`) and is final.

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
self-contained `page.html`.

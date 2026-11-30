# Contract: `ach stats --yield` (issue #49, yield metric)

This is the frozen behaviour contract for issue #49. Implement exactly what is written here. Behaviour is checked by automated black-box tests running `ach stats --yield --json --state-only` (and a few variants listed in section 9) against fixture git repos and a fixture state dir. Anything not pinned here is your choice, but every numbered rule below is tested.

## 0. The ask (restated from #49)

`ach` meters every run the same way whatever happened to its work. `exitStatus` says `success` even when every change was reverted an hour later. Nothing in `src/` looks at git after a run, so "spend per useful change" cannot be answered. #49 adds a read-only, read-time git classification of each run's commits:

- `productive`: the run's commits are on the repo's default branch (also via squash merge, rebase or cherry-pick).
- `reverted`: a revert of the run's commits exists.
- `abandoned`: the run's commits are gone from every branch (or the run made none).
- `unknown`: no repo, missing directory, no default branch, git failure, or work that is still pending. Always shown, never guessed.

Output: a yield table (spend per class plus spend per productive run) and, with `--json`, a `yield` object that carries the inputs (commit shas, method) so every verdict can be audited. Classification happens at stats time, so running it again after a merge lands reclassifies old runs.

Out of scope for this contract: the `/compare` rollup column and HTML reports. Do not change them.

## 1. CLI surface

1.1 New boolean flag `--yield` on `ach stats`, parsed with the existing `parseArgs` options table in `cmdStats` (`src/cli/ach.ts`), like `--json` and `--state-only` (default `false`). Add it to the `ach stats` usage text in the help.

1.2 Without `--yield`, `ach stats` output (text and `--json`) is unchanged. In particular the `--json` document has no `yield` key.

1.3 With `--yield --json`, the existing `--json` document is printed exactly as today, with one extra top-level key `yield` (section 7). Every existing top-level key that would appear without `--yield` still appears with `--yield`.

1.4 With `--yield` and no `--json`, the existing text output is printed as today and then the yield table (section 8).

1.5 Exit code: `--yield` does not change the exit code logic. With the default `--exit-codes` mode the command exits `0`, including when some or all runs are `unknown`.

1.6 `--state-only` keeps its current meaning (skip machine transcript dirs). Yield only reads the run registry (`<stateDir>/runs/*.json`) plus git, so `--state-only` does not change the yield result.

1.7 The run filters `ach stats` already applies to its `runs` array also select the yield runs (section 2): the time window from `--since`/`--until`/`--days`/`--last` applied to `startedAt` (`[since, until)`, same `inWindow` as today), `--agent`, `--project`, `--origin`, and every `--state-dir` merged.

## 2. Eligible runs

2.1 A run is eligible when its record is in the registry scan `cmdStats` already does, passes the filters in 1.7, has `source !== "imported"`, and `effectiveStatus(rec) !== "running"` (`src/core/registry.ts`; a live run is skipped, while a dead `running` record, which reads as `interrupted`, is eligible).

2.2 Every eligible run appears exactly once in `yield.runs`, whatever its class. No run is dropped for lack of git data.

2.3 `yield.runs` is sorted by `startedAt` descending, ties broken by `runId` ascending.

## 3. Repo, window, and default branch

All git commands below run as `git -C <dir> ...`. Run git with `GIT_OPTIONAL_LOCKS=0` in its environment. Times: `startedAt`, `updatedAt` and `endedAt` are ms epoch. Git committer dates (`%ct`) are whole seconds.

3.1 Repo resolution, first match wins:
  1. record has no `cwd` (absent or empty): `unknown`, reason `no-cwd`.
  2. `cwd` does not exist on disk: `unknown`, reason `cwd-missing`.
  3. `git -C <cwd> rev-parse --show-toplevel` fails: `unknown`, reason `not-a-repo`. Otherwise its output is the repo root (`repo` in JSON). A `cwd` in a subdirectory of a repo uses that repo.

3.2 Run window: `startMs = startedAt`; `endMs = endedAt ?? updatedAt ?? startedAt` (an `endedAt` wins even when `updatedAt` is later). In seconds: `startSec = floor(startMs / 1000)`, `endSec = ceil(endMs / 1000)`. A commit is in the window when `startSec <= ct <= endSec`: both edges INCLUSIVE, clock-skew tolerance 0. Example: `startedAt = 1740823200500` gives `startSec = 1740823200`, so a commit at `ct = 1740823200` is in; `updatedAt = 1740826800200` gives `endSec = 1740826801`, so `ct = 1740826801` is in and `1740826802` is out.

3.3 Default branch `D`, first that exists wins:
  1. `git symbolic-ref -q refs/remotes/origin/HEAD` names a ref that resolves to a commit (e.g. `refs/remotes/origin/develop`),
  2. `refs/heads/main`,
  3. `refs/heads/master`.
  None exists: `unknown`, reason `no-default-branch`. The reported name (`defaultBranch`) is the ref with `refs/heads/` or `refs/remotes/` stripped: `origin/develop`, `main`, `master`. The run's own `branch` and `commit` fields are NOT used for classification (most real records lack them; a detached-HEAD run is classified like any other).

3.4 Any other git command failing for a resolved repo: `unknown`, reason `git-error`.

3.5 No git command may write to the repo (section 6).

## 4. Commit attribution

4.1 Candidate commits are exactly the output of
`git log --all --reflog --no-merges --format='%H %ct'`
(every ref, `HEAD`, and every reflog entry, so the commits of a deleted branch are still found through the `HEAD` reflog; merge commits, i.e. 2+ parents, never count). You may compute the same set another way (and cache it per repo), but the set must be identical.

4.2 The run's attributed commits `A` = candidates whose `ct` is in the run window (3.2). Shas are full 40-character lowercase hex. Each sha appears once.

4.3 Windows are independent: when two runs' windows overlap, a commit in both windows is attributed to both runs. Runs with non-overlapping windows in the same repo split commits by window; a commit between them belongs to neither.

4.4 Attribution does not look at author, branch, or message. A commit in the window counts even when it is a revert commit or a commit that lands another commit.

## 5. Classification

Definitions, for a repo with default branch `D`:

- `pid(X)`: first field of `git diff-tree -p --root --no-renames --no-commit-id X | git patch-id --stable`. Empty output (an empty commit) means X has no patch id and never matches.
- `inv(X)`: first field of `git diff --no-renames X X^ | git patch-id --stable` (for a root commit X, diff X against the empty tree `4b825dc642cb6eb9a060e54bf8d69288fbee4904`).
- `Landing pool P`: `git rev-list --no-merges D` restricted to commits with `ct >= startSec`.
- `Revert pool Q`: `git rev-list --all --no-merges` (refs and `HEAD` only, NO reflog) restricted to commits with `ct >= startSec`.

5.1 Landed. For each `C` in `A`, in this order:
  1. reachable: `git merge-base --is-ancestor C D` succeeds. Landing set `L(C) = {C}`.
  2. patch-id: some `X` in `P` has `pid(X) == pid(C)` (rebase and cherry-pick land this way). `L(C)` = `{C}` plus every such `X`.
  3. squash: let `U` = commits of `A` not landed by 1 or 2. If `U` has 2+ commits and is one linear chain (exactly one commit `N` of `U` is not the first parent of another commit of `U`, exactly one commit `O` of `U` has a parent outside `U` or no parent, and walking first parents from `N` reaches `O` through only `U` commits, visiting all of `U`), compute `combined = ` first field of `git diff --no-renames O^ N | git patch-id --stable` (`O` a root: diff the empty tree against `N`). If some `X` in `P` has `pid(X) == combined`, every commit of `U` is landed and `L(C) = {C, X}` for each. If `U` is not one chain, no squash rescue.

5.2 Reverted. A commit `C` in `A` is reverted when, for some `Y` in `L(C)` (or `Y = C` when `C` did not land), some `R` in `Q` with `R != Y` satisfies either:
  1. message: `R`'s full message (`%B`) contains `This reverts commit <full sha of Y>` (40 hex; short shas do not count), or
  2. inverse patch id: `pid(R) == inv(Y)`.
  Also (in-run self-revert): when an attributed commit `R` of the run reverts another attributed commit `C` of the same run, by test 1 or 2 above applied to `C` itself, both `C` and `R` are reverted. Here `R` is drawn from `A`, reflog-only commits included; it does NOT have to be in `Q`. The first rule's "`R` in `Q`" limit does not apply to this clause. See Example B.5. A revert of a revert does not reinstate anything: once a commit has a revert, it stays reverted.

5.3 Commit status, in precedence order: `reverted` (5.2) beats `landed` (5.1) beats `unlanded`. A commit that was merged and later reverted is `reverted`.

5.4 Run class, first match wins:
  1. any `unknown` condition of section 3 (reasons `no-cwd`, `cwd-missing`, `not-a-repo`, `no-default-branch`, `git-error`).
  2. `A` is empty: `abandoned`, reason `no-commits`.
  3. at least one commit is `landed`: `productive` (so a partial revert, one commit reverted and another kept, is `productive`).
  4. at least one commit is `reverted`: `reverted`.
  5. at least one commit is still reachable from some ref (`git rev-list --all`, no reflog): `unknown`, reason `pending` (an unmerged branch that still exists is pending work, not a verdict).
  6. otherwise: `abandoned`, reason `unreachable` (branch deleted, commits reachable only through reflogs).
  `reason` is `null` for `productive` and `reverted`.

5.5 Reclassification is purely read-time: nothing is cached on disk. Running `--yield` again after the repo changed (for example a deleted branch's commit merged into `main` by sha) gives the new class.

## 6. Read-only

6.1 `--yield` must not modify any file under any inspected repo: not the working tree, not `.git` (refs, `HEAD`, `index`, reflogs, objects, config, `FETCH_HEAD`, `ORIG_HEAD`, packs, commit-graph). Never run `fetch`, `gc`, `maintenance`, `status` (it refreshes the index), `checkout`, `update-ref`, `commit`, `stash`, `reflog expire`, `prune`, or anything else that writes. Reading via `log`, `rev-list`, `rev-parse`, `symbolic-ref`, `merge-base`, `diff`, `diff-tree`, `show`, `cat-file`, `patch-id`, `for-each-ref` is fine.

6.2 `--yield` writes no run records and no state files.

## 7. `--json` shape (frozen)

Top-level key `yield`, beside the existing keys:

```json
"yield": {
  "method": {
    "version": 1,
    "window": "inclusive",
    "precision": "second",
    "toleranceSeconds": 0,
    "end": ["endedAt", "updatedAt", "startedAt"],
    "attribution": "all-refs+reflog,no-merges,committer-date",
    "defaultBranchOrder": ["origin/HEAD", "main", "master"],
    "rescue": ["reachable", "patch-id", "squash"],
    "revert": ["message", "inverse-patch-id"]
  },
  "runs": [
    {
      "runId": "string",
      "agent": "string",
      "class": "productive | reverted | abandoned | unknown",
      "reason": "string or null",
      "repo": "string or null",
      "defaultBranch": "string or null",
      "window": { "start": "ISO 8601 of startMs", "end": "ISO 8601 of endMs" },
      "commits": ["40-hex sha", "..."],
      "landed": ["40-hex sha", "..."],
      "reverted": ["40-hex sha", "..."],
      "tokens": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 },
      "costUsd": 0.0
    }
  ],
  "byClass": {
    "productive": { "runs": 0, "tokens": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 }, "costUsd": 0.0 },
    "reverted":   { "...same shape..." },
    "abandoned":  { "...same shape..." },
    "unknown":    { "...same shape..." }
  },
  "perProductiveRun": { "runs": 0, "tokens": 0.0, "costUsd": 0.0 }
}
```

7.1 `method` is exactly the object above (all nine keys, these values).

7.2 Per run: `commits` = `A` (4.2); `landed` = commits with status `landed`; `reverted` = commits with status `reverted`; order inside each array is not significant. Every unknown-class run with a section 3 reason has `commits: []`, `landed: []`, `reverted: []`. `repo` is the `rev-parse --show-toplevel` output or `null`; `defaultBranch` is the 3.3 name or `null` when not resolved. `reason` values are exactly: `no-cwd`, `cwd-missing`, `not-a-repo`, `no-default-branch`, `git-error`, `pending`, `no-commits`, `unreachable`, or `null`.

7.3 Tokens come from the run record's `totals` (NOT from usage NDJSON lines): `input = totals.inputTokens`, `output = totals.outputTokens`, `cacheRead = totals.cacheReadTokens`, `cacheWrite = totals.cacheWriteTokens`, `total` = the sum of those four. A record with no `totals` counts as 0 for all five. `costUsd` = `totals.costUsd`, or `null` with no `totals`.

7.4 `byClass` always has all four keys, even for a class with 0 runs (then `runs: 0` and all tokens 0). Each class sums its runs' `tokens` fields; `costUsd` sums the non-null run costs (0 when none).

7.5 `perProductiveRun`: `null` when 0 runs are productive. Otherwise `runs` = productive run count, `tokens` = (sum of `tokens.total` over ALL runs in `yield.runs`, every class) / `runs`, `costUsd` = (sum of all non-null run costs) / `runs`. Not rounded.

## 8. Text output

After the existing `ach stats` text, print exactly these five lines, in this order:

```
yield     productive runs=<N> tokens=<T> cost=<C>
yield     reverted runs=<N> tokens=<T> cost=<C>
yield     abandoned runs=<N> tokens=<T> cost=<C>
yield     unknown runs=<N> tokens=<T> cost=<C>
yield     per-productive-run tokens=<T> cost=<C>
```

`yield` padded to 9 columns like the other `label key=value` lines; one or more spaces between fields are fine. `<N>` is a plain integer (no separators). `<T>` and `<C>` may use the existing `fmtInt`/`fmtUsd` formatting; the per-productive-run line prints `n/a` for both when no run is productive.

## 9. Variants the tests run

- `ach stats --yield --json --state-only` (main case).
- `ach stats --yield --json --state-only --since <RFC 3339 UTC>`.
- `ach stats --yield --state-only` (text).
- `ach stats --json --state-only` (no `--yield`; must match today's output keys).

The tests run with `HOME`, `XDG_*` and `AGENTIC_CODING_HARNESS_STATE_DIR` pointed into a temp dir, `TZ=UTC`, no global git config, and a 15 s timeout per invocation. Performance bound: a state dir of about 300 records over a few repos with thousands of commits each must finish within 60 s, so compute per-repo data (candidate list, patch ids of the landing and revert pools) once per repo, not once per run.

## 10. Worked examples

Times below are UTC; `S = 2025-03-01T10:00:00Z` (`1740823200`).

### Example A: kept, squash-merged, abandoned, pending

Repo `r` on `main` with a base commit at `S - 1 day`.

1. Run 1, window `[S, S+1h]` (`startedAt = S*1000`, `updatedAt = (S+3600)*1000`, no `endedAt`). On branch `feat1` it commits `c1` at `S+10m` and `c2` at `S+20m`. After the window, `main` fast-forwards to `feat1` and `feat1` is deleted. Both commits reachable from `main`: `productive`, `commits = landed = [c1, c2]`.
2. Run 2, window `[S+2h, S+3h]`. Branch `feat2`, commits `d1`, `d2` (a chain). At `S+5h`, `git merge --squash feat2` and a commit `q` on `main`, then `git branch -D feat2`. `d1`, `d2` are not reachable from `main` and their own patch ids match nothing, but `git diff d1^ d2` has the same patch id as `q`: `productive` via squash, `commits = landed = [d1, d2]` (`q` is outside the window, so it is not attributed).
3. Run 3, window `[S+6h, S+7h]`. Branch `feat3`, commit `e1`, then `git checkout main && git branch -D feat3`. `e1` is found only through the `HEAD` reflog: `abandoned`, reason `unreachable`. Later, `git merge --no-ff e1` on `main` at `S+9h`; the next `--yield` call says `productive`.
4. Run 4, window `[S+10h, S+11h]`. Branch `feat4`, commit `f1`, branch kept and never merged: `unknown`, reason `pending`.

### Example B: reverted, partial revert, revert after squash

1. Run 5 commits `g1` on `main` in its window; after the window `git revert --no-edit g1` makes `rg1` ("This reverts commit <g1>."). `g1` is reachable (landed) and reverted; reverted wins: `reverted`, `reverted = [g1]`, `landed = []`.
2. Run 6 commits `h1` and `h2` on `main`; after the window only `h1` is reverted: `productive`, `landed = [h2]`, `reverted = [h1]`.
3. Run 7's commits `k1`, `k2` are squash-merged as `q7`, and later `git revert q7` lands on `main`. The trailer names `q7`, not `k1`/`k2`, but `q7` is in `L(k1)` and `L(k2)`: `reverted`.
4. Run 8 commits `m1` on `main`; later someone runs `git revert --no-commit m1 && git commit -m "undo"` (no trailer). `pid(undo) == inv(m1)`: `reverted`.
5. In-run self-revert, reflog only. In run 9's window, on branch `feat`: commit `s1`, then `git revert --no-edit s1` makes `rs1`; then `git checkout main && git branch -D feat`. Neither commit is reachable from a ref, so neither is in `Q`, but both are attributed (found through the `HEAD` reflog). `rs1` reverts `s1` by test 1, so the self-revert clause applies: `reverted`, `reverted = [s1, rs1]`, `landed = []`.

### Example C: unknowns, edges, spend

1. Run with `cwd` = a plain directory outside any repo: `unknown`, `not-a-repo`. Run whose `cwd` was deleted: `unknown`, `cwd-missing`. Run with no `cwd`: `unknown`, `no-cwd`. Repo whose only branch is `trunk` (no `origin/HEAD`, no `main`, no `master`): `unknown`, `no-default-branch`.
2. Run with window `[S, S+1h]` in a repo with commits at `S-1`, `S`, `S+3600`, `S+3601`, all on `main`: `commits` = the commits at `S` and `S+3600` only.
3. Run in a repo whose window holds no commits: `abandoned`, `no-commits`.
4. Two runs, productive with totals `{inputTokens: 100, outputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 1}` and abandoned with `{inputTokens: 50, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0}`: `byClass.productive.tokens.total = 1111`, `byClass.abandoned.tokens.total = 55`, `byClass.reverted.runs = 0`, `perProductiveRun.tokens = 1166`.
5. Repo with `main` and a local ref `refs/remotes/origin/develop`, and `refs/remotes/origin/HEAD` a symbolic ref to it: the default branch is `origin/develop`, not `main`.

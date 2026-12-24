# LLM-judge rubric scoring (#50)

`--verify` answers "did the checker pass?" with a yes or no. Some tasks have no single checker:
a refactor can be correct but messy, a migration can work but skip the down step. The judge
grades a run against a markdown rubric and gives partial credit, 0.0 to 1.0 per criterion.

Implementation: [`src/core/judge.ts`](../src/core/judge.ts) (rubric parser, prompt, reply
parser, `runJudge`, `computeOutcome`), [`src/core/judge-result.ts`](../src/core/judge-result.ts)
(RunRecord shapes), [`src/cli/judge.ts`](../src/cli/judge.ts) (`ach judge`, `ach run --judge`).

```sh
# judge right after the run (after --verify, when both are given)
ach run --agent claude --verify 'npm test' --judge rubric.md --weight 0.6 --threshold 0.8 "add a migration"

# judge a run you already have
ach judge <run-id> --rubric rubric.md [--agent claude] [--model M] [--threshold 0.7] [--json]
```

## The rubric

A rubric is a markdown file. Every top-level list item is one criterion: the text before the
first colon is its name, the rest describes what good looks like. A `(weight N)` (or `[w=N]`)
sets its weight; the default is 1. Indented lines continue the description; headings and prose
are context for you and are ignored.

```markdown
# Migration rubric

- Reversible: the migration has a working down step (weight 2)
- Tests: the change is covered by a test
- **Clean diff**: no unrelated edits
```

A rubric with no list items, a duplicate name (case-insensitive) or a weight of 0 or less is
refused before any judge runs.

## What the judge sees and returns

The judge prompt holds the rubric, the run's prompt and its `--verify` verdict when there is one,
and a plain-text rendering of the run's transcript (`<stateDir>/raw/<runId>.ndjson`): agent and
user messages, tool calls and tool results. Tool text is clipped at 2000 characters per entry,
and a transcript over 120000 characters keeps its first quarter and its end around an
"omitted" marker (`judge.transcriptTruncated: true`).

The judge must reply with one JSON object:

```json
{"criteria": {"Reversible": 0.75, "Tests": 0.5, "Clean diff": 1}, "summary": "one or two sentences"}
```

Every rubric criterion must be present, with a number from 0 to 1. JSON inside a code fence or
after some prose is accepted. A reply with no JSON, a missing or unknown criterion, or a number
outside [0, 1] is malformed: the judge is asked again with the reason, up to `--judge-retries`
times (default 2). When every attempt fails, the record gets `judge.status: "error"` and **no
score**. A malformed reply is never clamped, rounded or guessed into a number.

`judge.score` is the weighted mean of the criteria (2 x 0.75 + 0.5 + 1 over weight 4 = 0.75).

## The judge is a metered run

The judge runs through ach's own agent adapters, exactly like `ach run`: every attempt is its own
RunRecord in the registry, with its own tokens and cost, so `ach stats` and budgets see it. The
judge record has `workflow: "judge"`, `parentRunId: <judged run>` and
`metadata: {judgeOf, attempt}`. `judge.judgeRunId` names the attempt that produced the verdict
(the last attempt when none did), and `judge.attempts` lists every attempt's runId, exit status,
tokens and cost. `judge.tokens` and `judge.costUsd` sum them. An attempt nothing could price
has `costUsd: null`; the sum is `null` when no attempt has a cost, and has `costPartial: true` and
`unpricedAttempts` when only some do.

- `--agent` / `--judge-agent` picks the judge (default `claude`). Any agent works, including
  `custom --template '...'` (`ach judge` only) and `agents.d` descriptors.
- `--model` / `--judge-model` picks its model; without it, `judge.model` is the model the judge
  run reported.
- The judge runs in a new empty temp directory, removed afterwards, never in the judged
  workspace: it reads the transcript, it does not touch your files.
- A judge run cannot itself be judged (`ach judge` refuses it).

## Caps

| Flag (`ach judge` / `ach run`) | Default | What happens when it is hit |
|---|---|---|
| `--max-tokens` / `--judge-max-tokens` | 200000 | Tokens summed over every attempt (input + output + cache). Streamed usage over the cap aborts the judge run; usage reported only at the end still fails the call. `judge.status: "error"`, no retry. |
| `--wall-ms` / `--judge-wall-ms` | 300000 | One deadline for the whole judge call, every attempt included. A hung judge ends `timeout`; `judge.status: "error"`, no retry. |
| `--judge-retries` | 2 | Extra attempts after a malformed reply. 0 means one attempt. |

A judge launch that fails (missing CLI, no auth) is also an error with no score.

## The outcome score and the threshold

The record also gets `outcome`, one score for the run:

- judge only: `outcome.score` is `judge.score`.
- with a recorded `--verify` verdict: `outcome.score = W x judge + (1 - W) x verify`, where
  verify counts 1 for `pass` and 0 for `fail` or `error`, and `W` is `--weight` (default 0.6).
  `--weight` without `--verify` is a usage error, because there is nothing to blend.
- **a failed checker always fails the run.** When `verify.status` is `fail` (or `error`),
  `outcome.pass` is `false` with `failedBy: "verify"`, whatever the judge or blended score
  says, with or without `--threshold`. A judge score of 1.0 does not rescue it.
- otherwise (the checker passed, or there is none) `--threshold T` sets
  `outcome.pass = score >= T`, with `failedBy: "threshold"` when it falls short. Without a
  threshold there is no `pass` key.
- a judge error gives `outcome.status: "error"`, no score, and `pass: false` when a threshold
  was given or the checker failed.

Example: judge 0.75, verify pass, `--weight 0.6`: 0.6 x 0.75 + 0.4 x 1 = 0.85. With
`--threshold 0.8` it passes; with `--threshold 0.9` it fails. Judge 1.0 with verify fail
blends to 0.6, but the outcome is `fail` (`failedBy: "verify"`) even with `--threshold 0.5`.

The run's own `status`, `exitStatus` and `verify` never change.

```
judge      0.75 (3 criteria, judge run 1a2b3c4d, 180 tokens)
  0.75  Reversible (weight 2)
  0.50  Tests (weight 1)
  1.00  Clean diff (weight 1)
  summary: mostly clean
outcome    0.85 pass (threshold 0.80; judge 0.75 x 0.6 + verify 1 x 0.4)
```

## Exit codes

See [EXIT-CODES.md](EXIT-CODES.md). With `--judge`, `ach run` exits 1 when the judge errored,
when the checker failed (always, whatever the judge said), or when `--threshold` is given and
the outcome is below it. Without `--threshold`, a scored judge never fails a run whose checker
passed. `ach judge` exits 0 when the run was scored, its recorded checker (if any) passed and,
with `--threshold`, the outcome cleared it; else 1.

## Masking

The transcript is sent to an LLM, so it goes through `maskForExport` under the `judge` mask sink
first ([MASKING.md](MASKING.md)). The transcript leaves the machine, so the built-in default is
mask `all` (like `otel`, `langfuse` and `webhook`): every finding is replaced before the judge
sees it. `ach judge --mask none` (or `mask.judge none`) sends it as recorded;
`--mask preview` lists the findings and launches no judge. `ach run --judge` has no `--mask`
flag of its own; it reads env `AGENTIC_CODING_HARNESS_MASK` and config `mask.judge` /
`mask.mode`.

A run recorded with `--capture-mode metadata` or `off` has no message or tool text to judge;
the judge records an error naming the capture mode instead of launching.

## RunRecord fields

`judge`: `status` (`scored` | `error`), `score`, `criteria`, `weights`, `summary`, `error`,
`judgeRunId`, `attempts[]`, `agent`, `model`, `rubric` (`path`, `sha256`), `tokens`, `costUsd`
(nullable), `costPartial`, `unpricedAttempts`, `costEstimate` (only when the cost is an estimate: the reason),
`limits` (`maxTokens`, `wallMs`, `retries`), `transcriptTruncated`, `at`.

`outcome`: `status`, `score`, `pass`, `failedBy`, `threshold`, `weight`, `judge`, `verify`, `error`, `at`.

`ach judge` overwrites any earlier `judge` and `outcome` on the record.

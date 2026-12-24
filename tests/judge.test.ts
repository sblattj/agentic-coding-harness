// #50: LLM-judge rubric scoring with partial credit and a pass threshold.
//
// Every judge here is a scripted in-process adapter or a fake CLI through an
// agents.d descriptor: no live model, no network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { NullAdapter, NULL_MODEL } from "../src/adapters/null.ts";
import { createDriver } from "../src/core/driver.ts";
import {
  buildJudgePrompt,
  computeOutcome,
  parseJudgeReply,
  parseRubric,
  renderTranscript,
  runJudge,
  rubricScore,
  type JudgeResult,
} from "../src/core/judge.ts";
import { resolveMaskPolicy } from "../src/core/masking.ts";
import { readRunRecord, RunRecordSchema, type RunRecord } from "../src/core/registry.ts";
import type { AdapterExit, AgentAdapter, AgentEvent, AgentHandle, RunSpec } from "../src/core/types.ts";
import { gateFails, readRawRunRecord, runOnce } from "../src/cli/trials.ts";

const CLI = new URL("../src/cli/ach.ts", import.meta.url).pathname;
const NODE = process.execPath;

const RUBRIC = `# Migration rubric

- Reversible: the migration has a working down step (weight 2)
- Tests: the change is covered by a test
- **Clean diff**: no unrelated edits
`;
/** 2 x 0.75 + 1 x 0.5 + 1 x 1 over weight 4 = 0.75. */
const GOOD = JSON.stringify({ criteria: { Reversible: 0.75, Tests: 0.5, "Clean diff": 1 }, summary: "mostly clean" });
const GOOD_SCORE = 0.75;

// A secret shape the built-in detectors catch (assembled so the file holds no literal key).
const SECRET = ["sk-", "ant-", "api03-", "A1b2C3d4E5f6G7h8J9k0".repeat(2)].join("");

let tmp: string;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ach-judge-test-"));
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function freshDir(name: string): string {
  return fs.mkdtempSync(path.join(tmp, `${name}-`));
}

type Step = string | { hang: true };

/** Scripted judge: one reply per launch (the last one repeats), usage per reply. */
function scriptedJudge(steps: Step[], opts: { tokens?: number; finalAccounting?: boolean; models?: string[]; costs?: (number | undefined)[] } = {}) {
  const prompts: string[] = [];
  let i = 0;
  const adapter: AgentAdapter = {
    name: "fake-judge",
    async launch(spec: RunSpec): Promise<AgentHandle> {
      prompts.push(spec.prompt);
      const step = steps[Math.min(i++, steps.length - 1)]!;
      const sessionId = `fake-judge-${i}`;
      let aborted = false;
      let wake: (() => void) | undefined;
      async function* attach(): AsyncIterable<AgentEvent> {
        yield { type: "session_start", agent: "fake-judge", timestamp: Date.now(), sessionId };
        if (typeof step !== "string") {
          await new Promise<void>((r) => {
            wake = r;
            if (aborted) r();
          });
          return;
        }
        yield { type: "message", source: "agent", content: step, timestamp: Date.now(), sessionId };
        yield {
          type: "usage",
          usage: { model: opts.models?.[i - 1] ?? NULL_MODEL, inputTokens: opts.tokens ?? 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, ...(opts.costs ? (opts.costs[i - 1] !== undefined ? { costUsd: opts.costs[i - 1] } : {}) : { costUsd: 0 }) },
          ...(opts.finalAccounting === true ? { finalAccounting: true } : {}),
          timestamp: Date.now(),
          sessionId,
        } as AgentEvent;
        if (aborted) return;
        yield { type: "session_end", timestamp: Date.now(), sessionId };
      }
      return {
        sessionId,
        attach,
        abort(): void {
          aborted = true;
          wake?.();
        },
        async wait(): Promise<AdapterExit> {
          return aborted ? "aborted" : "success";
        },
      };
    },
  };
  return { adapter, prompts, launches: () => i };
}

/** A recorded target run (null adapter through the real driver + registry). */
async function targetRun(stateDir: string, prompt = "add a reversible migration"): Promise<RunRecord> {
  const driver = createDriver({ adapters: { null: new NullAdapter() }, stateDir, registry: { stateDir } });
  const r = await driver.run("null", { prompt, cwd: stateDir });
  return readRawRunRecord(stateDir, r.runId)!;
}

function validRecord(stateDir: string, runId: string): RunRecord {
  const raw = JSON.parse(fs.readFileSync(path.join(stateDir, "runs", `${runId}.json`), "utf8")) as unknown;
  return RunRecordSchema.parse(raw) as RunRecord;
}

// ---------------------------------------------------------------- pure parts

describe("parseRubric", () => {
  it("reads weighted markdown list criteria, default weight 1", () => {
    assert.deepEqual(parseRubric(RUBRIC), [
      { name: "Reversible", weight: 2, description: "the migration has a working down step" },
      { name: "Tests", weight: 1, description: "the change is covered by a test" },
      { name: "Clean diff", weight: 1, description: "no unrelated edits" },
    ]);
  });
  it("rejects a rubric without criteria, a duplicate and a zero weight", () => {
    assert.throws(() => parseRubric("just prose"), /no criteria/);
    assert.throws(() => parseRubric("- A: x\n- a: y"), /twice/);
    assert.throws(() => parseRubric("- A: x (weight 0)"), /weight/);
  });
});

describe("parseJudgeReply", () => {
  const rubric = parseRubric(RUBRIC);
  it("accepts bare JSON, fenced JSON and JSON after prose", () => {
    for (const text of [GOOD, "```json\n" + GOOD + "\n```", `Here is my verdict:\n${GOOD}\n`]) {
      const p = parseJudgeReply(text, rubric);
      assert.equal(p.ok, true, text);
    }
  });
  it("rejects non-JSON, missing, unknown and out-of-range criteria (never clamps)", () => {
    const bad: Array<[string, RegExp]> = [
      ["I think it is pretty good, 8/10", /no JSON object/],
      [JSON.stringify({ criteria: { Reversible: 1, Tests: 1 } }), /missing 'Clean diff'/],
      [JSON.stringify({ criteria: { Reversible: 1, Tests: 1, "Clean diff": 1, Style: 1 } }), /not in the rubric/],
      [JSON.stringify({ criteria: { Reversible: 1.5, Tests: 1, "Clean diff": 1 } }), /outside \[0, 1\]/],
      [JSON.stringify({ criteria: { Reversible: "high", Tests: 1, "Clean diff": 1 } }), /not a number/],
    ];
    for (const [text, re] of bad) {
      const p = parseJudgeReply(text, rubric);
      assert.equal(p.ok, false, text);
      assert.match((p as { reason: string }).reason, re);
    }
  });
  it("weighted mean", () => {
    const p = parseJudgeReply(GOOD, rubric);
    assert.ok(p.ok);
    assert.equal(rubricScore(rubric, p.criteria), GOOD_SCORE);
  });
});

describe("renderTranscript", () => {
  it("keeps messages and tools, cuts long transcripts around a marker", () => {
    const lines = [
      JSON.stringify({ type: "message", source: "agent", content: "hello" }),
      JSON.stringify({ type: "tool_call", functionName: "Bash", arguments: { cmd: "ls" } }),
      JSON.stringify({ type: "tool_result", content: "a.txt" }),
      JSON.stringify({ type: "usage", usage: {} }),
    ].join("\n");
    const r = renderTranscript(lines);
    assert.equal(r.entries, 3);
    assert.match(r.text, /\[agent\] hello\n\[tool call Bash\] \{"cmd":"ls"\}\n\[tool result\] a\.txt/);
    const long = renderTranscript(JSON.stringify({ type: "message", source: "agent", content: "x".repeat(5000) }), 1000);
    assert.equal(long.truncated, true);
    assert.match(long.text, /characters of transcript omitted/);
  });
});

describe("computeOutcome", () => {
  const judge = (score?: number): JudgeResult =>
    ({ status: score === undefined ? "error" : "scored", ...(score !== undefined ? { score } : { error: "bad" }), weights: {}, attempts: [], agent: "x", rubric: { sha256: "0".repeat(64) }, tokens: 0, costUsd: 0, limits: { maxTokens: 1, wallMs: 1, retries: 0 }, at: 0 }) as JudgeResult;
  const verify = (status: "pass" | "fail" | "error") => ({ command: "c", exitCode: status === "error" ? null : status === "pass" ? 0 : 1, status, durationMs: 1, timedOut: false });
  it("blends weight x judge + (1 - weight) x verify and applies the threshold", () => {
    const o = computeOutcome(judge(0.75), verify("pass"), { weight: 0.6, threshold: 0.8 });
    assert.equal(o.score, 0.85);
    assert.equal(o.pass, true);
    assert.equal(computeOutcome(judge(0.75), verify("pass"), { weight: 0.6, threshold: 0.9 }).pass, false);
    assert.equal(computeOutcome(judge(0.75), verify("fail"), { weight: 0.6 }).score, 0.45);
    assert.equal(computeOutcome(judge(0.75), verify("error"), { weight: 0.6 }).verify, 0, "a checker error counts as 0");
  });
  it("a judge error records no score and never passes", () => {
    const o = computeOutcome(judge(undefined), verify("pass"), { threshold: 0 });
    assert.equal(o.status, "error");
    assert.equal("score" in o, false);
    assert.equal(o.pass, false);
  });
  // Owner ruling on #50: a failed checker always fails the run. The blend and
  // --threshold only decide among runs whose checker passed or that have none.
  it("acceptance: checker fail + judge 1.0 => fail, with or without a threshold", () => {
    for (const status of ["fail", "error"] as const) {
      for (const opts of [{}, { threshold: 0 }, { threshold: 0.5 }, { weight: 1, threshold: 0.5 }]) {
        const o = computeOutcome(judge(1), verify(status), opts);
        assert.equal(o.pass, false, `${status} ${JSON.stringify(opts)}`);
        assert.equal(o.failedBy, "verify");
        assert.equal(gateFails({ verify: verify(status), judge: judge(1), outcome: o }), true);
      }
    }
    // The gate holds even for an outcome written before this rule (pass: true).
    assert.equal(gateFails({ verify: verify("fail"), judge: judge(1), outcome: { status: "scored", score: 1, pass: true, at: 0 } }), true);
  });
  it("acceptance: checker pass + blend under --threshold => fail", () => {
    const o = computeOutcome(judge(0.5), verify("pass"), { weight: 0.6, threshold: 0.8 });
    assert.equal(o.score, 0.7);
    assert.equal(o.pass, false);
    assert.equal(o.failedBy, "threshold");
    assert.equal(gateFails({ verify: verify("pass"), judge: judge(0.5), outcome: o }), true);
    const ok = computeOutcome(judge(0.5), verify("pass"), { weight: 0.6, threshold: 0.7 });
    assert.equal(ok.pass, true);
    assert.equal("failedBy" in ok, false);
    assert.equal(gateFails({ verify: verify("pass"), judge: judge(0.5), outcome: ok }), false);
  });
  it("acceptance: no checker => the judge score and --threshold decide as before", () => {
    assert.equal(computeOutcome(judge(0.79), undefined, { threshold: 0.8 }).pass, false);
    assert.equal(computeOutcome(judge(0.79), undefined, { threshold: 0.8 }).failedBy, "threshold");
    assert.equal(computeOutcome(judge(0.8), undefined, { threshold: 0.8 }).pass, true);
    assert.equal("pass" in computeOutcome(judge(0.1), undefined, {}), false);
  });
  it("judge only: the score is the judge score; no threshold means no pass key", () => {
    const o = computeOutcome(judge(0.4), undefined, {});
    assert.equal(o.score, 0.4);
    assert.equal("pass" in o, false);
    assert.equal(gateFails({ judge: judge(0.4), outcome: o }), false);
  });
});

// ---------------------------------------------------------------- acceptance (library)

describe("runJudge through the driver (acceptance)", () => {
  it("box 1: judging a fixture run appends judge.score in [0,1] plus per-criterion scores to the RunRecord", async () => {
    const stateDir = freshDir("box1");
    const fake = scriptedJudge([GOOD]);
    const outcome = await runOnce({
      driver: createDriver({ adapters: { null: new NullAdapter() }, stateDir, registry: { stateDir } }),
      agent: "null",
      spec: { prompt: "add a reversible migration", cwd: stateDir },
      stateDir,
      judge: { rubric: { text: RUBRIC, path: "rubric.md" }, adapters: { "fake-judge": fake.adapter }, agent: "fake-judge" },
    });
    const rec = validRecord(stateDir, outcome.result!.runId);
    assert.equal(rec.judge?.status, "scored");
    assert.ok(rec.judge!.score! >= 0 && rec.judge!.score! <= 1);
    assert.equal(rec.judge!.score, GOOD_SCORE);
    assert.deepEqual(rec.judge!.criteria, { Reversible: 0.75, Tests: 0.5, "Clean diff": 1 });
    assert.equal(rec.judge!.summary, "mostly clean");
    assert.equal(rec.judge!.agent, "fake-judge");
    assert.equal(rec.judge!.model, NULL_MODEL, "model falls back to what the judge run reported");
    assert.equal(rec.outcome?.score, GOOD_SCORE);
    // The run's own verdict is untouched.
    assert.equal(rec.status, "success");
    assert.equal(rec.exitStatus, "success");
    // The judge saw the rubric and the transcript.
    assert.match(fake.prompts[0]!, /Reversible \(weight 2\)/);
    assert.match(fake.prompts[0]!, /null adapter: deterministic reply/);
  });

  it("box 2: a reply that is not valid JSON is retried up to retries, then recorded as error with no score", async () => {
    const stateDir = freshDir("box2");
    const target = await targetRun(stateDir);
    const fake = scriptedJudge(["looks good to me, 9/10"]);
    const r = await runJudge({ stateDir, target, rubric: { text: RUBRIC }, adapters: { "fake-judge": fake.adapter }, agent: "fake-judge", retries: 2 });
    assert.equal(r.kind, "judged");
    const j = (r as { judge: JudgeResult }).judge;
    assert.equal(fake.launches(), 3, "1 attempt + 2 retries");
    assert.equal(j.status, "error");
    assert.equal("score" in j, false, "never an invented score");
    assert.equal("criteria" in j, false);
    assert.equal(j.attempts.length, 3);
    assert.match(j.error!, /no valid JSON verdict after 3 attempts/);
    // Retries tell the judge what was wrong.
    assert.match(fake.prompts[1]!, /previous reply could not be used/);
    // Each attempt is its own metered run.
    for (const a of j.attempts) assert.ok(readRunRecord(stateDir, a.runId), `attempt ${a.runId} in the registry`);
  });

  it("the cost over attempts: none priced is null, some is partial, all is a plain sum, a true 0 stays 0", async () => {
    const X = "made-up-model-9";
    const cases = [
      { costs: [undefined, undefined], want: { costUsd: null, costPartial: undefined, unpricedAttempts: 2 }, each: [null, null] },
      { costs: [2, undefined], want: { costUsd: 2, costPartial: true, unpricedAttempts: 1 }, each: [2, null] },
      { costs: [2, 3], want: { costUsd: 5, costPartial: undefined, unpricedAttempts: undefined }, each: [2, 3] },
      { costs: [0, 0], want: { costUsd: 0, costPartial: undefined, unpricedAttempts: undefined }, each: [0, 0] },
    ];
    for (const c of cases) {
      const stateDir = freshDir("cost");
      const target = await targetRun(stateDir);
      const fake = scriptedJudge(["not json"], { models: [X, X], costs: c.costs });
      const r = await runJudge({ stateDir, target, rubric: { text: RUBRIC }, adapters: { "fake-judge": fake.adapter }, agent: "fake-judge", retries: 1 });
      const j = (r as { judge: JudgeResult }).judge;
      assert.deepEqual({ costUsd: j.costUsd, costPartial: j.costPartial, unpricedAttempts: j.unpricedAttempts }, c.want);
      assert.deepEqual(j.attempts.map((a) => a.costUsd), c.each);
      assert.deepEqual(RunRecordSchema.parse({ ...target, judge: j }).judge, JSON.parse(JSON.stringify(j)), "the stored record keeps every field");
    }
  });

  it("box 2: a retry that returns valid JSON is scored; retries 0 means one attempt", async () => {
    const stateDir = freshDir("box2b");
    const target = await targetRun(stateDir);
    const fake = scriptedJudge(["nope", GOOD]);
    const r = await runJudge({ stateDir, target, rubric: { text: RUBRIC }, adapters: { "fake-judge": fake.adapter }, agent: "fake-judge" });
    const j = (r as { judge: JudgeResult }).judge;
    assert.equal(j.status, "scored");
    assert.equal(j.attempts.length, 2);
    assert.equal(j.judgeRunId, j.attempts[1]!.runId);
    const once = scriptedJudge(["nope"]);
    const r0 = await runJudge({ stateDir, target, rubric: { text: RUBRIC }, adapters: { "fake-judge": once.adapter }, agent: "fake-judge", retries: 0 });
    assert.equal(once.launches(), 1);
    assert.equal((r0 as { judge: JudgeResult }).judge.status, "error");
  });

  it("box 3: with --verify and --judge --weight 0.6, the record carries the blended score and pass/fail follows --threshold", async () => {
    const stateDir = freshDir("box3");
    const run = async (verifyCmd: string, threshold: number) => {
      const fake = scriptedJudge([GOOD]);
      const outcome = await runOnce({
        driver: createDriver({ adapters: { null: new NullAdapter() }, stateDir, registry: { stateDir } }),
        agent: "null",
        spec: { prompt: "add a reversible migration", cwd: stateDir },
        stateDir,
        verify: { command: verifyCmd, timeoutMs: 10_000, cwd: stateDir },
        judge: { rubric: { text: RUBRIC }, adapters: { "fake-judge": fake.adapter }, agent: "fake-judge", weight: 0.6, threshold },
      });
      return { outcome, rec: validRecord(stateDir, outcome.result!.runId) };
    };
    const passing = await run("true", 0.8);
    assert.equal(passing.rec.verify?.status, "pass");
    assert.deepEqual(
      { score: passing.rec.outcome?.score, judge: passing.rec.outcome?.judge, verify: passing.rec.outcome?.verify, weight: passing.rec.outcome?.weight, threshold: passing.rec.outcome?.threshold, pass: passing.rec.outcome?.pass },
      { score: 0.85, judge: 0.75, verify: 1, weight: 0.6, threshold: 0.8, pass: true },
    );
    assert.equal(gateFails(passing.outcome), false);
    const strict = await run("true", 0.9);
    assert.equal(strict.rec.outcome?.score, 0.85);
    assert.equal(strict.rec.outcome?.pass, false);
    assert.equal(gateFails(strict.outcome), true);
    const failedChecker = await run("false", 0.4);
    assert.equal(failedChecker.rec.outcome?.score, 0.45, "the blend is still recorded");
    assert.equal(failedChecker.rec.outcome?.pass, false, "a failed checker fails the run even above the threshold");
    assert.equal(failedChecker.rec.outcome?.failedBy, "verify");
    assert.equal(gateFails(failedChecker.outcome), true);
  });

  it("box 4: the judge's own tokens are a metered run in the registry, attributable via judgeRunId", async () => {
    const stateDir = freshDir("box4");
    const target = await targetRun(stateDir);
    const fake = scriptedJudge(["not json", GOOD], { tokens: 321 });
    const r = await runJudge({ stateDir, target, rubric: { text: RUBRIC }, adapters: { "fake-judge": fake.adapter }, agent: "fake-judge" });
    const j = (r as { judge: JudgeResult }).judge;
    const judged = validRecord(stateDir, j.judgeRunId!);
    assert.equal(judged.agent, "fake-judge");
    assert.equal(judged.totals?.inputTokens, 321);
    assert.equal(judged.totals?.outputTokens, 20);
    assert.equal(judged.workflow, "judge");
    assert.equal(judged.parentRunId, target.runId);
    assert.deepEqual(judged.metadata, { judgeOf: target.runId, attempt: 2 });
    // Both attempts are metered; the judge result sums them.
    assert.equal(j.tokens, 2 * (321 + 20));
    const failed = validRecord(stateDir, j.attempts[0]!.runId);
    assert.equal(failed.totals?.inputTokens, 321);
  });
});

describe("runJudge caps and safety", () => {
  it("token cap: streamed usage over the cap aborts the run; error, no retry, no score", async () => {
    const stateDir = freshDir("cap");
    const target = await targetRun(stateDir);
    const fake = scriptedJudge([GOOD], { tokens: 1000 });
    const r = await runJudge({ stateDir, target, rubric: { text: RUBRIC }, adapters: { "fake-judge": fake.adapter }, agent: "fake-judge", maxTokens: 500 });
    const j = (r as { judge: JudgeResult }).judge;
    assert.equal(fake.launches(), 1);
    assert.equal(j.status, "error");
    assert.equal("score" in j, false);
    assert.match(j.error!, /token cap 500 exceeded/);
    assert.equal(j.attempts[0]!.exitStatus, "aborted");
  });

  it("token cap: final-accounting usage over the cap is still an error (cap spans attempts)", async () => {
    const stateDir = freshDir("cap-final");
    const target = await targetRun(stateDir);
    const fake = scriptedJudge(["bad", GOOD], { tokens: 300, finalAccounting: true });
    const r = await runJudge({ stateDir, target, rubric: { text: RUBRIC }, adapters: { "fake-judge": fake.adapter }, agent: "fake-judge", maxTokens: 500 });
    const j = (r as { judge: JudgeResult }).judge;
    assert.equal(fake.launches(), 2);
    assert.equal(j.status, "error");
    assert.match(j.error!, /token cap 500 exceeded \(640 tokens used\)/);
  });

  it("wall-clock deadline: a hung judge is stopped and recorded as error", async () => {
    const stateDir = freshDir("wall");
    const target = await targetRun(stateDir);
    const fake = scriptedJudge([{ hang: true }]);
    const t0 = Date.now();
    const r = await runJudge({ stateDir, target, rubric: { text: RUBRIC }, adapters: { "fake-judge": fake.adapter }, agent: "fake-judge", wallMs: 300 });
    const j = (r as { judge: JudgeResult }).judge;
    assert.ok(Date.now() - t0 < 10_000);
    assert.equal(fake.launches(), 1, "a deadline is terminal, not retried");
    assert.equal(j.status, "error");
    assert.match(j.error!, /deadline/);
    assert.equal(j.attempts[0]!.exitStatus, "timeout");
  });

  it("the transcript goes through maskForExport: mask all strips a planted secret, preview launches nothing", async () => {
    const stateDir = freshDir("mask");
    const target = await targetRun(stateDir, `deploy with key ${SECRET}`);
    const fake = scriptedJudge([GOOD]);
    const mask = resolveMaskPolicy({ sink: "judge", flags: { mask: "all" }, env: {} });
    await runJudge({ stateDir, target, rubric: { text: RUBRIC }, adapters: { "fake-judge": fake.adapter }, agent: "fake-judge", mask });
    assert.equal(fake.prompts.length, 1);
    assert.ok(!fake.prompts[0]!.includes(SECRET), "secret reached the judge");
    assert.match(fake.prompts[0]!, /\[REDACTED_/);
    const unmasked = scriptedJudge([GOOD]);
    await runJudge({ stateDir, target, rubric: { text: RUBRIC }, adapters: { "fake-judge": unmasked.adapter }, agent: "fake-judge" });
    assert.ok(unmasked.prompts[0]!.includes(SECRET), "control: runJudge with no policy passed sends the transcript as is (the CLI resolves the judge sink default, all)");
    // The --verify command is part of the prompt, so it is masked too.
    const withVerify = scriptedJudge([GOOD]);
    const verify = { command: `deploy --key ${SECRET}`, exitCode: 0, status: "pass" as const, durationMs: 1, timedOut: false };
    await runJudge({ stateDir, target, rubric: { text: RUBRIC }, adapters: { "fake-judge": withVerify.adapter }, agent: "fake-judge", mask, verify });
    assert.match(withVerify.prompts[0]!, /Automated checker: pass/);
    assert.ok(!withVerify.prompts[0]!.includes(SECRET), "secret in the checker command reached the judge");
    const preview = scriptedJudge([GOOD]);
    const p = await runJudge({ stateDir, target, rubric: { text: RUBRIC }, adapters: { "fake-judge": preview.adapter }, agent: "fake-judge", mask: resolveMaskPolicy({ sink: "judge", flags: { mask: "preview" }, env: {} }) });
    assert.equal(p.kind, "preview");
    assert.equal(preview.launches(), 0);
  });

  it("the judge runs in an empty temp dir, not in the judged workspace", async () => {
    const stateDir = freshDir("cwd");
    const target = await targetRun(stateDir);
    let seen: string | undefined;
    const fake = scriptedJudge([GOOD]);
    const wrapped: AgentAdapter = { name: "fake-judge", launch: (spec) => ((seen = spec.cwd), fake.adapter.launch(spec)) };
    await runJudge({ stateDir, target, rubric: { text: RUBRIC }, adapters: { "fake-judge": wrapped }, agent: "fake-judge" });
    assert.ok(seen !== undefined && seen !== target.cwd && path.basename(seen).startsWith("ach-judge-"));
    assert.equal(fs.existsSync(seen), false, "temp dir removed afterwards");
  });

  it("a transcript with no content (capture off) is an error, never a launch", async () => {
    const stateDir = freshDir("empty");
    const driver = createDriver({ adapters: { null: new NullAdapter() }, stateDir, registry: { stateDir }, capture: { mode: "off" } });
    const res = await driver.run("null", { prompt: "x", cwd: stateDir });
    const target = readRawRunRecord(stateDir, res.runId)!;
    const fake = scriptedJudge([GOOD]);
    const r = await runJudge({ stateDir, target, rubric: { text: RUBRIC }, adapters: { "fake-judge": fake.adapter }, agent: "fake-judge" });
    assert.equal(fake.launches(), 0);
    assert.match((r as { judge: JudgeResult }).judge.error!, /no message or tool content \(recorded at capture mode 'off'\)/);
  });

  it("buildJudgePrompt names every criterion and the JSON shape", () => {
    const p = buildJudgePrompt({ rubric: parseRubric(RUBRIC), transcript: "[agent] hi" });
    assert.match(p, /"criteria":\{"Reversible":0\.5,"Tests":0\.5,"Clean diff":0\.5\}/);
  });
});

// ---------------------------------------------------------------- CLI end to end

/** Fake judge CLI (agents.d jsonl descriptor): replies from a JSON array file, one per launch; logs prompts. */
const FAKE_JUDGE_CLI = `
const fs = require('node:fs');
const replies = JSON.parse(fs.readFileSync(process.env.FAKE_JUDGE_REPLIES, 'utf8'));
const counter = process.env.FAKE_JUDGE_REPLIES + '.n';
const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
fs.writeFileSync(counter, String(n + 1));
fs.appendFileSync(process.env.FAKE_JUDGE_REPLIES + '.prompts', process.argv.slice(2).join(' ') + '\\n');
const text = replies[Math.min(n, replies.length - 1)];
process.stdout.write(JSON.stringify({ text, sid: 'fake-judge-' + n, model: 'fake-judge-1', usage: { in: 150, out: 30 } }) + '\\n');
`;

describe("ach judge / ach run --judge (CLI)", () => {
  let fakeCli: string;
  before(() => {
    fakeCli = path.join(tmp, "fake-judge.cjs");
    fs.writeFileSync(fakeCli, FAKE_JUDGE_CLI);
  });

  function setup(name: string, replies: string[]) {
    const stateDir = freshDir(name);
    fs.mkdirSync(path.join(stateDir, "agents.d"));
    fs.writeFileSync(
      path.join(stateDir, "agents.d", "fakejudge.json"),
      JSON.stringify({
        name: "fakejudge",
        launch: {
          template: `'${NODE}' '${fakeCli}' {prompt}`,
          output: { format: "jsonl", text: ".text", sessionId: ".sid", usage: { input: ".usage.in", output: ".usage.out", model: ".model" } },
        },
        usageTap: null,
      }),
    );
    const repliesFile = path.join(stateDir, "replies.json");
    fs.writeFileSync(repliesFile, JSON.stringify(replies));
    const rubric = path.join(stateDir, "rubric.md");
    fs.writeFileSync(rubric, RUBRIC);
    const cli = (args: string[]) => {
      const isBun = (process.versions as { bun?: string }).bun !== undefined;
      const env: Record<string, string | undefined> = { ...process.env, AGENTIC_CODING_HARNESS_STATE_DIR: stateDir, FAKE_JUDGE_REPLIES: repliesFile, AGENTIC_CODING_HARNESS_NO_UPDATE_CHECK: "1" };
      env.HOME = stateDir; // no user config or profiles leak in
      delete env.AGENTIC_CODING_HARNESS_MASK;
      delete env.AGENTIC_CODING_HARNESS_PRIVACY;
      delete env.AGENTIC_CODING_HARNESS_CONFIG;
      const p = spawnSync(NODE, isBun ? [CLI, ...args] : ["--import", import.meta.resolve("tsx"), CLI, ...args], { env: env as NodeJS.ProcessEnv, encoding: "utf8", cwd: stateDir });
      return { code: p.status ?? -1, stdout: p.stdout ?? "", stderr: p.stderr ?? "" };
    };
    return { stateDir, rubric, cli, launches: () => Number(fs.readFileSync(repliesFile + ".n", "utf8")) };
  }

  it("ach run --verify --judge --weight 0.6 --threshold: blended outcome on the record, exit follows the threshold", () => {
    const s = setup("cli-run", [GOOD]);
    const ok = s.cli(["run", "--agent", "null", "--json", "--verify", "true", "--judge", s.rubric, "--judge-agent", "fakejudge", "--weight", "0.6", "--threshold", "0.8", "add a migration"]);
    assert.equal(ok.code, 0, ok.stderr);
    const out = JSON.parse(ok.stdout) as { runId: string; outcome: { score: number; pass: boolean }; judge: { judgeRunId: string; score: number } };
    assert.equal(out.outcome.score, 0.85);
    assert.equal(out.outcome.pass, true);
    const rec = validRecord(s.stateDir, out.runId);
    assert.equal(rec.outcome?.score, 0.85);
    assert.equal(rec.judge?.score, GOOD_SCORE);
    const judgeRec = validRecord(s.stateDir, rec.judge!.judgeRunId!);
    assert.equal(judgeRec.agent, "fakejudge");
    assert.equal(judgeRec.metering, "tap");
    assert.equal(judgeRec.totals?.inputTokens, 150, "judge tokens metered on its own record");
    const strict = s.cli(["run", "--agent", "null", "--verify", "true", "--judge", s.rubric, "--judge-agent", "fakejudge", "--weight", "0.6", "--threshold", "0.9", "add a migration"]);
    assert.equal(strict.code, 1, strict.stdout + strict.stderr);
    assert.match(strict.stdout, /outcome    0\.85 fail \(threshold 0\.90; judge 0\.75 x 0\.6 \+ verify 1 x 0\.4\)/);
    // A failed checker fails the run though the blend (0.45) clears --threshold 0.1.
    const failed = s.cli(["run", "--agent", "null", "--verify", "false", "--judge", s.rubric, "--judge-agent", "fakejudge", "--weight", "0.6", "--threshold", "0.1", "add a migration"]);
    assert.equal(failed.code, 1, failed.stdout + failed.stderr);
    assert.match(failed.stdout, /outcome    0\.45 fail \(checker failed; threshold 0\.10; judge 0\.75 x 0\.6 \+ verify 0 x 0\.4\)/);
  });

  it("ach judge <runId>: --judge-retries bounds the attempts and an invalid reply is recorded as error", () => {
    const s = setup("cli-judge", ["no json here"]);
    const run = s.cli(["run", "--agent", "null", "--json", "add a migration"]);
    assert.equal(run.code, 0, run.stderr);
    const runId = (JSON.parse(run.stdout) as { runId: string }).runId;
    const j = s.cli(["judge", runId, "--rubric", s.rubric, "--agent", "fakejudge", "--judge-retries", "1", "--json"]);
    assert.equal(j.code, 1, j.stderr);
    assert.equal(s.launches(), 2);
    const rec = validRecord(s.stateDir, runId);
    assert.equal(rec.judge?.status, "error");
    assert.equal(rec.judge && "score" in rec.judge, false);
    assert.equal(rec.outcome?.status, "error");
    assert.equal(rec.outcome && "score" in rec.outcome, false);
  });

  it("ach judge <runId> scores a recorded run and prints the criteria", () => {
    const s = setup("cli-judge-ok", [GOOD]);
    const run = s.cli(["run", "--agent", "null", "--json", "add a migration"]);
    const runId = (JSON.parse(run.stdout) as { runId: string }).runId;
    const j = s.cli(["judge", runId, "--rubric", s.rubric, "--agent", "fakejudge"]);
    assert.equal(j.code, 0, j.stderr);
    assert.match(j.stdout, /judge      0\.75 \(3 criteria, judge run [0-9a-f]{8}, 180 tokens\)/);
    assert.match(j.stdout, /  0\.75  Reversible \(weight 2\)/);
    assert.equal(validRecord(s.stateDir, runId).judge?.score, GOOD_SCORE);
  });

  it("usage errors: judge tuning flags need --judge, --weight needs --verify, bad numbers are refused", () => {
    const s = setup("cli-usage", [GOOD]);
    const cases: Array<[string[], RegExp]> = [
      [["run", "--agent", "null", "--threshold", "0.8", "x"], /--threshold requires --judge/],
      [["run", "--agent", "null", "--judge", s.rubric, "--weight", "0.6", "x"], /--weight .* requires --verify/],
      [["run", "--agent", "null", "--judge", s.rubric, "--threshold", "1.5", "x"], /--threshold expects a number from 0 to 1/],
      [["run", "--agent", "null", "--judge", s.rubric, "--judge-max-tokens", "0", "x"], /--judge-max-tokens expects a positive integer/],
      [["judge", "nope", "--rubric", s.rubric], /no run record 'nope'/],
      [["judge", "nope"], /--rubric/],
    ];
    for (const [args, re] of cases) {
      const r = s.cli(args);
      assert.notEqual(r.code, 0, args.join(" "));
      assert.match(r.stderr, re, args.join(" "));
    }
    assert.equal(fs.existsSync(path.join(s.stateDir, "replies.json.n")), false, "no judge launched");
  });
});

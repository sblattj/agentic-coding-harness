// `ach bakeoff` (#281): measureTranscripts reads tokens + effort from the builder's own
// transcripts. Hand-written fixtures only (tests/fixtures/bakeoff/measure), no real transcripts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { claudeProjectSlug, measureTranscripts } from "../src/bakeoff/measure.ts";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "bakeoff", "measure");
const claudeProjectsDir = path.join(FIX, "claude-projects");
const codexSessionsDir = path.join(FIX, "codex-sessions");
const CLAUDE_CWD = "/tmp/bk/cell_1.x";
const day = new Date(2026, 10, 29, 12).getTime(); // local noon: the rollout dir is a local date
const claudeBase = { agent: "claude", cwd: CLAUDE_CWD, claudeProjectsDir, startedAt: day, endedAt: day + 1000 };

describe("claude", () => {
  it("slug replaces every non-alphanumeric char", () => {
    assert.equal(claudeProjectSlug(CLAUDE_CWD), "-tmp-bk-cell-1-x");
    assert.equal(claudeProjectSlug("/Users/a/.wt/r/x"), "-Users-a--wt-r-x");
  });

  it("dedupes message.id, folds subagents, splits advisor iterations by model", () => {
    const m = measureTranscripts({ ...claudeBase, sessionId: "S1", requestedEffort: "medium" });
    assert.ok(m);
    // m1 appears twice (last wins); m2 uses iterations (message + advisor_message); subagent s1.
    assert.deepEqual(m.byModel["opus-x"], { input: 11, output: 22, cacheRead: 100, cacheWrite: 5, reasoning: 0 });
    assert.deepEqual(m.byModel["adv-y"], { input: 50, output: 7, cacheRead: 0, cacheWrite: 0, reasoning: 0 });
    assert.deepEqual(m.byModel["sonnet-z"], { input: 3, output: 4, cacheRead: 5, cacheWrite: 6, reasoning: 0 });
    assert.deepEqual(m.tokens, { input: 64, output: 33, cacheRead: 105, cacheWrite: 11, reasoning: 0 });
    assert.equal(m.total, 64 + 33 + 105 + 11);
    // one advisor_message iteration (adv-y, 50 in + 7 out): split out by type
    assert.equal(m.advisor, 57);
    assert.equal(m.excludingAdvisor, 64 + 33 + 105 + 11 - 57);
    assert.deepEqual(m.advisorModels, ["adv-y"]);
    assert.equal(measureTranscripts({ ...claudeBase, sessionId: "S2" })?.advisor, 0, "no advisor iteration: 0");
    assert.equal(m.subagents, 1);
    assert.equal(m.transcripts.length, 2);
    assert.ok(m.transcripts[0]?.endsWith("S1.jsonl"));
    assert.ok(m.transcripts[1]?.endsWith(path.join("S1", "subagents", "agent-a1.jsonl")));
    assert.deepEqual(m.effortSeen, { medium: 5 }); // main: 1 api-request + 2 deduped assistants; sub: 1 + 1
    assert.equal(m.effortOk, true);
    assert.deepEqual(m.visibleNames, ["alpha-skill", "beta-skill"]);
  });

  it("effortOk is false when the requested effort differs or is undefined", () => {
    assert.equal(measureTranscripts({ ...claudeBase, sessionId: "S1", requestedEffort: "high" })?.effortOk, false);
    assert.equal(measureTranscripts({ ...claudeBase, sessionId: "S1" })?.effortOk, false);
  });

  it("one mismatching effort makes effortOk false", () => {
    const m = measureTranscripts({ ...claudeBase, sessionId: "S2", requestedEffort: "medium" });
    assert.ok(m);
    assert.deepEqual(m.effortSeen, { medium: 1, high: 1 });
    assert.equal(m.effortOk, false);
  });

  it("finds the session in any project dir when the cwd slug misses", () => {
    const m = measureTranscripts({ ...claudeBase, sessionId: "S1", cwd: "/elsewhere", requestedEffort: "medium", rawTranscript: path.join(FIX, "raw", "claude-ach.jsonl") });
    // S1 is found by the all-project-dirs fallback even with a wrong cwd.
    assert.ok(m);
    assert.equal(m.subagents, 1);
  });

  it("unions stream-json init skills + slash_commands into visibleNames, without double counting tokens", () => {
    const m = measureTranscripts({ ...claudeBase, sessionId: "S1", requestedEffort: "medium", rawTranscript: path.join(FIX, "raw", "claude-streamjson.jsonl") });
    assert.ok(m);
    assert.deepEqual(m.visibleNames, ["alpha-skill", "beta-skill", "raw-cmd", "raw-skill"]);
    assert.equal(m.tokens.input, 64); // the raw file's 999 is NOT added
    assert.equal(m.transcripts.some((t) => t.includes("raw")), false);
  });

  it("falls back to the raw file when the project transcript is missing", () => {
    const ach = measureTranscripts({ ...claudeBase, sessionId: "NOPE", rawTranscript: path.join(FIX, "raw", "claude-ach.jsonl"), requestedEffort: "medium" });
    assert.ok(ach);
    assert.deepEqual(ach.byModel["opus-x"], { input: 2, output: 15, cacheRead: 24, cacheWrite: 19, reasoning: 0 });
    assert.equal(ach.total, 2 + 15 + 24 + 19);
    assert.equal(ach.effortOk, false);
    assert.equal(ach.transcripts.length, 1);
    const sj = measureTranscripts({ ...claudeBase, sessionId: "NOPE", rawTranscript: path.join(FIX, "raw", "claude-streamjson.jsonl") });
    assert.equal(sj?.tokens.input, 999);
    assert.deepEqual(sj?.visibleNames, ["alpha-skill", "raw-cmd", "raw-skill"]);
  });

  it("returns null when nothing is found", () => {
    assert.equal(measureTranscripts({ ...claudeBase, sessionId: "NOPE" }), null);
    assert.equal(measureTranscripts({ ...claudeBase }), null);
    assert.equal(measureTranscripts({ ...claudeBase, sessionId: "NOPE", rawTranscript: path.join(FIX, "raw", "missing.jsonl") }), null);
  });
});

describe("codex", () => {
  const base = { agent: "codex", sessionId: "0000aaaa-0000-7000-8000-000000000001", cwd: path.join(FIX, "workdir"), codexSessionsDir, startedAt: day, endedAt: day + 60_000 };

  it("takes cumulative usage deltas, splits cached out of input, folds the spawned child rollout", () => {
    const m = measureTranscripts({ ...base, requestedEffort: "medium" });
    assert.ok(m);
    // main: input 3000-1500, cacheRead 1500, output 200 (reasoning 80 inside); the duplicate token_count adds nothing. child: 400 / 100 / 30 (5).
    assert.deepEqual(m.byModel["gpt-x"], { input: 1500, output: 200, cacheRead: 1500, cacheWrite: 0, reasoning: 80 });
    assert.deepEqual(m.byModel["gpt-y"], { input: 400, output: 30, cacheRead: 100, cacheWrite: 0, reasoning: 5 });
    assert.equal(m.total, 3200 + 530); // codex total_tokens of both rollouts
    assert.equal(m.tokens.reasoning, 85);
    assert.equal(m.subagents, 1);
    assert.equal(m.transcripts.length, 2);
    assert.deepEqual(m.effortSeen, { medium: 2 });
    assert.equal(m.effortOk, true);
  });

  it("effortOk false on mismatch or undefined request", () => {
    assert.equal(measureTranscripts({ ...base, requestedEffort: "high" })?.effortOk, false);
    assert.equal(measureTranscripts({ ...base })?.effortOk, false);
  });

  it("visibleNames come from skill dirs and prompt files", () => {
    const m = measureTranscripts({ ...base, requestedEffort: "medium" });
    assert.ok(m?.visibleNames.includes("cx-skill"));
    assert.ok(m?.visibleNames.includes("cx-prompt"));
  });

  it("finds the main rollout by cwd + time when there is no sessionId", () => {
    const { sessionId: _s, ...noId } = base;
    const t0 = Date.parse("2026-11-29T20:00:00.000Z");
    const m = measureTranscripts({ ...noId, cwd: "/tmp/bk/cx", startedAt: t0, endedAt: t0 + 120_000, requestedEffort: "medium" });
    assert.equal(m?.subagents, 1);
    assert.equal(m?.total, 3730);
  });

  it("falls back to a whole-tree filename search when the date window misses", () => {
    const m = measureTranscripts({ ...base, startedAt: day - 10 * 86_400_000, endedAt: day - 9 * 86_400_000 });
    assert.ok(m);
    assert.equal(m.tokens.output, 200); // main only: the child sits in the missed window
  });

  it("lists visible skills and prompts from the HOME the run had, not this process's HOME (#298)", () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ach-measure-home-")));
    try {
      const real = path.join(tmp, "real");
      const cell = path.join(tmp, "cell");
      fs.mkdirSync(path.join(real, ".agents", "skills", "operator-global-skill"), { recursive: true });
      fs.mkdirSync(path.join(real, ".codex", "prompts"), { recursive: true });
      fs.writeFileSync(path.join(real, ".codex", "prompts", "operator-prompt.md"), "x");
      fs.mkdirSync(path.join(cell, ".agents", "skills", "cell-skill"), { recursive: true });
      const confined = measureTranscripts({ ...base, home: cell });
      assert.ok(confined);
      assert.ok(confined.visibleNames.includes("cell-skill"), `the cell HOME's skills are listed: ${confined.visibleNames.join(",")}`);
      assert.ok(!confined.visibleNames.includes("operator-global-skill") && !confined.visibleNames.includes("operator-prompt"), `confined run listed another HOME: ${confined.visibleNames.join(",")}`);
      const other = measureTranscripts({ ...base, home: real });
      assert.ok(other?.visibleNames.includes("operator-global-skill") && other.visibleNames.includes("operator-prompt"), "control: the given HOME's skills and prompts are what is listed");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns null when nothing is found", () => {
    assert.equal(measureTranscripts({ ...base, sessionId: "does-not-exist" }), null);
    assert.equal(measureTranscripts({ ...base, codexSessionsDir: path.join(FIX, "nowhere") }), null);
    assert.equal(measureTranscripts({ ...base, agent: "gemini" }), null);
  });
});

describe("agy (#302)", () => {
  const rawTranscript = path.join(FIX, "raw", "agy-ach.jsonl");
  const agyBase = { agent: "agy", cwd: "/tmp/bk/cell_agy", rawTranscript, runId: "R1", startedAt: day, endedAt: day + 1000 };

  it("sums the run's usage events from ach's raw log into tokens.total, per model, thinking inside output", () => {
    const m = measureTranscripts(agyBase);
    assert.ok(m, "an agy run with a raw transcript is measured");
    // R1 only: input 1247 + output 363 + cacheRead 1005 + cacheWrite 0
    assert.equal(m.total, 2615);
    assert.deepEqual(m.tokens, { input: 1247, output: 363, cacheRead: 1005, cacheWrite: 0, reasoning: 120 });
    assert.deepEqual(Object.keys(m.byModel).sort(), ["gemini-4-flash", "gemini-4-neon-high", "unknown"]);
    assert.equal(m.byModel["gemini-4-neon-high"]?.input, 1200);
    assert.equal(m.byModel["unknown"]?.input, 7, "a model-less residual is kept, under unknown");
    assert.deepEqual(m.transcripts, [rawTranscript]);
    assert.equal(m.subagents, 0);
  });

  it("skips another run appended to the same session log", () => {
    assert.equal(measureTranscripts({ ...agyBase, runId: "R2" })?.total, 9900);
    assert.equal(measureTranscripts({ ...agyBase, runId: "R1" })?.total, 2615, "control: R1 excludes R2's 9900");
  });

  it("records no effort: agy reports none", () => {
    const m = measureTranscripts({ ...agyBase, requestedEffort: "high" });
    assert.deepEqual(m?.effortSeen, {});
    assert.equal(m?.effortOk, false);
  });

  it("returns null with no raw transcript or no usage events", () => {
    const { rawTranscript: _drop, ...noRaw } = agyBase;
    assert.equal(measureTranscripts(noRaw), null);
    assert.equal(measureTranscripts({ ...agyBase, rawTranscript: path.join(FIX, "nowhere.jsonl") }), null);
    assert.equal(measureTranscripts({ ...agyBase, runId: "R9" }), null, "no usage line of this run");
  });
});

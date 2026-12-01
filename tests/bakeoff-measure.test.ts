// `ach bakeoff` (#281): measureTranscripts reads tokens + effort from the builder's own
// transcripts. Hand-written fixtures only (tests/fixtures/bakeoff/measure), no real transcripts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { claudeProjectSlug, measureTranscripts, tokensUnavailable } from "../src/bakeoff/measure.ts";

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
    assert.equal(measureTranscripts({ ...base, agent: "gemini", geminiDir: path.join(FIX, "nowhere") }), null, "no gemini chats and no raw log");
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

// #313: every other builder in the adapter registry. Hand-written fixtures under FIX; a test never runs a builder CLI.
const raw = (name: string): string => path.join(FIX, "raw", name);
const NOON = Date.parse("2026-11-29T12:00:00.000Z");
const at = { cwd: "/tmp/bk/oc", startedAt: NOON, endedAt: NOON + 10_000, runId: "R1", home: path.join(FIX, "no-home") };
const hasSqlite3 = spawnSync("sqlite3", ["-version"], { stdio: "ignore" }).status === 0;

describe("opencode (#313)", { skip: hasSqlite3 ? false : "sqlite3 CLI not on PATH" }, () => {
  let tmp: string;
  let opencodeDb: string;
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bk-oc-"));
    opencodeDb = path.join(tmp, "opencode.db");
    const r = spawnSync("sqlite3", [opencodeDb], { input: fs.readFileSync(path.join(FIX, "opencode", "opencode.sql"), "utf8") });
    assert.equal(r.status, 0, String(r.stderr));
  });
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("reads the session row named in the raw log plus its child sessions, reasoning folded into output", () => {
    const m = measureTranscripts({ ...at, agent: "opencode", sessionId: "opencode-fallback", rawTranscript: raw("opencode-ach.jsonl"), opencodeDb, requestedEffort: "high" });
    assert.ok(m);
    assert.equal(m.source, "host");
    // ses_A 6393/181+24/165888 + child ses_B 1000/10+5; ses_Z (another dir) never counts
    assert.deepEqual(m.tokens, { input: 7393, output: 220, cacheRead: 165888, cacheWrite: 0, reasoning: 29 });
    assert.equal(m.total, 7393 + 220 + 165888);
    assert.deepEqual(Object.keys(m.byModel).sort(), ["prov/m-big", "prov/m-small"]);
    assert.equal(m.subagents, 1);
    assert.deepEqual(m.effortSeen, { high: 1 });
    assert.equal(m.effortOk, true);
  });

  it("finds the root session by directory and time when the raw log names none", () => {
    const m = measureTranscripts({ ...at, agent: "opencode", opencodeDb, startedAt: 1795950000000, endedAt: 1795950005000 });
    assert.equal(m?.total, 7393 + 220 + 165888);
  });

  it("two top-level sessions in the cwd and window: never summed, raw log instead with a note", () => {
    const wide = { ...at, agent: "opencode", opencodeDb, startedAt: 1795950000000, endedAt: 1795950300000 };
    assert.equal(measureTranscripts(wide), null, "no raw log: nothing, not ses_A + ses_Y");
    const m = measureTranscripts({ ...wide, rawTranscript: raw("opencode-nosession-ach.jsonl") });
    assert.equal(m?.source, "ach-raw");
    assert.equal(m?.total, 6393 + 181 + 24 + 165888);
    assert.match(m?.notes?.[0] ?? "", /2 top-level sessions/);
  });

  it("falls back to ach's raw log (labelled, reasoning folded) when the host db is missing", () => {
    const m = measureTranscripts({ ...at, agent: "opencode", rawTranscript: raw("opencode-ach.jsonl"), opencodeDb: path.join(tmp, "missing.db") });
    assert.equal(m?.source, "ach-raw");
    assert.equal(m?.total, 6393 + 181 + 24 + 165888);
  });
});

describe("gemini (#313)", () => {
  const geminiDir = path.join(FIX, "gemini-tmp");
  const gBase = { ...at, agent: "gemini", sessionId: "g1aaaaaa-0000-4000-8000-000000000001", geminiDir };

  it("uses gemini's own per-model result stats: every model, thoughts from total_tokens, other runs skipped", () => {
    const m = measureTranscripts({ ...gBase, rawTranscript: raw("gemini-ach.jsonl") });
    assert.ok(m);
    assert.equal(m.source, "ach-raw");
    // gem-pro: input_tokens 72985 INCLUDES cached 35249; thoughts = 74611 - 37736 - 35249 - 799 = 827
    assert.deepEqual(m.byModel["gem-pro"], { input: 37736, output: 1626, cacheRead: 35249, cacheWrite: 0, reasoning: 827 });
    // gem-util: input_tokens 100 EXCLUDES cached 800 (100 < 800); thoughts = 1000 - 100 - 800 - 60 = 40
    assert.deepEqual(m.byModel["gem-util"], { input: 100, output: 100, cacheRead: 800, cacheWrite: 0, reasoning: 40 });
    // gem-over: the slices (300 + 400 + 20) overshoot total_tokens 500: cache and output as reported, input clamped to 80
    assert.deepEqual(m.byModel["gem-over"], { input: 80, output: 20, cacheRead: 400, cacheWrite: 0, reasoning: 0 });
    assert.equal(m.total, 74611 + 1000 + 500, "= the sum of the CLI's total_tokens");
    assert.ok(m.notes?.some((n) => n.includes("thoughts")));
  });

  it("a run killed before its result line: the chat log, rewritten messages deduped (last wins), sub-agents added", () => {
    const m = measureTranscripts({ ...gBase, rawTranscript: raw("gemini-killed-ach.jsonl") });
    assert.ok(m);
    assert.equal(m.source, "host");
    assert.deepEqual(m.tokens, { input: 37736, output: 1626, cacheRead: 35249, cacheWrite: 0, reasoning: 827 });
    // = the CLI's own message totals 41100 + 30400 + 3111: a naive sum of every write would be far higher
    assert.equal(m.total, 74611);
    assert.deepEqual(Object.keys(m.byModel).sort(), ["gem-flash", "gem-pro"]);
    assert.equal(m.subagents, 1);
    assert.ok(m.notes?.some((n) => n.includes("builder model's turns only")));
  });

  it("no stats and no chat log: the canonical records", () => {
    const m = measureTranscripts({ ...gBase, sessionId: "nope0000-0000-4000-8000-000000000000", rawTranscript: raw("gemini-canon-ach.jsonl") });
    assert.equal(m?.source, "ach-raw");
    assert.equal(m?.total, 500);
  });
});

describe("copilot (#313)", () => {
  const cBase = { ...at, agent: "copilot", sessionId: "c0000000-0000-4000-8000-000000000001", copilotStateDir: path.join(FIX, "copilot-state") };

  it("this run = last shutdown minus the one before startedAt; cache split out of inputTokens", () => {
    const m = measureTranscripts({ ...cBase, requestedEffort: "high" });
    assert.ok(m);
    assert.equal(m.source, "host");
    assert.deepEqual(m.tokens, { input: 2098, output: 34, cacheRead: 2048, cacheWrite: 0, reasoning: 10 });
    assert.equal(m.total, 4180);
    assert.deepEqual(m.effortSeen, { high: 1 }, "the earlier run's medium is not this run's");
    assert.equal(m.effortOk, true);
  });

  it("whole session when every shutdown is inside the run", () => {
    const m = measureTranscripts({ ...cBase, startedAt: NOON - 3 * 3600_000 });
    assert.equal(m?.total, 5146 - 2548 + 44 + 2548);
  });
});

describe("prime (#313)", () => {
  it("sums assistant usage of the root session and its children; zero and child_usage_attributed lines skipped", () => {
    const m = measureTranscripts({ ...at, agent: "prime", sessionId: "01a0aaaa-0000-7000-8000-000000000001", primeAgentDir: path.join(FIX, "prime-agent"), requestedEffort: "high" });
    assert.ok(m);
    assert.equal(m.source, "host");
    assert.deepEqual(m.tokens, { input: 311, output: 31, cacheRead: 5, cacheWrite: 2, reasoning: 0 });
    assert.equal(m.total, 349);
    assert.equal(m.subagents, 1);
    assert.deepEqual(m.effortSeen, { high: 1 });
  });
});

describe("raw-log builders: cursor, null, agents.d descriptors (#313)", () => {
  it("cursor: the result.usage record", () => {
    const m = measureTranscripts({ ...at, agent: "cursor", rawTranscript: raw("cursor-ach.jsonl") });
    assert.equal(m?.source, "ach-raw");
    assert.equal(m?.total, 31778);
  });
  it("null: this run's records only", () => {
    const m = measureTranscripts({ ...at, agent: "null", rawTranscript: raw("null-ach.jsonl") });
    assert.deepEqual(m?.tokens, { input: 24, output: 16, cacheRead: 0, cacheWrite: 0, reasoning: 0 });
    assert.equal(m?.total, 40);
  });
  it("a tap-metered descriptor sums its usage records", () => {
    const m = measureTranscripts({ ...at, agent: "mytool", rawTranscript: raw("mytool-ach.jsonl"), metering: "tap" });
    assert.equal(m?.total, 24);
    assert.equal(tokensUnavailable({ ...at, agent: "mytool", metering: "tap" }), null);
  });
});

describe("no token data: explicit, never 0 (#313)", () => {
  it("kiro: no measure; unavailable with this run's credits", () => {
    const o = { ...at, agent: "kiro", rawTranscript: raw("kiro-ach.jsonl") };
    assert.equal(measureTranscripts(o), null, "placeholder records are not a measure");
    const u = tokensUnavailable(o);
    assert.ok(u);
    assert.match(u.reason, /no token counts/);
    assert.equal(u.credits, 0.75);
    assert.match(tokensUnavailable({ ...at, agent: "kiro-ide" })?.reason ?? "", /kiro-ide/);
  });
  it("a metering:none descriptor is unavailable", () => {
    const o = { ...at, agent: "mynone", rawTranscript: raw("mynone-ach.jsonl"), metering: "none" };
    assert.equal(measureTranscripts(o), null);
    assert.match(tokensUnavailable(o)?.reason ?? "", /metering "none"/);
  });
  it("a builder with token data is never unavailable (a missing transcript stays null)", () => {
    for (const agent of ["claude", "codex", "agy", "opencode", "gemini", "copilot", "prime", "cursor", "null"]) assert.equal(tokensUnavailable({ ...at, agent }), null, agent);
  });
});

// Every cost total in the CLI, MCP and file exports, for the same four sums:
//   none     no usage has a price     -> no total (null in JSON, n/a in text)
//   partial  only some of it has one  -> the known part, marked, with how many are missing
//   full     all of it has one        -> the plain total, no mark
//   zero     all of it really cost $0 -> a true 0
// The `none` case also sweeps each whole output: no cost key may be 0, no text may say $0.
import "./support/no-network.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { after, before, describe, it } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { auditRuns } from "../src/cli/audit.ts";
import { unexplainedDays } from "../src/cli/compare-periods.ts";
import { frame, renderTitle, sparkCostLine, titleStats } from "../src/cli/dash.ts";
import { formatCursorExportText, importCursorUsageExports } from "../src/cli/import.ts";
import { lastNDays, sparkline } from "../src/cli/sparkline.ts";
import { StatusSnapshotSchema, deriveBudget, formatBudgetCell } from "../src/cli/status.ts";
import { formatRepeatGroupLine, repeatGroupRollup } from "../src/cli/trials.ts";
import { addKnownCost, compareCost, costTotal, unpricedNote } from "../src/core/cost-total.ts";
import { RunRecordSchema, type RunRecord } from "../src/core/registry.ts";
import type { AgentEvent } from "../src/core/types.ts";
import { paceFromSamples } from "../src/core/usage-windows.ts";
import { computeGlobalStats } from "../src/web/stats.ts";
import { AtifWriter } from "../src/emitters/atif.ts";
import { registerInspectTools } from "../src/mcp/tools-inspect.ts";

const CLI = new URL("../src/cli/ach.ts", import.meta.url).pathname;
const STATE_ENV = "AGENTIC_CODING_HARNESS_STATE_DIR";
const HOUR = 3_600_000;
const NOW = Date.now();

const CASES = ["none", "partial", "full", "zero"] as const;
type Case = (typeof CASES)[number];
/** The stated cost of the two usage records of each case; null = a model nothing can price. */
const COSTS: Record<Case, [number | null, number | null]> = {
  none: [null, null],
  partial: [2, null],
  full: [2, 3],
  zero: [0, 0],
};
const TOTAL: Record<Case, number | null> = { none: null, partial: 2, full: 5, zero: 0 };
const MISSING: Record<Case, number> = { none: 2, partial: 1, full: 0, zero: 0 };

const tmps: string[] = [];
const mk = (p: string): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  tmps.push(d);
  return d;
};
after(() => {
  for (const d of tmps) fs.rmSync(d, { recursive: true, force: true });
});

const tok = { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** One stored run whose cost is `cost` dollars, or unknown when null. */
function runRecord(i: number, cost: number | null, over: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: `run-${i}`, agent: "claude", sessionId: `s${i}`, status: "success", exitStatus: "success",
    startedAt: NOW - 600_000 + i, updatedAt: NOW - 500_000 + i, endedAt: NOW - 500_000 + i,
    totals: { ...tok, costUsd: cost ?? 0 },
    usage: { tokens: { available: true, source: "tap" }, credits: { available: false }, usd: { available: cost !== null } },
    ...over,
  } as unknown as RunRecord;
}
const runsOf = (c: Case, over: (i: number) => Partial<RunRecord> = () => ({})): RunRecord[] => COSTS[c].map((cost, i) => runRecord(i, cost, over(i)));

const state = {} as Record<Case, string>;
before(() => {
  for (const c of CASES) {
    const dir = mk(`ach-totals-${c}-`);
    state[c] = dir;
    fs.mkdirSync(path.join(dir, "raw", "claude"), { recursive: true });
    COSTS[c].forEach((cost, i) => {
      const row = { ts: new Date(NOW - 600_000 + i).toISOString(), agent: "claude", sessionId: `s${i}`, model: cost === null ? "made-up-model-9" : "claude-sonnet-4-6", ...tok, reasoningTokens: 0, ...(cost !== null ? { costUsd: cost } : {}) };
      fs.writeFileSync(path.join(dir, "raw", "claude", `s${i}.jsonl`), JSON.stringify(row) + "\n");
    });
  }
});

function cli(c: Case, args: string[], input?: string): string {
  const env: Record<string, string | undefined> = { ...process.env, AGENTIC_CODING_HARNESS_TZ: "UTC", [STATE_ENV]: state[c], HOME: mk("ach-totals-home-") };
  delete env.AGENTIC_CODING_HARNESS_COST_MODE;
  delete env.AGENTIC_CODING_HARNESS_BUDGET_USD;
  const isBun = (process.versions as { bun?: string }).bun !== undefined;
  const p = spawnSync(process.execPath, isBun ? [CLI, ...args] : ["--import", "tsx", CLI, ...args], { env: env as NodeJS.ProcessEnv, encoding: "utf8", input: input ?? "" });
  assert.equal(p.status, 0, `ach ${args.join(" ")}: ${p.stderr}`);
  return p.stdout;
}

interface Total { costUsd: number | null; costPartial?: boolean }
function checkTotal(c: Case, got: Total, where: string): void {
  assert.equal(got.costUsd, TOTAL[c], `${where}: costUsd`);
  assert.equal(got.costPartial, c === "partial" ? true : undefined, `${where}: costPartial`);
}

/** Every cost-like key below `v` whose value is exactly 0. */
function zeroCosts(v: unknown, at = ""): string[] {
  if (typeof v !== "object" || v === null) return [];
  return Object.entries(v).flatMap(([k, x]) => (x === 0 && /cost|usd/i.test(k) && k !== "costDisagreements" /* a count */ ? [`${at}.${k}`] : zeroCosts(x, `${at}.${k}`)));
}

describe("the rule", () => {
  it("costTotal: nothing priced, some, all, and nothing to sum", () => {
    assert.deepEqual(costTotal(0, 2, 2), { costUsd: null });
    assert.deepEqual(costTotal(2, 2, 1), { costUsd: 2, costPartial: true });
    assert.deepEqual(costTotal(0, 2, 0), { costUsd: 0 });
    assert.deepEqual(costTotal(0, 0, 0), { costUsd: 0 });
  });
  it("text note, adding and sorting", () => {
    assert.deepEqual([unpricedNote(2, 2), unpricedNote(2, 1), unpricedNote(2, 0)], [" (+2 unpriced)", " (partial, +1 unpriced)", ""]);
    assert.deepEqual([addKnownCost(null, null), addKnownCost(null, 0), addKnownCost(1, undefined), addKnownCost(1, 2)], [null, 0, 1, 3]);
    assert.deepEqual([null, 3, 0, undefined, 1].sort(compareCost).slice(0, 3), [0, 1, 3], "an unknown cost never ranks as the cheapest");
  });
});

for (const c of CASES) {
  describe(`${c}: ach stats`, () => {
    it("--json: total and every bucket", () => {
      const j = JSON.parse(cli(c, ["stats", "--json", "--state-only", "--by", "week", "--by", "month"]));
      checkTotal(c, j.total, "total");
      assert.equal(j.total.unpricedRecords, MISSING[c]);
      checkTotal(c, j.byAgent.claude, "byAgent");
      for (const map of ["byDay", "byWeek", "byMonth"]) for (const b of Object.values(j[map] ?? {})) checkTotal(c, b as Total, map);
      if (c === "none") assert.deepEqual(zeroCosts(j), []);
    });
    it("text", () => {
      const out = cli(c, ["stats", "--state-only"]);
      const line = out.split("\n").find((l) => l.startsWith("totals"))!;
      assert.match(line, { none: /cost=n\/a.* unpriced=2/, partial: /cost=\$2\.0000.* unpriced=1 costPartial=true/, full: /cost=\$5\.0000/, zero: /cost=\$0\.0000/ }[c]);
      if (c === "none") assert.doesNotMatch(out, /\$0/);
      if (c === "full" || c === "zero") assert.doesNotMatch(out, /unpriced=|costPartial/);
    });
    it("--blocks with a plan and a budget", () => {
      const args = ["stats", "--state-only", "--blocks", "--plan-window-usd", "10", "--budget-usd", "4"];
      const j = JSON.parse(cli(c, [...args, "--json"]));
      checkTotal(c, j.blocks.at(-1), "block");
      assert.equal(j.pace.budget, { none: "unknown", partial: "unknown", full: "exhausted", zero: "ok" }[c]);
      assert.equal(j.pace.spentUsd, TOTAL[c]);
      if (c === "none") assert.deepEqual(zeroCosts(j), []);
      const text = cli(c, args);
      assert.match(text, { none: /budget \$4 spend n\/a/, partial: /budget \$4 spend at least \$2\.0000 \(partial/, full: /budget \$4 exhausted/, zero: /budget \$4 hit at/ }[c]);
      if (c === "none") assert.doesNotMatch(text, /\$0/);
      if (c === "partial") assert.match(text, /\(partial, \+1 unpriced\)/);
    });
    it("--plan percent of the window", () => {
      const args = ["stats", "--state-only", "--blocks", "--plan", "custom", "--plan-window-tokens", "6000", "--plan-window-usd", "20"];
      const { current } = JSON.parse(cli(c, [...args, "--json"])).plan;
      assert.equal(current.usdPct, { none: null, partial: 10, full: 25, zero: 0 }[c]);
      assert.equal(current.costPartial, c === "partial" ? true : undefined);
      assert.match(cli(c, args), { none: /n\/a of \$20\.00 \(\+2 unpriced\)/, partial: /10(\.0)?% of \$20\.00 \(partial, \+1 unpriced\)/, full: /25(\.0)?% of \$20\.00(?! \()/, zero: /0(\.0)?% of \$20\.00(?! \()/ }[c]);
    });
    it("--by rows", () => {
      const j = JSON.parse(cli(c, ["stats", "--state-only", "--by", "project", "--by", "branch", "--by", "pr", "--by", "desk", "--by", "model", "--json"]));
      const maps = Object.entries(j).filter(([k]) => ["byProject", "byBranch", "byPr", "byDesk"].includes(k)) as [string, Record<string, Total>][];
      assert.ok(maps.length >= 3, Object.keys(j).join(" "));
      for (const [k, map] of maps) for (const [row, b] of Object.entries(map)) checkTotal(c, b, `${k}.${row}`);
      const models = Object.values(j.byModel as Record<string, Total>);
      assert.deepEqual(models.map((m) => m.costUsd).sort(compareCost), { none: [null], partial: [2, null], full: [5], zero: [0] }[c]);
      if (c === "none") assert.deepEqual(zeroCosts(j), []);
      const row = cli(c, ["stats", "--state-only", "--by", "project"]).split("-- by project\n")[1]!.split("\n")[0]!;
      assert.match(row, { none: /cost=n\/a.* unpriced=2$/, partial: /cost=\$2\.0000.* unpriced=1 costPartial=true$/, full: /cost=\$5\.0000(?!.*unpriced)/, zero: /cost=\$0\.0000(?!.*unpriced)/ }[c]);
    });
    it("--compare", () => {
      const j = JSON.parse(cli(c, ["stats", "--state-only", "--days", "1", "--compare", "prev", "--json"]));
      checkTotal(c, j.compare.current.totals, "compare.current");
      assert.equal(j.compare.current.totals.unpricedRecords, MISSING[c] || undefined);
      assert.equal(j.compare.delta.costPartial, c === "partial" ? true : undefined);
      const text = cli(c, ["stats", "--state-only", "--days", "1", "--compare", "prev"]);
      if (MISSING[c]) assert.ok(text.includes(`cost leaves out records with no price: current${unpricedNote(2, MISSING[c])}`), text);
      else assert.doesNotMatch(text, /no price/);
    });
    it("--spark cost", () => {
      const j = JSON.parse(cli(c, ["stats", "--state-only", "--days", "2", "--spark", "cost", "--json"]));
      assert.equal(j.spark.values.at(-1), TOTAL[c]);
      assert.equal(j.spark.costPartial, MISSING[c] ? true : undefined);
    });
  });

  describe(`${c}: status, statusline and export`, () => {
    it("status --json, --compact and text", () => {
      const s = JSON.parse(cli(c, ["status", "--json", "--budget-usd", "10"]));
      assert.ok(StatusSnapshotSchema.strict().safeParse(s).success);
      assert.equal(s.schemaVersion, 2);
      checkTotal(c, s.today, "today");
      checkTotal(c, s.today.byAgent.claude, "today.byAgent");
      checkTotal(c, s.block, "block");
      assert.equal(s.budget.state, { none: "unknown", partial: "unknown", full: "ok", zero: "ok" }[c]);
      if (c === "none") assert.deepEqual(zeroCosts(s), []);
      const compact = cli(c, ["status", "--compact", "--budget-usd", "10"]);
      assert.match(compact, { none: /cost_today=n\/a budget_left=n\/a unpriced=2$/m, partial: /cost_today=\$2\.0000 budget_left=\$8\.0000 unpriced=1 costPartial=true$/m, full: /cost_today=\$5\.0000 budget_left=\$5\.0000$/m, zero: /cost_today=\$0\.0000 budget_left=\$10\.0000$/m }[c]);
      const human = cli(c, ["status", "--budget-usd", "10"]);
      assert.match(human, { none: /^today +n\/a \(claude=n\/a \(\+2 unpriced\)\) \(\+2 unpriced\)/m, partial: /^today +\$2\.0000 .*\(partial, \+1 unpriced\)/m, full: /^today +\$5\.0000/m, zero: /^today +\$0\.0000/m }[c]);
      assert.match(human, { none: /n\/a left of \$10/, partial: /at most \$8\.0000 left of \$10.*at least 20% used/, full: /\$5\.0000 left of \$10/, zero: /\$10\.0000 left of \$10/ }[c]);
      if (c === "none") assert.doesNotMatch(human + compact, /\$0/);
    });
    it("statusline", () => {
      const out = cli(c, ["statusline", "--no-cache"], "{}");
      assert.match(out, { none: /today n\/a \(\+2 unpriced\) · block n\/a/, partial: /today \$2\.0000 \(partial, \+1 unpriced\) · block \$2\.0000 \(partial, \+1 unpriced\)/, full: /today \$5\.0000 · block \$5\.0000/, zero: /today \$0\.0000 · block \$0\.0000/ }[c]);
    });
    it("export stats.csv", () => {
      const out = path.join(mk("ach-totals-export-"), "dump");
      cli(c, ["export", "--out", out]);
      const [head, ...rows] = fs.readFileSync(path.join(out, "stats.csv"), "utf8").trim().split("\r\n").map((l) => l.split(","));
      const total = rows.find((r) => r[0] === "total")!;
      const col = (name: string): string => total[head!.indexOf(name)]!;
      assert.deepEqual([col("costUsd"), col("unpricedRecords"), col("costPartial")], [TOTAL[c] === null ? "" : String(TOTAL[c]), String(MISSING[c]), c === "partial" ? "true" : ""]);
    });
  });

  describe(`${c}: MCP, dash, repeats, audit and ATIF`, () => {
    it("MCP harness_stats", async () => {
      const tools = new Map<string, (a: unknown) => Promise<unknown>>();
      const before = process.env[STATE_ENV];
      try {
        registerInspectTools({ registerTool: (t: { name: string; handler: (a: unknown) => Promise<unknown> }) => void tools.set(t.name, t.handler) } as never, { stateDir: state[c] } as never);
        const j = (await tools.get("harness_stats")!({})) as { total: Total; byAgent: Record<string, Total> };
        checkTotal(c, j.total, "total");
        checkTotal(c, j.byAgent.claude!, "byAgent");
      } finally {
        if (before === undefined) delete process.env[STATE_ENV];
        else process.env[STATE_ENV] = before;
      }
    });
    it("dash footer, trend and title", () => {
      const recs = runsOf(c, () => ({ startedAt: Date.now() - 1000 }));
      const footer = frame(recs, "/s", true, 240, false).split("\n").find((l) => l.includes("q quit"))!;
      assert.match(footer, { none: /cost n\/a \(\+2 unpriced\)/, partial: /cost \$2\.0+\S* \(partial, \+1 unpriced\)/, full: /cost \$5\.0/, zero: /cost \$0\.0/ }[c]);
      const spend = renderTitle("{spend}", titleStats(recs, true));
      assert.match(spend, { none: /^n\/a$/, partial: /^\$2\.00\S* \(partial, \+1 unpriced\)$/, full: /^\$5\.00/, zero: /^\$0\.00/ }[c]);
      const trend = sparkCostLine(recs, true);
      assert.match(trend, { none: /max=n\/a \(\+2 unpriced\)$/, partial: /max=\$2\.\S+ \(partial, \+1 unpriced\)$/, full: /max=\$5\.\S+$/, zero: /max=\$0\.\S+$/ }[c]);
    });
    it("repeat group", () => {
      const [g] = repeatGroupRollup(runsOf(c, (i) => ({ repeat: { group: "abcdef0123", index: i, count: 2 } }) as Partial<RunRecord>));
      assert.equal(g!.totalCostUsd, TOTAL[c] ?? undefined);
      assert.equal(g!.costPartial, c === "partial" ? true : undefined);
      assert.equal(g!.unpricedRuns, MISSING[c] || undefined);
      assert.equal(g!.meanCostUsd, { none: undefined, partial: undefined, full: 2.5, zero: 0 }[c]);
      const line = formatRepeatGroupLine(g!, (n) => `$${n.toFixed(4)}`);
      assert.match(line, { none: /cost=n\/a \(\+2 unpriced\) mean=n\/a/, partial: /cost=\$2\.0000 \(partial, \+1 unpriced\) mean=n\/a/, full: /cost=\$5\.0000 mean=\$2\.5000/, zero: /cost=\$0\.0000 mean=\$0\.0000/ }[c]);
    });
    it("days whose usage has no transcript", () => {
      const u = unexplainedDays(runsOf(c, () => ({ rawTranscript: "/made-up/gone.jsonl" })), { sinceMs: NOW - HOUR, untilMs: NOW + 1 }, "UTC", new Set(), () => false);
      checkTotal(c, u, "all days");
      assert.equal(u.unpricedRuns, MISSING[c] || undefined);
      for (const d of u.days) checkTotal(c, d, d.day);
    });
    it("audit totals", () => {
      const dir = mk("ach-totals-audit-");
      fs.mkdirSync(path.join(dir, "runs"), { recursive: true });
      fs.mkdirSync(path.join(dir, "raw"), { recursive: true });
      runsOf(c).forEach((r, i) => {
        const cost = COSTS[c][i];
        const raw = path.join(dir, "raw", `claude-${r.sessionId}.jsonl`);
        fs.writeFileSync(path.join(dir, "runs", `${r.runId}.json`), JSON.stringify({ ...r, rawTranscript: raw }));
        fs.writeFileSync(raw, JSON.stringify({ type: "usage", agent: "claude", sessionId: r.sessionId, timestamp: r.startedAt, usage: { agent: "claude", model: cost === null ? "made-up-model-9" : "claude-sonnet-4-6", ...tok, ...(cost !== null ? { costUsd: cost } : {}) } }) + "\n");
      });
      const res = auditRuns({ stateDir: dir });
      assert.equal(res.rows.filter((r) => r.status !== "unverifiable").length, 2, JSON.stringify(res.rows));
      checkTotal(c, res.total.recorded, "recorded");
      assert.equal(res.total.recorded.unpricedRuns, MISSING[c] || undefined);
      assert.equal(res.total.recomputed.unpricedRuns, MISSING[c] || undefined);
      assert.equal(res.total.recomputed.costUsd === null, c === "none");
      assert.equal(res.total.recomputed.costPartial, c === "partial" ? true : undefined);
    });
    it("ATIF final metrics", () => {
      const events = COSTS[c].flatMap((cost, i) => [
        { type: "message", role: "assistant", text: `m${i}`, timestamp: NOW + i },
        { type: "usage", usage: { agent: "claude", ...tok, ...(cost !== null ? { costUsd: cost } : {}) }, timestamp: NOW + i },
      ]) as unknown as AgentEvent[];
      const t = AtifWriter.fromEvents(events, { agent: "claude", version: "1", modelName: "m" }).toTrajectory();
      assert.equal(t.final_metrics.total_cost_usd, TOTAL[c]);
      assert.deepEqual(t.final_metrics.extra, { none: { unpriced_usages: 2 }, partial: { cost_partial: true, unpriced_usages: 1 }, full: undefined, zero: undefined }[c]);
      if (c === "none") assert.deepEqual(zeroCosts(t.final_metrics), []);
    });
  });
}

it("an ATIF step whose usage is only partly priced says so", () => {
  const usage = (cost?: number) => ({ type: "usage", usage: { agent: "claude", ...tok, ...(cost !== undefined ? { costUsd: cost } : {}) }, timestamp: NOW });
  const step = (...costs: (number | undefined)[]) => {
    const events = [{ type: "message", role: "assistant", text: "m", timestamp: NOW }, ...costs.map(usage)] as unknown as AgentEvent[];
    return AtifWriter.fromEvents(events, { agent: "claude", version: "1", modelName: "m" }).toTrajectory().steps.at(-1)!.metrics;
  };
  assert.deepEqual([step(2, undefined).cost_usd, step(2, undefined).extra], [2, { cost_partial: true, unpriced_usages: 1 }]);
  assert.deepEqual([step(2, 3).cost_usd, step(2, 3).extra], [5, undefined]);
  assert.deepEqual([step(undefined).cost_usd, step(undefined).extra], [null, undefined]);
});

it("dash counts a credits-only run as missing from the dollar total, like /api/stats", () => {
  const credits = runRecord(1, null, { agent: "kiro", totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, credits: 3 }, usage: { tokens: { available: false }, credits: { available: true, value: 3 }, usd: { available: false } } as unknown as RunRecord["usage"] });
  const footer = (recs: RunRecord[]) => frame(recs, "/s", true, 240, false).split("\n").at(-1)!;
  assert.match(footer([credits]), /cost n\/a \(\+1 unpriced\)/);
  assert.match(footer([runRecord(2, 2), credits]), /cost \$2\.0000\S* \(partial, \+1 unpriced\)/);
  assert.equal(computeGlobalStats([credits]).costUsd, null);
  assert.equal(computeGlobalStats([runRecord(2, 2), credits]).unpricedRuns, 1);
});

describe("ach watch: one session, two models", () => {
  // Watch prices tokens itself, so an override file gives the made-up models their prices.
  const MODELS: Record<Case, [string, string]> = { none: ["made-up-x", "made-up-y"], partial: ["made-up-two", "made-up-x"], full: ["made-up-two", "made-up-three"], zero: ["made-up-free", "made-up-gratis"] };
  for (const c of CASES) {
    it(c, async () => {
      const home = mk("ach-totals-watch-");
      const dir = path.join(home, ".claude", "projects", "proj");
      fs.mkdirSync(dir, { recursive: true });
      const prices = path.join(home, "prices.json");
      const at = (usd: number) => ({ input_cost_per_token: usd / 1000, output_cost_per_token: 0 });
      fs.writeFileSync(prices, JSON.stringify({ "made-up-two": at(2), "made-up-three": at(3), "made-up-free": at(0), "made-up-gratis": at(0) }));
      fs.writeFileSync(path.join(dir, "s.jsonl"), MODELS[c].map((model, i) => JSON.stringify({ type: "assistant", timestamp: new Date(NOW - 60_000 + i).toISOString(), sessionId: "sess", requestId: `r${i}`, message: { id: `m${i}`, model, usage: { input_tokens: 1000, output_tokens: 0 } } }) + "\n").join(""));
      const stateDir = path.join(home, "state");
      const args = ["watch", "--since", new Date(NOW - 2 * 86_400_000).toISOString().slice(0, 10)];
      const isBun = (process.versions as { bun?: string }).bun !== undefined;
      const child = spawn(process.execPath, isBun ? [CLI, ...args] : ["--import", "tsx", CLI, ...args], { env: { ...process.env, HOME: home, [STATE_ENV]: stateDir, AGENTIC_CODING_HARNESS_TZ: "", AGENTIC_CODING_HARNESS_PRICING_OVERRIDE: prices } });
      let out = "";
      child.stdout.on("data", (d) => (out += String(d)));
      const closed = new Promise((r) => child.once("close", r));
      // The first poll writes the offsets file last, after its lines are printed.
      for (const end = Date.now() + 30_000; Date.now() < end && child.exitCode === null && !fs.existsSync(path.join(stateDir, "offsets.json")); ) await new Promise((r) => setTimeout(r, 100));
      child.kill("SIGKILL");
      await closed;
      assert.match(out, { none: /cacheW n\/a \(\+2 unpriced\) source/, partial: /cacheW \$2\.0000\S* \(partial, \+1 unpriced\) source/, full: /cacheW \$5\.0000\S* source/, zero: /cacheW \$0\.0000\S* source/ }[c]);
    });
  }
});

describe("budgets never call an unknown or partial spend ok", () => {
  it("status budget", () => {
    assert.deepEqual([deriveBudget(null, 10), deriveBudget(5, 10, true), deriveBudget(8, 10, true), deriveBudget(11, 10, true), deriveBudget(5, 10)].map((b) => b.configured && b.state), ["unknown", "unknown", "near", "exceeded", "ok"]);
    assert.equal(formatBudgetCell(deriveBudget(null, 10)), "n/a left of $10.0000 (spend unknown)");
  });
  it("dash pace: a run with an unknown cost", () => {
    const sample = (t: number, costUsd: number | null) => ({ t, costUsd, tokens: 100 });
    assert.equal(paceFromSamples([sample(NOW - HOUR, null), sample(NOW, null)], { now: NOW, budgetUsd: 5 }).budget, "unknown");
    assert.equal(paceFromSamples([sample(NOW - HOUR, 0), sample(NOW, 1)], { now: NOW, budgetUsd: 5 }).budget, "ok");
  });
});

describe("Cursor export import", () => {
  for (const c of CASES) {
    it(c, () => {
      const dir = mk("ach-totals-cursor-");
      const file = path.join(dir, "usage.json");
      const events = COSTS[c].map((cost, i) => ({ timestamp: String(NOW + i), model: "m", isTokenBasedCall: true, tokenUsage: { inputTokens: 10 + i, outputTokens: 5 }, ...(cost !== null ? { chargedCents: cost * 100 } : {}) }));
      fs.writeFileSync(file, JSON.stringify({ usageEventsDisplay: events }));
      const res = importCursorUsageExports({ files: [file], stateDir: dir, dryRun: true });
      checkTotal(c, res.files[0]!, "import");
      assert.equal(res.files[0]!.unpricedRecords, MISSING[c] || undefined);
      const text = formatCursorExportText(res);
      assert.match(text, { none: /reported-cost=n\/a \(\+2 unpriced\)$/m, partial: /reported-cost=\$2\.0000 \(partial, \+1 unpriced\)$/m, full: /reported-cost=\$5\.0000$/m, zero: /reported-cost=\$0\.0000$/m }[c]);
    });
  }
});

describe("sparkline", () => {
  const day = (costUsd: number | null) => ({ costUsd, inputTokens: 1, outputTokens: 1 });
  it("an unknown day is a gap, an empty or free day is the lowest bar", () => {
    const v = lastNDays({ "2026-01-01": day(4), "2026-01-02": day(null), "2026-01-04": day(0) }, 4, "cost");
    assert.deepEqual(v, [4, null, 0, 0]);
    assert.equal(sparkline(v), "█·▁▁");
    assert.equal(sparkline([null, null], { ascii: true }), "min=n/a max=n/a");
  });
});

describe("judge cost in the run record", () => {
  const judge = { status: "error", error: "x", weights: { a: 1 }, agent: "claude", rubric: { sha256: "0".repeat(64) }, tokens: 5, limits: { maxTokens: 1, wallMs: 1, retries: 0 }, at: 1 };
  const attempt = { runId: "j", exitStatus: "success", tokens: 5 };
  it("a stored record keeps an unknown and a partial judge cost", () => {
    for (const j of [
      { ...judge, attempts: [{ ...attempt, costUsd: null }], costUsd: null, unpricedAttempts: 1 },
      { ...judge, attempts: [{ ...attempt, costUsd: null }, { ...attempt, costUsd: 1 }], costUsd: 1, costPartial: true, unpricedAttempts: 1 },
    ]) {
      const parsed = RunRecordSchema.parse({ ...runRecord(0, 1), judge: j });
      assert.deepEqual(parsed.judge, j);
    }
  });
});

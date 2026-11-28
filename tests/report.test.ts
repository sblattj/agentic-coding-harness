import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, describe, test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { esc, renderReport } from "../src/report/html.ts";
import { loadTrials, toLoadedRun } from "../src/report/model.ts";
import type { LoadedRun } from "../src/report/model.ts";
import { writeRunRecord } from "../src/core/registry.ts";

const CLI = new URL("../src/cli/ach.ts", import.meta.url).pathname;
const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "trials");

function runCli(args: string[]): { code: number; stdout: string; stderr: string } {
  // bun runs .ts natively; node needs the tsx loader.
  const isBun = (process.versions as { bun?: string }).bun !== undefined;
  const p = spawnSync(process.execPath, isBun ? [CLI, ...args] : ["--import", "tsx", CLI, ...args], {
    encoding: "utf8",
  });
  return { code: p.status ?? -1, stdout: p.stdout ?? "", stderr: p.stderr ?? "" };
}

/** Minimal LoadedRun for pure-render tests (no disk access). */
function fakeRun(over: Partial<LoadedRun>): LoadedRun {
  return {
    agent: "x",
    trialDir: "/tmp/x",
    trialLabel: "20260910-000000",
    result: {
      runId: "r1",
      sessionId: "s1",
      events: [{ type: "session", timestamp: 1 } as never],
      tokens: [],
      totalCost: 0,
      durationMs: 1000,
      exitStatus: "success",
      warnings: [],
    },
    wallSecs: null,
    hasStderr: false,
    model: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsd: undefined,
    credits: null,
    task: null,
    ...over,
  };
}

describe("harness report", () => {
  let tmp: string;
  let out: string;

  before(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "harness-report-"));
    out = path.join(tmp, "report.html");
  });
  after(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  test("scans a trials root into one multi-trial HTML report", async () => {
    const r = runCli(["report", FIXTURES, "--out", out]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /wrote .*report\.html/);
    const html = await fs.readFile(out, "utf8");
    assert.ok(html.length > 1000);
    assert.ok(html.startsWith("<!doctype html>"));
    // self-contained: no external stylesheet/script/font references
    assert.doesNotMatch(html, /<link/i);
    assert.doesNotMatch(html, /src="(?!data:)[^"]*"/i);
    assert.match(html, /<style>/);
    assert.match(html, /<script>/);
  });

  test("contains every agent name and both trial labels", async () => {
    const html = await fs.readFile(out, "utf8");
    for (const a of ["alpha", "kiri", "gamma"]) assert.ok(html.includes(`>${a}<`), a);
    assert.ok(html.includes("20260910-000001"));
    assert.ok(html.includes("20260910-000002"));
  });

  test("escapes <script>/<img> payloads planted in message content", async () => {
    const html = await fs.readFile(out, "utf8");
    assert.ok(html.includes("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;"));
    assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
    // the payload must never appear live in markup or in an attribute
    assert.ok(!/<script>alert/.test(html));
    assert.ok(!/<img src=x/.test(html));
  });

  test("sortable table JS is embedded and headers are wired", async () => {
    const html = await fs.readFile(out, "utf8");
    assert.match(html, /addEventListener\("click"/);
    assert.match(html, /classList\.add\(asc \? "sorted-asc"/);
    assert.match(html, /data-k="cost"/);
    assert.ok((html.match(/data-k=/g) ?? []).length >= 10);
  });

  test("credits column appears only when some run carries credits", async () => {
    const html = await fs.readFile(out, "utf8");
    assert.match(html, /data-k="credits"/);
    assert.ok(html.includes("25.5") || html.includes("30"), "credits summed somewhere"); // 25.5 + 4.5
    // pure-render control: no credits anywhere → no credits column
    const noCredits = renderReport(
      {
        rootDir: "/tmp",
        labels: ["20260910-000000"],
        runs: [fakeRun({ agent: "solo", costUsd: 0.01 })],
      },
      { version: "0.0.0-test", generatedAt: new Date(0) },
    );
    assert.doesNotMatch(noCredits, /data-k="credits"/);
    assert.ok(!noCredits.includes(">credits<"), "no credits header");
  });

  test("undefined cost renders as n/a, defined cost renders with $", async () => {
    const html = await fs.readFile(out, "utf8");
    // gamma + kiri have no defined costUsd (kiri: tokens without costUsd but
    // totalCost 0 counts as defined $0; gamma has none at all)
    assert.match(html, /class="num na">n\/a</);
    assert.ok(html.includes("$0.0123"), "alpha provider cost");
    assert.ok(html.includes("$0.0000"), "kiri zero totalCost");
  });

  test("charts render inline SVG and skip zero-token agents gracefully", async () => {
    const html = await fs.readFile(out, "utf8");
    assert.ok((html.match(/<svg/g) ?? []).length >= 2);
    assert.match(html, /aria-label="tokens by class per agent"/);
    assert.match(html, /aria-label="cost in USD per agent"/);
    // gamma (no tokens) must not appear as a token bar group label in the SVG
    const tokenChart = html.slice(html.indexOf('aria-label="tokens by class per agent"'));
    assert.ok(!tokenChart.slice(0, 4000).includes(">gamma</text>"));
  });

  test("error run shows error badge and final message cap adds show-more", async () => {
    const html = await fs.readFile(out, "utf8");
    assert.match(html, /class="badge st-error">error</);
    assert.match(html, /show-more/);
    assert.match(html, /data-label-less="show less"/);
  });

  test("footer carries generator version and no wall-clock time (#90: byte-stable output)", async () => {
    const html = await fs.readFile(out, "utf8");
    // Trial artifacts with no RunRecord carry no real run time, so the footer
    // has none; a set with real times shows "data as of" (report-leaderboard.test.ts).
    assert.match(html, /<footer>generated by agentic-coding-harness [\d.]+(?: · data as of \d{4}-\d{2}-\d{2}T[^<]*)?<\/footer>/);
    assert.doesNotMatch(html, /generated by agentic-coding-harness [\d.]+ · \d{4}-/);
  });

  test("single trial dir also reports (no subdir scan) and default --out lands beside it", async () => {
    const one = path.join(tmp, "copy-of-trial");
    await fs.cp(path.join(FIXTURES, "20260910-000002"), one, { recursive: true });
    const r = runCli(["report", one]);
    assert.equal(r.code, 0, r.stderr);
    const written = path.join(one, "report.html");
    const html = await fs.readFile(written, "utf8");
    assert.ok(html.includes(">gamma<"));
    assert.doesNotMatch(html, /data-k="credits"/); // gamma alone: no credits column
  });

  test("missing dir fails cleanly", () => {
    const r = runCli(["report", path.join(tmp, "nope")]);
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes("harness:"), r.stderr);
    assert.doesNotMatch(r.stderr, /\n\s+at /);
  });

  test("no positionals fails cleanly", () => {
    const r = runCli(["report"]);
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes("trials directory"), r.stderr);
  });

  test("loadTrials pairs .secs and detects .stderr; model skips 'unknown'", async () => {
    const set = await loadTrials(FIXTURES);
    assert.equal(set.runs.length, 3);
    const alpha = set.runs.find((r) => r.agent === "alpha");
    assert.ok(alpha);
    assert.equal(alpha.wallSecs, 9);
    assert.equal(alpha.hasStderr, true);
    assert.equal(alpha.model, "test-model-1");
    assert.equal(alpha.task, "List the files and summarize");
    const kiri = set.runs.find((r) => r.agent === "kiri");
    assert.ok(kiri);
    assert.equal(kiri.credits, 30); // 25.5 + 4.5 summed
    assert.equal(kiri.inputTokens, 100);
    const gamma = set.runs.find((r) => r.agent === "gamma");
    assert.ok(gamma);
    assert.equal(gamma.costUsd, undefined);
    assert.equal(gamma.wallSecs, null);
    assert.equal(gamma.hasStderr, false);
  });

  test("esc() neutralizes attribute-breaking quotes", () => {
    assert.equal(esc(`<a href="x" class='y'>&amp;`), "&lt;a href=&quot;x&quot; class=&#39;y&#39;&gt;&amp;amp;");
  });
});

// ---------------------------------------------------------------------------
// Truthful usage in the HTML report (pure render + a toLoadedRun pass).
// ---------------------------------------------------------------------------

const CREDITS_ONLY_USAGE = {
  tokens: { available: false },
  credits: { available: true, source: "reconciled", value: 0.0247448 },
  usd: { available: false },
  context: {
    available: true,
    source: "derived",
    percentage: 5.0080004,
    windowTokens: 200000,
    windowSource: "session-store",
    tokens: 10016,
  },
} as const;

describe("report — truthful usage rendering", () => {
  test("toLoadedRun lifts RunResult.usage and marks tokens/usd unavailable", () => {
    const run = toLoadedRun(
      "kiro",
      {
        runId: "r",
        sessionId: "s",
        events: [],
        tokens: [
          {
            agent: "kiro",
            model: "claude-haiku-4.5",
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            timestamp: 1,
            extra: { credits: 0.0247448, tokensAvailable: false },
          },
        ],
        totalCost: 0,
        durationMs: 10,
        exitStatus: "success",
        warnings: [],
        usage: CREDITS_ONLY_USAGE,
      } as never,
      "/tmp/t",
      "t",
      null,
      false,
    );
    assert.equal(run.tokensUnavailable, true);
    assert.equal(run.usdUnavailable, true);
    assert.equal(run.costUsd, undefined); // never $0.0000
    assert.equal(run.credits, 0.0247448);
    assert.equal(run.usage?.context?.tokens, 10016);
  });

  test("an artifact with NO usage block keeps the old behaviour exactly", () => {
    const run = toLoadedRun(
      "claude",
      {
        runId: "r",
        sessionId: "s",
        events: [],
        tokens: [
          {
            agent: "claude",
            model: "m",
            inputTokens: 100,
            outputTokens: 5,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0.25,
            timestamp: 1,
          },
        ],
        totalCost: 0.25,
        durationMs: 10,
        exitStatus: "success",
        warnings: [],
      } as never,
      "/tmp/t",
      "t",
      null,
      false,
    );
    assert.equal(run.usage, undefined);
    assert.equal(run.tokensUnavailable, false);
    assert.equal(run.usdUnavailable, false);
    assert.equal(run.costUsd, 0.25);
    assert.equal(run.inputTokens, 100);
  });

  test("the comparison table shows n/a cells and a ctx cell for an unavailable run", () => {
    const html = renderReport({
      rootDir: "/tmp/t",
      labels: ["t"],
      runs: [
        fakeRun({
          agent: "kiro",
          credits: 0.0247448,
          tokensUnavailable: true,
          usdUnavailable: true,
          usage: CREDITS_ONLY_USAGE as never,
        }),
      ],
    }, { version: "0.0.0-test", generatedAt: new Date(0) });
    assert.match(html, /ctx ≈ 10,016 tok/);
    assert.ok(!html.includes("$0.0000"), "no fabricated zero cost");
    const naCells = html.match(/class="num na">n\/a</g) ?? [];
    assert.ok(naCells.length >= 6, `expected >=6 n/a cells (5 token + cost), got ${naCells.length}`);
  });

  test("an aggregate-only (turn-total) run renders occupancy n/a beside a labelled cumulative count (#141)", () => {
    const html = renderReport({
      rootDir: "/tmp/t",
      labels: ["t"],
      runs: [
        fakeRun({
          agent: "codex",
          usage: {
            tokens: { available: true },
            credits: { available: false },
            usd: { available: false },
            context: { available: true, source: "derived", windowTokens: 1000, windowSource: "assumed", tokens: 3000, cumulativeTokens: 3000, model: "fixture-model", basis: "turn-total", estimated: true },
          } as never,
        }),
        // A pre-#141 record that stored a turn-total percentage renders the same way.
        fakeRun({
          agent: "codex-legacy",
          usage: {
            tokens: { available: true },
            credits: { available: false },
            usd: { available: false },
            context: { available: true, source: "derived", percentage: 300, windowTokens: 1000, windowSource: "assumed", tokens: 3000, basis: "turn-total", estimated: true },
          } as never,
        }),
      ],
    }, { version: "0.0.0-test", generatedAt: new Date(0) });
    assert.ok(html.includes('data-k="context"'), "context column shown");
    const cells = html.match(/<td[^>]*ctx-aggregate[^>]*>.*?<\/td>/g) ?? [];
    assert.equal(cells.length, 2, html);
    for (const c of cells) {
      assert.match(c, /ctx n\/a/);
      assert.match(c, /cumulative 3,000 tok/);
      assert.match(c, /occupancy unavailable/);
      assert.ok(!c.includes("%"), `no percentage at all (neither 300% nor a clamp to 100%): ${c}`);
    }
    assert.ok(!html.includes("300.0%"), "no >100% occupancy");
    assert.ok(!html.includes("ctx ≤"), "no upper-bound occupancy symbol");
  });

  test("a run WITHOUT usage still renders real numbers and no context column", () => {
    const html = renderReport({
      rootDir: "/tmp/t",
      labels: ["t"],
      runs: [fakeRun({ agent: "claude", inputTokens: 1234, costUsd: 0.5 })],
    }, { version: "0.0.0-test", generatedAt: new Date(0) });
    assert.match(html, /1,234/);
    assert.match(html, /\$0\.5000/);
    assert.ok(!html.includes('data-k="context"'), "context column hidden when nothing derived it");
  });
  test("branch spend table totals runs, cost and tokens per branch label (#47)", () => {
    const html = renderReport({
      rootDir: "/tmp/t",
      labels: ["t"],
      runs: [
        fakeRun({ branch: "feat/x", inputTokens: 100, outputTokens: 20, costUsd: 0.5 }),
        fakeRun({ branch: "feat/x", inputTokens: 300, outputTokens: 80, costUsd: 1.25 }),
        fakeRun({ branch: "(detached abc1234)", inputTokens: 10, outputTokens: 0, costUsd: 0.01 }),
        fakeRun({ branch: '<img src=x onerror=alert(1)>', inputTokens: 1, outputTokens: 1, costUsd: 0 }),
        fakeRun({ inputTokens: 7, outputTokens: 3, costUsd: 2 }),
      ],
    }, { version: "0.0.0-test", generatedAt: new Date(0) });
    const table = /<table class="cmp sortable" id="branch-spend">[\s\S]*?<\/table>/.exec(html)?.[0] ?? "";
    assert.ok(table, "branch table present");
    const rowFor = (label: string): string => new RegExp(`<tr><td data-v="${label.replace(/[()]/g, "\\$&")}"[^\\n]*`).exec(table)?.[0] ?? "";
    assert.match(rowFor("feat/x"), /class="num">2<\/td><td data-v="1.75" class="num">\$1\.75<\/td><td data-v="500" class="num">500</);
    assert.match(rowFor("(detached abc1234)"), /class="num">1<\/td>.*\$0\.0100.*data-v="10"/);
    assert.match(rowFor("(no branch)"), /class="num">1<\/td>.*\$2\.00.*data-v="10"/);
    assert.ok(!html.includes("<img src=x"), "branch label escaped");
    assert.ok(table.includes("&lt;img src=x onerror=alert(1)&gt;"));
  });

  test("no branch table when no run carries a branch", () => {
    const html = renderReport({ rootDir: "/tmp/t", labels: ["t"], runs: [fakeRun({})] }, { version: "0.0.0-test", generatedAt: new Date(0) });
    assert.ok(!html.includes("branch-spend"));
  });

  test("the trial chip shows the dir-name digits as written, in any zone (#272)", () => {
    const prev = process.env.TZ;
    try {
      for (const tz of ["UTC", "America/Los_Angeles", "Asia/Tokyo"]) {
        process.env.TZ = tz;
        const html = renderReport({ rootDir: "/tmp/t", labels: ["20260910-091011"], runs: [fakeRun({ trialLabel: "20260910-091011" })] }, { version: "0.0.0-test", generatedAt: new Date(0) });
        assert.ok(html.includes('<span class="chip">2026-09-10 09:10:11</span>'), `TZ=${tz}`);
      }
    } finally {
      if (prev === undefined) delete process.env.TZ;
      else process.env.TZ = prev;
    }
  });

  test("ach report joins the RunRecord branch into the table (#47)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-report-branch-"));
    const state = path.join(dir, "state");
    const trial = path.join(dir, "20260910-000000");
    await fs.mkdir(trial, { recursive: true });
    const mk = (runId: string) => ({
      runId, sessionId: runId, events: [{ type: "session", timestamp: 1 }],
      tokens: [{ model: "m", inputTokens: 40, outputTokens: 2, costUsd: 0.3 }],
      totalCost: 0.3, durationMs: 10, exitStatus: "success", warnings: [],
    });
    await fs.writeFile(path.join(trial, "a.json"), JSON.stringify(mk("rb-1")));
    await fs.writeFile(path.join(trial, "b.json"), JSON.stringify(mk("rb-2")));
    writeRunRecord(state, { runId: "rb-1", agent: "a", startedAt: 1, status: "success", branch: "feat/join" });
    writeRunRecord(state, { runId: "rb-2", agent: "b", startedAt: 1, status: "success", commit: "abc1234" });
    const outFile = path.join(dir, "r.html");
    const prev = process.env.AGENTIC_CODING_HARNESS_STATE_DIR;
    process.env.AGENTIC_CODING_HARNESS_STATE_DIR = state;
    try {
      const r = runCli(["report", trial, "--out", outFile]);
      assert.equal(r.code, 0, r.stderr);
    } finally {
      if (prev === undefined) delete process.env.AGENTIC_CODING_HARNESS_STATE_DIR;
      else process.env.AGENTIC_CODING_HARNESS_STATE_DIR = prev;
    }
    const html = await fs.readFile(outFile, "utf8");
    assert.match(html, /id="branch-spend"/);
    assert.match(html, /data-v="feat\/join"/);
    assert.match(html, /data-v="\(detached abc1234\)"/);
    await fs.rm(dir, { recursive: true, force: true });
  });
});

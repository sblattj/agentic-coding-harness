// `ach bakeoff` engine (#281). No network, no real agents: a fixture git repo
// in a temp dir (2 commits, base = the first), a fake Driver that edits files
// in spec.cwd, and fake measure / blind / page deps.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { attributeUnrelated, bakeoffExitCode, buildPrompt, diffGlobal, spentOnDisk, foreignMarkersIn, launchShape, runBakeoff, snapshotGlobal, type BlindDeps, type EngineDeps, type MeasureFn } from "../src/bakeoff/engine.ts";
import { cellDirName, loadPlan, planCells } from "../src/bakeoff/plan.ts";
import { runScore } from "../src/bakeoff/score.ts";
import type { BakeoffPlan, BlindFinding, CellResult, TokenMeasure } from "../src/bakeoff/types.ts";
import type { Driver } from "../src/core/driver.ts";
import type { RunResult, RunSpec } from "../src/core/types.ts";

let root: string;
let seq = 0;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ach-bakeoff-"));
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const G = ["-c", "user.name=fixture", "-c", "user.email=fixture@localhost", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"];
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...G, ...args], { cwd, encoding: "utf8" }).trim();
}

/** Repo with two commits; returns base (first) and head (second) SHAs. */
function fixtureRepo(dir: string): { repo: string; base: string; head: string } {
  const repo = path.join(dir, "src-repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  fs.writeFileSync(path.join(repo, "a.txt"), "alpha\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "later.txt"), "later\n");
  git(repo, "add", "later.txt");
  git(repo, "commit", "-q", "-m", "later");
  git(repo, "tag", "v-base", base);
  git(repo, "tag", "v-future");
  return { repo, base, head: git(repo, "rev-parse", "HEAD") };
}

// Odd bytes on purpose: trailing spaces, unicode, no trailing newline. Must reach every prompt untrimmed.
const CONTRACT = "  # Contract  \nBuild feature.txt.\n\tTabs, ünïcode, trailing   ";

const ACCEPT = `f=$BAKEOFF_CELL_DIR/feature.txt; if [ -f "$f" ]; then a=true; else a=false; fi; printf '{"checks":[{"id":"feature","ok":%s},{"id":"never","ok":false,"detail":"x"}]}' "$a" > "$BAKEOFF_OUT"`;

interface Fixture {
  dir: string;
  planPath: string;
  plan: BakeoffPlan;
  base: string;
  head: string;
  watch: string;
}

function fixture(name: string, edit: (p: Record<string, unknown>, ctx: { watch: string; dir: string }) => void = () => {}): Fixture {
  const dir = path.join(root, `${name}-${seq++}`);
  fs.mkdirSync(dir, { recursive: true });
  const { repo, base, head } = fixtureRepo(dir);
  const watch = path.join(dir, "fake-global");
  fs.mkdirSync(watch, { recursive: true });
  fs.writeFileSync(path.join(dir, "contract.md"), CONTRACT);
  const raw: Record<string, unknown> = {
    experiment: "exp",
    base: { repo: "src-repo", sha: base },
    contract: { title: "Feature", promptFile: "contract.md", acceptanceCmd: ACCEPT, scoreTimeoutMs: 20_000 },
    methods: [
      { id: "bare", preamble: "" },
      { id: "kit", preamble: "Use the kit method.", markers: ["speckit"] },
    ],
    builders: [{ id: "cl", agent: "claude", model: "opus", effort: "high" }],
    runs: 1,
    wallMinutes: 1,
    judge: { agent: "claude" },
    globalWatch: [watch],
    // These tests drive an in-process fake builder (no CLI launch to confine); the cell sandbox has its own tests (bakeoff-sandbox.test.ts).
    sandbox: "off",
  };
  edit(raw, { watch, dir });
  const planPath = path.join(dir, "plan.json");
  fs.writeFileSync(planPath, JSON.stringify(raw, null, 2));
  return { dir, planPath, plan: loadPlan(planPath), base, head, watch };
}

function result(spec: RunSpec, exitStatus: RunResult["exitStatus"], extra: Partial<RunResult> = {}): RunResult {
  return {
    runId: spec.runId ?? "r",
    sessionId: `s-${spec.runId}`,
    events: [],
    tokens: [{ inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 }],
    totalCost: 0,
    durationMs: 1,
    exitStatus,
    warnings: [],
    ...extra,
  };
}

type Behave = (spec: RunSpec, call: number, agent: string) => RunResult | Promise<RunResult>;

function fakeDriver(behave: Behave): Driver & { calls: { agent: string; spec: RunSpec }[] } {
  const calls: { agent: string; spec: RunSpec }[] = [];
  return {
    calls,
    async run(agent: string, spec: RunSpec): Promise<RunResult> {
      calls.push({ agent, spec });
      return behave(spec, calls.length, agent);
    },
    abort: () => false,
    installSignalAbort: () => () => {},
  };
}

/** Default builder: writes feature.txt and succeeds. */
const builds: Behave = (spec) => {
  fs.writeFileSync(path.join(spec.cwd!, "feature.txt"), "done\n");
  return result(spec, "success");
};

function measureOf(visibleNames: string[] = []): MeasureFn {
  return () =>
    ({
      total: 100,
      tokens: { input: 60, output: 30, cacheRead: 5, cacheWrite: 5, reasoning: 0 },
      byModel: {},
      subagents: 0,
      effortSeen: {},
      effortOk: false,
      transcripts: [],
      visibleNames,
    }) satisfies TokenMeasure;
}

function deps(extra: Partial<EngineDeps> = {}): EngineDeps {
  return { measure: measureOf(), renderPage: () => "<html>page</html>", ...extra };
}

/** Build only: the judge launches are tested in the review test. */
const BUILD = ["build" as const];

const logs: string[] = [];
const log = (l: string): void => {
  logs.push(l);
};

function cellJson(f: Fixture, cellId: string): CellResult {
  return JSON.parse(fs.readFileSync(path.join(f.plan.outDir!, "cells", cellDirName(cellId), "cell.json"), "utf8")) as CellResult;
}

describe("bakeoff plan", () => {
  it("resolves paths against the plan dir and orders cells run-major", () => {
    const f = fixture("plan", (p) => {
      p.runs = 2;
      p.builders = [{ id: "cl", agent: "claude" }, { id: "cx", agent: "codex" }];
    });
    assert.equal(f.plan.contract.promptFile, path.join(f.dir, "contract.md"));
    assert.equal(f.plan.outDir, path.join(f.dir, "exp-out"));
    assert.equal(f.plan.base.repo, path.join(f.dir, "src-repo"));
    const ids = planCells(f.plan).map((c) => c.cellId);
    assert.deepEqual(ids, [
      "bare:cl:run1", "bare:cx:run1", "kit:cl:run1", "kit:cx:run1",
      "bare:cl:run2", "bare:cx:run2", "kit:cl:run2", "kit:cx:run2",
    ]);
  });

  it("rejects a short sha, runs < 1, duplicate ids and bad id characters", () => {
    for (const [label, edit] of [
      ["sha", (p: Record<string, unknown>) => ((p.base as Record<string, unknown>).sha = "abc123")],
      ["runs", (p: Record<string, unknown>) => (p.runs = 0)],
      ["wall", (p: Record<string, unknown>) => (p.wallMinutes = 0)],
      ["dup", (p: Record<string, unknown>) => (p.methods = [{ id: "x", preamble: "" }, { id: "x", preamble: "" }])],
      ["chars", (p: Record<string, unknown>) => (p.builders = [{ id: "a:b", agent: "claude" }])],
    ] as const) {
      assert.throws(() => fixture(`bad-${label}`, edit), (e: unknown) => (e as { exitCode?: number }).exitCode === 2, label);
    }
  });
});

describe("bakeoff engine", () => {
  it("dry-run launches nothing and creates no cells dir", async () => {
    const f = fixture("dry");
    const d = fakeDriver(builds);
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, dryRun: true, log, phases: BUILD, deps: deps() });
    assert.equal(d.calls.length, 0);
    assert.equal(fs.existsSync(path.join(f.plan.outDir!, "cells")), false);
    assert.equal(fs.existsSync(path.join(f.plan.outDir!, "mirror.git")), false);
    assert.deepEqual(out.dryRun!.map((e) => e.cellId), ["bare:cl:run1", "kit:cl:run1"]);
    const e = out.dryRun![0]!;
    assert.equal(e.launch.wallMs, 60_000);
    assert.equal(e.launch.permissionMode, "bypassPermissions");
    assert.ok(e.launch.envKeys.includes("PATH") && e.launch.envKeys.includes("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"));
    assert.equal(e.promptFile, path.join(f.plan.outDir!, "cells", "bare_cl_run1", "prompt.txt"));
    assert.equal(bakeoffExitCode(out), 0);
  });

  it("every cell's HEAD is the base sha at launch even though the source repo's HEAD is later; no remote", async () => {
    const f = fixture("sha");
    const seen: { head: string; remotes: string; branch: string }[] = [];
    const d = fakeDriver((spec, n, agent) => {
      seen.push({ head: git(spec.cwd!, "rev-parse", "HEAD"), remotes: git(spec.cwd!, "remote"), branch: git(spec.cwd!, "branch", "--show-current") });
      return builds(spec, n, agent);
    });
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.notEqual(f.base, f.head);
    assert.equal(seen.length, 2);
    for (const s of seen) {
      assert.equal(s.head, f.base);
      assert.equal(s.remotes, "");
      assert.match(s.branch, /^bakeoff\//);
    }
    for (const c of out.cells) assert.equal(c.baseSha, f.base);
    assert.equal(bakeoffExitCode(out), 0);
  });

  it("prompt.txt carries the contract bytes identically across cells, and the launch is bypass + wall-bounded", async () => {
    const f = fixture("prompt");
    const d = fakeDriver(builds);
    await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    const contract = fs.readFileSync(path.join(f.dir, "contract.md"), "utf8");
    for (const m of f.plan.methods) {
      const text = fs.readFileSync(path.join(f.plan.outDir!, "cells", `${m.id}_cl_run1`, "prompt.txt"), "utf8");
      assert.equal(text, buildPrompt(m.preamble, contract));
      const start = m.preamble.length + 2;
      assert.equal(text.slice(start, start + contract.length), contract);
    }
    for (const c of d.calls) {
      assert.equal(c.agent, "claude");
      assert.equal(c.spec.timeoutMs, 60_000);
      assert.equal(c.spec.sandbox?.permissionMode, "bypassPermissions");
      assert.equal(c.spec.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1");
      assert.equal(c.spec.model, "opus");
      assert.equal(c.spec.effort, "high");
      assert.ok(c.spec.env!.PATH!.startsWith(path.join(path.dirname(c.spec.cwd!), "bin") + path.delimiter));
    }
    assert.deepEqual(launchShape("codex").extraArgs, ["--dangerously-bypass-approvals-and-sandbox"]);
    assert.equal(launchShape("codex").sandbox, undefined);
  });

  it("a timeout is retried once from a fresh checkout; the second outcome is final", async () => {
    const f = fixture("retry", (p) => (p.methods = [{ id: "bare", preamble: "" }]));
    const d = fakeDriver((spec, n) => {
      if (n === 1) {
        fs.writeFileSync(path.join(spec.cwd!, "junk.txt"), "partial\n");
        return result(spec, "timeout");
      }
      assert.equal(fs.existsSync(path.join(spec.cwd!, "junk.txt")), false, "retry must start from a fresh checkout");
      return builds(spec, n, "claude");
    });
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.equal(d.calls.length, 2);
    const c = out.cells[0]!;
    assert.equal(c.outcome, "done");
    assert.deepEqual(c.attempts.map((a) => a.exitStatus), ["timeout", "success"]);
    assert.equal(c.attempts[0]!.tokens?.total, 100);
    assert.deepEqual(c.attempts[0]!.recordTokens, { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 });

    const f2 = fixture("retry2", (p) => (p.methods = [{ id: "bare", preamble: "" }]));
    const d2 = fakeDriver((spec) => {
      fs.writeFileSync(path.join(spec.cwd!, "feature.txt"), "partial\n");
      return result(spec, "timeout");
    });
    const out2 = await runBakeoff(f2.plan, { planPath: f2.planPath, driver: d2, log, phases: BUILD, deps: deps() });
    assert.equal(d2.calls.length, 2);
    const c2 = out2.cells[0]!;
    assert.equal(c2.outcome, "timeout");
    assert.equal(c2.attempts.length, 2);
    // Partial work of a timeout cell is still scored.
    assert.equal(c2.acceptance?.passed, 1);
    assert.deepEqual(c2.warnings, ["scored partial work (the build timed out)"]);
    assert.equal(c2.error, "builder exitStatus timeout");
    assert.equal(bakeoffExitCode(out2), 1);
  });

  it("a builder error is final with no retry", async () => {
    const f = fixture("err", (p) => (p.methods = [{ id: "bare", preamble: "" }]));
    const d = fakeDriver((spec) => result(spec, "error"));
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.equal(d.calls.length, 1);
    assert.equal(out.cells[0]!.outcome, "error");
  });

  it("a provider-limit stop uses no retry and the cell runs again next invocation", async () => {
    const f = fixture("limit", (p) => (p.methods = [{ id: "bare", preamble: "" }]));
    const d = fakeDriver((spec) => result(spec, "error", { providerLimit: true }));
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.equal(d.calls.length, 1);
    assert.equal(out.cells[0]!.outcome, "provider-limit");
    assert.equal(out.cells[0]!.attempts[0]!.providerLimit, true);

    const d2 = fakeDriver(builds);
    const out2 = await runBakeoff(f.plan, { planPath: f.planPath, driver: d2, log, phases: BUILD, deps: deps() });
    assert.equal(d2.calls.length, 1);
    assert.equal(out2.cells[0]!.outcome, "done");
    assert.equal(out2.cells[0]!.attempts.length, 2, "both attempts are kept");
  });

  it("resume skips finished cells; --only filters", async () => {
    const f = fixture("resume");
    const d = fakeDriver(builds);
    await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps(), only: ["kit:cl:run1"] });
    assert.equal(d.calls.length, 1);
    const d2 = fakeDriver(builds);
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d2, log, phases: BUILD, deps: deps() });
    assert.equal(d2.calls.length, 1, "only the cell not yet run launches");
    assert.equal(path.basename(path.dirname(d2.calls[0]!.spec.cwd!)), "bare_cl_run1");
    const d3 = fakeDriver(builds);
    await runBakeoff(f.plan, { planPath: f.planPath, driver: d3, log, phases: BUILD, deps: deps() });
    assert.equal(d3.calls.length, 0);
    assert.equal(bakeoffExitCode(out), 0);
    const ledger = fs.readFileSync(path.join(f.plan.outDir!, "ledger.jsonl"), "utf8").trim().split("\n");
    assert.equal(ledger.length, 2);
    const progress = fs.readFileSync(path.join(f.plan.outDir!, "progress.log"), "utf8");
    assert.match(progress, /^\d{4}-\d\d-\d\dT\S+ kit:cl:run1 start$/m);
    assert.match(progress, /kit:cl:run1 attempt 1 end exitStatus=success wall=\d+s tokens=100/);
    assert.match(progress, /kit:cl:run1 scored acc 1\/2/);
    assert.match(progress, /kit:cl:run1 done outcome=done/);
    await assert.rejects(runBakeoff(f.plan, { planPath: f.planPath, driver: d3, log, phases: BUILD, deps: deps(), only: ["nope:x:run1"] }), (e: unknown) => (e as { exitCode?: number }).exitCode === 2);
  });

  it("method.init runs with HOME = the cell home and sees BAKEOFF_PLAN_DIR", async () => {
    const f = fixture("init", (p) => (p.methods = [{ id: "bare", preamble: "", init: 'echo hi > "$HOME/marker"; printf %s "$BAKEOFF_PLAN_DIR" > "$HOME/plandir"; printf %s "$BAKEOFF_BUILDER_AGENT" > "$BAKEOFF_CELL_HOME/agent"' }]));
    const d = fakeDriver(builds);
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    const home = path.join(f.plan.outDir!, "cells", "bare_cl_run1", "home");
    assert.equal(fs.readFileSync(path.join(home, "marker"), "utf8"), "hi\n");
    assert.equal(fs.existsSync(path.join(os.homedir(), "marker")), false);
    assert.equal(fs.readFileSync(path.join(home, "plandir"), "utf8"), f.dir);
    assert.equal(fs.readFileSync(path.join(home, "agent"), "utf8"), "claude");
    assert.equal(out.cells[0]!.outcome, "done");
  });

  it("a failing init is outcome error with no launch", async () => {
    const f = fixture("initfail", (p) => (p.methods = [{ id: "bare", preamble: "", init: "exit 3" }]));
    const d = fakeDriver(builds);
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.equal(d.calls.length, 0);
    assert.equal(out.cells[0]!.outcome, "error");
    assert.match(out.cells[0]!.error ?? "", /init failed \(exit 3\)/);
  });

  it("an init writing a NEW entry into a watched global dir is contaminated", async () => {
    const f = fixture("global-new", (p, c) => (p.watch = { strict: true }, p.methods = [{ id: "bare", preamble: "", init: `mkdir -p '${c.watch}/skills' && touch '${c.watch}/skills/leak'` }]));
    const d = fakeDriver(builds);
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    const c = out.cells[0]!;
    assert.equal(c.outcome, "contaminated");
    assert.equal(c.contamination?.ok, false);
    assert.ok(c.contamination!.globalNew.some((g) => g.startsWith("+ ") && g.endsWith("/skills/leak")), JSON.stringify(c.contamination));
    assert.equal(c.attempts.length, 1, "contaminated is final, no retry");
    assert.ok(logs.some((l) => l.includes("CONTAMINATED bare:cl:run1")));
  });

  it("an init MODIFYING an existing file in a watched global dir is contaminated", async () => {
    const f = fixture("global-mod", (p, c) => {
      fs.writeFileSync(path.join(c.watch, "existing.md"), "v1\n");
      p.watch = { strict: true };
      p.methods = [{ id: "bare", preamble: "", init: `echo more >> '${c.watch}/existing.md'` }];
    });
    const d = fakeDriver(builds);
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    const c = out.cells[0]!;
    assert.equal(c.outcome, "contaminated");
    assert.ok(c.contamination!.globalNew.some((g) => g.startsWith("~ ") && g.endsWith("/existing.md")), JSON.stringify(c.contamination));
  });

  it("a watched dir that is a SYMLINK is followed: an init touching a file inside is contaminated", async () => {
    const f = fixture("global-link", (p, c) => {
      const real = path.join(c.dir, "real-skills");
      fs.mkdirSync(real);
      fs.writeFileSync(path.join(real, "old.md"), "v1\n");
      const link = path.join(c.dir, "linked-skills");
      fs.symlinkSync(real, link);
      p.globalWatch = [link];
      p.watch = { strict: true };
      p.methods = [{ id: "bare", preamble: "", init: `touch '${real}/leak.md'` }];
    });
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: fakeDriver(builds), log, phases: BUILD, deps: deps() });
    const c = out.cells[0]!;
    assert.equal(c.outcome, "contaminated");
    assert.ok(c.contamination!.globalNew.some((g) => g.startsWith("+ ") && g.endsWith("/linked-skills/leak.md")), JSON.stringify(c.contamination));
  });

  it("an init that leaks into a watched dir and then fails is still contaminated", async () => {
    const f = fixture("global-fail", (p, c) => (p.watch = { strict: true }, p.methods = [{ id: "bare", preamble: "", init: `touch '${c.watch}/leak'; exit 1` }]));
    const d = fakeDriver(builds);
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.equal(d.calls.length, 0);
    assert.equal(out.cells[0]!.outcome, "contaminated");
    assert.match(out.cells[0]!.error ?? "", /init failed/);
  });

  it("global diff reports added, modified and removed entries", () => {
    const dir = path.join(root, `snap-${seq++}`);
    fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(dir, "keep"), "1");
    fs.writeFileSync(path.join(dir, "gone"), "1");
    fs.writeFileSync(path.join(dir, "sub", "edit"), "1");
    // Backdate so the dir-mtime change does not depend on filesystem timestamp granularity.
    for (const p of [path.join(dir, "sub", "edit"), path.join(dir, "sub"), dir]) fs.utimesSync(p, 1_000_000, 1_000_000);
    const a = snapshotGlobal([dir]);
    fs.rmSync(path.join(dir, "gone"));
    fs.writeFileSync(path.join(dir, "sub", "edit"), "22");
    fs.writeFileSync(path.join(dir, "sub", "new"), "1");
    const diff = diffGlobal(a, snapshotGlobal([dir]));
    // The dirs themselves change too: their mtime moves when an entry is added or removed.
    assert.deepEqual(diff.map((x) => `${x[0]}${path.basename(x)}`), [`~${path.basename(dir)}`, "-gone", "~sub", "~edit", "+new"]);
  });

  it("global watch: a dir's mtime is signed, so a depth-3 add shows on its depth-2 dir; deeper edits are not seen", () => {
    const dir = path.join(root, `snap-${seq++}`);
    fs.mkdirSync(path.join(dir, "a", "b"), { recursive: true });
    fs.writeFileSync(path.join(dir, "a", "b", "deep.txt"), "1");
    for (const p of [path.join(dir, "a", "b"), path.join(dir, "a"), dir]) fs.utimesSync(p, 1_000_000, 1_000_000);
    const s0 = snapshotGlobal([dir]);
    assert.equal(s0.has(path.join(dir, "a", "b", "deep.txt")), false, "depth 3 is not recorded");
    assert.match(s0.get(path.join(dir, "a", "b"))!, /^d:\d/);
    fs.writeFileSync(path.join(dir, "a", "b", "deep.txt"), "changed content");
    assert.deepEqual(diffGlobal(s0, snapshotGlobal([dir])), [], "in-place edit at depth 3: not seen (documented limit)");
    fs.writeFileSync(path.join(dir, "a", "b", "added.txt"), "1");
    const d = diffGlobal(s0, snapshotGlobal([dir]));
    assert.deepEqual(d.map((x) => `${x[0]}${path.relative(dir, x.slice(2).replace(/^~/, os.homedir()))}`), ["~a/b"]);
  });

  it("a foreign method marker in visibleNames is contaminated (own markers are not)", async () => {
    const f = fixture("foreign", (p) => (p.methods = [{ id: "kit", preamble: "", markers: ["speckit"] }, { id: "ox", preamble: "", markers: ["opsx"] }]));
    const d = fakeDriver(builds);
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps({ measure: measureOf(["/speckit.plan", "opsx:propose"]) }), only: ["kit:cl:run1"] });
    const c = out.cells[0]!;
    assert.equal(c.outcome, "contaminated");
    assert.deepEqual(c.contamination?.foreign, ["ox:opsx:propose"]);
    assert.deepEqual(foreignMarkersIn(["spec-kitty-run"], { id: "a", preamble: "", markers: ["spec-kitty"] }, [{ id: "a", preamble: "", markers: ["spec-kitty"] }, { id: "b", preamble: "", markers: ["spec-kit"] }]), []);
  });

  it("#313: a builder with no token data records tokensUnavailable, never a measured 0", async () => {
    const f = fixture("no-tokens", (p) => (p.methods = [{ id: "kit", preamble: "", markers: ["speckit"] }]));
    const d = fakeDriver(builds);
    const seen: { runId?: string; agent?: string }[] = [];
    const unavailable: MeasureFn = (o) => {
      seen.push({ runId: o.runId, agent: o.agent });
      return { reason: "no token counts", credits: 0.5 };
    };
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps({ measure: unavailable }), only: ["kit:cl:run1"] });
    const a = out.cells[0]!.attempts[0]!;
    assert.equal(a.tokens, undefined);
    assert.deepEqual(a.tokensUnavailable, { reason: "no token counts", credits: 0.5 });
    assert.ok(seen.length > 0 && seen.every((x) => typeof x.runId === "string"), "the measure gets the run id");
  });

  it("a foreign marker under the checkout's .claude dir is contaminated", async () => {
    const f = fixture("foreign-dir", (p) => (p.methods = [{ id: "kit", preamble: "", markers: ["speckit"] }, { id: "ox", preamble: "", markers: ["opsx"] }]));
    const d = fakeDriver((spec, n, a) => {
      fs.mkdirSync(path.join(spec.cwd!, ".claude", "commands"), { recursive: true });
      fs.writeFileSync(path.join(spec.cwd!, ".claude", "commands", "opsx-apply.md"), "x");
      return builds(spec, n, a);
    });
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps(), only: ["kit:cl:run1"] });
    assert.equal(out.cells[0]!.outcome, "contaminated");
    assert.deepEqual(out.cells[0]!.contamination?.foreign, ["ox:.claude/commands/opsx-apply.md"]);
  });

  it("diff.patch holds an untracked new file AND a committed change; branch work is warned", async () => {
    const f = fixture("diff", (p) => (p.methods = [{ id: "bare", preamble: "" }]));
    const d = fakeDriver((spec) => {
      fs.writeFileSync(path.join(spec.cwd!, "a.txt"), "alpha\nbeta\n");
      git(spec.cwd!, "commit", "-q", "-am", "builder commit");
      // Multibyte text large enough to span several stdout chunks.
      fs.writeFileSync(path.join(spec.cwd!, "feature.txt"), "untracked\n" + "ünïcødé €\n".repeat(20_000));
      git(spec.cwd!, "branch", "side");
      git(spec.cwd!, "checkout", "-q", "side");
      fs.writeFileSync(path.join(spec.cwd!, "side.txt"), "side\n");
      git(spec.cwd!, "add", "side.txt");
      git(spec.cwd!, "commit", "-q", "-m", "side");
      git(spec.cwd!, "checkout", "-q", "-");
      return result(spec, "success");
    });
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    const c = out.cells[0]!;
    const patch = fs.readFileSync(c.diffPath!, "utf8");
    assert.match(patch, /\+\+\+ b\/feature\.txt/);
    assert.match(patch, /\+untracked/);
    assert.equal(patch.includes("\uFFFD"), false, "no replacement chars: the diff bytes are written by git");
    assert.equal(patch.split("+ünïcødé €").length - 1, 20_000);
    assert.match(patch, /\+beta/);
    assert.doesNotMatch(patch, /later\.txt/);
    assert.deepEqual(c.diffStats, { files: 2, added: 20_002, removed: 0 });
    assert.deepEqual(c.warnings, ["work left on branch side"]);
    assert.deepEqual(git(c.repoDir, "for-each-ref", "--format=%(refname:short)").split("\n").sort(), ["bakeoff/bare_cl_run1", "side", "v-base"], "main and v-future (past the base) dropped; a tag on the base stays");
    assert.equal(git(c.repoDir, "reflog", "--all", "--format=%H").includes(f.head), false, "no reflog entry names the later commit");
    assert.equal(c.error, undefined, "a warning is not an error");
    assert.equal(c.acceptance?.status, "ran");
    assert.equal(c.acceptance?.passed, 1);
    assert.equal(c.acceptance?.total, 2);
  });

  it("smoke without BAKEOFF_OUT is status error; acceptance JSON is parsed", async () => {
    const f = fixture("smoke", (p) => {
      p.methods = [{ id: "bare", preamble: "" }];
      (p.contract as Record<string, unknown>).smokeCmd = 'echo "no out written"';
    });
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: fakeDriver(builds), log, phases: BUILD, deps: deps() });
    const c = out.cells[0]!;
    assert.equal(c.smoke?.status, "error");
    assert.match(c.smoke?.outputTail ?? "", /BAKEOFF_OUT not written/);
    assert.equal(c.acceptance?.passed, 1);
  });

  it("runScore: plan dir cwd + env, invalid JSON is error, timeout kills the group", async () => {
    const dir = path.join(root, `score-${seq++}`);
    fs.mkdirSync(dir, { recursive: true });
    const outFile = path.join(dir, "o.json");
    const ok = await runScore(`printf '{"checks":[{"id":"cwd","ok":%s}]}' "$([ "$PWD" = "$BAKEOFF_PLAN_DIR" ] && echo true || echo false)" > "$BAKEOFF_OUT"`, { cellRepo: dir, planDir: fs.realpathSync(dir), outFile });
    assert.equal(ok.status, "ran");
    assert.deepEqual([ok.passed, ok.total], [1, 1]);
    const bad = await runScore(`echo '{"checks":"no"}' > "$BAKEOFF_OUT"`, { cellRepo: dir, planDir: dir, outFile });
    assert.equal(bad.status, "error");
    const t0 = Date.now();
    const slow = await runScore("sleep 30 & sleep 30", { cellRepo: dir, planDir: dir, outFile, timeoutMs: 300 });
    assert.equal(slow.status, "timeout");
    assert.ok(Date.now() - t0 < 10_000);
  });

  it("review phase: judge per letter in an isolated work dir, findings verified and unblinded; page written", async () => {
    const f = fixture("review");
    const judged: { cwd: string; files: string[] }[] = [];
    const d = fakeDriver((spec, n, agent) => {
      if (spec.cwd!.includes(`${path.sep}blind${path.sep}`)) {
        judged.push({ cwd: spec.cwd!, files: fs.readdirSync(spec.cwd!).sort() });
        const letter = path.basename(spec.cwd!).replace("work-", "");
        fs.writeFileSync(path.join(spec.cwd!, "findings.jsonl"), JSON.stringify({ letter, severity: "low", file: "feature.txt", line: 1, quote: "done", why: "w" }) + "\n");
        return result(spec, "success");
      }
      return builds(spec, n, agent);
    });
    const blind: BlindDeps = {
      buildBlindSet: ({ cells, dir }) => {
        const key: Record<string, string> = {};
        const files: Record<string, string> = {};
        cells.forEach((c, i) => {
          const letter = String.fromCharCode(65 + i);
          key[letter] = c.cellId;
          files[letter] = path.join(dir, `${letter}.diff`);
          fs.copyFileSync(c.diffPath!, files[letter]!);
        });
        return { key, files, leaks: {} };
      },
      judgePrompt: (o) => `judge ${o.letter} ${o.diffFile} ${o.contractFile} ${o.outFile}`,
      parseFindings: (file) => fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as BlindFinding),
      verifyFinding: (fd, repo) => fs.existsSync(path.join(repo, fd.file)),
      unblind: (fs2, key) => fs2.map((x) => ({ ...x, cellId: key[x.letter] })),
    };
    let rendered = 0;
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, deps: deps({ blind, renderPage: (r) => `<html>${r.findings.length}:${++rendered}</html>` }) });
    assert.equal(judged.length, 2);
    for (const j of judged) {
      const letter = path.basename(j.cwd).replace("work-", "");
      assert.deepEqual(j.files, [`${letter}.diff`, "contract.md"], "judge dir holds only that letter's diff and the contract");
    }
    const r = out.results!;
    assert.equal(r.findings.length, 2);
    assert.ok(r.findings.every((x) => x.verified === true && x.cellId !== undefined));
    assert.equal(Object.keys(r.blindKey!).length, 2);
    assert.equal(r.review?.judges.length, 2);
    assert.equal(r.review?.judges[0]!.tokens?.total, 100);
    const saved = JSON.parse(fs.readFileSync(path.join(f.plan.outDir!, "results.json"), "utf8")) as { findings: unknown[]; cells: unknown[] };
    assert.equal(saved.findings.length, 2);
    assert.equal(saved.cells.length, 2);
    assert.equal(fs.readFileSync(path.join(f.plan.outDir!, "page.html"), "utf8"), "<html>2:1</html>");
    assert.ok(fs.existsSync(path.join(f.plan.outDir!, "versions.json")));
  });

  /** Judge behavior keyed on its work dir; builders build. Real blind.ts and page.ts (no fakes). */
  function judgeDriver(judgeBy: (letter: string, attempt: number, spec: RunSpec) => RunResult) {
    const tries = new Map<string, number>();
    const judged: string[] = [];
    const d = fakeDriver((spec, n, agent) => {
      if (!spec.cwd!.includes(`${path.sep}blind${path.sep}`)) return builds(spec, n, agent);
      const letter = path.basename(spec.cwd!).replace("work-", "");
      const t = (tries.get(letter) ?? 0) + 1;
      tries.set(letter, t);
      judged.push(letter);
      return judgeBy(letter, t, spec);
    });
    return { d, judged };
  }
  const writeFinding = (letter: string, spec: RunSpec): void =>
    fs.writeFileSync(path.join(spec.cwd!, "findings.jsonl"), JSON.stringify({ letter, severity: "low", file: "feature.txt", line: 1, quote: "done", why: "w" }) + "\n");
  const REAL = (): EngineDeps => ({ measure: measureOf() });

  it("review resume: a second review reuses blind/.key.json and makes 0 judge calls; a changed cell set rebuilds", async () => {
    const f = fixture("review-resume");
    const { d, judged } = judgeDriver((letter, _t, spec) => {
      writeFinding(letter, spec);
      return result(spec, "success");
    });
    const out1 = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, deps: REAL() });
    assert.equal(judged.length, 2);
    assert.equal(bakeoffExitCode(out1), 0);
    const blindDir = path.join(f.plan.outDir!, "blind");
    const key1 = fs.readFileSync(path.join(blindDir, ".key.json"), "utf8");
    const diffA = fs.readFileSync(path.join(blindDir, "A.diff"), "utf8");
    const calls1 = d.calls.length;

    const out2 = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: ["review", "page"], deps: REAL() });
    assert.equal(d.calls.length - calls1, 0, "second review: 0 judge calls");
    assert.equal(fs.readFileSync(path.join(blindDir, ".key.json"), "utf8"), key1, "same letters");
    assert.equal(fs.readFileSync(path.join(blindDir, "A.diff"), "utf8"), diffA, "same diff files");
    assert.deepEqual(out2.results!.blindKey, JSON.parse(key1));
    assert.equal(out2.results!.findings.length, 2, "skipped letters still contribute their findings");
    assert.ok(out2.results!.findings.every((x) => x.verified === true && x.cellId !== undefined));
    assert.deepEqual(out2.results!.reviewIncomplete, []);
    assert.equal(bakeoffExitCode(out2), 0);

    // A rebuilt cell (newer diff than its blind diff) rebuilds the blind set.
    fs.rmSync(path.join(f.plan.outDir!, "ledger.jsonl"));
    fs.rmSync(path.join(f.plan.outDir!, "cells", cellDirName("bare:cl:run1"), "cell.json"));
    const before3 = judged.length;
    await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: ["build", "review"], deps: REAL() });
    assert.equal(judged.length - before3, 2, "rebuilt cell: every letter judged again");

    // A changed cell SET (first review saw one cell, the next sees two) rebuilds too.
    const g = fixture("review-set");
    const j2 = judgeDriver((letter, _t, spec) => (writeFinding(letter, spec), result(spec, "success")));
    await runBakeoff(g.plan, { planPath: g.planPath, driver: j2.d, log, only: ["bare:cl:run1"], deps: REAL() });
    assert.equal(j2.judged.length, 1);
    const r2 = await runBakeoff(g.plan, { planPath: g.planPath, driver: j2.d, log, only: ["kit:cl:run1"], deps: REAL() });
    assert.equal(j2.judged.length, 3, "new cell set: both letters judged");
    assert.equal(Object.keys(r2.results!.blindKey!).length, 2);
  });

  it("judges retry once on timeout / launch error; a judge that still fails gates the exit code and the page", async () => {
    const f = fixture("judge-fail");
    let failB = true;
    const { d, judged } = judgeDriver((letter, t, spec) => {
      if (letter === "A") {
        if (t === 1) return result(spec, "timeout");
        writeFinding(letter, spec);
        return result(spec, "success");
      }
      if (failB) {
        if (t === 1) throw new Error("spawn ENOENT");
        return result(spec, "timeout");
      }
      return result(spec, "success"); // clean judge: writes no findings file
    });
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, deps: REAL() });
    assert.deepEqual(judged, ["A", "A", "B", "B"], "one retry each");
    const r = out.results!;
    assert.deepEqual(r.review!.judges.map((j) => `${j.letter}${j.attempt}:${j.exitStatus}`), ["A1:timeout", "A2:success", "B1:launch-error", "B2:timeout"]);
    assert.deepEqual(r.reviewIncomplete, ["B"]);
    assert.ok(out.cells.every((c) => c.outcome === "done"));
    assert.equal(bakeoffExitCode(out), 1, "a failed judge makes the run exit 1");
    const page = fs.readFileSync(path.join(f.plan.outDir!, "page.html"), "utf8");
    assert.ok(page.includes("review incomplete: letter B"), "page names the incomplete letter");
    const rowB = page.split("<tr>").find((row) => row.startsWith(`<td>${r.blindKey!.B}`))!;
    assert.ok(rowB.includes("review incomplete: letter B") && !rowB.includes("0/0/0"), "no silent 0/0/0 for the failed letter");
    assert.ok(logs.some((l) => l.includes("!!! JUDGE FAILED for letter B")));

    // A later page-only run did not run the review: the exit code follows the cells.
    const pageOnly = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: ["page"], deps: REAL() });
    assert.equal(bakeoffExitCode(pageOnly), 0);

    // Re-running the review judges only B (A was ok and is skipped); a clean B completes the review.
    failB = false;
    const n0 = judged.length;
    const again = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: ["review", "page"], deps: REAL() });
    assert.deepEqual(judged.slice(n0), ["B"]);
    assert.deepEqual(again.results!.reviewIncomplete, []);
    assert.deepEqual(again.results!.review!.judges.map((j) => `${j.letter}${j.attempt}:${j.exitStatus}`), ["A1:timeout", "A2:success", "B1:launch-error", "B2:timeout", "B3:success"], "earlier rows (and their tokens) are kept");
    assert.equal(again.results!.findings.length, 1);
    assert.ok(fs.existsSync(path.join(f.plan.outDir!, "blind", "work-B", "findings.jsonl")), "a clean judge leaves an empty findings file");
    assert.equal(bakeoffExitCode(again), 0);
    assert.ok(!fs.readFileSync(path.join(f.plan.outDir!, "page.html"), "utf8").includes("review incomplete"));
    // ...and a third review skips both.
    const n1 = judged.length;
    const third = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: ["review"], deps: REAL() });
    assert.equal(judged.length, n1);
    assert.equal(third.results!.review!.judges.length, 5);
  });

  it("versionCmd resolves once into versions.json with an isolated HOME and is never re-resolved", async () => {
    const f = fixture("versions", (p) => (p.methods = [{ id: "bare", preamble: "", versionCmd: 'echo "v-$(basename "$HOME")"' }]));
    await runBakeoff(f.plan, { planPath: f.planPath, driver: fakeDriver(builds), log, phases: BUILD, deps: deps() });
    const file = path.join(f.plan.outDir!, "versions.json");
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { bare: "v-version-home" });
    fs.writeFileSync(file, JSON.stringify({ bare: "pinned" }));
    fs.rmSync(path.join(f.plan.outDir!, "ledger.jsonl"));
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: fakeDriver(builds), log, phases: BUILD, deps: deps() });
    assert.equal(out.cells[0]!.methodVersion, "pinned");
  });

  // ------------------------------------------------ global classifier (paths only)

  it("#304 attributeUnrelated: only a write-policy cell sends a path outside its write roots to outsideCell", () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ach-attr-")));
    const cellDir = path.join(tmp, "cell");
    fs.mkdirSync(path.join(cellDir, "home"), { recursive: true });
    fs.symlinkSync(path.join(cellDir, "home"), path.join(tmp, "linked"));
    try {
      const lines = [`+ ${path.join(tmp, "elsewhere", "skill")}`, `+ ${path.join(cellDir, "home", "x")}`, `- ${path.join(tmp, "linked", "gone")}`];
      assert.deepEqual(attributeUnrelated(lines, undefined), { cell: lines, outside: [] }, "no sandbox: no proof, all with the cell");
      assert.deepEqual(attributeUnrelated(lines, {}), { cell: lines, outside: [] }, "home mode (no write roots): all with the cell");
      const a = attributeUnrelated(lines, { writeRoots: [cellDir] });
      assert.deepEqual(a.outside, [lines[0]], "outside every write root");
      assert.deepEqual(a.cell, [lines[1], lines[2]], "below a root, directly or through a symlink, even when removed");
      assert.deepEqual(attributeUnrelated([`+ ${cellDir}-sibling/x`], { writeRoots: [cellDir] }).outside, [`+ ${cellDir}-sibling/x`], "a prefix that is not a path boundary is outside");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("an UNRELATED global change (no marker, no traceWord) is done plus a warning, listed in contamination.unrelated", async () => {
    const f = fixture("global-unrelated", (p, c) => (p.methods = [{ id: "bare", preamble: "", init: `mkdir -p '${c.watch}/skills' && touch '${c.watch}/skills/leak'` }]));
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: fakeDriver(builds), log, phases: BUILD, deps: deps() });
    const c = out.cells[0]!;
    assert.equal(c.outcome, "done");
    assert.equal(c.contamination?.ok, true);
    assert.deepEqual(c.contamination?.globalNew, []);
    assert.ok(c.contamination!.unrelated!.some((g) => g.startsWith("+ ") && g.endsWith("/skills/leak")), JSON.stringify(c.contamination));
    assert.ok(c.warnings?.some((w) => /^\d+ global changes outside the methods \(see contamination\)$/.test(w)), JSON.stringify(c.warnings));
    assert.equal(bakeoffExitCode(out), 0);
  });

  it("a marker path `+ ~/.codex/prompts/opsx-x.md` is contaminated (HOME is the test sandbox)", async () => {
    assert.equal(process.env.ACH_TEST_SANDBOX, os.homedir(), "run via scripts/test-sandbox.mjs: this test writes under HOME");
    const prompts = path.join(os.homedir(), ".codex", "prompts");
    const file = path.join(prompts, `opsx-x-${seq}.md`);
    const f = fixture("global-marker", (p) => {
      fs.mkdirSync(prompts, { recursive: true });
      p.globalWatch = ["~/.codex/prompts"];
      p.methods = [{ id: "opsx", preamble: "", markers: ["opsx"], init: `touch '${file}'` }];
    });
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: fakeDriver(builds), log, phases: BUILD, deps: deps() });
    const c = out.cells[0]!;
    assert.equal(c.outcome, "contaminated");
    assert.ok(c.contamination!.globalNew.includes(`+ ~/.codex/prompts/${path.basename(file)}`), JSON.stringify(c.contamination));
  });

  it("a traceWords path `+ ~/.kittify` is contaminated", async () => {
    assert.equal(process.env.ACH_TEST_SANDBOX, os.homedir(), "run via scripts/test-sandbox.mjs: this test writes under HOME");
    const dirName = `.kittify-${seq}`;
    const f = fixture("global-trace", (p) => {
      p.globalWatch = ["~"];
      p.methods = [{ id: "kitty", preamble: "", traceWords: ["kittify"], init: `mkdir '${path.join(os.homedir(), dirName)}'` }];
    });
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: fakeDriver(builds), log, phases: BUILD, deps: deps() });
    const c = out.cells[0]!;
    assert.equal(c.outcome, "contaminated");
    assert.ok(c.contamination!.globalNew.includes(`+ ~/${dirName}`), JSON.stringify(c.contamination));
  });

  it("an ignored path (~/.claude/skills/synced/**, the default) is silent even with a marker name", async () => {
    assert.equal(process.env.ACH_TEST_SANDBOX, os.homedir(), "run via scripts/test-sandbox.mjs: this test writes under HOME");
    const synced = path.join(os.homedir(), ".claude", "skills", "synced");
    const f = fixture("global-ignored", (p) => {
      fs.mkdirSync(synced, { recursive: true });
      p.globalWatch = ["~/.claude/skills"];
      p.methods = [{ id: "opsx", preamble: "", markers: ["opsx"], init: `touch '${synced}/opsx-synced-${seq}'` }];
    });
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: fakeDriver(builds), log, phases: BUILD, deps: deps() });
    const c = out.cells[0]!;
    assert.equal(c.outcome, "done", JSON.stringify(c.contamination));
    // The sandbox HOME is shared with other test files: assert on the synced lines only.
    const all = [...c.contamination!.globalNew, ...(c.contamination!.unrelated ?? [])];
    assert.deepEqual(all.filter((l) => l.includes("/synced")), [], JSON.stringify(c.contamination));
  });

  it("watch.strict restores the old rule: the same unrelated line is contaminated, and the contaminated cell still gets acceptance", async () => {
    const f = fixture("global-strict", (p, c) => {
      p.watch = { strict: true };
      p.methods = [{ id: "bare", preamble: "", init: `mkdir -p '${c.watch}/skills' && touch '${c.watch}/skills/leak'` }];
    });
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: fakeDriver(builds), log, phases: BUILD, deps: deps() });
    const c = out.cells[0]!;
    assert.equal(c.outcome, "contaminated");
    assert.ok(c.contamination!.globalNew.some((g) => g.endsWith("/skills/leak")));
    assert.equal(c.acceptance?.status, "ran", "contaminated cells are scored too");
    assert.equal(c.acceptance?.passed, 1);
  });

  // ------------------------------------------------ re-classify on resume

  function replan(f: Fixture, edit: (p: Record<string, unknown>) => void): BakeoffPlan {
    const raw = JSON.parse(fs.readFileSync(f.planPath, "utf8")) as Record<string, unknown>;
    edit(raw);
    fs.writeFileSync(f.planPath, JSON.stringify(raw, null, 2));
    return loadPlan(f.planPath);
  }
  const ledgerRows = (f: Fixture): Record<string, unknown>[] =>
    fs.readFileSync(path.join(f.plan.outDir!, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

  it("resume re-classifies: a cell contaminated only by an unrelated line comes back done and scored with 0 builder launches", async () => {
    const f = fixture("reclass-clean", (p, c) => {
      p.watch = { strict: true };
      p.methods = [{ id: "bare", preamble: "", init: `mkdir -p '${c.watch}/skills' && touch '${c.watch}/skills/leak'` }];
    });
    const first = await runBakeoff(f.plan, { planPath: f.planPath, driver: fakeDriver(builds), log, phases: BUILD, deps: deps() });
    assert.equal(first.cells[0]!.outcome, "contaminated");
    // Make the stored score stale so a re-score is observable.
    const cj = path.join(f.plan.outDir!, "cells", cellDirName("bare:cl:run1"), "cell.json");
    const stale = JSON.parse(fs.readFileSync(cj, "utf8")) as CellResult;
    delete stale.acceptance;
    fs.writeFileSync(cj, JSON.stringify(stale));
    const plan2 = replan(f, (p) => delete p.watch);
    const d = fakeDriver(builds);
    const out = await runBakeoff(plan2, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    const c = out.cells[0]!;
    assert.equal(d.calls.length, 0, "no rebuild");
    assert.equal(c.outcome, "done");
    assert.equal(c.acceptance?.status, "ran");
    assert.equal(c.acceptance?.passed, 1);
    assert.deepEqual(c.contamination?.globalNew, []);
    assert.ok(c.contamination!.unrelated!.some((g) => g.endsWith("/skills/leak")));
    assert.ok(c.warnings?.includes("re-classified on resume"), JSON.stringify(c.warnings));
    const last = ledgerRows(f).at(-1)!;
    assert.equal(last.event, "rescored");
    assert.equal(last.outcome, "done");
    assert.equal(last.from, "contaminated");
    assert.equal(bakeoffExitCode(out), 0);
  });

  it("resume re-classifies the reverse way: a clean cell that now counts (strict) is marked contaminated, 0 launches", async () => {
    const f = fixture("reclass-dirty", (p, c) => (p.methods = [{ id: "bare", preamble: "", init: `mkdir -p '${c.watch}/skills' && touch '${c.watch}/skills/leak'` }]));
    const first = await runBakeoff(f.plan, { planPath: f.planPath, driver: fakeDriver(builds), log, phases: BUILD, deps: deps() });
    assert.equal(first.cells[0]!.outcome, "done");
    const plan2 = replan(f, (p) => (p.watch = { strict: true }));
    const d = fakeDriver(builds);
    const out = await runBakeoff(plan2, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.equal(d.calls.length, 0);
    assert.equal(out.cells[0]!.outcome, "contaminated");
    assert.ok(out.cells[0]!.warnings?.includes("re-classified on resume"));
    assert.equal(ledgerRows(f).at(-1)!.event, "rescored");
    // a third run with the same plan changes nothing
    const again = await runBakeoff(plan2, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.equal(again.cells[0]!.outcome, "contaminated");
    assert.equal(ledgerRows(f).filter((r) => r.event === "rescored").length, 1);
  });

  it("#304 resume: a line attributed outside the cell stays there, and a marker added later still flips it to contaminated", async () => {
    const f = fixture("reclass-outside", (p, c) => (p.methods = [{ id: "bare", preamble: "", init: `mkdir -p '${c.watch}/skills' && touch '${c.watch}/skills/leak'` }]));
    const first = await runBakeoff(f.plan, { planPath: f.planPath, driver: fakeDriver(builds), log, phases: BUILD, deps: deps() });
    assert.equal(first.cells[0]!.outcome, "done");
    // Stand in for a seatbelt attempt's attribution: move the line from unrelated to outsideCell.
    const cj = path.join(f.plan.outDir!, "cells", cellDirName("bare:cl:run1"), "cell.json");
    const stored = JSON.parse(fs.readFileSync(cj, "utf8")) as CellResult;
    const leak = stored.contamination!.unrelated!.filter((g) => g.endsWith("/skills/leak"));
    assert.equal(leak.length, 1);
    stored.contamination!.unrelated = stored.contamination!.unrelated!.filter((g) => !leak.includes(g));
    stored.contamination!.outsideCell = leak;
    stored.warnings = (stored.warnings ?? []).filter((w) => !/global changes outside the methods/.test(w));
    fs.writeFileSync(cj, JSON.stringify(stored));
    const d = fakeDriver(builds);
    // Same plan: nothing changes, the line stays outside the cell with no warning.
    const same = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.equal(same.cells[0]!.outcome, "done");
    assert.deepEqual(same.cells[0]!.contamination?.outsideCell, leak);
    assert.ok(!(same.cells[0]!.warnings ?? []).some((w) => /global changes outside the methods/.test(w)), JSON.stringify(same.cells[0]!.warnings));
    // A marker that matches it: the leak check sees the outside line too.
    const plan2 = replan(f, (p) => ((p.methods as Array<Record<string, unknown>>)[0]!.markers = ["leak"]));
    const out = await runBakeoff(plan2, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.equal(d.calls.length, 0, "no rebuild");
    assert.equal(out.cells[0]!.outcome, "contaminated");
    assert.deepEqual(out.cells[0]!.contamination?.globalNew, leak);
    assert.equal(out.cells[0]!.contamination?.outsideCell, undefined);
  });

  it("resume scores a cell that stays contaminated but was never scored (0 launches, ledger 'scored')", async () => {
    const f = fixture("reclass-unscored", (p, c) => {
      p.watch = { strict: true };
      p.methods = [{ id: "bare", preamble: "", init: `mkdir -p '${c.watch}/skills' && touch '${c.watch}/skills/leak'` }];
    });
    await runBakeoff(f.plan, { planPath: f.planPath, driver: fakeDriver(builds), log, phases: BUILD, deps: deps() });
    const cj = path.join(f.plan.outDir!, "cells", cellDirName("bare:cl:run1"), "cell.json");
    const old = JSON.parse(fs.readFileSync(cj, "utf8")) as CellResult;
    delete old.acceptance; // as written by an engine that did not score contaminated cells
    fs.writeFileSync(cj, JSON.stringify(old));
    const d = fakeDriver(builds);
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.equal(d.calls.length, 0);
    assert.equal(out.cells[0]!.outcome, "contaminated");
    assert.equal(out.cells[0]!.acceptance?.status, "ran");
    assert.equal(ledgerRows(f).at(-1)!.event, "scored");
    // scored once: the next resume leaves it alone
    await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.equal(ledgerRows(f).filter((r) => r.event === "scored").length, 1);
  });

  // ------------------------------------------------ side branch

  it("scoring runs on the checkout as built (HEAD + working tree), never the side branch", async () => {
    const f = fixture("side-score", (p) => {
      p.methods = [{ id: "bare", preamble: "" }];
      (p.contract as Record<string, unknown>).acceptanceCmd =
        `r=$BAKEOFF_CELL_DIR; b=$(git -C "$r" symbolic-ref --short HEAD); if [ -f "$r/side.txt" ]; then s=false; else s=true; fi; printf '{"checks":[{"id":"head","ok":%s,"detail":"%s"},{"id":"no-side","ok":%s}]}' "$([ "$b" = bakeoff/bare_cl_run1 ] && echo true || echo false)" "$b" "$s" > "$BAKEOFF_OUT"`;
    });
    const d = fakeDriver((spec) => {
      fs.writeFileSync(path.join(spec.cwd!, "feature.txt"), "done\n");
      git(spec.cwd!, "checkout", "-q", "-b", "side");
      fs.writeFileSync(path.join(spec.cwd!, "side.txt"), "side\n");
      git(spec.cwd!, "add", "side.txt");
      git(spec.cwd!, "commit", "-q", "-m", "side");
      git(spec.cwd!, "checkout", "-q", "-");
      return result(spec, "success");
    });
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    const c = out.cells[0]!;
    assert.deepEqual(c.warnings, ["work left on branch side"]);
    assert.deepEqual(c.acceptance?.checks.map((k) => [k.id, k.ok]), [["head", true], ["no-side", true]], JSON.stringify(c.acceptance));
    assert.equal(git(c.repoDir, "symbolic-ref", "--short", "HEAD"), "bakeoff/bare_cl_run1", "the engine left HEAD where the builder put it");
  });

  // ------------------------------------------------ lanes

  it("parallelBy agent: one lane per agent, never two cells of one agent at once, the lanes overlap, run-major inside a lane", async () => {
    const f = fixture("lanes", (p) => {
      p.runs = 2;
      p.parallel = 4; // ignored under parallelBy
      p.parallelBy = "agent";
      p.methods = [{ id: "bare", preamble: "" }];
      p.builders = [{ id: "cl", agent: "claude" }, { id: "cx", agent: "codex" }];
    });
    const spans: { agent: string; cell: string; start: number; end: number }[] = [];
    // Latch: a build waits until both agents have a build running (bounded, so a serial engine just times out here).
    const running = new Set<string>();
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    const d = fakeDriver(async (spec, _n, agent) => {
      const start = Date.now();
      running.add(agent);
      if (running.size === 2) release();
      await Promise.race([both, new Promise((r) => setTimeout(r, 2000))]);
      await new Promise((r) => setTimeout(r, 50));
      fs.writeFileSync(path.join(spec.cwd!, "feature.txt"), "done\n");
      spans.push({ agent, cell: path.basename(path.dirname(spec.cwd!)), start, end: Date.now() });
      return result(spec, "success");
    });
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.equal(out.cells.length, 4);
    assert.ok(out.cells.every((c) => c.outcome === "done"));
    const overlap = (a: (typeof spans)[0], b: (typeof spans)[0]): boolean => a.start < b.end && b.start < a.end;
    for (const a of spans) for (const b of spans) if (a !== b && a.agent === b.agent) assert.equal(overlap(a, b), false, `${a.cell} overlaps ${b.cell}`);
    assert.ok(spans.some((a) => a.agent === "claude" && spans.some((b) => b.agent === "codex" && overlap(a, b))), "the claude and codex lanes run at the same time");
    assert.deepEqual(spans.filter((s) => s.agent === "claude").map((s) => s.cell), ["bare_cl_run1", "bare_cl_run2"]);
    assert.deepEqual(spans.filter((s) => s.agent === "codex").map((s) => s.cell), ["bare_cx_run1", "bare_cx_run2"]);
    assert.ok(logs.some((l) => l === "[bakeoff] lanes: claude=2, codex=2"));
  });

  // ------------------------------------------------ token cap

  it("maxTokens: at the cap nothing more launches, budgetStopped + exit 1; a resume under a raised cap continues", async () => {
    const f = fixture("cap", (p) => {
      p.runs = 3;
      p.maxTokens = 150; // measureOf: 100 tokens per build
      p.methods = [{ id: "bare", preamble: "" }];
    });
    const d = fakeDriver(builds);
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.equal(d.calls.length, 2, "0 < 150 launches run1, 100 < 150 launches run2, 200 >= 150 stops run3");
    assert.deepEqual(out.cells.map((c) => c.cellId), ["bare:cl:run1", "bare:cl:run2"]);
    assert.equal(out.results?.budgetStopped, true);
    assert.equal(out.results?.tokensSpent, 200);
    assert.equal(out.results?.maxTokens, 150);
    assert.ok(logs.includes("[bakeoff] budget stop: 200 >= 150"));
    assert.equal(bakeoffExitCode(out), 1);
    // same cap: still stopped, spend read back from disk
    const d2 = fakeDriver(builds);
    const same = await runBakeoff(f.plan, { planPath: f.planPath, driver: d2, log, phases: BUILD, deps: deps() });
    assert.equal(d2.calls.length, 0);
    assert.equal(same.results?.budgetStopped, true);
    // raised cap: run3 builds, the stop flag clears
    const plan2 = replan(f, (p) => (p.maxTokens = 1000));
    const d3 = fakeDriver(builds);
    const more = await runBakeoff(plan2, { planPath: f.planPath, driver: d3, log, phases: BUILD, deps: deps() });
    assert.equal(d3.calls.length, 1);
    assert.equal(more.cells.length, 3);
    assert.equal(more.results?.budgetStopped, undefined);
    assert.equal(more.results?.tokensSpent, 300);
    assert.equal(bakeoffExitCode(more), 0);
    // the flag alone gates the exit code too (a stop with every cell done)
    assert.equal(bakeoffExitCode({ ...more, results: { ...more.results!, budgetStopped: true } }), 1);
  });

  it("maxTokens stops judges too (builds + judges share the cap); a resume under a raised cap judges the rest", async () => {
    const f = fixture("cap-judge", (p) => (p.maxTokens = 250)); // 2 builds x 100, then judge A (200 < 250) -> 300
    const { d, judged } = judgeDriver((letter, _t, spec) => (writeFinding(letter, spec), result(spec, "success")));
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, deps: REAL() });
    assert.deepEqual(judged, ["A"]);
    assert.deepEqual(out.results?.reviewIncomplete, ["B"]);
    assert.equal(out.results?.budgetStopped, true);
    assert.equal(out.results?.tokensSpent, 300);
    assert.ok(logs.includes("[bakeoff] budget stop: 300 >= 250"));
    assert.equal(bakeoffExitCode(out), 1);
    const plan2 = replan(f, (p) => (p.maxTokens = 10_000));
    const out2 = await runBakeoff(plan2, { planPath: f.planPath, driver: d, log, phases: ["review", "page"], deps: REAL() });
    assert.deepEqual(judged, ["A", "B"], "A is skipped (ok before), B runs");
    assert.deepEqual(out2.results?.reviewIncomplete, []);
    assert.equal(out2.results?.budgetStopped, undefined);
    assert.equal(out2.results?.tokensSpent, 400);
    assert.equal(bakeoffExitCode(out2), 0);
  });

  it("maxTokens: judge spend survives a blind-set rebuild (judge-spend.jsonl is append-only)", async () => {
    const f = fixture("cap-rebuild", (p) => (p.maxTokens = 10_000));
    const { d, judged } = judgeDriver((letter, _t, spec) => (writeFinding(letter, spec), result(spec, "success")));
    await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, only: ["bare:cl:run1"], deps: REAL() });
    assert.equal(judged.length, 1);
    // a new cell set rebuilds the blind set: results.json review.judges is replaced by the 2 new rows
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, only: ["kit:cl:run1"], deps: REAL() });
    assert.equal(judged.length, 3);
    assert.equal(out.results?.review?.judges.length, 2, "results.json lost the first judge row");
    assert.equal(spentOnDisk(f.plan.outDir!, planCells(f.plan)), 2 * 100 + 3 * 100, "2 builds + 3 judges");
    assert.equal(out.results?.tokensSpent, 500);
  });

  it("maxTokens: a retry is a launch, so the cap stops it; spentOnDisk counts judges too", async () => {
    const f = fixture("cap-retry", (p) => {
      p.maxTokens = 50;
      p.methods = [{ id: "bare", preamble: "" }];
    });
    const d = fakeDriver((spec) => result(spec, "timeout"));
    const out = await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log, phases: BUILD, deps: deps() });
    assert.equal(d.calls.length, 1, "the retry after the timeout is not launched");
    assert.equal(out.cells[0]!.outcome, "timeout");
    assert.ok(out.cells[0]!.warnings?.some((w) => w.startsWith("budget stop: retry not launched")));
    const all = planCells(f.plan);
    assert.equal(spentOnDisk(f.plan.outDir!, all), 100);
    const rf = path.join(f.plan.outDir!, "results.json");
    const r = JSON.parse(fs.readFileSync(rf, "utf8")) as Record<string, unknown>;
    r.review = { judges: [{ letter: "A", attempt: 1, exitStatus: "success", startedAt: 0, endedAt: 0, wallMs: 0, findings: 0, tokens: { total: 40 } }], leaks: {} };
    fs.writeFileSync(rf, JSON.stringify(r));
    assert.equal(spentOnDisk(f.plan.outDir!, all), 140);
  });
});

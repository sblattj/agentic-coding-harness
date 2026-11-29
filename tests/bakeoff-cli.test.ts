// `ach bakeoff` CLI (#281): --dry-run --json shape, exit codes, --help. Only
// dry runs and usage errors are spawned, so no agent launches.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { bakeoffExitCode } from "../src/bakeoff/engine.ts";
import { BAKEOFF_USAGE } from "../src/cli/bakeoff.ts";
import type { CellResult } from "../src/bakeoff/types.ts";

const CLI = new URL("../src/cli/ach.ts", import.meta.url).pathname;

let root: string;
let planPath: string;
let base: string;

function runCli(args: string[]): { code: number | null; stdout: string; stderr: string } {
  const isBun = (process.versions as { bun?: string }).bun !== undefined;
  const p = spawnSync(process.execPath, isBun ? [CLI, ...args] : ["--import", import.meta.resolve("tsx"), CLI, ...args], {
    env: { ...process.env, AGENTIC_CODING_HARNESS_STATE_DIR: path.join(root, "state") },
    encoding: "utf8",
  });
  return { code: p.status, stdout: p.stdout ?? "", stderr: p.stderr ?? "" };
}

function writePlan(name: string, edit: (p: Record<string, unknown>) => void = () => {}): string {
  const raw: Record<string, unknown> = {
    experiment: "cli-exp",
    base: { repo: "repo", sha: base },
    contract: { title: "T", promptFile: "contract.md", acceptanceCmd: "true" },
    methods: [{ id: "bare", preamble: "" }, { id: "kit", preamble: "kit" }],
    builders: [{ id: "cl", agent: "claude", model: "opus", effort: "high" }, { id: "cx", agent: "codex" }],
    runs: 2,
    wallMinutes: 5,
    judge: { agent: "claude" },
  };
  edit(raw);
  const file = path.join(root, name);
  fs.writeFileSync(file, JSON.stringify(raw));
  return file;
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ach-bakeoff-cli-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const g = (...a: string[]): string => execFileSync("git", ["-c", "user.name=f", "-c", "user.email=f@l", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" }).trim();
  g("init", "-q");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  g("add", "a.txt");
  g("commit", "-q", "-m", "base");
  base = g("rev-parse", "HEAD");
  fs.writeFileSync(path.join(root, "contract.md"), "do the thing\n");
  planPath = writePlan("plan.json");
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("ach bakeoff CLI", () => {
  it("--dry-run --json lists every cell run-major with its launch, exit 0, nothing created", () => {
    const r = runCli(["bakeoff", planPath, "--dry-run", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const doc = JSON.parse(r.stdout) as { dryRun: boolean; outDir: string; cells: { cellId: string; repoDir: string; versionSource: string; promptFile: string; launch: { agent: string; model?: string; effort?: string; wallMs: number; extraArgs: string[]; permissionMode?: string; envKeys: string[] } }[] };
    assert.equal(doc.dryRun, true);
    assert.equal(doc.outDir, path.join(root, "cli-exp-out"));
    assert.deepEqual(doc.cells.map((c) => c.cellId), [
      "bare:cl:run1", "bare:cx:run1", "kit:cl:run1", "kit:cx:run1",
      "bare:cl:run2", "bare:cx:run2", "kit:cl:run2", "kit:cx:run2",
    ]);
    const cl = doc.cells[0]!;
    assert.equal(cl.repoDir, path.join(doc.outDir, "cells", "bare_cl_run1", "repo"));
    assert.equal(cl.promptFile, path.join(doc.outDir, "cells", "bare_cl_run1", "prompt.txt"));
    assert.equal(cl.versionSource, "none");
    assert.deepEqual({ agent: cl.launch.agent, model: cl.launch.model, effort: cl.launch.effort, wallMs: cl.launch.wallMs, permissionMode: cl.launch.permissionMode }, { agent: "claude", model: "opus", effort: "high", wallMs: 300_000, permissionMode: "bypassPermissions" });
    assert.ok(cl.launch.envKeys.includes("PATH"));
    const cx = doc.cells[1]!;
    assert.deepEqual(cx.launch.extraArgs, ["--dangerously-bypass-approvals-and-sandbox"]);
    assert.equal(cx.launch.permissionMode, undefined);
    assert.equal(fs.existsSync(doc.outDir), false);
  });

  it("--only narrows the dry run; an unknown --only id is a usage error (exit 2)", () => {
    const r = runCli(["bakeoff", planPath, "--dry-run", "--json", "--only", "kit:cx:run2", "--only", "bare:cl:run1"]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual((JSON.parse(r.stdout) as { cells: { cellId: string }[] }).cells.map((c) => c.cellId), ["bare:cl:run1", "kit:cx:run2"]);
    assert.equal(runCli(["bakeoff", planPath, "--dry-run", "--only", "nope:cl:run1"]).code, 2);
  });

  it("usage errors exit 2: no plan, two plans, bad --phase, unknown flag, missing file, invalid plan", () => {
    assert.equal(runCli(["bakeoff"]).code, 2);
    assert.equal(runCli(["bakeoff", planPath, planPath]).code, 2);
    const bad = runCli(["bakeoff", planPath, "--dry-run", "--phase", "bogus"]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /--phase must be build, review or page/);
    assert.equal(runCli(["bakeoff", planPath, "--nope"]).code, 2);
    assert.equal(runCli(["bakeoff", path.join(root, "missing.json"), "--dry-run"]).code, 2);
    const short = writePlan("short-sha.json", (p) => ((p.base as Record<string, unknown>).sha = "abc"));
    const r = runCli(["bakeoff", short, "--dry-run"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /base\.sha/);
  });

  it("--help mentions every flag and exits 0", () => {
    const r = runCli(["bakeoff", "--help"]);
    assert.equal(r.code, 0);
    for (const flag of ["--dry-run", "--only", "--phase", "--json"]) {
      assert.ok(r.stdout.includes(flag), `ach bakeoff --help lacks ${flag}`);
      assert.ok(BAKEOFF_USAGE.includes(flag), `BAKEOFF_USAGE lacks ${flag}`);
    }
    assert.match(r.stdout, /build\|review\|page/);
    assert.match(runCli(["--help"]).stdout, /ach bakeoff <plan\.json>/);
  });

  it("exit code: 0 only when every selected cell is done", () => {
    const cell = (cellId: string, outcome: CellResult["outcome"]): CellResult => ({ cellId, method: "m", builder: "b", run: 1, dir: "", repoDir: "", baseSha: "", attempts: [], outcome });
    assert.equal(bakeoffExitCode({ outDir: "", selected: ["a", "b"], cells: [cell("a", "done"), cell("b", "done")] }), 0);
    assert.equal(bakeoffExitCode({ outDir: "", selected: ["a", "b"], cells: [cell("a", "done"), cell("b", "timeout")] }), 1);
    assert.equal(bakeoffExitCode({ outDir: "", selected: ["a", "b"], cells: [cell("a", "done")] }), 1, "a missing cell is not done");
    assert.equal(bakeoffExitCode({ outDir: "", selected: ["a"], cells: [cell("a", "provider-limit")] }), 1);
  });
});

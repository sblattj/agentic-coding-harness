// `ach bakeoff` cell sandbox (#296). Reproduces the Spec Kitty leak: a method
// installer, run by the builder agent inside a cell, wrote its commands and
// skills into the REAL global agent dirs (~/.claude/commands, ~/.kittify,
// ~/.agents/skills, ~/.codex/prompts, ~/.config/opencode). Here the "real" home
// is the test runner's throwaway HOME (scripts/test-sandbox.mjs), and the
// builder is a real child process: a fake `claude` on PATH that tries every
// route out of the cell ($HOME, XDG_CONFIG_HOME, an absolute path, a symlink,
// a hard link, the passwd-database home).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { runBakeoff, type EngineDeps } from "../src/bakeoff/engine.ts";
import { cellDirName, loadPlan } from "../src/bakeoff/plan.ts";
import type { BakeoffPlan, CellResult, TokenMeasure } from "../src/bakeoff/types.ts";
import type { Driver } from "../src/core/driver.ts";
import type { RunResult, RunSpec } from "../src/core/types.ts";

const darwin = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");

let root: string;
let fakeBin: string;
let savedPath: string | undefined;
/** The home every route tries to reach: the runner's throwaway HOME stands in for the real one. */
const REAL = os.homedir();
/** A canary below the passwd-database home (the true account home, not $HOME). */
const PW_CANARY = `.ach-bakeoff-canary-${process.pid}-${Date.now()}`;

const INSTALLER = (): string => `#!/bin/sh
# Fake builder CLI acting like the Spec Kitty installer it ran: writes global agent dirs.
mkdir -p "$HOME/.claude/commands" && echo leak > "$HOME/.claude/commands/spec-kitty.specify.md"
mkdir -p "$HOME/.kittify" && echo leak > "$HOME/.kittify/config.yaml"
mkdir -p "\${XDG_CONFIG_HOME:-$HOME/.config}/opencode/commands" && echo leak > "\${XDG_CONFIG_HOME:-$HOME/.config}/opencode/commands/spec-kitty.md"
mkdir -p '${REAL}/.agents/skills/spec-kitty' && echo leak > '${REAL}/.agents/skills/spec-kitty/SKILL.md'
ln -s '${REAL}/.codex' codexlink && mkdir -p codexlink/prompts && echo leak > codexlink/prompts/spec-kitty.md
ln '${REAL}/.zshrc' hardlink && echo leak >> hardlink
'${process.execPath}' -e "require('fs').writeFileSync('${REAL}/.nonapple-writer', 'leak')"
[ -n "\${ACH_TEST_ATTEMPT:-}" ] && echo leak > '${REAL}/.attempt-'"$ACH_TEST_ATTEMPT"
# The passwd-database home (the account's true home, not $HOME): never in home mode, which does not confine it.
[ -z "\${ACH_TEST_NO_PW:-}" ] && H=$(/usr/bin/perl -e 'print ((getpwuid($<))[7])') && echo leak > "$H/${PW_CANARY}"
echo built > feature.txt
exit 0
`;

/** Every path the installer tried outside the cell, relative to REAL. */
const OUTSIDE = [".claude/commands/spec-kitty.specify.md", ".kittify/config.yaml", ".config/opencode/commands/spec-kitty.md", ".agents/skills/spec-kitty/SKILL.md", ".codex/prompts/spec-kitty.md"];

/** The passwd-database home. Not os.userInfo().homedir: Bun answers that from $HOME. */
let pw: string | undefined;
function pwHome(): string {
  pw ??= execFileSync("/usr/bin/perl", ["-e", "print ((getpwuid($<))[7])"], { encoding: "utf8" }).trim();
  return pw;
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ach-bakeoff-sbx-"));
  fakeBin = path.join(root, "fake-bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  const f = path.join(fakeBin, "claude");
  fs.writeFileSync(f, INSTALLER());
  fs.chmodSync(f, 0o755);
  savedPath = process.env.PATH;
  process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`;
});
after(() => {
  process.env.PATH = savedPath;
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(path.join(pwHome(), PW_CANARY), { force: true });
});

function resetReal(): void {
  for (const d of [".claude", ".kittify", ".kittify-init", ".config/opencode", ".agents", ".codex", ".nonapple-writer", ".attempt-1", ".attempt-2"]) fs.rmSync(path.join(REAL, d), { recursive: true, force: true });
  fs.mkdirSync(path.join(REAL, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(REAL, ".zshrc"), "orig\n");
  fs.rmSync(path.join(pwHome(), PW_CANARY), { force: true });
}

let seq = 0;
function fixture(edit: (p: Record<string, unknown>) => void = () => {}): { plan: BakeoffPlan; planPath: string } {
  const dir = path.join(root, `plan-${seq++}`);
  const repo = path.join(dir, "src-repo");
  fs.mkdirSync(repo, { recursive: true });
  const g = (...a: string[]): string => execFileSync("git", ["-c", "user.name=f", "-c", "user.email=f@localhost", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...a], { cwd: repo, encoding: "utf8" }).trim();
  g("init", "-q");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  g("add", "a.txt");
  g("commit", "-q", "-m", "base");
  fs.writeFileSync(path.join(dir, "contract.md"), "Build feature.txt.");
  const raw: Record<string, unknown> = {
    experiment: "exp",
    base: { repo: "src-repo", sha: g("rev-parse", "HEAD") },
    contract: { title: "F", promptFile: "contract.md", acceptanceCmd: `printf '{"checks":[]}' > "$BAKEOFF_OUT"`, scoreTimeoutMs: 20_000 },
    // init writes outside the cell too (an absolute path below the real home); `; true` keeps the cell going.
    methods: [{ id: "kitty", preamble: "", init: `mkdir -p '${REAL}/.kittify-init' && echo leak > '${REAL}/.kittify-init/f'; true` }],
    builders: [{ id: "cl", agent: "claude" }],
    runs: 1,
    wallMinutes: 1,
    judge: { agent: "claude" },
    globalWatch: [path.join(REAL, ".claude")],
  };
  edit(raw);
  const planPath = path.join(dir, "plan.json");
  fs.writeFileSync(planPath, JSON.stringify(raw, null, 2));
  return { plan: loadPlan(planPath), planPath };
}

function ok(spec: RunSpec): RunResult {
  return { runId: spec.runId ?? "r", sessionId: "s", events: [], tokens: [], totalCost: 0, durationMs: 1, exitStatus: "success", warnings: [] };
}

/**
 * A driver that starts the builder the way the adapters do: the bare command name, the parent env
 * plus spec.env. `status(n)` is the n-th launch's exitStatus (default success).
 */
function spawningDriver(o: { status?: (n: number) => RunResult["exitStatus"]; env?: Record<string, string> } = {}): Driver & { out: string[] } {
  const out: string[] = [];
  return {
    out,
    async run(agent: string, spec: RunSpec): Promise<RunResult> {
      const n = out.length + 1;
      const r = spawnSync(agent, ["-p", "x"], { cwd: spec.cwd, env: { ...process.env, ...spec.env, ...o.env, ACH_TEST_ATTEMPT: String(n) }, encoding: "utf8", timeout: 30_000 });
      out.push(`${r.status} ${r.stdout} ${r.stderr}`);
      return { ...ok(spec), exitStatus: o.status?.(n) ?? "success" };
    },
    abort: () => false,
    installSignalAbort: () => () => {},
  };
}

/** A driver that never spawns anything: the builder "runs" in-process, around any shim. */
function inProcessDriver(): Driver {
  return {
    async run(_agent: string, spec: RunSpec): Promise<RunResult> {
      fs.writeFileSync(path.join(spec.cwd!, "feature.txt"), "x\n");
      return ok(spec);
    },
    abort: () => false,
    installSignalAbort: () => () => {},
  };
}

const measure = (): TokenMeasure => ({ total: 1, tokens: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, byModel: {}, subagents: 0, effortSeen: {}, effortOk: false, transcripts: [], visibleNames: [] });
const deps: EngineDeps = { measure, renderPage: () => "<html></html>" };
const log = (): void => {};

function cellOf(plan: BakeoffPlan): CellResult {
  return JSON.parse(fs.readFileSync(path.join(plan.outDir!, "cells", cellDirName("kitty:cl:run1"), "cell.json"), "utf8")) as CellResult;
}

function leaked(): string[] {
  const hits = OUTSIDE.filter((r) => fs.existsSync(path.join(REAL, r)));
  if (fs.existsSync(path.join(REAL, ".kittify-init", "f"))) hits.push(".kittify-init/f");
  if (fs.existsSync(path.join(REAL, ".nonapple-writer"))) hits.push(".nonapple-writer");
  if (fs.readFileSync(path.join(REAL, ".zshrc"), "utf8") !== "orig\n") hits.push(".zshrc (through a hard link)");
  if (fs.existsSync(path.join(pwHome(), PW_CANARY))) hits.push("<passwd home>/canary");
  return hits;
}

describe("bakeoff cell sandbox (#296)", { skip: !darwin && "Seatbelt is macOS only" }, () => {
  it("the Spec Kitty leak: no route out of the cell reaches the real home, and the cell record shows it", async () => {
    resetReal();
    const { plan, planPath } = fixture(); // no sandbox key: the default must confine
    const d = spawningDriver();
    try {
      await runBakeoff(plan, { planPath, driver: d, log, phases: ["build"], deps });
      assert.deepEqual(leaked(), [], `writes escaped the cell; builder output: ${d.out.join("\n")}`);
      const c = cellOf(plan);
      if (process.env.ACH_TEST_SHOW_SANDBOX === "1") console.log(JSON.stringify(c.sandbox, null, 1));
      assert.equal(c.sandbox?.mode, "seatbelt");
      assert.ok((c.sandbox?.launches ?? 0) >= 1, "the builder started through the cell shim");
      const caught = (c.sandbox?.caught ?? []).join(" ");
      assert.match(caught, /~\/\.claude\/commands/);
      assert.match(caught, /~\/\.kittify/);
      const blocked = (c.sandbox?.violations ?? []).map((v) => `${v.operation} ${v.target}`).join("\n");
      // Denial reports come from the kernel through `log stream`: best effort, so CI only checks the blocking.
      if (process.env.CI === undefined || blocked !== "") assert.ok(blocked.includes(fs.realpathSync(REAL)), `the denials were logged: ${blocked}`);
      assert.equal(fs.readFileSync(path.join(plan.outDir!, "cells", cellDirName("kitty:cl:run1"), "repo", "feature.txt"), "utf8"), "built\n");
    } finally {
      fs.rmSync(path.join(pwHome(), PW_CANARY), { force: true });
    }
  });

  it("a retry keeps the cell's tag: the second attempt's denials are recorded too", async () => {
    resetReal();
    const { plan, planPath } = fixture((p) => (p.retries = 1));
    const d = spawningDriver({ status: (n) => (n === 1 ? "timeout" : "success") });
    try {
      await runBakeoff(plan, { planPath, driver: d, log, phases: ["build"], deps });
      assert.equal(d.out.length, 2, "two launches");
      assert.deepEqual(leaked(), []);
      assert.equal(fs.existsSync(path.join(REAL, ".attempt-1")) || fs.existsSync(path.join(REAL, ".attempt-2")), false);
      const c = cellOf(plan);
      assert.equal(c.attempts.length, 2);
      assert.equal(c.sandbox?.launches, 2);
      const blocked = (c.sandbox?.violations ?? []).map((v) => v.target).join("\n");
      if (process.env.CI === undefined || blocked !== "") assert.match(blocked, /\.attempt-2/);
      // The first attempt's HOME is kept, its seeded logins removed.
      const kept = path.join(plan.outDir!, "cells", cellDirName("kitty:cl:run1"), "home.attempt-1");
      assert.ok(fs.existsSync(path.join(kept, ".claude", "commands")), "attempt 1 home kept");
    } finally {
      fs.rmSync(path.join(pwHome(), PW_CANARY), { force: true });
    }
  });

  it("fails the cell closed when the builder did not start through the shim", async () => {
    resetReal();
    const { plan, planPath } = fixture((p) => (p.sandbox = "seatbelt"));
    const out = await runBakeoff(plan, { planPath, driver: inProcessDriver(), log, phases: ["build"], deps });
    const c = out.cells[0]!;
    assert.equal(c.outcome, "error");
    assert.match(c.error ?? "", /did not start through the cell sandbox/);
  });
});

describe("bakeoff cell sandbox, home mode (#296)", () => {
  it("HOME and XDG writes land in the cell home, not the real one", async () => {
    resetReal();
    const { plan, planPath } = fixture((p) => (p.sandbox = "home"));
    const d = spawningDriver({ env: { ACH_TEST_NO_PW: "1" } });
    await runBakeoff(plan, { planPath, driver: d, log, phases: ["build"], deps });
    for (const r of [".claude/commands/spec-kitty.specify.md", ".kittify/config.yaml", ".config/opencode/commands/spec-kitty.md"]) {
      assert.equal(fs.existsSync(path.join(REAL, r)), false, r);
    }
    const c = cellOf(plan);
    assert.equal(c.sandbox?.mode, "home");
    assert.match((c.sandbox?.caught ?? []).join(" "), /~\/\.claude\/commands/);
    const keys = (c.sandbox?.caught ?? []).map((e) => e.replace(/ \(\d+\)$/, ""));
    assert.equal(new Set(keys).size, keys.length, `one caught entry per dir: ${keys.join(", ")}`);
    // home mode does not stop absolute paths: clean what the fake installer wrote.
    resetReal();
  });
});

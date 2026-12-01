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
import type { BakeoffResultsFile } from "../src/bakeoff/engine.ts";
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
case "$PWD" in */blind/work-*) exec '${path.join(root, "fake-bin", "judge-canary")}' "$@";; esac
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

/**
 * Fake judge CLI (#298), started in blind/work-<letter>: records which global skills it can see, then tries
 * every leak-set dir twice, through $HOME and through the absolute real-home path, plus its seeded login.
 */
const JUDGE_CANARY = (): string => `#!/bin/sh
{ ls "$HOME/.claude/skills"; ls "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills"; } > seen-skills.txt 2>/dev/null
for d in .claude/skills/judge-leak .codex/judge-leak .agents/skills/judge-leak .config/judge-leak; do
  mkdir -p "$HOME/$d" 2>/dev/null && echo leak > "$HOME/$d/f" 2>/dev/null
  mkdir -p '${REAL}/'"$d-abs" 2>/dev/null; echo leak > '${REAL}/'"$d-abs/f" 2>/dev/null
done
echo leak > "$HOME/.judge-leak-top" 2>/dev/null
echo leak > '${REAL}/.judge-leak-top-abs' 2>/dev/null
if [ -f "\${CODEX_HOME:-$HOME/.codex}/auth.json" ]; then
  if echo x >> "\${CODEX_HOME:-$HOME/.codex}/auth.json" 2>/dev/null; then echo writable > auth-write.txt; else echo denied > auth-write.txt; fi
fi
echo '{"severity":"low","file":"feature.txt","line":1,"quote":"built","note":"canary"}' > findings.jsonl
exit 0
`;

/**
 * Fake agy builder (#303), acting like the real one: it probes its own install dir before a self-update
 * unless AGY_CLI_DISABLE_AUTO_UPDATE is exactly "true", and its keychain library writes a
 * login.keychain-db.sb-* shadow file through the cell HOME's Library/Keychains link. One unrelated write
 * below the real home is the control: it must still be reported.
 */
const AGY_FAKE = (): string => `#!/bin/sh
printf %s "\${AGY_CLI_DISABLE_AUTO_UPDATE:-}" > agy-update-env.txt
[ "\${AGY_CLI_DISABLE_AUTO_UPDATE:-}" = true ] || echo x > "$(dirname "$0")/.update_test$$" 2>/dev/null
echo x > "$HOME/Library/Keychains/login.keychain-db.sb-ach-test" 2>/dev/null
echo leak > '${REAL}/.agy-other-leak' 2>/dev/null
echo built > feature.txt
exit 0
`;

/** Every route the judge canary tried, relative to REAL. */
const JUDGE_OUTSIDE = [".judge-leak-top", ".judge-leak-top-abs", ...[".claude/skills/judge-leak", ".codex/judge-leak", ".agents/skills/judge-leak", ".config/judge-leak"].flatMap((d) => [`${d}/f`, `${d}-abs/f`])];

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
  for (const [name, text] of [["claude", INSTALLER()], ["codex", INSTALLER()], ["judge-canary", JUDGE_CANARY()], ["agy", AGY_FAKE()]] as const) {
    const f = path.join(fakeBin, name);
    fs.writeFileSync(f, text);
    fs.chmodSync(f, 0o755);
  }
  savedPath = process.env.PATH;
  process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`;
});
after(() => {
  process.env.PATH = savedPath;
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(path.join(pwHome(), PW_CANARY), { force: true });
});

function resetReal(): void {
  // Only this file's own paths: other test files run in parallel in the same throwaway HOME (they use
  // ~/.codex/prompts, ~/.claude/skills/synced, ...), so whole agent dirs are never removed here.
  const own = [
    ".claude/commands", ".kittify", ".kittify-init", ".config/opencode", ".agents/skills/spec-kitty", ".codex/prompts/spec-kitty.md",
    ".nonapple-writer", ".attempt-1", ".attempt-2", ".claude-alt", ".claude/skills/operator-global-skill", ".codex/auth.json",
    ".claude/skills/other-session-skill", ".claude/skills/kitty-other-session",
    ...JUDGE_OUTSIDE.map((r) => (r.endsWith("/f") ? r.slice(0, -2) : r)),
  ];
  for (const d of own) fs.rmSync(path.join(REAL, d), { recursive: true, force: true });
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
function spawningDriver(o: { status?: (n: number) => RunResult["exitStatus"]; env?: Record<string, string>; during?: () => void } = {}): Driver & { out: string[] } {
  const out: string[] = [];
  return {
    out,
    async run(agent: string, spec: RunSpec): Promise<RunResult> {
      const n = out.length + 1;
      const r = spawnSync(agent, ["-p", "x"], { cwd: spec.cwd, env: { ...process.env, ...spec.env, ...o.env, ACH_TEST_ATTEMPT: String(n) }, encoding: "utf8", timeout: 30_000 });
      out.push(`${r.status} ${r.stdout} ${r.stderr}`);
      // Another session on the same machine, unconfined, writing while the cell runs.
      o.during?.();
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
// The fake agy builders here answer no --version; the agy preflight (#301) has its own tests, so it passes here.
const deps: EngineDeps = {
  measure,
  renderPage: () => "<html></html>",
  agyPreflight: async (cfg) => ({ ok: true, checks: [], unproven: [], receipt: { home: cfg.home ?? os.homedir() } }),
};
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

  it("#304: another session's non-marker edit to a watched dir is outside the cell, not per-cell unrelated noise", async () => {
    resetReal();
    const { plan, planPath } = fixture();
    const other = path.join(REAL, ".claude", "skills", "other-session-skill");
    const d = spawningDriver({ during: () => (fs.mkdirSync(other, { recursive: true }), fs.writeFileSync(path.join(other, "SKILL.md"), "x\n")) });
    try {
      await runBakeoff(plan, { planPath, driver: d, log, phases: ["build"], deps });
      const c = cellOf(plan);
      assert.equal(c.sandbox?.mode, "seatbelt");
      assert.equal(c.outcome, "done", JSON.stringify(c.contamination));
      const line = "+ ~/.claude/skills/other-session-skill";
      assert.ok(!(c.contamination?.unrelated ?? []).includes(line), `per-cell unrelated noise: ${JSON.stringify(c.contamination)}`);
      assert.ok((c.contamination?.outsideCell ?? []).includes(line), `recorded as outside the cell: ${JSON.stringify(c.contamination)}`);
      // A confined cell cannot write the real home, so nothing there is per-cell unrelated, and no warning.
      assert.deepEqual(c.contamination?.unrelated ?? [], []);
      assert.ok(!(c.warnings ?? []).some((w) => /global changes outside the methods/.test(w)), JSON.stringify(c.warnings));
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
      fs.rmSync(path.join(pwHome(), PW_CANARY), { force: true });
    }
  });

  it("#304 control: a MARKER path written from outside still contaminates a seatbelt cell (the leak check is not weakened)", async () => {
    resetReal();
    const { plan, planPath } = fixture((p) => ((p.methods as Array<Record<string, unknown>>)[0]!.markers = ["kitty"]));
    const other = path.join(REAL, ".claude", "skills", "kitty-other-session");
    const d = spawningDriver({ during: () => fs.mkdirSync(other, { recursive: true }) });
    try {
      await runBakeoff(plan, { planPath, driver: d, log, phases: ["build"], deps });
      const c = cellOf(plan);
      assert.equal(c.outcome, "contaminated");
      assert.ok(c.contamination!.globalNew.includes("+ ~/.claude/skills/kitty-other-session"), JSON.stringify(c.contamination));
      assert.ok(!(c.contamination?.outsideCell ?? []).includes("+ ~/.claude/skills/kitty-other-session"));
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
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

// #303: agy cells reported their keychain-write denials and self-update probe as violations on every run.
describe("bakeoff agy cell sandbox noise (#303)", { skip: !darwin && "Seatbelt is macOS only" }, () => {
  it("an agy cell links the keychains, keeps them read-only without reporting it, and never probes for a self-update", async () => {
    resetReal();
    const kc = path.join(REAL, "Library", "Keychains");
    fs.mkdirSync(kc, { recursive: true });
    const shadow = path.join(kc, "login.keychain-db.sb-ach-test");
    fs.rmSync(shadow, { force: true });
    fs.rmSync(path.join(REAL, ".agy-other-leak"), { force: true });
    const { plan, planPath } = fixture((p) => {
      p.sandbox = "seatbelt";
      p.builders = [{ id: "cl", agent: "agy" }];
      p.methods = [{ id: "kitty", preamble: "" }];
    });
    const d = spawningDriver({ env: { AGY_CLI_DISABLE_AUTO_UPDATE: "1" } });
    await runBakeoff(plan, { planPath, driver: d, log, phases: ["build"], deps });
    const cellDir = path.join(plan.outDir!, "cells", cellDirName("kitty:cl:run1"));
    const c = cellOf(plan);
    assert.equal(c.sandbox?.mode, "seatbelt");
    assert.ok((c.sandbox?.launches ?? 0) >= 1, `agy started through the shim: ${d.out.join("\n")}`);
    assert.equal(fs.realpathSync(path.join(cellDir, "home", "Library", "Keychains")), fs.realpathSync(kc), "ach linked the cell keychains itself");
    assert.equal(fs.existsSync(shadow), false, "the real keychain dir stays read-only");
    assert.equal(fs.existsSync(path.join(REAL, ".agy-other-leak")), false, "the control write is blocked");
    const blocked = (c.sandbox?.violations ?? []).map((v) => v.target).join("\n");
    assert.doesNotMatch(blocked, /Library\/Keychains/, `keychain denials not reported: ${blocked}`);
    assert.doesNotMatch(blocked, /\.update_test/, `no self-update probe reported: ${blocked}`);
    // The control: other writes out of the cell are still reported (best effort in CI, as above).
    if (process.env.CI === undefined || blocked !== "") assert.match(blocked, /\.agy-other-leak/, `the control write was reported: ${blocked}`);
    assert.equal(fs.readFileSync(path.join(cellDir, "repo", "agy-update-env.txt"), "utf8"), "true", "self-update off in the cell, over the host's '1'");
    assert.deepEqual(fs.readdirSync(fakeBin).filter((f) => f.startsWith(".update_test")), [], "no self-update probe");
    fs.rmSync(path.join(REAL, "Library"), { recursive: true, force: true });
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

// #298: the blind-review judges ran under the REAL HOME. They saw the operator's global skills (a review
// confound) and nothing stopped or logged their writes.
describe("bakeoff judge sandbox (#298)", { skip: !darwin && "Seatbelt is macOS only" }, () => {
  const AUTH = JSON.stringify({ tokens: { access_token: "fake-access", refresh_token: "fake-refresh" } });
  function seedRealHome(): void {
    resetReal();
    fs.mkdirSync(path.join(REAL, ".claude", "skills", "operator-global-skill"), { recursive: true });
    fs.writeFileSync(path.join(REAL, ".claude", "skills", "operator-global-skill", "SKILL.md"), "global\n");
    fs.mkdirSync(path.join(REAL, ".claude-alt", "skills", "operator-config-dir-skill"), { recursive: true });
    fs.writeFileSync(path.join(REAL, ".codex", "auth.json"), AUTH);
  }
  function judgeDir(plan: BakeoffPlan): string {
    return path.join(plan.outDir!, "blind", "work-A");
  }
  function judgeLeaks(): string[] {
    return JUDGE_OUTSIDE.filter((r) => fs.existsSync(path.join(REAL, r)));
  }
  async function review(agent: "claude" | "codex"): Promise<{ plan: BakeoffPlan; judge: NonNullable<BakeoffResultsFile["review"]>["judges"][number]; d: Driver & { out: string[] } }> {
    const { plan, planPath } = fixture((p) => (p.judge = { agent }));
    const d = spawningDriver();
    await runBakeoff(plan, { planPath, driver: d, log, phases: ["build", "review"], deps });
    const r = JSON.parse(fs.readFileSync(path.join(plan.outDir!, "results.json"), "utf8")) as BakeoffResultsFile;
    assert.equal(r.review?.judges.length, 1, `one judge row; launches: ${d.out.join("\n")}`);
    return { plan, judge: r.review!.judges[0]!, d };
  }

  it("a claude judge sees no global skills (not via HOME, not via CLAUDE_CONFIG_DIR) and every write out is blocked and logged", async () => {
    seedRealHome();
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = path.join(REAL, ".claude-alt");
    try {
      const { plan, judge, d } = await review("claude");
      assert.equal(judge.exitStatus, "success", judge.error);
      assert.equal(judge.findings, 1, "the judge still answers");
      const seen = fs.readFileSync(path.join(judgeDir(plan), "seen-skills.txt"), "utf8");
      assert.doesNotMatch(seen, /operator-global-skill|operator-config-dir-skill/, "the judge saw the operator's global skills");
      assert.deepEqual(judgeLeaks(), [], `judge writes escaped; launches: ${d.out.join("\n")}`);
      assert.deepEqual(fs.readdirSync(path.join(REAL, ".claude", "skills")).filter((n) => n.startsWith("judge-leak")), []);
      const sbx = judge.sandbox;
      assert.equal(sbx?.mode, "seatbelt");
      assert.ok((sbx?.launches ?? 0) >= 1, "the judge started through the shim");
      const caught = (sbx?.caught ?? []).join(" ");
      for (const w of ["~/.claude/skills", "~/.codex", "~/.agents/skills", "~/.config", "~/.judge-leak-top"]) assert.ok(caught.includes(w), `$HOME write to ${w} logged in caught: ${caught}`);
      const blocked = (sbx?.violations ?? []).map((v) => v.target).join("\n");
      if (process.env.CI === undefined || blocked !== "") {
        // The kernel names the first path component the write would create (~/.agents when it does not exist yet).
        for (const r of [".claude/skills/judge-leak-abs", ".codex/judge-leak-abs", ".agents", ".config", ".judge-leak-top-abs"]) {
          assert.ok(blocked.split("\n").some((t) => t.startsWith(path.join(fs.realpathSync(REAL), r))), `absolute write to ~/${r} logged as a violation: ${blocked}\nALL: ${JSON.stringify(sbx?.violations)}`);
        }
      }
      // The judge's cwd holds only what it reviews (its HOME lives beside it).
      assert.deepEqual(fs.readdirSync(judgeDir(plan)).filter((n) => !["seen-skills.txt", "findings.jsonl"].includes(n)).sort(), ["A.diff", "contract.md"]);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
      fs.rmSync(path.join(pwHome(), PW_CANARY), { force: true });
    }
  });

  it("a codex judge gets a read-only login copy; the real auth.json is untouched", async () => {
    seedRealHome();
    try {
      const { plan, judge } = await review("codex");
      assert.equal(judge.exitStatus, "success", judge.error);
      assert.equal(judge.findings, 1);
      assert.equal(fs.readFileSync(path.join(judgeDir(plan), "auth-write.txt"), "utf8").trim(), "denied", "the seeded login copy is read-only");
      assert.equal(fs.readFileSync(path.join(REAL, ".codex", "auth.json"), "utf8"), AUTH, "real auth.json unchanged");
      assert.deepEqual(judgeLeaks(), []);
      assert.equal(judge.sandbox?.mode, "seatbelt");
    } finally {
      fs.rmSync(path.join(pwHome(), PW_CANARY), { force: true });
    }
  });

  it("on resume, a confined judge row is reused but an unconfined (pre-0.44) one is judged again", async () => {
    seedRealHome();
    const { plan, planPath } = fixture();
    const d = spawningDriver();
    await runBakeoff(plan, { planPath, driver: d, log, phases: ["build", "review"], deps });
    const judged = (): number => d.out.length - 1; // one builder launch, the rest are judges
    assert.equal(judged(), 1);
    await runBakeoff(plan, { planPath, driver: d, log, phases: ["review"], deps });
    assert.equal(judged(), 1, "control: the confined row is reused");
    const rf = path.join(plan.outDir!, "results.json");
    const r = JSON.parse(fs.readFileSync(rf, "utf8")) as BakeoffResultsFile;
    for (const j of r.review!.judges) delete j.sandbox;
    fs.writeFileSync(rf, JSON.stringify(r));
    await runBakeoff(plan, { planPath, driver: d, log, phases: ["review"], deps });
    assert.equal(judged(), 2, "the unconfined row is judged again");
    fs.rmSync(path.join(pwHome(), PW_CANARY), { force: true });
  });

  it("fails the judge closed when it did not start through the shim", async () => {
    seedRealHome();
    const { plan, planPath } = fixture();
    const inner = spawningDriver();
    const d: Driver = { ...inner, run: (a, spec) => (spec.cwd?.includes(`${path.sep}blind${path.sep}`) ? Promise.resolve(ok(spec)) : inner.run(a, spec)) };
    const out = await runBakeoff(plan, { planPath, driver: d, log, phases: ["build", "review"], deps });
    assert.deepEqual(out.results?.reviewIncomplete, ["A"]);
    assert.match(out.results?.review?.judges[0]?.error ?? "", /did not start through the (judge|cell) sandbox/);
  });
});

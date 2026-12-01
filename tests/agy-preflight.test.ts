// agy preflight (#301). A fake `agy` on PATH stands in for the real binary,
// with the real one's observed behavior (agy 1.5.21): `--version` prints the
// version; `models` lists `<id>\t<label>` rows when the HOME can reach a login
// keychain, else prints "Please sign in ..." and exits 1. No prompt is ever
// sent: the fake logs its argv and the tests assert no `-p`/`--print`.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { agyPreflight, parseAgyModels, type AgyPreflightConfig, type AgyPreflightReceipt } from "../src/adapters/agy-preflight.ts";
import { runBakeoff, type EngineDeps } from "../src/bakeoff/engine.ts";
import { loadPlan } from "../src/bakeoff/plan.ts";
import type { BakeoffPlan } from "../src/bakeoff/types.ts";
import type { Driver } from "../src/core/driver.ts";
import { HarnessError, type RunResult, type RunSpec } from "../src/core/types.ts";

const CLI = new URL("../src/cli/ach.ts", import.meta.url).pathname;
const isDarwin = process.platform === "darwin";

let root: string;
let bin: string;
let argvLog: string;
let fakeKeychains: string;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ach-agy-preflight-"));
  bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  argvLog = path.join(root, "argv.log");
  // A stand-in for ~/Library/Keychains: a dir holding a login keychain.
  fakeKeychains = path.join(root, "keychains");
  fs.mkdirSync(fakeKeychains);
  fs.writeFileSync(path.join(fakeKeychains, "login.keychain-db"), "");
  fs.writeFileSync(
    path.join(bin, "agy"),
    `#!/bin/sh
echo "$*" >> "${argvLog}"
case "$1" in
  --version) echo "1.5.21"; exit 0 ;;
  models)
    echo "Fetching available models..."
    if [ -e "$HOME/Library/Keychains/login.keychain-db" ]; then
      printf 'gemini-4-neon-medium\\tGemini 4 Neon (Medium)\\ngemini-4-neon-high\\tGemini 4 Neon (High)\\n'
      exit 0
    fi
    echo "Error: Please sign in to view available models. Launch the CLI without arguments to sign in."
    exit 1 ;;
  *) echo "unexpected: $*" >&2; exit 9 ;;
esac
`,
    { mode: 0o755 },
  );
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function freshHome(): string {
  return fs.mkdtempSync(path.join(root, "home-"));
}
function signedInHome(): string {
  const h = freshHome();
  fs.mkdirSync(path.join(h, "Library"));
  fs.symlinkSync(fakeKeychains, path.join(h, "Library", "Keychains"));
  return h;
}
const envWithFake = (): NodeJS.ProcessEnv => ({ ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` });

function runCli(args: string[]): { code: number; stdout: string; stderr: string } {
  const isBun = (process.versions as { bun?: string }).bun !== undefined;
  const p = spawnSync(process.execPath, isBun ? [CLI, ...args] : ["--import", "tsx", CLI, ...args], { env: envWithFake(), encoding: "utf8" });
  return { code: p.status ?? -1, stdout: p.stdout ?? "", stderr: p.stderr ?? "" };
}

function noPromptSent(): void {
  const lines = fs.existsSync(argvLog) ? fs.readFileSync(argvLog, "utf8").split("\n") : [];
  for (const l of lines) assert.doesNotMatch(l, /(^|\s)(-p|--print|--prompt)(\s|$)/, `a prompt flag reached agy: ${l}`);
}

describe("ach preflight --agent agy (#301 acceptance)", () => {
  it("a fresh HOME fails auth (sign-in hint) and, on macOS, keychain; exit 1", () => {
    const r = runCli(["preflight", "--agent", "agy", "--home", freshHome(), "--json"]);
    assert.equal(r.code, 1, r.stderr);
    const out = JSON.parse(r.stdout) as { ok: boolean; checks: { name: string; status: string; detail: string; hint?: string }[] };
    assert.equal(out.ok, false);
    const by = Object.fromEntries(out.checks.map((c) => [c.name, c]));
    assert.equal(by.executable?.status, "verified");
    assert.equal(by.auth?.status, "failed");
    assert.match(by.auth!.detail, /Please sign in/);
    assert.match(by.auth!.hint ?? "", /sign in/);
    assert.equal(by.keychain?.status, isDarwin ? "failed" : "unproven");
    noPromptSent();
  });

  it("a signed-in HOME passes; exit 0", () => {
    const r = runCli(["preflight", "--agent", "agy", "--home", signedInHome(), "--model", "gemini-4-neon-medium"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /verified\s+auth/);
    assert.match(r.stdout, /verified\s+model/);
    assert.match(r.stdout, /ok\s+true/);
    noPromptSent();
  });

  it("a model agy does not list is unproven, not failed (agy accepts unlisted aliases)", () => {
    const r = runCli(["preflight", "--agent", "agy", "--home", signedInHome(), "--model", "gemini-4-neon", "--json"]);
    assert.equal(r.code, 0, r.stdout);
    const out = JSON.parse(r.stdout) as { checks: { name: string; status: string; detail: string }[] };
    const m = out.checks.find((c) => c.name === "model")!;
    assert.equal(m.status, "unproven");
    assert.match(m.detail, /not listed/);
  });

  it("an unknown agent is still a usage error that names agy", () => {
    const r = runCli(["preflight", "--agent", "nope"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /kiro\|kiro-ide\|agy/);
  });
});

describe("agyPreflight", () => {
  it("a missing binary fails executable and skips the rest", async () => {
    const r = await agyPreflight({ command: path.join(root, "no-such-agy"), home: freshHome(), model: "x" });
    assert.equal(r.ok, false);
    assert.deepEqual(
      r.checks.map((c) => [c.name, c.status]),
      [["executable", "failed"], ["keychain", "unproven"], ["auth", "unproven"], ["model", "unproven"]],
    );
  });

  it("keychain is unproven off macOS", async () => {
    const r = await agyPreflight({ env: envWithFake(), home: signedInHome(), platform: "linux" });
    assert.equal(r.ok, true);
    assert.equal(r.checks.find((c) => c.name === "keychain")?.status, "unproven");
    assert.deepEqual(r.receipt.models, ["gemini-4-neon-medium", "gemini-4-neon-high"]);
  });

  it("keychain fails on macOS when Library/Keychains holds no login keychain", async () => {
    const h = freshHome();
    fs.mkdirSync(path.join(h, "Library", "Keychains"), { recursive: true });
    const r = await agyPreflight({ env: envWithFake(), home: h, platform: "darwin" });
    const k = r.checks.find((c) => c.name === "keychain")!;
    assert.equal(k.status, "failed");
    assert.match(k.detail, /no login keychain/);
  });

  it("parseAgyModels skips the banner and keeps ids", () => {
    assert.deepEqual(parseAgyModels("Fetching available models...\na-1\tA 1\nclaude-opus-5-5-low\tClaude\n\n"), ["a-1", "claude-opus-5-5-low"]);
  });
});

describe("ach bakeoff runs the agy preflight before any cell (#301)", () => {
  const G = ["-c", "user.name=fixture", "-c", "user.email=fixture@localhost", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"];
  function plan(builders: { id: string; agent: string; model?: string }[], sandbox: string, judge = { agent: "claude" }): { planPath: string; plan: BakeoffPlan } {
    const dir = fs.mkdtempSync(path.join(root, "bk-"));
    const repo = path.join(dir, "src-repo");
    fs.mkdirSync(repo);
    const git = (...a: string[]): string => execFileSync("git", [...G, ...a], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q");
    fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
    git("add", "a.txt");
    git("commit", "-q", "-m", "base");
    fs.writeFileSync(path.join(dir, "contract.md"), "Build it.");
    const raw = {
      experiment: "exp",
      base: { repo: "src-repo", sha: git("rev-parse", "HEAD") },
      contract: { title: "T", promptFile: "contract.md", acceptanceCmd: "true" },
      methods: [{ id: "bare", preamble: "" }],
      builders,
      runs: 1,
      wallMinutes: 1,
      judge,
      sandbox,
    };
    const planPath = path.join(dir, "plan.json");
    fs.writeFileSync(planPath, JSON.stringify(raw));
    return { planPath, plan: loadPlan(planPath) };
  }
  const receipt = (ok: boolean, home = "/h"): AgyPreflightReceipt => ({
    ok,
    checks: [
      { name: "executable", status: "verified", detail: "1.5.21", ms: 0 },
      ok
        ? { name: "auth", status: "verified", detail: "listed 2 model(s)", ms: 0 }
        : { name: "auth", status: "failed", detail: "agy models exited 1: Error: Please sign in", hint: "run `agy` once and sign in", ms: 0 },
    ],
    unproven: [],
    receipt: { home },
  });
  function driver(): Driver & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      async run(agent: string, spec: RunSpec): Promise<RunResult> {
        calls.push(agent);
        return { runId: spec.runId ?? "r", sessionId: "s", events: [], tokens: [], totalCost: 0, durationMs: 1, exitStatus: "success", warnings: [] };
      },
      abort: () => false,
      installSignalAbort: () => () => {},
    };
  }
  const deps = (agyPreflight: EngineDeps["agyPreflight"]): EngineDeps => ({
    measure: () => ({ total: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, byModel: {}, subagents: 0, effortSeen: {}, effortOk: false, transcripts: [], visibleNames: [] }),
    renderPage: () => "",
    ...(agyPreflight !== undefined ? { agyPreflight } : {}),
  });

  it("a failed preflight stops the run before any cell starts, naming the failed check", async () => {
    const f = plan([{ id: "ag", agent: "agy", model: "gemini-4-neon-medium" }, { id: "cl", agent: "claude" }], "off");
    const d = driver();
    const seen: AgyPreflightConfig[] = [];
    await assert.rejects(
      runBakeoff(f.plan, { planPath: f.planPath, driver: d, log: () => {}, phases: ["build"], deps: deps(async (c) => (seen.push(c), receipt(false))) }),
      (e: unknown) => e instanceof HarnessError && /agy preflight failed/.test(e.message) && /Please sign in/.test(e.message),
    );
    assert.equal(d.calls.length, 0, "no builder was launched");
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.model, "gemini-4-neon-medium");
    assert.equal(seen[0]!.home, undefined, "sandbox off: the real HOME");
    assert.equal(fs.existsSync(path.join(f.plan.outDir!, "cells")), false);
  });

  it("a passing preflight lets the cells run", async () => {
    const f = plan([{ id: "ag", agent: "agy" }], "off");
    const d = driver();
    let n = 0;
    await runBakeoff(f.plan, { planPath: f.planPath, driver: d, log: () => {}, phases: ["build"], deps: deps(async () => (n++, receipt(true))) });
    assert.equal(n, 1);
    assert.deepEqual(d.calls, ["agy"]);
  });

  it("no agy builder or judge: no preflight", async () => {
    const f = plan([{ id: "cl", agent: "claude" }], "off");
    let n = 0;
    await runBakeoff(f.plan, { planPath: f.planPath, driver: driver(), log: () => {}, phases: ["build"], deps: deps(async () => (n++, receipt(true))) });
    assert.equal(n, 0);
  });

  it("an agy judge alone is preflighted before the review phase", async () => {
    const f = plan([{ id: "cl", agent: "claude" }], "off", { agent: "agy" });
    const d = driver();
    let n = 0;
    await assert.rejects(
      runBakeoff(f.plan, { planPath: f.planPath, driver: d, log: () => {}, phases: ["review"], deps: deps(async () => (n++, receipt(false))) }),
      /agy preflight failed for the agy judge/,
    );
    assert.equal(n, 1);
    assert.equal(d.calls.length, 0);
  });

  it("a confined run probes a HOME seeded like a cell's (keychain link on macOS), then removes it", async () => {
    const f = plan([{ id: "ag", agent: "agy" }], "home");
    // The suite runs in a throwaway HOME (scripts/test-sandbox.mjs): give it a keychains dir to link.
    if (isDarwin) fs.mkdirSync(path.join(os.homedir(), "Library", "Keychains"), { recursive: true });
    let probe: string | undefined;
    let linked = false;
    await assert.rejects(
      runBakeoff(f.plan, {
        planPath: f.planPath,
        driver: driver(),
        log: () => {},
        phases: ["build"],
        deps: deps(async (c) => {
          probe = c.home;
          linked = fs.existsSync(path.join(c.home!, "Library", "Keychains"));
          return receipt(false);
        }),
      }),
      /agy preflight failed/,
    );
    assert.ok(probe !== undefined && probe.endsWith("agy-preflight-home"), String(probe));
    if (isDarwin) assert.equal(linked, true, "the probe HOME links the login keychains like a cell HOME");
    assert.equal(fs.existsSync(probe), false, "probe HOME removed");
    if (isDarwin) assert.ok(fs.existsSync(path.join(os.homedir(), "Library", "Keychains")), "the real keychains dir is untouched");
  });
});

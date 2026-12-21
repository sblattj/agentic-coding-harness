// `ach workflow --prompt`: one prompt to several models with no script, and
// the saved settings behind it. Offline: the mock adapter, or fake hosts on PATH.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, it, type TestContext } from "node:test";
import { ClaudeCodeAdapter } from "../src/adapters/claude.ts";
import { GeminiAdapter } from "../src/adapters/gemini.ts";
import { checkPassed } from "../src/workflow/check.ts";
import { promptTooLong, sameModel, watchTurnEnd } from "../src/workflow/hosts.ts";
import { hostOutput, matchModels, parseAgyModels, parseCodexModels, resolveModelNames } from "../src/workflow/models.ts";
import type { WorkflowRun } from "../src/workflow/run.ts";
import { FakeChild, fakeSpawnFn, type FakeSpawnCall } from "./helpers/fake-child.ts";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../", import.meta.url));
const cli = join(repo, "src", "cli", "ach.ts");
const prefix = process.versions.bun ? [cli] : ["--import", import.meta.resolve("tsx"), cli];
const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const SOL = "codex:gpt-6.2-sol", OPUS = "claude:claude-opus-5-6", NEON = "agy:gemini-4-neon";
const PAIR = `${SOL},${OPUS}`;
// A one-pixel PNG.
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

async function setup(t: TestContext) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "ach-prompt-test-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const home = join(cwd, "home"), bin = join(cwd, "bin"), project = join(cwd, "project"), runs = join(cwd, "runs");
  for (const folder of [home, bin, project]) await mkdir(folder);
  const guard = join(repo, "tests", "support", "no-network.mjs");
  const env: Record<string, string> = {
    HOME: home, PATH: bin, AGENTIC_CODING_HARNESS_STATE_DIR: join(cwd, "state"),
    AGENTIC_CODING_HARNESS_WORKFLOW_MOCK: "true", AGENTIC_CODING_HARNESS_WORKFLOW_RUN_DIR: runs,
    NODE_OPTIONS: `--import=${pathToFileURL(guard).href}`, BUN_OPTIONS: `--preload=${guard}`,
  };
  async function ach(args: string[], more: Record<string, string> = {}) {
    try {
      const { stdout, stderr } = await exec(process.execPath, [...prefix, ...args], { cwd: project, env: { ...env, ...more }, timeout: 60_000 });
      return { stdout, stderr, code: 0 };
    } catch (error) {
      const result = error as { stdout: string; stderr: string; code: number };
      if (typeof result.code !== "number") throw error;
      return result;
    }
  }
  /** A prompt run that must have been recorded. */
  async function ask(args: string[], fixture?: unknown, more: Record<string, string> = {}) {
    const file = join(cwd, "fixture.json");
    if (fixture !== undefined) await writeFile(file, JSON.stringify(fixture));
    const done = await ach(["workflow", ...args, ...(fixture === undefined ? [] : ["--fixture", file])], more);
    const dir = /^Artifacts: (.+)$/m.exec(done.stdout)?.[1];
    assert.ok(dir, done.stderr || done.stdout);
    const run = JSON.parse(await readFile(join(dir, "run.json"), "utf8")) as WorkflowRun;
    return { ...done, dir, run, step: run.steps[0]!, html: await readFile(join(dir, "report.html"), "utf8") };
  }
  async function host(name: string, source: string) {
    await writeFile(join(bin, name), `#!${process.execPath}\n${source}`);
    await chmod(join(bin, name), 0o755);
  }
  const settings = async (...args: string[]) => {
    const { stdout, stderr, code } = await ach(["workflow", "--prompt", "x", "--dry-run", "--json", ...args]);
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout) as { models: { id: string; effort: string; wallMinutes: number; effortSource: string; wallMinutesSource: string }[]; modelsSource: string; settings: { key: string; value: unknown; source: string }[] };
  };
  return { cwd, home, bin, project, runs, env, ach, ask, host, settings };
}
const judged = { judge: { answer: "## Final answer\nBlue\n\n## Disagreements\nNone." } };

describe("one prompt, no script", () => {
  it("sends the file's exact bytes to the full panel and leaves a report", async (t) => {
    const f = await setup(t);
    const prompt = "- starts with a dash\n\tüñí $HOME `x`\n\n";
    await writeFile(join(f.project, "p.md"), prompt);
    const { run, step, dir, code, html } = await f.ask(["--prompt-file", "p.md"]);
    assert.equal(code, 0);
    assert.equal(Object.keys(step.members).length, 7);
    assert.equal(await readFile(join(dir, "step-1", "prompt.txt"), "utf8"), prompt);
    assert.equal(run.prompt!.sha256, sha256(prompt));
    for (const member of Object.values(step.members)) {
      assert.equal(member.state, "done");
      assert.equal(member.check!.passed, true);
      assert.equal(member.promptSha256, sha256(prompt));
    }
    assert.equal(step.judge!.state, "done");
    assert.ok(html.includes(sha256(prompt)));
    assert.doesNotMatch(html, /\$\d|usd|cost/i);
    assert.equal(JSON.stringify(run).includes("starts with a dash"), false);
  });

  it("asks only the chosen models, each with its own effort and limit", async (t) => {
    const f = await setup(t);
    const { run, stdout } = await f.ask(["--prompt", "Colour?", "--models", "6.2 sol@high,opus@5m", "--effort", "low", "--wall-minutes", "9"]);
    assert.deepEqual(run.panel.map(({ host, model, effort, wallMinutes }) => [host, model, effort, wallMinutes]),
      [["codex", "gpt-6.2-sol", "high", 9], ["claude", "claude-opus-5-6", "low", 5]]);
    assert.match(stdout, /6\.2 sol@high -> codex:gpt-6\.2-sol@high/);
  });

  it("refuses a prompt twice, a prompt with a script, an empty prompt and prompt-only options on a script", async (t) => {
    const f = await setup(t);
    await writeFile(join(f.project, "w.mjs"), "export default async () => {};");
    await writeFile(join(f.project, "p.md"), "hi");
    await writeFile(join(f.project, "bad.md"), Buffer.from([0x68, 0xff]));
    for (const [args, message] of [
      [["--prompt", "a", "--prompt-file", "p.md"], /not both/],
      [["w.mjs", "--prompt", "a"], /no script/],
      [["--smoke-deny", "--prompt", "a"], /no script/],
      [["--prompt", "  "], /empty/],
      [["--prompt-file", "gone.md"], /ENOENT/],
      [["--prompt-file", "bad.md"], /UTF-8/],
      [["w.mjs", "--files"], /Only a prompt run takes files/],
      [["--prompt", "a", "--files", "--no-files"], /not both/],
      [["--prompt", "a", "--attach", "gone.png"], /no file at/],
      [["--prompt", "a", "--models", "opus", "--model-set", "default"], /not both/],
    ] as const) {
      const { code, stderr } = await f.ach(["workflow", ...args]);
      assert.equal(code, 2, `${args.join(" ")}: ${stderr}`);
      assert.match(stderr, message);
    }
    assert.equal(existsSync(f.runs), false);
  });

  it("stops before any model when a name fits none or several, and lists the candidates", async (t) => {
    const f = await setup(t);
    const { code, stderr } = await f.ach(["workflow", "--prompt", "x", "--models", "gemini 4,opus 4,opus"]);
    assert.equal(code, 2);
    assert.match(stderr, /'gemini 4' matches 3 models.*agy:gemini-4-neon.*agy:gemini-4-carbon/);
    assert.match(stderr, /'opus 4' matches no model.*claude:claude-opus-5-6/);
    assert.equal(existsSync(f.runs), false);
  });

  it("skips a model that fails the first check and runs the rest", async (t) => {
    const f = await setup(t);
    const { step, code, html, stdout } = await f.ask(["--prompt", "x", "--models", `${PAIR},${NEON}`], {
      check: { [SOL]: { answer: "no idea" }, [OPUS]: { observed: "claude-haiku-5-5" } }, steps: { 1: { ...judged } },
    });
    assert.equal(code, 0);
    assert.equal(step.members[SOL]!.state, "skipped");
    assert.match(step.members[SOL]!.reason!, /First check failed: it did not send back the test code \(\d{5}\), it replied "no idea"/);
    assert.match(stdout, /codex:gpt-6\.2-sol: skipped \(\d+ ms\): First check failed/);
    assert.match(step.members[OPUS]!.reason!, /claude-haiku-5-5 answered instead of claude-opus-5-6/);
    assert.equal(step.members[NEON]!.state, "done");
    assert.match(html, /First check · 1 of 3 passed/);
    const none = await f.ask(["--prompt", "x", "--models", SOL], { check: { "*": { answer: "no" } } });
    assert.equal(none.code, 3);
    const off = await f.ask(["--prompt", "x", "--models", SOL, "--no-check"], { check: { "*": { answer: "no" } } });
    assert.equal(off.code, 0);
    assert.equal(off.step.members[SOL]!.check, undefined);
  });

  it("lets a picture check pass with one misread digit, and a text check only with none", () => {
    for (const [reply, picture, passed] of [
      ["62967", false, true], ["The digits are 6 2 9 6 7.", true, true], ["62867", true, true], ["62867", false, false],
      ["62857", true, false], ["6296", true, false], ["62967 or 62867", true, false], ["I cannot see it", true, false],
    ] as const) assert.equal(checkPassed(reply, "62967", picture), passed, `${reply}, picture ${picture}`);
  });

  it("shows a different model in the main answer without dropping it", async (t) => {
    const f = await setup(t);
    const { step, html } = await f.ask(["--prompt", "x", "--models", SOL], { steps: { 1: { [SOL]: { answer: "Blue", observed: "gpt-5" } } } });
    assert.equal(step.members[SOL]!.state, "done");
    assert.match(html, /gpt-5 \(mock\) · not the model asked for/);
  });

  it("ends with the answers when the judge is off", async (t) => {
    const f = await setup(t);
    const { step, code, dir, html } = await f.ask(["--prompt", "x", "--models", PAIR, "--judge", "off"]);
    assert.equal(code, 0);
    assert.equal(step.judge, undefined);
    assert.equal(existsSync(join(dir, "step-1", "judge.md")), false);
    assert.doesNotMatch(html, />Judge</);
  });
});

describe("files", () => {
  it("collects what each model made, names what it left out, and hands the copies to the judge", async (t) => {
    const f = await setup(t);
    await writeFile(join(f.project, "ref.png"), PIXEL);
    const { step, dir, run, html, code } = await f.ask(["--prompt", "Draw", "--files", "--attach", "ref.png", "--models", PAIR], {
      steps: { 1: { ...judged,
        [SOL]: { answer: "made it", files: { "out/a b#1.html": "<p>", "out/shot.png": "png", "node_modules/x.js": "x", ".git/config": "x" } },
        [OPUS]: { answer: "made none" },
      } },
    });
    assert.equal(code, 0);
    const { collected } = step.members[SOL]!;
    assert.deepEqual(collected!.files.map(({ path }) => path), ["out/a b#1.html", "out/shot.png"]);
    assert.deepEqual(collected!.skipped.map(({ path }) => path), [".git", "node_modules"]);
    assert.equal(await readFile(join(dir, "step-1", "files", "codex-gpt-6.2-sol", "out", "a b#1.html"), "utf8"), "<p>");
    assert.deepEqual(step.members[OPUS]!.collected!.files, []);
    assert.equal(run.prompt!.attachments[0]!.sha256, sha256(PIXEL));
    assert.equal(step.members[SOL]!.check!.picture, true);
    assert.match(html, /href="step-1\/files\/codex-gpt-6\.2-sol\/out\/a%20b%231\.html"/);
    assert.match(html, /<img [^>]*src="step-1\/files\/codex-gpt-6\.2-sol\/out\/shot\.png"/);
    assert.ok(!html.includes(tmpdir() + "/ach-prompt-"));
    assert.match(await readFile(join(dir, "step-1", "prompt.txt"), "utf8"), /^Draw\n\nAttached in the current folder: ref\.png$/);
    const judgePrompt = await readFile(join(dir, "step-1", "judge-prompt.txt"), "utf8");
    assert.match(judgePrompt, /files\/<member>\//);
    assert.match(judgePrompt, /out\/shot\.png/);
  });

  it("leaves out a file over 20 MB", async (t) => {
    const f = await setup(t);
    const limit = 20 * 1024 * 1024;
    const { step } = await f.ask(["--prompt", "Draw", "--files", "--models", SOL, "--judge", "off"], {
      steps: { 1: { [SOL]: { answer: "made it", files: { "big.bin": "x".repeat(limit + 1), "most.bin": "x".repeat(limit) } } } },
    });
    const { collected } = step.members[SOL]!;
    assert.deepEqual(collected!.files.map(({ path }) => path), ["most.bin"]);
    assert.deepEqual(collected!.skipped.map(({ path, reason }) => [path, /20 MB/.test(reason)]), [["big.bin", true]]);
  });

  it("skips a model that cannot read the test picture", async (t) => {
    const f = await setup(t);
    await writeFile(join(f.project, "ref.png"), PIXEL);
    const { step, code } = await f.ask(["--prompt", "x", "--attach", "ref.png", "--models", PAIR, "--judge", "off"], { check: { [SOL]: { answer: "I see no picture" } } });
    assert.equal(code, 0);
    assert.equal(step.members[SOL]!.state, "skipped");
    assert.match(step.members[SOL]!.reason!, /could not read the code in the test picture/);
    assert.equal(step.members[OPUS]!.state, "done");
  });
});

describe("saved settings", () => {
  const SUITE = `codex:gpt-6.3-astra@medium,codex:gpt-6.2-sol@medium,claude:claude-fable-5-2@medium,claude:claude-opus-5-5@medium,agy:gemini-4-neon@high,agy:gemini-4-carbon@medium`;

  it("makes, defaults, shows, checks and removes a six-model set with commands only", async (t) => {
    const f = await setup(t);
    const ok = async (...args: string[]) => { const r = await f.ach(["config", ...args]); assert.equal(r.code, 0, r.stderr); return r; };
    await ok("--user", "--set", "workflow.modelSets.frontier-research", SUITE);
    await ok("--user", "--set", "workflow.modelSet", "frontier-research");
    await ok("--check");
    const shown = JSON.parse((await ok("--show", "workflow", "--json")).stdout) as { values: Record<string, { value: unknown; source: string }> };
    assert.deepEqual(shown.values["workflow.modelSets.frontier-research"]!.value, SUITE.split(","));
    const userFile = join(f.home, ".config", "agentic-coding-harness", "config.json");
    assert.equal(shown.values["workflow.modelSet"]!.source, `file:${userFile}`);
    const plan = await f.settings();
    assert.deepEqual(plan.models.map(({ id, effort }) => `${id}@${effort}`), SUITE.split(","));
    assert.match(plan.modelsSource, /^set frontier-research/);
    const { run } = await f.ask(["--prompt", "x"]);
    assert.equal(run.panel.length, 6);
    assert.equal((await f.settings("--model-set", "default")).models.length, 7);

    const inUse = await f.ach(["config", "--user", "--unset", "workflow.modelSets.frontier-research"]);
    assert.equal(inUse.code, 2);
    assert.match(inUse.stderr, /still uses 'frontier-research'/);
    const elsewhere = await f.ach(["config", "--unset", "workflow.modelSet"]);
    assert.equal(elsewhere.code, 2);
    assert.match(elsewhere.stderr, /add --user/);
    await ok("--user", "--unset", "workflow.modelSet");
    await ok("--user", "--unset", "workflow.modelSets.frontier-research");
    assert.equal((JSON.parse(await readFile(userFile, "utf8")) as { workflow?: unknown }).workflow, undefined);
  });

  it("uses flag, then environment, then this folder, then the user file, then the built-in value", async (t) => {
    const f = await setup(t);
    for (const name of ["u", "p", "e", "f"]) await writeFile(join(f.project, name), name);
    const CASES: { key: string; values: [string, string, string, string]; flag: (value: string) => string[] }[] = [
      { key: "modelSet", values: ["su", "sp", "se", "sf"], flag: (v) => ["--model-set", v] },
      { key: "judge", values: ["claude:claude-opus-5-5@low@1m", "claude:claude-opus-5-5@medium@1m", "off", "claude:claude-opus-5-5@high@1m"], flag: (v) => ["--judge", v] },
      { key: "wallMinutes", values: ["1", "2", "3", "4"], flag: (v) => ["--wall-minutes", v] },
      { key: "effort", values: ["low", "medium", "high", "max"], flag: (v) => ["--effort", v] },
      { key: "runDir", values: ["/u", "/p", "/e", "/f"], flag: (v) => ["--run-dir", v] },
      { key: "files", values: ["true", "false", "true", "false"], flag: () => ["--no-files"] },
      { key: "attach", values: ["u", "p", "e", "f"].map((n) => join(f.project, n)) as [string, string, string, string], flag: (v) => ["--attach", v] },
      { key: "access", values: ["full", "workspace", "full", "workspace"], flag: (v) => ["--access", v] },
      { key: "check", values: ["false", "true", "false", "true"], flag: () => ["--check"] },
      { key: "apiKeys", values: ["true", "false", "true", "false"], flag: () => ["--no-api-keys"] },
    ];
    for (const name of ["su", "sp", "se", "sf"]) {
      assert.equal((await f.ach(["config", "--user", "--set", `workflow.modelSets.${name}`, SOL])).code, 0);
    }
    const env = { ...f.env };
    delete env.AGENTIC_CODING_HARNESS_WORKFLOW_RUN_DIR;
    for (const layer of [0, 1, 2, 3]) {
      const more: Record<string, string> = { AGENTIC_CODING_HARNESS_WORKFLOW_RUN_DIR: "" };
      const flags: string[] = [];
      for (const { key, values, flag } of CASES) {
        if (layer < 2) {
          const saved = await f.ach(["config", ...(layer === 0 ? ["--user"] : []), "--set", `workflow.${key}`, values[layer]!]);
          assert.equal(saved.code, 0, saved.stderr);
        }
        if (layer >= 2) more[`AGENTIC_CODING_HARNESS_WORKFLOW_${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`] = values[2];
        if (layer === 3) flags.push(...flag(values[3]));
      }
      const { stdout, stderr, code } = await f.ach(["workflow", "--prompt", "x", "--dry-run", "--json", ...flags], more);
      assert.equal(code, 0, stderr);
      const plan = JSON.parse(stdout) as { settings: { key: string; value: unknown; source: string }[] };
      const sources = [`file:${join(f.home, ".config/agentic-coding-harness/config.json")}`, `file:${join(f.project, ".ach/config.json")}`, "env:", "flag"];
      for (const { key, values } of CASES) {
        const row = plan.settings.find((setting) => setting.key === key)!;
        assert.equal(Array.isArray(row.value) ? row.value.join() : String(row.value), values[layer], `${key}, layer ${layer}`);
        assert.ok(row.source.startsWith(sources[layer]!), `${key}, layer ${layer}: ${row.source}`);
      }
    }
    assert.equal(existsSync(f.runs), false);
  });

  it("--models beats a saved set, and the dry run names where each effort and limit came from", async (t) => {
    const f = await setup(t);
    await f.ach(["config", "--set", "workflow.modelSets.one", `${SOL}@high`]);
    await f.ach(["config", "--set", "workflow.modelSet", "one"]);
    const set = await f.settings("--wall-minutes", "4");
    assert.deepEqual([set.models[0]!.effort, set.models[0]!.wallMinutes, set.models[0]!.wallMinutesSource], ["high", 4, "flag"]);
    assert.match(set.models[0]!.effortSource, /^set one/);
    const chosen = await f.settings("--models", OPUS);
    assert.deepEqual(chosen.models.map(({ id }) => id), [OPUS]);
    assert.deepEqual([chosen.modelsSource, chosen.models[0]!.effortSource], ["flag", "default"]);
    assert.equal(existsSync(f.runs), false);
  });

  it("takes panel, mock and fixture from the same layers", async (t) => {
    const f = await setup(t);
    const off = { AGENTIC_CODING_HARNESS_WORKFLOW_MOCK: "" };
    const user = `file:${join(f.home, ".config/agentic-coding-harness/config.json")}`, project = `file:${join(f.project, ".ach/config.json")}`;
    const plan = async (more: Record<string, string>, ...flags: string[]) => {
      const { stdout, stderr, code } = await f.ach(["workflow", "--prompt", "x", "--dry-run", "--json", ...flags], { ...off, ...more });
      assert.equal(code, 0, stderr);
      const { models, modelsSource, settings } = JSON.parse(stdout) as { models: { id: string }[]; modelsSource: string; settings: { key: string; value: unknown; source: string }[] };
      const row = (key: string) => { const { value, source } = settings.find((one) => one.key === key)!; return [value, source]; };
      return { panel: [models.map(({ id }) => id).join(), modelsSource], mock: row("mock"), fixture: row("fixture") };
    };
    const save = async (key: string, value: string, ...where: string[]) => {
      const { code, stderr } = await f.ach(["config", ...where, "--set", `workflow.${key}`, value], off);
      assert.equal(code, 0, stderr);
    };
    const a = join(f.cwd, "a.json"), b = join(f.cwd, "b.json"), c = join(f.cwd, "c.json"), d = join(f.cwd, "d.json");
    await save("panel", SOL, "--user");
    await save("mock", "true", "--user");
    await save("fixture", a, "--user");
    assert.deepEqual(await plan({}), { panel: [SOL, user], mock: [true, user], fixture: [a, user] });
    await save("panel", OPUS);
    await save("mock", "true");
    await save("fixture", b);
    assert.deepEqual(await plan({}), { panel: [OPUS, project], mock: [true, project], fixture: [b, project] });
    const name = "AGENTIC_CODING_HARNESS_WORKFLOW_";
    const env = { [`${name}PANEL`]: NEON, [`${name}MOCK`]: "true", [`${name}FIXTURE`]: c };
    assert.deepEqual(await plan(env), { panel: [NEON, `env:${name}PANEL`], mock: [true, `env:${name}MOCK`], fixture: [c, `env:${name}FIXTURE`] });
    assert.deepEqual(await plan(env, "--models", SOL, "--mock", "--fixture", d), { panel: [SOL, "flag"], mock: [true, "flag"], fixture: [d, "flag"] });
  });

  it("shows and saves a fixture without mock mode, and refuses only the run", async (t) => {
    const f = await setup(t);
    const off = { AGENTIC_CODING_HARNESS_WORKFLOW_MOCK: "" };
    const set = await f.ach(["config", "--set", "workflow.fixture", "answers.json"], off);
    assert.equal(set.code, 0, set.stderr);
    assert.equal((await f.ach(["config", "--show"], off)).code, 0);
    const run = await f.ach(["workflow", "--prompt", "x", "--models", SOL], off);
    assert.equal(run.code, 2);
    assert.match(run.stderr, /requires mock mode/);
    const check = await f.ach(["config", "--check"], off);
    assert.equal(check.code, 1);
    assert.match(check.stdout, /workflow\.fixture requires workflow\.mock/);
  });

  it("keeps the user file free of sets that only one folder has", async (t) => {
    const f = await setup(t);
    assert.equal((await f.ach(["config", "--set", "workflow.modelSets.here", SOL])).code, 0);
    const refused = await f.ach(["config", "--user", "--set", "workflow.modelSet", "here"]);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /no saved set is named 'here' in .*expected one of: default/);
    assert.equal(existsSync(join(f.home, ".config", "agentic-coding-harness", "config.json")), false);
    assert.equal((await f.ach(["config", "--set", "workflow.modelSet", "here"])).code, 0);
  });

  it("says which saved values are not used, and what a folder's file adds to a run", async (t) => {
    const f = await setup(t);
    const folder = join(f.project, ".ach");
    await mkdir(folder);
    await writeFile(join(f.project, "ref.png"), PIXEL);
    const file = join(folder, "config.json");
    const save = (workflow: object, rest: object = {}) => writeFile(file, JSON.stringify({ ...rest, workflow }));
    const dry = (...flags: string[]) => f.ach(["workflow", "--prompt", "x", "--dry-run", ...flags]);

    await save({ panel: [{ host: "codex", model: "gpt-6.2-sol" }], modelSet: "default", attach: ["../ref.png"], access: "full", apiKeys: true });
    const warned = await dry();
    assert.equal(warned.code, 0, warned.stderr);
    assert.match(warned.stderr, /workflow\.panel \(file:.*\) is not used, because workflow\.modelSet chooses 'default'/);
    assert.match(warned.stderr, /config\.json attaches .*ref\.png and gives every model full access and lets hosts see provider API keys/);
    assert.doesNotMatch((await dry("--models", SOL, "--access", "workspace", "--no-api-keys", "--attach", "ref.png")).stderr, /warning/);

    await writeFile(join(f.project, "w.mjs"), "export default async () => {};");
    assert.doesNotMatch((await f.ach(["workflow", "w.mjs"])).stderr, /attaches|full access|API keys/);
    const { run } = await f.ask(["--prompt", "x", "--models", SOL]);
    assert.match(run.warnings!.join(), /attaches .*ref\.png/);

    await save({ modelSet: "gone" }, { stateDir: "state" });
    const other = await f.ach(["config", "--set", "workflow.effort", "low"]);
    assert.equal(other.code, 0, other.stderr);
    assert.match(other.stderr, /still stop here: .*'gone'/);
    assert.equal((JSON.parse(await readFile(file, "utf8")) as { workflow: { effort: string } }).workflow.effort, "low");
    const chosen = await f.ach(["workflow", "--prompt", "x", "--dry-run", "--json", "--models", SOL], { AGENTIC_CODING_HARNESS_STATE_DIR: "", AGENTIC_CODING_HARNESS_WORKFLOW_RUN_DIR: "" });
    assert.equal(chosen.code, 0, chosen.stderr);
    const runDir = (JSON.parse(chosen.stdout) as { settings: { key: string; value: unknown; source: string }[] }).settings.find(({ key }) => key === "runDir")!;
    assert.deepEqual([runDir.value, runDir.source], [join(folder, "state", "workflows"), `file:${file} (stateDir)`]);
    assert.equal((await dry()).code, 2);
    const user = await f.ach(["config", "--user", "--set", "workflow.modelSets.ok", SOL]);
    assert.equal(user.code, 0, user.stderr);

    await save({ foo: 1, bar: 2 });
    for (const key of ["foo", "bar"]) {
      const { code, stderr } = await f.ach(["config", "--unset", `workflow.${key}`]);
      assert.equal(code, 0, stderr);
    }
    assert.equal((await dry()).code, 0);
  });

  it("refuses a bad value with the choices and leaves the file as it was", async (t) => {
    const f = await setup(t);
    const file = join(f.project, ".ach", "config.json");
    assert.equal((await f.ach(["config", "--set", "workflow.effort", "low"])).code, 0);
    const before = await readFile(file, "utf8");
    for (const [key, value, message] of [
      ["effort", "huge", /low, medium, high/], ["access", "root", /workspace, full/], ["files", "yes", /true, false/],
      ["wallMinutes", "0", /above 0/], ["modelSet", "gone", /expected one of: default/], ["modelSets.default", SOL, /built-in panel/],
      ["modelSets.a.b", SOL, /one named set/], ["panel", "nothing-like-it", /matches no model/], ["judge", "bing:x", /codex, claude, agy/],
      ["panel", `${SOL},${SOL}`, /listed twice/], ["colour", "red", /expected one of: panel/],
    ] as const) {
      const { code, stderr } = await f.ach(["config", "--set", `workflow.${key}`, value]);
      assert.equal(code, 2, `${key}=${value}: ${stderr}`);
      assert.match(stderr, message);
    }
    assert.equal(await readFile(file, "utf8"), before);
    const env = await f.ach(["workflow", "--prompt", "x", "--dry-run"], { AGENTIC_CODING_HARNESS_WORKFLOW_EFFORT: "huge" });
    assert.equal(env.code, 2);
    assert.match(env.stderr, /AGENTIC_CODING_HARNESS_WORKFLOW_EFFORT: expects one of/);
  });

  it("saves a relative path so it means the same file from anywhere", async (t) => {
    const f = await setup(t);
    await writeFile(join(f.project, "ref.png"), PIXEL);
    await f.ach(["config", "--user", "--set", "workflow.attach", "ref.png"]);
    await f.ach(["config", "--set", "workflow.runDir", "out"]);
    assert.equal((JSON.parse(await readFile(join(f.project, ".ach", "config.json"), "utf8")) as { workflow: { runDir: string } }).workflow.runDir, "../out");
    const plan = await f.settings();
    assert.deepEqual(plan.settings.find(({ key }) => key === "attach")!.value, [join(f.project, "ref.png")]);
  });

  it("--check finds a broken file, a set that is gone and a missing attachment", async (t) => {
    const f = await setup(t);
    const file = join(f.project, ".ach", "config.json");
    await mkdir(join(f.project, ".ach"));
    for (const [body, message] of [
      ["{", /not valid JSON/], ['{"workflow":{"effort":"huge"}}', /workflow\.effort/],
      ['{"workflow":{"modelSet":"gone"}}', /No model set is named 'gone'/], ['{"workflow":{"attach":["gone.png"]}}', /no file at/],
    ] as const) {
      await writeFile(file, body);
      const { code, stdout } = await f.ach(["config", "--check"]);
      assert.equal(code, 1, body);
      assert.match(stdout, message);
    }
    await writeFile(file, "{}");
    assert.equal((await f.ach(["config", "--check"])).code, 0);
  });
});

describe("model names", () => {
  const codex = parseCodexModels(`WARN x\n${JSON.stringify({ models: [
    { slug: "gpt-6.3-sol", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] }, { slug: "gpt-6.2-sol" }, { slug: "secret-sol", visibility: "hide" },
  ] })}`);
  const agy = parseAgyModels("gemini-4-neon-high\tNeon\ngemini-4-neon-low\tNeon\nclaude-opus-5-5-high\tOpus\n");
  const claude = [{ host: "claude" as const, id: "claude-opus-5-6" }, { host: "claude" as const, id: "claude-opus-5-5", older: true }];
  const find = (name: string) => matchModels(name, [...codex, ...agy, ...claude]).map(({ host, id }) => `${host}:${id}`);

  it("reads both host lists", () => {
    assert.deepEqual(codex[0]!.efforts, ["low", "high"]);
    assert.deepEqual(agy.map(({ id, efforts }) => [id, efforts]), [["gemini-4-neon", ["high", "low"]], ["claude-opus-5-5", ["high"]]]);
  });
  it("finds one model or says which ones a name could mean", () => {
    assert.deepEqual(find("6.2 sol"), [SOL]);
    assert.deepEqual(find("Opus"), [OPUS]);
    assert.deepEqual(find("opus 5.5"), ["claude:claude-opus-5-5"]);
    assert.deepEqual(find("claude-opus-5-5"), ["claude:claude-opus-5-5"]);
    assert.deepEqual(find("sol"), ["codex:gpt-6.3-sol", "codex:gpt-6.2-sol"]);
    assert.deepEqual(find("secret-sol"), ["codex:secret-sol"]);
    assert.deepEqual(find("opus 5"), []);
  });
  it("takes the latest Claude model for a name without a version, also when an older one is saved", async () => {
    const saved = [{ host: "claude" as const, model: "claude-opus-5-5" }];
    for (const [name, id] of [["opus", "claude-opus-5-6"], ["claude:sonnet", "claude-sonnet-5-6"], ["opus 5.5", "claude-opus-5-5"], ["sonnet 5.5", "claude-sonnet-5-5"]] as const) {
      const [found] = await resolveModelNames([name], "--models", saved, true);
      assert.equal(found!.member.model, id, name);
    }
  });
  it("accepts a dated id for the model asked for, and no other model", () => {
    assert.equal(sameModel("claude", "claude-opus-5-5", "claude-opus-5-5-20261101"), true);
    assert.equal(sameModel("agy", "gemini-4-neon", "gemini-4-neon-high"), true);
    assert.equal(sameModel("codex", "gpt-6.2-sol", "gpt-6.2-sol-mini"), false);
    assert.equal(sameModel("agy", "gemini-4-neon-high", "gemini-4-neon-low"), false);
    assert.equal(sameModel("codex", "gpt-6.2-codex", "gpt-6.2-codex-high"), false);
  });
  it("still finds the known models when a host gives no list", async (t) => {
    const f = await setup(t);
    const live = { AGENTIC_CODING_HARNESS_WORKFLOW_MOCK: "" };
    assert.equal((await f.ach(["config", "--set", "workflow.modelSets.mine", "codex:gpt-6.9-nova"])).code, 0);
    for (const name of ["6.2 sol", "nova"]) {
      const { code, stdout, stderr } = await f.ach(["workflow", "--prompt", "x", "--dry-run", "--models", name], live);
      assert.equal(code, 0, stderr);
      assert.match(stdout, name === "nova" ? /codex:gpt-6\.9-nova/ : /codex:gpt-6\.2-sol/);
    }
    const unknown = await f.ach(["workflow", "--prompt", "x", "--dry-run", "--models", "zeta"], live);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /codex debug models` gave no list: the CLI is not installed/);
  });
  it("leaves no child of a host behind when its list takes too long", { skip: process.platform === "win32" }, async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "ach-list-test-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const note = join(cwd, "pid"), before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    // The host starts a child that keeps its output open, like a wrapper script does.
    const script = `printf 'half'; sleep 60 & printf '%s' "$!" > '${note}'; wait`;
    await assert.rejects(hostOutput("/bin/sh", ["-c", script], 1500), /no answer in 1\.5 s/);
    const pid = Number(await readFile(note, "utf8"));
    assert.ok(pid > 0);
    const gone = () => { try { process.kill(pid, 0); return false; } catch { return true; } };
    for (let i = 0; i < 50 && !gone(); i++) await new Promise((done) => setTimeout(done, 100));
    assert.ok(gone(), `process ${pid} is still there`);

    assert.equal(await hostOutput("/bin/sh", ["-c", "printf 'caf\\303\\251'"], 5000), "caf\u00e9");
    await assert.rejects(hostOutput("/bin/sh", ["-c", "exit 3"], 5000), /exited with 3/);
    assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], before);
  });
});

describe("a prompt that starts with a dash", () => {
  const argv = async (Adapter: typeof ClaudeCodeAdapter | typeof GeminiAdapter, prompt: string): Promise<string[]> => {
    const child = new FakeChild();
    const calls: FakeSpawnCall[] = [];
    const launched = new Adapter({ spawnFn: fakeSpawnFn(child, calls) as never }).launch({ prompt, env: { HOME: tmpdir() } });
    child.close(0);
    await (await launched).wait();
    return calls[0]!.args;
  };
  it("reaches claude and gemini as text", async () => {
    assert.deepEqual((await argv(ClaudeCodeAdapter, "- a list")).slice(-2), ["--", "- a list"]);
    assert.ok((await argv(GeminiAdapter, "- a list")).includes("--prompt=- a list"));
  });
  it("leaves every other prompt where it was", async () => {
    for (const Adapter of [ClaudeCodeAdapter, GeminiAdapter]) {
      const args = await argv(Adapter, "a list");
      assert.equal(args[args.indexOf("-p") + 1], "a list");
      assert.equal(args.includes("--"), false);
    }
  });
});

describe("real host processes", () => {
  // Prints what it was started with, then a claude stream.
  const CLAUDE = `const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.ACH_TEST_LOG, JSON.stringify({ args, cwd: process.cwd(), files: fs.readdirSync("."), keys: Object.keys(process.env).filter((k) => /API_KEY|AUTH_TOKEN|USE_BEDROCK/.test(k)) }) + "\\n");
const say = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
const prompt = args.at(-2) === "--" ? args.at(-1) : args[args.indexOf("-p") + 1];
const model = args[args.indexOf("--model") + 1];
const judging = prompt.startsWith("Synthesize");
const read = judging && fs.existsSync("ach-judge-input.md") ? fs.readFileSync("ach-judge-input.md", "utf8") : "";
const answer = judging && process.env.ACH_TEST_LONG ? "judge read " + read.length + " " + read.includes("Original prompt (verbatim):")
  : "y".repeat(Number(process.env.ACH_TEST_LONG || 0)) || (/\\b[2-9]{5}\\b/.exec(prompt) || ["Blue"])[0];
say({ type: "system", subtype: "init", session_id: "s1", model, tools: [] });
say({ type: "assistant", session_id: "s1", message: { id: "m1", role: "assistant", model, content: [{ type: "text", text: answer }], usage: { input_tokens: 3, output_tokens: 2 } } });
const folder = process.cwd();
if (process.env.ACH_TEST_BREAK && model === "claude-opus-5-6") {
  if (process.env.ACH_TEST_BREAK === "readonly") {
    fs.mkdirSync("mod");
    fs.writeFileSync("mod/a.txt", "x");
    fs.chmodSync("mod", 0o555);
  } else {
    process.chdir("/");
    fs.rmdirSync(folder);
    if (process.env.ACH_TEST_BREAK !== "gone") fs.symlinkSync(process.env.ACH_TEST_BREAK, folder);
  }
}
if (process.env.ACH_TEST_HANG) setInterval(() => {}, 1000);
if (process.env.ACH_TEST_HANG !== "message") say({ type: "result", subtype: "success", is_error: false, session_id: "s1", result: answer, num_turns: 1, duration_ms: 1, usage: { input_tokens: 3, output_tokens: 2 }, modelUsage: { [model]: { inputTokens: 3, outputTokens: 2 } } });
`;

  it("starts each request in an empty folder of its own, without provider keys unless asked", async (t) => {
    const f = await setup(t);
    await f.host("claude", CLAUDE);
    await writeFile(join(f.project, "ref.png"), PIXEL);
    const log = join(f.cwd, "log");
    const more = { AGENTIC_CODING_HARNESS_WORKFLOW_MOCK: "false", ACH_TEST_LOG: log, ANTHROPIC_API_KEY: "test", OPENAI_API_KEY: "test", OPENROUTER_API_KEY: "test", CLAUDE_CODE_USE_BEDROCK: "1" };
    const args = ["--prompt", "- a list", "--models", OPUS, "--judge", "off", "--files", "--attach", "ref.png"];
    const { step } = await f.ask([...args, "--no-check"], undefined, more);
    assert.equal(step.members[OPUS]!.state, "done", step.members[OPUS]!.reason);
    assert.deepEqual(step.members[OPUS]!.observed!.models, ["claude-opus-5-6"]);
    const calls = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; cwd: string; files: string[]; keys: string[] });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.files, ["ref.png"]);
    assert.deepEqual(calls[0]!.keys, []);
    assert.ok(!calls[0]!.cwd.startsWith(f.cwd));
    assert.equal(existsSync(calls[0]!.cwd), false);
    assert.equal(calls[0]!.args.at(-1), "- a list\n\nAttached in the current folder: ref.png");
    assert.equal(calls[0]!.args[calls[0]!.args.indexOf("--permission-mode") + 1], "acceptEdits");

    await rm(log);
    await f.ask(["--prompt", "x", "--models", OPUS, "--judge", "off", "--api-keys"], undefined, more);
    const withKeys = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { keys: string[]; files: string[] });
    assert.equal(withKeys.length, 2);
    assert.deepEqual(withKeys[1]!.keys.sort(), ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]);
  });

  it("counts an answer whose host then sat idle, but not one that only said something", async (t) => {
    const f = await setup(t);
    await f.host("claude", CLAUDE);
    const more = { AGENTIC_CODING_HARNESS_WORKFLOW_MOCK: "false", ACH_TEST_LOG: join(f.cwd, "log"), ACH_TEST_HANG: "1" };
    const args = ["--prompt", "x", "--models", `${OPUS}@0.1m`, "--judge", "off", "--no-check"];
    const [idle, busy, empty] = await Promise.all([
      f.ask(args, undefined, more), f.ask(args, undefined, { ...more, ACH_TEST_HANG: "message" }), f.ask([...args, "--files"], undefined, more),
    ]);
    assert.equal(idle.step.members[OPUS]!.state, "finished-then-idled");
    assert.equal(idle.code, 0);
    assert.equal(busy.step.members[OPUS]!.state, "timeout");
    assert.equal(busy.code, 3);
    assert.equal(empty.step.members[OPUS]!.state, "timeout");
  });

  it("knows the end of a turn from each host's own record", () => {
    const said = (...records: unknown[]) => {
      const turn = watchTurnEnd();
      const text = records.map((record) => JSON.stringify(record)).join("\n");
      for (let at = 0; at < text.length; at += 7) turn.feed(text.slice(at, at + 7));
      return turn.ended();
    };
    const message = { type: "item.completed", item: { type: "agent_message", text: "I will look first." } };
    assert.equal(said(message), false);
    assert.equal(said(message, { type: "turn.completed", usage: {} }), true);
    assert.equal(said({ type: "turn.completed" }, { type: "item.started" }), false);
    assert.equal(said({ duration_api_ms: 1, type: "result", is_error: false }, { type: "system" }), true);
    assert.equal(said({ type: "result", is_error: true }), false);
    assert.equal(said({ event: "result", result: { status: "SUCCESS", response: "Blue" } }), true);
    assert.equal(said({ event: "result", result: { status: "ERROR" } }), false);
  });

  it("keeps every answer when one model breaks its own folder", async (t) => {
    const f = await setup(t);
    await f.host("claude", CLAUDE);
    const FABLE = "claude:claude-fable-5-2", outside = join(f.cwd, "outside"), log = join(f.cwd, "log");
    await mkdir(outside);
    await writeFile(join(outside, "private.txt"), "private");
    for (const broken of ["readonly", "gone", outside]) {
      const { step, code, dir } = await f.ask(["--prompt", "x", "--models", `${OPUS},${FABLE}`, "--judge", "off", "--no-check"], undefined,
        { AGENTIC_CODING_HARNESS_WORKFLOW_MOCK: "false", ACH_TEST_LOG: log, ACH_TEST_BREAK: broken });
      assert.equal(code, 0, broken);
      for (const id of [OPUS, FABLE]) assert.equal(step.members[id]!.state, "done", `${broken}: ${step.members[id]!.reason}`);
      const { collected } = step.members[OPUS]!;
      if (broken === "readonly") assert.deepEqual(collected!.files.map(({ path }) => path), ["mod/a.txt"]);
      else assert.deepEqual([collected!.files, collected!.skipped[0]!.reason], [[], "the model removed or replaced its folder"]);
      assert.equal((await readdir(dir, { recursive: true })).some((path) => path.endsWith("private.txt")), false);
    }
    assert.equal(await readFile(join(outside, "private.txt"), "utf8"), "private");
    for (const line of (await readFile(log, "utf8")).trim().split("\n")) {
      assert.equal(existsSync((JSON.parse(line) as { cwd: string }).cwd), false);
    }
  });

  it("hands the judge answers that are too long for an argument in a file", async (t) => {
    const f = await setup(t);
    await f.host("claude", CLAUDE);
    const { step, code, dir } = await f.ask(["--prompt", "x", "--models", `${OPUS},claude:claude-fable-5-2`, "--judge", OPUS, "--no-check"], undefined,
      { AGENTIC_CODING_HARNESS_WORKFLOW_MOCK: "false", ACH_TEST_LOG: join(f.cwd, "log"), ACH_TEST_LONG: "600000" });
    assert.equal(code, 0, step.judge!.reason);
    const full = await readFile(join(dir, "step-1", "judge-prompt.txt"), "utf8");
    assert.match(await readFile(join(dir, "step-1", "judge.md"), "utf8"), new RegExp(`^judge read ${full.length} true`));
  });

  it("refuses a prompt that no host could be started with", async (t) => {
    const f = await setup(t);
    await writeFile(join(f.project, "long.md"), "x".repeat(2 * 1024 * 1024));
    const { code, stderr } = await f.ach(["workflow", "--prompt-file", "long.md"], { AGENTIC_CODING_HARNESS_WORKFLOW_MOCK: "" });
    assert.equal(code, 2);
    assert.match(stderr, /The prompt is 2097152 bytes .* attach it/);
    assert.equal(existsSync(f.runs), false);
    assert.equal(promptTooLong("x".repeat(131_000), {}, "linux"), undefined);
    assert.match(promptTooLong("x".repeat(131_073), {}, "linux")!, /at most 131000/);
    assert.equal(promptTooLong("x".repeat(900_000), {}, "darwin"), undefined);
    assert.match(promptTooLong("x".repeat(950_000), {}, "darwin")!, /950000 bytes/);
    assert.match(promptTooLong("x".repeat(900_000), { BIG: "x".repeat(200_000) }, "darwin")!, /900000 bytes/);
  });

  it("codex starts outside git with the picture, and its child sessions are in the total", async (t) => {
    const f = await setup(t);
    const day = join(f.home, ".codex", "sessions", "2026", "09", "01");
    await mkdir(day, { recursive: true });
    await f.host("codex", `const fs = require("fs");
fs.writeFileSync(process.env.ACH_TEST_LOG, JSON.stringify(process.argv.slice(2)));
const usage = { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0, total_tokens: 15 };
const line = (timestamp, type, payload) => JSON.stringify({ timestamp, type, payload }) + "\\n";
const at = "2026-09-01T10:00:00.000Z";
const session = (id, extra) => line(at, "session_meta", { id, cwd: process.cwd(), ...extra }) + line(at, "turn_context", { model: "gpt-6.2-sol", effort: "low" })
  + line(at, "event_msg", { type: "token_count", info: { total_token_usage: usage, last_token_usage: usage } });
const root = "11111111-1111-4111-8111-111111111111", child = "22222222-2222-4222-8222-222222222222";
const save = (id, text) => fs.writeFileSync(process.env.ACH_TEST_DAY + "/rollout-2026-09-01T10-00-00-" + id + ".jsonl", text);
save(root, session(root, {}) + (process.env.ACH_TEST_CHILD ? line(at, "event_msg", { type: "item_completed", item: { type: "SubAgentActivity", agent_thread_id: child, agent_path: "/root/a", kind: "started" } }) : ""));
if (process.env.ACH_TEST_CHILD) save(child, session(child, { parent_thread_id: root, source: { subagent: { thread_spawn: { parent_thread_id: root, depth: 1 } } } }));
for (const event of [{ type: "thread.started", thread_id: root }, { type: "turn.started" }, { type: "item.completed", item: { id: "i", type: "agent_message", text: "Blue" } }, { type: "turn.completed", usage }]) console.log(JSON.stringify(event));
`);
    const log = join(f.cwd, "argv.json");
    await writeFile(join(f.project, "ref.png"), PIXEL);
    const more = { AGENTIC_CODING_HARNESS_WORKFLOW_MOCK: "false", ACH_TEST_LOG: log, ACH_TEST_DAY: day };
    const args = ["--prompt", "x", "--models", `${SOL}@low`, "--judge", "off", "--no-check", "--files", "--attach", "ref.png"];
    const alone = await f.ask(args, undefined, more);
    assert.equal(alone.step.members[SOL]!.state, "done", alone.step.members[SOL]!.reason);
    assert.deepEqual([alone.step.members[SOL]!.tokens.input, alone.step.members[SOL]!.tokens.output], [10, 5]);
    assert.deepEqual(alone.step.members[SOL]!.observed, { models: ["gpt-6.2-sol"], source: "host record", efforts: ["low"] });
    const argv = JSON.parse(await readFile(log, "utf8")) as string[];
    assert.ok(argv.includes("--skip-git-repo-check"));
    assert.equal(argv[argv.indexOf("--sandbox") + 1], "workspace-write");
    assert.match(argv[argv.indexOf("-i") + 1]!, /\/ref\.png$/);
    const withChild = await f.ask(args, undefined, { ...more, ACH_TEST_CHILD: "1" });
    assert.deepEqual([withChild.step.members[SOL]!.tokens.input, withChild.step.members[SOL]!.tokens.output], [20, 10]);
  });
});

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { it, type TestContext } from "node:test";
import type { Tally } from "../src/workflow/answers.ts";
import { codexMcpOverrides, planDeny, PROBE_TOOL } from "../src/workflow/deny.ts";
import { answerFile, memberId, type Member } from "../src/workflow/config.ts";
import type { WorkflowRun } from "../src/workflow/run.ts";
import { AGY_AUTH_FILES, AgyNotSignedIn, linkAgyAuth } from "../src/workflow/hosts.ts";
import { claudeSandboxArgs } from "../src/adapters/claude.ts";
import { copilotSandboxArgs } from "../src/adapters/copilot.ts";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../", import.meta.url));
const cli = join(repo, "src", "cli", "ach.ts");
const prefix = process.versions.bun ? [cli] : ["--import", import.meta.resolve("tsx"), cli];
const models: Member[] = [
  { host: "codex", model: "gpt-6.2-astra" }, { host: "codex", model: "gpt-6.2-sol" },
  { host: "claude", model: "claude-opus-5-5" }, { host: "claude", model: "claude-fable-5-2" },
  { host: "agy", model: "gemini-4-neon" }, { host: "agy", model: "gemini-4-carbon" },
  { host: "agy", model: "gemini-4-hydrogen" },
];
const [astra, sol, opus, fable, neon, carbon, hydrogen] = models.map(memberId) as [string, string, string, string, string, string, string];

async function json<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8")) as T;
}

async function setup(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "ach-workflow-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const home = join(cwd, "fake-home");
  const path = join(cwd, "empty-path");
  await mkdir(home);
  await mkdir(path);
  const guard = join(repo, "tests", "support", "no-network.mjs");
  const env = {
    HOME: home, PATH: path, AGENTIC_CODING_HARNESS_STATE_DIR: join(cwd, "state"),
    NODE_OPTIONS: `--import=${pathToFileURL(guard).href}`,
    BUN_OPTIONS: `--preload=${guard}`,
  };
  const runRoot = join(cwd, "runs");
  const script = join(cwd, "workflow.mts");
  const fixture = join(cwd, "fixture.json");
  const config = join(cwd, "config.json");

  async function runCli(...args: string[]) {
    try {
      const result = await exec(process.execPath, [...prefix, ...args], { cwd, env, timeout: 20_000 });
      return { ...result, code: 0 };
    } catch (error) {
      const result = error as { stdout: string; stderr: string; code: number };
      if (typeof result.code !== "number") throw error;
      return result;
    }
  }
  async function start(flags: string[] = [], scriptPath = script) {
    const spawned = await runCli("workflow", scriptPath, "--mock", "--fixture", fixture, "--run-dir", runRoot, ...flags);
    const id = /^Run ID: (.+)$/m.exec(spawned.stdout)?.[1];
    assert.ok(id, spawned.stderr || spawned.stdout);
    const dir = join(runRoot, id);
    return { ...spawned, id, dir, snap: await json<WorkflowRun>(join(dir, "run.json")) };
  }
  async function setFixture(value: unknown) { await writeFile(fixture, JSON.stringify(value)); }
  return { cwd, env, runRoot, script, fixture, config, runCli, start, setFixture };
}

const simpleScript = 'export default async ({ agent }) => { await agent("Vote yes or no", { schema: { vote: ["yes", "no"] } }); };';
const good = { "*": { answer: "yes" }, judge: { answer: "## Final answer\nYes\n\n## Disagreements\nNone." } };

it("workflow CLI documents flags and rejects missing or syntactically invalid scripts before creating the run root", async (t) => {
  const f = await setup(t);
  const help = await f.runCli("workflow", "--help");
  assert.equal(help.code, 0);
  for (const flag of ["config", "background", "run-dir", "effort", "wall-minutes", "mock", "fixture", "smoke-deny", "smoke-tool", "strict-deny", "json", "help"]) {
    assert.match(help.stdout, new RegExp("--" + flag + "\\b"));
  }
  for (const code of ["0", "1", "2", "3", "4", "5", "130"]) assert.match(help.stdout, new RegExp("\\b" + code + " "));
  const orphanTool = await f.runCli("workflow", "--smoke-tool", "Bash", "--mock", "--run-dir", f.runRoot);
  assert.equal(orphanTool.code, 2);
  const missing = await f.runCli("workflow", f.script, "--mock", "--run-dir", f.runRoot);
  assert.notEqual(missing.code, 0);
  assert.ok(missing.stderr.includes(f.script));
  assert.match(missing.stderr, /ENOENT|cannot.*read/i);
  await writeFile(f.script, "export default async ({ agent }) => { await agent( };");
  const bad = await f.runCli("workflow", f.script, "--mock", "--run-dir", f.runRoot);
  assert.notEqual(bad.code, 0);
  assert.ok(bad.stderr.includes(f.script), bad.stderr || bad.stdout);
  assert.match(bad.stderr, /expected|syntax|unexpected/i);
  assert.equal(existsSync(f.runRoot), false);
});

it("workflow phases and parallel steps overlap, then pipeline forwards the prior result in order", async (t) => {
  const f = await setup(t);
  await writeFile(f.script, `export default async ({ phase, parallel, pipeline, agent }) => {
    phase("Gather");
    await parallel([agent("A"), agent("B"), agent("C")]);
    phase("Refine");
    await pipeline([
      () => agent("First"),
      (previous) => agent("Stage 2 received " + previous.tally.fields.answer[0].value),
    ]);
  };`);
  const parallel = { "*": { answer: "overlap", delayMs: 100 }, judge: good.judge };
  await f.setFixture({ steps: { 1: parallel, 2: parallel, 3: parallel, 4: { ...good, "*": { answer: "forwarded" } }, 5: good } });
  const result = await f.start();
  assert.equal(result.code, 0, result.stderr);
  const events = (await readFile(join(result.dir, "events.jsonl"), "utf8")).trim().split("\n")
    .map((line) => JSON.parse(line) as { event: string; step?: number; phase?: string; timestamp: number });
  assert.deepEqual(events.filter((event) => event.event === "phase").map((event) => event.phase), ["Gather", "Refine"]);
  const stepEvent = (event: string, step: number) => events.findIndex((row) => row.event === event && row.step === step);
  for (const n of [1, 2, 3]) for (const m of [1, 2, 3]) {
    assert.ok(stepEvent("step-start", n) < stepEvent("step-finish", m));
    assert.ok(events[stepEvent("step-start", n)]!.timestamp < events[stepEvent("step-finish", m)]!.timestamp);
  }
  assert.ok(stepEvent("step-finish", 4) < stepEvent("step-start", 5));
  assert.equal(await readFile(join(result.dir, "step-5", "prompt.txt"), "utf8"), "Stage 2 received forwarded");
});

it("workflow CLI runs the default full suite with per-host efforts and tallies all seven answers", async (t) => {
  const f = await setup(t);
  await writeFile(f.script, 'export default ({ agent }) => agent("Vote yes, no or unsure", { schema: { vote: ["yes", "no", "unsure"] } });');
  await f.setFixture({ steps: { 1: { ...good, [neon]: { answer: "no" }, [carbon]: { answer: "unsure" } } } });
  const result = await f.start();
  assert.equal(result.code, 0, result.stderr);
  const expected = models.map<Member & { wallMinutes: number }>((item) => ({ ...item, effort: item.host === "agy" ? "high" : "medium", wallMinutes: 30 }));
  assert.deepEqual(result.snap.panel, expected);
  assert.deepEqual(Object.values(result.snap.steps[0]!.members).map(({ member }) => member), expected);
  assert.deepEqual(result.snap.steps[0]!.judge?.member, { ...models[2], effort: "medium", wallMinutes: 30 });
  assert.ok(expected.every((member) => result.stdout.includes(memberId(member) + " (" + member.effort + ")")));
  const tally = await json<Tally>(join(result.dir, "step-1", "tally.json"));
  assert.deepEqual(tally, { fields: { vote: [
    { value: "yes", count: 5, members: [astra, sol, opus, fable, hydrogen] },
    { value: "no", count: 1, members: [neon] },
    { value: "unsure", count: 1, members: [carbon] },
  ] }, invalid: [], timedOut: [] });
  assert.equal(await readFile(join(result.dir, "step-1", "answers", answerFile(models[5]!) + ".md"), "utf8"), "unsure");
});

it("workflow-wide config and CLI effort overrides apply to the built-in panel", async (t) => {
  const f = await setup(t);
  await writeFile(f.script, simpleScript);
  await writeFile(f.config, JSON.stringify({ workflow: { effort: "low", mock: true, fixture: f.fixture, runDir: f.runRoot } }));
  await f.setFixture({ steps: { 1: good } });
  for (const [effort, flags] of [["low", []], ["medium", ["--effort", "medium"]]] as const) {
    const result = await f.runCli("--config", f.config, "workflow", f.script, ...flags);
    assert.equal(result.code, 0, result.stderr);
    const id = /^Run ID: (.+)$/m.exec(result.stdout)?.[1];
    assert.ok(id, result.stdout);
    const run = await json<WorkflowRun>(join(f.runRoot, id, "run.json"));
    assert.deepEqual(Object.values(run.steps[0]!.members).map(({ member }) => member),
      models.map((member) => ({ ...member, effort, wallMinutes: 30 })));
    assert.equal(run.steps[0]!.judge?.member.effort, effort);
  }
});

it("workflow config layers and per-step panel, effort, judge and deadline overrides stay scoped", async (t) => {
  const f = await setup(t);
  await writeFile(f.config, JSON.stringify({ workflow: {
    panel: [models[0], { ...models[1], wallMinutes: 5, effort: "low" }],
    judge: models[1],
    mock: true,
    fixture: "fixture.json",
    runDir: "runs",
    effort: "xhigh",
    wallMinutes: 7,
  } }));
  await f.setFixture({ steps: { 1: good, 2: good, 3: good } });
  await writeFile(f.script, `export default async ({ agent }) => {
    await agent("config");
    await agent("step", {
      panel: ${JSON.stringify([models[2], models[3]])},
      effort: { "${opus}": "high" },
      wallMinutes: { "${fable}": 45 },
      judge: ${JSON.stringify(models[4])},
    });
    await agent("whole-step", { effort: "medium", wallMinutes: 2 });
  };`);
  const result = await f.runCli("--config", f.config, "workflow", f.script);
  assert.equal(result.code, 0, result.stderr);
  const dir = (await readdir(f.runRoot))[0]!;
  const run = await json<WorkflowRun>(join(f.runRoot, dir, "run.json"));
  assert.equal(run.config.mock, true);
  assert.equal(run.config.fixture, f.fixture);
  assert.deepEqual(run.steps.map((step) => Object.keys(step.members)), [[astra, sol], [opus, fable], [astra, sol]]);
  assert.deepEqual(run.steps.map((step) => memberId(step.judge!.member)), [sol, neon, sol]);
  assert.deepEqual(run.steps.map((step) => Object.values(step.members).map(({ member }) =>
    [member.effort, member.wallMinutes])), [[["xhigh", 7], ["low", 5]], [["high", 7], ["xhigh", 45]], [["medium", 2], ["medium", 2]]]);
});

it("workflow member timeout preserves other answers and exact prompt hashes", async (t) => {
  const f = await setup(t);
  const prompt = "Vote yes or no — ☀️\n\n ";
  await writeFile(f.script, `export default ({ agent }) => agent(${JSON.stringify(prompt)}, {
    schema: { vote: ["yes", "no"] }, wallMinutes: { "${astra}": 0.001 },
  });`);
  await f.setFixture({ steps: { 1: { ...good, [astra]: { answer: "no", delayMs: 60_000 } } } });
  const result = await f.start();
  assert.equal(result.code, 0, result.stderr);
  const step = result.snap.steps[0]!;
  assert.equal(step.members[astra]?.state, "timeout");
  assert.ok(step.members[astra]!.elapsedMs! > 20);
  assert.equal(step.judge?.state, "done");
  const root = join(result.dir, "step-1");
  const bytes = await readFile(join(root, "prompt.txt"));
  assert.equal(bytes.toString("utf8"), prompt);
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual(Object.values(step.members).map((member) => member.promptSha256), models.map(() => digest));
  const tally = await json<Tally>(join(root, "tally.json"));
  assert.deepEqual(tally.timedOut, [astra]);
  assert.equal(tally.fields.vote?.[0]?.count, models.length - 1);
});

it("workflow JSON Schema rejects missing and invalid answers, tallies fields and sends only valid answers to judge", async (t) => {
  const f = await setup(t);
  await writeFile(f.script, `export default ({ agent }) => agent("Original prompt", {
    schema: {
      $defs: { recommendation: { enum: ["yes", "no"] } },
      type: "object", required: ["recommendation", "reason"],
      properties: { recommendation: { $ref: "#/$defs/recommendation" }, reason: { minLength: 2, type: "string" } },
      additionalProperties: false,
    },
  });`);
  await f.setFixture({ steps: { 1: {
    "*": { answer: '{"recommendation":"yes","reason":"Valid"}' },
    [astra]: { answer: '{"recommendation":"maybe","reason":"Unique invalid marker"}' },
    [sol]: { answer: "" },
    [fable]: { answer: "\x60\x60\x60json\n" + '{"recommendation":"no","reason":"Other"}\n\x60\x60\x60' },
    judge: { answer: "## Final answer\nYes\n\n## Disagreements\nFable said no." },
  } } });
  const result = await f.start();
  assert.equal(result.code, 0, result.stderr);
  const dir = join(result.dir, "step-1");
  const tally = await json<Tally>(join(dir, "tally.json"));
  assert.deepEqual(tally.invalid, [astra, sol]);
  assert.deepEqual(tally.fields.recommendation, [
    { value: "yes", count: 4, members: [opus, neon, carbon, hydrogen] },
    { value: "no", count: 1, members: [fable] },
  ]);
  assert.equal(tally.fields.reason?.[0]?.count, 4);
  assert.match(await readFile(join(dir, "answers", answerFile(models[0]!) + ".md"), "utf8"), /Unique invalid marker/);
  const judgePrompt = await readFile(join(dir, "judge-prompt.txt"), "utf8");
  assert.match(judgePrompt, /Original prompt/);
  assert.match(judgePrompt, /Valid panel answers/);
  assert.match(judgePrompt, /Other/);
  assert.ok(judgePrompt.includes(JSON.stringify(tally, null, 2)));
  assert.doesNotMatch(judgePrompt, /Unique invalid marker/);
  const judged = await readFile(join(dir, "judge.md"), "utf8");
  assert.match(judged, /Disagreements\nFable said no/);
  // The code-written list follows the judge's text and names who disagreed.
  assert.ok(judged.includes(`## Disagreements from the code tally\n\n- recommendation: "yes" (4: ${opus}, ${neon}, ${carbon}, ${hydrogen}) vs "no" (1: ${fable})`), judged);
  assert.ok(judged.includes(`- ${astra} gave no valid answer`) && judged.includes(`- ${sol} gave no valid answer`));
  assert.doesNotMatch(judged, /- reason:/);
});

it("workflow deny translation covers native host flags, isolated MCP config, and unsupported entries", () => {
  for (const host of ["claude", "codex", "agy", "gemini", "copilot"] as const) {
    const plan = planDeny(host, ["mcp:example-*", "example/*"]);
    assert.ok(!("blocked" in plan) && plan.noMcp);
    assert.ok("blocked" in planDeny(host, ["Malformed(tool)"]));
  }
  const claude = planDeny("claude", ["Bash", "mcp__example__*"]);
  assert.ok(!("blocked" in claude));
  assert.deepEqual(claudeSandboxArgs(claude.sandbox!), ["--disallowedTools", "Bash,mcp__example"]);
  assert.ok(claude.args.includes("--strict-mcp-config"));
  const probe = planDeny("claude", [PROBE_TOOL]);
  assert.ok(!("blocked" in probe));
  assert.deepEqual(probe.sandbox?.disallowedTools, [PROBE_TOOL]);
  const glob = planDeny("claude", ["mcp:example-*"]);
  const server = planDeny("claude", ["mcp:example"]);
  assert.ok(!("blocked" in glob) && !("blocked" in server));
  assert.deepEqual(glob.sandbox, { disallowedTools: [] });
  assert.deepEqual(server.sandbox, { disallowedTools: ["mcp__example"] });
  assert.ok(!claude.args.some((arg) => /setting|config-dir|bare/.test(arg) && arg !== "--strict-mcp-config" && arg !== "--mcp-config"));
  // Codex merges -c into its config, so each configured server is switched off
  // by name: no user-config, rules, sandbox, web or shell flags.
  const codexConfig = [
    'model = "gpt-6.2-sol"',
    "[mcp_servers.cbm]", 'url = "http://127.0.0.1:1/mcp"',
    '[mcp_servers."oss-search"]', "enabled = true",
    "[mcp_servers.cbm.env]", 'KEY = "x"',
    'mcp_servers.dotted.command = "x"',
  ].join("\n");
  const codex = planDeny("codex", [PROBE_TOOL], { codexConfig });
  assert.deepEqual(codex, { args: ["--skip-git-repo-check",
    "-c", "mcp_servers.cbm.enabled=false", "-c", "mcp_servers.dotted.enabled=false", "-c", "mcp_servers.oss-search.enabled=false"], noMcp: true });
  assert.deepEqual(planDeny("codex", [PROBE_TOOL]), { args: ["--skip-git-repo-check"], noMcp: true });
  assert.deepEqual(codexMcpOverrides('mcp_servers = { cbm = { url = "x" } }'),
    { blocked: "codex cannot enforce MCP deny entries: config.toml defines mcp_servers in a form ach cannot read" });
  assert.ok("blocked" in planDeny("codex", ["mcp:x"], { codexConfig: '[mcp_servers."a.b"]' }));
  assert.deepEqual(planDeny("codex", ["Bash"]), { blocked: "codex cannot enforce deny entry 'Bash'" });
  const agy = planDeny("agy", [PROBE_TOOL]);
  assert.ok(!("blocked" in agy) && agy.isolatedConfig === "agy" && agy.args.includes("--settings"));
  assert.ok("blocked" in planDeny("agy", ["Bash"]));
  const gemini = planDeny("gemini", ["run_shell_command"]);
  assert.ok(!("blocked" in gemini) && gemini.isolatedConfig === "gemini");
  assert.deepEqual(gemini.geminiExcluded, ["run_shell_command"]);
  assert.ok("blocked" in planDeny("gemini", ["Bash"]));
  const copilot = planDeny("copilot", ["bash"]);
  assert.ok(!("blocked" in copilot) && copilot.isolatedConfig === "copilot");
  assert.ok(copilotSandboxArgs(copilot.sandbox).includes("--excluded-tools=bash"));
  assert.ok("blocked" in planDeny("copilot", ["Shell"]));
});

it("workflow deny smoke distinguishes refused, ran and fail-closed members, including strict mode", async (t) => {
  const f = await setup(t);
  await writeFile(f.script, `export default ({ smokeDeny }) => smokeDeny({ tool: "Bash", panel: ${JSON.stringify([models[2], models[3], models[0]])} });`);
  const smoke = { [opus]: { tool: "refused" }, [fable]: { tool: "ran" } };
  await f.setFixture({ smoke });
  const result = await f.start();
  assert.equal(result.code, 5);
  assert.match(result.stdout, new RegExp(opus + "\\tpass\\t"));
  assert.match(result.stdout, new RegExp(fable + "\\tfail\\t"));
  assert.match(result.stdout, new RegExp(astra + "\\tblocked\\t"));
  assert.equal(result.snap.steps[0]?.members[astra]?.promptSha256, undefined);
  assert.equal(existsSync(join(result.dir, "step-1", answerFile(models[0]!) + ".transcript.jsonl")), false);
  await f.setFixture({ smoke: { ...smoke, [fable]: { tool: "absent" } } });
  assert.equal((await f.start()).code, 0);
  assert.equal((await f.start(["--strict-deny"])).code, 5);
  await f.setFixture({ smoke: { "*": { tool: "absent" } } });
  const standalone = await f.runCli("workflow", "--smoke-deny", "--mock", "--fixture", f.fixture, "--run-dir", f.runRoot);
  assert.equal(standalone.code, 0, standalone.stderr);
  assert.equal(standalone.stdout.match(/\tpass\t/g)?.length, models.length);
  // A fixture can say a host cannot enforce the list; the CLI probe tool is selectable.
  await f.setFixture({ smoke: { "*": { tool: "absent" }, [neon]: { tool: "blocked" } } });
  const blocked = await f.runCli("workflow", "--smoke-deny", "--mock", "--fixture", f.fixture, "--run-dir", f.runRoot);
  assert.equal(blocked.code, 0, blocked.stderr);
  assert.match(blocked.stdout, new RegExp(neon + "\\tblocked\\t.*cannot enforce"));
  assert.equal(blocked.stdout.match(/\tpass\t/g)?.length, models.length - 1);
  const bare = await f.runCli("workflow", "--smoke-deny", "--smoke-tool", "Read", "--mock", "--fixture", f.fixture, "--run-dir", f.runRoot);
  assert.equal(bare.code, 0, bare.stderr);
  assert.match(bare.stdout, new RegExp(astra + "\\tblocked\\t.*'Read'"));
  assert.match(bare.stdout, new RegExp(opus + "\\tpass\\t"));
  const strictBlocked = await f.runCli("workflow", "--smoke-deny", "--strict-deny", "--mock", "--fixture", f.fixture, "--run-dir", f.runRoot);
  assert.equal(strictBlocked.code, 5, strictBlocked.stdout);
});

it("workflow agy isolation links only the sign-in files and skips when the token is missing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ach-agy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const real = join(root, "real");
  const scratch = join(root, "scratch");
  await mkdir(join(real, ".gemini", "antigravity-cli"), { recursive: true });
  await mkdir(join(real, ".gemini", "config"), { recursive: true });
  await writeFile(join(real, ".gemini", "config", "mcp_config.json"), '{"mcpServers":{"toolbox":{}}}');
  assert.throws(() => linkAgyAuth(scratch, real), AgyNotSignedIn);
  for (const file of AGY_AUTH_FILES) await writeFile(join(real, file), "x");
  linkAgyAuth(scratch, real);
  for (const file of AGY_AUTH_FILES) assert.equal(readlinkSync(join(scratch, file)), join(real, file));
  assert.equal(existsSync(join(scratch, ".gemini", "config", "mcp_config.json")), false);
  assert.deepEqual((await readdir(join(scratch, ".gemini"))).sort(), ["antigravity-cli"]);
});

it("workflow agy isolation reuses a macOS login keychain without the legacy token", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ach-agy-keychain-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const real = join(root, "real");
  const scratch = join(root, "scratch");
  const keychain = join("Library", "Keychains", "login.keychain-db");
  await mkdir(join(real, "Library", "Keychains"), { recursive: true });
  await mkdir(join(real, ".gemini", "antigravity-cli"), { recursive: true });
  await writeFile(join(real, AGY_AUTH_FILES[1]), "installation");
  assert.throws(() => linkAgyAuth(scratch, real, "darwin"), AgyNotSignedIn);
  await writeFile(join(real, keychain), "keychain fixture");
  await writeFile(join(real, "Library", "Keychains", "other.keychain-db"), "unrelated");
  await writeFile(join(real, ".gemini", "settings.json"), "{}");
  assert.throws(() => linkAgyAuth(scratch, real, "linux"), AgyNotSignedIn);
  linkAgyAuth(scratch, real, "darwin");
  assert.equal(readlinkSync(join(scratch, keychain)), join(real, keychain));
  assert.equal(readlinkSync(join(scratch, AGY_AUTH_FILES[1])), join(real, AGY_AUTH_FILES[1]));
  assert.deepEqual(await readdir(join(scratch, "Library", "Keychains")), ["login.keychain-db"]);
  assert.deepEqual(await readdir(join(scratch, ".gemini")), ["antigravity-cli"]);
});

it("workflow smoke skips a provider auth failure without recording a probe verdict as pass", async (t) => {
  const f = await setup(t);
  await f.setFixture({ smoke: {
    "*": { tool: "absent" },
    [neon]: { authError: "agy exited with code 1: error: authentication failed or timed out" },
  } });
  const result = await f.runCli("workflow", "--smoke-deny", "--mock", "--fixture", f.fixture, "--run-dir", f.runRoot);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, new RegExp(neon + "\\tskipped\\t.*authentication failed"));
  assert.equal(result.stdout.match(/\tpass\t/g)?.length, models.length - 1);
});

it("workflow background snapshots expose running state and cancellation aborts every null host", async (t) => {
  const f = await setup(t);
  await writeFile(f.script, `export default ({ phase, agent }) => { phase("Waiting"); return agent("Slow"); };`);
  await f.setFixture({ steps: { 1: { "*": { answer: "never", delayMs: 60_000 } } } });
  const result = await f.start(["--background"]);
  assert.equal(result.code, 0, result.stderr);
  let status: WorkflowRun | undefined;
  for (let attempt = 0; attempt < 12; attempt++) {
    const reply = await f.runCli("workflow", "status", result.id, "--run-dir", f.runRoot, "--json");
    assert.equal(reply.code, 0, reply.stderr);
    status = JSON.parse(reply.stdout) as WorkflowRun;
    if (status.steps[0] && Object.values(status.steps[0].members).every((member) => member.state === "running")) break;
    await delay(40);
  }
  assert.equal(status?.phase, "Waiting");
  assert.ok(status.steps[0] && Object.values(status.steps[0].members).every((member) => member.state === "running"));
  const cancel = await f.runCli("workflow", "cancel", result.id, "--run-dir", f.runRoot);
  assert.equal(cancel.code, 0, cancel.stderr);
  const saved = await json<WorkflowRun>(join(result.dir, "run.json"));
  assert.equal(saved.state, "cancelled");
  assert.equal(saved.exitCode, 130);
  assert.ok(Object.values(saved.steps[0]!.members).every((member) => member.state === "cancelled" && member.elapsedMs !== undefined));
});

it("workflow run layout and standalone report contain answers, comparison, tokens and no remote assets or currency", async (t) => {
  const f = await setup(t);
  await writeFile(f.script, 'export default ({ agent }) => agent("Panel <img src=host>", { schema: { vote: ["yes", "no"] } });');
  await f.setFixture({ steps: { 1: { ...good, [carbon]: { answer: "no" } } } });
  const result = await f.start();
  assert.equal(result.code, 0, result.stderr);
  for (const file of ["run.json", "events.jsonl", "report.html", "step-1/prompt.txt", "step-1/tally.json", "step-1/judge.md",
    ...models.flatMap((member) => ["md", "json"].map((ext) => "step-1/answers/" + answerFile(member) + "." + ext))]) {
    assert.equal(existsSync(join(result.dir, file)), true, file);
  }
  const report = await readFile(join(result.dir, "report.html"), "utf8");
  assert.match(report, /Agreement and disagreement/);
  for (const label of ["Input", "Output", "Cache read", "Cache write", "Reasoning", "Wall time", carbon]) assert.ok(report.includes(label));
  assert.match(report, /<td>12<\/td><td>8<\/td>/);
  assert.doesNotMatch(report, /https?:\/\/|<(?:script|link)|<img|\p{Sc}|\bcost\b/iu);
  assert.match(report, /&lt;img/);
});

it("workflow exits nonzero for no valid answers and for a failed judge, preserving artifacts", async (t) => {
  const f = await setup(t);
  await writeFile(f.script, simpleScript);
  await f.setFixture({ steps: { 1: { ...good, "*": { answer: "maybe" } } } });
  const noVotes = await f.start();
  assert.equal(noVotes.code, 3);
  assert.match(noVotes.stderr, /No valid panel answers/);
  assert.equal(noVotes.snap.steps[0]?.judge?.state, "skipped");
  await f.setFixture({ steps: { 1: { ...good, judge: { answer: "a partial answer", exit: "error" } } } });
  const judgeError = await f.start();
  assert.equal(judgeError.code, 4);
  assert.match(judgeError.stderr, /Judge error/);
  assert.equal(await readFile(join(judgeError.dir, "step-1", "judge.md"), "utf8"), "a partial answer");
});

it("workflow MCP stdio start, status and cancel share persisted run state with the CLI", async (t) => {
  const f = await setup(t);
  await writeFile(f.script, simpleScript);
  await f.setFixture({ steps: { 1: { "*": { answer: "yes", delayMs: 60_000 } } } });
  const mcp = spawn(process.execPath, [...prefix, "mcp"], { cwd: f.cwd, env: f.env, stdio: "pipe" });
  t.after(() => { mcp.stdin.end(); mcp.kill(); });
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  let nextId = 0;
  const rpc = async (method: string, params: object) => {
    const id = ++nextId;
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const { value } = await lines.next();
    assert.equal(typeof value, "string");
    const reply = JSON.parse(value!);
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return reply.result;
  };
  const call = async (name: string, args: object) => JSON.parse((await rpc("tools/call", { name, arguments: args })).content[0].text);
  const tools = (await rpc("tools/list", {})).tools as { name: string }[];
  for (const suffix of ["run", "status", "cancel"]) {
    assert.ok(tools.some(({ name }) => name === "harness_workflow_" + suffix));
  }
  const before = await readdir(f.runRoot).catch(() => []);
  const ask = { prompt: "Colour?", models: ["6.2 sol@high", "opus"], judge: "off", files: true, mock: true, runDir: f.runRoot };
  const plan = await call("harness_workflow_run", { ...ask, dryRun: true });
  assert.deepEqual(plan.models.map(({ id, effort }: { id: string; effort: string }) => [id, effort]), [["codex:gpt-6.2-sol", "high"], ["claude:claude-opus-5-5", "medium"]]);
  assert.equal(plan.judge, "off");
  assert.deepEqual(await readdir(f.runRoot).catch(() => []), before);
  const asked = await call("harness_workflow_run", ask);
  const saved = JSON.parse(await readFile(join(asked.runDir, "run.json"), "utf8")) as WorkflowRun;
  assert.deepEqual([saved.panel.length, saved.config.files, saved.config.judgeOff], [2, true, true]);
  await assert.rejects(call("harness_workflow_run", { ...ask, models: ["nothing-like-it"] }), /matches no model/);
  const started = await call("harness_workflow_run", { script: f.script, mock: true, fixture: f.fixture, runDir: f.runRoot });
  assert.equal(started.runDir, join(f.runRoot, started.id));
  const lookup = { id: started.id, runDir: f.runRoot };
  const status = await call("harness_workflow_status", lookup) as WorkflowRun;
  assert.equal(status.runDir, started.runDir);
  const cancelled = await call("harness_workflow_cancel", lookup);
  assert.equal(cancelled.state, "cancelled");
  const cliStatus = await f.runCli("workflow", "status", started.id, "--run-dir", f.runRoot, "--json");
  assert.equal(cliStatus.code, 130);
  assert.deepEqual(JSON.parse(cliStatus.stdout), cancelled);
});

it("workflow docs, README link and generated config schema expose the workflow inputs", async (t) => {
  const f = await setup(t);
  const docs = await readFile(join(repo, "docs", "WORKFLOW.md"), "utf8");
  assert.match(docs, /Propose, attack, judge/);
  assert.match(docs, /harness_workflow_run/);
  assert.match(docs, /--strict-mcp-config/);
  assert.match(await readFile(join(repo, "README.md"), "utf8"), /\(docs\/WORKFLOW.md\)/);
  const config = await readFile(join(repo, "docs", "CONFIG.md"), "utf8");
  const out = await f.runCli("config", "--schema");
  assert.equal(out.code, 0, out.stderr);
  for (const key of ["panel", "modelSets", "modelSet", "judge", "wallMinutes", "effort", "runDir", "files", "attach", "access", "check", "apiKeys", "mock", "fixture"]) {
    assert.ok(JSON.parse(out.stdout).properties.workflow.properties[key]);
    assert.ok(config.includes("\x60workflow." + key + "\x60"), key);
  }
});

it("workflow propose-attack-judge sends the code winner and every objection to the final judge", async (t) => {
  const f = await setup(t);
  await writeFile(f.fixture, await readFile(join(repo, "tests", "fixtures", "workflow", "propose-attack-judge.json")));
  const result = await f.start([], join(repo, "examples", "propose-attack-judge.ts"));
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.snap.steps.map((step) => step.phase), ["Propose", "Attack", "Judge"]);
  const first = join(result.dir, "step-1");
  const winner = (await json<Tally>(join(first, "tally.json"))).fields.recommendation?.[0]?.value;
  assert.equal(winner, "weekly");
  assert.match(await readFile(join(result.dir, "step-2", "prompt.txt"), "utf8"), new RegExp("Leading proposal: " + winner));
  const finalStep = join(result.dir, "step-3");
  const judgePrompt = await readFile(join(finalStep, "judge-prompt.txt"), "utf8");
  assert.match(judgePrompt, /"chosenAnswer":"weekly"/);
  for (const value of ["Astra interruption", "Sol duplication", "Opus overhead", "Fable short cycles", "Neon shared ownership", "Carbon low activity", "Hydrogen async updates", "Lower overhead", "Short feedback loop"]) {
    assert.ok(judgePrompt.includes(value), value);
  }
  assert.deepEqual(Object.keys(result.snap.steps[2]!.members), []);
  const final = await readFile(join(finalStep, "judge.md"), "utf8");
  assert.match(final, /Disagreements\nCarbon preferred monthly while Astra, Sol, Opus, Fable, Neon and Hydrogen proposed weekly/);
  // The judge-only step lists the code tally of every earlier agent step.
  assert.ok(final.includes(`- step 1 recommendation: "weekly" (6: ${astra}, ${sol}, ${opus}, ${fable}, ${neon}, ${hydrogen}) vs "monthly" (1: ${carbon})`), final);
});

it("workflow JSON Schema accepts a fenced JSON answer with prose around it, and still rejects prose with no valid JSON", async (t) => {
  const f = await setup(t);
  await writeFile(f.script, `export default ({ agent }) => agent("Pick", {
    schema: { type: "object", required: ["pick"], properties: { pick: { enum: ["a", "b"] } }, additionalProperties: false },
  });`);
  const fence = (body: string) => "\x60\x60\x60json\n" + body + "\n\x60\x60\x60";
  await f.setFixture({ steps: { 1: {
    "*": { answer: '{"pick":"a"}' },
    // Prose before the fence: what a live member sent before this fix.
    [opus]: { answer: "Searches are done; here is the JSON verdict.\n\n" + fence('{"pick":"a"}') },
    // Prose after the fence, and a bare fence with no language tag.
    [fable]: { answer: "\x60\x60\x60\n" + '{"pick":"b"}' + "\n\x60\x60\x60\nThat is my answer." },
    // An example block that fails the schema, then the real answer.
    [neon]: { answer: "Format:\n" + fence('{"pick":"<a or b>"}') + "\nAnswer:\n" + fence('{"pick":"b"}') },
    // Prose only, and a fence holding invalid JSON: both stay invalid.
    [sol]: { answer: "I pick a." },
    [carbon]: { answer: "Here:\n" + fence("{pick: a}") },
    judge: { answer: "## Final answer\nA\n\n## Disagreements\nFable and Neon picked b." },
  } } });
  const result = await f.start();
  assert.equal(result.code, 0, result.stderr);
  const tally = await json<Tally>(join(result.dir, "step-1", "tally.json"));
  assert.deepEqual(tally.invalid, [sol, carbon]);
  assert.deepEqual(tally.fields.pick, [
    { value: "a", count: 3, members: [astra, opus, hydrogen] },
    { value: "b", count: 2, members: [fable, neon] },
  ]);
});

it("workflow standalone judge() receives every earlier agent step's valid answers and tally", async (t) => {
  const f = await setup(t);
  await writeFile(f.script, `export default async ({ agent, judge }) => {
    await agent("Vote yes or no", { schema: { vote: ["yes", "no"] } });
    await agent("Name one risk");
    await judge("Write the final recommendation");
  };`);
  await f.setFixture({ steps: {
    1: { ...good, [carbon]: { answer: "no" }, [sol]: { answer: "maybe" } },
    2: { ...good, "*": { answer: "Risk marker shared" }, [neon]: { answer: "Risk marker neon" } },
    3: { judge: { answer: "## Final answer\nYes\n\n## Disagreements\nCarbon said no." } },
  } });
  const result = await f.start();
  assert.equal(result.code, 0, result.stderr);
  const judgePrompt = await readFile(join(result.dir, "step-3", "judge-prompt.txt"), "utf8");
  assert.match(judgePrompt, /Write the final recommendation/);
  assert.doesNotMatch(judgePrompt, /Valid panel answers:\n\n\[\]/);
  const tally1 = await json<Tally>(join(result.dir, "step-1", "tally.json"));
  const tally2 = await json<Tally>(join(result.dir, "step-2", "tally.json"));
  assert.ok(judgePrompt.includes(JSON.stringify(tally1, null, 2)), "step 1 tally");
  assert.ok(judgePrompt.includes(JSON.stringify(tally2, null, 2)), "step 2 tally");
  for (const marker of ["Risk marker shared", "Risk marker neon", `"member": "${carbon}"`, `"step": 1`, `"step": 2`]) {
    assert.ok(judgePrompt.includes(marker), marker);
  }
  // Only valid answers reach the judge.
  assert.doesNotMatch(judgePrompt, /"vote": "maybe"/);
});

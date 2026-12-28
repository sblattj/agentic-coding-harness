// What a saved run says about itself: a worker that died before it started is
// not `queued` for ever, and the saved settings are the ones that were used.
// Offline: mock hosts only, in a throwaway HOME.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, it, type TestContext } from "node:test";
import { runLife, type RunLife } from "../src/workflow/live.ts";
import type { WorkflowRun } from "../src/workflow/run.ts";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../", import.meta.url));
const cli = join(repo, "src", "cli", "ach.ts");
const prefix = process.versions.bun ? [cli] : ["--import", import.meta.resolve("tsx"), cli];
const OPUS = "claude:claude-opus-5-6", SOL = "codex:gpt-6.2-sol";
const posix = { skip: process.platform === "win32" };
type Shown = WorkflowRun & { live?: RunLife };

/** Loaded into every ach process; only the detached worker acts on it. */
const WORKER_HOOK = `import { existsSync } from "node:fs";
if (process.argv.includes("__workflow-worker")) {
  if (process.env.ACH_TEST_WORKER === "die") throw new Error("no room for the worker");
  const root = process.env.ACH_TEST_ROOT;
  while (!existsSync(root + "/go") && existsSync(root)) await new Promise((done) => setTimeout(done, 20));
  if (process.env.ACH_TEST_WORKER === "die later") throw new Error("lost its place");
}
`;

async function setup(t: TestContext) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "ach-state-test-")));
  const home = join(cwd, "home"), project = join(cwd, "project"), runs = join(cwd, "runs"), hook = join(cwd, "hook.mjs");
  for (const folder of [home, project]) await mkdir(folder);
  await writeFile(hook, WORKER_HOOK);
  const go = () => writeFile(join(cwd, "go"), "");
  t.after(async () => {
    await go();
    await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: home, TMPDIR: cwd, ACH_TEST_ROOT: cwd, AGENTIC_CODING_HARNESS_STATE_DIR: join(cwd, "state"),
    AGENTIC_CODING_HARNESS_WORKFLOW_RUN_DIR: runs, AGENTIC_CODING_HARNESS_WORKFLOW_MOCK: "true",
  };
  const hooked = { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`, BUN_OPTIONS: `--preload=${hook}` };
  async function ach(args: string[], more: NodeJS.ProcessEnv = {}) {
    try {
      const { stdout, stderr } = await exec(process.execPath, [...prefix, ...args], { cwd: project, env: { ...env, ...more }, timeout: 60_000 });
      return { stdout, stderr, code: 0 };
    } catch (error) {
      const result = error as { stdout: string; stderr: string; code: number };
      if (typeof result.code !== "number") throw error;
      return result;
    }
  }
  const start = async (args: string[], more: NodeJS.ProcessEnv = {}) => {
    const done = await ach(["workflow", ...args], more);
    const id = /^Run ID: (.+)$/m.exec(done.stdout)?.[1];
    assert.ok(id, done.stderr || done.stdout);
    return { ...done, id, dir: join(runs, id) };
  };
  const background = (worker: "die" | "die later" | "wait") =>
    start(["--prompt", "Hi", "--models", OPUS, "--judge", "off", "--background"], { ...hooked, ACH_TEST_WORKER: worker });
  const load = async (dir: string) => JSON.parse(await readFile(join(dir, "run.json"), "utf8")) as WorkflowRun;
  const status = (id: string) => ach(["workflow", "status", id]);
  const json = async (id: string) => {
    const { stdout, code } = await ach(["workflow", "status", id, "--json"]);
    return { code, shown: JSON.parse(stdout) as Shown };
  };
  return { cwd, project, ach, start, background, load, status, json, go };
}

async function until<T>(what: string, read: () => Promise<T | undefined | false>): Promise<T> {
  for (const end = Date.now() + 45_000; Date.now() < end; await new Promise((done) => setTimeout(done, 50))) {
    const value = await read();
    if (value) return value;
  }
  throw new Error(`Timed out: ${what}`);
}

describe("a background worker that has not started the run", posix, () => {
  it("is shown as failed, with its reason, once it is gone", async (t) => {
    const f = await setup(t);
    const { id, dir } = await f.background("die");
    const { shown, code } = await until("the worker's end", async () => {
      const read = await f.json(id);
      return read.shown.state !== "queued" && read;
    });
    assert.deepEqual([shown.state, shown.exitCode, shown.live?.worker, code], ["error", 1, "gone", 1]);
    assert.match(shown.error!, /ended before it started the run: (?:Error: )?no room for the worker$/);
    const text = await f.status(id);
    assert.equal(text.code, 1);
    assert.match(text.stdout, /^Workflow \S+: failed /m);
    assert.match(text.stdout, /no room for the worker/);
    const startedAt = Date.now();
    const cancel = await f.ach(["workflow", "cancel", id]);
    assert.notEqual(cancel.code, 0);
    assert.match(cancel.stderr, /has already stopped/);
    assert.ok(Date.now() - startedAt < 9000, "cancel does not wait for a worker that is gone");
    // Looking never writes: the saved record stays as the dead worker left it.
    assert.equal((await f.load(dir)).state, "queued");
  });
  it("is still queued while its process is only slow, and then finishes", async (t) => {
    const f = await setup(t);
    const { id } = await f.background("wait");
    const { shown, code } = await f.json(id);
    assert.deepEqual([shown.state, shown.live?.worker, code, shown.error], ["queued", "alive", 0, undefined]);
    assert.match((await f.status(id)).stdout, /^Workflow \S+: queued /m);
    await f.go();
    const done = await until("the end", async () => {
      const read = await f.json(id);
      return read.shown.state === "done" && read;
    });
    assert.deepEqual([done.code, done.shown.live], [0, undefined]);
  });
  it("is not called dead when an older version saved the run without its process", async (t) => {
    const f = await setup(t);
    const { id, dir } = await f.background("die");
    await rm(join(dir, "launch.json"), { force: true });
    const { shown, code } = await f.json(id);
    assert.deepEqual([shown.state, shown.live?.worker, code], ["queued", "unknown", 0]);
    const { stdout } = await f.status(id);
    assert.match(stdout, /^Workflow \S+: queued /m);
    assert.match(stdout, /does not say which process here/);
  });
  it("is unknown, not dead and not alive, when it is silent for over a minute", async (t) => {
    const f = await setup(t);
    const { dir } = await f.background("wait");
    const run = await f.load(dir);
    assert.equal(runLife(run)!.worker, "alive");
    assert.equal(runLife(run, Date.now() + 3_600_000)!.worker, "unknown");
  });
  it("is gone when its number now belongs to another process, and only when that is sure", async (t) => {
    const f = await setup(t);
    const { dir } = await f.background("wait");
    const run = await f.load(dir), file = join(dir, "launch.json");
    const launch = JSON.parse(await readFile(file, "utf8")) as { pid: number; launchedAt: number; startedAs?: string };
    assert.ok(launch.startedAs, "the launch record tells the process from a later one");
    const life = async (change: object) => {
      await writeFile(file, JSON.stringify({ ...launch, ...change }));
      return runLife(run)!.worker;
    };
    assert.equal(await life({}), "alive");
    assert.equal(await life({ pid: 1 }), "gone");
    // Its start could not be read at launch: a number that is taken proves nothing.
    assert.equal(await life({ pid: 1, startedAs: undefined }), "alive");
    // Launched on another system or in another container: the number says nothing here.
    assert.equal(await life({ pid: 2 ** 30, seenFrom: "elsewhere" }), "unknown");
    assert.equal(await life({ pid: 2 ** 30, startedAs: undefined }), "gone");
    for (const broken of ["", "{", "null", "{}", '{"pid":0,"launchedAt":1}']) {
      await writeFile(file, broken);
      assert.equal(runLife(run)!.worker, "unknown", broken);
    }
  });
});

describe("a worker that dies while something waits for it", posix, () => {
  it("ends cancel as soon as it is gone, without a stack trace", async (t) => {
    const f = await setup(t);
    const { id, dir } = await f.background("die later");
    const cancel = f.ach(["workflow", "cancel", id]);
    await until("the cancel request", async () => (await readdir(dir)).includes("cancel"));
    await f.go();
    const { code, stderr } = await cancel;
    assert.equal(code, 1);
    assert.match(stderr, /^harness: Workflow \S+ has already stopped\. .*lost its place\n$/);
  });
  it("is gone when nobody collected the dead process", { skip: process.platform === "linux" ? false : "only Linux containers keep one" }, async (t) => {
    const f = await setup(t);
    const { dir } = await f.background("wait");
    const run = await f.load(dir), file = join(dir, "launch.json");
    const parent = spawn("sh", ["-c", "sleep 0 & echo $!; exec sleep 60"], { stdio: ["ignore", "pipe", "ignore"] });
    t.after(() => parent.kill());
    const pid = Number(await new Promise((done) => parent.stdout.once("data", (text) => done(String(text)))));
    const { startedAs: _, ...launch } = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...launch, pid }));
    await until("the process to die", async () => / Z /.test(await readFile(`/proc/${pid}/stat`, "utf8")));
    process.kill(pid, 0);
    assert.equal(runLife(run)!.worker, "gone");
  });
});

describe("a worker that is gone in the middle of a run", posix, () => {
  it("keeps the state word it had, says why it will not finish, and exits 1", async (t) => {
    const f = await setup(t);
    const { id, dir } = await f.start(["--prompt", "Hi", "--models", OPUS, "--judge", "off"]);
    const run = await f.load(dir);
    delete run.finishedAt, delete run.exitCode;
    run.state = "running";
    run.worker!.pid = 2 ** 30; // No system gives a process this number.
    await writeFile(join(dir, "run.json"), JSON.stringify(run));
    const { shown, code } = await f.json(id);
    assert.deepEqual([shown.state, shown.live?.worker, code], ["running", "gone", 1]);
    assert.match(shown.live!.failure!, /worker process is gone/);
    assert.match((await f.status(id)).stdout, /^Workflow \S+: stopped /m);
  });
});

describe("the saved settings", posix, () => {
  const saved = async (f: Awaited<ReturnType<typeof setup>>, args: string[]) => (await f.load((await f.start(args)).dir));

  it("have no judge when it is off, and the effort the models ran at", async (t) => {
    const f = await setup(t);
    const { config, steps } = await saved(f, ["--prompt", "Hi", "--models", `${OPUS}@low,${SOL}@low`, "--judge", "off"]);
    assert.equal(config.judgeOff, true);
    assert.equal("judge" in config, false);
    assert.equal(config.effort, "low");
    assert.deepEqual(Object.values(steps[0]!.members).map(({ member }) => member.effort), ["low", "low"]);
  });
  it("keep the judge that is on, and the default effort when a model used it", async (t) => {
    const f = await setup(t);
    const { config, steps } = await saved(f, ["--prompt", "Hi", "--models", `${OPUS},${SOL}@high`]);
    assert.deepEqual([config.effort, config.judge!.model, config.judge!.effort], ["medium", "claude-opus-5-6", "medium"]);
    assert.equal(steps[0]!.judge!.state, "done");
  });
  it("give no single effort when the models used several and none was the default", async (t) => {
    const f = await setup(t);
    const { config } = await saved(f, ["--prompt", "Hi", "--models", `${OPUS}@low,${SOL}@high`, "--judge", "off"]);
    assert.equal("effort" in config, false);
    assert.deepEqual(config.panel.map(({ effort }) => effort), ["low", "high"]);
  });
  it("have no judge in a smoke test alone", async (t) => {
    const f = await setup(t);
    const { config, steps } = await saved(f, ["--smoke-deny", "--models", `${OPUS}@low`]);
    assert.deepEqual(["judge" in config, config.effort, steps[0]!.judge], [false, "low", undefined]);
  });
  it("change nothing a script runs with: its own models and judge() keep the defaults", async (t) => {
    const f = await setup(t);
    const script = join(f.project, "steps.mjs");
    await writeFile(script, `export default async ({ agent, judge }) => {
      await agent("A", { panel: [{ host: "codex", model: "gpt-6.2-sol" }] });
      await judge("B");
    };`);
    const fixture = join(f.project, "fixture.json");
    await writeFile(fixture, JSON.stringify({ steps: { 1: { "*": { answer: "yes" } }, 2: { judge: { answer: "verdict" } } } }));
    const { config, steps, state } = await saved(f, [script, "--fixture", fixture, "--models", `${OPUS}@low`, "--judge", "off", "--wall-minutes", "7"]);
    assert.equal(state, "done");
    assert.deepEqual([config.effort, "judge" in config], ["medium", false]);
    assert.equal(steps[0]!.members[SOL]!.member.effort, "medium");
    assert.equal(steps[0]!.judge, undefined);
    const { state: judged, member } = steps[1]!.judge!;
    assert.deepEqual([judged, member.model, member.effort, member.wallMinutes], ["done", "claude-opus-5-6", "medium", 7]);
  });
});

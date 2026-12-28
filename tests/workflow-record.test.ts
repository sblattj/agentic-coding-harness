// What a prompt run leaves for its reader: the effort that was really used, a
// sign of life while it works, answers that point at saved files, and the main
// result apart from the rest. Offline: made-up hosts on PATH, in a throwaway HOME.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, it, type TestContext } from "node:test";
import { runLife } from "../src/workflow/live.ts";
import type { WorkflowRun } from "../src/workflow/run.ts";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../", import.meta.url));
const cli = join(repo, "src", "cli", "ach.ts");
const prefix = process.versions.bun ? [cli] : ["--import", import.meta.resolve("tsx"), cli];
const OPUS = "claude:claude-opus-5-6";
const FILE = "claude-claude-opus-5-6";
const posix = { skip: process.platform === "win32" };

// A made-up claude. ACH_TEST_PLAN says what it does; it never writes outside the test's own HOME.
const CLAUDE = `const fs = require("fs"), path = require("path");
const root = process.env.ACH_TEST_ROOT, home = process.env.HOME;
if (!root || !home.startsWith(root + path.sep)) { console.error("stand-in: HOME is not the test's own"); process.exit(9); }
const plan = JSON.parse(process.env.ACH_TEST_PLAN);
const args = process.argv.slice(2), model = args[args.indexOf("--model") + 1], cwd = process.cwd();
const id = "11111111-2222-4333-8444-555555555555", usage = { input_tokens: 3, output_tokens: 2 };
const say = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
say({ type: "system", subtype: "init", session_id: id, model, tools: [] });
for (const [name, text] of Object.entries(plan.files || {})) {
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, text);
}
const answer = plan.answer.replaceAll("{cwd}", cwd).replaceAll("{url}", encodeURI(cwd));
for (const [folder, lines] of Object.entries(plan.records || {})) {
  const at = path.join(home, ".claude", "projects", folder);
  fs.mkdirSync(at, { recursive: true });
  fs.writeFileSync(path.join(at, id + ".jsonl"), lines.map((line) => JSON.stringify({ type: "assistant", sessionId: id, cwd, isSidechain: false, ...line, message: { role: "assistant", model, ...line.message } }) + "\\n").join(""));
}
const finish = () => {
  say({ type: "assistant", session_id: id, message: { id: "m1", role: "assistant", model, content: [{ type: "text", text: answer }], usage } });
  say({ type: "result", subtype: "success", is_error: false, session_id: id, result: answer, num_turns: 1, duration_ms: 1, usage,
    modelUsage: { [model]: { inputTokens: 3, outputTokens: 2 }, ...plan.alsoUsed } });
  process.exit(0);
};
const go = path.join(root, "go");
if (!plan.wait) finish();
else setInterval(() => { if (fs.existsSync(go) || !fs.existsSync(root)) finish(); }, 20);
`;

interface Plan {
  answer: string;
  files?: Record<string, string>;
  records?: Record<string, Record<string, unknown>[]>;
  alsoUsed?: Record<string, unknown>;
  /** Say one line, then nothing until the test lets it finish. */
  wait?: boolean;
}

async function setup(t: TestContext) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "ach-record-test-")));
  const home = join(cwd, "home"), bin = join(cwd, "bin"), project = join(cwd, "project"), runs = join(cwd, "saved runs"), temp = join(cwd, "temp dir");
  for (const folder of [home, bin, project, temp]) await mkdir(folder);
  const go = () => writeFile(join(cwd, "go"), "");
  t.after(async () => {
    await go();
    await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await writeFile(join(bin, "claude"), `#!${process.execPath}\n${CLAUDE}`);
  await chmod(join(bin, "claude"), 0o755);
  const guard = join(repo, "tests", "support", "no-network.mjs");
  const env: Record<string, string> = {
    HOME: home, PATH: bin, TMPDIR: temp, ACH_TEST_ROOT: cwd, AGENTIC_CODING_HARNESS_STATE_DIR: join(cwd, "state"),
    AGENTIC_CODING_HARNESS_WORKFLOW_RUN_DIR: runs,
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
  const start = async (plan: Plan, args: string[] = [], more: Record<string, string> = {}) => {
    const done = await ach(["workflow", "--prompt", "Make it", "--models", `${OPUS}@medium`, "--judge", "off", "--no-check", "--files", ...args],
      { ...more, ACH_TEST_PLAN: JSON.stringify(plan) });
    const dir = /^Artifacts: (.+)$/m.exec(done.stdout)?.[1];
    assert.ok(dir, done.stderr || done.stdout);
    return { ...done, dir, id: /^Run ID: (.+)$/m.exec(done.stdout)![1]! };
  };
  const load = async (dir: string) => JSON.parse(await readFile(join(dir, "run.json"), "utf8")) as WorkflowRun;
  /** A finished foreground run with everything a reader opens. */
  const ask = async (plan: Plan, args: string[] = []) => {
    const done = await start(plan, args);
    const run = await load(done.dir);
    const member = run.steps[0]!.members[OPUS]!;
    assert.equal(member.state, "done", member.reason);
    const answers = join(done.dir, "step-1", "answers");
    return {
      ...done, run, member, files: join(done.dir, "step-1", "files", FILE),
      answer: await readFile(join(answers, `${FILE}.md`), "utf8"),
      raw: await readFile(join(answers, `${FILE}.raw.md`), "utf8").catch(() => undefined),
      html: await readFile(join(done.dir, "report.html"), "utf8"),
    };
  };
  const status = (id: string, ...args: string[]) => ach(["workflow", "status", id, ...args]);
  return { cwd, project, runs, temp, ach, start, ask, load, status, go };
}

async function until<T>(what: string, read: () => Promise<T | undefined | false>): Promise<T> {
  for (const end = Date.now() + 45_000; Date.now() < end; await new Promise((done) => setTimeout(done, 50))) {
    const value = await read();
    if (value) return value;
  }
  throw new Error(`Timed out: ${what}`);
}

describe("the effort claude really used", posix, () => {
  it("comes from that run's own session record, not from what was asked for", async (t) => {
    const f = await setup(t);
    const { member, html } = await f.ask({ answer: "Blue", records: { one: [
      { effort: "high" }, { effort: "low", isSidechain: true }, { effort: "max", message: { model: "claude-haiku-5-5" } },
    ] } });
    assert.equal(member.member.effort, "medium");
    assert.deepEqual(member.observed!.efforts, ["high"]);
    assert.equal(member.observed!.effortSource, "host record");
    assert.match(html, /claude-opus-5-6, high \(host stream; effort from the host record\)/);
  });
  it("is `not reported` when there is no record, or none that is this run's for sure", async (t) => {
    const f = await setup(t);
    const records: [string, Plan["records"]][] = [
      ["no record", {}],
      ["another folder", { one: [{ effort: "medium", cwd: "/somewhere/else" }] }],
      ["another session", { one: [{ effort: "medium", sessionId: "other" }] }],
      ["a record without an effort", { one: [{}] }],
    ];
    for (const [name, plan] of records) {
      const { member, html } = await f.ask({ answer: "Blue", records: plan });
      assert.equal(member.observed!.efforts, undefined, name);
      assert.equal(member.observed!.effortSource, "not reported", name);
      assert.match(html, /claude-opus-5-6, effort not reported \(host stream\)/, name);
      await rm(join(f.cwd, "home", ".claude"), { recursive: true, force: true });
    }
    const { member } = await f.ask({ answer: "Blue", records: { one: [{ effort: "medium" }], two: [{ effort: "medium" }] } });
    assert.equal(member.observed!.effortSource, "not reported", "two records with one id");
  });
  it("says what a second model did only when claude says so", async (t) => {
    const f = await setup(t);
    const { member, html } = await f.ask({ answer: "Blue", alsoUsed: {
      "claude-haiku-5-5": { inputTokens: 9, outputTokens: 1, webSearchRequests: 2 }, "claude-sonnet-5-6": { inputTokens: 1, outputTokens: 1, webSearchRequests: 0 },
    } });
    assert.deepEqual(member.observed!.models, ["claude-opus-5-6", "claude-haiku-5-5", "claude-sonnet-5-6"]);
    assert.deepEqual(member.observed!.others, [{ model: "claude-haiku-5-5", webSearches: 2 }, { model: "claude-sonnet-5-6" }]);
    assert.match(html, /also claude-haiku-5-5 \(2 web searches\), claude-sonnet-5-6</);
  });
});

describe("a sign of life", posix, () => {
  it("logs each running member on an interval and shows a silent one as quiet", async (t) => {
    const f = await setup(t);
    const { dir, id } = await f.start({ answer: "Blue", wait: true }, ["--background"], { ACH_WORKFLOW_PROGRESS_MS: "300" });
    const log = await until("two progress lines", async () => {
      const text = await readFile(join(dir, "worker.log"), "utf8");
      return (text.match(/^Step 1 claude:claude-opus-5-6: quiet, .*$/gm)?.length ?? 0) >= 2 && text;
    });
    assert.match(log, /^Step 1 claude:claude-opus-5-6: quiet, no output for \d+ s \(\d+ s so far\)$/m);
    const { stdout } = await f.status(id);
    assert.match(stdout, /claude:claude-opus-5-6\trunning\t\d+ ms\tquiet, no output for \d+ s/);
    assert.doesNotMatch(stdout, /last output/);
    await f.go();
    await until("the end", async () => (await f.load(dir)).state === "done");
    const { stdout: after } = await f.status(id);
    assert.match(after, /claude:claude-opus-5-6\tdone\t\d+ ms/);
    assert.doesNotMatch(after, /quiet|last output/);
  });
  it("says when a member last did something, and adds fields to the JSON without changing others", async (t) => {
    const f = await setup(t);
    const { dir, id } = await f.start({ answer: "Blue", wait: true }, ["--background"]);
    const line = await until("the first output", async () => /^ {2}claude:claude-opus-5-6\trunning\t\d+ ms\tlast output \d+ s ago$/m.exec((await f.status(id)).stdout)?.[0]);
    assert.ok(line);
    const shown = JSON.parse((await f.status(id, "--json")).stdout) as WorkflowRun & { live: { worker: string; members: Record<string, { activity: string; elapsedMs: number; quietMs: number }> } };
    assert.equal(shown.state, "running");
    assert.equal(shown.steps[0]!.members[OPUS]!.state, "running");
    assert.equal(shown.live.worker, "alive");
    assert.equal(shown.live.members[`1/${OPUS}`]!.activity, "active");
    assert.equal("live" in await f.load(dir), false);
    await f.go();
    await until("the end", async () => (await f.load(dir)).state === "done");
    assert.equal("live" in JSON.parse((await f.status(id, "--json")).stdout), false);
  });
  it("does not show a member as running once its worker is gone", async (t) => {
    const f = await setup(t);
    const { dir, id } = await f.start({ answer: "Blue", wait: true }, ["--background"]);
    await until("the first output", async () => (await f.load(dir)).steps[0]?.members[OPUS]?.state === "running");
    const { worker } = await f.load(dir);
    assert.ok(worker, "the run record names its worker");
    process.kill(worker.pid, "SIGKILL");
    const { stdout } = await until("the worker's end", async () => {
      const shown = await f.status(id);
      return !/\trunning\t/.test(shown.stdout) && shown;
    });
    assert.match(stdout, /^Workflow \S+: stopped \(/m);
    assert.match(stdout, /claude:claude-opus-5-6\tstopped\t\d+ ms\tits worker process is gone/);
    const { live } = JSON.parse((await f.status(id, "--json")).stdout) as { live: { worker: string; members: Record<string, { activity: string }> } };
    assert.deepEqual([live.worker, live.members[`1/${OPUS}`]!.activity], ["gone", "stopped"]);
    const { code, stderr } = await f.ach(["workflow", "cancel", id]);
    assert.notEqual(code, 0);
    assert.match(stderr, /has already stopped/);
  });
});

describe("paths in an answer", posix, () => {
  it("point at the saved copies, and the raw answer stays as it was", async (t) => {
    const f = await setup(t);
    const { answer, raw, member, files, html, stdout } = await f.ask({
      files: { "my page.html": "<p>", "page.html": "<p>", "old/page.html": "<p>old" },
      answer: "Open [the page](file://{url}/my%20page.html), `{cwd}/page.html` or {cwd}/old/page.html. Also [here](./page.html).\nNot kept: `{cwd}/gone.csv`, {cwd}/page.html.bak, [log]({url}/run.log).",
    });
    const url = encodeURI(files);
    assert.ok(answer.startsWith(
      `Open [the page](file://${url}/my%20page.html), \`${files}/page.html\` or ${files}/old/page.html. Also [here](${url}/page.html).\n`), answer);
    assert.match(answer, /gone\.csv` \(not saved\), \S.*page\.html\.bak \(not saved\), \[log\]\(\S+\/run\.log\) \(not saved\)\./);
    assert.ok(raw, "the raw answer is saved");
    assert.equal(raw, member.value);
    assert.match(raw, /ach-prompt-\w+\/my%20page\.html\)/);
    assert.equal(raw.includes("(not saved)"), false);
    assert.equal(member.answerFiles!.raw, `step-1/answers/${FILE}.raw.md`);
    assert.equal(member.answerFiles!.answer, `step-1/answers/${FILE}.md`);
    assert.match(html, new RegExp(`href="step-1/answers/${FILE}\\.raw\\.md"`));
    assert.ok(stdout.includes(join(files, "page.html")));
  });
});

describe("the main result and the extras", posix, () => {
  const files = { "page.html": "<p>", "notes/a.txt": "a", "notes/b.py": "b" };
  it("are told apart by the prompt, then by the answer, and every file is kept", async (t) => {
    const f = await setup(t);
    const { member, stdout, html, answer, files: saved, id } = await f.ask({ files, answer: "Done, see page.html" });
    const { collected } = member;
    assert.deepEqual(collected!.files.map(({ path }) => path), ["notes/a.txt", "notes/b.py", "page.html"]);
    for (const { path } of collected!.files) assert.ok(existsSync(join(saved, path)), path);
    assert.deepEqual([collected!.main, collected!.extras, collected!.mainFrom], [["page.html"], ["notes/a.txt", "notes/b.py"], "answer"]);
    for (const shown of [stdout, (await f.status(id)).stdout]) {
      assert.match(shown, /^ +main result: .*\/page\.html$/m);
      assert.match(shown, /^ +extras: 2 files in .*$/m);
    }
    assert.match(html, /Main result[^]*page\.html[^]*Extras · 2 files[^]*notes\/a\.txt/);
    assert.match(answer, /Main result: [^]*page\.html[^]*Extras: 2 files/);

    const asked = await f.ask({ files, answer: "Notes in notes/a.txt" }, ["--prompt", "Save it as page.html"]);
    assert.deepEqual([asked.member.collected!.main, asked.member.collected!.mainFrom], [["page.html"], "prompt"]);
  });
  it("are one list when nothing tells them apart", async (t) => {
    const f = await setup(t);
    const { member, stdout, html, answer } = await f.ask({ files, answer: "All done" });
    assert.deepEqual([member.collected!.main, member.collected!.extras, member.collected!.mainFrom], [undefined, undefined, "unknown"]);
    for (const shown of [stdout, html, answer]) assert.match(shown, /main result: not clear/i);
    for (const path of Object.keys(files)) assert.ok(answer.includes(path), path);
  });
  it("leave a run saved by an older version readable", async (t) => {
    const f = await setup(t);
    const { dir, id } = await f.ask({ files, answer: "Done, see page.html" });
    const old = await f.load(dir) as unknown as Record<string, any>;
    delete old.worker;
    const member = old.steps[0].members[OPUS];
    for (const key of ["main", "extras", "mainFrom"]) delete member.collected[key];
    for (const key of ["answerFiles", "lastActivityAt"]) delete member[key];
    member.observed = { models: ["claude-opus-5-6"], source: "host stream" };
    await writeFile(join(dir, "run.json"), JSON.stringify(old));
    const shown = await f.status(id);
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(shown.stdout, /claude:claude-opus-5-6\tdone/);
    assert.match(shown.stdout, /files: 3 in /);
    assert.deepEqual(JSON.parse((await f.status(id, "--json")).stdout), old);
    // Still marked running by a version that wrote no worker: neither alive nor gone.
    old.state = member.state = "running";
    delete old.finishedAt, delete old.exitCode, delete member.elapsedMs;
    await writeFile(join(dir, "run.json"), JSON.stringify(old));
    assert.match((await f.status(id)).stdout, /claude:claude-opus-5-6\trunning\t\d+ ms\tlast activity unknown/);
  });
});

describe("what the worker's record says", () => {
  const record = (worker: WorkflowRun["worker"]) => ({ id: "x", state: "running", runDir: "/x", steps: [{ number: 1, members: { [OPUS]: { state: "running", startedAt: 1000 } } }], ...(worker ? { worker } : {}) }) as unknown as WorkflowRun;

  it("does not call a process that only has the same number alive", () => {
    const now = 100_000_000;
    const life = (silentMs: number) => runLife(record({ pid: process.pid, aliveAt: now - silentMs, quietAfterMs: 60_000 }), now)!;
    assert.equal(life(5000).worker, "alive");
    assert.equal(life(86_400_000).worker, "unknown");
    assert.equal(life(86_400_000).members[`1/${OPUS}`]!.activity, "unknown");
    assert.equal(runLife(record(undefined), now)!.worker, "unknown");
  });
});

describe("a file the prompt came with", () => {
  it("is linked, not marked as missing", posix, async (t) => {
    const f = await setup(t);
    await writeFile(join(f.project, "input.csv"), "a,b\n");
    const { dir, answer } = await f.ask({ answer: "From [the data](./input.csv) and {cwd}/input.csv" }, ["--attach", "input.csv"]);
    const copy = join(dir, "attachments", "input.csv");
    assert.ok(answer.startsWith(`From [the data](${encodeURI(copy)}) and ${copy}`), answer);
    assert.match(answer, /None, the model left no files in its work folder/);
  });
});

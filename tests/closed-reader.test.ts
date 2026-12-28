// A reader that closes early (`ach ... --json | head -1`) ends the command
// quietly. Any other write error is still reported.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { handleStdioErrors } from "../src/cli/stdio-flush.ts";

const cli = fileURLToPath(new URL("../src/cli/ach.ts", import.meta.url));
const prefix = process.versions.bun ? [cli] : ["--import", import.meta.resolve("tsx"), cli];
const box = mkdtempSync(join(tmpdir(), "ach-closed-reader-"));
after(() => rmSync(box, { recursive: true, force: true }));
const id = "11111111-2222-4333-8444-555555555555";
const runs = join(box, "runs");
mkdirSync(join(runs, id), { recursive: true });
writeFileSync(join(runs, id, "run.json"), JSON.stringify({
  id, runDir: join(runs, id), cwd: box, config: {}, panel: [], options: {}, state: "done", exitCode: 0, phase: null,
  createdAt: 1, startedAt: 1, finishedAt: 2, steps: [], error: "x".repeat(4 * 1024 * 1024),
}));

/** Runs ach and closes its output: at once, or after the first bytes. */
function run(args: string[], close: "at once" | "after some" | "never", stdout: "pipe" | number = "pipe"): Promise<{ code: number | null; signal: string | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...prefix, ...args], {
      cwd: box, env: { PATH: process.env.PATH, HOME: box, TMPDIR: box, AGENTIC_CODING_HARNESS_STATE_DIR: join(box, "state") }, stdio: ["ignore", stdout, "pipe"],
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    let stderr = "";
    child.stderr!.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
    if (close === "at once") child.stdout!.destroy();
    else if (close === "after some") child.stdout!.once("data", () => child.stdout!.destroy());
    child.once("error", reject);
    child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stderr }); });
  });
}

describe("a reader that closes early", { skip: process.platform === "win32" }, () => {
  const status = ["workflow", "status", id, "--run-dir", runs];
  const cases: [string, string[], "at once" | "after some"][] = [
    ["workflow status --json", [...status, "--json"], "at once"],
    ["workflow status --json, part read", [...status, "--json"], "after some"],
    ["workflow status", status, "after some"],
    ["workflow models --json", ["workflow", "models", "--json", "--mock"], "at once"],
    ["stats --json", ["stats", "--json", "--state-only"], "at once"],
    ["dash --json", ["dash", "--json", "--all", "--state-only"], "at once"],
    ["--help", ["--help"], "at once"],
  ];
  for (const [name, args, close] of cases) {
    it(`ends ${name} quietly`, async () => {
      assert.deepEqual(await run(args, close), { code: 0, signal: null, stderr: "" });
    });
  }
  it("keeps the exit code of a command that was done", async () => {
    const failedId = id.replaceAll("1", "2"), dir = join(runs, failedId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(runs, id, "run.json"), "utf8")), id: failedId, runDir: dir, state: "error", exitCode: 3 }));
    assert.deepEqual(await run(["workflow", "status", failedId, "--run-dir", runs, "--json"], "after some"), { code: 3, signal: null, stderr: "" });
  });
  it("stops a workflow in the foreground in order, without a word", async () => {
    const fixture = join(box, "slow.json"), own = join(box, "foreground");
    writeFileSync(fixture, JSON.stringify({ steps: { 1: { "*": { answer: "late", delayMs: 30_000 } } } }));
    const startedAt = Date.now();
    const { code, stderr } = await run(["workflow", "--prompt", "Hi", "--mock", "--fixture", fixture, "--models", "claude:claude-opus-5-6", "--judge", "off", "--run-dir", own], "at once");
    assert.deepEqual([code, stderr], [130, ""]);
    assert.ok(Date.now() - startedAt < 25_000, "it does not wait for the answer");
    const saved = JSON.parse(readFileSync(join(own, readdirSync(own)[0]!, "run.json"), "utf8")) as { state: string };
    assert.equal(saved.state, "cancelled");
  });
  it("still reports a full disk", { skip: process.platform === "linux" ? false : "needs /dev/full" }, async () => {
    const full = openSync("/dev/full", "w");
    try {
      const { code, stderr } = await run([...status, "--json"], "never", full);
      assert.notEqual(code, 0);
      assert.match(stderr, /ENOSPC/);
    } finally { closeSync(full); }
  });
});

describe("handleStdioErrors", () => {
  function streams() {
    const said: string[] = [], exits: number[] = [];
    const make = () => Object.assign(new EventEmitter(), { write: (text: string) => { said.push(text); return true; } }) as unknown as NodeJS.WriteStream;
    const stdout = make(), stderr = make();
    let stops = 0, fails = 0;
    const options = { stdout, stderr, exit: (code: number) => { exits.push(code); }, stop: () => { stops += 1; return true; }, fail: () => { fails += 1; } };
    return { stdout, stderr, said, exits, options, stops: () => stops, fails: () => fails };
  }
  const failure = (code: string) => Object.assign(new Error(`write ${code}`), { code });

  it("reports a write error that is not a closed reader, once", () => {
    const f = streams();
    handleStdioErrors({ ...f.options, stop: () => false });
    f.stdout.emit("error", failure("ENOSPC"));
    f.stdout.emit("error", failure("ENOSPC"));
    assert.deepEqual(f.exits, [1]);
    assert.equal(f.said.length, 1);
    assert.match(f.said[0]!, /cannot write the output: write ENOSPC/);
  });
  it("stops a command's work on such an error too, and still fails it", () => {
    const f = streams();
    handleStdioErrors(f.options);
    f.stdout.emit("error", failure("EIO"));
    f.stderr.emit("error", failure("EIO"));
    assert.deepEqual([f.stops(), f.fails(), f.exits, f.said.length], [1, 1, [], 1]);
  });
  it("makes the process fail whatever code its clean-up ends with", { skip: process.platform === "win32" }, async () => {
    const script = join(box, "fails.mjs");
    writeFileSync(script, `import { handleStdioErrors } from ${JSON.stringify(new URL("../src/cli/stdio-flush.ts", import.meta.url).href)};
handleStdioErrors();
process.on("SIGTERM", () => { console.error("cleaned up"); process.exit(0); });
process.stdout.emit("error", Object.assign(new Error("write EIO"), { code: "EIO" }));
`);
    const { code, stderr } = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [...prefix.slice(0, -1), script], { stdio: ["ignore", "ignore", "pipe"] });
      let text = "";
      child.stderr.setEncoding("utf8").on("data", (more: string) => { text += more; });
      child.once("error", reject).once("close", (code) => resolve({ code, stderr: text }));
    });
    assert.deepEqual([code, stderr], [1, "harness: cannot write the output: write EIO\ncleaned up\n"]);
  });
  it("lets a command that knows how to stop do so, and says nothing", () => {
    const f = streams();
    handleStdioErrors(f.options);
    f.stdout.emit("error", failure("EPIPE"));
    f.stdout.emit("error", failure("EPIPE"));
    assert.deepEqual([f.stops(), f.exits, f.said], [1, [], []]);
  });
  it("asks again before it leaves: the work may have begun just after the reader left", async () => {
    for (const [answers, exits] of [[[false, true], []], [[false, false], [0]]] as const) {
      const f = streams(), left = [...answers];
      handleStdioErrors({ ...f.options, stop: () => left.shift()! });
      f.stdout.emit("error", failure("EPIPE"));
      await new Promise((done) => setTimeout(done, 20));
      assert.deepEqual([left, f.exits, f.said], [[], exits, []]);
    }
  });
  it("goes on when only stderr has no reader", () => {
    const f = streams();
    handleStdioErrors(f.options);
    f.stderr.emit("error", failure("EPIPE"));
    assert.deepEqual([f.stops(), f.exits, f.said], [0, [], []]);
  });
});

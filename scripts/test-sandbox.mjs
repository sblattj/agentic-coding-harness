#!/usr/bin/env node
// Runs the test suite inside a throwaway HOME (#274). Runtime-neutral: it runs
// under Bun or Node and launches either runner.
//
//   bun  scripts/test-sandbox.mjs bun  [flags] [files...]   (bun test --parallel; `bun run test`)
//   node scripts/test-sandbox.mjs node [flags] [files...]   (node:test via tsx; `npm run test:node`)
//
// With no files it runs the whole suite (tests/*.test.ts, src/adapters/*.test.ts).
//
// Why a launcher and not a preload: Bun's os.homedir() reads HOME once at
// process start and ignores a later process.env.HOME change, so the sandbox
// has to be in the environment the runner is STARTED with. Everything that
// defaults under the home (the state dir ~/.agentic-coding-harness, the user
// config ~/.config/agentic-coding-harness) then lands in the sandbox, and a
// test can no longer write the developer's real files.
//
// tests/support/sandbox-guard.mjs is preloaded by both runners and aborts a
// run that did not come through here (a bare `bun test tests/x.test.ts`).
//
// Env: ACH_TEST_KEEP_HOME=1 keeps the sandbox dir and prints its path.
// ACH_TEST_PARALLEL=N sets the bun worker count (default: CPU cores).
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const [runner, ...rest] = process.argv.slice(2);
if (runner !== "bun" && runner !== "node") {
  process.stderr.write("usage: test-sandbox.mjs bun|node [flags] [files...]\n");
  process.exit(2);
}
// A word that names a test file (a .ts/.js path, or any existing path) runs
// only those files. Everything else goes to the runner in order, so a flag's
// value can follow it as its own word (`-t homeDir`) or after `=`.
const isTestPath = (a) => !a.startsWith("-") && (/\.[cm]?[jt]sx?$/.test(a) || existsSync(resolve(root, a)));
const args0 = rest.filter((a) => a !== "--");
const passthrough = args0.filter((a) => !isTestPath(a));
const explicit = args0.filter(isTestPath);

// The suite: the same file list for both runners, so their counts match.
const glob = (dir) =>
  readdirSync(join(root, dir))
    .filter((f) => f.endsWith(".test.ts"))
    .sort()
    .map((f) => `./${dir}/${f}`);
const files = explicit.length > 0 ? explicit.map((f) => (f.startsWith(".") || f.startsWith("/") ? f : `./${f}`)) : [...glob("tests"), ...glob("src/adapters")];

const box = mkdtempSync(join(tmpdir(), "ach-test-home-"));
const env = { ...process.env, HOME: box, USERPROFILE: box, XDG_CONFIG_HOME: join(box, ".config"), XDG_DATA_HOME: join(box, ".local", "share"), XDG_STATE_HOME: join(box, ".local", "state"), ACH_TEST_SANDBOX: box };
// XDG_CACHE_HOME is left as the caller had it: ach keeps nothing there, and
// Bun's transpiler cache lives there, so a sandboxed one starts every run cold.
// A caller's state dir would point the tests at real state again.
delete env.AGENTIC_CODING_HARNESS_STATE_DIR;

const timeout = "300000";
const [cmd, args] =
  runner === "bun"
    ? [process.env.ACH_TEST_BUN ?? "bun", ["test", `--parallel${process.env.ACH_TEST_PARALLEL ? `=${process.env.ACH_TEST_PARALLEL}` : ""}`, `--timeout=${timeout}`, ...passthrough, ...files]]
    : [process.versions.bun === undefined ? process.execPath : "node", [join(root, "node_modules", "tsx", "dist", "cli.mjs"), "--import", "./tests/support/sandbox-guard.mjs", "--import", "./tests/support/spawn-timeout.mjs", "--test", `--test-timeout=${timeout}`, ...passthrough, ...files]];

const child = spawn(cmd, args, { cwd: root, env, stdio: "inherit" });
// The child shares the terminal's process group, so Ctrl-C already reached it;
// forward SIGINT only if it is still running a moment later (a `kill -INT` of
// this process alone). SIGTERM and SIGHUP go straight through.
let exited = false;
process.on("SIGINT", () => setTimeout(() => { if (!exited) child.kill("SIGINT"); }, 500).unref());
for (const sig of ["SIGTERM", "SIGHUP"]) process.on(sig, () => child.kill(sig));
child.on("error", (err) => {
  process.stderr.write(`test-sandbox: could not start ${cmd}: ${err.message}\n`);
  process.exitCode = 127;
});
child.on("close", (code, signal) => {
  exited = true;
  if (process.env.ACH_TEST_KEEP_HOME === "1") process.stderr.write(`test-sandbox: kept ${box}\n`);
  else rmSync(box, { recursive: true, force: true });
  // A child killed by a signal exits as the shell reports it: 128 + its number.
  process.exitCode = process.exitCode ?? (code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 0));
});

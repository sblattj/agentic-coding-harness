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
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const [runner, ...rest] = process.argv.slice(2);
if (runner !== "bun" && runner !== "node") {
  process.stderr.write("usage: test-sandbox.mjs bun|node [flags] [files...]\n");
  process.exit(2);
}
// A bare word is a test file (run only those); a flag goes to the runner as is,
// so give a flag's value with `=` (`--test-name-pattern=foo`).
const args0 = rest.filter((a) => a !== "--");
const passthrough = args0.filter((a) => a.startsWith("-"));
const explicit = args0.filter((a) => !a.startsWith("-"));

// The suite: the same file list for both runners, so their counts match.
const glob = (dir) =>
  readdirSync(join(root, dir))
    .filter((f) => f.endsWith(".test.ts"))
    .sort()
    .map((f) => `./${dir}/${f}`);
const files = explicit.length > 0 ? explicit.map((f) => (f.startsWith(".") || f.startsWith("/") ? f : `./${f}`)) : [...glob("tests"), ...glob("src/adapters")];

const box = mkdtempSync(join(tmpdir(), "ach-test-home-"));
const env = { ...process.env, HOME: box, USERPROFILE: box, XDG_CONFIG_HOME: join(box, ".config"), XDG_DATA_HOME: join(box, ".local", "share"), XDG_STATE_HOME: join(box, ".local", "state"), XDG_CACHE_HOME: join(box, ".cache"), ACH_TEST_SANDBOX: box };
// A caller's state dir would point the tests at real state again.
delete env.AGENTIC_CODING_HARNESS_STATE_DIR;

const timeout = "300000";
const [cmd, args] =
  runner === "bun"
    ? [process.env.ACH_TEST_BUN ?? "bun", ["test", `--parallel${process.env.ACH_TEST_PARALLEL ? `=${process.env.ACH_TEST_PARALLEL}` : ""}`, `--timeout=${timeout}`, ...passthrough, ...files]]
    : [process.versions.bun === undefined ? process.execPath : "node", [join(root, "node_modules", "tsx", "dist", "cli.mjs"), "--import", "./tests/support/sandbox-guard.mjs", "--import", "./tests/support/spawn-timeout.mjs", "--test", `--test-timeout=${timeout}`, ...passthrough, ...files]];

const child = spawn(cmd, args, { cwd: root, env, stdio: "inherit" });
const forward = (sig) => () => child.kill(sig);
process.on("SIGINT", forward("SIGINT"));
process.on("SIGTERM", forward("SIGTERM"));
child.on("error", (err) => {
  process.stderr.write(`test-sandbox: could not start ${cmd}: ${err.message}\n`);
  process.exitCode = 127;
});
child.on("close", (code, signal) => {
  if (process.env.ACH_TEST_KEEP_HOME === "1") process.stderr.write(`test-sandbox: kept ${box}\n`);
  else rmSync(box, { recursive: true, force: true });
  process.exitCode = process.exitCode ?? (code ?? (signal ? 1 : 0));
});

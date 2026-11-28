// Preloaded by both test runners (bunfig.toml [test] preload, and --import in
// scripts/test-sandbox.mjs for node:test). Refuses to run a test file outside
// the HOME sandbox that scripts/test-sandbox.mjs sets up (#274): without it, a
// test that writes under the home (user config, the default state dir) writes
// the developer's real files. Under Bun this cannot be repaired in-process,
// because Bun's os.homedir() ignores a HOME changed after start.
import { homedir, tmpdir } from "node:os";
import { isAbsolute, relative } from "node:path";

const box = process.env.ACH_TEST_SANDBOX;
const inside = (p) => {
  if (typeof p !== "string" || p === "") return false;
  const r = relative(box, p);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
};

const problems = [];
if (!box) problems.push("ACH_TEST_SANDBOX is not set");
else {
  if (!inside(homedir())) problems.push(`os.homedir() is ${homedir()}, outside the sandbox ${box}`);
  if (!inside(process.env.HOME)) problems.push(`HOME is ${process.env.HOME}, outside the sandbox ${box}`);
  const state = process.env.AGENTIC_CODING_HARNESS_STATE_DIR;
  const underTmp = (p) => { const r = relative(tmpdir(), p); return !r.startsWith("..") && !isAbsolute(r); };
  if (state !== undefined && state !== "" && !inside(state) && !underTmp(state))
    problems.push(`AGENTIC_CODING_HARNESS_STATE_DIR is ${state}, outside the sandbox`);
}

if (problems.length > 0) {
  process.stderr.write(
    `\nsandbox-guard: refusing to run tests outside the HOME sandbox (#274):\n  - ${problems.join("\n  - ")}\n` +
      "Run the suite with `bun run test` (Bun) or `npm run test:node` (Node), or one file with\n" +
      "`bun run test tests/<file>.test.ts` / `npm run test:node -- tests/<file>.test.ts`.\n\n",
  );
  process.exit(1);
}

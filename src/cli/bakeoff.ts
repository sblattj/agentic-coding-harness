// `ach bakeoff <plan.json>` (#281): methods x builders x runs against one
// frozen contract. The engine is src/bakeoff/engine.ts; docs/BAKEOFF.md.
import { parseArgs } from "node:util";

import { BAKEOFF_PHASES, bakeoffExitCode, runBakeoff, type BakeoffPhase } from "../bakeoff/engine.ts";
import { loadPlan, planCells } from "../bakeoff/plan.ts";
import { stateDir as defaultStateDir } from "../core/store.ts";
import { HarnessError } from "../core/types.ts";
import { createMatrixDriver } from "./trial-matrix.ts";

export const BAKEOFF_USAGE = `usage: ach bakeoff <plan.json> [--dry-run] [--only <cellId>]... [--phase build|review|page]... [--json]
  --dry-run          print every cell (repo path, method version source, prompt file, launch:
                     agent / model / effort / wallMs / env keys) and launch nothing
  --only <cellId>    run only this cell (method:builder:runN); repeatable
  --phase <phase>    build | review | page; repeatable; default all three
  --json             print the result (or the dry-run list) as JSON on stdout
  -h, --help         this help
exit: 0 every selected cell finished with outcome done (and every judge succeeded, when review ran); 1 otherwise; 2 usage error. See docs/BAKEOFF.md.`;

function usage(msg: string): HarnessError {
  return new HarnessError(`${msg}\n${BAKEOFF_USAGE}`, "USAGE", 2);
}

export async function cmdBakeoff(argv: string[]): Promise<number> {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        "dry-run": { type: "boolean", default: false },
        only: { type: "string", multiple: true },
        phase: { type: "string", multiple: true },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    throw usage(`ach bakeoff: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (args.values.help) {
    process.stdout.write(BAKEOFF_USAGE + "\n");
    return 0;
  }
  if (args.positionals.length !== 1) throw usage("ach bakeoff: expected exactly one <plan.json>");
  const phases = (args.values.phase ?? []).map((p) => {
    if (!(BAKEOFF_PHASES as readonly string[]).includes(p)) throw usage(`ach bakeoff: --phase must be build, review or page (got '${p}')`);
    return p as BakeoffPhase;
  });
  const planPath = args.positionals[0]!;
  const plan = loadPlan(planPath);
  const json = args.values.json;
  const log = (line: string): void => {
    (json ? process.stderr : process.stdout).write(line + "\n");
  };
  const dryRun = args.values["dry-run"];
  let driver;
  const state = defaultStateDir();
  if (!dryRun) {
    // The claude adapter reads this from process.env, not RunSpec.env (src/adapters/claude.ts useDefaultClaudeConfig).
    process.env.AGENTIC_CODING_HARNESS_DEFAULT_CLAUDE_CONFIG = "1";
    const agents = [...new Set([...planCells(plan).map((c) => c.builder.agent), plan.judge.agent])];
    driver = await createMatrixDriver(agents, state);
  }
  const out = await runBakeoff(plan, {
    planPath,
    ...(driver !== undefined ? { driver } : {}),
    dryRun,
    ...(args.values.only !== undefined ? { only: args.values.only } : {}),
    ...(phases.length > 0 ? { phases } : {}),
    log,
    stateDir: state,
  });
  const code = bakeoffExitCode(out);
  if (json) {
    process.stdout.write(
      JSON.stringify(
        out.dryRun !== undefined
          ? { dryRun: true, outDir: out.outDir, cells: out.dryRun }
          : { dryRun: false, outDir: out.outDir, exitCode: code, cells: out.cells.map((c) => ({ cellId: c.cellId, outcome: c.outcome, attempts: c.attempts.length, acceptance: c.acceptance ? `${c.acceptance.passed}/${c.acceptance.total}` : null, smoke: c.smoke ? `${c.smoke.passed}/${c.smoke.total}` : null, ...(c.warnings !== undefined ? { warnings: c.warnings } : {}) })), ...(out.reviewRan === true ? { reviewIncomplete: out.results?.reviewIncomplete ?? [] } : {}), ...(out.results?.maxTokens !== undefined ? { tokensSpent: out.results.tokensSpent, maxTokens: out.results.maxTokens, budgetStopped: out.results.budgetStopped === true } : {}), missing: out.selected.filter((id) => !out.cells.some((c) => c.cellId === id)) },
        null,
        2,
      ) + "\n",
    );
  } else if (out.dryRun === undefined) {
    for (const id of out.selected) {
      const c = out.cells.find((x) => x.cellId === id);
      log(`${id}  ${c === undefined ? "not run" : c.outcome}${c?.acceptance ? `  acc ${c.acceptance.passed}/${c.acceptance.total}` : ""}${c?.smoke ? `  smoke ${c.smoke.passed}/${c.smoke.total}` : ""}`);
    }
    log(`[bakeoff] out dir: ${out.outDir}`);
  }
  return code;
}

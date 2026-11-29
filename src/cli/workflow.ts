import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { HarnessError } from "../core/types.ts";
import { resolveWorkflowConfig, type WorkflowConfigFlags } from "../workflow/config.ts";
import { executeRun, prepareRun, readRun, requestCancel, terminal, writeJson, type StartOptions, type WorkflowRun } from "../workflow/run.ts";
import { smokeTable } from "../workflow/report.ts";
import { PROBE_TOOL } from "../workflow/deny.ts";
import { selfArgv } from "./queue.ts";

export const WORKFLOW_HELP = `Usage: ach workflow <script> [options]
       ach workflow --smoke-deny [options]
       ach workflow status <id> [--run-dir <path>] [--json]
       ach workflow cancel <id> [--run-dir <path>]

  --config <path>       Use this ach configuration file (global flag, before workflow).
  --background          Start a detached run and print its run ID.
  --run-dir <path>      Workflow run root (default: <stateDir>/workflows).
  --effort <level>      Default effort: low, medium, high, xhigh or max.
  --wall-minutes <num>  Default per-model time limit (30 minutes).
  --mock                Use the offline null adapter for each member and judge.
  --fixture <path>      JSON fixture for mock mode.
  --smoke-deny          Verify the deny policy with a harmless tool probe.
  --smoke-tool <name>   Exact tool the smoke asks for and denies (default:
                        the MCP probe ${PROBE_TOOL}). A bare
                        name such as Bash shows which hosts fail closed.
  --strict-deny         Treat a blocked smoke member as a failure.
  --json                Print the run.json snapshot for status.
  -h, --help            Show this help.

Exit codes: 0 every step has a judge answer; 1 any other failure (script
error, bad fixture); 2 invalid arguments; 3 a step had no valid answers;
4 a judge failed; 5 the deny smoke failed; 130 a foreground run was cancelled.
When several kinds fail, the first of 5, 3, 4, 1 wins.
`;

export const WORKFLOW_WORKER = "__workflow-worker";

export async function startWorkflow(
  options: StartOptions,
  configPath: string | undefined,
  flags: WorkflowConfigFlags,
  background: boolean,
  entrypoint?: string,
): Promise<WorkflowRun> {
  const run = prepareRun(resolveWorkflowConfig(configPath, flags), options);
  if (!background) {
    await executeRun(run, (message) => process.stdout.write(message + "\n"));
    return run;
  }

  const file = join(run.runDir, "worker.log");
  const fd = openSync(file, "wx", 0o600);
  try {
    const invocation = selfArgv([WORKFLOW_WORKER, run.config.runDir, run.id], entrypoint);
    const child = spawn(invocation.cmd, invocation.args, {
      cwd: run.cwd,
      detached: true,
      stdio: ["ignore", fd, fd],
    });
    await new Promise<void>((ready, fail) => {
      child.once("spawn", ready);
      child.once("error", fail);
    });
    child.unref();
    return run;
  } catch (error) {
    run.state = "error";
    run.finishedAt = Date.now();
    run.exitCode = 1;
    run.error = error instanceof Error ? error.message : String(error);
    writeJson(join(run.runDir, "run.json"), run);
    throw error;
  } finally {
    closeSync(fd);
  }
}

export async function workflowWorker(root: string, id: string): Promise<number> {
  const run = readRun(root, id);
  if (run.state !== "queued") throw new Error(`Workflow ${id} is already ${run.state}`);
  const claim = openSync(join(run.runDir, "worker"), "wx", 0o600);
  closeSync(claim);
  return executeRun(run, (message) => process.stdout.write(message + "\n"));
}

export async function cancelWorkflow(root: string, id: string): Promise<WorkflowRun> {
  let run = requestCancel(root, id);
  const deadline = Date.now() + 10_000;
  while (!terminal(run) && Date.now() < deadline) {
    await delay(30);
    run = readRun(root, id);
  }
  if (!terminal(run)) throw new Error(`Workflow ${id} has not acknowledged cancellation`);
  return run;
}

function panelLabel(run: WorkflowRun): string {
  return run.panel.map(({ host, model, effort }) => `${host}:${model} (${effort})`).join(", ");
}

function printStatus(run: WorkflowRun): void {
  const elapsed = Math.max(0, (run.finishedAt ?? Date.now()) - (run.startedAt ?? run.createdAt));
  console.log(`Workflow ${run.id}: ${run.state} (${elapsed} ms) · phase ${run.phase ?? "—"}`);
  console.log(`Panel: ${panelLabel(run)}`);
  for (const step of run.steps) {
    console.log(`Step ${step.number} · ${step.phase ?? "—"}`);
    for (const [id, member] of Object.entries(step.members)) {
      const time = member.elapsedMs ?? (member.startedAt === undefined ? 0 : Date.now() - member.startedAt);
      console.log(`  ${id}\t${member.state}\t${Math.max(0, time)} ms${member.reason ? `\t${member.reason}` : ""}`);
    }
    if (step.judge) console.log(`  judge\t${step.judge.state}\t${step.judge.elapsedMs ?? 0} ms`);
    if (step.kind === "smoke") console.log(smokeTable(step));
    if (step.error) console.log(`  ${step.error}`);
  }
  if (run.error) console.log(run.error);
  console.log(`Artifacts: ${run.runDir}`);
}

const cliOptions = {
  help: { type: "boolean", short: "h" },
  background: { type: "boolean" },
  "smoke-deny": { type: "boolean" },
  "strict-deny": { type: "boolean" },
  "smoke-tool": { type: "string" },
  mock: { type: "boolean" },
  fixture: { type: "string" },
  "run-dir": { type: "string" },
  "wall-minutes": { type: "string" },
  effort: { type: "string" },
  json: { type: "boolean" },
} as const;

export async function cmdWorkflow(args: string[], config: string | undefined): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof cliOptions; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args, options: cliOptions, allowPositionals: true });
  } catch (error) {
    throw new HarnessError(`workflow: ${error instanceof Error ? error.message : String(error)}`, "USAGE", 2);
  }
  const { values, positionals: [verb, id, ...extra] } = parsed;
  if (values.help) {
    process.stdout.write(WORKFLOW_HELP);
    return 0;
  }
  const flags: WorkflowConfigFlags = {};
  if (values["run-dir"] !== undefined) flags.runDir = values["run-dir"];
  if (verb === "status" || verb === "cancel") {
    if (id === undefined || extra.length || Object.keys(values).some((key) => key !== "run-dir" && !(verb === "status" && key === "json"))) {
      throw new HarnessError(`Expected ach workflow ${verb} <id> [--run-dir <path>]`, "USAGE", 2);
    }
    const { runDir } = resolveWorkflowConfig(config, flags);
    const run = verb === "status" ? readRun(runDir, id) : await cancelWorkflow(runDir, id);
    if (values.json) process.stdout.write(JSON.stringify(run) + "\n");
    else printStatus(run);
    return verb === "status" ? run.exitCode ?? 0 : 0;
  }
  if (values["smoke-tool"] !== undefined && !values["smoke-deny"]) {
    throw new HarnessError("--smoke-tool needs --smoke-deny", "USAGE", 2);
  }
  if (id !== undefined || values.json || (verb === undefined && !values["smoke-deny"])) {
    throw new HarnessError("Expected ach workflow <script> or ach workflow --smoke-deny", "USAGE", 2);
  }
  if (values.mock !== undefined) flags.mock = values.mock;
  if (values.fixture !== undefined) flags.fixture = values.fixture;
  if (values["wall-minutes"] !== undefined) flags.wallMinutes = Number(values["wall-minutes"]);
  if (values.effort !== undefined) flags.effort = values.effort as WorkflowConfigFlags["effort"];
  const run = await startWorkflow({
    script: verb,
    smokeDeny: values["smoke-deny"],
    ...(values["smoke-tool"] !== undefined ? { smokeTool: values["smoke-tool"] } : {}),
    strictDeny: values["strict-deny"],
  }, config, flags, Boolean(values.background));
  if (values.background) console.log(`Panel: ${panelLabel(run)}`);
  console.log(`Run ID: ${run.id}`);
  console.log(`Artifacts: ${run.runDir}`);
  if (run.error) console.error(run.error);
  return run.exitCode ?? 0;
}

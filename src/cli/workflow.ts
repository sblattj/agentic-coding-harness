import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { HarnessError } from "../core/types.ts";
import { DEFAULT_PANEL, resolveWorkflowConfig, resolveWorkflowSettings, settingRows, type ResolvedMember, type WorkflowConfigFlags, type WorkflowSettings } from "../workflow/config.ts";
import { promptTooLong } from "../workflow/hosts.ts";
import { listModels, resolutionLines, resolveModelNames, type HostModels } from "../workflow/models.ts";
import { BUILT_IN_SET, DEFAULT_JUDGE, formatMember, memberId, parseWorkflowValue, type Member, type WorkflowKey } from "../workflow/settings.ts";
import { attachmentNote, checkAttachments } from "../workflow/workspace.ts";
import { executeRun, prepareRun, readRun, readRunWithLife, requestCancel, terminal, writeJson, type StartOptions, type WorkflowRun } from "../workflow/run.ts";
import { fileLines } from "../workflow/saved-files.ts";
import { judgeLife, savedFolder, saveLaunch, seconds, withLife, type RunLife } from "../workflow/live.ts";
import { smokeTable } from "../workflow/report.ts";
import { PROBE_TOOL } from "../workflow/deny.ts";
import { selfArgv } from "./queue.ts";
import { stdoutReaderGone } from "./stdio-flush.ts";

export const WORKFLOW_HELP = `Usage: ach workflow --prompt <text> [options]
       ach workflow --prompt-file <path or -> [options]
       ach workflow <script> [options]
       ach workflow --smoke-deny [options]
       ach workflow models [--json]
       ach workflow status <id> [--run-dir <path>] [--json]
       ach workflow cancel <id> [--run-dir <path>]

One prompt to several models:
  --prompt <text>       The prompt, sent unchanged to every model.
  --prompt-file <path>  Read the prompt from a file, or from stdin with -.
  --models <a,b>        Models for this run: host:model[@effort][@<n>m], or a
                        name such as "6.2 sol" that fits one model. The run
                        stops when a name fits none or several.
  --model-set <name>    A saved set of models ("${BUILT_IN_SET}": the built-in panel).
  --judge <model|off>   Which model judges the answers, or no judge.
  --files, --no-files   Collect the files each model makes in its own folder.
  --attach <path>       Copy a picture or file into each folder (repeatable).
  --access <level>      workspace: write in its own folder (default with
                        --files). full: no permission limits.
  --check, --no-check   One tiny request per model first (default: on).
  --api-keys, --no-api-keys
                        Let hosts see provider API keys (default: off).
  --dry-run             Print the models, limits and every setting with its
                        source. Asks no model and writes nothing.

Every run:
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

Every setting can be saved: ach config [--user] --set workflow.<key> <value>.
Order: flag, AGENTIC_CODING_HARNESS_WORKFLOW_<KEY>, project file, user file.

Exit codes: 0 every step has a judge answer (or the judge is off); 1 any other failure (script
error, bad fixture); 2 invalid arguments; 3 a step had no valid answers;
4 a judge failed; 5 the deny smoke failed; 130 a foreground run was cancelled.
When several kinds fail, the first of 5, 3, 4, 1 wins.
`;

const usage = (message: string): HarnessError => new HarnessError(message, "USAGE", 2);

/** What a caller may say about the models in its own words; exact ids come out. */
export interface ModelRequest { models?: string | string[]; judge?: string }
/** Settings that only a prompt run reads. */
const PROMPT_KEYS = ["files", "attach", "access", "check", "apiKeys"] as const satisfies readonly WorkflowKey[];

/** Turn names into exact models, then resolve every setting. Nothing is written or started. */
export async function planWorkflow(
  options: StartOptions, configPath: string | undefined, flags: WorkflowConfigFlags, request: ModelRequest = {},
): Promise<{ settings: WorkflowSettings; lookups: string[] }> {
  if (request.models !== undefined && flags.modelSet !== undefined) throw usage("Use --models or --model-set, not both");
  if (options.prompt === undefined) {
    const misplaced = PROMPT_KEYS.filter((key) => flags[key] !== undefined);
    if (misplaced.length) throw usage(`Only a prompt run takes ${misplaced.join(", ")} (--prompt or --prompt-file)`);
  }
  const resolved: WorkflowConfigFlags = { ...flags };
  const lookups: string[] = [];
  if (request.models !== undefined || (request.judge !== undefined && request.judge !== "off")) {
    const saved = resolveWorkflowSettings(configPath, request.models === undefined ? flags : { ...flags, modelSet: BUILT_IN_SET });
    const configured = [...DEFAULT_PANEL, DEFAULT_JUDGE, ...saved.named];
    const find = async (names: string | string[], label: string): Promise<Member[]> => {
      const found = await resolveModelNames(names, label, configured, saved.config.mock);
      lookups.push(...resolutionLines(found));
      return found.map(({ member }) => member);
    };
    if (request.models !== undefined) resolved.panel = await find(request.models, "--models");
    if (request.judge !== undefined && request.judge !== "off") resolved.judge = (await find([request.judge], "--judge"))[0]!;
  }
  if (request.judge === "off") resolved.judge = "off";
  const settings = resolveWorkflowSettings(configPath, resolved);
  if (settings.config.fixture !== undefined && !settings.config.mock) throw usage("--fixture requires mock mode (--mock)");
  if (options.prompt !== undefined) {
    settings.warnings.push(...settings.promptWarnings);
    checkAttachments(settings.config.attach);
    const sent = options.prompt + attachmentNote(settings.config.attach.map((path) => basename(path)));
    const tooLong = settings.config.mock ? undefined : promptTooLong(sent);
    if (tooLong !== undefined) throw usage(tooLong);
  }
  return { settings, lookups };
}

export interface DryRunMember extends ResolvedMember { id: string; effortSource: string; wallMinutesSource: string }
export interface DryRun {
  models: DryRunMember[];
  modelsSource: string;
  judge: ResolvedMember | "off";
  settings: { key: string; value: unknown; source: string }[];
  warnings: string[];
}

export function dryRun(settings: WorkflowSettings): DryRun {
  const { config, sources, sets, setSources, modelSet: set, chosen } = settings;
  const named = set !== undefined && set !== BUILT_IN_SET ? sets[set] : undefined;
  const modelsSource = named ? `set ${set} (${setSources[set!]}), chosen by ${sources.modelSet}`
    : set === BUILT_IN_SET ? `built-in panel, chosen by ${sources.modelSet}`
    : sources.panel !== "default" ? sources.panel : "built-in panel";
  const given = chosen ?? DEFAULT_PANEL;
  const own = (member: ResolvedMember, key: "effort" | "wallMinutes"): string => {
    const saved = given.find((candidate) => memberId(candidate) === memberId(member))?.[key];
    // --effort also replaces the built-in panel's own levels.
    if (saved !== undefined && !(given === DEFAULT_PANEL && key === "effort" && sources.effort !== "default")) return given === DEFAULT_PANEL ? "built-in panel" : named ? `set ${set}` : modelsSource;
    return sources[key];
  };
  return {
    models: config.panel.map((member) => ({ ...member, id: memberId(member), effortSource: own(member, "effort"), wallMinutesSource: own(member, "wallMinutes") })),
    modelsSource,
    judge: config.judgeOff ? "off" : config.judge,
    settings: settingRows(settings).filter(({ key }) => key !== "panel"),
    warnings: settings.warnings,
  };
}

/** On stderr, so a script that reads the output still sees only the output. */
function printWarnings({ warnings }: { warnings: string[] }): void {
  for (const line of warnings) process.stderr.write(`workflow: warning: ${line}\n`);
}

function printDryRun(plan: DryRun, lookups: string[]): void {
  const show = (value: unknown): string => value === null ? "-" : Array.isArray(value) ? value.join(", ") || "-" : String(value);
  for (const line of lookups) console.log(line);
  console.log(`Models: ${plan.modelsSource}`);
  for (const { id, effort, effortSource, wallMinutes, wallMinutesSource } of plan.models) {
    console.log(`  ${id}\teffort ${effort} (${effortSource})\tlimit ${wallMinutes} min (${wallMinutesSource})`);
  }
  console.log("Settings:");
  for (const { key, value, source } of plan.settings) console.log(`  ${key}\t${show(value)}\t(${source})`);
  console.log("Dry run: no model was asked and nothing was written.");
}

function printModels(lists: HostModels[]): void {
  for (const { host, source, unavailable, models } of lists) {
    console.log(`${host}: ${unavailable ?? (source === "live" ? "from the host" : source === "known" ? "ids ach knows" : "no list; any exact id is accepted and checked first")}`);
    for (const { id, efforts, hidden } of models) {
      console.log(`  ${host}:${id}${efforts ? `\t${efforts.join(", ")}` : ""}${hidden ? "\thidden: exact id only" : ""}`);
    }
  }
}

export const WORKFLOW_WORKER = "__workflow-worker";

export async function startWorkflow(
  options: StartOptions,
  configPath: string | undefined,
  flags: WorkflowConfigFlags,
  background: boolean,
  entrypoint?: string,
  request: ModelRequest = {},
): Promise<WorkflowRun> {
  const { settings, lookups } = await planWorkflow(options, configPath, flags, request);
  printWarnings(settings);
  if (!background) for (const line of lookups) console.log(line);
  const run = prepareRun(settings.config, options, settings.warnings);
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
    saveLaunch(run.runDir, child.pid!, writeJson);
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
  for (let nextLook = 0; !terminal(run); run = readRun(root, id)) {
    if (Date.now() >= nextLook) {
      const { run: last, life } = readRunWithLife(root, id);
      if (terminal(last)) return last;
      if (life?.failure !== undefined) throw new HarnessError(`Workflow ${id} has already stopped. ${life.failure}`, "WORKFLOW_GONE", 1);
      nextLook = Date.now() + 500;
    }
    if (Date.now() >= deadline) throw new HarnessError(`Workflow ${id} has not acknowledged cancellation`, "WORKFLOW_CANCEL", 1);
    await delay(30);
  }
  return run;
}

function panelLabel(run: WorkflowRun): string {
  return run.panel.map(({ host, model, effort }) => `${host}:${model} (${effort})`).join(", ");
}

function printStatus(run: WorkflowRun, life: RunLife | undefined): void {
  const queued = run.state === "queued";
  const gone = life?.worker === "gone";
  const silent = life?.worker === "unknown" && life.workerSilentMs !== undefined;
  const until = !queued && (gone || silent) ? run.worker!.aliveAt : Date.now();
  const elapsed = Math.max(0, (run.finishedAt ?? until) - (run.startedAt ?? run.createdAt));
  console.log(`Workflow ${run.id}: ${gone ? queued ? "failed" : "stopped" : silent && !queued ? "no sign of life" : run.state} (${elapsed} ms) · phase ${run.phase ?? "—"}`);
  console.log(`Panel: ${panelLabel(run)}`);
  if (queued) {
    if (gone) console.log(`${life.failure}. Nothing more will come.`);
    else if (silent) console.log(`The worker has not started the run ${seconds(life.workerSilentMs!)} after its launch. It is very slow, or gone since a restart.`);
    else if (life?.worker === "unknown") console.log("The record does not say which process here will do the work, so ach can't tell if it is still there.");
  } else if (gone) console.log(`The worker process is gone. It last said it was alive ${seconds(Date.now() - run.worker!.aliveAt)} ago, and nothing more will come.`);
  else if (silent) console.log(`The worker has given no sign of life for ${seconds(life.workerSilentMs!)}. It is stuck, or gone since a restart.`);
  for (const step of run.steps) {
    console.log(`Step ${step.number} · ${step.phase ?? "—"}`);
    for (const [id, member] of Object.entries(step.members)) {
      const live = life?.members[`${step.number}/${id}`];
      const state = live?.activity === "stopped" ? "stopped" : live && silent ? "unknown" : member.state;
      console.log(`  ${id}\t${state}\t${live?.elapsedMs ?? member.elapsedMs ?? 0} ms${live ? `\t${live.text}` : ""}${member.reason ? `\t${member.reason}` : ""}`);
      if (member.collected) for (const line of fileLines(member.collected, savedFolder(run, step, member))) console.log(`    ${line}`);
    }
    if (step.judge) {
      const live = life?.members[judgeLife(step)];
      console.log(`  judge\t${live?.activity === "stopped" ? "stopped" : live && silent ? "unknown" : step.judge.state}\t${live?.elapsedMs ?? step.judge.elapsedMs ?? 0} ms${live ? `\t${live.text}` : ""}`);
    }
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
  prompt: { type: "string" },
  "prompt-file": { type: "string" },
  models: { type: "string" },
  "model-set": { type: "string" },
  judge: { type: "string" },
  files: { type: "boolean" },
  "no-files": { type: "boolean" },
  attach: { type: "string", multiple: true },
  access: { type: "string" },
  check: { type: "boolean" },
  "no-check": { type: "boolean" },
  "api-keys": { type: "boolean" },
  "no-api-keys": { type: "boolean" },
  "dry-run": { type: "boolean" },
  mock: { type: "boolean" },
  fixture: { type: "string" },
  "run-dir": { type: "string" },
  "wall-minutes": { type: "string" },
  effort: { type: "string" },
  json: { type: "boolean" },
} as const;

/** The exact bytes, so the same file always gives the same prompt and hash. */
function readPrompt(path: string): string {
  let data: Buffer;
  try {
    data = readFileSync(path === "-" ? 0 : path);
  } catch (error) {
    throw usage(`--prompt-file: ${error instanceof Error ? error.message : String(error)}`);
  }
  const prompt = data.toString("utf8");
  if (!Buffer.from(prompt, "utf8").equals(data)) throw usage(`--prompt-file: ${path} is not valid UTF-8 text`);
  return prompt;
}

/** parseArgs refuses `--prompt "- a list"`. A word with a space in it is text, never a flag. */
function joinDashedPrompt(args: string[]): string[] {
  const at = args.indexOf("--prompt");
  const text = args[at + 1];
  return at === -1 || text === undefined || !/^-.*\s/s.test(text) ? args
    : [...args.slice(0, at), `--prompt=${text}`, ...args.slice(at + 2)];
}

export async function cmdWorkflow(args: string[], config: string | undefined): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof cliOptions; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: joinDashedPrompt(args), options: cliOptions, allowPositionals: true });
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
    const { run, life }: { run: WorkflowRun; life?: RunLife } = verb === "status" ? readRunWithLife(runDir, id) : { run: await cancelWorkflow(runDir, id) };
    if (values.json) process.stdout.write(JSON.stringify(withLife(run, life)) + "\n");
    else printStatus(run, life);
    return verb === "status" ? run.exitCode ?? (life?.failure === undefined ? 0 : 1) : 0;
  }
  if (verb === "models") {
    if (id !== undefined || Object.keys(values).some((key) => !["json", "mock", "fixture"].includes(key))) throw usage("Expected ach workflow models [--json]");
    const { config: { mock }, named } = resolveWorkflowSettings(config, { modelSet: BUILT_IN_SET, ...(values.mock === undefined ? {} : { mock: true }) });
    const lists = await listModels([...DEFAULT_PANEL, DEFAULT_JUDGE, ...named], { mock });
    if (values.json) console.log(JSON.stringify(lists, null, 2));
    else printModels(lists);
    return 0;
  }
  if (values["smoke-tool"] !== undefined && !values["smoke-deny"]) {
    throw new HarnessError("--smoke-tool needs --smoke-deny", "USAGE", 2);
  }
  if (values.prompt !== undefined && values["prompt-file"] !== undefined) throw usage("Use --prompt or --prompt-file, not both");
  const asksPrompt = values.prompt !== undefined || values["prompt-file"] !== undefined;
  if (asksPrompt && (verb !== undefined || values["smoke-deny"])) throw usage("A prompt run takes no script and no --smoke-deny");
  if (id !== undefined || (values.json && !values["dry-run"]) || (verb === undefined && !values["smoke-deny"] && !asksPrompt)) {
    throw usage("Expected ach workflow --prompt <text>, --prompt-file <path>, <script> or --smoke-deny");
  }
  const onOff = (name: "files" | "check" | "api-keys"): boolean | undefined => {
    if (values[name] && values[`no-${name}`]) throw usage(`Use --${name} or --no-${name}, not both`);
    return values[name] ? true : values[`no-${name}`] ? false : undefined;
  };
  for (const [key, value] of [["files", onOff("files")], ["check", onOff("check")], ["apiKeys", onOff("api-keys")]] as const) {
    if (value !== undefined) flags[key] = value;
  }
  if (values.attach !== undefined) flags.attach = values.attach;
  const text = (name: "effort" | "wall-minutes" | "access" | "model-set", key: "effort" | "wallMinutes" | "access" | "modelSet") => {
    const value = values[name];
    if (value !== undefined) Object.assign(flags, { [key]: parseWorkflowValue(key, value, `--${name}`) });
  };
  text("effort", "effort");
  text("wall-minutes", "wallMinutes");
  text("access", "access");
  text("model-set", "modelSet");
  if (values.mock !== undefined) flags.mock = values.mock;
  if (values.fixture !== undefined) flags.fixture = values.fixture;
  const options: StartOptions = {
    script: verb,
    ...(asksPrompt ? { prompt: values.prompt ?? readPrompt(values["prompt-file"]!) } : {}),
    smokeDeny: values["smoke-deny"],
    ...(values["smoke-tool"] !== undefined ? { smokeTool: values["smoke-tool"] } : {}),
    strictDeny: values["strict-deny"],
  };
  const request: ModelRequest = {
    ...(values.models === undefined ? {} : { models: values.models }), ...(values.judge === undefined ? {} : { judge: values.judge }),
  };
  if (values["dry-run"]) {
    const { settings, lookups } = await planWorkflow(options, config, flags, request);
    const plan = dryRun(settings);
    if (values.json) console.log(JSON.stringify({ ...plan, lookups }, null, 2));
    else {
      printWarnings(plan);
      printDryRun(plan, lookups);
    }
    return 0;
  }
  const run = await startWorkflow(options, config, flags, Boolean(values.background), undefined, request);
  if (values.background) console.log(`Panel: ${panelLabel(run)}`);
  console.log(`Run ID: ${run.id}`);
  console.log(`Artifacts: ${run.runDir}`);
  if (!values.background) console.log(`Report: ${join(run.runDir, "report.html")}`);
  if (run.error && !(run.state === "cancelled" && stdoutReaderGone())) console.error(run.error);
  return run.exitCode ?? 0;
}

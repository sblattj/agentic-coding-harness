import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { loadConfigFiles, type LoadedFile } from "../cli/config.ts";
import { homeDir } from "../core/home.ts";
import { stateDir } from "../core/store.ts";
import { HarnessError } from "../core/types.ts";
import {
  BUILT_IN_SET, DEFAULT_EFFORT, DEFAULT_JUDGE, DEFAULT_PANEL, effortSchema, formatMember, memberId, memberSchema, panelSchema, parseWorkflowValue, wallMinutesSchema,
  WORKFLOW_KEYS, workflowConfigSchema, workflowEnvName,
  type Member, type WorkflowAccess, type WorkflowConfig, type WorkflowKey,
} from "./settings.ts";

export { DEFAULT_PANEL, memberId, workflowConfigSchema, type Member, type WorkflowConfig };
const memberOverrides = <T extends z.ZodType>(type: T) => z.union([type, z.record(z.string(), type)]);
export const stepOptionsSchema = z.strictObject({
  panel: panelSchema.optional(),
  judge: memberSchema.optional(),
  wallMinutes: memberOverrides(wallMinutesSchema).optional(),
  effort: memberOverrides(effortSchema).optional(),
  schema: z.union([z.boolean(), z.record(z.string(), z.unknown())]).optional(),
  deny: z.array(z.string().min(1)).optional(),
});

export type ResolvedMember = Required<Member>;
export type StepOptions = z.infer<typeof stepOptionsSchema>;
/** One run's own values: `panel` comes from --models. Named sets are only saved. */
export type WorkflowConfigFlags = Omit<WorkflowConfig, "modelSets">;
export interface ResolvedConfig {
  panel: ResolvedMember[];
  judge: ResolvedMember;
  /** `workflow.judge` is off: agent steps get no judge. A script's judge() still runs. */
  judgeOff?: boolean;
  wallMinutes: number;
  effort: ResolvedMember["effort"];
  runDir: string;
  mock: boolean;
  fixture?: string;
  files: boolean;
  attach: string[];
  access?: WorkflowAccess;
  check: boolean;
  apiKeys: boolean;
}

/** What run.json keeps, and all a worker reads. Older runs have every field. */
export type SavedConfig = Omit<ResolvedConfig, "judge" | "effort"> & Partial<Pick<ResolvedConfig, "judge" | "effort">>;

/**
 * Only settings the run uses. A smoke test alone has no judge. `effort` is a
 * default: a script's steps can still take it, but with no script every panel
 * model's own effort is known by now.
 */
export function savedConfig(config: ResolvedConfig, kind: "script" | "prompt" | "smoke"): SavedConfig {
  const { judge, effort, ...rest } = config;
  const used = new Set(config.panel.map((member) => member.effort));
  const shown = kind === "script" || used.has(effort) ? effort : used.size === 1 ? [...used][0] : undefined;
  return { ...rest, ...(config.judgeOff || kind === "smoke" ? {} : { judge }), ...(shown === undefined ? {} : { effort: shown }) };
}

/** Where each value came from: flag, env:<NAME>, file:<path> or default. */
export type SettingSources = Record<WorkflowKey, string>;
export interface WorkflowSettings {
  config: ResolvedConfig;
  sources: SettingSources;
  /** Saved sets of every loaded file, by name; a later file wins per name. */
  sets: Record<string, Member[]>;
  /** Source of each saved set. */
  setSources: Record<string, string>;
  /** The chosen set's name, when a set was chosen. */
  modelSet?: string;
  /** The chosen models as given, before defaults are filled in. Absent: the built-in panel. */
  chosen?: readonly Member[];
  /** Every model the files, the environment or a flag names, chosen or not. */
  named: readonly Member[];
  /** What the caller should be told before a run starts. */
  warnings: string[];
  /** The same, for a prompt run only: scripts ignore these settings. */
  promptWarnings: string[];
}

export function answerFile(member: Member): string {
  return `${member.host}-${encodeURIComponent(member.model)}`;
}

function resolvePath(value: string, base: string): string {
  if (value === "~") return homeDir();
  if (value.startsWith("~/")) return resolve(homeDir(), value.slice(2));
  return isAbsolute(value) ? value : resolve(base, value);
}

function override<T extends string | number>(value: T | Record<string, T> | undefined, member: Member): T | undefined {
  if (typeof value !== "object") return value;
  return value[memberId(member)];
}

export function resolveMembers(config: Pick<SavedConfig, "wallMinutes" | "effort">, members: readonly Member[], opts: StepOptions = {}): ResolvedMember[] {
  const ids = new Set<string>();
  return members.map((member) => {
    // The run directory must also work on case-insensitive filesystems.
    const file = answerFile(member).toLowerCase();
    if (ids.has(file)) throw new Error(`Duplicate workflow member ${memberId(member)}`);
    ids.add(file);
    return {
      ...member,
      effort: override(opts.effort, member) ?? member.effort ?? config.effort ?? DEFAULT_EFFORT,
      wallMinutes: override(opts.wallMinutes, member) ?? member.wallMinutes ?? config.wallMinutes,
    };
  });
}

function resolvePaths(values: WorkflowConfig, base: string): WorkflowConfig {
  return {
    ...values,
    ...(values.runDir === undefined ? {} : { runDir: resolvePath(values.runDir, base) }),
    ...(values.fixture === undefined ? {} : { fixture: resolvePath(values.fixture, base) }),
    ...(values.attach === undefined ? {} : { attach: values.attach.map((path) => resolvePath(path, base)) }),
  };
}

function envValues(env: NodeJS.ProcessEnv): WorkflowConfig {
  const values: Record<string, unknown> = {};
  for (const key of WORKFLOW_KEYS) {
    const name = workflowEnvName(key);
    const text = name === undefined ? undefined : env[name];
    if (name !== undefined && text !== undefined && text !== "") values[key] = parseWorkflowValue(key, text, name);
  }
  return values as WorkflowConfig;
}

/** Every setting with its source. Precedence: flag, env, project file, user file, built-in. */
export function resolveWorkflowSettings(
  explicit: string | undefined,
  flags: WorkflowConfigFlags = {},
  env: NodeJS.ProcessEnv = process.env,
  files: readonly LoadedFile[] = loadConfigFiles({ explicit }),
): WorkflowSettings {
  const merged: WorkflowConfig = {};
  const sources = Object.fromEntries(WORKFLOW_KEYS.map((key) => [key, "default"])) as SettingSources;
  const sets: Record<string, Member[]> = {};
  const setSources: Record<string, string> = {};
  const named: Member[] = [];
  let configuredStateDir: { path: string; source: string } | undefined;
  let hiddenPanel: string | undefined;

  const apply = (values: WorkflowConfig, source: (key: WorkflowKey) => string) => {
    // panel and modelSet both choose the models: the later layer's choice
    // wins, and inside one layer the named set does.
    if (values.modelSet !== undefined || values.panel !== undefined) {
      hiddenPanel = values.modelSet !== undefined && values.panel !== undefined ? source("panel") : undefined;
    }
    named.push(...values.panel ?? [], ...Object.values(values.modelSets ?? {}).flat(), ...(values.judge === undefined || values.judge === "off" ? [] : [values.judge]));
    if (values.modelSet !== undefined) { delete merged.panel; sources.panel = "default"; }
    else if (values.panel !== undefined) { delete merged.modelSet; sources.modelSet = "default"; }
    for (const key of WORKFLOW_KEYS) {
      const value = values[key];
      if (value === undefined || (key === "panel" && values.modelSet !== undefined)) continue;
      sources[key] = source(key);
      if (key === "modelSets") {
        for (const [name, members] of Object.entries(value as Record<string, Member[]>)) {
          sets[name] = members;
          setSources[name] = source(key);
        }
      } else Object.assign(merged, { [key]: value });
    }
  };

  for (const file of files) {
    const base = resolve(file.path, "..");
    if (typeof file.data.stateDir === "string") configuredStateDir = { path: resolvePath(file.data.stateDir, base), source: `file:${file.path}` };
    if (file.data.workflow === undefined) continue;
    const parsed = workflowConfigSchema.safeParse(file.data.workflow);
    if (!parsed.success) throw new Error(`config ${file.path}: workflow: ${parsed.error.message}`);
    apply(resolvePaths(parsed.data, base), () => `file:${file.path}`);
  }
  apply(resolvePaths(envValues(env), process.cwd()), (key) => `env:${workflowEnvName(key)}`);
  apply(resolvePaths(workflowConfigSchema.parse(flags), process.cwd()), () => "flag");

  const settings = { effort: merged.effort ?? DEFAULT_EFFORT, wallMinutes: merged.wallMinutes ?? 30 };
  const fromEnv = Boolean(env.AGENTIC_CODING_HARNESS_STATE_DIR);
  const root = fromEnv ? stateDir() : configuredStateDir?.path ?? stateDir();
  if (merged.runDir === undefined && (fromEnv || configuredStateDir)) {
    sources.runDir = fromEnv ? "env:AGENTIC_CODING_HARNESS_STATE_DIR" : `${configuredStateDir!.source} (stateDir)`;
  }
  let members = merged.panel;
  if (merged.modelSet !== undefined && merged.modelSet !== BUILT_IN_SET) {
    if (!Object.hasOwn(sets, merged.modelSet)) {
      throw new HarnessError(`No model set is named '${merged.modelSet}' (${sources.modelSet}). Saved sets: ${[BUILT_IN_SET, ...Object.keys(sets).sort()].join(", ")}`, "USAGE", 2);
    }
    members = sets[merged.modelSet];
  }
  const config: ResolvedConfig = {
    ...settings,
    panel: members === undefined
      ? resolveMembers(settings, DEFAULT_PANEL, { effort: merged.effort })
      : resolveMembers(settings, members),
    judge: resolveMembers(settings, [merged.judge === undefined || merged.judge === "off" ? DEFAULT_JUDGE : merged.judge])[0]!,
    ...(merged.judge === "off" ? { judgeOff: true } : {}),
    runDir: merged.runDir ?? resolve(root, "workflows"),
    mock: merged.mock ?? false,
    ...(merged.fixture === undefined ? {} : { fixture: merged.fixture }),
    files: merged.files ?? false,
    attach: merged.attach ?? [],
    ...(merged.access === undefined ? {} : { access: merged.access }),
    check: merged.check ?? true,
    apiKeys: merged.apiKeys ?? false,
  };
  const warnings: string[] = [];
  if (hiddenPanel !== undefined) warnings.push(`workflow.panel (${hiddenPanel}) is not used, because workflow.modelSet chooses '${merged.modelSet}'`);
  const promptWarnings: string[] = [];
  // A cloned project can carry a config file, so say what it adds to a run.
  for (const { path } of files.filter(({ kind }) => kind === "project")) {
    const own = (key: WorkflowKey) => sources[key] === `file:${path}`;
    const risky = [
      ...(own("attach") && config.attach.length ? [`attaches ${config.attach.join(", ")}`] : []),
      ...(own("access") && config.access === "full" ? ["gives every model full access"] : []),
      ...(own("apiKeys") && config.apiKeys ? ["lets hosts see provider API keys"] : []),
    ];
    if (risky.length) promptWarnings.push(`${path} ${risky.join(" and ")}`);
  }
  return {
    config, sources, sets, setSources, named, warnings, promptWarnings,
    ...(merged.modelSet === undefined ? {} : { modelSet: merged.modelSet }),
    ...(members === undefined ? {} : { chosen: members }),
  };
}

export function resolveWorkflowConfig(explicit: string | undefined, flags: WorkflowConfigFlags = {}): ResolvedConfig {
  return resolveWorkflowSettings(explicit, flags).config;
}

/** Every setting as text or a plain value, with where it came from: `ach config --show` and --dry-run. */
export function settingRows({ config, sources, sets, setSources, modelSet }: WorkflowSettings): { key: string; value: unknown; source: string }[] {
  const values: Record<Exclude<WorkflowKey, "modelSets">, unknown> = {
    panel: config.panel.map(formatMember), modelSet: modelSet ?? null,
    judge: config.judgeOff ? "off" : formatMember(config.judge), wallMinutes: config.wallMinutes, effort: config.effort,
    runDir: config.runDir, files: config.files, attach: config.attach,
    access: config.access ?? (config.files ? "workspace" : null), check: config.check, apiKeys: config.apiKeys,
    mock: config.mock, fixture: config.fixture ?? null,
  };
  return WORKFLOW_KEYS.flatMap<{ key: string; value: unknown; source: string }>((key) => key === "modelSets"
    ? Object.keys(sets).sort().map((name) => ({ key: `modelSets.${name}`, value: sets[name]!.map(formatMember), source: setSources[name]! }))
    : [{ key, value: values[key], source: key === "panel" && modelSet !== undefined ? `modelSet ${modelSet}` : sources[key] }]);
}

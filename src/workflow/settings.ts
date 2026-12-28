// The saved `workflow` settings: their schema, and the one text form of each
// value that flags, AGENTIC_CODING_HARNESS_WORKFLOW_* variables and
// `ach config --set` share. No imports from src/cli, so both sides can use it.
import { z } from "zod";
import { EFFORT_LEVELS } from "../core/effort.ts";
import { HarnessError } from "../core/types.ts";

export const WORKFLOW_HOSTS = ["codex", "claude", "agy", "gemini", "copilot"] as const;
export const WORKFLOW_ACCESS = ["workspace", "full"] as const;
export type WorkflowAccess = (typeof WORKFLOW_ACCESS)[number];
/** `--model-set default` is always the built-in panel, so no saved set may use the name. */
export const BUILT_IN_SET = "default";
const SET_NAME_RE = /^(?!default$)[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const MAX_WALL_MINUTES = 2_147_483_647 / 60_000;

const pathString = z.string().min(1);
export const effortSchema = z.enum(EFFORT_LEVELS);
export const DEFAULT_EFFORT = "medium" satisfies z.infer<typeof effortSchema>;
export const wallMinutesSchema = z.number().positive().max(MAX_WALL_MINUTES);
export const memberSchema = z.strictObject({
  host: z.enum(WORKFLOW_HOSTS),
  model: z.string().regex(MODEL_RE),
  effort: effortSchema.optional(),
  wallMinutes: wallMinutesSchema.optional(),
});
export const panelSchema = z.array(memberSchema).min(1);
export type Member = z.infer<typeof memberSchema>;

export const workflowConfigSchema = z.strictObject({
  panel: panelSchema.optional().describe("the models to ask when no modelSet is chosen"),
  modelSets: z.record(z.string().regex(SET_NAME_RE), panelSchema).optional().describe("named model sets: `ach workflow --model-set <name>`"),
  modelSet: z.string().min(1).optional().describe("the named set to use by default; `default` is the built-in panel"),
  judge: z.union([memberSchema, z.literal("off")]).optional().describe("the judge model, or off"),
  wallMinutes: wallMinutesSchema.optional(),
  effort: effortSchema.optional(),
  runDir: pathString.optional(),
  files: z.boolean().optional().describe("prompt runs: collect the files each model makes"),
  attach: z.array(pathString).optional().describe("prompt runs: files copied into every model's folder"),
  access: z.enum(WORKFLOW_ACCESS).optional().describe("prompt runs: what a model may do in its folder"),
  check: z.boolean().optional().describe("prompt runs: one cheap request per model first"),
  apiKeys: z.boolean().optional().describe("prompt runs: let hosts see provider API keys from the environment"),
  mock: z.boolean().optional(),
  fixture: pathString.optional(),
});
export type WorkflowConfig = z.infer<typeof workflowConfigSchema>;
export type WorkflowKey = keyof WorkflowConfig;
export const WORKFLOW_KEYS = Object.keys(workflowConfigSchema.shape) as WorkflowKey[];
/** Keys whose value is a path, or a list of them: relative to the file that holds them. */
export const WORKFLOW_PATH_KEYS: ReadonlySet<WorkflowKey> = new Set<WorkflowKey>(["runDir", "fixture", "attach"]);

/** The variable that beats the config files for one key; modelSets has none. */
export function workflowEnvName(key: WorkflowKey): string | undefined {
  if (key === "modelSets") return undefined;
  return `AGENTIC_CODING_HARNESS_WORKFLOW_${key.replace(/[A-Z]/g, (letter) => "_" + letter).toUpperCase()}`;
}

export const memberId = (member: Pick<Member, "host" | "model">): string => `${member.host}:${member.model}`;
export const formatMember = (member: Member): string => memberId(member)
  + (member.effort === undefined ? "" : `@${member.effort}`)
  + (member.wallMinutes === undefined ? "" : `@${member.wallMinutes}m`);

/** The full panel: what runs when nothing else is chosen or saved. */
export const DEFAULT_PANEL: readonly Member[] = [
  { host: "codex", model: "gpt-6.2-astra" },
  { host: "codex", model: "gpt-6.2-sol" },
  { host: "claude", model: "claude-opus-5-6" },
  { host: "claude", model: "claude-fable-5-2" },
  // Antigravity selects the tier from --effort; a suffixed id locks that tier.
  { host: "agy", model: "gemini-4-neon", effort: "high" },
  { host: "agy", model: "gemini-4-carbon", effort: "high" },
  { host: "agy", model: "gemini-4-hydrogen", effort: "high" },
];
export const DEFAULT_JUDGE: Member = { host: "claude", model: "claude-opus-5-6" };

const usage = (message: string): HarnessError => new HarnessError(message, "USAGE", 2);

export interface MemberSpec { host?: Member["host"]; name: string; effort?: Member["effort"]; wallMinutes?: number }

function parseMinutes(text: string, label: string): number {
  const value = text.trim() === "" ? NaN : Number(text);
  if (!wallMinutesSchema.safeParse(value).success) {
    throw usage(`${label}: expects a number of minutes above 0 and up to ${Math.floor(MAX_WALL_MINUTES)}, got '${text}'`);
  }
  return value;
}

function parseChoice<const T extends readonly string[]>(choices: T, text: string, label: string): T[number] {
  if (!choices.includes(text)) throw usage(`${label}: expects one of ${choices.join(", ")}, got '${text}'`);
  return text;
}

/** `[host:]name[@effort][@<n>m]`. The name is not looked up here. */
export function parseMemberSpec(text: string, label: string): MemberSpec {
  const [target = "", ...extras] = text.trim().split("@").map((part) => part.trim());
  const spec: MemberSpec = { name: target };
  const colon = target.indexOf(":");
  if (colon !== -1) {
    spec.host = parseChoice(WORKFLOW_HOSTS, target.slice(0, colon), `${label}: host of '${target}'`);
    spec.name = target.slice(colon + 1).trim();
  }
  if (spec.name === "") throw usage(`${label}: '${text}' names no model (expected host:model[@effort][@<n>m])`);
  for (const extra of extras) {
    const minutes = /^([\d.]+)m$/.exec(extra);
    if (minutes && spec.wallMinutes === undefined) spec.wallMinutes = parseMinutes(minutes[1]!, `${label}: time limit of '${target}'`);
    else if (spec.effort === undefined && !minutes) spec.effort = parseChoice(EFFORT_LEVELS, extra, `${label}: effort of '${target}'`);
    else throw usage(`${label}: '${text}' sets the same option twice (expected host:model[@effort][@<n>m])`);
  }
  return spec;
}

/** Split a comma list; an empty item is a typo, not a model. */
export function splitList(text: string, label: string): string[] {
  const items = text.split(",").map((item) => item.trim());
  if (items.some((item) => item === "")) throw usage(`${label}: empty item in '${text}'`);
  return items;
}

/** An exact `host:model` member. Spoken names need a lookup, so they are refused here. */
export function parseExactMember(text: string, label: string): Member {
  const { name, ...spec } = parseMemberSpec(text, label);
  if (spec.host === undefined || !MODEL_RE.test(name)) {
    throw usage(`${label}: '${text}' is not an exact host:model id (hosts: ${WORKFLOW_HOSTS.join(", ")}; \`ach workflow models\` lists the ids)`);
  }
  return { ...spec, host: spec.host, model: name };
}

function refuseDuplicates(members: readonly Member[], label: string): void {
  const seen = new Set<string>();
  for (const member of members) {
    const id = memberId(member).toLowerCase();
    if (seen.has(id)) throw usage(`${label}: ${memberId(member)} is listed twice`);
    seen.add(id);
  }
}

function parseJsonList(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw usage(`${label}: not a valid JSON array: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * One setting from text. `key` is a workflow key, or `modelSets.<name>`.
 * Throws a usage error that names the valid choices.
 */
export function parseWorkflowValue(key: string, text: string, label: string): unknown {
  const [top, name, ...rest] = key.split(".");
  if (top === "modelSets") {
    if (name === undefined || rest.length > 0 || !SET_NAME_RE.test(name)) {
      throw usage(`${label}: set one named set at a time as modelSets.<name> (letters, digits, '_' and '-'; '${BUILT_IN_SET}' is the built-in panel)`);
    }
  } else if (name !== undefined || !WORKFLOW_KEYS.includes(top as WorkflowKey)) {
    throw usage(`${label}: unknown workflow setting '${key}' (expected one of: ${WORKFLOW_KEYS.join(", ")})`);
  }
  switch (top as WorkflowKey) {
    case "panel":
    case "modelSets": {
      let members: Member[];
      if (text.trim().startsWith("[")) {
        const parsed = panelSchema.safeParse(parseJsonList(text, label));
        if (!parsed.success) throw usage(`${label}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
        members = parsed.data;
      } else members = splitList(text, label).map((item) => parseExactMember(item, label));
      refuseDuplicates(members, label);
      return members;
    }
    case "judge": return text.trim() === "off" ? "off" : parseExactMember(text, label);
    case "effort": return parseChoice(EFFORT_LEVELS, text, label);
    case "access": return parseChoice(WORKFLOW_ACCESS, text, label);
    case "wallMinutes": return parseMinutes(text, label);
    case "files":
    case "check":
    case "apiKeys":
    case "mock": return parseChoice(["true", "false"], text, label) === "true";
    case "attach": {
      if (!text.trim().startsWith("[")) return splitList(text, label);
      const parsed = z.array(pathString).safeParse(parseJsonList(text, label));
      if (!parsed.success) throw usage(`${label}: expects a list of paths`);
      return parsed.data;
    }
    case "modelSet":
      if (text !== BUILT_IN_SET && !SET_NAME_RE.test(text)) throw usage(`${label}: '${text}' is not a valid set name (letters, digits, '_' and '-')`);
      return text;
    case "runDir":
    case "fixture":
      if (text === "") throw usage(`${label}: expects a path`);
      return text;
  }
}

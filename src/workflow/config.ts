import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { EFFORT_LEVELS } from "../core/effort.ts";
import { loadConfigFiles } from "../cli/config.ts";
import { homeDir } from "../core/home.ts";
import { stateDir } from "../core/store.ts";

const pathString = z.string().min(1);
const effort = z.enum(EFFORT_LEVELS);
const wallMinutes = z.number().positive().max(2_147_483_647 / 60_000);
const host = z.enum(["codex", "claude", "agy", "gemini", "copilot"]);
const member = z.strictObject({
  host,
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/),
  effort: effort.optional(),
  wallMinutes: wallMinutes.optional(),
});
const panel = z.array(member).min(1);
export const workflowConfigSchema = z.strictObject({
  panel: panel.optional(),
  judge: member.optional(),
  wallMinutes: wallMinutes.optional(),
  effort: effort.optional(),
  runDir: pathString.optional(),
  mock: z.boolean().optional(),
  fixture: pathString.optional(),
});
const memberOverrides = <T extends z.ZodType>(type: T) => z.union([type, z.record(z.string(), type)]);
export const stepOptionsSchema = z.strictObject({
  panel: panel.optional(),
  judge: member.optional(),
  wallMinutes: memberOverrides(wallMinutes).optional(),
  effort: memberOverrides(effort).optional(),
  schema: z.union([z.boolean(), z.record(z.string(), z.unknown())]).optional(),
  deny: z.array(z.string().min(1)).optional(),
});

export type WorkflowConfig = z.infer<typeof workflowConfigSchema>;
export type Member = z.infer<typeof member>;
export type ResolvedMember = Required<Member>;
export type StepOptions = z.infer<typeof stepOptionsSchema>;
export type WorkflowConfigFlags = Pick<WorkflowConfig, "mock" | "fixture" | "runDir" | "wallMinutes" | "effort">;
export const DEFAULT_PANEL: readonly Member[] = [
  { host: "codex", model: "gpt-6.2-astra" },
  { host: "codex", model: "gpt-6.2-sol" },
  { host: "claude", model: "claude-opus-5-5" },
  { host: "claude", model: "claude-fable-5-2" },
  // Antigravity selects the tier from --effort; a suffixed id locks that tier.
  { host: "agy", model: "gemini-4-neon", effort: "high" },
  { host: "agy", model: "gemini-4-carbon", effort: "high" },
  { host: "agy", model: "gemini-4-hydrogen", effort: "high" },
];
const DEFAULT_JUDGE: Member = { host: "claude", model: "claude-opus-5-5" };

export interface ResolvedConfig {
  panel: ResolvedMember[];
  judge: ResolvedMember;
  wallMinutes: number;
  effort: ResolvedMember["effort"];
  runDir: string;
  mock: boolean;
  fixture?: string;
}

export const memberId = (member: Member): string => `${member.host}:${member.model}`;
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

export function resolveMembers(config: Pick<ResolvedConfig, "wallMinutes" | "effort">, members: readonly Member[], opts: StepOptions = {}): ResolvedMember[] {
  const ids = new Set<string>();
  return members.map((member) => {
    // The run directory must also work on case-insensitive filesystems.
    const file = answerFile(member).toLowerCase();
    if (ids.has(file)) throw new Error(`Duplicate workflow member ${memberId(member)}`);
    ids.add(file);
    return {
      ...member,
      effort: override(opts.effort, member) ?? member.effort ?? config.effort,
      wallMinutes: override(opts.wallMinutes, member) ?? member.wallMinutes ?? config.wallMinutes,
    };
  });
}

export function resolveWorkflowConfig(explicit: string | undefined, flags: WorkflowConfigFlags = {}): ResolvedConfig {
  const defaults: WorkflowConfig = {};
  let configuredStateDir: string | undefined;
  for (const file of loadConfigFiles({ explicit })) {
    const base = resolve(file.path, "..");
    if (typeof file.data.stateDir === "string") configuredStateDir = resolvePath(file.data.stateDir, base);
    if (file.data.workflow === undefined) continue;
    const parsed = workflowConfigSchema.safeParse(file.data.workflow);
    if (!parsed.success) throw new Error(`config ${file.path}: workflow: ${parsed.error.message}`);
    const values = parsed.data;
    if (values.runDir !== undefined) values.runDir = resolvePath(values.runDir, base);
    if (values.fixture !== undefined) values.fixture = resolvePath(values.fixture, base);
    Object.assign(defaults, values);
  }
  const config = workflowConfigSchema.parse({ ...defaults, ...flags });
  const settings = { effort: config.effort ?? "medium" as const, wallMinutes: config.wallMinutes ?? 30 };
  const root = process.env.AGENTIC_CODING_HARNESS_STATE_DIR ? stateDir() : configuredStateDir ?? stateDir();
  const fixture = config.fixture === undefined ? undefined : resolvePath(config.fixture, process.cwd());
  if (fixture !== undefined && !config.mock) throw new Error("--fixture requires mock mode");
  return {
    ...settings,
    panel: config.panel === undefined
      ? resolveMembers(settings, DEFAULT_PANEL, { effort: config.effort })
      : resolveMembers(settings, config.panel),
    judge: resolveMembers(settings, [config.judge ?? DEFAULT_JUDGE])[0]!,
    runDir: config.runDir === undefined ? resolve(root, "workflows") : resolvePath(config.runDir, process.cwd()),
    mock: config.mock ?? false,
    ...(fixture === undefined ? {} : { fixture }),
  };
}

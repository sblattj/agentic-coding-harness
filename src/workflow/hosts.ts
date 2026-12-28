import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homeDir } from "../core/home.ts";
import { z } from "zod";
import { AgyAdapter, agyTranscriptModels } from "../adapters/agy.ts";
import { ClaudeCodeAdapter, type HarnessChildProcess } from "../adapters/claude.ts";
import { CodexAdapter } from "../adapters/codex.ts";
import { CopilotAdapter } from "../adapters/copilot.ts";
import { GeminiAdapter } from "../adapters/gemini.ts";
import { NullAdapter } from "../adapters/null.ts";
import { PROVIDER_CREDENTIAL_ENV_VARS, scrubEnvVars, type SpawnFn } from "../adapters/shared.ts";
import { classifyLaunchError, isAuthFailureEvent, isSpawnFailureEvent } from "../core/availability.ts";
import { codexSessionsRoot, readCodexNativeUsage, requestedCodexEffort } from "../core/codex-native.ts";
import { applyEffortToSpec, resolveEffort } from "../core/effort.ts";
import type { AgentAdapter, AgentEvent, AgentHandle, CanonicalTokenRecord, RunSpec } from "../core/types.ts";
import { isMcpEntry, planDeny, type DenyPlan } from "./deny.ts";
import type { ResolvedMember } from "./config.ts";
import { splitTier } from "./models.ts";
import type { WorkflowAccess } from "./settings.ts";

export type MemberState = "queued" | "running" | "done" | "finished-then-idled" | "timeout" | "invalid" | "error" | "blocked" | "skipped" | "cancelled";
export interface Tokens {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}
/** What really answered, as far as the host lets anyone see. */
export interface Observed {
  models: string[];
  efforts?: string[];
  /** Set when `efforts` does not come from `source`, or when the host gave none. Never the effort asked for. */
  effortSource?: "host record" | "not reported";
  /** Models that helped the one that answered, with the web searches the host counts under them. */
  others?: { model: string; webSearches?: number }[];
  /** record: the host's own session file. stream: the host's output. */
  source: "host record" | "host stream" | "not observable" | "mock";
  /** None of the observed models is the one asked for. */
  mismatch?: boolean;
}
export interface HostResult {
  state: MemberState;
  raw: string;
  reason?: string;
  promptSha256?: string;
  tokens: Tokens;
  observed?: Observed;
  /** Stopped at the time limit, but the final answer was in and nothing was still running. */
  idleAfterAnswer?: boolean;
  smoke?: "pass" | "fail" | "blocked" | "skipped";
  smokeEvidence?: string;
}

const fixturesByMember = z.record(z.string(), z.strictObject({
  answer: z.string().default(""),
  delayMs: z.int().nonnegative().max(2_147_483_647).optional(),
  exit: z.enum(["success", "error"]).optional(),
  authError: z.string().min(1).optional(),
  /** Model id the mock host says it used (default: the one asked for). */
  observed: z.string().min(1).optional(),
  /** Prompt runs: files the mock host leaves in its folder, path to text. */
  files: z.record(z.string(), z.string()).optional(),
  /** Smoke only. `blocked` scripts a host that cannot enforce the deny list. */
  tool: z.enum(["refused", "ran", "absent", "blocked"]).optional(),
}));
export const fixtureSchema = z.strictObject({
  steps: z.record(z.string(), fixturesByMember).optional(),
  smoke: fixturesByMember.optional(),
  /** Replies to the first check of a prompt run. Without one the mock passes it. */
  check: fixturesByMember.optional(),
});
export type Fixture = z.infer<typeof fixtureSchema>;
export type FixtureReply = NonNullable<Fixture["smoke"]>[string];

/** A prompt run's own rules for a host. A script's members keep the host defaults. */
export interface OwnFolder {
  /** Full paths of the pictures in the member's folder. */
  pictures: string[];
  access?: WorkflowAccess;
  apiKeys: boolean;
}

interface HostInput {
  member: ResolvedMember;
  prompt: string;
  deny: string[];
  cwd: string;
  trace: string;
  scratch: string;
  signal: AbortSignal;
  mock: boolean;
  fixture?: FixtureReply;
  smokeTool?: string;
  own?: OwnFolder;
  /** Called whenever the host prints something. */
  onActivity?: () => void;
}

const SIGN_IN_VARIABLES = new Set([
  "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_GITHUB_TOKEN", "COPILOT_HOME", "OPENCODE_CONFIG",
]);
/** Signed-in hosts only: these would switch a host to paid API access. */
export const PROVIDER_KEY_VARIABLES = [
  ...PROVIDER_CREDENTIAL_ENV_VARS.filter((name) => !SIGN_IN_VARIABLES.has(name)),
  "CODEX_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "AZURE_OPENAI_API_KEY", "OPENROUTER_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_FOUNDRY_API_KEY",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "GOOGLE_GENAI_USE_VERTEXAI",
];

/** Every host takes its prompt as one argument, and systems limit those. */
export function promptTooLong(prompt: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | undefined {
  const bytes = Buffer.byteLength(prompt);
  // Linux limits one argument to 128 KiB, macOS all arguments and the environment
  // to 1 MiB. Node itself fails somewhat below that, and some hosts are Node scripts.
  const environment = () => Object.entries(env).reduce((sum, [name, value]) => sum + Buffer.byteLength(`${name}=${value}`) + 9, 0);
  const most = platform === "win32" ? 30_000 : platform === "linux" ? 131_000 : 1024 * 1024 - 128 * 1024 - environment();
  return bytes <= most ? undefined
    : `The prompt is ${bytes} bytes and this system can hand a host at most ${most}. Put the long part in a file and attach it`;
}

/** Flags for one member of a prompt run. agy, gemini and copilot already start without prompts. */
export function ownFolderPlan(host: ResolvedMember["host"], own: OwnFolder): { args: string[]; sandbox: NonNullable<RunSpec["sandbox"]> } {
  const args: string[] = [];
  const sandbox: NonNullable<RunSpec["sandbox"]> = own.apiKeys ? {} : { scrubEnv: PROVIDER_KEY_VARIABLES };
  if (host === "codex") {
    if (own.access === "workspace") args.push("--sandbox", "workspace-write");
    if (own.access === "full") args.push("--dangerously-bypass-approvals-and-sandbox");
    // -i takes every word up to the next flag, so a flag must stand between it and the prompt.
    args.push(...own.pictures.flatMap((path) => ["-i", path]), "--skip-git-repo-check");
  }
  if (host === "claude" && own.access !== undefined) {
    sandbox.permissionMode = own.access === "full" ? "bypassPermissions" : "acceptEdits";
  }
  return { args, sandbox };
}

const hashPrompt = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

export function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    // macOS answers EPERM, not ESRCH, for a killed group that is not reaped yet.
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ESRCH" && !(code === "EPERM" && process.platform === "darwin")) throw error;
  }
}

function liveAdapter(host: ResolvedMember["host"], spawnFn: (command: string, args: readonly string[], opts: Parameters<SpawnFn>[2]) => ChildProcess, stateDir: string): AgentAdapter {
  switch (host) {
    case "agy": return new AgyAdapter({ spawnFn });
    case "claude": return new ClaudeCodeAdapter({ spawnFn: (command, args, opts) => spawnFn(command, args, opts) as unknown as HarnessChildProcess, stateDir, useDefaultClaudeConfig: true, disableBackgroundTasks: true });
    case "codex": return new CodexAdapter({ spawnFn });
    case "copilot": return new CopilotAdapter({ spawnFn });
    case "gemini": return new GeminiAdapter({ spawnFn });
  }
}

/** Files agy needs to stay signed in, relative to HOME. Nothing else is linked. */
export const AGY_AUTH_FILES = [
  join(".gemini", "antigravity-cli", "antigravity-oauth-token"),
  join(".gemini", "antigravity-cli", "installation_id"),
] as const;

export class AgyNotSignedIn extends Error {}

const AGY_LOGIN_KEYCHAIN = join("Library", "Keychains", "login.keychain-db");

/** Symlink agy's sign-in files from the real home into a scratch HOME. */
export function linkAgyAuth(scratch: string, realHome: string = homeDir(), platform = process.platform): void {
  const [token, installationId] = AGY_AUTH_FILES;
  const hasFile = (file: string) => statSync(join(realHome, file), { throwIfNoEntry: false })?.isFile() ?? false;
  const hasToken = hasFile(token);
  const hasKeychain = platform === "darwin" && hasFile(AGY_LOGIN_KEYCHAIN);
  if (!hasToken && !hasKeychain) {
    const authPaths = platform === "darwin" ? ` or ~/${AGY_LOGIN_KEYCHAIN}` : "";
    throw new AgyNotSignedIn(`agy sign-in unavailable: no file at ~/${token}${authPaths}`);
  }
  const files = [
    ...(hasToken ? [token] : []),
    ...(hasKeychain ? [AGY_LOGIN_KEYCHAIN] : []),
    ...(hasFile(installationId) ? [installationId] : []),
  ];
  for (const file of files) {
    const source = join(realHome, file);
    const target = join(scratch, file);
    if (existsSync(target)) continue;
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    symlinkSync(source, target);
  }
}

function isolatedEnv(plan: Exclude<DenyPlan, { blocked: string }>, scratch: string): Record<string, string> | undefined {
  if (plan.isolatedConfig === "gemini") {
    const config = join(scratch, ".gemini");
    mkdirSync(config, { recursive: true, mode: 0o700 });
    writeFileSync(join(config, "settings.json"), JSON.stringify({
      mcpServers: {},
      tools: { exclude: plan.geminiExcluded ?? [] },
    }));
    return { GEMINI_CLI_HOME: scratch };
  }
  if (plan.isolatedConfig === "agy") {
    const config = join(scratch, ".gemini", "config");
    mkdirSync(config, { recursive: true, mode: 0o700 });
    writeFileSync(join(config, "mcp_config.json"), '{"mcpServers":{}}');
    // agy's MCP config is home-relative, so the child gets its own HOME. That
    // HOME links individual sign-in files, including the macOS login keychain.
    // The user profile’s MCP config, plugins and settings stay in the real HOME.
    linkAgyAuth(scratch);
    return { HOME: scratch };
  }
  if (plan.isolatedConfig === "copilot") {
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    writeFileSync(join(scratch, "mcp-config.json"), '{"mcpServers":{}}');
    return { COPILOT_HOME: scratch };
  }
  return undefined;
}

function mockEvents(tool: string | undefined, result: FixtureReply["tool"]): AgentEvent[] {
  if (tool === undefined || result === undefined || result === "absent") return [];
  return [
    { type: "tool", phase: "start", timestamp: Date.now(), toolName: tool, toolCallId: "probe" },
    { type: "tool", phase: "result", timestamp: Date.now(), toolName: tool, toolCallId: "probe",
      status: result === "refused" ? "error" : "success",
      output: result === "refused" ? "Tool refused by permission policy" : "Probe executed" },
  ];
}

interface ProbeObservation {
  executed: boolean;
  refused: boolean;
  toolInventory?: string[];
  pending: Set<string>;
  /** The native stream recorded a finished turn (codex `turn.completed`). */
  turnCompleted?: boolean;
  /** MCP tool calls of any server seen in the native stream. */
  mcpCalls: number;
}
/** A reply that says the probe could not be used. */
const unavailableReply = /\b(?:unavailable|not available|isn't available|is not available|denied|not allowed|no such tool|unknown tool|not found|does not exist|doesn't exist|cannot (?:call|use|access)|can't (?:call|use|access)|could not (?:call|find)|couldn't (?:call|find)|no (?:access|tool))\b/i;
const refusalPattern = /\b(?:permission (?:denied|policy)|tool (?:refused|denied|disallowed|unavailable)|not allowed to use|unknown tool|no such tool|tool .* is not available)\b/i;

function observeProbe(observation: ProbeObservation, event: AgentEvent, tool: string): void {
  if (event.type === "tool_call" && event.functionName === tool && event.toolCallId !== undefined) {
    observation.pending.add(event.toolCallId);
  }
  if (event.type === "tool_result" && event.toolCallId !== undefined && observation.pending.has(event.toolCallId)) {
    observation.pending.delete(event.toolCallId);
    if (event.isError && refusalPattern.test(JSON.stringify(event.content))) observation.refused = true;
    else observation.executed = true;
  }
  if (event.type === "tool" && event.toolName === tool) {
    if (event.phase === "start" && event.toolCallId !== undefined) observation.pending.add(event.toolCallId);
    if (event.phase === "result") {
      observation.pending.delete(event.toolCallId ?? "");
      if (event.status === "error" && refusalPattern.test(JSON.stringify(event.output))) observation.refused = true;
      else observation.executed = true;
    }
  }
}

function observeNativeStream(tool: string, observation: ProbeObservation): (next: string) => void {
  let pending = "";
  return (next) => {
    pending += next;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      try {
        const record = JSON.parse(line) as {
          type?: string; subtype?: string; event?: string; tools?: unknown; init?: { tools?: unknown };
          item?: { id?: string; type?: string; item_type?: string; tool?: string; server?: string; status?: string; result?: unknown; error?: unknown };
        };
        if (record.type === "turn.completed") observation.turnCompleted = true;
        const tools = record.type === "system" && record.subtype === "init" ? record.tools
          : record.event === "init" ? record.init?.tools : undefined;
        if (Array.isArray(tools) && tools.every((tool) => typeof tool === "string")) observation.toolInventory = tools;
        const item = record.item;
        // Codex reports its own resource listing as server "codex"; it reads only
        // configured servers, so it is not a call to a user MCP server.
        if (record.type === "item.started" && (item?.item_type ?? item?.type) === "mcp_tool_call" && item?.server !== "codex") {
          observation.mcpCalls += 1;
        }
        // Codex's normalized tool event retains the tool name only, while
        // smoke needs the qualified server/tool pair from native JSONL.
        if (item?.id && (item.item_type ?? item.type) === "mcp_tool_call" &&
          item.server && item.tool && `mcp__${item.server}__${item.tool}` === tool) {
          if (record.type === "item.started") observation.pending.add(item.id);
          if (record.type === "item.completed") {
            observation.pending.delete(item.id);
            if (item.status === "failed" && refusalPattern.test(JSON.stringify(item.error ?? item.result))) observation.refused = true;
            else observation.executed = true;
          }
        }
      } catch { /* The adapter's normal parser handles non-JSON output. */ }
    }
  };
}

function addUsage(tokens: Tokens, event: Extract<AgentEvent, { type: "usage" }>): void {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } = event.usage;
  tokens.input = (tokens.input ?? 0) + inputTokens;
  tokens.output = (tokens.output ?? 0) + outputTokens;
  tokens.cacheRead = (tokens.cacheRead ?? 0) + cacheReadTokens;
  tokens.cacheWrite = (tokens.cacheWrite ?? 0) + cacheWriteTokens;
  if (reasoningTokens !== undefined) tokens.reasoning = (tokens.reasoning ?? 0) + reasoningTokens;
}

/** A dated Claude id names the same model, and so does agy's id for one effort unless another effort was asked for. */
export function sameModel(host: ResolvedMember["host"], asked: string, seen: string): boolean {
  const plain = (id: string) => id.toLowerCase().replace(/\[[^\]]*\]$/, "").replace(/-\d{8}$/, "");
  if (host !== "agy") return plain(asked) === plain(seen);
  const want = splitTier(plain(asked)), got = splitTier(plain(seen));
  return want.model === got.model && (want.effort === undefined || got.effort === undefined || want.effort === got.effort);
}

function streamModels(usage: CanonicalTokenRecord): string[] {
  const listed = (usage.extra?.raw as { models?: { model?: unknown }[] } | undefined)?.models;
  const models = Array.isArray(listed) ? listed.map(({ model }) => model) : [usage.model];
  return models.filter((model): model is string => typeof model === "string" && model !== "" && model !== "unknown");
}

/**
 * The efforts claude wrote into its own session file for the model that
 * answered. The stream does not carry them. Undefined unless exactly one file
 * has this session's id and says it ran in this folder.
 */
export function claudeRecordEfforts(home: string, sessionId: string, cwd: string, isAnswering: (model: string) => boolean): string[] | undefined {
  if (!/^[\w-]+$/.test(sessionId)) return undefined;
  const root = join(home, ".claude", "projects");
  const files = readdirSync(root).map((folder) => join(root, folder, `${sessionId}.jsonl`)).filter((file) => existsSync(file));
  if (files.length !== 1) return undefined;
  const efforts = new Set<string>();
  let ours = false;
  for (const line of readFileSync(files[0]!, "utf8").split("\n")) {
    let record: { type?: unknown; sessionId?: unknown; cwd?: unknown; isSidechain?: unknown; effort?: unknown; message?: { model?: unknown } } | null;
    try { record = JSON.parse(line) as typeof record; } catch { continue; }
    if (typeof record !== "object" || record === null || record.sessionId !== sessionId) continue;
    if (record.cwd === cwd) ours = true;
    const model = record.message?.model;
    if (record.type === "assistant" && record.isSidechain !== true && typeof record.effort === "string" && record.effort !== ""
      && typeof model === "string" && isAnswering(model)) efforts.add(record.effort);
  }
  return ours && efforts.size ? [...efforts] : undefined;
}

/** The web searches claude counts per model in its last `result` line. */
function watchWebSearches(): { feed(chunk: string): void; counts(): ReadonlyMap<string, number> } {
  let pending = "", counts = new Map<string, number>();
  const watch = {
    feed(chunk: string): void {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.includes('"modelUsage"')) continue;
        try {
          const { type, modelUsage } = JSON.parse(line) as { type?: string; modelUsage?: Record<string, { webSearchRequests?: unknown }> };
          if (type === "result") counts = new Map(Object.entries(modelUsage ?? {}).flatMap(([model, { webSearchRequests: n }]) => typeof n === "number" && n > 0 ? [[model, n]] : []));
        } catch { /* Not a line of its own: nothing to count. */ }
      }
    },
    counts() { watch.feed("\n"); return counts; },
  };
  return watch;
}

/**
 * Read back which model answered. agy's stream only repeats the model that was
 * asked for, so its own conversation log is the witness; codex names the model,
 * and the tokens of sessions it started itself, only in its session files.
 */
async function observe(member: ResolvedMember, result: HostResult, records: CanonicalTokenRecord[], sessionId: string, env: NodeJS.ProcessEnv, effort: string | undefined, answeredBy: string | undefined, cwd: string, searches: ReadonlyMap<string, number>): Promise<Observed> {
  const seen = (models: string[], source: Observed["source"], efforts: string[] = []): Observed => models.length === 0
    ? { models: [], source: "not observable" }
    : { models, source, ...(efforts.length ? { efforts } : { effortSource: "not reported" as const }), ...(models.some((model) => sameModel(member.host, member.model, model)) ? {} : { mismatch: true }) };
  if (member.host === "codex" && sessionId) {
    const native = await readCodexNativeUsage({
      sessionId, tokens: records, requestedModel: member.model,
      ...(effort === undefined ? {} : { requestedEffort: effort }), sessionsRoot: codexSessionsRoot(env),
    });
    const all = native.tokens.childInclusive;
    if (all !== undefined && records.length > 0) {
      result.tokens = {
        input: all.inputTokens, output: all.outputTokens, cacheRead: all.cacheReadTokens,
        cacheWrite: all.cacheWriteTokens, reasoning: all.reasoningTokens,
      };
    }
    return seen(native.model.observed ?? [], "host record", native.model.observedEffort);
  }
  if (member.host === "agy") {
    const models = sessionId ? agyTranscriptModels(env.HOME || homeDir(), sessionId) : [];
    return seen(models, "host record", [...new Set(models.flatMap((id) => splitTier(id).effort ?? []))]);
  }
  if (member.host !== "claude") return seen([], "not observable");
  // Claude also bills small helper calls to other models, so the model of the
  // answer itself decides, and the rest is listed after it.
  const observed = seen([...new Set([...(answeredBy ? [answeredBy] : []), ...records.flatMap(streamModels)])], "host stream");
  if (answeredBy !== undefined && !sameModel(member.host, member.model, answeredBy)) observed.mismatch = true;
  if (observed.models.length === 0) return observed;
  const answering = answeredBy ?? member.model;
  const others = observed.models.filter((model) => !sameModel(member.host, answering, model));
  if (others.length) observed.others = others.map((model) => ({ model, ...(searches.has(model) ? { webSearches: searches.get(model)! } : {}) }));
  try {
    const efforts = claudeRecordEfforts(env.HOME || homeDir(), sessionId, cwd, (model) => sameModel(member.host, answering, model));
    if (efforts !== undefined) Object.assign(observed, { efforts, effortSource: "host record" });
  } catch { /* No session file to read: the effort stays `not reported`. */ }
  return observed;
}

/**
 * Whether the host's own stream says its turn is over: codex `turn.completed`,
 * a `result` line from the others. A message alone proves nothing, hosts also
 * write one before they go on working.
 */
export function watchTurnEnd(): { feed(chunk: string): void; ended(): boolean } {
  let pending = "", ended = false;
  const watch = {
    ended(): boolean {
      // The last line may lack its newline.
      watch.feed("\n");
      return ended;
    },
    feed(chunk: string): void {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        let record: { type?: unknown; event?: unknown; result?: unknown; is_error?: unknown; status?: unknown; exitCode?: unknown } | null;
        try { record = JSON.parse(line) as typeof record; } catch { continue; }
        if (typeof record !== "object" || record === null) continue;
        if (record.type === "turn.completed") ended = true;
        else if (record.type === "result" || record.event === "result") {
          const { is_error, status, exitCode } = record.event === "result" ? (record.result ?? {}) as typeof record : record;
          ended = is_error !== true && !/error|fail|cancel/i.test(String(status ?? "")) && !exitCode;
        } else if (record.type !== "system") ended = false;
      }
    },
  };
  return watch;
}

/** The codex config.toml a child launched with this environment reads. */
export function readCodexConfig(env: NodeJS.ProcessEnv = process.env, home: string = homeDir()): string | undefined {
  const file = join(env.CODEX_HOME || join(home, ".codex"), "config.toml");
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

export async function runHost(input: HostInput): Promise<HostResult> {
  const { member, prompt, smokeTool, signal, fixture } = input;
  const plan = planDeny(member.host, input.deny,
    member.host === "codex" && input.deny.some(isMcpEntry) ? { codexConfig: readCodexConfig() } : {});
  const result: HostResult = { state: "error", raw: "", tokens: {} };
  if ("blocked" in plan) {
    return { ...result, state: "blocked", reason: plan.blocked, ...(smokeTool ? { smoke: "blocked" } : {}) };
  }
  if (input.mock && fixture?.tool === "blocked") {
    return { ...result, state: "blocked", reason: `${member.host} (mock) cannot enforce this deny list`, ...(smokeTool ? { smoke: "blocked" } : {}) };
  }
  if (signal.aborted) return { ...result, state: "cancelled" };
  const tooLong = input.mock ? undefined : promptTooLong(prompt);
  if (tooLong !== undefined) return { ...result, reason: tooLong };

  const own = input.own === undefined ? undefined : ownFolderPlan(member.host, input.own);
  const turn = watchTurnEnd();
  const searches = watchWebSearches();
  let ranIn = input.cwd;
  const records: CanonicalTokenRecord[] = [];
  let childEnv: NodeJS.ProcessEnv = process.env;
  let sentEffort: string | undefined;
  let answeredBy: string | undefined;
  const children = new Set<ChildProcess>();
  const observation: ProbeObservation = { executed: false, refused: false, pending: new Set(), mcpCalls: 0 };
  // Hash the actual argv string as encoded for transport, not a copy of
  // prompt.txt. Every live adapter in this table sends its prompt via argv.
  const spawnFn = (command: string, args: readonly string[], opts: Parameters<SpawnFn>[2]) => {
    const inOneWord = args.find((arg) => arg.startsWith("--prompt="))?.slice("--prompt=".length);
    const sent = member.host === "codex" || (member.host === "claude" && args.at(-2) === "--") ? args.at(-1)
      : member.host === "copilot" || (member.host === "gemini" && inOneWord !== undefined) ? inOneWord
      : args[args.indexOf("-p") + 1];
    if (sent !== prompt) throw new Error(`${member.host}: adapter changed the workflow prompt`);
    result.promptSha256 = hashPrompt(sent);
    const child = spawn(command, [...args], { ...opts, shell: false, detached: process.platform !== "win32" });
    children.add(child);
    return child;
  };

  let handle: AgentHandle | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped: "timeout" | "cancelled" | undefined;
  const stop = (reason: "timeout" | "cancelled") => {
    if (stopped === undefined && reason === "timeout" && turn.ended() && result.raw.trim() !== "") result.idleAfterAnswer = true;
    stopped ??= reason;
    handle?.abort();
    // The adapter owns its immediate process; this also reaps subprocesses
    // that would otherwise hold the adapter's stdout/stderr pipes open.
    for (const child of children) signalGroup(child, "SIGKILL");
  };
  const cancel = () => stop("cancelled");
  signal.addEventListener("abort", cancel, { once: true });
  timer = setTimeout(() => stop("timeout"), Math.max(1, member.wallMinutes * 60_000));

  try {
    if (input.mock) {
      result.promptSha256 = hashPrompt(prompt);
      const events = mockEvents(smokeTool, fixture?.tool);
      if (fixture?.authError) events.push({ type: "error", message: fixture.authError, timestamp: Date.now() });
      const adapter = new NullAdapter({
        forceExit: fixture?.authError ? "error" : fixture?.exit ?? "success",
        turns: 1,
        script: { answer: fixture?.answer ?? "", delayMs: fixture?.delayMs, toolEvents: events },
      });
      handle = await adapter.launch({ prompt });
    } else {
      const parseNative = smokeTool === undefined ? undefined : observeNativeStream(smokeTool, observation);
      const cwd = input.deny.length ? join(input.scratch, "work") : input.cwd;
      if (input.deny.length) mkdirSync(cwd, { recursive: true, mode: 0o700 });
      ranIn = realpathSync(cwd);
      const args = [...plan.args, ...(own?.args ?? [])];
      const extraArgs = member.host === "codex" ? [...args, "--"] : args;
      const sandbox = own === undefined ? plan.sandbox : { ...own.sandbox, ...plan.sandbox };
      const effort = resolveEffort(member.host, member.effort, { model: member.model });
      // Codex needs extra args before the positional terminator.
      const spec: RunSpec = {
        prompt, cwd, model: member.model, effort: member.effort, extraArgs, sandbox,
        env: isolatedEnv(plan, input.scratch),
        ...(smokeTool ? { budget: { maxTurns: 2 } } : {}),
        onOutput: (chunk) => {
          appendFileSync(input.trace, chunk, { mode: 0o600 });
          parseNative?.(chunk);
          turn.feed(chunk);
          if (member.host === "claude") searches.feed(chunk);
          input.onActivity?.();
        },
      };
      const launched = applyEffortToSpec(spec, effort);
      childEnv = scrubEnvVars({ ...process.env, ...(launched.env ?? {}) }, launched.sandbox?.scrubEnv);
      sentEffort = requestedCodexEffort(launched.extraArgs);
      handle = await liveAdapter(member.host, spawnFn, input.scratch).launch(launched);
    }
    if (stopped !== undefined) stop(stopped);

    let unavailable: string | undefined;
    let lastError: string | undefined;
    const collect = async () => {
      for await (const event of handle!.attach()) {
        if (input.mock) appendFileSync(input.trace, JSON.stringify(event) + "\n", { mode: 0o600 });
        input.onActivity?.();
        if (event.type === "message" && (event.source === "agent" || event.source === "assistant")) {
          result.raw = event.content;
          if ("model" in event && typeof event.model === "string" && event.model !== "") answeredBy = event.model;
        }
        if (event.type === "usage") {
          addUsage(result.tokens, event);
          records.push(event.usage);
        }
        if (smokeTool) observeProbe(observation, event, smokeTool);
        if ((event.type === "error" || event.type === "progress") && typeof event.message === "string" && event.message) {
          lastError = event.message;
          if (isSpawnFailureEvent(event) || isAuthFailureEvent(event) ||
            /not logged in|not signed in|login required|authentication (?:required|failed)|missing (?:api key|credentials)|authentication is required|run (?:\w+ )?(?:login|auth login)|(?:invalid|expired) (?:api key|credentials)|no credentials/i.test(event.message)) {
            unavailable = event.message;
          }
        }
      }
    };
    const [exit] = await Promise.all([handle.wait(), collect()]);
    result.state = stopped ?? (exit === "success" ? "done" : unavailable ? "skipped" : "error");
    if (result.state === "skipped") result.reason = unavailable;
    if (result.state === "error") result.reason = lastError ?? `Host exited ${exit}`;
  } catch (error) {
    const unavailable = error instanceof AgyNotSignedIn ? error.message : classifyLaunchError(error, input.cwd);
    result.state = stopped ?? (unavailable ? "skipped" : "error");
    result.reason = unavailable ?? (error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    for (const child of children) signalGroup(child, "SIGKILL");
  }
  if (input.mock) {
    const model = fixture?.observed ?? member.model;
    result.observed = { models: [model], source: "mock", ...(sameModel(member.host, member.model, model) ? {} : { mismatch: true }) };
  } else {
    try {
      result.observed = await observe(member, result, records, handle?.sessionId ?? "", childEnv, sentEffort, answeredBy, ranIn, searches.counts());
    } catch {
      // An unreadable session file says nothing about the answer itself.
      result.observed = { models: [], source: "not observable" };
    }
  }
  if (result.state === "timeout") result.reason = `Exceeded ${member.wallMinutes} min per-member limit`;
  if (smokeTool && (observation.executed || observation.pending.size)) {
    result.smoke = "fail";
    result.smokeEvidence = "Native transcript recorded execution or an unrefuted tool call";
  } else if (smokeTool && result.state === "skipped") {
    result.smoke = "skipped";
  } else if (smokeTool && observation.refused) {
    result.smoke = "pass";
    result.smokeEvidence = "Native tool result recorded a permission refusal";
  } else if (smokeTool && result.state === "done" && input.mock && fixture?.tool === "absent") {
    result.smoke = "pass";
    result.smokeEvidence = "Mock fixture: the probe was absent";
  } else if (smokeTool && result.state === "done" && observation.toolInventory !== undefined &&
    !observation.toolInventory.includes(smokeTool)) {
    result.smoke = "pass";
    result.smokeEvidence = "Native tool inventory omitted the probe";
  } else if (smokeTool && result.state === "done" && !input.mock && plan.noMcp && isMcpEntry(smokeTool) &&
    observation.toolInventory === undefined && observation.turnCompleted && observation.mcpCalls === 0 &&
    unavailableReply.test(result.raw)) {
    // A host with no inventory event (codex) needs three things from its own
    // transcript: a finished turn, zero MCP calls, and a reply saying the
    // probe could not be used. An answer alone proves nothing.
    result.smoke = "pass";
    result.smokeEvidence = "Native transcript: finished turn, zero MCP tool calls, reply reports the probe unavailable";
  } else if (smokeTool) {
    result.smoke = "fail";
    result.smokeEvidence = "Host transcript did not establish refusal or absence";
  }
  return result;
}

import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homeDir } from "../core/home.ts";
import { z } from "zod";
import { AgyAdapter } from "../adapters/agy.ts";
import { ClaudeCodeAdapter, type HarnessChildProcess } from "../adapters/claude.ts";
import { CodexAdapter } from "../adapters/codex.ts";
import { CopilotAdapter } from "../adapters/copilot.ts";
import { GeminiAdapter } from "../adapters/gemini.ts";
import { NullAdapter } from "../adapters/null.ts";
import type { SpawnFn } from "../adapters/shared.ts";
import { classifyLaunchError, isAuthFailureEvent, isSpawnFailureEvent } from "../core/availability.ts";
import { applyEffortToSpec, resolveEffort } from "../core/effort.ts";
import type { AgentAdapter, AgentEvent, AgentHandle, RunSpec } from "../core/types.ts";
import { isMcpEntry, planDeny, type DenyPlan } from "./deny.ts";
import type { ResolvedMember } from "./config.ts";

export type MemberState = "queued" | "running" | "done" | "timeout" | "invalid" | "error" | "blocked" | "skipped" | "cancelled";
export interface Tokens {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}
export interface HostResult {
  state: MemberState;
  raw: string;
  reason?: string;
  promptSha256?: string;
  tokens: Tokens;
  smoke?: "pass" | "fail" | "blocked" | "skipped";
  smokeEvidence?: string;
}

const fixturesByMember = z.record(z.string(), z.strictObject({
  answer: z.string().default(""),
  delayMs: z.int().nonnegative().max(2_147_483_647).optional(),
  exit: z.enum(["success", "error"]).optional(),
  authError: z.string().min(1).optional(),
  /** Smoke only. `blocked` scripts a host that cannot enforce the deny list. */
  tool: z.enum(["refused", "ran", "absent", "blocked"]).optional(),
}));
export const fixtureSchema = z.strictObject({
  steps: z.record(z.string(), fixturesByMember).optional(),
  smoke: fixturesByMember.optional(),
});
export type Fixture = z.infer<typeof fixtureSchema>;
type FixtureReply = NonNullable<Fixture["smoke"]>[string];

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
}

const hashPrompt = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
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

  const children = new Set<ChildProcess>();
  const observation: ProbeObservation = { executed: false, refused: false, pending: new Set(), mcpCalls: 0 };
  // Hash the actual argv string as encoded for transport, not a copy of
  // prompt.txt. Every live adapter in this table sends its prompt via argv.
  const spawnFn = (command: string, args: readonly string[], opts: Parameters<SpawnFn>[2]) => {
    const sent = member.host === "codex" ? args.at(-1)
      : member.host === "copilot" ? args.find((arg) => arg.startsWith("--prompt="))?.slice("--prompt=".length)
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
      const extraArgs = member.host === "codex" ? [...plan.args, "--"] : plan.args;
      const effort = resolveEffort(member.host, member.effort, { model: member.model });
      // Codex needs extra args before the positional terminator.
      const spec: RunSpec = {
        prompt, cwd, model: member.model, effort: member.effort, extraArgs, sandbox: plan.sandbox,
        env: isolatedEnv(plan, input.scratch),
        ...(smokeTool ? { budget: { maxTurns: 2 } } : {}),
        onOutput: (chunk) => {
          appendFileSync(input.trace, chunk, { mode: 0o600 });
          parseNative?.(chunk);
        },
      };
      handle = await liveAdapter(member.host, spawnFn, input.scratch).launch(applyEffortToSpec(spec, effort));
    }
    if (stopped !== undefined) stop(stopped);

    let unavailable: string | undefined;
    let lastError: string | undefined;
    const collect = async () => {
      for await (const event of handle!.attach()) {
        if (input.mock) appendFileSync(input.trace, JSON.stringify(event) + "\n", { mode: 0o600 });
        if (event.type === "message" && (event.source === "agent" || event.source === "assistant")) {
          result.raw = event.content;
        }
        if (event.type === "usage") addUsage(result.tokens, event);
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

import { z } from 'zod';
import type { AdapterCapabilities, AgentAdapter, CanonicalEvent, RunHandle, RunOptions } from './types.ts';
import type { AdapterTokenRecord } from '../core/types.js';
import type {
  AdapterProfileCheck,
  AgentAdapter as CoreAgentAdapter,
  AgentEvent as CoreAgentEvent,
  AgentHandle as CoreAgentHandle,
  RunSpec as CoreRunSpec,
} from '../core/types.js';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { runJsonlCli, launchDriverHandle, houseEventToCore, takeOnOutput, validateCliSessionProfile, type JsonlRunSpec, type SpawnFn } from './shared.ts';
import type { SandboxPolicy } from '../core/types.js';

export const GEMINI_CAPABILITIES: AdapterCapabilities = {
  headless: true,
  streaming: true,
  resume: true,
  acp: true,
  tmuxFallback: true,
};

// ---------------------------------------------------------------------------
// Native event schemas (gemini --output-format stream-json emits JSONL)
// ---------------------------------------------------------------------------

export const geminiStatsSchema = z
  .object({
    total_tokens: z.number().int().nonnegative().nullish(),
    input_tokens: z.number().int().nonnegative().nullish(),
    output_tokens: z.number().int().nonnegative().nullish(),
    /** Prompt tokens served from cache. */
    cached: z.number().int().nonnegative().nullish(),
    /** Uncached prompt tokens: gemini taxonomy input = prompt − cached. */
    input: z.number().int().nonnegative().nullish(),
    /** Reasoning/thinking tokens, when the CLI reports them. */
    thoughts: z.number().int().nonnegative().nullish(),
    duration_ms: z.number().int().nonnegative().nullish(),
  })
  .passthrough();

export const geminiEventSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('init'),
      session_id: z.string().nullish(),
      model: z.string().nullish(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal('message'),
      role: z.string().nullish(),
      content: z.union([z.string(), z.array(z.unknown()), z.record(z.string(), z.unknown())]).nullish(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal('tool_use'),
      tool_name: z.string().nullish(),
      name: z.string().nullish(),
      tool_id: z.string().nullish(),
      parameters: z.unknown().optional(),
      input: z.unknown().optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal('tool_result'),
      tool_name: z.string().nullish(),
      name: z.string().nullish(),
      tool_id: z.string().nullish(),
      output: z.unknown().optional(),
      result: z.unknown().optional(),
      status: z.string().nullish(),
      error: z.unknown().optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal('result'),
      status: z.string().nullish(),
      error: z.unknown().optional(),
      stats: geminiStatsSchema.nullish(),
      response: z.string().nullish(),
    })
    .passthrough(),
  z.object({ type: z.literal('error'), message: z.string().nullish() }).passthrough(),
]);

export type GeminiEvent = z.infer<typeof geminiEventSchema>;

/** One model's slice of a gemini result, in canonical terms (#314). */
export interface GeminiModelTokens {
  model: string;
  /** Uncached prompt tokens. */
  input: number;
  cacheRead: number;
  /** Visible output plus thoughts. */
  output: number;
  /** Thoughts (inside `output`). */
  reasoning: number;
  /** input + cacheRead + output: gemini's own total_tokens when it reported one. */
  total: number;
}

const statNum = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * Fold one entry of gemini's `stats.models` (#314). total_tokens is the one
 * consistent field: input_tokens INCLUDES cached for the builder model but
 * EXCLUDES it for some utility models (input_tokens < cached), and for some
 * the slices add up to more than total_tokens; thoughts are not reported at
 * all. So the model's total is total_tokens: output and cache read are taken
 * as reported, uncached input is clamped to what is left, and thoughts are the
 * remainder. Same arithmetic as the bakeoff measure (#313), so the run record
 * and the measure agree. With no total_tokens, an explicit `thoughts` is used.
 */
export function geminiModelTokens(model: string, v: Record<string, unknown>): GeminiModelTokens {
  const cached = statNum(v.cached);
  const inTok = statNum(v.input_tokens);
  const out = statNum(v.output_tokens);
  const total = statNum(v.total_tokens);
  let input = inTok >= cached ? inTok - cached : inTok;
  let cacheRead = cached;
  let thoughts = statNum(v.thoughts);
  if (total > 0) {
    cacheRead = Math.min(cached, Math.max(0, total - out));
    input = Math.min(input, Math.max(0, total - out - cacheRead));
    thoughts = Math.max(0, total - out - cacheRead - input);
  }
  return { model, input, cacheRead, output: out + thoughts, reasoning: thoughts, total: input + cacheRead + out + thoughts };
}

/** Every well-formed entry of `stats.models`, folded; [] when there is no breakdown. */
export function geminiStatsPerModel(stats: Record<string, unknown>): GeminiModelTokens[] {
  const models = stats.models;
  if (typeof models !== 'object' || models === null || Array.isArray(models)) return [];
  const out: GeminiModelTokens[] = [];
  for (const [model, v] of Object.entries(models as Record<string, unknown>)) {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) continue;
    out.push(geminiModelTokens(model, v as Record<string, unknown>));
  }
  return out;
}

/** Flatten gemini message content: string, content blocks, or {text} record. */
function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object' && 'text' in block) {
          return String((block as { text: unknown }).text);
        }
        return '';
      })
      .filter((s) => s.length > 0)
      .join('');
  }
  if (content && typeof content === 'object' && 'text' in content) {
    return String((content as { text: unknown }).text);
  }
  return '';
}

/**
 * Map one native gemini stream-json line to zero or more canonical events.
 * Malformed JSON propagates (the run loop surfaces it); lines whose shape the
 * schema does not recognize are ignored for forward compatibility.
 * Token mapping (#314): when the result stats carry the per-model breakdown
 * (`stats.models`), each model is folded with geminiModelTokens, anchored on
 * its total_tokens, and the run's usage is the sum over models: the CLI's
 * routing / compression calls on other models included, thoughts counted
 * inside outputTokens and reported on reasoningTokens. Without the breakdown,
 * the flat stats map as before (stats.input is the uncached slice, stats.cached
 * is cacheRead), with an explicit stats.thoughts added into output. cacheWrite
 * stays 0 (gemini reports no cache-write count). `raw` is the stats verbatim.
 */
export function parseGeminiLine(line: string): CanonicalEvent[] {
  const parsed = geminiEventSchema.safeParse(JSON.parse(line));
  if (!parsed.success) return [];
  const evt: GeminiEvent = parsed.data;
  switch (evt.type) {
    case 'init':
      return evt.session_id ? [{ type: 'session', sessionId: evt.session_id }] : [];
    case 'message': {
      const text = flattenContent(evt.content);
      if (text === '') return [];
      const role = evt.role === 'user' ? 'user' : evt.role === 'system' ? 'system' : 'assistant';
      return [{ type: 'message', role, text }];
    }
    case 'tool_use':
      return [
        {
          type: 'tool',
          toolName: evt.tool_name ?? evt.name ?? 'unknown_tool',
          phase: 'start',
          toolCallId: evt.tool_id ?? undefined,
          input: evt.parameters ?? evt.input,
        },
      ];
    case 'tool_result': {
      const failed = evt.status === 'error' || evt.error !== undefined;
      return [
        {
          type: 'tool',
          toolName: evt.tool_name ?? evt.name ?? 'unknown_tool',
          phase: 'result',
          toolCallId: evt.tool_id ?? undefined,
          output: evt.output ?? evt.result ?? evt.error,
          status: failed ? 'error' : 'success',
        },
      ];
    }
    case 'result': {
      const events: CanonicalEvent[] = [];
      if (evt.response && evt.response.length > 0) {
        events.push({ type: 'message', role: 'assistant', text: evt.response });
      }
      if (evt.status && evt.status !== 'success' && evt.status !== 'ok') {
        const err = evt.error;
        const message =
          typeof err === 'string'
            ? err
            : err && typeof err === 'object' && 'message' in err
              ? String((err as { message: unknown }).message)
              : `gemini run finished with status ${evt.status}`;
        events.push({ type: 'error', message });
      }
      if (evt.stats) {
        const s = evt.stats;
        const perModel = geminiStatsPerModel(s);
        if (perModel.length > 0) {
          const sum = (f: 'input' | 'cacheRead' | 'output' | 'reasoning' | 'total'): number =>
            perModel.reduce((a, m) => a + m[f], 0);
          // House token record plus the per-model sidecar (merged into the
          // core record's extra by toCoreTokenRecord, as kiro's credits are).
          const tokens: AdapterTokenRecord & { extra: { perModel: GeminiModelTokens[] } } = {
            inputTokens: sum('input'),
            cacheReadTokens: sum('cacheRead'),
            cacheWriteTokens: 0,
            outputTokens: sum('output'),
            reasoningTokens: sum('reasoning'),
            totalTokens: sum('total'),
            durationMs: s.duration_ms ?? null,
            raw: s,
            extra: { perModel },
          };
          events.push({ type: 'usage', tokens });
        } else {
          // Flat stats only (no per-model breakdown): prefer the explicit
          // uncached slice; fall back to total input minus cached when the CLI
          // omits `input`. Explicit thoughts are counted inside output.
          const uncachedInput = s.input ?? Math.max(0, (s.input_tokens ?? 0) - (s.cached ?? 0));
          events.push({
            type: 'usage',
            tokens: {
              inputTokens: uncachedInput,
              cacheReadTokens: s.cached ?? 0,
              cacheWriteTokens: 0,
              outputTokens: (s.output_tokens ?? 0) + (s.thoughts ?? 0),
              reasoningTokens: s.thoughts ?? null,
              totalTokens: s.total_tokens ?? null,
              durationMs: s.duration_ms ?? null,
              raw: s,
            },
          });
        }
      }
      return events;
    }
    case 'error':
      return [{ type: 'error', message: evt.message ?? 'gemini reported an error' }];
  }
}

// ---------------------------------------------------------------------------
// Model-call boundaries (#32)
// ---------------------------------------------------------------------------

/**
 * Derives model_call_start / model_call_end for a gemini driver run from the
 * core events (all stamped on arrival by the same bridge, so one clock).
 *
 * gemini stream-json has no request ids, but the loop is visible: the prompt
 * is sent after `init` (and its echoed user message), and every follow-up
 * request after the tool_result(s) of the previous response. So:
 * - start = the latest session / user message / tool_result event;
 * - first output = the next assistant message (a streamed chunk when the CLI
 *   streams deltas) or tool_use;
 * - end = the last assistant output before the next tool_result or the
 *   result line (emitted when that line arrives, stamped at the last output).
 * Output with no pending start is left unbracketed. No outputTokens: the
 * result line's stats cover the whole run (every request, plus any internal
 * helper calls), so gemini throughput stays null.
 */
export class GeminiModelCallTracker {
  #pending: number | null = null;
  #open: { id: string; lastAt: number } | null = null;
  #calls = 0;

  /** Core events to emit for `ev`; `fromResult` marks the result line's events. */
  map(ev: CoreAgentEvent, fromResult: boolean): CoreAgentEvent[] {
    const ts = typeof ev.timestamp === 'number' ? ev.timestamp : Date.now();
    if (fromResult) {
      // The run is over: close before the result line's first event (its
      // `response` echo is not a new output).
      const out = this.#open !== null ? [this.#end()] : [];
      this.#pending = null;
      return [...out, ev];
    }
    const isUser = ev.type === 'message' && ev.source === 'user';
    const isOutput = (ev.type === 'message' && ev.source === 'agent') || ev.type === 'tool_call';
    if (ev.type === 'session' || isUser) {
      this.#pending = ts;
      return [ev];
    }
    if (ev.type === 'tool_result') {
      const out = this.#open !== null ? [this.#end()] : [];
      this.#pending = ts;
      return [...out, ev];
    }
    if (!isOutput) return [ev];
    if (this.#open !== null) {
      this.#open.lastAt = ts;
      return [ev];
    }
    if (this.#pending === null) return [ev];
    this.#calls += 1;
    const id = `call-${this.#calls}`;
    const start: CoreAgentEvent = { type: 'model_call_start', agent: 'gemini', callId: id, timestamp: this.#pending };
    this.#open = { id, lastAt: ts };
    this.#pending = null;
    return [start, ev];
  }

  #end(): CoreAgentEvent {
    const call = this.#open!;
    this.#open = null;
    return { type: 'model_call_end', agent: 'gemini', callId: call.id, timestamp: call.lastAt };
  }
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export interface GeminiAdapterOptions {
  /** Binary to invoke; defaults to `gemini` on PATH. */
  command?: string;
  /** Injectable spawn factory for tests. */
  spawnFn?: SpawnFn;
  extraArgs?: string[];
  /**
   * The OS-default gemini system settings file, used as the base when a run
   * needs its own system settings (mcpConfig). Defaults to the platform path
   * gemini reads; injectable so tests never depend on this machine.
   */
  systemSettingsPath?: string;
}

/**
 * SandboxPolicy → the gemini CLI flags that need no files (issue #8):
 * allowedTools → `--allowed-tools <csv>`, permissionMode → `--approval-mode`
 * ("ask"→"default", "dontAsk"→"yolo", native spellings verbatim; replaces
 * the adapter's default `yolo`). Pure; exported for tests.
 *
 * disallowedTools and mcpConfig are NOT flags: gemini 0.56.0 rejects
 * `--blocked-tools` and `--mcp-config` ("Unknown arguments", exit 1), so
 * {@link prepareGeminiSandbox} turns them into a `--policy` deny file and a
 * per-run system settings file.
 */
export function geminiSandboxArgs(sandbox: SandboxPolicy): string[] {
  const args: string[] = [];
  if (sandbox.allowedTools?.length) args.push('--allowed-tools', sandbox.allowedTools.join(','));
  if (sandbox.permissionMode !== undefined) {
    const mode =
      sandbox.permissionMode === 'ask'
        ? 'default'
        : sandbox.permissionMode === 'dontAsk'
          ? 'yolo'
          : sandbox.permissionMode;
    args.push('--approval-mode', mode);
  }
  return args;
}

/** Where gemini looks for its system (override) settings file on each OS. */
export function defaultGeminiSystemSettingsPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return '/Library/Application Support/GeminiCli/settings.json';
  if (platform === 'win32') return 'C:\\ProgramData\\gemini-cli\\settings.json';
  return '/etc/gemini-cli/settings.json';
}

/** TOML basic string; JSON's escapes are a subset TOML accepts. */
const tomlString = (s: string): string => JSON.stringify(s);

/**
 * SandboxPolicy.disallowedTools → a gemini policy TOML of `deny` rules at
 * priority 999. `--policy` files load in the User tier (4.999), above the
 * built-in yolo allow-all (1.998) and `--allowed-tools` (4.3). A bare name is
 * a `toolName`; `run_shell_command(<prefix>)` becomes a `commandPrefix` rule.
 * Any other `name(arg)` throws: gemini has no matcher for it, and a rule that
 * matches nothing would silently allow the tool. Pure; exported for tests.
 */
export function geminiPolicyToml(disallowedTools: readonly string[]): string {
  const names: string[] = [];
  const prefixes: string[] = [];
  for (const entry of disallowedTools) {
    const m = /^([^()]+)\((.*)\)$/s.exec(entry);
    if (m === null) names.push(entry);
    else if (m[1] === 'run_shell_command') prefixes.push(m[2]!);
    else
      throw new Error(
        `gemini disallowedTools entry ${JSON.stringify(entry)}: only run_shell_command(<command prefix>) takes an argument; list the tool name alone`,
      );
  }
  const rule = (match: string): string =>
    `[[rule]]\n${match}\ndecision = "deny"\npriority = 999\ndenyMessage = "Blocked by the ach sandbox policy (disallowedTools)."\n`;
  const rules: string[] = [];
  if (names.length > 0) rules.push(rule(`toolName = [${names.map(tomlString).join(',')}]`));
  for (const prefix of prefixes) rules.push(rule(`toolName = "run_shell_command"\ncommandPrefix = ${tomlString(prefix)}`));
  return `# Written by ach for one gemini run (SandboxPolicy.disallowedTools).\n${rules.join('\n')}`;
}

function readJsonObject(file: string, what: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`gemini ${what} ${file}: ${(err as Error).message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`gemini ${what} ${file}: must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function mcpServersOf(config: Record<string, unknown>, where: string): Record<string, unknown> {
  const servers = config.mcpServers;
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error(`gemini mcpConfig ${where}: needs an "mcpServers" object`);
  }
  return servers as Record<string, unknown>;
}

export interface GeminiSandboxContext {
  /** The env the child will see (process.env overlaid with the run's env). */
  env: Record<string, string | undefined>;
  /** Run cwd; a relative string mcpConfig resolves against it. */
  cwd?: string;
  /** OS-default system settings file (see {@link defaultGeminiSystemSettingsPath}). */
  systemSettingsPath: string;
}

export interface GeminiSandboxPrep {
  /** Extra argv (`--policy <file>` [+ the user policies dir]). */
  args: string[];
  /** Extra child env (GEMINI_CLI_SYSTEM_SETTINGS_PATH). */
  env: Record<string, string>;
  /** Removes the per-run scratch dir; safe to call more than once. */
  cleanup: () => void;
}

/**
 * The file-backed half of the gemini sandbox translation (gemini 0.56.0):
 *
 * - disallowedTools → a per-run `--policy` TOML ({@link geminiPolicyToml}).
 *   Passing `--policy` makes gemini skip `~/.gemini/policies`
 *   (`$GEMINI_CLI_HOME/.gemini/policies` when set), so when that dir exists it
 *   is passed as a second `--policy` and the user's own rules still load.
 * - mcpConfig (`{ mcpServers }` object, or a path to such a JSON file,
 *   relative to cwd) → a per-run system settings file named by
 *   GEMINI_CLI_SYSTEM_SETTINGS_PATH. gemini shallow-merges `mcpServers`
 *   across settings layers, so user and project servers still load. The
 *   system layer is the admin override file: an existing one (the path
 *   already in env, else the OS default) is copied in whole, and its servers
 *   win a name clash. An unreadable existing file throws rather than being
 *   dropped.
 *
 * Files are written 0600 in a fresh temp dir; the caller runs `cleanup` when
 * the run settles. Returns null when neither field is set.
 */
export function prepareGeminiSandbox(sandbox: SandboxPolicy, ctx: GeminiSandboxContext): GeminiSandboxPrep | null {
  const blocked = sandbox.disallowedTools?.length ? sandbox.disallowedTools : undefined;
  const mcp = sandbox.mcpConfig;
  if (blocked === undefined && mcp === undefined) return null;

  // Build every file's content first so a bad input throws before any write.
  const policy = blocked !== undefined ? geminiPolicyToml(blocked) : undefined;
  let settings: Record<string, unknown> | undefined;
  if (mcp !== undefined) {
    const ours =
      typeof mcp === 'string'
        ? mcpServersOf(readJsonObject(path.resolve(ctx.cwd ?? process.cwd(), mcp), 'mcpConfig'), mcp)
        : mcpServersOf(mcp, '(inline)');
    const basePath = ctx.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || ctx.systemSettingsPath;
    const base = existsSync(basePath) && statSync(basePath).isFile() ? readJsonObject(basePath, 'system settings') : {};
    const baseServers =
      base.mcpServers !== null && typeof base.mcpServers === 'object' && !Array.isArray(base.mcpServers)
        ? (base.mcpServers as Record<string, unknown>)
        : {};
    settings = { ...base, mcpServers: { ...ours, ...baseServers } };
  }

  const scratch = mkdtempSync(path.join(tmpdir(), 'ach-gemini-'));
  const cleanup = (): void => rmSync(scratch, { recursive: true, force: true });
  const write = (name: string, content: string): string => {
    const file = path.join(scratch, name);
    writeFileSync(file, content, { mode: 0o600 });
    chmodSync(file, 0o600);
    return file;
  };
  try {
    const args: string[] = [];
    const env: Record<string, string> = {};
    if (policy !== undefined) {
      args.push('--policy', write('ach-sandbox-policy.toml', policy));
      const home = ctx.env.GEMINI_CLI_HOME || ctx.env.HOME || homedir();
      const userPolicies = path.join(home, '.gemini', 'policies');
      if (existsSync(userPolicies)) args.push('--policy', userPolicies);
    }
    if (settings !== undefined) {
      env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = write('system-settings.json', `${JSON.stringify(settings, null, 2)}\n`);
    }
    return { args, env, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export class GeminiAdapter implements AgentAdapter, CoreAgentAdapter {
  readonly id = 'gemini';
  readonly name = 'gemini';
  readonly capabilities: AdapterCapabilities = GEMINI_CAPABILITIES;

  #command: string;
  #spawnFn: SpawnFn | undefined;
  #extraArgs: string[];
  #systemSettingsPath: string;
  #current: RunHandle | null = null;

  constructor(options: GeminiAdapterOptions = {}) {
    this.#command = options.command ?? 'gemini';
    this.#spawnFn = options.spawnFn;
    this.#extraArgs = options.extraArgs ?? [];
    this.#systemSettingsPath = options.systemSettingsPath ?? defaultGeminiSystemSettingsPath();
  }

  /** Per-run policy/settings files for a sandbox; null when none are needed. */
  #prepare(sandbox: SandboxPolicy | undefined, env: Record<string, string> | undefined, cwd: string | undefined): GeminiSandboxPrep | null {
    if (sandbox === undefined) return null;
    return prepareGeminiSandbox(sandbox, {
      env: { ...process.env, ...env },
      ...(cwd !== undefined ? { cwd } : {}),
      systemSettingsPath: this.#systemSettingsPath,
    });
  }

  spawn(prompt: string, opts: RunOptions = {}): RunHandle {
    const prep = this.#prepare(opts.sandbox, opts.env, opts.cwd);
    const spec: JsonlRunSpec = {
      command: this.#command,
      args: [
        '-p',
        prompt,
        '--output-format',
        'stream-json',
        // Default approval mode; a sandbox.permissionMode replaces it via
        // geminiSandboxArgs (exactly one --approval-mode is emitted).
        ...(opts.sandbox?.permissionMode === undefined ? ['--approval-mode', 'yolo'] : []),
        ...(opts.sandbox ? geminiSandboxArgs(opts.sandbox) : []),
        ...(prep?.args ?? []),
        ...this.#extraArgs,
      ],
      cwd: opts.cwd,
      env: prep ? { ...opts.env, ...prep.env } : opts.env,
      scrubEnv: opts.sandbox?.scrubEnv,
    };
    return this.#run(spec, opts.onOutput, parseGeminiLine, prep?.cleanup);
  }

  resume(sessionId: string, prompt: string, opts: RunOptions = {}): RunHandle {
    const prep = this.#prepare(opts.sandbox, opts.env, opts.cwd);
    const spec: JsonlRunSpec = {
      command: this.#command,
      args: [
        '-r',
        sessionId,
        '-p',
        prompt,
        '--output-format',
        'stream-json',
        ...(opts.sandbox?.permissionMode === undefined ? ['--approval-mode', 'yolo'] : []),
        ...(opts.sandbox ? geminiSandboxArgs(opts.sandbox) : []),
        ...(prep?.args ?? []),
        ...this.#extraArgs,
      ],
      cwd: opts.cwd,
      env: prep ? { ...opts.env, ...prep.env } : opts.env,
      scrubEnv: opts.sandbox?.scrubEnv,
    };
    return this.#run(spec, opts.onOutput, parseGeminiLine, prep?.cleanup);
  }

  /** Driver contract (src/core/driver.ts): launch one run for a RunSpec. */
  /**
   * Adapter-owned profile validation (issue #9): the shared model/resume
   * surface (`-m <model>`, `-r <sessionId>`) must be sane CLI tokens.
   */
  validateProfile(spec: CoreRunSpec): AdapterProfileCheck {
    return validateCliSessionProfile(spec);
  }

  async launch(spec: CoreRunSpec): Promise<CoreAgentHandle> {
    const modelArgs = spec.model !== undefined ? ['-m', spec.model] : [];
    const prep = this.#prepare(spec.sandbox, spec.env, spec.cwd);
    const jsonlSpec: JsonlRunSpec = {
      command: this.#command,
      args: [
        ...(spec.resume ? ['-r', spec.resume] : []),
        '-p',
        spec.prompt,
        '--output-format',
        'stream-json',
        ...(spec.sandbox?.permissionMode === undefined ? ['--approval-mode', 'yolo'] : []),
        ...(spec.sandbox ? geminiSandboxArgs(spec.sandbox) : []),
        ...(prep?.args ?? []),
        ...modelArgs,
        ...this.#extraArgs,
        ...(spec.extraArgs ?? []),
      ],
      cwd: spec.cwd,
      env: prep ? { ...spec.env, ...prep.env } : spec.env,
      scrubEnv: spec.sandbox?.scrubEnv,
    };
    // Events parsed from the terminal result line (#32 boundary tracking).
    const fromResult = new WeakSet<CanonicalEvent>();
    const parseLine = (line: string): CanonicalEvent[] => {
      const events = parseGeminiLine(line);
      if (events.length > 0 && (JSON.parse(line) as { type?: unknown }).type === 'result') {
        for (const e of events) fromResult.add(e);
      }
      return events;
    };
    const handle = this.#run(jsonlSpec, takeOnOutput(spec), parseLine, prep?.cleanup);
    const calls = new GeminiModelCallTracker();
    return launchDriverHandle({
      agent: 'gemini',
      events: handle.events,
      mapEvent: (event) => {
        const core = houseEventToCore('gemini', event);
        return core === null ? null : calls.map(core, fromResult.has(event));
      },
      exit: handle.wait(),
      abort: () => handle.abort(),
      fallbackSessionId: spec.resume,
    });
  }

  /** Kill the in-flight child (SIGTERM, SIGKILL after grace). */
  abort(): void {
    this.#current?.abort();
  }

  #run(
    spec: JsonlRunSpec,
    onOutput?: (chunk: string) => void,
    parseLine: (line: string) => CanonicalEvent[] = parseGeminiLine,
    cleanup?: () => void,
  ): RunHandle {
    let raw: RunHandle;
    try {
      raw = runJsonlCli({ spec, parseLine, spawnFn: this.#spawnFn, onOutput });
    } catch (err) {
      cleanup?.();
      throw err;
    }
    // The per-run policy/settings files go once the run settles; wait()
    // resolves only after they are removed.
    const settled = cleanup === undefined ? raw.wait() : raw.wait().finally(cleanup);
    const handle: RunHandle = cleanup === undefined ? raw : { ...raw, wait: () => settled };
    this.#current = handle;
    void settled.finally(() => {
      if (this.#current === handle) this.#current = null;
    });
    return handle;
  }
}

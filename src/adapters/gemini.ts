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
import { runJsonlCli, launchDriverHandle, houseEventToCore, takeOnOutput, mcpConfigToken, validateCliSessionProfile, type JsonlRunSpec, type SpawnFn } from './shared.ts';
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
}

/**
 * SandboxPolicy → gemini CLI flags (issue #8): allowedTools →
 * `--allowed-tools <csv>`, disallowedTools → `--blocked-tools <csv>`,
 * permissionMode → `--approval-mode` ("ask"→"default", "dontAsk"→"yolo",
 * native spellings verbatim — replaces the adapter's default `yolo`),
 * mcpConfig → `--mcp-config` (prefer a string path; gemini documents a file
 * path there, an object is JSON-stringified inline). Pure; exported for
 * tests.
 */
export function geminiSandboxArgs(sandbox: SandboxPolicy): string[] {
  const args: string[] = [];
  if (sandbox.allowedTools?.length) args.push('--allowed-tools', sandbox.allowedTools.join(','));
  if (sandbox.disallowedTools?.length) args.push('--blocked-tools', sandbox.disallowedTools.join(','));
  if (sandbox.permissionMode !== undefined) {
    const mode =
      sandbox.permissionMode === 'ask'
        ? 'default'
        : sandbox.permissionMode === 'dontAsk'
          ? 'yolo'
          : sandbox.permissionMode;
    args.push('--approval-mode', mode);
  }
  if (sandbox.mcpConfig !== undefined) args.push('--mcp-config', mcpConfigToken(sandbox.mcpConfig));
  return args;
}

export class GeminiAdapter implements AgentAdapter, CoreAgentAdapter {
  readonly id = 'gemini';
  readonly name = 'gemini';
  readonly capabilities: AdapterCapabilities = GEMINI_CAPABILITIES;

  #command: string;
  #spawnFn: SpawnFn | undefined;
  #extraArgs: string[];
  #current: RunHandle | null = null;

  constructor(options: GeminiAdapterOptions = {}) {
    this.#command = options.command ?? 'gemini';
    this.#spawnFn = options.spawnFn;
    this.#extraArgs = options.extraArgs ?? [];
  }

  spawn(prompt: string, opts: RunOptions = {}): RunHandle {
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
        ...this.#extraArgs,
      ],
      cwd: opts.cwd,
      env: opts.env,
      scrubEnv: opts.sandbox?.scrubEnv,
    };
    return this.#run(spec, opts.onOutput);
  }

  resume(sessionId: string, prompt: string, opts: RunOptions = {}): RunHandle {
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
        ...this.#extraArgs,
      ],
      cwd: opts.cwd,
      env: opts.env,
      scrubEnv: opts.sandbox?.scrubEnv,
    };
    return this.#run(spec, opts.onOutput);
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
        ...modelArgs,
        ...this.#extraArgs,
        ...(spec.extraArgs ?? []),
      ],
      cwd: spec.cwd,
      env: spec.env,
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
    const handle = this.#run(jsonlSpec, takeOnOutput(spec), parseLine);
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
  ): RunHandle {
    const handle = runJsonlCli({ spec, parseLine, spawnFn: this.#spawnFn, onOutput });
    this.#current = handle;
    void handle.wait().finally(() => {
      if (this.#current === handle) this.#current = null;
    });
    return handle;
  }
}

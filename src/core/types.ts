// Canonical type contracts for agentic-coding-harness — the single source of truth.
//
// This module merges the three parallel dialects that grew up side by side:
//   - driver lane (src/core/driver.ts, tests/driver.test.ts):
//     AgentAdapter/AgentHandle/RunSpec/RunResult/ExitStatus/AdapterExit
//   - transcript lane (src/emitters/{atif,otel}.ts, src/monitors/*):
//     the BaseEvent family and the legacy usage aliases
//     (promptTokens/completionTokens/cachedTokens)
//   - CLI adapter lane (formerly src/adapters/types.ts, now re-exported from
//     here): AdapterCapabilities/CanonicalEvent/RunOptions plus the
//     adapter-lane handle/adapter/token-record shapes, exported under
//     CliAgentAdapter/AdapterRunHandle/AdapterTokenRecord.
//
// AgentEvent is a union of named interfaces, each structurally open
// ([key: string]: unknown via BaseEvent) so both event vocabularies flow
// through the same pipes; AgentEventSchema is the zod view of the canonical
// discriminants. CanonicalTokenRecord is the normalize.ts shape plus the
// legacy optional aliases the emitters read.
import { z } from "zod";
import type { AttachmentManifest } from "./attachments.js";
import type { LatencyMetrics } from "./latency.ts";
import { RunTraceContextSchema, type RunTraceContext } from "./trace-context.ts";

// ---------------------------------------------------------------- agents

// "null" (src/adapters/null.ts, issue #55) is the negative-control adapter:
// no CLI binary, no credentials, deterministic zero-cost usage — exercises
// the whole run pipeline for free.
export const AGENTS = ["claude", "opencode", "kiro", "codex", "gemini", "agy", "prime", "kiro-ide", "copilot", "cursor", "null"] as const;
export type AgentName = (typeof AGENTS)[number];

export function isKnownAgent(a: string): a is AgentName {
  return (AGENTS as readonly string[]).includes(a);
}

/**
 * Finite positive number schema (timeouts and budget caps). Rejects NaN and
 * ±Infinity (which plain z.number() checks like .positive() would let through
 * as "positive" or with an opaque type error), zero, and negatives — with one
 * clear message naming the constraint. Validation contract: #10.
 */
function finitePositive(what: string) {
  const error = `${what} must be a finite number > 0`;
  return z
    .number({ error })
    .refine((v) => Number.isFinite(v) && v > 0, { error });
}

/** Alert threshold list (#20): every entry a fraction in (0, 1]. */
function thresholdList(what: string) {
  const error = `${what} entries must be fractions in (0, 1] (write 0.85 for 85%)`;
  return z.array(z.number({ error }).refine((v) => Number.isFinite(v) && v > 0 && v <= 1, { error }), { error });
}

// ------------------------------------------------------- CLI capabilities
// (moved from src/adapters/types.ts; re-exported there)

/** Feature flags an adapter declares about its backing CLI. */
export interface AdapterCapabilities {
  /** CLI can run fully non-interactive (no TUI / no prompts). */
  headless: boolean;
  /** CLI can emit events incrementally (JSONL on stdout) rather than one blob. */
  streaming: boolean;
  /** CLI supports resuming a prior session by id. */
  resume: boolean;
  /** CLI speaks ACP (Agent Client Protocol) natively. */
  acp: boolean;
  /** Adapter can degrade to driving the CLI inside tmux when headless breaks. */
  tmuxFallback: boolean;
}

// ---------------------------------------------------------------- tokens

/**
 * Cache-aware canonical usage record.
 *
 * SEMANTICS (docs/TOKEN-COUNTING.md): inputTokens is UNCACHED input only;
 * there is no stored total — derive input + cacheRead + cacheWrite + output
 * at render time. costUsd is the provider-reported cost when the producer
 * supplied one (absent otherwise); computed cost comes from the Pricer, and
 * consumers label which one they show (`ach stats --cost-mode`, costSource).
 * reasoningTokens is informational (already inside outputTokens for OpenAI/
 * Gemini billing).
 *
 * The four token-count fields are required numbers. agent/model/timestamp/
 * reasoningTokens stay producer-optional because six construction sites
 * (driver.ts, normalize.ts, store.ts, transcripts.ts, kiro-mitm.ts,
 * tests/driver.test.ts) legitimately build records without them; strict
 * canonical records are produced via CanonicalTokenRecordSchema.parse() or
 * fromLegacy().
 *
 * Legacy promptTokens/completionTokens/cachedTokens aliases are read
 * defensively by driver.ts, store.ts and the ATIF/OTel emitters and carried
 * through when present — prefer fromLegacy() when starting from a legacy
 * producer.
 */
export interface CanonicalTokenRecord {
  agent?: string;
  model?: string;
  timestamp?: number;
  /** Turn/step index, when the source reports it. */
  turn?: number;
  /** Source session id, when the tap exposes one (transcript lane). */
  sessionId?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /**
   * Subset of cacheWriteTokens written with the 1-hour cache TTL (Anthropic
   * `usage.cache_creation.ephemeral_1h_input_tokens`, issue #105). The rest of
   * cacheWriteTokens is 5-minute writes. Absent = the producer reported no TTL
   * split; the pricer then bills every write at the 5m rate.
   */
  cacheWrite1hTokens?: number;
  /**
   * Whole prompt length (input + cache reads + cache writes) of the ONE model
   * request these tokens belong to; the record may hold only a part of that
   * request (a later output-only delta). A model with two price steps picks its
   * step from this. Absent = the record is a total, or may be, and a cost over
   * the limit is an estimate. When an earlier record already carried a part of
   * the same request, `extra.priorRequestTokens` holds the sum of those parts
   * (inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
   * cacheWrite1hTokens?): they were priced by a shorter prompt, so the pricer
   * adds the difference when the prompt has passed the limit since.
   */
  requestPromptTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  /** @deprecated Legacy alias: prompt = uncached input + cache slices. */
  promptTokens?: number;
  /** @deprecated Legacy alias for outputTokens. */
  completionTokens?: number;
  /** @deprecated Legacy alias for cacheReadTokens. */
  cachedTokens?: number;
  extra?: Record<string, unknown>;
}

/** Zod mirror of CanonicalTokenRecord (passthrough for forward-compat keys). */
export const CanonicalTokenRecordSchema = z
  .object({
    agent: z.string().optional(),
    model: z.string().optional(),
    timestamp: z.number().optional(),
    turn: z.number().int().optional(),
    sessionId: z.string().nullish(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheReadTokens: z.number().default(0),
    cacheWriteTokens: z.number().default(0),
    cacheWrite1hTokens: z.number().optional(),
    requestPromptTokens: z.number().optional(),
    reasoningTokens: z.number().optional(),
    costUsd: z.number().optional(),
    promptTokens: z.number().optional(),
    completionTokens: z.number().optional(),
    cachedTokens: z.number().optional(),
    extra: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

/**
 * Legacy usage vocabulary (promptTokens/completionTokens/cachedTokens and the
 * canonical spellings) accepted by fromLegacy().
 */
export interface LegacyTokenUsage {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  /** @deprecated Legacy: total prompt tokens, cache slices included. */
  promptTokens?: number;
  /** @deprecated Legacy: completion tokens. */
  completionTokens?: number;
  /** @deprecated Legacy: cached prompt tokens. */
  cachedTokens?: number;
}

/**
 * Convert a legacy usage record to the canonical shape. Canonical fields win;
 * legacy aliases are read defensively when canonicals are absent — the legacy
 * prompt/completion aliases carry cached tokens INSIDE prompt, so the cache
 * slice is subtracted to keep canonical inputTokens uncached-only (same rule
 * as driver.ts fromPreNormalized and src/core/normalize.ts).
 */
export function fromLegacy(
  agent: string,
  legacy: LegacyTokenUsage,
  timestamp: number = Date.now(),
): CanonicalTokenRecord {
  return {
    agent,
    model: legacy.model ?? "unknown",
    inputTokens:
      legacy.inputTokens ?? Math.max(0, (legacy.promptTokens ?? 0) - (legacy.cachedTokens ?? 0)),
    outputTokens: legacy.outputTokens ?? legacy.completionTokens ?? 0,
    cacheReadTokens: legacy.cacheReadTokens ?? legacy.cachedTokens ?? 0,
    cacheWriteTokens: legacy.cacheWriteTokens ?? 0,
    ...(legacy.reasoningTokens !== undefined ? { reasoningTokens: legacy.reasoningTokens } : {}),
    ...(legacy.costUsd !== undefined ? { costUsd: legacy.costUsd } : {}),
    timestamp,
  };
}

/**
 * Normalized token accounting for one turn/run as produced by the CLI
 * adapters (moved from src/adapters/types.ts). Every adapter maps its native
 * usage blob into exactly these fields; re-exported there as
 * CanonicalTokenRecord for historical import compatibility.
 */
export interface AdapterTokenRecord {
  /** Uncached, prompt-billed input tokens. */
  inputTokens: number;
  /** Prompt tokens served from the provider cache. */
  cacheReadTokens: number;
  /** Tokens written to the provider cache (0 when the CLI does not report it). */
  cacheWriteTokens: number;
  /** Whole prompt length when these tokens are exactly one model request; absent for a total. */
  requestPromptTokens?: number;
  /** Completion/output tokens. */
  outputTokens: number;
  /** Tokens spent on hidden reasoning, when the CLI reports it. */
  reasoningTokens: number | null;
  /** CLI-reported grand total, when present. */
  totalTokens: number | null;
  /** Wall-clock duration of the turn in ms, when the CLI reports it. */
  durationMs: number | null;
  /** The native usage/stats object, kept verbatim for audit and re-mapping. */
  raw: unknown;
}

// ---------------------------------------------------------------- events

export type EventTimestamp = string | number | Date | undefined;

export interface BaseEvent {
  type: string;
  timestamp: EventTimestamp;
  sessionId?: string;
  // Structural openness so named events satisfy AgentHandle's
  // AsyncIterable<AgentEvent> contract (which carries an index signature).
  [key: string]: unknown;
}

export interface SessionStartEvent extends BaseEvent {
  type: "session_start";
  agent?: string;
  version?: string;
  model?: string;
}

export interface MessageEvent extends BaseEvent {
  type: "message";
  /** 'assistant' is the adapter-lane (CanonicalEvent role) spelling of 'agent'. */
  source: "system" | "user" | "agent" | "assistant";
  content: string;
  reasoningContent?: string;
}

export interface ModelCallStartEvent extends BaseEvent {
  type: "model_call_start";
  callId?: string;
  model?: string;
  /**
   * 'estimated' marks a DERIVED boundary (#108: kiro ACP, inferred from
   * chunk/tool ordering because the stream has no request signal). Absent =
   * a boundary the stream itself showed. deriveLatency skips estimated spans.
   */
  provenance?: "estimated";
}

export interface ModelCallEndEvent extends BaseEvent {
  type: "model_call_end";
  callId?: string;
  model?: string;
  usage?: CanonicalTokenRecord;
  /**
   * Output tokens of THIS call, for latency (throughput/TPOT) only (#32).
   * Built-in adapters set this instead of `usage` because their run totals
   * already arrive on `usage` events, and the web metrics and the
   * otel/langfuse/atif emitters sum `model_call_end.usage` alongside them —
   * a usage-bearing boundary would double those series. Nothing sums this.
   */
  outputTokens?: number;
  /** See ModelCallStartEvent.provenance. An estimated end never carries usage. */
  provenance?: "estimated";
}

export interface ToolCallEvent extends BaseEvent {
  type: "tool_call";
  toolCallId?: string;
  functionName?: string;
  arguments?: Record<string, unknown> | string;
  /** Producer's human-readable label for the call (kiro ACP `title`, #107). Display only. */
  title?: string;
  /** Paths the call touches (kiro ACP `locations[]`, #107). Display only. */
  locations?: unknown[];
}

export interface ToolResultEvent extends BaseEvent {
  type: "tool_result";
  toolCallId?: string;
  content?: string | Record<string, unknown>;
  isError?: boolean;
}

export interface UsageEvent extends BaseEvent {
  type: "usage";
  usage: CanonicalTokenRecord;
  /** Final result accounting: wait for process exit instead of aborting on this bill. */
  finalAccounting?: boolean;
  callId?: string;
}

/** Driver-lane progress/turn marker. */
export interface StepEvent extends BaseEvent {
  type: "step";
}

/** Driver-lane raw provider usage payload; the driver normalizes by shape. */
export interface UsageRawEvent extends BaseEvent {
  type: "usage_raw";
  agent: string;
  data: unknown;
}

/**
 * Base for the driver/adapter-lane variants: same structural openness as
 * BaseEvent but with an OPTIONAL timestamp — producers may omit it (the
 * driver normalizes via toMs); AgentEventSchema enforces the numeric
 * timestamp on the canonical wire form.
 */
export interface OpenEvent {
  type: string;
  timestamp?: EventTimestamp;
  sessionId?: string;
  [key: string]: unknown;
}

/** Adapter-lane tool activity (CanonicalEvent vocabulary). */
export interface ToolEvent extends OpenEvent {
  type: "tool";
  toolName: string;
  phase: "start" | "result";
  toolCallId?: string;
  input?: unknown;
  output?: unknown;
  status?: "success" | "error";
  title?: string;
  locations?: unknown[];
}

/** Run went quiet with no terminal event (watchdog heartbeat). */
export interface IdleEvent extends OpenEvent {
  type: "idle";
}

export interface ErrorEvent extends OpenEvent {
  type: "error";
  message?: string;
}

/** Adapter-lane session-id capture (CanonicalEvent vocabulary). */
export interface SessionEvent extends OpenEvent {
  type: "session";
  sessionId?: string;
}

/** Human-readable CLI progress (stderr lines, status text). */
export interface ProgressEvent extends OpenEvent {
  type: "progress";
  text?: string;
}

/** Terminal event: the run finished (success or otherwise). */
export interface DoneEvent extends OpenEvent {
  type: "done";
  exitStatus?: AdapterExit;
}

/** Run was aborted (claude-lane vocabulary: exitCode/signal ride on `data`). */
export interface AbortedEvent extends OpenEvent {
  type: "aborted";
}

export interface SessionEndEvent extends BaseEvent {
  type: "session_end";
  finalMetrics?: Record<string, unknown>;
}

/**
 * Driver-synthesized threshold crossing (#20): a budget alert (fraction of
 * budget.usd) or near-limit warning (fraction of maxTurns / wallMs). Rides the
 * same stream as adapter events (RunResult.events, raw transcript, outputDir
 * events, onEvent). `data` is the human one-liner. Never implies an abort.
 */
export interface BudgetAlertEvent extends OpenEvent {
  type: "budget.alert";
  runId: string;
  family: "budget" | "near-limit";
  metric: "usd" | "turns" | "wall" | "context";
  threshold: number;
  value: number;
  limit: number;
  /** Why a usd `value` is only an estimate. */
  costEstimate?: string;
  data: string;
}

/**
 * Union of both event vocabularies:
 *  - driver lane: step/usage/usage_raw (adapters attach raw provider payloads
 *    on `data`; the driver normalizes usage via normalizeAuto)
 *  - transcript lane: message/tool_call/tool_result/model_call_* /
 *    session_start/session_end events with explicit fields (consumed by
 *    AtifWriter.fromEvents, deriveSpans)
 *  - adapter lane (CanonicalEvent vocabulary): tool/session/progress
 * Every member extends BaseEvent, so unknown keys remain readable and any
 * lane's extras pass through untouched.
 */
export type AgentEvent =
  | StepEvent
  | MessageEvent
  | ToolEvent
  | ToolCallEvent
  | ToolResultEvent
  | UsageEvent
  | UsageRawEvent
  | IdleEvent
  | ErrorEvent
  | SessionEvent
  | ProgressEvent
  | DoneEvent
  | AbortedEvent
  | SessionStartEvent
  | SessionEndEvent
  | ModelCallStartEvent
  | ModelCallEndEvent
  | BudgetAlertEvent;

/**
 * Zod view of the canonical AgentEvent discriminants (each variant
 * passthrough-tolerant of the other lanes' fields). Validating an event
 * against this schema asserts its `type` is one of the canonical ten and that
 * it carries a numeric epoch-ms timestamp.
 */
export const AgentEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("step"), timestamp: z.number() }).passthrough(),
  z
    .object({
      type: z.literal("message"),
      timestamp: z.number(),
      content: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
      role: z.string().optional(),
      text: z.string().optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("tool"),
      timestamp: z.number(),
      toolName: z.string(),
      phase: z.enum(["start", "result"]),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("usage"),
      timestamp: z.number(),
      usage: CanonicalTokenRecordSchema.optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("usage_raw"),
      timestamp: z.number(),
      agent: z.string(),
      data: z.unknown(),
    })
    .passthrough(),
  z.object({ type: z.literal("idle"), timestamp: z.number() }).passthrough(),
  z
    .object({ type: z.literal("error"), timestamp: z.number(), message: z.string().optional() })
    .passthrough(),
  z
    .object({
      type: z.literal("session"),
      timestamp: z.number(),
      sessionId: z.string().optional(),
    })
    .passthrough(),
  z
    .object({ type: z.literal("progress"), timestamp: z.number(), text: z.string().optional() })
    .passthrough(),
  z.object({ type: z.literal("done"), timestamp: z.number() }).passthrough(),
  z
    .object({
      type: z.literal("budget.alert"),
      timestamp: z.number(),
      metric: z.enum(["usd", "turns", "wall", "context"]),
      threshold: z.number(),
    })
    .passthrough(),
]);

// ------------------------------------------------- canonical events (CLI lane)
// (moved from src/adapters/types.ts; re-exported there)
//
// `step` (opencode/kiro turn marker, opaque kiro payloads) and `usage.cost`
// (opencode per-turn cost) lived as per-adapter local extensions; they are
// part of the canonical vocabulary now.

export type CanonicalEvent =
  | { type: "session"; sessionId: string }
  | { type: "message"; role: "user" | "assistant" | "system"; text: string; reasoning?: boolean }
  | {
      type: "tool";
      toolName: string;
      phase: "start" | "result";
      toolCallId?: string;
      input?: unknown;
      output?: unknown;
      status?: "success" | "error";
      /** Producer's human-readable label for the call (kiro ACP `title`, #107). Display only. */
      title?: string;
      /** Paths the call touches (kiro ACP `locations[]`, #107). Display only. */
      locations?: unknown[];
      /**
       * Producer's own wall-clock time for this phase (epoch ms), when the stream
       * reports it (opencode `state.time.start`/`end`). The bridge uses it instead
       * of the receive time, so a call delivered all at once keeps its real span.
       */
      timestamp?: number;
    }
  | { type: "step"; payload?: unknown }
  | { type: "usage"; tokens: AdapterTokenRecord; cost?: number }
  /**
   * A model request boundary (#32), bridged to model_call_start /
   * model_call_end. `outputTokens` (end only) is that call's output, for
   * latency; it is never summed into totals.
   */
  | {
      type: "model_call";
      phase: "start" | "end";
      callId: string;
      model?: string;
      outputTokens?: number;
      /** 'estimated': a boundary the adapter inferred, not one the stream marked (#108). */
      provenance?: "estimated";
    }
  /** Human-readable stderr progress emitted by the CLI while running. */
  | { type: "progress"; text: string }
  | { type: "error"; message: string };

// ---------------------------------------------------------------- driver

export type ExitStatus =
  | "success"
  | "error"
  | "timeout"
  | "aborted"
  | "cancelled"
  | "budget_exceeded"
  | "turn_limit"
  /** The agent CLI / vendor service was not there (missing binary, no auth,
   *  outage): no verdict about the task. See src/core/availability.ts (#60). */
  | "unavailable";

/** What an adapter's handle.wait() may report. Driver verdicts override. */
export type AdapterExit = "success" | "error" | "timeout" | "aborted" | "cancelled";

// ---------------------------------------------------------------- sandbox

/**
 * Cross-adapter sandbox/permission policy (issue #8): one typed surface for
 * tool allow/deny lists, permission mode, MCP server config, and provider
 * credential scrubbing, instead of callers hand-assembling CLI flags and
 * stripping env vars before spawn. Each adapter translates the fields into
 * its own CLI/runtime invocation and OMITS whatever its backing CLI has no
 * flag for (extraArgs remains the verbatim escape hatch):
 *
 * - claude: allowedTools → `--allowedTools <csv>`; disallowedTools →
 *   `--disallowedTools <csv>`; permissionMode → `--permission-mode`
 *   ("ask"→"default", "dontAsk"→"bypassPermissions", other values verbatim);
 *   mcpConfig → `--mcp-config` (a string passes verbatim, an object is
 *   JSON-stringified inline); scrubEnv → env scrub below.
 * - codex: permissionMode → `--ask-for-approval` ("ask"→"on-request",
 *   "dontAsk"→"never", other values verbatim). allowedTools/disallowedTools/
 *   mcpConfig have no `codex exec` flags — omitted (use extraArgs, e.g.
 *   `-c sandbox_mode=...`).
 * - gemini: allowedTools → `--allowed-tools <csv>`; permissionMode →
 *   `--approval-mode` ("ask"→"default", "dontAsk"→"yolo", other values
 *   verbatim; replaces the adapter's default `yolo`). gemini 0.56.0 has no
 *   `--blocked-tools` or `--mcp-config` flag, so disallowedTools → a per-run
 *   `--policy` TOML of deny rules, and mcpConfig (`{mcpServers}` object or a
 *   path to one, read by ach) → a per-run system settings file named by
 *   GEMINI_CLI_SYSTEM_SETTINGS_PATH (prepareGeminiSandbox); scrubEnv → env
 *   scrub below.
 * - opencode: `opencode run` has no CLI flags for any policy field — all
 *   omitted (use extraArgs, e.g. `--config permission.edit=deny`); scrubEnv
 *   still applies.
 * - kiro: allowedTools maps onto the native trust policy as
 *   `kiro.tools = allowedTools` (→ `--trust-tools=<csv>` headless / ACP) —
 *   ONLY when `spec.kiro.tools` is not already set (the native config wins).
 *   disallowedTools/permissionMode/mcpConfig are omitted (kiro's trust flag
 *   is the permission mechanism; MCP servers go through `kiro.mcpServers`);
 *   scrubEnv applies on every transport.
 *
 * scrubEnv semantics (all adapters, before the child is spawned): `true`
 * removes the known provider credential/config-dir env vars
 * (PROVIDER_CREDENTIAL_ENV_VARS in src/adapters/shared.ts: ANTHROPIC_API_KEY,
 * OPENAI_API_KEY, GEMINI_API_KEY, KIRO_API_KEY, the AWS_* chain, config-dir
 * overrides, …) from the merged child env AFTER spec.env overlays, so a
 * credential the caller layered in is scrubbed too; a string array removes
 * exactly those vars instead. Adapters re-apply their own harness-managed
 * vars (e.g. claude's per-run CLAUDE_CONFIG_DIR) after the scrub, so
 * isolation plumbing survives.
 */
export interface SandboxPolicy {
  /** Tool allowlist. Adapters without a native allowlist flag omit it. */
  allowedTools?: string[];
  /** Tool denylist. Adapters without a native denylist flag omit it. */
  disallowedTools?: string[];
  /**
   * Permission mode: "ask" and "dontAsk" are the portable spellings, mapped
   * per adapter (see above); any other string passes through verbatim as the
   * adapter's native mode value (e.g. claude "acceptEdits", codex
   * "on-failure", gemini "auto").
   */
  permissionMode?: "ask" | "dontAsk" | (string & {});
  /**
   * MCP server config: a string (file path, passed verbatim) or an inline
   * object (JSON-stringified; claude accepts inline JSON, gemini wants a
   * path). Omitted by adapters without an MCP-config flag.
   */
  mcpConfig?: string | Record<string, unknown>;
  /**
   * Remove provider credential/config-dir env vars before spawn: `true`
   * scrubs the known set, a string array scrubs exactly those names. Applied
   * after spec.env overlays, before harness-managed vars are re-applied.
   */
  scrubEnv?: boolean | string[];
}

/** Zod mirror of SandboxPolicy. */
export const SandboxPolicySchema = z
  .object({
    allowedTools: z.array(z.string()).optional(),
    disallowedTools: z.array(z.string()).optional(),
    permissionMode: z.string().optional(),
    mcpConfig: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
    scrubEnv: z.union([z.boolean(), z.array(z.string())]).optional(),
  })
  .strict();

// ---------------------------------------------------------------- kiro config

/**
 * One MCP server forwarded to the Kiro ACP `session/new` request.
 * Shape derived from src/adapters/PLAN-kiro-acp.md (`mcpServers`); not
 * re-derived from the ACP specification here — UNVERIFIED against acp docs.
 */
export interface AcpMcpServer {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export const AcpMcpServerSchema = z
  .object({
    name: z.string(),
    command: z.string(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();

/** Portable reasoning-effort levels (#54): `--effort`, harness_run `effort`, KiroConfig.effort. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/**
 * Effort provenance (#54) on RunResult.effort / RunRecord.effort: present on
 * every run that passed a portable effort. src/core/effort.ts EFFORT_TABLE
 * decides `applied` and `mechanism`.
 */
export interface EffortProvenance {
  /** The portable level the caller asked for. */
  requested: EffortLevel;
  /** True when the harness passed a level to the CLI through its native mechanism (not proof the model honoured it). */
  applied: boolean;
  /** The native flag (`--effort`, `-c model_reasoning_effort=high`, ...), `model-suffix`, `acp:effortLevel`, or `none`. */
  mechanism: string;
  /** The level actually sent, when it differs from `requested` (nearest supported level). */
  level?: EffortLevel;
}

export const EffortProvenanceSchema = z.object({
  requested: z.enum(EFFORT_LEVELS),
  applied: z.boolean(),
  mechanism: z.string(),
  level: z.enum(EFFORT_LEVELS).optional(),
});

/** Kiro-specific run configuration (RunSpec.kiro). See PLAN-kiro-acp.md. */
export interface KiroConfig {
  /** Transport: 'headless' (kiro-cli chat) or 'acp' (JSON-RPC). Default 'headless'. */
  transport?: "headless" | "acp";
  /** Native agent / ACP mode id. */
  agent?: string;
  /** Agent engine version. Default 'v2'. */
  engine?: "v1" | "v2" | "v3";
  /** Reasoning effort passed to the CLI. */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Trust policy. Undefined → no trust flag at all (never implicit trust-all). */
  tools?: "all" | "none" | string[];
  /** Require MCP servers to start before the prompt is sent. */
  requireMcpStartup?: boolean;
  /** ACP only: MCP servers forwarded to session/new. */
  mcpServers?: AcpMcpServer[];
  /** Startup/handshake budget in ms. Default 60_000. */
  startupMs?: number;
  /** ACP: fail before prompting if set_model is not acknowledged. */
  requireModelAck?: boolean;
}

export const KiroConfigSchema = z
  .object({
    transport: z.enum(["headless", "acp"]).optional(),
    agent: z.string().optional(),
    engine: z.enum(["v1", "v2", "v3"]).optional(),
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
    tools: z.union([z.literal("all"), z.literal("none"), z.array(z.string())]).optional(),
    requireMcpStartup: z.boolean().optional(),
    mcpServers: z.array(AcpMcpServerSchema).optional(),
    startupMs: finitePositive("kiro.startupMs").optional(),
    requireModelAck: z.boolean().optional(),
  })
  .strict();

/**
 * Gemini-specific run configuration (RunSpec.gemini, #329). The transport is
 * a per-host lane choice: 'headless' (`gemini -p ... --output-format
 * stream-json`, the default) or 'acp' (`gemini --acp` over the generic ACP
 * client, src/adapters/acp/). See docs/ACP.md, Gemini.
 */
export interface GeminiConfig {
  /** Transport: 'headless' (default) or 'acp'. */
  transport?: "headless" | "acp";
  /** ACP only: MCP servers forwarded to session/new. */
  mcpServers?: AcpMcpServer[];
  /** ACP only: per-phase startup budget in ms. Default 60_000. */
  startupMs?: number;
  /**
   * Both transports: pass `--skip-trust` (gemini trusts the workspace for this
   * run). Off by default. gemini 0.56.0 has folder trust on: headless refuses
   * an untrusted folder, and ACP refuses `session/set_mode yolo` there.
   */
  trustWorkspace?: boolean;
}

export const GeminiConfigSchema = z
  .object({
    transport: z.enum(["headless", "acp"]).optional(),
    mcpServers: z.array(AcpMcpServerSchema).optional(),
    startupMs: finitePositive("gemini.startupMs").optional(),
    trustWorkspace: z.boolean().optional(),
  })
  .strict();

/**
 * opencode-specific run configuration (RunSpec.opencode, #329).
 * `transport: 'acp'` runs `opencode acp` through the generic ACP client
 * (src/adapters/opencode-acp.ts); 'headless' (`opencode run --format json`)
 * is the default and stays so until ACP parity is proven (docs/ACP.md).
 */
export interface OpencodeConfig {
  transport?: "headless" | "acp";
}

export const OpencodeConfigSchema = z

  .object({
    transport: z.enum(["headless", "acp"]).optional(),
  })
  .strict();

/**
 * GitHub Copilot CLI run configuration (RunSpec.copilot, #329). See docs/ACP.md
 * "Copilot over ACP" for what each transport gives.
 */
export interface CopilotConfig {
  /** Transport: 'headless' (`copilot --prompt --output-format json`) or 'acp' (`copilot --acp`). Default 'headless'. */
  transport?: "headless" | "acp";
}

export const CopilotConfigSchema = z
  .object({
    transport: z.enum(["headless", "acp"]).optional(),
  })
  .strict();

/** Kiro IDE (desktop app over CDP) run configuration (RunSpec.kiroIde, issue #110). */
export interface KiroIdeConfig {
  /** Attach to an already-running IDE at host:port instead of launching one. */
  cdp?: string;
  /** CDP port when ach launches the IDE (default 9222). */
  port?: number;
  /** IDE executable (default per platform; macOS /Applications/Kiro.app/Contents/MacOS/Kiro). */
  bin?: string;
  /** --user-data-dir profile (default ~/.local/state/ach-kiro-ide/profile). */
  userDataDir?: string;
  /** Start a fresh chat session before the prompt (default true). */
  newSession?: boolean;
}

export const KiroIdeConfigSchema = z
  .object({
    cdp: z.string().optional(),
    port: z.number().int().min(1).max(65535).optional(),
    bin: z.string().optional(),
    userDataDir: z.string().optional(),
    newSession: z.boolean().optional(),
  })
  .strict();

/** Whether the model request was acknowledged by the agent process. */
export type KiroModelAck = "acknowledged" | "rejected" | "unsupported" | "not-requested" | "unverified";

/** What the run actually did with the requested Kiro config (RunResult.kiro). */
export interface KiroEffective {
  cliVersion: string;
  transport: "headless" | "acp";
  requested: KiroConfig;
  /** Sanitized effective config (no env); the source of configHash. */
  effective: Record<string, unknown>;
  nativeSessionId?: string;
  modelAck: KiroModelAck;
  configHash: string;
  /** True when the MITM credit tap was attached to this run (#158). */
  tapAttached?: boolean;
}

export const KiroEffectiveSchema = z.object({
  cliVersion: z.string(),
  transport: z.enum(["headless", "acp"]),
  requested: KiroConfigSchema,
  effective: z.record(z.string(), z.unknown()),
  nativeSessionId: z.string().optional(),
  modelAck: z.enum(["acknowledged", "rejected", "unsupported", "not-requested", "unverified"]),
  configHash: z.string(),
  tapAttached: z.boolean().optional(),
});

/**
 * Normalized run-total token counts (issue #7). Canonical field names,
 * identical semantics to CanonicalTokenRecord: inputTokens is UNCACHED input;
 * derive input + cacheRead + cacheWrite + output at render time.
 * reasoningTokens is informational (already inside outputTokens for
 * OpenAI/Gemini billing).
 */
export interface NormalizedUsageTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Present only when at least one summed record reported reasoning tokens. */
  reasoningTokens?: number;
}

/**
 * Normalized usage/cost on the run result (issue #7), computed per adapter
 * from that adapter's native output so consumers never re-parse raw CLI
 * stdout. costAvailability is "reported" ONLY when the provider's own output
 * carried a trustworthy USD cost (claude result.total_cost_usd, opencode
 * per-step cost) — never the pricer's estimate (that is `usd`) and never
 * kiro's metering credits (those are `credits`). "unavailable" always pairs
 * with reportedCostUsd: null. Comparison/scoring across providers is
 * deliberately out of scope: this only surfaces the normalized fields.
 */
export interface ReportedUsageCost {
  costAvailability: 'reported' | 'unavailable';
  /** Provider-reported USD total; null exactly when costAvailability is "unavailable". */
  reportedCostUsd: number | null;
  /** Run-total normalized counts, present when any source reported tokens. */
  tokens?: NormalizedUsageTokens;
}

/** Zod mirror of NormalizedUsageTokens. */
export const NormalizedUsageTokensSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  reasoningTokens: z.number().optional(),
});

/** Zod mirror of ReportedUsageCost (the issue #7 normalized shape). */
export const ReportedUsageCostSchema = z.object({
  costAvailability: z.enum(['reported', 'unavailable']),
  reportedCostUsd: z.number().nullable(),
  tokens: NormalizedUsageTokensSchema.optional(),
});

/** Truthful usage reporting: what is known, from where — never fabricated zeros. */
export interface UsageAvailability {
  tokens: {
    available: boolean;
    source?: "native" | "tap" | "session-store";
    scope?: "run" | "turn" | "call";
    cumulative?: boolean;
    complete?: boolean;
    /**
     * What the counters include (#142): 'session' = one session that spawned
     * no child sessions; 'parent-only' = child sessions exist and are NOT in
     * these counters; 'child-inclusive' = child sessions' usage is included.
     * Absent = not established.
     */
    coverage?: "session" | "parent-only" | "child-inclusive";
    /** Child session ids discovered from native evidence (codex SubAgentActivity). */
    childSessionIds?: string[];
    /** Discovered children whose usage could not be found: UNKNOWN, never zero. */
    missingChildSessionIds?: string[];
    /** Why `complete` is false, in plain words. */
    incompleteReasons?: string[];
    /** Parent counters plus every child session found (#142 reconciliation). */
    childInclusive?: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      reasoningTokens?: number;
      /** True only when the parent is complete and no child is missing. */
      complete: boolean;
      countedChildSessions: number;
    };
  };
  /**
   * Requested vs observed model / reasoning effort (#140). `requested` is what
   * the run asked for (`-m`, `-c model_reasoning_effort=`); `observed` is what
   * the agent's own native record says ran. `source` names what a consumer
   * should treat as the run's model: 'native' (observed), 'requested'
   * (unverified fallback), or 'unknown'.
   */
  model?: {
    source: "native" | "requested" | "unknown";
    requested?: string;
    observed?: string[];
    requestedEffort?: string;
    observedEffort?: string[];
    /** Where `observed` was read ('rollout' = codex ~/.codex/sessions rollout file). */
    observedSource?: string;
    /** An observed model differs from the requested one. */
    mismatch?: boolean;
    /** An observed effort differs from the requested one. */
    effortMismatch?: boolean;
  };
  credits: {
    available: boolean;
    source?: "native" | "tap" | "reconciled";
    scope?: "run" | "turn" | "call";
    cumulative?: boolean;
    /**
     * Hard-coded true (pre-#158). It is not a claim that every source is whole:
     * a weaker source's gaps are listed in `incompleteSources`. When the tap is
     * the only source the value IS the tap, which can be far too low on kiro V3.
     */
    complete?: boolean;
    value?: number;
    /** Every source that reported a credit total, verbatim (audit trail). */
    sources?: Partial<Record<"stream" | "session-store" | "tap", number>>;
    /** Present when the largest and smallest reported sources differ by more than 5% (ratio = max/min; null when the smallest is 0). */
    disagreement?: { ratio: number | null; note: string };
    /** Sources known to have missed charges: "tap" when its total is more than 5% below the reported value, or the tap was attached and saw no metering frame (#158). */
    incompleteSources?: Array<"stream" | "session-store" | "tap">;
  };
  usd: { available: boolean; source?: "pricer" | "vendor"; value?: number };
  /**
   * Context-window occupancy — DERIVED, never billed tokens. `tokens` here is
   * round(percentage/100 * windowTokens); `windowSource:'assumed'` marks a
   * window taken from the fallback table rather than kiro's session store,
   * `'reported'` a window the provider stated for this run (#141).
   */
  context?: {
    available: boolean;
    source: "derived";
    percentage?: number;
    windowTokens?: number;
    windowSource?: "session-store" | "derived" | "assumed" | "reported";
    tokens?: number;
    /**
     * Issue #141: input + cache tokens of the latest AGGREGATE (turn-total)
     * usage record — cumulative over a turn's calls, NOT occupancy. Present
     * only on a turn-total reading (equals `tokens` there).
     */
    cumulativeTokens?: number;
    /** FIRST context reading of the run (v2: first metadata frame; v3: first nonzero context_usage). `percentage`/`tokens` stay the END value. */
    startPercentage?: number;
    startTokens?: number;
    /** v3: category -> tokens from the first context_usage update (client estimates). */
    breakdown?: Record<string, number>;
    model?: string;
    /**
     * Issue #21 (non-kiro agents, src/core/context-meter.ts): what `tokens`
     * measures. 'last-call' = the prompt of the latest model call (occupancy);
     * 'turn-total' = a usage record summed over a turn's calls — CUMULATIVE
     * tokens, not occupancy (#141): `tokens` is that cumulative count and
     * `percentage` is absent. Records written before #141 may still carry a
     * turn-total percentage; renderers ignore it.
     */
    basis?: "last-call" | "turn-total";
    /** True when computed by the context meter from usage + the bundled window table (false with a reported window). */
    estimated?: boolean;
    /** Estimated tokens of tool output seen in the stream (chars/4). Absent when no tool events. */
    toolOutputTokens?: number;
    /** toolOutputTokens / tokens, capped at 1 (a share of occupancy, last-call only). Absent (never 0) when no tool events. */
    toolOutputShare?: number;
  };
  /**
   * Normalized provider-reported usage/cost (issue #7): the one shape
   * consumers read instead of adapter stdout. Computed per adapter by
   * computeUsageAvailability from the same usage records the run collected;
   * optional because records serialized before issue #7 lack it.
   */
  cost?: ReportedUsageCost;
}

export const UsageAvailabilitySchema = z.object({
  tokens: z.object({
    available: z.boolean(),
    source: z.enum(["native", "tap", "session-store"]).optional(),
    scope: z.enum(["run", "turn", "call"]).optional(),
    cumulative: z.boolean().optional(),
    complete: z.boolean().optional(),
    coverage: z.enum(["session", "parent-only", "child-inclusive"]).optional(),
    childSessionIds: z.array(z.string()).optional(),
    missingChildSessionIds: z.array(z.string()).optional(),
    incompleteReasons: z.array(z.string()).optional(),
    childInclusive: z
      .object({
        inputTokens: z.number(),
        outputTokens: z.number(),
        cacheReadTokens: z.number(),
        cacheWriteTokens: z.number(),
        reasoningTokens: z.number().optional(),
        complete: z.boolean(),
        countedChildSessions: z.number(),
      })
      .optional(),
  }),
  model: z
    .object({
      source: z.enum(["native", "requested", "unknown"]),
      requested: z.string().optional(),
      observed: z.array(z.string()).optional(),
      requestedEffort: z.string().optional(),
      observedEffort: z.array(z.string()).optional(),
      observedSource: z.string().optional(),
      mismatch: z.boolean().optional(),
      effortMismatch: z.boolean().optional(),
    })
    .optional(),
  // A record whose usage predates or omits `credits` (older writers, external
  // producers) parses with credits UNKNOWN — available: false, no value —
  // instead of failing the whole record and vanishing from listRunRecords.
  credits: z
    .object({
      available: z.boolean(),
      source: z.enum(["native", "tap", "reconciled"]).optional(),
      scope: z.enum(["run", "turn", "call"]).optional(),
      cumulative: z.boolean().optional(),
      complete: z.boolean().optional(),
      value: z.number().optional(),
      sources: z
        .object({
          stream: z.number().optional(),
          "session-store": z.number().optional(),
          tap: z.number().optional(),
        })
        .optional(),
      disagreement: z.object({ ratio: z.number().nullable(), note: z.string() }).optional(),
      incompleteSources: z.array(z.enum(["stream", "session-store", "tap"])).optional(),
    })
    .default({ available: false }),
  usd: z.object({
    available: z.boolean(),
    source: z.enum(["pricer", "vendor"]).optional(),
    value: z.number().optional(),
  }),
  context: z
    .object({
      available: z.boolean(),
      source: z.literal("derived"),
      percentage: z.number().optional(),
      windowTokens: z.number().optional(),
      windowSource: z.enum(["session-store", "derived", "assumed", "reported"]).optional(),
      tokens: z.number().optional(),
      cumulativeTokens: z.number().optional(),
      startPercentage: z.number().optional(),
      startTokens: z.number().optional(),
      breakdown: z.record(z.string(), z.number()).optional(),
      model: z.string().optional(),
      basis: z.enum(["last-call", "turn-total"]).optional(),
      estimated: z.boolean().optional(),
      toolOutputTokens: z.number().optional(),
      toolOutputShare: z.number().optional(),
    })
    .optional(),
  cost: ReportedUsageCostSchema.optional(),
});

/** Spend/time caps for one run (RunSpec.budget); every field optional. */
export interface RunBudget {
  /** Cumulative USD cost cap, enforced where tokens can be priced. */
  usd?: number;
  /** Maximum native turns/steps. */
  maxTurns?: number;
  /** Whole-run wall-clock cap in ms (top-level alias: RunSpec.timeoutMs). */
  wallMs?: number;
  /** No-event idle cap in ms (top-level alias: RunSpec.idleTimeoutMs). */
  idleMs?: number;
  /**
   * Budget-threshold alerts (#20): fractions in (0, 1] of `usd`. Each crossing
   * emits one `budget.alert` event; alerts never abort. Opt-in (no default in
   * the library; `ach run` defaults to 0.5,0.8,1.0 when --budget-usd is set).
   */
  alerts?: number[];
  /**
   * Near-limit warnings (#20): fractions in (0, 1] of `maxTurns` and `wallMs`
   * (wall is evaluated on each event). Opt-in like `alerts`.
   */
  warnAt?: number[];
  /**
   * What exceeding `usd` does: 'warn' (default, the run continues) or
   * explicit 'abort' (mid-run enforcement; final accounting only warns).
   */
  onExceed?: "abort" | "warn";
  /** Cooldown between re-announcements of one threshold (ms); default 24h / env. */
  alertCooldownMs?: number;
}

/**
 * Which agent profile (#77) produced a run, and the full option set it ran
 * with, so the run can be repeated from the registry alone. Keys of
 * `expanded`, `sources` and `overridden` are `ach run` long flag names.
 * Options only: the prompt is not part of it (the registry keeps just
 * `promptPreview`). Env override VALUES are never recorded, only `envKeys`;
 * inline MCP JSON (which can carry tokens) is replaced by a size marker and
 * its flag listed in `redacted`.
 */
export const RunProfileInfoSchema = z.object({
  name: z.string().min(1),
  /** Every option the run used, from any layer (flag, env, profile, file). */
  expanded: z.record(z.string(), z.unknown()),
  /** Per option: `flag`, `env:<NAME>`, `profile:<name>` or `file:<path>`. */
  sources: z.record(z.string(), z.string()),
  /** The same options as `ach run` argv (`--flag=value` / `--flag`), in command-line order. */
  argv: z.array(z.string()),
  /** Profile values that a flag or env var beat, with the profile's value. */
  overridden: z.record(z.string(), z.unknown()).optional(),
  /** Names of the env vars the profile set on the agent process (values not recorded). */
  envKeys: z.array(z.string()).optional(),
  /** Options whose value was replaced by a marker because it can hold secrets. */
  redacted: z.array(z.string()).optional(),
});
export type RunProfileInfo = z.infer<typeof RunProfileInfoSchema>;

/** Run request as accepted by Driver.run(). Extra keys pass through. */
export interface RunSpec {
  prompt: string;
  /**
   * Caller-chosen run id: used as the registry record id when present
   * (async job tools pass a caller-generated uuid); driver generates one
   * otherwise. Echoed back on RunResult.
   */
  runId?: string;
  /** Working directory for the agent subprocess. */
  cwd?: string;
  /**
   * PR this run belongs to (#48): a number, or 'auto' to also allow a
   * `gh pr view` lookup. Recorded on the RunRecord as `pr` + `prSource`;
   * absent = env var, then branch-name pattern (src/core/git-pr.ts).
   */
  pr?: number | "auto";
  /**
   * Compare-view variant label (spec §6.3): echoed onto RunResult so trial
   * reports can group the comparison by variant instead of agent, matching
   * the live /compare view. Absent on plain runs.
   */
  variant?: string;
  /**
   * Experiment label (`ach run --experiment`). Like `variant`, written on the
   * run's FIRST registry record, so a live run is filterable by it
   * (`/grid?experiment=`) before it settles (#326).
   */
  experiment?: string;
  model?: string;
  resume?: string;
  /** #204: persisted to RunRecord.parentRunId (desk engine per-turn runs). */
  parentRunId?: string;
  /** #204: persisted to RunRecord.desk. */
  desk?: { stack: string; name: string; kind: "desk" | "lane" | "turn" };
  /** #77: persisted to RunRecord.profile (the agent profile the run used). */
  profile?: RunProfileInfo;
  /**
   * #72: the global content-capture tier for this run (src/core/capture.ts).
   * Beats ACH_CAPTURE_MODE; a per-agent policy entry (DriverOptions.capture)
   * beats it. Absent = env, then the driver's policy default, then `full`.
   */
  captureMode?: "off" | "metadata" | "full";
  budget?: RunBudget;
  /**
   * Top-level alias for budget.wallMs (whole-run wall-clock cap, ms). Explicit
   * budget.wallMs wins when both are given. Watchdog-style consumers
   * (agentic-coding-harness#5) call the driver with this shape.
   */
  timeoutMs?: number;
  /**
   * Top-level alias for budget.idleMs (no-event idle cap, ms). Explicit
   * budget.idleMs wins when both are given.
   */
  idleTimeoutMs?: number;
  /** Extra env vars layered over process.env. */
  env?: Record<string, string>;
  /** Extra CLI args appended verbatim (escape hatch for provider flags). */
  extraArgs?: string[];
  /** Per-run state directory override (transcripts land under <stateDir>/raw). */
  stateDir?: string;
  /**
   * Run-to-directory mode (agentic-coding-harness#6): write the run's whole
   * artifact set here — invocation.json, events.jsonl, stdout.txt,
   * stderr.txt, result.json, and a durable atomic status.json that is left
   * in a terminal state on every exit path (timeout / idle-timeout / abort /
   * crash included). See src/core/run-artifacts.ts.
   */
  outputDir?: string;
  /**
   * Portable reasoning effort (#54): the driver maps it per agent through
   * src/core/effort.ts EFFORT_TABLE and records RunRecord.effort. Unmapped
   * agents run anyway, with applied:false and a warning.
   */
  effort?: EffortLevel;
  /** Kiro-specific configuration (ignored by other adapters). */
  kiro?: KiroConfig;
  /** opencode configuration (ignored by other adapters). */
  opencode?: OpencodeConfig;
  /** Kiro IDE (CDP) configuration (ignored by other adapters). */
  kiroIde?: KiroIdeConfig;
  /** Gemini configuration (ignored by other adapters): transport lane choice (#329). */
  gemini?: GeminiConfig;
  /** Copilot CLI configuration (ignored by other adapters). */
  copilot?: CopilotConfig;
  /**
   * Typed sandbox/permission policy translated per adapter (issue #8). See
   * SandboxPolicy for the field-by-field adapter mapping; scrubEnv applies
   * to every adapter.
   */
  sandbox?: SandboxPolicy;
  /**
   * Raw stdout tap for this run (overrides DriverOptions.onOutput): forwarded
   * through the adapter into the CLI child's raw stdout stream. Ignored by
   * transports without a child process (kiro ACP, opencode preferServer).
   */
  onOutput?: (chunk: string) => void;
  /**
   * File paths to attach to the prompt (agentic-coding-harness#12): the
   * driver reads them, enforces a total byte cap (attachmentsMaxBytes,
   * default 1 MiB), and launches the adapter with the composed prompt.
   */
  attachments?: string[];
  /** Total byte cap across attachments (default 1 MiB). */
  attachmentsMaxBytes?: number;
  [key: string]: unknown;
}

/**
 * Zod mirror of RunSpec (passthrough: adapter-specific keys ride along).
 *
 * Validation contract (#10): required fields present (prompt non-empty),
 * timeouts/budget caps finite and > 0, budget shape closed (unknown budget
 * keys are typos that would silently disable a cap, so they fail fast).
 * Driver.run() validates every spec through this schema via
 * src/core/validate.ts parseRunSpec() before any adapter launches.
 */
export const RunSpecSchema = z
  .object({
    prompt: z
      .string({ error: "prompt is required and must be a non-empty string" })
      .min(1, { error: "prompt is required and must be a non-empty string" }),
    runId: z.string().optional(),
    cwd: z.string().optional(),
    pr: z.union([z.number().int().positive(), z.literal("auto")]).optional(),
    variant: z.string().min(1).optional(),
    experiment: z.string().min(1).optional(),
    model: z.string().optional(),
    resume: z.string().optional(),
    budget: z
      .object({
        usd: finitePositive("budget.usd").optional(),
        maxTurns: z
          .number({ error: "budget.maxTurns must be a finite integer > 0" })
          .refine((v) => Number.isFinite(v) && Number.isInteger(v) && v > 0, {
            error: "budget.maxTurns must be a finite integer > 0",
          })
          .optional(),
        wallMs: finitePositive("budget.wallMs").optional(),
        idleMs: finitePositive("budget.idleMs").optional(),
        alerts: thresholdList("budget.alerts").optional(),
        warnAt: thresholdList("budget.warnAt").optional(),
        onExceed: z.enum(["abort", "warn"], { error: "budget.onExceed must be 'abort' or 'warn'" }).optional(),
        alertCooldownMs: z
          .number({ error: "budget.alertCooldownMs must be a finite number >= 0" })
          .refine((v) => Number.isFinite(v) && v >= 0, { error: "budget.alertCooldownMs must be a finite number >= 0" })
          .optional(),
      })
      .strict()
      .optional(),
    // Watchdog-style top-level aliases (#5): resolve to budget.wallMs / idleMs;
    // an explicit budget.* value always wins.
    timeoutMs: finitePositive("timeoutMs").optional(),
    idleTimeoutMs: finitePositive("idleTimeoutMs").optional(),
    env: z.record(z.string(), z.string()).optional(),
    extraArgs: z.array(z.string()).optional(),
    stateDir: z.string().optional(),
    outputDir: z.string().optional(),
    effort: z.enum(EFFORT_LEVELS, { error: `effort must be one of ${EFFORT_LEVELS.join("|")}` }).optional(),
    kiro: KiroConfigSchema.optional(),
    opencode: OpencodeConfigSchema.optional(),
    kiroIde: KiroIdeConfigSchema.optional(),
    gemini: GeminiConfigSchema.optional(),
    copilot: CopilotConfigSchema.optional(),
    attachments: z.array(z.string()).optional(),
    attachmentsMaxBytes: z.number().int().positive().optional(),
    sandbox: SandboxPolicySchema.optional(),
    profile: RunProfileInfoSchema.optional(),
    captureMode: z.enum(["off", "metadata", "full"], { error: "captureMode must be one of off|metadata|full" }).optional(),
  })
  .passthrough();

/** Live handle on one in-flight agent run (the driver's exact contract). */
export interface AgentHandle {
  sessionId: string;
  /** Event stream; completes when the run ends. */
  attach(): AsyncIterable<AgentEvent>;
  abort(): void;
  wait(): Promise<AdapterExit>;
  /**
   * Handle -> driver hand-off for requested-vs-effective Kiro config
   * (see src/adapters/PLAN-kiro-acp.md, "Handle -> driver hand-off").
   * Kiro runs only; every other adapter leaves it undefined. Read it AFTER
   * wait() settles — before that the ack/session evidence is incomplete.
   */
  kiro?: () => KiroEffective | undefined;
  /**
   * Handle -> driver hand-off for run-record provenance (#37 custom agents):
   * the resolved command (prompt redacted) and how the run was metered. The
   * driver reads it at record creation and again after wait() settles.
   * Built-in adapters leave it undefined (their records carry no `metering`).
   */
  runRecordExtras?: () => RunRecordExtras;
}

/** What a handle may add to its RunRecord (see AgentHandle.runRecordExtras). */
export interface RunRecordExtras {
  /** "tap": usage parsed from a descriptor/template tap; "none": no usage source at all. */
  metering?: "tap" | "none";
  /** Resolved argv, with the prompt redacted as `<prompt:N chars>`. */
  command?: string[];
}

/** Result of RunHandle.wait(): adapter-reported exit plus raw exit code. */
export interface RunExit {
  exitStatus: AdapterExit;
  exitCode?: number | null;
}

/**
 * Canonical run handle for adapters moving to the driver contract. Identical
 * to AgentHandle except abort() is awaitable and wait() resolves the fuller
 * RunExit; structurally compatible with AgentHandle consumers.
 */
export interface RunHandle {
  sessionId: string;
  /** Event stream; completes when the run ends. */
  attach(): AsyncIterable<AgentEvent>;
  abort(): Promise<void>;
  wait(): Promise<RunExit>;
}

/** Driver-contract adapter: launches a run for a spec (src/core/driver.ts). */
export interface AgentAdapter {
  name: string;
  /** Feature flags of the backing CLI (informational for the driver). */
  capabilities?: AdapterCapabilities;
  launch(spec: RunSpec): Promise<AgentHandle>;
  /** When true, the adapter enforces budget.maxTurns itself. */
  enforcesBudget?: boolean;
  /**
   * When true, this adapter cannot run without an explicit RunSpec.model —
   * Driver.run() fails fast on an unpinned model (#10). Spec-conditional
   * requirements (e.g. kiro.requireModelAck) live in parseRunSpec instead,
   * because they depend on the run spec, not the adapter alone.
   */
  requiresModel?: boolean;
  /**
   * Registry keepalive (#195): when set, the driver rewrites the RunRecord at
   * least this often (ms) while the run is going, even with no events, so a
   * run that sits quiet by design (an interactive TUI waiting for a person)
   * stays `live` instead of reading as interrupted after 15s.
   */
  registryKeepaliveMs?: number;
  /**
   * Result event tail (#199): when set, RunResult.events keeps only the last
   * this many events and RunResult.eventSummary carries the whole-run facts
   * (event count, turns, latency). Tokens, cost and the RunRecord stay exact;
   * the raw transcript and outputDir events.jsonl still get every event. For
   * runs with no natural end (the interactive TUI), so memory does not grow
   * with the transcript. Unset: every event is kept, as before.
   */
  resultEventTail?: number;
  /**
   * Adapter-owned profile/config validation (issue #9): check the
   * agent-specific parts of a spec WITHOUT launching. The driver calls this
   * before launch and fails the run on errors; consumers that want the same
   * guarantees call it (or the driver) instead of re-implementing the checks
   * per adapter. Adapters without a profile/config leave it undefined
   * (no-op default).
   */
  validateProfile?(spec: RunSpec): AdapterProfileCheck;
}

/** One validation finding from AgentAdapter.validateProfile (issue #9). */
export interface AdapterProfileIssue {
  /** Dotted path into the spec/config (e.g. "kiro.mcpServers.0.name"). */
  field: string;
  message: string;
}

/**
 * Result of AgentAdapter.validateProfile (issue #9): `ok` is true iff
 * `errors` is empty; `warnings` describe config that runs but will not take
 * effect as written.
 */
export interface AdapterProfileCheck {
  ok: boolean;
  errors: AdapterProfileIssue[];
  warnings: AdapterProfileIssue[];
}

/** Working-directory/env options shared by the CLI-lane adapters. */
export interface RunOptions {
  /** Working directory for the CLI subprocess. */
  cwd?: string;
  /** Extra env vars layered over process.env. */
  env?: Record<string, string>;
  /** Model override; adapters pass it as their native flag (e.g. -m). */
  model?: string;
  /**
   * Raw stdout tap: called with each chunk of raw CLI stdout EXACTLY as
   * received (chunk boundaries preserved, no line assembly), alongside the
   * canonical parsed events. A throwing tap never breaks the run. Childless
   * transports (e.g. opencode preferServer, kiro ACP) have no stdout to tap.
   */
  onOutput?: (chunk: string) => void;
  /**
   * Typed sandbox/permission policy (issue #8). Same field-by-field adapter
   * mapping as RunSpec.sandbox — see SandboxPolicy.
   */
  sandbox?: SandboxPolicy;
}

/**
 * CLI-lane run handle (moved from src/adapters/types.ts; re-exported there as
 * RunHandle). One in-flight `opencode`/`codex`/`gemini`/`kiro` child run.
 */
export interface AdapterRunHandle {
  /** Canonical event stream; completes when the child exits. */
  events: AsyncIterable<CanonicalEvent>;
  /** Resolves with the child's exit code. */
  wait(): Promise<number>;
  /** Kill the child (SIGTERM, then SIGKILL after a grace period). */
  abort(): void;
}

/**
 * CLI-lane adapter contract (moved from src/adapters/types.ts; re-exported
 * there as AgentAdapter). One in-flight run per adapter instance.
 */
export interface CliAgentAdapter {
  readonly id: string;
  readonly capabilities: AdapterCapabilities;
  spawn(prompt: string, opts?: RunOptions): AdapterRunHandle;
  resume(sessionId: string, prompt: string, opts?: RunOptions): AdapterRunHandle;
}

export interface RunResult {
  /** Run id (caller-chosen via RunSpec.runId, or driver-generated uuid). */
  runId: string;
  sessionId: string;
  /** Agent name, when the caller echoes it into the result. */
  agent?: string;
  /** RunSpec.variant echoed back (spec §6.3); absent when the spec had none. */
  variant?: string;
  /** #78: RunSpec.prompt as the caller gave it (before attachments are
   *  inlined), so exports like `ach emit --format sft` can rebuild the user
   *  turn. Only on the returned result; registry records keep promptSha256. */
  prompt?: string;
  /** #72: the content-capture tier, present only when it was below `full` (events are then stripped, prompt absent). */
  captureMode?: "off" | "metadata" | "full";
  /**
   * #72: set (true) below `full` when an error-lane event read like a
   * provider usage/rate limit. The stripped `events` no longer carry the text
   * providerLimitReason() matches, so the driver keeps the verdict.
   */
  providerLimit?: true;
  /** Every event in order; only the trailing ones when eventSummary is set (#199). */
  events: AgentEvent[];
  /**
   * #199: set when the adapter capped the kept events (AgentAdapter.resultEventTail).
   * Whole-run facts readers must take from here instead of recounting `events`.
   */
  eventSummary?: RunEventSummary;
  tokens: CanonicalTokenRecord[];
  totalCost: number;
  /** Why totalCost is only an estimate (a two-step price whose step is not known); absent = it is not one. */
  costEstimate?: string;
  durationMs: number;
  exitStatus: ExitStatus;
  warnings: string[];
  /** #54: effort provenance; present only when RunSpec.effort was set. */
  effort?: EffortProvenance;
  /** Requested vs effective Kiro config (kiro runs only). */
  kiro?: KiroEffective;
  /** What token/credit/usd numbers are actually known for this run. */
  usage?: UsageAvailability;
  /** Attachment manifest when RunSpec.attachments was used (#12). */
  attachments?: AttachmentManifest;
  /** #106: instruction files the agent would load from ANCESTOR dirs of its
   *  cwd (src/core/ancestor-instructions.ts); absent when there are none. */
  ancestorInstructions?: string[];
  /** #106: set when the run executed in a hermetic temp copy (--hermetic). */
  hermetic?: HermeticRunInfo;
  /** #75: set when the run executed in its own git worktree (--isolate). */
  worktree?: WorktreeRunInfo;
  /** #73: W3C trace context of the run (src/core/trace-context.ts); exports adopt these ids. */
  trace?: RunTraceContext;
}

/** #199: whole-run facts for a RunResult whose `events` is a tail. */
export interface RunEventSummary {
  /** Events the run produced (adapter events plus budget alerts). */
  total: number;
  /** Events kept in RunResult.events (the last ones). */
  retained: number;
  /** Turns counted the way budget.maxTurns counts them (countsAsTurn). */
  turns: number;
  /** ttft / throughput / tool durations over every event, as deriveLatency would give. */
  latency: LatencyMetrics;
}

/** #75: the git worktree an `--isolate` run executed in (src/core/isolate.ts). */
export interface WorktreeRunInfo {
  /** Directory of the worktree checkout (the agent's cwd is this dir, or its subdir mirroring the original cwd). */
  path: string;
  /** Branch created for the run (`ach/<runId>`); kept after `--cleanup`. */
  branch: string;
  /** Full SHA of the commit the worktree was created from. */
  baseSha: string;
  /** Post-run state: kept for review (default), removed (--cleanup), or failed to remove. */
  cleanup: { status: "kept" | "removed" | "failed"; commit?: string; error?: string };
  /** Set by --isolate-node-modules: entries of node_modules symlinked from the primary checkout. */
  nodeModules?: number;
}

export const WorktreeRunInfoSchema = z.object({
  path: z.string().min(1),
  branch: z.string().min(1),
  baseSha: z.string().min(1),
  cleanup: z.object({
    status: z.enum(["kept", "removed", "failed"]),
    commit: z.string().optional(),
    error: z.string().optional(),
  }),
  nodeModules: z.number().int().nonnegative().optional(),
});

/** #106: how a `--hermetic` run was isolated (src/core/hermetic.ts). */
export interface HermeticRunInfo {
  /** The temp copy the agent ran in (removed after sync-back). */
  tempDir: string;
  /** The original workspace the copy came from and was synced back to. */
  source: string;
  /** Ancestor instruction files of `source` the copy avoided loading. */
  avoided?: string[];
  /** Sync-back tally: files/symlinks written back, entries deleted. */
  synced: { copied: number; deleted: number };
}

export const HermeticRunInfoSchema = z.object({
  tempDir: z.string().min(1),
  source: z.string().min(1),
  avoided: z.array(z.string()).optional(),
  synced: z.object({ copied: z.number().int().nonnegative(), deleted: z.number().int().nonnegative() }),
});

/** Zod mirror of RunResult (events/tokens kept structurally tolerant). */
export const RunResultSchema = z.object({
  runId: z.string(),
  sessionId: z.string(),
  agent: z.string().optional(),
  variant: z.string().min(1).optional(),
  prompt: z.string().optional(),
  captureMode: z.enum(["off", "metadata", "full"]).optional(),
  providerLimit: z.literal(true).optional(),
  events: z.array(z.record(z.string(), z.unknown())),
  eventSummary: z
    .object({
      total: z.number().int().nonnegative(),
      retained: z.number().int().nonnegative(),
      turns: z.number().int().nonnegative(),
      latency: z.record(z.string(), z.unknown()),
    })
    .optional(),
  tokens: z.array(CanonicalTokenRecordSchema),
  totalCost: z.number(),
  costEstimate: z.string().optional(),
  durationMs: z.number(),
  exitStatus: z.enum([
    "success",
    "error",
    "timeout",
    "aborted",
    "cancelled",
    "budget_exceeded",
    "turn_limit",
    "unavailable",
  ]),
  warnings: z.array(z.string()),
  kiro: KiroEffectiveSchema.optional(),
  usage: UsageAvailabilitySchema.optional(),
  attachments: z
    .object({
      files: z.array(z.object({ path: z.string(), sha256: z.string(), bytes: z.number().int().nonnegative() })),
      promptSha256: z.string(),
      totalBytes: z.number().int().nonnegative(),
    })
    .optional(),
  ancestorInstructions: z.array(z.string()).optional(),
  hermetic: HermeticRunInfoSchema.optional(),
  worktree: WorktreeRunInfoSchema.optional(),
  trace: RunTraceContextSchema.optional(),
});

// ---------------------------------------------------------------- errors

/** Error with a user-presentable message; the CLI prints it without a stack. */
export class HarnessError extends Error {
  constructor(
    message: string,
    readonly code: string = "ERROR",
    readonly exitCode: number = 1,
  ) {
    super(message);
    this.name = "HarnessError";
  }
}

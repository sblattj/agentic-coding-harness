import type { AgentEvent, CanonicalTokenRecord } from "../core/types.ts";
import { statedCostUsd, type Pricer } from "../core/pricing.ts";
import { cacheHitRatio } from "../core/cache-ratio.ts";
import { cachePanel, type CachePanel, type CacheSample } from "../core/cache-ttl.ts";
import { buildSpanTree, type SpanTreeNode } from "./span-tree.ts";
import { deriveLatency, toEventMs, type LatencyMetrics } from "../core/latency.ts";
import { deriveContextComposition, type CompositionInput, type ContextComposition } from "../core/context-composition.ts";

export { toEventMs };

/**
 * Pure derivations of the dashboard's three observability views (spans,
 * metrics, logs) from a run's AgentEvent[]. No I/O: USD comes from canonical
 * recorded costs. Missing prices remain unknown; no substitute model rates.
 */

interface TimedEvent {
  ev: AgentEvent;
  tMs: number;
  /** Index of `ev` in the ORIGINAL events array (stable across the time sort). */
  idx: number;
}

/** Normalize, carry forward missing timestamps, sort by ms, offset from t0. */
function normalizeTimeline(events: AgentEvent[]): TimedEvent[] {
  const rows = events.map((ev, idx) => ({ ev, idx, ms: toEventMs(ev.timestamp) }));
  let carry: number | null = null;
  for (const row of rows) {
    if (row.ms === null) row.ms = carry;
    else carry = row.ms;
  }
  const firstFinite = rows.find((row) => row.ms !== null)?.ms;
  if (firstFinite === undefined) {
    for (const row of rows) row.ms = 0;
  } else {
    for (const row of rows) {
      if (row.ms === null) row.ms = firstFinite;
    }
  }
  rows.sort((a, b) => (a.ms as number) - (b.ms as number));
  const t0 = rows.length > 0 ? (rows[0]!.ms as number) : 0;
  return rows.map((row) => ({ ev: row.ev, idx: row.idx, tMs: (row.ms as number) - t0 }));
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function truncate(s: string, max: number): string {
  const oneLine = s.replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) return oneLine;
  return oneLine.slice(0, max - 3) + "...";
}

// ------------------------------------------------------------------ spans

export interface Span {
  id: string;
  /** "agent" = a sub-agent invocation (the Task / Agent tool call). */
  kind: "model" | "tool" | "sys" | "test" | "agent";
  name: string;
  startMs: number;
  durationMs: number;
  depth: number;
  parentId: string | null;
  usage?: CanonicalTokenRecord;
  isError?: boolean;
  /** Index (in the run's event array) of the event that opened this span. */
  startIdx?: number;
  /** Index of the event that closed it (absent while still open). */
  endIdx?: number;
}

interface OpenSpanRef {
  span: Span;
  callId: string | undefined;
}

/** Exact id match wins; id-less events match the most recent id-less open span. */
function matchOpen(open: OpenSpanRef[], callId: string | undefined): number {
  if (callId !== undefined) return open.findIndex((o) => o.callId === callId);
  for (let i = open.length - 1; i >= 0; i--) {
    if (open[i]!.callId === undefined) return i;
  }
  return -1;
}

const TEST_NAME_RE = /test|vitest|pytest|jest|spec/i;
/** Tools that spawn a sub-agent (claude `Task`, newer `Agent`). */
const AGENT_TOOL_RE = /^(task|agent)$/i;

/**
 * Display name of a model-call span. A derived boundary (#108, kiro ACP:
 * `provenance: 'estimated'`) is labelled so it never reads as a native span.
 */
function modelSpanName(ev: { model?: string; provenance?: string }): string {
  return `llm ${ev.model || "call"}${ev.provenance === "estimated" ? " (estimated)" : ""}`;
}

export function deriveSpans(events: AgentEvent[]): Span[] {
  const rows = normalizeTimeline(events);
  if (rows.length === 0) return [];
  const lastMs = rows[rows.length - 1]!.tMs;
  const root: Span = {
    id: "s0",
    kind: "sys",
    name: "session",
    startMs: 0,
    durationMs: lastMs,
    depth: 0,
    parentId: null,
  };
  const spans: Span[] = [root];
  let next = 1;
  const newId = (): string => `s${next++}`;
  const openModels: OpenSpanRef[] = [];
  const openTools: OpenSpanRef[] = [];

  const openAgents: OpenSpanRef[] = [];
  // Sub-agent events carry no parent link in the persisted stream (the claude
  // adapter keeps `parent_tool_use_id` off the payloads), so nesting is
  // inferred from time: while EXACTLY ONE agent span is open, model calls and
  // tool calls starting inside it belong to it. With two or more open at once
  // (parallel Task calls) attribution is ambiguous and nothing is re-parented.
  const soleAgent = (): Span | undefined => (openAgents.length === 1 ? openAgents[0]!.span : undefined);

  for (const { ev, tMs, idx: eventIdx } of rows) {
    switch (ev.type) {
      case "model_call_start": {
        const agent = soleAgent();
        const parentSpan = agent ?? root;
        const span: Span = {
          id: newId(),
          kind: "model",
          name: modelSpanName(ev),
          startMs: tMs,
          durationMs: 0,
          depth: parentSpan.depth + 1,
          parentId: parentSpan.id,
          startIdx: eventIdx,
        };
        spans.push(span);
        openModels.push({ span, callId: ev.callId });
        break;
      }
      case "model_call_end": {
        const idx = matchOpen(openModels, ev.callId);
        if (idx !== -1) {
          const { span } = openModels[idx]!;
          span.durationMs = tMs - span.startMs;
          span.endIdx = eventIdx;
          if (ev.usage !== undefined) span.usage = ev.usage;
          openModels.splice(idx, 1);
        }
        break;
      }
      case "tool_call": {
        const fn = ev.functionName || "tool";
        const agent = soleAgent();
        // Inside a sole open agent only models that started after it count (by event order, so timestamp ties cannot mis-nest)
        // (the parent's own model call can still be open when it begins).
        const parent = [...openModels]
          .reverse()
          .find((m) => agent === undefined || (m.span.startIdx ?? -1) > (agent.startIdx ?? -1));
        const parentSpan = parent !== undefined ? parent.span : (agent ?? root);
        const isAgent = AGENT_TOOL_RE.test(fn);
        const span: Span = {
          id: newId(),
          kind: isAgent ? "agent" : TEST_NAME_RE.test(fn) ? "test" : "tool",
          name: fn,
          startMs: tMs,
          durationMs: 0,
          depth: parentSpan.depth + 1,
          parentId: parentSpan.id,
          startIdx: eventIdx,
        };
        spans.push(span);
        const ref = { span, callId: ev.toolCallId };
        openTools.push(ref);
        if (isAgent) openAgents.push(ref);
        break;
      }
      case "tool_result": {
        const idx = matchOpen(openTools, ev.toolCallId);
        if (idx !== -1) {
          const { span } = openTools[idx]!;
          span.durationMs = tMs - span.startMs;
          span.endIdx = eventIdx;
          span.isError = ev.isError;
          const [done] = openTools.splice(idx, 1);
          const at = openAgents.indexOf(done!);
          if (at !== -1) openAgents.splice(at, 1);
        }
        break;
      }
      default:
        break;
    }
  }
  for (const { span } of openModels) span.durationMs = lastMs - span.startMs;
  for (const { span } of openTools) span.durationMs = lastMs - span.startMs;
  return spans;
}

// ----------------------------------------------------------------- metrics

export interface MetricPoint {
  tMs: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Cumulative USD; omitted for credit-metered runs (kiro) that report no USD. */
  costUsd?: number;
  /** Cumulative metering credits, when the source bills credits not tokens (kiro). */
  credits?: number;
}

function finiteNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** `pricer` tells which stated costs of 0 are no price (statedCostUsd). */
export function deriveMetrics(events: AgentEvent[], pricer?: Pricer): MetricPoint[] {
  const rows = normalizeTimeline(events);
  const points: MetricPoint[] = [];
  const tot = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, credits: 0 };
  let sawUsd = false;
  let unpriced = false;
  let sawCredits = false;
  for (const { ev, tMs } of rows) {
    const u = ev.type === "usage" ? ev.usage : ev.type === "model_call_end" ? ev.usage : undefined;
    if (u === undefined) continue;
    const extra = u.extra as Record<string, unknown> | undefined;
    // Sum explicit canonical USD values only. A partial sum is not a total;
    // once any record is unpriced, leave the cumulative USD series absent.
    tot.input += num(u.inputTokens);
    tot.output += num(u.outputTokens);
    tot.cacheRead += num(u.cacheReadTokens);
    tot.cacheWrite += num(u.cacheWriteTokens);
    const cost = finiteNum(statedCostUsd(pricer, u));
    if (cost === null || extra?.usdAvailable === false) unpriced = true;
    else { tot.costUsd += cost; sawUsd = true; }
    const cum = finiteNum(extra?.creditsCumulative);
    if (cum !== null) {
      tot.credits = Math.max(tot.credits, cum); // cumulative gauge, not a sum
      sawCredits = true;
    } else {
      const c = finiteNum(extra?.credits);
      if (c !== null) {
        tot.credits += c; // per-record credits sum
        sawCredits = true;
      }
    }
    const point: MetricPoint = {
      tMs,
      input: tot.input,
      output: tot.output,
      cacheRead: tot.cacheRead,
      cacheWrite: tot.cacheWrite,
    };
    if (sawUsd && !unpriced) point.costUsd = tot.costUsd;
    if (sawCredits) point.credits = tot.credits;
    points.push(point);
  }
  return points.sort((a, b) => a.tMs - b.tMs);
}

// -------------------------------------------------------------------- logs

export interface LogLine {
  tMs: number;
  level: "info" | "warn" | "error" | "usage";
  span: string;
  text: string;
}

const WARN_RE = /fail|retry|warn/i;

function argsSummary(args: Record<string, unknown> | string | undefined): string {
  let s: string;
  if (typeof args === "string") s = args;
  else if (args === undefined) s = "";
  else s = JSON.stringify(args);
  return truncate(s, 100);
}

function resultText(content: string | Record<string, unknown> | undefined): string {
  if (typeof content === "string") return content;
  if (content !== undefined) return JSON.stringify(content);
  return "";
}

export function deriveLogs(events: AgentEvent[]): LogLine[] {
  const rows = normalizeTimeline(events);
  const logs: LogLine[] = [];
  const open: { kind: "model" | "tool"; name: string; callId: string | undefined }[] = [];
  const innermost = (): string => (open.length > 0 ? open[open.length - 1]!.name : "session");
  const close = (kind: "model" | "tool", callId: string | undefined): string | null => {
    let idx = -1;
    if (callId !== undefined) idx = open.findIndex((o) => o.kind === kind && o.callId === callId);
    else {
      for (let i = open.length - 1; i >= 0; i--) {
        if (open[i]!.kind === kind && open[i]!.callId === undefined) {
          idx = i;
          break;
        }
      }
    }
    if (idx === -1) return null;
    return open.splice(idx, 1)[0]!.name;
  };

  for (const { ev, tMs } of rows) {
    switch (ev.type) {
      case "tool_call": {
        const name = ev.functionName || "tool";
        const summary = argsSummary(ev.arguments);
        open.push({ kind: "tool", name, callId: ev.toolCallId });
        logs.push({
          tMs,
          level: "info",
          span: name,
          text: `$ ${name}${summary.length > 0 ? ` ${summary}` : ""}`,
        });
        break;
      }
      case "tool_result": {
        const content = truncate(resultText(ev.content), 100);
        if (content.length === 0) break;
        const closed = close("tool", ev.toolCallId);
        logs.push({
          tMs,
          level: ev.isError ? "error" : "info",
          span: closed ?? innermost(),
          text: ev.isError ? `! ${content}` : content,
        });
        break;
      }
      case "message": {
        const content = typeof ev.content === "string" ? ev.content.trim() : "";
        if (content.length === 0) break;
        logs.push({ tMs, level: "info", span: innermost(), text: truncate(content, 100) });
        break;
      }
      case "model_call_start": {
        const name = modelSpanName(ev);
        open.push({ kind: "model", name, callId: ev.callId });
        logs.push({ tMs, level: "info", span: name, text: `${name} begin` });
        break;
      }
      case "model_call_end": {
        const name = modelSpanName(ev);
        const closed = close("model", ev.callId);
        logs.push({ tMs, level: "info", span: closed ?? innermost(), text: `${name} end` });
        break;
      }
      case "usage": {
        const u = ev.usage;
        logs.push({
          tMs,
          level: "usage",
          span: innermost(),
          text: `usage ${num(u.inputTokens)} in · ${num(u.outputTokens)} out · ${num(u.cacheReadTokens)} cacheRead`,
        });
        break;
      }
      case "progress": {
        const text = ev.text ?? "";
        if (text.trim().length === 0) break;
        logs.push({
          tMs,
          level: WARN_RE.test(text) ? "warn" : "info",
          span: innermost(),
          text: truncate(text, 100),
        });
        break;
      }
      case "error": {
        const message = ev.message ?? "";
        if (message.trim().length === 0) break;
        logs.push({ tMs, level: "error", span: innermost(), text: truncate(message, 100) });
        break;
      }
      case "done": {
        logs.push({
          tMs,
          level: "info",
          span: "session",
          text: ev.exitStatus !== undefined ? `done ${String(ev.exitStatus)}` : "done",
        });
        break;
      }
      case "aborted": {
        logs.push({ tMs, level: "info", span: "session", text: "aborted" });
        break;
      }
      default:
        break;
    }
  }
  return logs;
}

// ------------------------------------------------------------------ latency

// Latency (#32) lives in src/core/latency.ts so the driver can use it
// without a core->web import; re-exported here for existing callers.
export { deriveLatency, hasLatency } from "../core/latency.ts";
export type { DurationStats, LatencyMetrics, ToolLatencyRow } from "../core/latency.ts";

// ------------------------------------------------------- run observability

export interface RunObservability {
  spans: Span[];
  /** The same spans regrouped by parent (#65); nodes hold span ids only. */
  spanTree: SpanTreeNode[];
  metrics: MetricPoint[];
  logs: LogLine[];
  /** Cumulative USD; omitted for credit-metered runs that report no USD. */
  totalCostUsd?: number;
  /** Cumulative metering credits, when the source bills credits (kiro). */
  totalCredits?: number;
  /** True when `totalCredits` is the reconciled run total but the per-point credit series is built from a source known to be incomplete (tap). */
  creditsPartial?: boolean;
  durationMs: number;
  /** Run prompt-cache hit ratio (#69); null = no prompt tokens. Present only when usage exists. */
  cacheHitRatio?: number | null;
  /** Per-model token split with cache-hit ratio (#69). Present only when usage exists. */
  byModel?: ModelCacheRow[];
  /** Cache panel with a tier-labeled TTL (#83). Present only when usage exists. */
  cache?: CachePanel;
  /** TTFT, throughput/TPOT, per-tool durations (#32). Present whenever the run has events. */
  latency?: LatencyMetrics;
  /** Context window composition (#87), from the same events; present when the caller passes the run's context input. */
  composition?: ContextComposition;
}

export interface ModelCacheRow {
  /** Model id, or "unattributed" when the usage names no single model. */
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRatio: number | null;
}

/**
 * Per-model token rows over the same usage-bearing events deriveMetrics
 * counts. A record carrying per-model slices (extra.raw.models) splits by
 * slice; otherwise the record's (or the model_call_end's) model owns it, and
 * a composite/absent label lands in "unattributed".
 */
export function deriveModelCache(events: AgentEvent[]): ModelCacheRow[] {
  const rows = new Map<string, ModelCacheRow>();
  const add = (model: string, i: number, o: number, cr: number, cw: number) => {
    const row = rows.get(model) ?? {
      model,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheHitRatio: null,
    };
    row.inputTokens += i;
    row.outputTokens += o;
    row.cacheReadTokens += cr;
    row.cacheWriteTokens += cw;
    rows.set(model, row);
  };
  for (const ev of events) {
    const u = ev.type === "usage" ? ev.usage : ev.type === "model_call_end" ? ev.usage : undefined;
    if (u === undefined) continue;
    const slices = (u.extra as { raw?: { models?: unknown } } | undefined)?.raw?.models;
    if (Array.isArray(slices) && slices.length > 0 && slices.every((s) => typeof (s as { model?: unknown })?.model === "string")) {
      for (const s of slices as Array<Record<string, unknown>>) {
        add(s.model as string, num(s.input), num(s.output), num(s.cacheRead), num(s.cacheWrite));
      }
      continue;
    }
    const label = u.model ?? (ev.type === "model_call_end" ? ev.model : undefined);
    const model = !label || label === "multi" || label === "unknown" || label.includes("+") ? "unattributed" : label;
    add(model, num(u.inputTokens), num(u.outputTokens), num(u.cacheReadTokens), num(u.cacheWriteTokens));
  }
  return [...rows.values()]
    .map((r) => ({ ...r, cacheHitRatio: cacheHitRatio(r) }))
    .sort((a, b) => a.model.localeCompare(b.model));
}

/**
 * The run's cache panel (#83) over the same usage-bearing events deriveMetrics
 * counts. A usage record with no session id belongs to the run's own
 * conversation, so it pairs with the run's other records of the same model
 * (src/core/cache-ttl.ts cachePrefixKey) and never with another run's.
 */
export function deriveRunCache(events: AgentEvent[]): CachePanel {
  const samples: CacheSample[] = [];
  for (const ev of events) {
    const u = ev.type === "usage" ? ev.usage : ev.type === "model_call_end" ? ev.usage : undefined;
    if (u === undefined) continue;
    const sid = u.sessionId ?? (typeof ev.sessionId === "string" ? ev.sessionId : undefined);
    const model = u.model ?? (ev.type === "model_call_end" ? ev.model : undefined);
    samples.push({
      ts: toEventMs(ev.timestamp) ?? (typeof u.timestamp === "number" ? u.timestamp : null),
      agent: u.agent,
      sessionId: sid !== undefined && sid !== null && sid !== "" ? sid : "run",
      model,
      inputTokens: u.inputTokens,
      cacheReadTokens: u.cacheReadTokens,
      cacheWriteTokens: u.cacheWriteTokens,
      cacheWrite1hTokens: u.cacheWrite1hTokens,
      extra: u.extra,
    });
  }
  return cachePanel(samples);
}

export interface ReconciledCredits {
  available?: boolean;
  value?: number;
  incompleteSources?: string[];
}

/**
 * `credits` is the run record's `usage.credits`. When available with a finite
 * value, it replaces the event-derived total (the tap undercounts on kiro V3),
 * and the series is flagged partial if the tap is a known-incomplete source.
 */
export function deriveRunObservability(
  events: AgentEvent[],
  credits?: ReconciledCredits | null,
  context?: CompositionInput,
  pricer?: Pricer,
): RunObservability {
  const spans = deriveSpans(events);
  const metrics = deriveMetrics(events, pricer);
  const logs = deriveLogs(events);
  const last = metrics.length > 0 ? metrics[metrics.length - 1]! : undefined;
  const durationMs = spans.length > 0 ? spans[0]!.durationMs : 0;
  const out: RunObservability = { spans, spanTree: buildSpanTree(spans), metrics, logs, durationMs };
  if (last?.costUsd !== undefined) out.totalCostUsd = last.costUsd;
  if (last?.credits !== undefined) out.totalCredits = last.credits;
  if (credits?.available === true && typeof credits.value === "number" && Number.isFinite(credits.value)) {
    out.totalCredits = credits.value;
    if (credits.incompleteSources?.includes("tap")) out.creditsPartial = true;
  }
  if (last !== undefined) {
    out.cacheHitRatio = cacheHitRatio({
      inputTokens: last.input,
      cacheReadTokens: last.cacheRead,
      cacheWriteTokens: last.cacheWrite,
    });
    out.byModel = deriveModelCache(events);
    out.cache = deriveRunCache(events);
  }
  if (events.length > 0) out.latency = deriveLatency(events);
  if (context !== undefined) out.composition = deriveContextComposition(events, context);
  return out;
}

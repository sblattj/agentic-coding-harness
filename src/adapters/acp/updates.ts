/**
 * Typed views of ACP `session/update` notifications and the token tap (#329).
 *
 * Shapes follow the ACP v1 schema (schema/v1/schema.json, crate 1.39.0) and
 * its unstable extension (schema.unstable.json):
 *
 *   - `usage_update` (stable): context window `{used, size}` plus an optional
 *     cumulative session `cost {amount, currency}`. It is NOT per-call token
 *     usage, so it is never summed as tokens.
 *   - `token_usage` (UNSTABLE): one model call's `Usage`
 *     `{totalTokens, inputTokens, outputTokens, thoughtTokens,
 *     cachedReadTokens, cachedWriteTokens}`, plus `model`. Agents send it only
 *     to a client that advertises `clientCapabilities.session.tokenUsage`.
 *     ACP `inputTokens` INCLUDES cached input; `outputTokens` includes thought.
 *   - `PromptResponse` carries only `stopReason` in v1; some agents add a
 *     `usage` object anyway, so it is read when present.
 *
 * A count the agent did not send is `null` here, never 0.
 */

import type { HouseTokens } from '../shared.ts';

/** ACP `Usage`, every count nullable (missing = not reported). */
export interface AcpUsage {
  totalTokens: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  thoughtTokens: number | null;
  cachedReadTokens: number | null;
  cachedWriteTokens: number | null;
}

/** `usage_update`: the session's context window and, when sent, its cumulative cost. */
export interface AcpContextUsage {
  used: number;
  size: number;
  cost: { amount: number; currency: string } | null;
}

interface UpdateBase {
  sessionId: string | null;
  /** The raw `update` object, verbatim. */
  raw: Record<string, unknown>;
}

export type AcpSessionUpdate =
  | (UpdateBase & {
      kind: 'agent_message_chunk' | 'agent_thought_chunk' | 'user_message_chunk';
      /** Text of a `text` content block; '' for other block types (see `content`). */
      text: string;
      content: unknown;
    })
  | (UpdateBase & {
      kind: 'tool_call' | 'tool_call_update';
      toolCallId: string;
      title?: string;
      /** ACP `ToolKind` (`read`, `edit`, `execute`, ...). */
      toolKind?: string;
      /** ACP `ToolCallStatus`: `pending`, `in_progress`, `completed`, `failed`. */
      status?: string;
      rawInput?: unknown;
      rawOutput?: unknown;
      content?: unknown;
      locations?: unknown[];
    })
  | (UpdateBase & { kind: 'plan'; entries: unknown[] })
  | (UpdateBase & { kind: 'current_mode_update'; currentModeId: string | null })
  | (UpdateBase & { kind: 'token_usage'; usage: AcpUsage; model: string | null })
  | (UpdateBase & { kind: 'usage_update'; context: AcpContextUsage })
  /** Any other kind (stable or not): kept whole, never dropped. */
  | (UpdateBase & { kind: 'unknown'; sessionUpdate: string });

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Parse an ACP `Usage` object. Null when it carries no count at all. */
export function tokenUsageOf(value: unknown): AcpUsage | null {
  if (!isObj(value)) return null;
  const usage: AcpUsage = {
    totalTokens: num(value.totalTokens),
    inputTokens: num(value.inputTokens),
    outputTokens: num(value.outputTokens),
    thoughtTokens: num(value.thoughtTokens),
    cachedReadTokens: num(value.cachedReadTokens),
    cachedWriteTokens: num(value.cachedWriteTokens),
  };
  return Object.values(usage).some((v) => v !== null) ? usage : null;
}

/** Parse a `usage_update` body. Null unless `used` and `size` are numbers. */
export function contextFromUsageUpdate(value: unknown): AcpContextUsage | null {
  if (!isObj(value)) return null;
  const used = num(value.used);
  const size = num(value.size);
  if (used === null || size === null) return null;
  const c = value.cost;
  const cost =
    isObj(c) && num(c.amount) !== null && typeof c.currency === 'string'
      ? { amount: c.amount as number, currency: c.currency }
      : null;
  return { used, size, cost };
}

/** `usage` on a `session/prompt` result, when the agent sends one (not in ACP v1). */
export function usageFromPromptResult(result: unknown): AcpUsage | null {
  return isObj(result) ? tokenUsageOf(result.usage) : null;
}

/**
 * Map ACP usage to the harness token record. ACP `inputTokens` includes cached
 * input, the record's `inputTokens` is uncached, so cached reads and writes
 * are subtracted. When the input or output split is missing the counts are 0
 * and `extra.tokensAvailable` is false, so a consumer renders "unavailable",
 * not "zero" (the same convention Kiro's credits-only metering uses).
 */
export function acpTokensToRecord(
  usage: AcpUsage,
  opts: { model?: string | null } = {},
): HouseTokens & { extra: Record<string, unknown> } {
  const cacheRead = usage.cachedReadTokens ?? 0;
  const cacheWrite = usage.cachedWriteTokens ?? 0;
  const available = usage.inputTokens !== null && usage.outputTokens !== null;
  return {
    inputTokens: usage.inputTokens === null ? 0 : Math.max(0, usage.inputTokens - cacheRead - cacheWrite),
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: usage.outputTokens ?? 0,
    reasoningTokens: usage.thoughtTokens,
    totalTokens: usage.totalTokens,
    durationMs: null,
    raw: usage,
    extra: {
      source: 'acp',
      tokensAvailable: available,
      ...(opts.model ? { model: opts.model } : {}),
    },
  };
}

/** Type one `session/update` params object. Null when there is no `update` object. */
export function parseSessionUpdate(params: unknown): AcpSessionUpdate | null {
  if (!isObj(params) || !isObj(params.update)) return null;
  const raw = params.update;
  const sessionId = str(params.sessionId) ?? null;
  const kind = str(raw.sessionUpdate) ?? '';
  switch (kind) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
    case 'user_message_chunk': {
      const content = raw.content;
      const text = isObj(content) && content.type === 'text' && typeof content.text === 'string' ? content.text : '';
      return { kind, sessionId, raw, text, content };
    }
    case 'tool_call':
    case 'tool_call_update': {
      const toolCallId = str(raw.toolCallId) ?? '';
      return {
        kind,
        sessionId,
        raw,
        toolCallId,
        ...(str(raw.title) !== undefined ? { title: str(raw.title) } : {}),
        ...(str(raw.kind) !== undefined ? { toolKind: str(raw.kind) } : {}),
        ...(str(raw.status) !== undefined ? { status: str(raw.status) } : {}),
        ...('rawInput' in raw ? { rawInput: raw.rawInput } : {}),
        ...('rawOutput' in raw ? { rawOutput: raw.rawOutput } : {}),
        ...('content' in raw ? { content: raw.content } : {}),
        ...(Array.isArray(raw.locations) ? { locations: raw.locations } : {}),
      };
    }
    case 'plan':
      return { kind, sessionId, raw, entries: Array.isArray(raw.entries) ? raw.entries : [] };
    case 'current_mode_update':
      return { kind, sessionId, raw, currentModeId: str(raw.currentModeId) ?? null };
    case 'token_usage': {
      const usage = tokenUsageOf(raw.usage);
      if (usage) return { kind, sessionId, raw, usage, model: str(raw.model) ?? null };
      break;
    }
    case 'usage_update': {
      const context = contextFromUsageUpdate(raw);
      if (context) return { kind, sessionId, raw, context };
      break;
    }
    default:
      break;
  }
  return { kind: 'unknown', sessionId, raw, sessionUpdate: kind };
}

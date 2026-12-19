/**
 * Generic ACP normalizer (#329): ACP notifications -> house events
 * (`CanonicalEvent` plus `step` payloads), for any ACP host.
 *
 *   - message chunks of one kind are joined and emitted when the kind changes,
 *     a non-chunk update arrives, or the turn ends (`promptResult`/`flush`);
 *     thought chunks become `message` with `reasoning: true`;
 *   - `tool_call` -> tool start; a `tool_call_update` with status `completed`
 *     or `failed` -> tool result (`success` / `error`); other updates of a
 *     call are steps;
 *   - `token_usage` -> `usage` (see ./updates.ts for the mapping);
 *     `usage_update` -> a `context` step, never summed as tokens; a `usage`
 *     object on the prompt result counts only when the turn sent no
 *     `token_usage` (so nothing is double counted);
 *   - every other update, vendor notification and `__client_request` record
 *     becomes a step with `countsAsTurn: false`. Nothing is dropped.
 *
 * Kiro keeps its own normalizer (../kiro-events.ts) for its vendor notices
 * and credits metering.
 */

import type { HouseEventLike } from '../shared.ts';
import type { AcpNotification, AcpPromptResult } from './client.ts';
import {
  acpTokensToRecord,
  parseSessionUpdate,
  usageFromPromptResult,
  type AcpContextUsage,
} from './updates.ts';

export interface AcpNormalizerState {
  sessionId: string | null;
  stopReason: string | null;
  /** All assistant (non-thought) text this run, joined. */
  messageText: string;
  /** Latest `usage_update`. */
  context: AcpContextUsage | null;
  /** Prompt turns ended (`promptResult` calls). */
  turns: number;
  /** `token_usage` updates seen this run. */
  usageCalls: number;
}

export interface AcpNormalizer {
  push(n: AcpNotification): HouseEventLike[];
  /** Record the session id the handshake produced; emits `session` once. */
  session(sessionId: string): HouseEventLike[];
  /** End of a prompt turn. */
  promptResult(result: AcpPromptResult): HouseEventLike[];
  /** End of stream: emit any buffered text. */
  flush(): HouseEventLike[];
  state(): AcpNormalizerState;
}

type ChunkKind = 'agent_message_chunk' | 'agent_thought_chunk' | 'user_message_chunk';

const TERMINAL_STATUS: Record<string, 'success' | 'error'> = { completed: 'success', failed: 'error' };

export function createAcpNormalizer(): AcpNormalizer {
  const st: AcpNormalizerState = {
    sessionId: null,
    stopReason: null,
    messageText: '',
    context: null,
    turns: 0,
    usageCalls: 0,
  };
  let buffer: { kind: ChunkKind; text: string } | null = null;
  let turnUsage = 0;
  const toolNames = new Map<string, string>();

  const step = (payload: Record<string, unknown>): HouseEventLike => ({
    type: 'step',
    payload: { transport: 'acp', countsAsTurn: false, ...payload },
  });

  const drain = (): HouseEventLike[] => {
    const b = buffer;
    buffer = null;
    if (!b || b.text === '') return [];
    if (b.kind === 'agent_message_chunk') st.messageText += b.text;
    return [
      {
        type: 'message',
        role: b.kind === 'user_message_chunk' ? 'user' : 'assistant',
        text: b.text,
        ...(b.kind === 'agent_thought_chunk' ? { reasoning: true } : {}),
      },
    ];
  };

  const session = (sessionId: string): HouseEventLike[] => {
    if (st.sessionId !== null || sessionId === '') return [];
    st.sessionId = sessionId;
    return [{ type: 'session', sessionId }];
  };

  const push = (n: AcpNotification): HouseEventLike[] => {
    if (n.method === '__client_request') {
      return [step({ kind: 'clientRequest', ...((n.params ?? {}) as Record<string, unknown>) })];
    }
    if (n.method !== 'session/update') {
      return [step({ kind: 'notification', method: n.method, params: n.params })];
    }
    const u = parseSessionUpdate(n.params);
    if (!u) return [step({ kind: 'notification', method: n.method, params: n.params })];
    const out: HouseEventLike[] = u.sessionId ? session(u.sessionId) : [];

    if (u.kind === 'agent_message_chunk' || u.kind === 'agent_thought_chunk' || u.kind === 'user_message_chunk') {
      if (buffer && buffer.kind !== u.kind) out.push(...drain());
      if (u.text === '') {
        out.push(step({ kind: 'content', sessionUpdate: u.kind, content: u.content }));
        return out;
      }
      buffer = buffer ? { kind: buffer.kind, text: buffer.text + u.text } : { kind: u.kind, text: u.text };
      return out;
    }
    out.push(...drain());

    switch (u.kind) {
      case 'tool_call': {
        const name = toolName(u.toolKind, u.title);
        toolNames.set(u.toolCallId, name);
        out.push({
          type: 'tool',
          phase: 'start',
          toolName: name,
          toolCallId: u.toolCallId,
          ...('rawInput' in u ? { input: u.rawInput } : {}),
          ...(u.title !== undefined ? { title: u.title } : {}),
          ...(u.locations !== undefined ? { locations: u.locations } : {}),
        });
        const terminal = u.status !== undefined ? TERMINAL_STATUS[u.status] : undefined;
        if (terminal) out.push(result(u.toolCallId, u.rawOutput ?? u.content ?? null, terminal));
        return out;
      }
      case 'tool_call_update': {
        const terminal = u.status !== undefined ? TERMINAL_STATUS[u.status] : undefined;
        if (terminal) out.push(result(u.toolCallId, u.rawOutput ?? u.content ?? null, terminal));
        else out.push(step({ kind: 'acp', sessionUpdate: u.kind, update: u.raw }));
        return out;
      }
      case 'token_usage':
        st.usageCalls++;
        turnUsage++;
        out.push({ type: 'usage', tokens: acpTokensToRecord(u.usage, { model: u.model }) });
        return out;
      case 'usage_update':
        st.context = u.context;
        out.push(step({ kind: 'context', ...u.context }));
        return out;
      case 'unknown':
        out.push(step({ kind: 'acp', sessionUpdate: u.sessionUpdate, update: u.raw }));
        return out;
      default:
        out.push(step({ kind: 'acp', sessionUpdate: u.kind, update: u.raw }));
        return out;
    }
  };

  const result = (id: string, output: unknown, status: 'success' | 'error'): HouseEventLike => {
    const name = toolNames.get(id) ?? 'unknown';
    toolNames.delete(id);
    return { type: 'tool', phase: 'result', toolName: name, toolCallId: id, output, status };
  };

  const promptResult = (res: AcpPromptResult): HouseEventLike[] => {
    const out = drain();
    st.turns++;
    st.stopReason = typeof res?.stopReason === 'string' ? res.stopReason : null;
    const usage = usageFromPromptResult(res);
    if (usage && turnUsage === 0) out.push({ type: 'usage', tokens: acpTokensToRecord(usage) });
    turnUsage = 0;
    out.push(step({ kind: 'promptResult', stopReason: st.stopReason }));
    return out;
  };

  return {
    push,
    session,
    promptResult,
    flush: drain,
    state: () => ({ ...st }),
  };
}

/** ACP tool calls name a `kind` (`read`, `edit`, ...); `other` or none falls back to the title. */
function toolName(kind: string | undefined, title: string | undefined): string {
  if (kind !== undefined && kind !== '' && kind !== 'other') return kind;
  return title ?? kind ?? 'unknown';
}

import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  acpTokensToRecord,
  contextFromUsageUpdate,
  createAcpNormalizer,
  parseSessionUpdate,
  tokenUsageOf,
  usageFromPromptResult,
  type AcpNotification,
} from '../src/adapters/acp/index.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));

/** The synthetic prompt turn's agent notifications, straight from the fixture file. */
const TURN: AcpNotification[] = (() => {
  const out: AcpNotification[] = [];
  let inPrompt = false;
  for (const raw of readFileSync(join(HERE, 'fixtures/acp/prompt-turn-synth.jsonl'), 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('# ')) continue;
    if (line.startsWith('>> ')) {
      inPrompt = (JSON.parse(line.slice(3)) as { method: string }).method === 'session/prompt';
      continue;
    }
    const msg = JSON.parse(line) as { method?: string; params?: unknown };
    if (inPrompt && typeof msg.method === 'string') out.push({ method: msg.method, params: msg.params });
  }
  return out;
})();

const updateOf = (kind: string): AcpNotification =>
  TURN.find((n) => (n.params as { update: { sessionUpdate: string } }).update.sessionUpdate === kind)!;

describe('parseSessionUpdate', () => {
  it('types each standard update and keeps the raw object', () => {
    const kinds = TURN.map((n) => parseSessionUpdate(n.params)?.kind);
    assert.deepEqual(kinds, [
      'agent_thought_chunk',
      'plan',
      'agent_message_chunk',
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
      'tool_call_update',
      'token_usage',
      'agent_message_chunk',
      'usage_update',
    ]);
    const msg = parseSessionUpdate(updateOf('agent_message_chunk').params)!;
    assert.equal(msg.sessionId, 'sess-synth-1');
    assert.equal(msg.kind === 'agent_message_chunk' && msg.text, 'Let me ');
    const tool = parseSessionUpdate(updateOf('tool_call').params)!;
    assert.ok(tool.kind === 'tool_call');
    assert.equal(tool.toolCallId, 'call-1');
    assert.equal(tool.title, 'Read README.md');
    assert.equal(tool.toolKind, 'read');
    assert.deepEqual(tool.rawInput, { path: 'README.md' });
    assert.deepEqual(tool.locations, [{ path: 'README.md' }]);
    assert.equal((tool.raw as { sessionUpdate: string }).sessionUpdate, 'tool_call');
  });

  it("an unknown update kind is 'unknown' with the raw object, never dropped", () => {
    const u = parseSessionUpdate({ sessionId: 's', update: { sessionUpdate: 'cursor_update', x: 1 } })!;
    assert.equal(u.kind, 'unknown');
    assert.equal(u.sessionUpdate, 'cursor_update');
    assert.deepEqual(u.raw, { sessionUpdate: 'cursor_update', x: 1 });
  });

  it('returns null for params with no update object', () => {
    assert.equal(parseSessionUpdate({ sessionId: 's' }), null);
    assert.equal(parseSessionUpdate(null), null);
  });
});

describe('token tap', () => {
  it('token_usage (UNSTABLE) carries one model call', () => {
    const u = parseSessionUpdate(updateOf('token_usage').params)!;
    assert.ok(u.kind === 'token_usage');
    assert.equal(u.model, 'fake-model-1');
    assert.deepEqual(u.usage, {
      totalTokens: 1350,
      inputTokens: 1200,
      outputTokens: 150,
      thoughtTokens: 40,
      cachedReadTokens: 1000,
      cachedWriteTokens: 100,
    });
  });

  it('usage_update carries context window and cumulative cost', () => {
    const u = parseSessionUpdate(updateOf('usage_update').params)!;
    assert.ok(u.kind === 'usage_update');
    assert.deepEqual(u.context, { used: 5200, size: 200000, cost: { amount: 0.0123, currency: 'USD' } });
    assert.deepEqual(contextFromUsageUpdate({ used: 1, size: 2 }), { used: 1, size: 2, cost: null });
    assert.equal(contextFromUsageUpdate({ used: 'x' }), null);
  });

  it('a count the agent did not send is null, never 0', () => {
    assert.deepEqual(tokenUsageOf({ totalTokens: 10 }), {
      totalTokens: 10,
      inputTokens: null,
      outputTokens: null,
      thoughtTokens: null,
      cachedReadTokens: null,
      cachedWriteTokens: null,
    });
    assert.equal(tokenUsageOf({}), null);
    assert.equal(tokenUsageOf('nope'), null);
  });

  it('reads a usage object on the prompt result when an agent sends one', () => {
    assert.deepEqual(usageFromPromptResult({ stopReason: 'end_turn', usage: { totalTokens: 3, inputTokens: 2, outputTokens: 1 } }), {
      totalTokens: 3,
      inputTokens: 2,
      outputTokens: 1,
      thoughtTokens: null,
      cachedReadTokens: null,
      cachedWriteTokens: null,
    });
    assert.equal(usageFromPromptResult({ stopReason: 'end_turn' }), null);
  });

  it('acpTokensToRecord maps ACP inclusive input to uncached input, and flags missing counts', () => {
    const rec = acpTokensToRecord(
      { totalTokens: 1350, inputTokens: 1200, outputTokens: 150, thoughtTokens: 40, cachedReadTokens: 1000, cachedWriteTokens: 100 },
      { model: 'fake-model-1' },
    );
    assert.equal(rec.inputTokens, 100, 'ACP inputTokens include cached input; the record counts uncached');
    assert.equal(rec.cacheReadTokens, 1000);
    assert.equal(rec.cacheWriteTokens, 100);
    assert.equal(rec.outputTokens, 150);
    assert.equal(rec.reasoningTokens, 40);
    assert.equal(rec.totalTokens, 1350);
    assert.equal(rec.extra.source, 'acp');
    assert.equal(rec.extra.tokensAvailable, true);
    assert.equal(rec.extra.model, 'fake-model-1');

    const bare = acpTokensToRecord({
      totalTokens: 10,
      inputTokens: null,
      outputTokens: null,
      thoughtTokens: null,
      cachedReadTokens: null,
      cachedWriteTokens: null,
    });
    assert.equal(bare.extra.tokensAvailable, false, 'no split reported: consumers render unavailable');
    assert.equal(bare.reasoningTokens, null);
  });
});

describe('createAcpNormalizer', () => {
  it('turns the synthetic turn into canonical events', () => {
    const n = createAcpNormalizer();
    const events = [
      ...TURN.flatMap((m) => n.push(m)),
      ...n.promptResult({ stopReason: 'end_turn' }),
      ...n.flush(),
    ];
    const canon = events.filter((e) => e.type !== 'step');
    assert.deepEqual(
      canon.map((e) => e.type),
      ['session', 'message', 'message', 'tool', 'tool', 'usage', 'message'],
    );
    assert.deepEqual(canon[0], { type: 'session', sessionId: 'sess-synth-1' });
    assert.deepEqual(canon[1], { type: 'message', role: 'assistant', text: 'Reading the file first.', reasoning: true });
    assert.deepEqual(canon[2], { type: 'message', role: 'assistant', text: 'Let me look.' });
    assert.deepEqual(canon[3], {
      type: 'tool',
      phase: 'start',
      toolName: 'read',
      toolCallId: 'call-1',
      input: { path: 'README.md' },
      title: 'Read README.md',
      locations: [{ path: 'README.md' }],
    });
    assert.deepEqual(canon[4], {
      type: 'tool',
      phase: 'result',
      toolName: 'read',
      toolCallId: 'call-1',
      output: { content: '# demo' },
      status: 'success',
    });
    const usage = canon[5] as { type: 'usage'; tokens: { inputTokens: number; extra: Record<string, unknown> } };
    assert.equal(usage.tokens.inputTokens, 100);
    assert.equal(usage.tokens.extra.model, 'fake-model-1');
    assert.deepEqual(canon[6], { type: 'message', role: 'assistant', text: 'It is a demo README.' });

    // usage_update is context + cumulative cost: kept as a step, never summed as usage.
    const ctx = events.find((e) => e.type === 'step' && (e.payload as { kind?: string }).kind === 'context');
    assert.ok(ctx, 'usage_update surfaces as a context step');
    const st = n.state();
    assert.equal(st.stopReason, 'end_turn');
    assert.equal(st.messageText, 'Let me look.It is a demo README.');
    assert.deepEqual(st.context, { used: 5200, size: 200000, cost: { amount: 0.0123, currency: 'USD' } });
    assert.equal(st.turns, 1);
  });

  it('every step it emits is marked countsAsTurn:false', () => {
    const n = createAcpNormalizer();
    const steps = TURN.flatMap((m) => n.push(m)).filter((e) => e.type === 'step');
    assert.ok(steps.length > 0);
    assert.ok(steps.every((e) => (e.payload as { countsAsTurn?: boolean }).countsAsTurn === false));
  });

  it('uses prompt-result usage only when no token_usage arrived (no double count)', () => {
    const withCalls = createAcpNormalizer();
    TURN.forEach((m) => withCalls.push(m));
    const a = withCalls.promptResult({ stopReason: 'end_turn', usage: { totalTokens: 9, inputTokens: 5, outputTokens: 4 } });
    assert.equal(a.filter((e) => e.type === 'usage').length, 0);

    const bare = createAcpNormalizer();
    const b = bare.promptResult({ stopReason: 'end_turn', usage: { totalTokens: 9, inputTokens: 5, outputTokens: 4 } });
    const u = b.filter((e) => e.type === 'usage');
    assert.equal(u.length, 1);
    assert.equal((u[0] as { tokens: { outputTokens: number } }).tokens.outputTokens, 4);
  });

  it('a result for a tool it never saw start is still emitted with an unknown name', () => {
    const n = createAcpNormalizer();
    const out = n.push({
      method: 'session/update',
      params: { sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'failed' } },
    });
    const tool = out.find((e) => e.type === 'tool');
    assert.deepEqual(tool, { type: 'tool', phase: 'result', toolName: 'unknown', toolCallId: 'x', output: null, status: 'error' });
  });
});

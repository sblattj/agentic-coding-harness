// Models with two price steps: a request whose whole prompt is over the limit
// pays the higher prices for all of its tokens. claude-haiku-5-5 is the first.
import "./support/no-network.mjs";
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import * as pricing from '../src/core/pricing.ts';
import data from '../src/core/pricing-data.json' with { type: 'json' };
import type { CanonicalTokenRecord } from '../src/core/types.ts';
import { parseClaudeTranscript, toCanonicalTokenRecord } from '../src/monitors/transcripts.ts';

const { createPricer } = pricing;
const HAIKU = 'claude-haiku-5-5';

type Tok = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number; costUsd?: number };
const rec = (t: Tok, single: boolean, model = HAIKU): CanonicalTokenRecord => ({
  agent: 'claude',
  model,
  inputTokens: t.input ?? 0,
  outputTokens: t.output ?? 0,
  cacheReadTokens: t.cacheRead ?? 0,
  cacheWriteTokens: t.cacheWrite ?? 0,
  ...(t.cacheWrite1h !== undefined ? { cacheWrite1hTokens: t.cacheWrite1h } : {}),
  ...(t.costUsd !== undefined ? { costUsd: t.costUsd } : {}),
  ...(single ? { requestPromptTokens: (t.input ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0) } : {}),
});
const one = (t: Tok): CanonicalTokenRecord => rec(t, true);
const total = (t: Tok): CanonicalTokenRecord => rec(t, false);
const usd = (r: CanonicalTokenRecord, opts?: { computedOnly?: boolean }): number => createPricer().price(r, opts);
const detail = (r: CanonicalTokenRecord, opts?: { computedOnly?: boolean }) => createPricer().detail?.(r, opts);
const close = (actual: number | null | undefined, expected: number, msg = ''): void =>
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 1e-9, `${msg} expected ${expected}, got ${actual}`);

/** One Claude Code transcript with an assistant line per request. */
async function transcript(usages: Array<Record<string, unknown>>) {
  const dir = mkdtempSync(join(tmpdir(), 'ach-two-step-'));
  try {
    const file = join(dir, 's.jsonl');
    writeFileSync(
      file,
      usages
        .map((usage, i) => JSON.stringify({ type: 'assistant', sessionId: 's', requestId: `r${i}`, timestamp: '2026-12-21T00:00:00Z', message: { id: `m${i}`, model: HAIKU, usage } }))
        .join('\n') + '\n',
    );
    return (await parseClaudeTranscript(file)).map(toCanonicalTokenRecord);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('claude-haiku-5-5: price step of one request', () => {
  it('a prompt of exactly 100,000 tokens pays the lower prices', () => {
    close(usd(one({ input: 100_000, output: 1_000 })), 0.01 + 0.0005);
  });

  it('a prompt of 100,001 tokens pays the higher prices for every token', () => {
    close(usd(one({ input: 100_001, output: 1_000 })), (100_001 * 0.5 + 1_000 * 2.5) / 1e6);
  });

  it('cache tokens alone take the prompt over the limit', () => {
    close(usd(one({ input: 10, cacheRead: 99_990 })), (10 * 0.1 + 99_990 * 0.01) / 1e6, 'at the limit');
    close(usd(one({ input: 10, cacheRead: 99_991 })), (10 * 0.5 + 99_991 * 0.05) / 1e6, 'reads');
    close(usd(one({ input: 10, cacheWrite: 99_991 })), (10 * 0.5 + 99_991 * 0.625) / 1e6, 'writes');
  });

  it('output is priced by the prompt step and never counts toward the limit', () => {
    close(usd(one({ input: 1_000, output: 128_000 })), (1_000 * 0.1 + 128_000 * 0.5) / 1e6);
    close(usd(one({ input: 150_000, output: 100 })), (150_000 * 0.5 + 100 * 2.5) / 1e6);
  });

  it('1-hour cache writes use the 1-hour price of their step', () => {
    close(usd(one({ cacheWrite: 100_000, cacheWrite1h: 40_000 })), (60_000 * 0.125 + 40_000 * 0.2) / 1e6, 'lower');
    close(usd(one({ cacheWrite: 200_000, cacheWrite1h: 40_000 })), (160_000 * 0.625 + 40_000 * 1) / 1e6, 'higher');
  });

  it('several requests in one run are each priced on their own step', async () => {
    const recs = await transcript([
      { input_tokens: 100_000, output_tokens: 10 },
      { input_tokens: 1, cache_read_input_tokens: 100_000, output_tokens: 10 },
      { input_tokens: 5, cache_read_input_tokens: 60_000, output_tokens: 10 },
    ]);
    const p = createPricer();
    close(recs.reduce((a, r) => a + p.price(r), 0), (100_000 * 0.1 + 10 * 0.5 + (1 * 0.5 + 100_000 * 0.05 + 10 * 2.5) + (5 * 0.1 + 60_000 * 0.01 + 10 * 0.5)) / 1e6);
    assert.deepEqual(recs.map((r) => p.detail?.(r).estimate), [undefined, undefined, undefined]);
  });

  it('a transcript message that holds several model calls is a total, not one request', async () => {
    const [r] = await transcript([{ input_tokens: 150_000, output_tokens: 10, iterations: [{ type: 'message' }, { type: 'message' }] }]);
    assert.ok(createPricer().detail?.(r!).estimate);
  });
});

describe('claude-haiku-5-5: usage that is only a total', () => {
  it('over the limit it is an estimate at the lower prices, and says why', () => {
    const d = detail(total({ input: 60_000, cacheRead: 90_000, output: 1_000 }));
    close(d?.costUsd, (60_000 * 0.1 + 90_000 * 0.01 + 1_000 * 0.5) / 1e6);
    assert.match(d?.estimate ?? '', /claude-haiku-5-5 costs more for prompts over 100,000 tokens.*total of several requests.*may be too low/);
    assert.equal(d?.computed, true);
  });

  it('at or under the limit it is exact: no request in it can be over', () => {
    const d = detail(total({ input: 100_000, output: 5_000 }));
    close(d?.costUsd, 0.0125);
    assert.equal(d?.estimate, undefined);
  });

  it('uses the cost the CLI stated instead of guessing', () => {
    const r = total({ input: 150_000, output: 10, costUsd: 0.0421 });
    assert.deepEqual(detail(r), { costUsd: 0.0421, reported: true, computed: false });
    // Pure token math cannot use it: still an estimate.
    assert.ok(detail(r, { computedOnly: true })?.estimate);
    // A stated 0 (subscription login) is not a price.
    assert.ok(detail(total({ input: 150_000, costUsd: 0 }))?.estimate);
  });

  it('a multi-model run marks only the slices whose step is unknown', () => {
    const models = [
      { model: HAIKU, input: 150_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      { model: 'claude-opus-5-6', input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
    ];
    const r: CanonicalTokenRecord = { ...total({ input: 1_150_000 }), extra: { raw: { models } } };
    const d = detail(r);
    close(d?.costUsd, 0.015 + 4);
    assert.ok(d?.estimate);
    const split = createPricer().priceByModel?.(r) ?? [];
    assert.deepEqual(split.map((m) => m.estimated), [true, undefined]);
    // Stated slice costs come first, as for every model.
    const stated: CanonicalTokenRecord = { ...r, extra: { raw: { models: models.map((m) => ({ ...m, costUsd: 1 })) } } };
    assert.deepEqual(detail(stated), { costUsd: 2, reported: true, computed: false });
  });
});

describe('price table: the second step belongs to the entry', () => {
  const entry = (k: number, extra: Record<string, unknown> = {}) => ({
    price_step_prompt_tokens: k * 1000,
    input_cost_per_token: 1e-6,
    output_cost_per_token: 2e-6,
    cache_read_input_token_cost: 1e-7,
    cache_creation_input_token_cost: 1.25e-6,
    [`input_cost_per_token_above_${k}k_tokens`]: 3e-6,
    [`output_cost_per_token_above_${k}k_tokens`]: 6e-6,
    [`cache_read_input_token_cost_above_${k}k_tokens`]: 3e-7,
    [`cache_creation_input_token_cost_above_${k}k_tokens`]: 3.75e-6,
    ...extra,
  });

  it('any limit works, not only 100k', () => {
    for (const k of [200, 272]) {
      const p = createPricer(undefined, { bundled: { 'x-y-1': entry(k) } });
      assert.equal(p.stepLimit?.('x-y-1'), k * 1000);
      close(p.price(rec({ input: k * 1000 }, true, 'x-y-1')), k / 1000);
      close(p.price(rec({ input: k * 1000 + 1 }, true, 'x-y-1')), ((k * 1000 + 1) * 3) / 1e6);
    }
  });

  it('a step with a missing price is refused, never read as free', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ach-two-step-'));
    try {
      const file = join(dir, 'map.json');
      writeFileSync(file, JSON.stringify({ 'x-y-1': entry(200, { output_cost_per_token_above_200k_tokens: undefined }) }));
      const p = createPricer(file);
      assert.match(p.drainWarnings().join('\n'), /"x-y-1".*output_cost_per_token_above_200k_tokens/);
      assert.ok(Number.isNaN(p.price(rec({ input: 1 }, true, 'x-y-1'))));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('haiku 5.5: the embedded table and the bundled data agree, and the page is linked', () => {
    const embedded = createPricer(undefined, { bundled: {} });
    for (const t of [{ input: 90_000, output: 7 }, { input: 5, cacheRead: 150_000, cacheWrite: 9_000, cacheWrite1h: 4_000, output: 7 }]) {
      close(embedded.price(one(t)), usd(one(t)));
    }
    const e = (data as unknown as Record<string, Record<string, unknown>>)[HAIKU];
    assert.match(String(e?.source), /platform\.claude\.com\/docs\/en\/about-claude\/pricing/);
    assert.equal(e?.max_input_tokens, 1_000_000);
  });
});

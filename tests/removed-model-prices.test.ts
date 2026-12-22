// Old models whose price was taken out of the table (`price_removed`). A run on
// one shows no price: never 0, never the price of a model with a similar name.
import "./support/no-network.mjs";
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { lookupContextWindow } from '../src/core/context-meter.ts';
import data from '../src/core/pricing-data.json' with { type: 'json' };
import { createPricer } from '../src/core/pricing.ts';
import type { CanonicalTokenRecord } from '../src/core/types.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** ach through whichever runtime runs this file: some CI jobs have no Bun on PATH. */
const ACH = [...(process.versions.bun ? [] : ['--import', 'tsx']), join(ROOT, 'src/cli/ach.ts')];
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ach-removed-'));
  dirs.push(d);
  return d;
};
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const rec = (model: string, over: Partial<CanonicalTokenRecord> = {}): CanonicalTokenRecord => ({
  agent: 'claude', model, inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, ...over,
});
const table = data as unknown as Record<string, Record<string, unknown>>;
const removed = Object.keys(table).filter((k) => table[k] !== null && typeof table[k] === 'object' && 'price_removed' in table[k]!);

/** Names an old run can carry: provider prefix, date, channel, context tag, and a variant never in the table. */
const SPELLINGS = [
  'anthropic/claude-sonnet-4-20250514', 'anthropic/claude-sonnet-4-5-20250929', 'claude-sonnet-4-5[1m]', 'claude-sonnet-4-5-latest',
  'openai/gpt-5.5', 'gpt-5.5-2026-04-23', 'gpt-5.5-codex', 'gpt-5.4-latest', 'google/gemini-3-pro-preview', 'gemini-3-pro-preview-20251118',
  // `@date` (Vertex), `:tag` (OpenRouter) and Bedrock spellings.
  'claude-sonnet-4-5@20250929', 'vertex_ai/claude-sonnet-4-5@20250929', 'claude-sonnet-4@20250514', 'claude-sonnet-4-5@20250929[1m]',
  'anthropic/claude-sonnet-4-5:thinking', 'gemini-3-pro-preview:beta', 'gpt-5.5@2026-04-23', 'gpt-5.5-pro:online',
  'anthropic.claude-sonnet-4-5-20250929-v1:0', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'bedrock/us.anthropic.claude-sonnet-4-20250514-v1:0',
];

describe('models whose price was removed', () => {
  it('there are some, and none keeps a price field', () => {
    assert.equal(removed.length, 18);
    for (const m of removed) assert.deepEqual(Object.keys(table[m]!).filter((k) => /cost/.test(k)), [], m);
  });

  it('have no price under any spelling, and the warning says why', () => {
    for (const m of [...removed, ...SPELLINGS]) {
      const p = createPricer();
      assert.ok(Number.isNaN(p.price(rec(m))), `${m} got a price`);
      assert.equal(p.sourceOf!(m), null, m);
      const w = p.drainWarnings();
      assert.equal(w.length, 1, w.join('\n'));
      assert.match(w[0]!, /is an old model that was taken out of the price table/);
    }
  });

  it('a slice of a multi-model run has no price either', () => {
    const cost = createPricer().priceByModel!(rec('claude-sonnet-4-5', { extra: { raw: { models: [
      { model: 'claude-sonnet-4-5', input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
      { model: 'claude-haiku-4-5', input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
    ] } } }));
    assert.equal(cost.find((c) => c.model === 'claude-sonnet-4-5')?.costUsd, null);
    assert.ok((cost.find((c) => c.model === 'claude-haiku-4-5')?.costUsd ?? 0) > 0);
  });

  it('other ways to write the version are the same removed model', () => {
    for (const m of ['anthropic/claude-sonnet-4.5', 'github-copilot/claude-sonnet-4.5', 'claude-4.5-sonnet', 'claude-4.5-sonnet-thinking', 'claude-sonnet-4-5 (high)', 'gpt-5-5', 'gpt-5-4-pro']) {
      const p = createPricer();
      assert.ok(Number.isNaN(p.price(rec(m))), m);
      assert.equal(p.zeroIsNotStated!(m), true, m);
    }
    for (const m of ['gpt-5-2025-08-07', 'gpt-5-1', 'gpt-5-4-mini', 'claude-sonnet-4-6 (high)']) {
      const p = createPricer();
      assert.ok(p.price(rec(m)) > 0, m);
      assert.equal(p.zeroIsNotStated!(m), false, m);
    }
  });

  it('models with a longer or other name keep their own price', () => {
    for (const m of ['claude-sonnet-4-6', 'claude-sonnet-4', 'gpt-5.4-mini', 'gpt-5.4-mini-2026-03-17', 'gpt-5', 'gemini-2.5-pro', 'gemini-3-flash']) {
      assert.ok(createPricer().price(rec(m)) > 0, m);
    }
  });

  it('a local cost map can still price it, and the context window is still known', () => {
    const f = join(tmp(), 'map.json');
    writeFileSync(f, JSON.stringify({ 'claude-sonnet-4-5': { input: 3, output: 15, cache_read: 0.3, cache_creation: 3.75 } }));
    const p = createPricer(f);
    for (const m of ['claude-sonnet-4-5', 'anthropic/claude-sonnet-4-5-20250929']) {
      assert.ok(Math.abs(p.price(rec(m)) - 0.0105) < 1e-12, m);
      assert.equal(p.sourceOf!(m), 'cost-map');
    }
    assert.equal(lookupContextWindow('claude-sonnet-4-5'), 200_000);
  });

  it('a recorded old run shows n/a in ach stats, not $0, unless the CLI stated a cost', () => {
    const state = tmp();
    const stated = tmp();
    mkdirSync(join(stated, 'raw', 'claude'), { recursive: true });
    writeFileSync(join(stated, 'raw', 'claude', 's.jsonl'), JSON.stringify({ ts: '2026-01-15T10:00:00.000Z', reasoningTokens: 0, sessionId: 's', ...rec('claude-sonnet-4-5-20250929', { costUsd: 0.42 }) }) + '\n');
    mkdirSync(join(state, 'raw', 'claude'), { recursive: true });
    writeFileSync(join(state, 'raw', 'claude', 's.jsonl'), JSON.stringify({ ts: '2026-01-15T10:00:00.000Z', reasoningTokens: 0, sessionId: 's', ...rec('claude-sonnet-4-5-20250929') }) + '\n');
    const run = (dir: string, ...args: string[]) => spawnSync(process.execPath, [...ACH, ...args], { encoding: 'utf8', env: { ...process.env, AGENTIC_CODING_HARNESS_STATE_DIR: dir, HOME: tmp() } }).stdout;
    const ach = (...args: string[]) => run(state, ...args);
    const j = JSON.parse(ach('stats', '--json', '--state-only')) as { total: { costUsd: number | null; inputTokens: number; unpricedRecords: number }; byModel: Record<string, { costUsd: number | null }> };
    assert.equal(j.total.unpricedRecords, 1);
    assert.equal(j.total.inputTokens, 1_000);
    assert.deepEqual(Object.values(j.byModel).map((b) => b.costUsd), [null]);
    assert.match(ach('stats', '--state-only'), /^totals .* cost=n\/a .* unpriced=1/m);
    assert.doesNotMatch(ach('stats', '--state-only'), /cost=\$/);
    assert.match(run(stated, 'stats', '--state-only'), /^totals .* cost=\$0\.4200 /m, 'a cost the CLI stated is still used');
  });
});

describe('newer two-step models (OpenAI, limit 272,000)', () => {
  // Per 1M: input, output, cache read, cache write; then the same over the limit.
  // https://developers.openai.com/api/docs/pricing (read 2026-12-21).
  const PAGE: Record<string, [number[], number[]]> = {
    'gpt-5.6': [[5, 30, 0.5, 6.25], [10, 45, 1, 12.5]],
    'gpt-5.6-sol': [[5, 30, 0.5, 6.25], [10, 45, 1, 12.5]],
    'gpt-5.6-terra': [[2, 12, 0.2, 2.5], [4, 18, 0.4, 5]],
    'gpt-5.6-luna': [[0.2, 1.2, 0.02, 0.25], [0.4, 1.8, 0.04, 0.5]],
    'gpt-6-astra': [[10, 50, 1, 12.5], [20, 75, 2, 25]],
  };
  for (const [model, steps] of Object.entries(PAGE)) {
    it(`${model}: 272,000 tokens pay the lower step, 272,001 the higher one`, () => {
      for (const [i, prompt] of [272_000, 272_001].entries()) {
        const [input, output, read, write] = steps[i]!;
        const r = rec(model, { agent: 'codex', inputTokens: prompt - 3_000, outputTokens: 700, cacheReadTokens: 2_000, cacheWriteTokens: 1_000, requestPromptTokens: prompt });
        const want = ((prompt - 3_000) * input! + 700 * output! + 2_000 * read! + 1_000 * write!) / 1e6;
        const got = createPricer().price(r);
        assert.ok(Math.abs(got - want) < 1e-9, `${prompt}: expected ${want}, got ${got}`);
      }
    });
  }
});

// Three pricing rules for models with two price steps or a removed price:
// a cost map prices every spelling of a removed model, a stated cost of 0 is
// not a price, and the deltas of one growing request add up to its price.
import "./support/no-network.mjs";
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { descriptorTapRows } from '../src/cli/custom-agents.ts';
import { aggregateDims } from '../src/cli/stats-dims.ts';
import { withPricingHints } from '../src/core/pricing-hints.ts';
import * as pricing from '../src/core/pricing.ts';
import { transcriptView } from '../src/cli/transcript-view.ts';
import { toLoadedRun } from '../src/report/model.ts';
import { deriveMetrics } from '../src/web/derive.ts';
import type { CanonicalTokenRecord } from '../src/core/types.ts';

const { createPricer, priceDetail } = pricing;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** ach through whichever runtime runs this file: some CI jobs have no Bun on PATH. */
const ACH = [...(process.versions.bun ? [] : ['--import', 'tsx']), join(ROOT, 'src/cli/ach.ts')];
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ach-stated-zero-'));
  dirs.push(d);
  return d;
};
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const TWO_STEP = 'claude-haiku-5-5';
const GONE = 'claude-sonnet-4-5';
const ONE_PRICE = 'claude-haiku-4-5';
const near = (got: number | null | undefined, want: number, what = ''): void =>
  assert.ok(typeof got === 'number' && Math.abs(got - want) < 1e-9, `${what} expected ${want}, got ${got}`);
const rec = (model: string, over: Partial<CanonicalTokenRecord> = {}): CanonicalTokenRecord => ({
  agent: 'claude', model, inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, ...over,
});
const costMap = (...models: string[]): string => {
  const f = join(tmp(), 'map.json');
  writeFileSync(f, JSON.stringify(Object.fromEntries(models.map((m) => [m, { input: 7, output: 0 }]))));
  return f;
};
/** USD for 1,000 input tokens at the cost map's 7 per 1M. */
const MAPPED = 0.007;

/** ach over one state dir (raw lines) and one home (Claude transcript lines). */
const ach = (o: { raw?: object[]; transcript?: object[] }, ...args: string[]): string => {
  const state = tmp();
  const home = tmp();
  mkdirSync(join(state, 'raw', 'claude'), { recursive: true });
  if (o.raw) writeFileSync(join(state, 'raw', 'claude', 's.jsonl'), o.raw.map((l) => JSON.stringify(l) + '\n').join(''));
  if (o.transcript) {
    mkdirSync(join(home, '.claude', 'projects', '-p'), { recursive: true });
    writeFileSync(join(home, '.claude', 'projects', '-p', 's.jsonl'), o.transcript.map((l) => JSON.stringify(l) + '\n').join(''));
  }
  const env: NodeJS.ProcessEnv = { ...process.env, AGENTIC_CODING_HARNESS_STATE_DIR: state, HOME: home, USERPROFILE: home };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.AGENTIC_CODING_HARNESS_COST_MODE;
  const r = spawnSync(process.execPath, [...ACH, ...args], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const line = (model: string, over: Partial<CanonicalTokenRecord> = {}, agoMs = 60_000) =>
  ({ ts: new Date(Date.now() - agoMs).toISOString(), sessionId: 's', reasoningTokens: 0, ...rec(model, over) });
interface Stats {
  total: { costUsd: number | null; unpricedRecords: number; estimatedRecords?: number };
  byModel: Record<string, { costUsd: number | null; estimatedRecords?: number }>;
}
const stats = (raw: object[], ...args: string[]): Stats => JSON.parse(ach({ raw }, 'stats', '--json', '--state-only', ...args)) as Stats;
interface Status { today: { costUsd: number; unpricedRecords: number; estimatedRecords?: number } }
const status = (raw: object[]): Status => JSON.parse(ach({ raw }, 'status', '--json')) as Status;

describe('a local cost map and a removed model', () => {
  it('prices every spelling of the model it names', () => {
    for (const m of ['claude-sonnet-4-5@20250929', 'vertex_ai/claude-sonnet-4-5@20250929', 'anthropic/claude-sonnet-4-5:thinking',
      'claude-sonnet-4-5-20250929-v1:0', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'anthropic.claude-sonnet-4-5']) {
      near(createPricer(costMap(GONE)).price(rec(m)), MAPPED, m);
    }
    for (const m of ['claude-sonnet-4-5@20250929', 'anthropic/claude-sonnet-4-5:thinking']) {
      const p = createPricer(costMap(GONE));
      assert.equal(p.sourceOf!(m), 'cost-map', m);
      p.price(rec(m));
      assert.deepEqual(p.drainWarnings(), [], m);
    }
  });

  it('prices dated and variant names by the family it names, with the fallback warning', () => {
    for (const m of ['gpt-5.5-2026-04-23', 'gpt-5.5-codex', 'openai/gpt-5.5-codex:online', 'gpt-5.5-pro']) {
      const p = createPricer(costMap('gpt-5.5'));
      near(p.price(rec(m)), MAPPED, m);
      assert.match(p.drainWarnings().join('\n'), /priced via family fallback "gpt-5\.5" \(provenance: estimated\)/, m);
    }
  });

  it('that names only a shorter model does not price it', () => {
    for (const m of [GONE, 'claude-sonnet-4-5-20250929', 'claude-sonnet-4-5@20250929', 'claude-sonnet-4-5:thinking', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0']) {
      const p = createPricer(costMap('claude-sonnet-4'));
      assert.ok(Number.isNaN(p.price(rec(m))), m);
      assert.equal(p.sourceOf!(m), null, m);
    }
  });
});

describe('a stated cost of 0', () => {
  const slice = (model: string, over: object = {}) => ({ model, input: 1_000, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, ...over });
  const multi = (...models: object[]) => rec('multi', { inputTokens: 2_000, outputTokens: 0, costUsd: 0, extra: { raw: { models } } });

  it('statedCostUsd: keeps every figure but a meaningless 0', () => {
    const p = createPricer();
    const stated = pricing.statedCostUsd;
    for (const m of [TWO_STEP, GONE, 'gpt-5.5-codex', 'claude-sonnet-4-5@20250929']) assert.equal(stated(p, rec(m, { costUsd: 0 })), undefined, m);
    for (const m of [ONE_PRICE, 'gpt-5.4-mini', 'gpt-5.4-mini:beta', 'some-unknown-model']) assert.equal(stated(p, rec(m, { costUsd: 0 })), 0, m);
    assert.equal(stated(p, rec(TWO_STEP, { costUsd: 0.4 })), 0.4);
    assert.equal(stated(p, rec(TWO_STEP)), undefined);
    assert.equal(stated(p, rec(TWO_STEP, { costUsd: NaN })), undefined);
    assert.equal(stated(p, rec(TWO_STEP, { costUsd: 0, inputTokens: 0, outputTokens: 0 })), 0, 'no tokens: 0 is right');
    assert.equal(stated(p, rec(TWO_STEP, { costUsd: 0, extra: { source: 'desk-host' } })), 0, 'counted on an earlier line');
    assert.equal(stated(p, rec(GONE, { costUsd: 0, extra: { vendorMetered: true } })), 0, 'metered by the vendor');
    assert.equal(stated(createPricer(costMap(GONE)), rec(GONE, { costUsd: 0 })), 0, 'the cost map gives it one price');
    assert.equal(stated({}, rec(GONE, { costUsd: 0 })), 0, 'a custom pricer');
    assert.deepEqual(p.drainWarnings(), [], 'asking records no warning');
  });

  it('in a slice of a multi-model record is priced, or leaves the record unpriced', () => {
    const p = createPricer();
    const two = multi(slice(TWO_STEP), slice(ONE_PRICE));
    near(priceDetail(p, two).costUsd, 0.0001);
    assert.deepEqual([priceDetail(p, two).reported, priceDetail(p, two).computed], [true, true]);
    assert.deepEqual(pricing.pricedSources(two, p), { reported: true, computed: true });
    near(p.priceByModel!(two)[0]!.costUsd, 0.0001);
    assert.equal(p.priceByModel!(two)[1]!.costUsd, 0);
    assert.ok(priceDetail(p, multi(slice(TWO_STEP, { input: 150_000 }), slice(ONE_PRICE))).estimate);
    const gone = multi(slice(GONE), slice(ONE_PRICE));
    assert.ok(Number.isNaN(p.price(gone)));
    assert.equal(p.priceByModel!(gone)[0]!.costUsd, null);
    assert.equal(p.price(multi(slice(GONE, { input: 0 }), slice(ONE_PRICE))), 0, 'a slice with no tokens costs 0');
    assert.equal(p.price(multi(slice(ONE_PRICE), slice('gpt-5'))), 0, 'one-price models keep the stated 0');
  });

  it('falls through descriptor hints to the hint or the bundled price', () => {
    const p = withPricingHints(createPricer(), { [GONE]: { input: 7, output: 0 }, [ONE_PRICE]: { input: 7, output: 0 } }, 'a.json');
    near(p.price(rec(GONE, { costUsd: 0 })), MAPPED);
    near(p.price(rec(TWO_STEP, { costUsd: 0 })), 0.00035);
    assert.ok(Number.isNaN(p.price(rec('gpt-5.5', { costUsd: 0 }))));
    assert.equal(p.price(rec(ONE_PRICE, { costUsd: 0 })), 0);
    assert.equal(pricing.statedCostUsd(p, rec('gpt-5.5', { costUsd: 0 })), undefined);
  });

  it('descriptor tap rows', async () => {
    const f = join(tmp(), 'log.jsonl');
    writeFileSync(f, [TWO_STEP, GONE, ONE_PRICE].map((m) => JSON.stringify({ m, i: 1_000, o: 500, c: 0 }) + '\n').join(''));
    const load = { descriptors: [{ file: 'd.json', descriptor: { name: 'x', usageTap: { type: 'jsonl', path: f, fields: { model: 'm', input: 'i', output: 'o', costUsd: 'c' } } } }], warnings: [], errors: [] } as never;
    const costs = async (costMode: 'auto' | 'display') => (await descriptorTapRows(load, createPricer(), { costMode })).rows.map((r) => r.costUsd);
    assert.deepEqual(await costs('auto'), [0.00035, undefined, 0]);
    assert.deepEqual(await costs('display'), [0, 0, 0]);
  });

  it('dash rows of a descriptor tap', async () => {
    const state = tmp();
    const f = join(state, 'log.jsonl');
    writeFileSync(f, [TWO_STEP, GONE, ONE_PRICE].map((m) => JSON.stringify({ m, s: m, i: 1_000, o: 500, c: 0 }) + '\n').join(''));
    mkdirSync(join(state, 'agents.d'));
    writeFileSync(join(state, 'agents.d', 'zz.json'), JSON.stringify({ name: 'zz', launch: { template: 'zz {prompt}', output: { format: 'text' } }, usageTap: { type: 'transcript', format: 'jsonl', path: f, fields: { model: 'm', sessionId: 's', input: 'i', output: 'o', costUsd: 'c' } } }));
    const rows = (await transcriptView(state, [])).filter((r) => r.agent === 'zz');
    const of = (m: string) => rows.find((r) => r.sessionId === m)!;
    assert.deepEqual([of(TWO_STEP).totals!.costUsd, of(TWO_STEP).totals!.costSource], [0.00035, 'computed']);
    assert.equal(of(GONE).usage!.usd.available, false);
    assert.deepEqual([of(ONE_PRICE).totals!.costUsd, of(ONE_PRICE).totals!.costSource, of(ONE_PRICE).usage!.usd.available], [0, 'reported', true]);
  });

  it('a run in ach report', () => {
    const loaded = (tokens: CanonicalTokenRecord[], totalCost: number) => {
      const r = toLoadedRun('claude', { runId: 'r', sessionId: 's', events: [], tokens, totalCost, durationMs: 1, exitStatus: 'success', warnings: [] } as never, '/t/x', 'x', null, false);
      return [r.costUsd, r.costProvenance];
    };
    const zero = (m: string) => rec(m, { costUsd: 0 });
    assert.deepEqual(loaded([zero(TWO_STEP)], 0.00035), [0.00035, 'computed']);
    assert.deepEqual(loaded([rec(ONE_PRICE, { costUsd: 0.4 }), zero(TWO_STEP)], 0.40035), [0.40035, 'computed']);
    assert.deepEqual(loaded([zero(GONE)], 0), [undefined, undefined], 'written by an older ach');
    assert.deepEqual(loaded([zero(ONE_PRICE)], 0), [0, 'reported']);
    assert.deepEqual(loaded([rec(TWO_STEP, { costUsd: 0.2 })], 0.2), [0.2, 'reported']);
  });

  it('a saved record with a null model does not throw', () => {
    assert.equal(pricing.statedCostUsd(createPricer(), { ...rec(TWO_STEP, { costUsd: 0 }), model: null } as never), 0);
  });

  it('the cost line of a run page', () => {
    const last = (m: string, costUsd: number) =>
      deriveMetrics([{ type: 'usage', agent: 'claude', sessionId: 's', timestamp: 1, usage: rec(m, { costUsd }) }] as never, createPricer()).at(-1)!.costUsd;
    assert.deepEqual([last(TWO_STEP, 0), last(GONE, 0), last(ONE_PRICE, 0), last(TWO_STEP, 0.2)], [undefined, undefined, 0, 0.2]);
  });

  it('per-model rows of ach stats', () => {
    const rows = (mode: 'auto' | 'display', ...models: object[]) => {
      const r = { ...multi(...models), ts: '2026-12-21T00:00:00.000Z', agent: 'claude', reasoningTokens: 0, costUsd: undefined };
      return Object.fromEntries(Object.entries(aggregateDims([r], { pricer: createPricer(), costMode: mode }).byModel).map(([k, b]) => [k, b.costUsd]));
    };
    const all = [slice(TWO_STEP), slice(GONE), slice(ONE_PRICE)];
    assert.deepEqual(rows('auto', ...all), { [`claude/${TWO_STEP}`]: 0.0001, [`claude/${GONE}`]: null, [`claude/${ONE_PRICE}`]: 0 });
    assert.deepEqual(rows('display', ...all), { [`claude/${TWO_STEP}`]: 0, [`claude/${GONE}`]: 0, [`claude/${ONE_PRICE}`]: 0 });
    assert.deepEqual(rows('auto', slice(GONE)), { [`claude/${GONE}`]: null }, 'a lone slice');
  });

  it('ach stats and ach status: computed for two steps, no price for a removed model', () => {
    const two = [line(TWO_STEP, { costUsd: 0 })];
    near(stats(two).total.costUsd, 0.00035);
    near(status(two).today.costUsd, 0.00035);
    const total = [line(TWO_STEP, { costUsd: 0, inputTokens: 150_000, outputTokens: 0 })];
    near(stats(total).total.costUsd, 0.015);
    assert.equal(stats(total).total.estimatedRecords, 1);
    assert.equal(status(total).today.estimatedRecords, 1);
    const gone = [line(GONE, { costUsd: 0 })];
    assert.equal(stats(gone).total.unpricedRecords, 1);
    assert.equal(stats(gone).byModel[`claude/${GONE}`]!.costUsd, null);
    assert.equal(status(gone).today.unpricedRecords, 1);
    assert.equal(stats(gone, '--cost-mode', 'display').total.costUsd, 0, 'display shows the stated figure');
  });

  it('ach stats and ach status: one-price models and desk-host lines keep it', () => {
    for (const l of [line(ONE_PRICE, { costUsd: 0 }), line(TWO_STEP, { costUsd: 0, extra: { source: 'desk-host', runId: 'r', messageId: 'm' } })]) {
      assert.equal(stats([l]).total.costUsd, 0);
      assert.deepEqual([status([l]).today.costUsd, status([l]).today.unpricedRecords], [0, 0]);
    }
  });

  it('ach stats and ach status: the total of a multi-model record equals its rows', () => {
    const l = [{ ...line(TWO_STEP), ...multi(slice(TWO_STEP), slice(ONE_PRICE)) }];
    const s = stats(l);
    near(s.total.costUsd, 0.0001);
    near(Object.values(s.byModel).reduce((n, b) => n + (b.costUsd ?? NaN), 0), 0.0001);
    near(status(l).today.costUsd, 0.0001);
  });
});

describe('requestPromptTokens', () => {
  it('that is not a length counts as absent: the cost is an estimate', () => {
    for (const bad of [NaN, Infinity, -Infinity, -1]) {
      const d = priceDetail(createPricer(), rec(TWO_STEP, { inputTokens: 150_000, outputTokens: 0, requestPromptTokens: bad }));
      near(d.costUsd, 0.015, String(bad));
      assert.ok(d.estimate, String(bad));
    }
    const d = priceDetail(createPricer(), rec(TWO_STEP, { inputTokens: 150_000, outputTokens: 0, extra: { totalPromptTokens: NaN } }));
    assert.ok(d.estimate, 'totalPromptTokens');
  });

  it('reaches the pricer in ach status --transcripts', () => {
    const transcript = [{
      type: 'assistant', sessionId: 's', requestId: 'a', timestamp: new Date(Date.now() - 60_000).toISOString(),
      message: { id: 'a', model: TWO_STEP, content: [], usage: { input_tokens: 150_000, output_tokens: 1_000 } },
    }];
    const s = JSON.parse(ach({ transcript }, 'status', '--transcripts', '--json')) as Status;
    near(s.today.costUsd, 0.0775);
    assert.equal(s.today.estimatedRecords, undefined);
  });
});

describe('a request that grows past the price limit', () => {
  const prior = (inputTokens: number, outputTokens: number, over: object = {}) => ({ inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, ...over });
  const first = { inputTokens: 60_000, outputTokens: 1_000, requestPromptTokens: 60_000 };
  const second = { inputTokens: 90_000, outputTokens: 0, requestPromptTokens: 150_000, extra: { priorRequestTokens: prior(60_000, 1_000) } };
  const price = (...parts: Partial<CanonicalTokenRecord>[]) => { const p = createPricer(); return parts.reduce((n, r) => n + p.price(rec(TWO_STEP, r)), 0); };

  it('all deltas together cost what the finished request costs', () => {
    near(price(first, second), 0.0775);
    // Already corrected by the second delta: the third adds only its own tokens.
    near(price(first, second, { inputTokens: 10_000, outputTokens: 0, requestPromptTokens: 160_000, extra: { priorRequestTokens: prior(150_000, 1_000) } }), 0.0825);
  });

  it('counts cache reads and both kinds of cache write', () => {
    const a = { inputTokens: 10_000, outputTokens: 100, cacheReadTokens: 20_000, cacheWriteTokens: 30_000, cacheWrite1hTokens: 12_000 };
    const b = { inputTokens: 5_000, outputTokens: 900, cacheReadTokens: 50_000, cacheWriteTokens: 10_000, cacheWrite1hTokens: 8_000 };
    const whole = { inputTokens: 15_000, outputTokens: 1_000, cacheReadTokens: 70_000, cacheWriteTokens: 40_000, cacheWrite1hTokens: 20_000, requestPromptTokens: 125_000 };
    near(price({ ...a, requestPromptTokens: 60_000 }, { ...b, requestPromptTokens: 125_000, extra: { priorRequestTokens: a } }), price(whole));
  });

  it('adds nothing without a known long prompt, at the limit, for one price, or for a malformed field', () => {
    const own = { inputTokens: 90_000, outputTokens: 0, requestPromptTokens: 150_000 };
    const same = (r: Partial<CanonicalTokenRecord>, priorRequestTokens: unknown, model = TWO_STEP) =>
      assert.equal(createPricer().price(rec(model, { ...r, extra: { priorRequestTokens } })), createPricer().price(rec(model, r)), JSON.stringify(priorRequestTokens));
    same({ inputTokens: 90_000 }, prior(60_000, 1_000));
    same({ ...own, requestPromptTokens: 100_000 }, prior(10_000, 1_000));
    same(own, prior(60_000, 1_000), ONE_PRICE);
    for (const bad of [null, 5, [], {}, prior(NaN, 0), prior(-1, 0), { ...prior(1_000, 0), outputTokens: '7' }, prior(1_000, 0, { cacheWrite1hTokens: -5 })]) same(own, bad);
  });

  it('ach stats and ach status read it from stored lines', () => {
    const raw = [line(TWO_STEP, first, 120_000), line(TWO_STEP, second)];
    const s = stats(raw);
    near(s.total.costUsd, 0.0775);
    assert.equal(s.total.estimatedRecords, undefined);
    near(status(raw).today.costUsd, 0.0775);
  });
});

// A model with two price steps picks its step per request, by the whole prompt.
// A message can reach us in pieces (its usage grows between reads), and a Codex
// rollout states running totals: each piece must still name its own request.
import "./support/no-network.mjs";
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { primeUsageEvent } from '../src/adapters/prime.ts';
import { houseEventToCore } from '../src/adapters/shared.ts';
import { CAPTURE_MODES } from '../src/core/capture.ts';
import { createDriver } from '../src/core/driver.ts';
import { createPricer, priceDetail } from '../src/core/pricing.ts';
import { readStateDirRecords, type StatRecord } from '../src/core/store.ts';
import type { AgentAdapter, AgentEvent, AgentHandle, CanonicalTokenRecord } from '../src/core/types.ts';
import { createHostMeter, type UsageSample } from '../src/desks/host-metering.ts';
import type { HostSpec } from '../src/desks/types.ts';
import { TranscriptTail } from '../src/interactive/transcript-tail.ts';
import { parseCodexRollout, toCanonicalTokenRecord } from '../src/monitors/transcripts.ts';

const HAIKU = 'claude-haiku-5-5'; // limit 100,000: 0.10 in / 0.50 out, then 0.50 / 2.50
const SOL = 'gpt-5.6-sol'; // limit 272,000: 5 in / 30 out, then 10 / 45
const ONE_PRICE = 'claude-haiku-4-5';
const UPPER = (150_000 * 0.5 + 1_000 * 2.5) / 1e6;
const SID = '11111111-2222-3333-4444-555555555555';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ACH = [...(process.versions.bun ? [] : ['--import', 'tsx']), join(ROOT, 'src/cli/ach.ts')];

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ach-growing-'));
  dirs.push(d);
  return d;
};
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const near = (a: number | undefined, b: number): void => assert.ok(typeof a === 'number' && Math.abs(a - b) < 1e-9, `expected ${b}, got ${a}`);
const priorOf = (r: { extra?: Record<string, unknown> }): unknown => r.extra?.priorRequestTokens;
const details = (recs: CanonicalTokenRecord[]) => {
  const p = createPricer();
  return recs.map((r) => priceDetail(p, r, { computedOnly: true }));
};
const cost = (recs: CanonicalTokenRecord[]): number => details(recs).reduce((n, d) => n + d.costUsd, 0);
const estimates = (recs: CanonicalTokenRecord[]): boolean[] => details(recs).map((d) => d.estimate !== undefined);
const ach = (env: Record<string, string>, ...args: string[]): string => {
  const r = spawnSync(process.execPath, [...ACH, ...args], { encoding: 'utf8', input: '', env: { ...process.env, HOME: tmp(), ...env } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

/** The usage events of a live tail that polls after each version of one message. */
async function tailOf(versions: Array<Record<string, unknown>>, perRequest = true): Promise<CanonicalTokenRecord[]> {
  const root = tmp();
  mkdirSync(join(root, '-p'), { recursive: true });
  const file = join(root, '-p', `${SID}.jsonl`);
  writeFileSync(file, '');
  const got: CanonicalTokenRecord[] = [];
  const tail = new TranscriptTail({ sessionId: SID, root, perRequest: () => perRequest, onEvent: (e) => { if (e.type === 'usage') got.push(e.usage as CanonicalTokenRecord); } });
  for (const usage of versions) {
    appendFileSync(file, JSON.stringify({ type: 'assistant', sessionId: SID, requestId: 'r', timestamp: '2026-12-21T00:00:00Z', message: { id: 'm', model: HAIKU, content: [], usage } }) + '\n');
    await tail.poll();
  }
  await tail.flush();
  return got;
}
const several = (...prompts: number[]) => ({ iterations: prompts.map((n) => ({ type: 'message', input_tokens: n, output_tokens: 1 })) });

describe('live tail: a message that grows over the limit', () => {
  it('names the tokens already sent for the same message', async () => {
    const got = await tailOf([
      { input_tokens: 60_000, output_tokens: 1 },
      { input_tokens: 150_000, output_tokens: 1 },
      { input_tokens: 150_000, output_tokens: 1_000 },
    ]);
    assert.deepEqual(got.map((u) => [u.requestPromptTokens, priorOf(u)]), [
      [60_000, undefined],
      [150_000, { inputTokens: 60_000, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }],
      [150_000, { inputTokens: 150_000, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }],
    ]);
    near(cost(got), UPPER);
    assert.deepEqual(estimates(got), [false, false, false]);
  });
  it('names every token class, the 1-hour cache writes too', async () => {
    const got = await tailOf([
      { input_tokens: 10, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 9_000, cache_creation: { ephemeral_1h_input_tokens: 4_000 }, output_tokens: 7 },
      { input_tokens: 10, cache_read_input_tokens: 120_000, cache_creation_input_tokens: 9_000, cache_creation: { ephemeral_1h_input_tokens: 4_000 }, output_tokens: 9 },
    ]);
    assert.deepEqual(priorOf(got[1]!), { inputTokens: 10, outputTokens: 7, cacheReadTokens: 50_000, cacheWriteTokens: 9_000, cacheWrite1hTokens: 4_000 });
    const whole = { model: HAIKU, inputTokens: 10, outputTokens: 9, cacheReadTokens: 120_000, cacheWriteTokens: 9_000, cacheWrite1hTokens: 4_000, requestPromptTokens: 129_010 };
    near(cost(got), cost([whole]));
  });
  it('a model with one price gets no such field', async () => {
    const got = await tailOf([{ input_tokens: 60_000, output_tokens: 1 }, { input_tokens: 150_000, output_tokens: 1 }], false);
    assert.deepEqual(got.map((u) => [u.requestPromptTokens, u.extra]), [[undefined, { source: 'transcript' }], [undefined, { source: 'transcript' }]]);
  });
  it('a message that turns into several requests gets none, and is an estimate over the limit', async () => {
    const grown = await tailOf([{ input_tokens: 60_000, output_tokens: 1 }, { input_tokens: 150_000, output_tokens: 1_000, ...several(75_000, 75_000) }]);
    assert.deepEqual(grown.map((u) => [u.requestPromptTokens, u.extra?.totalPromptTokens, priorOf(u)]), [[60_000, undefined, undefined], [undefined, 150_000, undefined]]);
    near(cost(grown), (150_000 * 0.1 + 1_000 * 0.5) / 1e6);
    assert.deepEqual(estimates(grown), [false, true]);
    // The first piece looked like one long request, so its tokens keep the upper price.
    const long = await tailOf([{ input_tokens: 150_000, output_tokens: 1 }, { input_tokens: 150_000, output_tokens: 1_000, ...several(75_000, 75_000) }]);
    assert.equal(priorOf(long[1]!), undefined);
    near(cost(long), (150_000 * 0.5 + 1 * 2.5 + 999 * 0.5) / 1e6);
    assert.deepEqual(estimates(long), [false, true]);
  });
});

const spec = (stateDir: string, model: string): HostSpec => ({
  stack: 'default', stateDir, name: 'T', kind: 'desk', role: 'triage', roleFiles: [], agent: 'opencode', engine: 'opencode',
  model, mcps: [], port: 4801, cwd: '/w', runId: 'run-1',
}) as unknown as HostSpec;

/** A desk host fed these samples of message m1: its raw lines, the records the store reads back, its own total. */
async function desk(samples: Array<Partial<UsageSample>>, model = HAIKU) {
  const state = tmp();
  const m = createHostMeter(spec(state, model));
  m.begin({ pid: 1 });
  for (const s of samples) m.usage({ model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, messageId: 'm1', at: Date.now(), ...s });
  m.finish('success');
  const text = readFileSync(join(state, 'raw', 'opencode', 'run-1.jsonl'), 'utf8');
  const recs: StatRecord[] = await readStateDirRecords(state);
  /** What `ach stats` adds up: the reported cost of a line, else our own price. */
  const statsCost = recs.reduce((n, r) => n + (r.reportedCostUsd ?? cost([r])), 0);
  return { state, lines: text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>), recs, statsCost, total: m.totals().costUsd };
}

describe('desk host token lines', () => {
  const SMALL = { inputTokens: 60_000, outputTokens: 1 };
  const BIG = { inputTokens: 150_000, outputTokens: 1_000 };

  it('one long request is read back from the raw file at the upper price, exact', async () => {
    const d = await desk([BIG]);
    assert.equal(d.recs[0]!.requestPromptTokens, 150_000);
    assert.equal(priorOf(d.recs[0]!), undefined);
    near(d.statsCost, UPPER);
    assert.deepEqual(estimates(d.recs), [false]);
  });
  it('a message that grows over the limit names its earlier tokens, and stats agrees with the host', async () => {
    const d = await desk([SMALL, BIG]);
    assert.deepEqual(d.lines.map((l) => l.extra.priorRequestTokens), [undefined, { inputTokens: 60_000, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }]);
    near(d.total ?? undefined, UPPER);
    near(d.statsCost, UPPER);
    const stats = JSON.parse(ach({ AGENTIC_CODING_HARNESS_STATE_DIR: d.state }, 'stats', '--json', '--state-only')) as { total: { costUsd: number } };
    near(stats.total.costUsd, UPPER);
    const status = JSON.parse(ach({ AGENTIC_CODING_HARNESS_STATE_DIR: d.state }, 'status', '--json')) as { today: { costUsd: number } };
    near(status.today.costUsd, UPPER);
  });
  it('a message the engine prices later adds up to the engine cost', async () => {
    for (const samples of [[SMALL, BIG, { ...BIG, costUsd: 0.09 }], [SMALL, { ...BIG, costUsd: 0.09 }]]) {
      const d = await desk(samples);
      near(d.total ?? undefined, 0.09);
      near(d.statsCost, 0.09);
      near(d.recs.reduce((n, r) => n + createPricer().price(r, { computedOnly: true }), 0), UPPER);
    }
  });
  it('a message the engine prices from the start: our own price of its lines is the whole request too', async () => {
    const d = await desk([{ ...SMALL, costUsd: 0.0065 }, { ...BIG, costUsd: 0.0775 }]);
    near(d.statsCost, 0.0775);
    const p = createPricer();
    near(d.recs.reduce((n, r) => n + p.price(r, { computedOnly: true }), 0), 0.0775);
  });
  it('a model with one price writes the same line as before', async () => {
    const d = await desk([SMALL, BIG], ONE_PRICE);
    assert.equal(createPricer().stepLimit?.(ONE_PRICE), undefined);
    assert.deepEqual(d.lines.map((l) => Object.keys(l.extra)), [['source', 'runId', 'desk', 'messageId'], ['source', 'runId', 'desk', 'messageId']]);
  });
  it('a sample with no message id, or a turn recorded elsewhere, never names earlier tokens', async () => {
    const d = await desk([{ ...SMALL, messageId: undefined }, { ...BIG, messageId: undefined }]);
    assert.deepEqual(d.lines.map((l) => l.extra.priorRequestTokens), [undefined, undefined]);
  });
});

const adapterOf = (events: AgentEvent[]): AgentAdapter => ({
  name: 'stub',
  launch: async (): Promise<AgentHandle> => ({
    sessionId: 's1',
    async *attach(): AsyncIterable<AgentEvent> { yield* events; },
    abort(): void {},
    wait: async () => 'success' as const,
  }),
});

describe('through a driver run', () => {
  it('the earlier tokens reach the pricer and the stored lines in every capture mode', async () => {
    const usages = await tailOf([{ input_tokens: 60_000, output_tokens: 1 }, { input_tokens: 150_000, output_tokens: 1_000 }]);
    for (const captureMode of CAPTURE_MODES) {
      const state = tmp();
      const events = usages.map((usage) => ({ type: 'usage', agent: 'stub', sessionId: 's1', usage, timestamp: Date.now() }) as AgentEvent);
      const driver = createDriver({ adapters: { stub: adapterOf(events) }, stateDir: state, registry: { stateDir: state } });
      const result = await driver.run('stub', { prompt: 'x', captureMode });
      const want = { inputTokens: 60_000, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
      assert.deepEqual(priorOf(result.tokens[1]!), want, captureMode);
      const stored = await readStateDirRecords(state);
      assert.deepEqual(stored.map(priorOf), [undefined, want], captureMode);
      near(result.totalCost, UPPER);
      near(cost(stored), UPPER);
      const audit = JSON.parse(ach({ AGENTIC_CODING_HARNESS_STATE_DIR: state }, 'audit', '--json')) as { summary: { ok: number; drift: number } };
      assert.deepEqual([audit.summary.ok, audit.summary.drift], [1, 0], captureMode);
    }
  });
  it('a long Prime Agent request is exact at the upper price', async () => {
    const state = tmp();
    const house = primeUsageEvent({ input: 30_000, output: 1_000, cacheRead: 120_000, cacheWrite: 0, totalTokens: 151_000 }, { model: HAIKU })!;
    assert.equal(house.tokens.requestPromptTokens, 150_000);
    const core = houseEventToCore('stub', house);
    const event = { ...core, usage: { ...(core as { usage: object }).usage, model: HAIKU } } as AgentEvent;
    const result = await createDriver({ adapters: { stub: adapterOf([event]) }, stateDir: state, registry: { stateDir: state } }).run('stub', { prompt: 'x' });
    const p = createPricer();
    near(result.totalCost, p.price({ model: HAIKU, inputTokens: 30_000, outputTokens: 1_000, cacheReadTokens: 120_000, cacheWriteTokens: 0, requestPromptTokens: 150_000 }));
    assert.equal(result.costEstimate, undefined);
  });
});

type Counts = { input_tokens: number; cached_input_tokens?: number; cache_write_input_tokens?: number; output_tokens: number; reasoning_output_tokens?: number };
const at = '2026-12-21T00:00:00.000Z';
const sessionMeta = (extra: Record<string, unknown> = {}) => ({ type: 'session_meta', timestamp: at, payload: { id: SID, timestamp: at, cwd: '/w', ...extra } });
const turn = (model: string) => ({ type: 'turn_context', timestamp: at, payload: { turn_id: 't1', model } });
const count = (total: Counts, last?: Counts) => ({ type: 'event_msg', timestamp: at, payload: { type: 'token_count', info: { total_token_usage: total, ...(last ? { last_token_usage: last } : {}) } } });
const usageRecord = (total: Counts, usage?: Counts) => ({ type: 'token_usage_record', timestamp: at, payload: { thread_id: SID, turn_id: 't1', thread_token_usage: { thread_id: SID, ...total }, ...(usage ? { usage } : {}) } });
const c = (input: number, output: number, cached = 0, reasoning = 0): Counts => ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: reasoning });

const rolloutText = (lines: unknown[]): string => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
async function codex(lines: unknown[]) {
  const path = join(tmp(), `rollout-${SID}.jsonl`);
  writeFileSync(path, rolloutText(lines));
  return parseCodexRollout(path);
}
const prompts = (rs: Awaited<ReturnType<typeof codex>>) => rs.map((r) => r.requestPromptTokens);

describe('Codex rollouts: which records are one request', () => {
  it('a record equal to its last call is one request, exact at the upper price', async () => {
    const recs = await codex([sessionMeta(), turn(SOL), count(c(300_000, 1_000, 100_000, 50), c(300_000, 1_000, 100_000, 50)), count(c(310_000, 1_010, 104_000, 50), c(10_000, 10, 4_000))]);
    assert.deepEqual(prompts(recs), [300_000, 10_000]);
    const one = recs.slice(0, 1).map(toCanonicalTokenRecord);
    assert.deepEqual(estimates(one), [false]);
    near(cost(one), (200_000 * 10 + 100_000 * 1 + 1_000 * 45) / 1e6);
  });
  it('cache writes are inside input_tokens, so they do not lengthen the prompt', async () => {
    const edge: Counts = { ...c(272_000, 10, 100_000), cache_write_input_tokens: 50_000 };
    const recs = await codex([sessionMeta(), turn(SOL), count(edge, edge)]);
    assert.deepEqual(prompts(recs), [272_000]);
  });
  it('a record that differs from its last call in any class, or has none, stays a total', async () => {
    const total: Counts = { ...c(300_000, 1_000, 100_000, 50), cache_write_input_tokens: 5 };
    for (const last of [
      undefined,
      { ...total, input_tokens: 299_999 },
      { ...total, cached_input_tokens: 99_999 },
      { ...total, cache_write_input_tokens: 4 },
      { ...total, output_tokens: 999 },
      { ...total, reasoning_output_tokens: 49 },
    ]) {
      const recs = await codex([sessionMeta(), turn(SOL), count(total, last)]);
      assert.deepEqual(prompts(recs), [undefined], JSON.stringify(last));
      assert.deepEqual(estimates(recs.map(toCanonicalTokenRecord)), [true]);
    }
  });
  it('a last call stated only on the repeated total counts too', async () => {
    const big = c(300_000, 1_000);
    assert.deepEqual(prompts(await codex([sessionMeta(), turn(SOL), usageRecord(big), count(big, big)])), [300_000]);
    assert.deepEqual(prompts(await codex([sessionMeta(), turn(SOL), usageRecord(big), count(big, c(10_000, 5))])), [undefined]);
    // The first last call wins; a later repeat never turns a total into one request.
    assert.deepEqual(prompts(await codex([sessionMeta(), turn(SOL), count(big, c(10_000, 5)), count(big, big)])), [undefined]);
  });
  it('a fork counts its own call only; without the replayed totals the first record stays a total', async () => {
    const fork = sessionMeta({ forked_from_id: 'parent', subagent_history_start_ordinal: 1 });
    const own = [turn(SOL), count(c(700_000, 2_000), c(300_000, 1_000))];
    const replayed = await codex([fork, count(c(400_000, 1_000), c(5, 5)), ...own]);
    assert.deepEqual(replayed.map((r) => [r.input, r.output, r.requestPromptTokens]), [[300_000, 1_000, 300_000]]);
    const bare = await codex([sessionMeta({ forked_from_id: 'parent', subagent_history_start_ordinal: 0 }), ...own]);
    assert.deepEqual(bare.map((r) => [r.input, r.requestPromptTokens]), [[700_000, undefined]]);
  });
  it('ach stats prices each request of a session alone', () => {
    const home = tmp();
    const now = new Date().toISOString();
    mkdirSync(join(home, '.codex', 'sessions'), { recursive: true });
    const lines = [sessionMeta(), turn(SOL), count(c(300_000, 1_000), c(300_000, 1_000)), count(c(500_000, 2_000), c(200_000, 1_000))].map((l) => ({ ...l, timestamp: now }));
    writeFileSync(join(home, '.codex', 'sessions', 'rollout-a.jsonl'), rolloutText(lines));
    const out = JSON.parse(ach({ HOME: home, CODEX_HOME: join(home, '.codex'), AGENTIC_CODING_HARNESS_STATE_DIR: tmp() }, 'stats', '--json', '--agent', 'codex')) as { total: { costUsd: number; provenance: { costUsd: string } } };
    near(out.total.costUsd, (300_000 * 10 + 1_000 * 45 + 200_000 * 5 + 1_000 * 30) / 1e6);
    assert.equal(out.total.provenance.costUsd, 'computed', 'not an estimate');
  });
});

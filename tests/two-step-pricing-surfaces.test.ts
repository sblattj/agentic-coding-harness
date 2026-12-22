// A cost whose price step is not known (a run total over a two-step model's
// limit) is only an estimate. Every place that shows it says so.
import "./support/no-network.mjs";
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';

import { frame, renderTitle, sparkCostLine, titleStats } from '../src/cli/dash.ts';
import { formatLaneStatus } from '../src/cli/desk.ts';
import { statsCsv } from '../src/cli/export.ts';
import { buildRunMetrics } from '../src/cli/run-sandbox.ts';
import { formatRepeatGroupLine, repeatGroupRollup } from '../src/cli/trials.ts';
import { describeAlert } from '../src/core/budget-alerts.ts';
import { createDriver } from '../src/core/driver.ts';
import { modelChipsText } from '../src/core/model-chips.ts';
import { formatRunNotice } from '../src/core/notify.ts';
import { createPricer } from '../src/core/pricing.ts';
import { listRunRecords, readRunRecord, type RunRecord } from '../src/core/registry.ts';
import { RunResultSchema, type AgentAdapter, type AgentEvent, type AgentHandle, type CanonicalTokenRecord, type RunResult } from '../src/core/types.ts';
import { createHostMeter } from '../src/desks/host-metering.ts';
import type { HostSpec, RosterRow } from '../src/desks/types.ts';
import { TranscriptTail } from '../src/interactive/transcript-tail.ts';
import { renderReport } from '../src/report/html.ts';
import { computeLeaderboard, recordFromLoadedRun } from '../src/report/leaderboard.ts';
import { loadedRunFromRecord, toLoadedRun } from '../src/report/model.ts';
import { computeCompareRows } from '../src/web/compare.ts';
import { computeGlobalStats } from '../src/web/stats.ts';

const HAIKU = 'claude-haiku-5-5';
const WHY = /claude-haiku-5-5 costs more for prompts over 100,000 tokens/;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** ach through whichever runtime runs this file: some CI jobs have no Bun on PATH. */
const ACH = [...(process.versions.bun ? [] : ['--import', 'tsx']), join(ROOT, 'src/cli/ach.ts')];
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ach-two-step-s-'));
  dirs.push(d);
  return d;
};
const prevState = process.env.AGENTIC_CODING_HARNESS_STATE_DIR;
after(() => {
  if (prevState === undefined) delete process.env.AGENTIC_CODING_HARNESS_STATE_DIR;
  else process.env.AGENTIC_CODING_HARNESS_STATE_DIR = prevState;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const adapterOf = (usages: Array<Record<string, unknown>>): AgentAdapter => ({
  name: 'stub',
  launch: async (): Promise<AgentHandle> => ({
    sessionId: 's1',
    async *attach(): AsyncIterable<AgentEvent> {
      yield { type: 'session', sessionId: 's1', timestamp: Date.now() };
      for (const usage of usages) yield { type: 'usage', usage: usage as never, sessionId: 's1', timestamp: Date.now() };
    },
    abort(): void {},
    wait: async () => 'success' as const,
  }),
});
const TOTAL = { model: HAIKU, inputTokens: 150_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
const LOW = (150_000 * 0.1 + 1_000 * 0.5) / 1e6;
const near = (a: number | null | undefined, b: number): void => assert.ok(typeof a === 'number' && Math.abs(a - b) < 1e-9, `expected ${b}, got ${a}`);

async function run(usages: Array<Record<string, unknown>>): Promise<{ result: RunResult; rec: RunRecord; state: string }> {
  const state = tmp();
  const driver = createDriver({ adapters: { stub: adapterOf(usages) }, stateDir: state, registry: { stateDir: state } });
  const result = await driver.run('stub', { prompt: 'x' });
  return { result, rec: listRunRecords(state)[0]!, state };
}

let est: Awaited<ReturnType<typeof run>>;
let exact: Awaited<ReturnType<typeof run>>;
before(async () => {
  est = await run([TOTAL]);
  exact = await run([{ ...TOTAL, requestPromptTokens: 150_000 }]);
});

describe('the run itself', () => {
  it('result and record carry the reason, and the run warns', () => {
    near(est.result.totalCost, LOW);
    assert.match(est.result.costEstimate ?? '', WHY);
    assert.match(est.rec.totals?.costEstimate ?? '', WHY);
    assert.equal(est.rec.totals?.provenance?.costUsd, 'estimated');
    assert.ok(est.result.warnings.some((w) => w.startsWith('pricing: cost is an estimate:')));
    assert.match(RunResultSchema.parse(est.result).costEstimate ?? '', WHY);
  });

  it('a request with a known prompt length is exact: no reason, no mark', () => {
    near(exact.result.totalCost, (150_000 * 0.5 + 1_000 * 2.5) / 1e6);
    assert.equal('costEstimate' in exact.result, false);
    assert.equal('costEstimate' in exact.rec.totals!, false);
    assert.equal(exact.rec.totals?.provenance?.costUsd, 'computed');
  });

  it('a later output-only piece of an over-limit request still pays the higher step', async () => {
    const r = await run([
      { ...TOTAL, outputTokens: 0, requestPromptTokens: 150_000 },
      { ...TOTAL, inputTokens: 0, outputTokens: 1_000, requestPromptTokens: 150_000 },
    ]);
    near(r.result.totalCost, (150_000 * 0.5 + 1_000 * 2.5) / 1e6);
    assert.equal(r.result.costEstimate, undefined);
  });
});

describe('text surfaces', () => {
  it('notification and model chips', () => {
    assert.match(formatRunNotice('finish', { runId: 'r', agent: 'claude', exitStatus: 'success', costUsd: 1, costEstimated: true }).body, /cost: \$1\.0000≈ \(estimate\)/);
    assert.match(formatRunNotice('finish', { runId: 'r', agent: 'claude', exitStatus: 'success', costUsd: 1 }).body, /cost: \$1\.0000(?!≈)/);
    assert.equal(modelChipsText([{ model: HAIKU, costUsd: 1, tokens: 1, estimated: true }, { model: 'a-b', costUsd: 2, tokens: 1 }]), 'haiku $1.0000≈ + a-b $2.0000');
  });

  it('dash: row, footer, trend and title', () => {
    const now = Date.now();
    const f = frame([est.rec, exact.rec], '/s', false, 220, false);
    assert.match(f, /cost \$0\.\d+≈/, f);
    assert.doesNotMatch(frame([exact.rec], '/s', false, 220, false), /cost \$0\.\d+≈/);
    assert.match(sparkCostLine([est.rec], true), /≈/);
    assert.doesNotMatch(sparkCostLine([exact.rec], true), /≈/);
    assert.match(renderTitle('{spend}', titleStats([est.rec], true, now)), /^\$\d+\.\d\d≈$/);
    assert.doesNotMatch(renderTitle('{spend}', titleStats([exact.rec], true, now)), /≈/);
  });

  it('repeat groups, metrics sidecar and stats.csv', () => {
    const g = repeatGroupRollup([{ ...est.rec, repeat: { group: 'g1', index: 0, count: 1 } } as RunRecord])[0]!;
    assert.equal(g.estimatedRuns, 1);
    assert.match(formatRepeatGroupLine(g, (n) => `$${n.toFixed(4)}`), /cost=\$0\.0155≈.*mean=\$0\.0155≈/);
    assert.match(buildRunMetrics({ agent: 'stub', result: est.result }).cost.estimate ?? '', WHY);
    assert.equal('estimate' in buildRunMetrics({ agent: 'stub', result: exact.result }).cost, false);
    const b = { records: 2, inputTokens: 1, costUsd: 1, estimatedRecords: 1 };
    const [head, row] = statsCsv({ total: b }).text.split('\r\n');
    assert.equal(head!.split(',').at(-1), 'estimatedRecords');
    assert.equal(row!.split(',').at(-1), '1');
  });

  it('lane status: marked, with the reason under the table', () => {
    const row = { name: 'A', kind: 'lane', state: 'idle', agent: 'x', port: 1, queueDepth: 0, costUsd: 1, treeCostUsd: null, costEstimate: 'because' } as unknown as RosterRow;
    const out = formatLaneStatus([row]);
    assert.match(out, /1\.\d+≈/);
    assert.match(out, /≈ estimate: because/);
    assert.doesNotMatch(formatLaneStatus([{ ...row, costEstimate: undefined } as RosterRow]), /≈/);
  });

  it('ach stats and ach status, end to end', () => {
    const ach = (state: string, ...args: string[]) =>
      spawnSync(process.execPath, [...ACH, ...args], { encoding: 'utf8', env: { ...process.env, AGENTIC_CODING_HARNESS_STATE_DIR: state, HOME: state } });
    const json = JSON.parse(ach(est.state, 'stats', '--json').stdout) as { total: { costUsd: number; estimatedRecords?: number } };
    near(json.total.costUsd, LOW);
    assert.equal(json.total.estimatedRecords, 1);
    assert.match(ach(est.state, 'stats').stdout, /≈/);
    const other = JSON.parse(ach(exact.state, 'stats', '--json').stdout) as { total: object };
    assert.equal('estimatedRecords' in other.total, false);
  });
});

describe('report, league table and web rollups', () => {
  it('report from a result and from a record', () => {
    const a = toLoadedRun('stub', est.result, '/t', 't', null, false);
    const b = loadedRunFromRecord(est.rec, '/t', 't');
    for (const r of [a, b]) {
      assert.equal(r.costProvenance, 'estimated');
      const html = renderReport({ rootDir: '/t', labels: ['t'], runs: [r] }, { version: '0' });
      assert.match(html, /title="estimate: claude-haiku-5-5 costs more[^"]*">\$0\.0155≈</);
    }
    assert.equal(loadedRunFromRecord(exact.rec, '/t', 't').costProvenance, 'computed');
    assert.ok(recordFromLoadedRun(a).totals?.costEstimate);
  });

  it('compare, stats and leaderboard count the estimated runs, only when there are some', () => {
    const e = { ...est.rec, experiment: 'x' };
    const x = { ...exact.rec, experiment: 'x' };
    assert.equal(computeCompareRows([e, x], ['experiment'])[0]!.estimatedRuns, 1);
    assert.equal('estimatedRuns' in computeCompareRows([x], ['experiment'])[0]!, false);
    assert.equal(computeGlobalStats([e, x]).estimatedRuns, 1);
    assert.equal('estimatedRuns' in computeGlobalStats([x]), false);
    assert.equal(computeLeaderboard([e, x]).rows[0]!.estimatedRuns, 1);
    assert.equal('estimatedRuns' in computeLeaderboard([x]).rows[0]!, false);
  });

  it('web pages mark the cost and give the reason', () => {
    const page = (n: string) => readFileSync(join(ROOT, 'src/web', n), 'utf8');
    const block = (html: string, n: string) => new RegExp(`/\\* ${n}:begin \\*/([\\s\\S]*?)/\\* ${n}:end \\*/`).exec(html)![1]!;
    const trio = page('trio.html');
    const ctx = createContext({});
    runInContext(block(trio, 'provenance') + block(trio, 'trio-cost'), ctx);
    const view = (ctx.costView as (r: unknown, o: unknown) => { text: string; title: string })(est.rec, { totalCostUsd: LOW });
    assert.match(view.text, /≈$/);
    assert.match(view.title, WHY);
    // A record without the stored provenance map is marked from costEstimate.
    const { provenance: _p, ...bare } = est.rec.totals!;
    assert.equal((ctx.provMark as (r: unknown, f: string) => string)({ ...est.rec, totals: bare }, 'costUsd'), '≈');
    for (const n of ['index.html', 'trio.html', 'grid.html', 'desks.html', 'compare.html']) assert.match(page(n), /costEstimate|estimatedRuns/, n);
  });
});

describe('metering', () => {
  const spec = (stateDir: string): HostSpec => ({
    stack: 'default', stateDir, name: 'T', kind: 'desk', role: 'triage', roleFiles: [], agent: 'opencode', engine: 'opencode',
    model: HAIKU, mcps: [], port: 4801, cwd: '/w', runId: 'run-1',
  }) as unknown as HostSpec;
  const s = { model: HAIKU, inputTokens: 150_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null, at: Date.now() };

  it('a desk message is one request and exact; a sample with no message id is not', () => {
    for (const [id, want] of [['m1', (150_000 * 0.5 + 1_000 * 2.5) / 1e6], [undefined, LOW]] as const) {
      const state = tmp();
      process.env.AGENTIC_CODING_HARNESS_STATE_DIR = state;
      const m = createHostMeter(spec(state));
      m.begin({ pid: 1 });
      m.usage({ ...s, ...(id !== undefined ? { messageId: id } : {}) });
      near(m.totals().costUsd, want);
      m.finish('success');
      const t = readRunRecord(state, 'run-1')?.totals;
      if (id === undefined) assert.match(t?.costEstimate ?? '', WHY);
      else assert.equal(t?.costEstimate, undefined);
    }
  });

  it('interactive tail: one usage event per request for a two-step model, streamed pieces included', async () => {
    const root = tmp();
    const sid = '11111111-2222-3333-4444-555555555555';
    mkdirSync(join(root, '-p'), { recursive: true });
    const file = join(root, '-p', `${sid}.jsonl`);
    const line = (id: string, usage: Record<string, number>) =>
      JSON.stringify({ type: 'assistant', sessionId: sid, requestId: id, timestamp: '2026-12-21T00:00:00Z', message: { id, model: HAIKU, content: [], usage } }) + '\n';
    const got: Array<Record<string, number>> = [];
    const tail = new TranscriptTail({ sessionId: sid, root, perRequest: () => true, onEvent: (e) => { if (e.type === 'usage') got.push(e.usage as never); } });
    writeFileSync(file, line('a', { input_tokens: 90_000, output_tokens: 5 }) + line('b', { input_tokens: 1, cache_read_input_tokens: 120_000, output_tokens: 1 }));
    await tail.poll();
    appendFileSync(file, line('b', { input_tokens: 1, cache_read_input_tokens: 120_000, output_tokens: 9 }));
    await tail.poll();
    await tail.flush();
    tail.stop();
    assert.deepEqual(got.map((u) => [u.requestPromptTokens, u.outputTokens]), [[90_000, 5], [120_001, 1], [120_001, 8]]);
  });
});

/** A Claude Code line for message `id`; `iterations` lists the requests behind it. */
const claudeLine = (id: string, usage: Record<string, unknown>) =>
  JSON.stringify({ type: 'assistant', sessionId: SID, requestId: id, timestamp: new Date().toISOString(), message: { id, model: HAIKU, content: [], usage } }) + '\n';
const SID = '11111111-2222-3333-4444-555555555555';

describe('a message rewritten with more iterations', () => {
  const price = async (prompt: number, split: number[]) => {
    const root = tmp();
    mkdirSync(join(root, '-p'), { recursive: true });
    const file = join(root, '-p', `${SID}.jsonl`);
    const got: CanonicalTokenRecord[] = [];
    const tail = new TranscriptTail({ sessionId: SID, root, perRequest: () => true, onEvent: (e) => { if (e.type === 'usage') got.push(e.usage as never); } });
    writeFileSync(file, claudeLine('a', { input_tokens: prompt, output_tokens: 1, iterations: [{ type: 'message', input_tokens: prompt, output_tokens: 1 }] }));
    await tail.poll();
    appendFileSync(file, claudeLine('a', { input_tokens: prompt, output_tokens: 800, iterations: split.map((n) => ({ type: 'message', input_tokens: n, output_tokens: 400 })) }));
    await tail.poll();
    await tail.flush();
    tail.stop();
    const p = createPricer();
    return {
      input: got.reduce((n, u) => n + u.inputTokens, 0),
      output: got.reduce((n, u) => n + u.outputTokens, 0),
      cost: got.reduce((n, u) => n + p.price(u), 0),
      estimates: got.map((u) => p.detail!(u).estimate !== undefined),
    };
  };
  it('is counted once', async () => {
    const r = await price(60_000, [30_000, 30_000]);
    assert.deepEqual([r.input, r.output], [60_000, 800]);
    near(r.cost, 0.006 + 0.0004);
    assert.deepEqual(r.estimates, [false, false]);
  });
  it('its later piece is an estimate when the whole message is over the limit', async () => {
    const r = await price(150_000, [75_000, 75_000]);
    assert.deepEqual([r.input, r.output], [150_000, 800]);
    assert.equal(r.estimates.at(-1), true);
  });
});

describe('budget warnings, 5-hour block, trend and watch', () => {
  const budgetRun = async (usages: Array<Record<string, unknown>>) => {
    const state = tmp();
    const driver = createDriver({ adapters: { stub: adapterOf(usages) }, stateDir: state, registry: { stateDir: state } });
    const result = await driver.run('stub', { prompt: 'x', budget: { usd: 0.012, alerts: [0.5] } } as never);
    return { result, rec: listRunRecords(state)[0]! };
  };
  it('budget alert and exceeded warning', async () => {
    const e = await budgetRun([TOTAL]);
    const alert = e.rec.alerts?.find((a) => a.metric === 'usd');
    assert.match(alert?.costEstimate ?? '', WHY);
    assert.match(describeAlert(alert!), /≈ of \$0\.0120; cost is an estimate\)/);
    assert.ok(e.result.warnings.some((w) => /exceeded \(\$0\.0155≈\)/.test(w)), e.result.warnings.join('\n'));
    const x = await budgetRun([{ ...TOTAL, requestPromptTokens: 150_000 }]);
    assert.equal('costEstimate' in x.rec.alerts![0]!, false);
    assert.doesNotMatch(describeAlert(x.rec.alerts![0]!) + x.result.warnings.join(), /≈/);
  });

  const state = (single: boolean) => {
    const dir = tmp();
    mkdirSync(join(dir, 'raw', 'claude'), { recursive: true });
    writeFileSync(join(dir, 'raw', 'claude', 's.jsonl'), JSON.stringify({ ts: new Date(Date.now() - 60_000).toISOString(), agent: 'claude', sessionId: 's', ...TOTAL, reasoningTokens: 0, ...(single ? { requestPromptTokens: 150_000 } : {}) }) + '\n');
    return dir;
  };
  const env = (dir: string) => ({ ...process.env, AGENTIC_CODING_HARNESS_STATE_DIR: dir, HOME: tmp() });
  const ach = (dir: string, ...args: string[]) => spawnSync(process.execPath, [...ACH, ...args], { encoding: 'utf8', input: '', env: env(dir) }).stdout;
  it('status, statusline and stats --spark cost', () => {
    const e = state(false);
    const x = state(true);
    assert.equal(JSON.parse(ach(e, 'status', '--json')).block.estimated, true);
    assert.equal('estimated' in JSON.parse(ach(x, 'status', '--json')).block, false);
    assert.match(ach(e, 'status'), /block .*\$0\.0155≈/);
    assert.match(ach(e, 'statusline', '--no-cache'), /block \$0\.0155≈/);
    assert.match(ach(e, 'stats', '--state-only', '--spark', 'cost', '--no-spark'), / spark\(cost,\d+d\)=.* max=\$0\.0155≈/);
    for (const args of [['status'], ['statusline', '--no-cache'], ['stats', '--state-only', '--spark', 'cost', '--no-spark']]) assert.doesNotMatch(ach(x, ...args), /\d≈/);
  });

  it('ach watch marks the change that holds the estimate, not the ones after it', async () => {
    const home = tmp();
    const dir = join(home, '.claude', 'projects', '-p');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${SID}.jsonl`);
    writeFileSync(file, claudeLine('a', { input_tokens: 150_000, output_tokens: 1, iterations: [{ type: 'message', input_tokens: 75_000 }, { type: 'message', input_tokens: 75_000 }] }));
    const child = spawn(process.execPath, [...ACH, 'watch', '--dir', home, '--since', '2026-01-01'], { env: env(tmp()) });
    let out = '';
    child.stdout.on('data', (d) => (out += String(d)));
    const lines = async (n: number) => {
      const end = Date.now() + 30_000;
      while (out.split('\n').filter((l) => l.includes(SID.slice(0, 12))).length < n && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
      return out.split('\n').filter((l) => l.includes(SID.slice(0, 12)));
    };
    try {
      assert.match((await lines(1))[0] ?? '', /≈/);
      appendFileSync(file, claudeLine('b', { input_tokens: 10, output_tokens: 1 }));
      const l = await lines(2);
      assert.equal(l.length, 2, out);
      assert.doesNotMatch(l[1]!, /≈/);
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('a local cost map can hold two steps', () => {
  const entry = {
    price_step_prompt_tokens: 200_000,
    input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, cache_read_input_token_cost: 1e-7, cache_creation_input_token_cost: 1e-6,
    input_cost_per_token_above_200k_tokens: 2e-6, output_cost_per_token_above_200k_tokens: 4e-6,
    cache_read_input_token_cost_above_200k_tokens: 2e-7, cache_creation_input_token_cost_above_200k_tokens: 2e-6,
  };
  const pricerFor = (e: object) => {
    const f = join(tmp(), 'map.json');
    writeFileSync(f, JSON.stringify({ 'my-model': e }));
    return createPricer(f);
  };
  const rec = (n: number) => ({ model: 'my-model', inputTokens: n, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requestPromptTokens: n }) as CanonicalTokenRecord;

  it('the limit comes from the entry', () => {
    const p = pricerFor(entry);
    near(p.price(rec(200_000)), 0.2);
    near(p.price(rec(200_001)), 0.400002);
    assert.equal(p.stepLimit?.('my-model'), 200_000);
  });

  it('a missing upper price drops the map with a warning that names the field', () => {
    const { output_cost_per_token_above_200k_tokens: _o, ...bad } = entry;
    const p = pricerFor(bad);
    assert.ok(p.drainWarnings().some((w) => /output_cost_per_token_above_200k_tokens/.test(w)));
    assert.ok(Number.isNaN(p.price(rec(300_000))), 'never priced at 0 or at the lower step');
  });

  it('upper prices without price_step_prompt_tokens change nothing', () => {
    const { price_step_prompt_tokens: _p, ...plain } = entry;
    near(pricerFor(plain).price(rec(300_000)), 0.3);
  });
});

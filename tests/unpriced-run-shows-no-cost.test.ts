// A run with tokens that nothing could price must not read as $0 anywhere.
// No usage yet, a real $0 and a kiro credits run keep their old output.
import "./support/no-network.mjs";
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { auditRuns, formatAuditText } from '../src/cli/audit.ts';
import { compareDelta, periodTotals } from '../src/cli/compare-periods.ts';
import { frame, renderTitle, titleStats } from '../src/cli/dash.ts';
import { aggregate } from '../src/cli/lib.ts';
import { createDriver } from '../src/core/driver.ts';
import type { EventWebhook } from '../src/core/event-webhook.ts';
import { NOTIFY_ENV } from '../src/core/notify.ts';
import { listRunRecords, type RunRecord } from '../src/core/registry.ts';
import type { AgentAdapter, AgentEvent } from '../src/core/types.ts';
import { registerInspectTools } from '../src/mcp/tools-inspect.ts';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ach-unpriced-'));
  dirs.push(d);
  return d;
};
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const tok = { inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 };
const UNPRICED = { model: 'gpt-5.5', ...tok };
const CASES: Record<string, Array<Record<string, unknown>>> = {
  'no usage yet': [],
  'a real $0': [{ model: 'my-free-model', ...tok, costUsd: 0 }],
  'kiro credits': [{ ...UNPRICED, extra: { credits: 1.5 } }],
};

async function run(usages: Array<Record<string, unknown>>) {
  const state = tmp();
  const posts: Array<{ type: string; payload: Record<string, any> }> = [];
  const notices: string[] = [];
  const webhook = {
    events: new Set(), usageIntervalMs: 5, flushMs: 10,
    wants: () => true,
    post: (_id: string, type: string, payload: Record<string, any>) => void posts.push({ type, payload }),
    flush: async () => {},
  } as unknown as EventWebhook;
  const adapter: AgentAdapter = {
    name: 'stub',
    launch: async () => ({
      sessionId: 's',
      async *attach(): AsyncIterable<AgentEvent> {
        for (const u of usages) yield { type: 'usage', agent: 'stub', usage: { agent: 'stub', ...u }, sessionId: 's', timestamp: Date.now() } as unknown as AgentEvent;
        // Stay open until a periodic usage post lands (bounded).
        for (let i = 0; i < 200 && !posts.some((p) => p.type === 'usage'); i++) await new Promise((r) => setTimeout(r, 10));
      },
      abort(): void {},
      wait: async () => 'success' as const,
    }),
  };
  const driver = createDriver({
    adapters: { stub: adapter }, stateDir: state, registry: { stateDir: state }, webhook,
    notify: { env: { [NOTIFY_ENV]: 'finish' }, platform: 'darwin', exec: (_f, args) => void notices.push(args.join(' ')) },
  });
  await driver.run('stub', { prompt: 'x' });
  return {
    state,
    notice: notices.join('\n'),
    usagePost: posts.filter((p) => p.type === 'usage').at(-1)!.payload,
    exit: posts.find((p) => p.type === 'exit')!.payload,
    rec: listRunRecords(state)[0]!,
  };
}

const footerOf = (recs: RunRecord[]): string => frame(recs, '/s', true, 200, false).split('\n').find((l) => l.includes('q quit'))!;
const spendOf = (recs: RunRecord[]): string => renderTitle('{spend}', titleStats(recs, true));

describe('run end: notification and webhook', () => {
  it('unpriced: the notification states no cost', async () => {
    const { notice } = await run([UNPRICED]);
    assert.match(notice, /status: success/);
    assert.doesNotMatch(notice, /\$0/);
  });

  it('unpriced: the usage post has costUsd null; the exit post keeps its number, flagged', async () => {
    const { usagePost, exit } = await run([UNPRICED]);
    assert.equal(usagePost.costUsd, null);
    assert.equal(exit.cost.usd, 0);
    assert.equal(exit.cost.usdAvailable, false);
  });

  it('a stated 0 on a model whose price was removed is no price', async () => {
    const { usagePost, exit, notice } = await run([{ ...UNPRICED, costUsd: 0 }]);
    assert.equal(usagePost.costUsd, null);
    assert.equal(exit.cost.usdAvailable, false);
    assert.doesNotMatch(notice, /\$0/);
  });

  for (const [name, usages] of Object.entries(CASES)) {
    it(`${name}: both keep $0`, async () => {
      const { notice, usagePost } = await run(usages);
      assert.match(notice, /cost: \$0\.0000/);
      assert.equal(usagePost.costUsd, 0);
    });
  }
});

describe('dash footer and title', () => {
  it('only unpriced runs: n/a', async () => {
    const { rec } = await run([UNPRICED]);
    assert.match(footerOf([rec]), /cost n\/a/);
    assert.equal(spendOf([rec]), 'n/a');
  });

  it('no runs, no usage and a real $0: $0 as before; kiro credits have no dollar price: n/a', async () => {
    assert.match(footerOf([]), /cost \$0\.0000/);
    assert.equal(spendOf([]), '$0.00');
    for (const [name, usages] of Object.entries(CASES)) {
      const { rec } = await run(usages);
      const credits = name === 'kiro credits';
      assert.match(footerOf([rec]), credits ? /cost n\/a \(\+1 unpriced\)/ : /cost \$0\.0000/, name);
      assert.equal(spendOf([rec]), credits ? 'n/a' : '$0.00', name);
    }
  });

  it('a desk record flagged costUnpriced: n/a, not its placeholder 0', () => {
    const desk: RunRecord = {
      runId: 'd', agent: 'claude', status: 'success', startedAt: Date.now(), updatedAt: Date.now(),
      totals: { ...tok, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, costUnpriced: true },
    };
    assert.match(footerOf([desk]), /cost n\/a/);
    assert.equal(spendOf([desk]), 'n/a');
    assert.doesNotMatch(frame([desk], '/s', true, 200, false), /\$0/);
  });

  it('a mix shows the sum of the priced runs', async () => {
    const { rec } = await run([UNPRICED]);
    const priced = (await run([{ model: 'my-model', ...tok, costUsd: 0.25 }])).rec;
    assert.match(footerOf([rec, priced]), /cost \$0\.2500/);
    assert.equal(spendOf([rec, priced]), '$0.25 (partial, +1 unpriced)');
  });
});

describe('stats --compare', () => {
  const row = (costUsd?: number) => ({ ts: null, agent: 'claude', ...tok, reasoningTokens: 0, ...(costUsd !== undefined ? { costUsd } : {}) });
  const totals = (rows: ReturnType<typeof row>[]) => periodTotals(aggregate(rows).totals, 1);

  it('an all-unpriced period has no cost and no cost deltas', () => {
    const none = totals([row()]);
    assert.equal(none.costUsd, null);
    const d = compareDelta(none, totals([row(1)]));
    assert.equal(d.costUsd, null);
    assert.equal(d.costUsdPct, null);
  });

  it('the command itself prints n/a and writes null', () => {
    const state = tmp();
    mkdirSync(join(state, 'raw', 'claude'), { recursive: true });
    writeFileSync(join(state, 'raw', 'claude', 's.jsonl'), JSON.stringify({ ts: '2026-09-02T10:00:00.000Z', agent: 'claude', sessionId: 's', reasoningTokens: 0, ...UNPRICED }) + '\n');
    const root = fileURLToPath(new URL('..', import.meta.url));
    const ach = [...(process.versions.bun ? [] : ['--import', 'tsx']), join(root, 'src/cli/ach.ts')];
    const stats = (...extra: string[]): string => spawnSync(process.execPath, [...ach, 'stats', '--state-only', '--tz', 'UTC', '--since', '2026-09-01', '--until', '2026-09-08', '--compare', 'prev', ...extra],
      { encoding: 'utf8', env: { ...process.env, AGENTIC_CODING_HARNESS_STATE_DIR: state, HOME: tmp() } }).stdout;
    assert.match(stats(), /^  cost +n\/a +\$0\.0000 +n\/a +n\/a$/m);
    const j = JSON.parse(stats('--json')).compare;
    assert.equal(j.current.totals.costUsd, null);
    assert.equal(j.delta.costUsd, null);
  });

  it('empty, true $0 and mixed periods keep their number', () => {
    assert.equal(totals([]).costUsd, 0);
    assert.equal(totals([row(0)]).costUsd, 0);
    assert.equal(totals([row(), row(2)]).costUsd, 2);
  });
});

describe('audit', () => {
  it('an unpriced run: the recorded side is n/a too', async () => {
    const { state } = await run([UNPRICED]);
    const text = formatAuditText(auditRuns({ stateDir: state }));
    assert.match(text, /costUsd: n\/a vs n\/a/);
    assert.doesNotMatch(text, /\$0\.000000/);
  });

  it('a two-step request over its limit is audited at the upper price', async () => {
    const { state } = await run([{ model: 'claude-haiku-5-5', ...tok, inputTokens: 150_000, requestPromptTokens: 150_000 }]);
    const res = auditRuns({ stateDir: state });
    const upper = (150_000 * 0.5 + 500 * 2.5) / 1e6;
    assert.ok(Math.abs((res.rows[0]!.recomputed!.costUsd ?? NaN) - upper) < 1e-9, String(res.rows[0]!.recomputed!.costUsd));
    assert.equal(res.rows[0]!.status, 'ok');
  });
});

describe('MCP harness_stats', () => {
  it('a row says how many records have no price, only when some do not', async () => {
    const state = tmp();
    const line = (agent: string, rec: Record<string, unknown>) => {
      mkdirSync(join(state, 'raw', agent), { recursive: true });
      writeFileSync(join(state, 'raw', agent, 's.jsonl'), JSON.stringify({ ts: new Date().toISOString(), agent, sessionId: agent, reasoningTokens: 0, ...rec }) + '\n');
    };
    line('claude', { ...tok, model: 'gpt-5.5' });
    line('gemini', { ...tok, model: 'gpt-5.5', costUsd: 0 });
    line('codex', { ...tok, model: 'my-model', costUsd: 0.5 });
    const tools = new Map<string, (a: Record<string, unknown>) => Promise<any>>();
    const before = process.env.AGENTIC_CODING_HARNESS_STATE_DIR;
    try {
      registerInspectTools({ registerTool: (t: any) => void tools.set(t.name, t.handler) } as never, { stateDir: state } as never);
      const out = await tools.get('harness_stats')!({});
      assert.equal(out.byAgent.claude.unpricedRecords, 1);
      assert.equal(out.byAgent.gemini.unpricedRecords, 1, 'a stated 0 is no price');
      assert.equal(out.total.unpricedRecords, 2);
      assert.equal('unpricedRecords' in out.byAgent.codex, false);
    } finally {
      if (before === undefined) delete process.env.AGENTIC_CODING_HARNESS_STATE_DIR;
      else process.env.AGENTIC_CODING_HARNESS_STATE_DIR = before;
    }
  });
});

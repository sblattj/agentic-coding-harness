// Issue #315: a claude `-p` run whose model starts background tasks (sub-agents
// with run_in_background, background Bash) runs one extra turn per task
// notification, and every turn ends with its own `result` line. Each result
// line's `modelUsage` and `total_cost_usd` are PROCESS-CUMULATIVE snapshots, so
// summing the lines counted the run once per turn (5x on the recorded run).
// Only `result.usage` (and its 1h cache-write split) is per-turn.
//
// Fixtures (scrubbed: fake session and message ids, no prompts or paths):
// - issue-315-five-results.ndjson: the #315 run's five result lines (CLI
//   2.1.330). modelUsage, total_cost_usd and each line's 1h split are the
//   values ach recorded; the rest of each per-turn usage block was not recorded.
// - background-task-results-2.1.334.ndjson: a live CLI 2.1.334 capture of a
//   run that started two background sub-agents (three result lines). That CLI
//   also emits model_usage_since_last_result, which the dedupe must reproduce.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  ClaudeCodeAdapter,
  resultUsageDelta,
  type CanonicalTokenRecord,
  type HarnessChildProcess,
  type SpawnFn,
} from '../src/adapters/claude.ts';
import { createDriver } from '../src/core/driver.ts';
import type { RunResult } from '../src/core/types.ts';

const readLines = (name: string): string[] =>
  readFileSync(new URL(`./fixtures/claude/${name}`, import.meta.url), 'utf8').trim().split('\n');
const FIVE = readLines('issue-315-five-results.ndjson');
const LIVE = readLines('background-task-results-2.1.334.ndjson');

class FakeChild extends EventEmitter implements HarnessChildProcess {
  stdout: PassThrough = new PassThrough();
  stderr: PassThrough = new PassThrough();
  pid = 424315;
  killed = false;
  kill(signal?: string): boolean {
    this.killed = true;
    if (signal === 'SIGTERM') queueMicrotask(() => this.emit('close', 143, null));
    return true;
  }
}

type Totals = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
type Run = RunResult & { totals: Totals & { byModel?: { model: string; tokens: number }[] } };

/**
 * A driver over a real ClaudeCodeAdapter whose child replays `lines` and exits
 * 0; `totals` is the persisted RunRecord's (runs/<runId>.json).
 */
async function runWithLines(lines: string[]): Promise<Run> {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'ach-claude-315-'));
  try {
    const spawnFn: SpawnFn = () => {
      const child = new FakeChild();
      setImmediate(() => {
        child.stdout.write(lines.join('\n') + '\n');
        child.stdout.end();
        child.stderr.end();
        setImmediate(() => child.emit('close', 0, null));
      });
      return child;
    };
    const adapter = new ClaudeCodeAdapter({ stateDir, spawnFn });
    const driver = createDriver({ adapters: { claude: adapter }, stateDir, registry: { stateDir } });
    const run = await driver.run('claude', { prompt: 'x' });
    const rec = JSON.parse(readFileSync(path.join(stateDir, 'runs', `${run.runId}.json`), 'utf8')) as Pick<Run, 'totals'>;
    return { ...run, totals: rec.totals };
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}

const sumTokens = (t: Totals) => t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens;
const totalsOf = (r: Run) => r.totals;
function approx(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 1e-9, `expected ${expected}, got ${actual}`);
}
const oneHourOf = (r: Run) =>
  r.events
    .filter((e) => e.type === 'usage')
    .reduce((a, e) => a + ((e as { usage?: { cacheWrite1hTokens?: number } }).usage?.cacheWrite1hTokens ?? 0), 0);
const results = (lines: string[]) => lines.map((l) => JSON.parse(l)).filter((l) => l.type === 'result');

describe('claude adapter: cumulative result lines from background-task turns (#315)', () => {
  it('fixtures really repeat the cumulative snapshot on every result line', () => {
    for (const lines of [FIVE, LIVE]) {
      const rs = results(lines);
      assert.ok(rs.length >= 3);
      for (const r of rs) {
        assert.deepEqual(r.modelUsage, rs[0].modelUsage);
        assert.equal(r.total_cost_usd, rs[0].total_cost_usd);
      }
      // ...while the per-turn usage block differs line to line.
      assert.notDeepEqual(rs[1].usage, rs[0].usage);
    }
    assert.equal(results(FIVE).length, 5);
  });

  it('the #315 run records 6,886,736 tokens (the transcript measure), not 5x', async () => {
    const run = await runWithLines(FIVE);
    const totals = totalsOf(run);
    assert.equal(sumTokens(totals), 6_886_736);
    assert.equal(totals.inputTokens, 1_762_750);
    assert.equal(totals.outputTokens, 303_498);
    assert.equal(totals.cacheReadTokens, 4_401_880);
    assert.equal(totals.cacheWriteTokens, 418_608);
    approx(run.totalCost, 11.156410800000003);
    assert.equal(run.events.filter((e) => e.type === 'usage').length, 1);
    const byModel = Object.fromEntries((totals.byModel ?? []).map((m) => [m.model, m.tokens]));
    assert.deepEqual(byModel, { 'claude-fable-5-2': 4_940_552, 'claude-haiku-5-5': 1_946_184 });
  });

  it('a single result line records the same totals (control)', async () => {
    const control = await runWithLines(FIVE.slice(0, 3));
    assert.equal(sumTokens(totalsOf(control)), 6_886_736);
  });

  it('live 2.1.334 capture: totals equal the last snapshot and match model_usage_since_last_result', async () => {
    const rs = results(LIVE);
    const last = rs[rs.length - 1].modelUsage as Record<string, Record<string, number>>;
    const want = Object.values(last).reduce(
      (a, m) => a + m.inputTokens! + m.outputTokens! + m.cacheReadInputTokens! + m.cacheCreationInputTokens!,
      0,
    );
    // The CLI's own per-line delta: everything on line 0, nothing after.
    assert.deepEqual(rs[0].model_usage_since_last_result, rs[0].modelUsage);
    for (const r of rs.slice(1)) assert.deepEqual(r.model_usage_since_last_result, {});
    const run = await runWithLines(LIVE);
    assert.equal(sumTokens(totalsOf(run)), want);
    approx(run.totalCost, rs[0].total_cost_usd);
    assert.equal(run.events.filter((e) => e.type === 'usage').length, 1);
    // 1h writes: the per-model cumulative count (49,339), which equals the sum
    // of the three per-turn splits (48,305 + 493 + 541), not line 0's 48,305.
    const perTurn1h = rs.reduce((a, r) => a + r.usage.cache_creation.ephemeral_1h_input_tokens, 0);
    assert.equal(oneHourOf(run), 49_339);
    assert.equal(oneHourOf(run), perTurn1h);
  });

  it('pre-2.1.334 CLI (no per-model 1h): only the first line\'s per-turn 1h split survives (known limit)', async () => {
    // Later lines add no tokens, so their per-turn 1h splits have nowhere to go.
    const run = await runWithLines(FIVE);
    assert.equal(oneHourOf(run), results(FIVE)[0].usage.cache_creation.ephemeral_1h_input_tokens);
  });
});

describe('resultUsageDelta (#315)', () => {
  const rec = (input: number, cacheWrite: number, cost: number, oneHour?: number): CanonicalTokenRecord => ({
    input,
    output: 10,
    cacheRead: 100,
    cacheWrite,
    ...(oneHour !== undefined ? { cacheWrite1h: oneHour } : {}),
    reasoning: 0,
    costUsd: cost,
    models: [{ model: 'm', input, output: 10, cacheRead: 100, cacheWrite, reasoning: 0, costUsd: cost }],
  });

  it('the first result counts in full', () => {
    const r = rec(5, 50, 1, 20);
    assert.equal(resultUsageDelta(r, undefined), r);
  });

  it('a growing snapshot counts only its growth', () => {
    const d = resultUsageDelta(
      { ...rec(8, 70, 1.5, 30), output: 25, models: [{ model: 'm', input: 8, output: 25, cacheRead: 100, cacheWrite: 70, reasoning: 0, costUsd: 1.5 }] },
      rec(5, 50, 1, 20),
    );
    assert.equal(d.input, 3);
    assert.equal(d.output, 15);
    assert.equal(d.cacheRead, 0);
    assert.equal(d.cacheWrite, 20);
    assert.equal(d.cacheWrite1h, 20); // this turn's 1h split (30) capped at the write growth
    approx(d.costUsd!, 0.5);
    assert.equal(d.models.length, 1);
  });

  it('a snapshot that went down (counter reset) counts in full', () => {
    const cur = rec(2, 10, 0.2);
    assert.equal(resultUsageDelta(cur, rec(5, 50, 1)), cur);
  });

  it('a new model in a later snapshot is counted from zero', () => {
    const prev = rec(5, 50, 1);
    const cur: CanonicalTokenRecord = {
      ...prev,
      input: 9,
      costUsd: 1.25,
      models: [...prev.models, { model: 'h', input: 4, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.25 }],
    };
    const d = resultUsageDelta(cur, prev);
    assert.deepEqual(d.models.map((m) => [m.model, m.input]), [['h', 4]]);
    assert.equal(d.input, 4);
  });
});

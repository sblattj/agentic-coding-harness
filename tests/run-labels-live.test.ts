import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createDriver } from '../src/core/driver.ts';
import type { AgentAdapter, AgentEvent, AgentHandle } from '../src/core/types.ts';
import { runOnce } from '../src/cli/trials.ts';
import { matchesRunFilter, parseRunFilter } from '../src/web/run-filter.ts';
import type { RunRecord } from '../src/core/registry.ts';

// #326: `ach run --experiment X --variant Y` labels the run's FIRST registry
// record, so `/grid?experiment=X` shows the run while it is still running.
// Before, the labels were patched on only after the run settled, and a live
// run's record had no `experiment` key at all.

const made: string[] = [];
function tmpState(): string {
  const d = mkdtempSync(join(tmpdir(), 'ach-labels-live-'));
  made.push(d);
  return d;
}
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function filterOf(q: string) {
  const p = parseRunFilter(new URLSearchParams(q));
  if (!p.ok) throw new Error(p.error);
  return p.filter;
}

function readRecord(stateDir: string, runId: string): RunRecord | undefined {
  const f = join(stateDir, 'runs', `${runId}.json`);
  return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as RunRecord) : undefined;
}

/** An adapter that snapshots the registry record from INSIDE the run. */
function spyAdapter(stateDir: string, runId: string, seen: { rec?: RunRecord }): AgentAdapter {
  return {
    name: 'spy',
    async launch(): Promise<AgentHandle> {
      return {
        sessionId: 'spy-sess',
        async *attach(): AsyncIterable<AgentEvent> {
          seen.rec = readRecord(stateDir, runId);
          yield { type: 'step', sessionId: 'spy-sess', timestamp: Date.now() } as AgentEvent;
        },
        abort(): void {},
        async wait() {
          return 'success' as const;
        },
      };
    },
  };
}

describe('experiment and variant labels on a live run (#326)', () => {
  it('runOnce with labels: the running record already carries experiment and variant', async () => {
    const stateDir = tmpState();
    const seen: { rec?: RunRecord } = {};
    const driver = createDriver({ adapters: { spy: spyAdapter(stateDir, 'live-1', seen) }, stateDir, registry: { stateDir } });
    await runOnce({ driver, agent: 'spy', spec: { prompt: 'hi', runId: 'live-1' }, stateDir, labels: { experiment: 'exp-q', variant: 'opus-x' } });
    assert.ok(seen.rec, 'a record existed while the run was going');
    assert.equal(seen.rec!.status, 'running');
    assert.equal(seen.rec!.experiment, 'exp-q');
    assert.equal(seen.rec!.variant, 'opus-x');
    // and the grid's server filter picks the live record up
    assert.equal(matchesRunFilter(seen.rec!, filterOf('experiment=exp-q')), true);
    assert.equal(matchesRunFilter(seen.rec!, filterOf('experiment=exp-q-smoke')), false);
    const final = readRecord(stateDir, 'live-1')!;
    assert.equal(final.status, 'success');
    assert.equal(final.experiment, 'exp-q');
    assert.equal(final.variant, 'opus-x');
  });

  it('a run without labels gets neither key', async () => {
    const stateDir = tmpState();
    const seen: { rec?: RunRecord } = {};
    const driver = createDriver({ adapters: { spy: spyAdapter(stateDir, 'plain-1', seen) }, stateDir, registry: { stateDir } });
    await runOnce({ driver, agent: 'spy', spec: { prompt: 'hi', runId: 'plain-1' }, stateDir });
    assert.ok(seen.rec);
    assert.ok(!('experiment' in seen.rec!), 'no experiment key');
    assert.ok(!('variant' in seen.rec!), 'no variant key');
  });

  it('the driver writes spec.experiment on the first record directly', async () => {
    const stateDir = tmpState();
    const seen: { rec?: RunRecord } = {};
    const driver = createDriver({ adapters: { spy: spyAdapter(stateDir, 'drv-1', seen) }, stateDir, registry: { stateDir } });
    await driver.run('spy', { prompt: 'hi', runId: 'drv-1', experiment: 'e1' });
    assert.equal(seen.rec!.experiment, 'e1');
    assert.equal(seen.rec!.status, 'running');
  });
});

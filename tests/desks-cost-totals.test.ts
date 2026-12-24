// Summed desk costs: no price at all is unknown, some prices are a marked partial sum with the number
// of runs missing, all prices are a plain number, and a true zero stays 0. Service, CLI and page.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { cmdDesk, formatLaneStatus, formatRoster, type DeskDeps } from '../src/cli/desk.ts';
import { writeRunRecord, type RunRecord } from '../src/core/registry.ts';
import { putEntry } from '../src/desks/roster.ts';
import { deskCosts, deskRoster } from '../src/desks/service.ts';
import type { DeskCostRow, RosterEntry, RosterRow, RosterView } from '../src/desks/types.ts';

const roots: string[] = [];
after(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

function entry(name: string, over: Partial<RosterEntry> = {}): RosterEntry {
  return {
    name, kind: 'desk', role: 'worker', agent: 'opencode', engine: 'opencode', mcps: [], port: 2,
    url: 'http://127.0.0.1:1', pid: 9_999_999, runId: `r-${name}`, cwd: '/tmp', startedAt: 1, ...over,
  };
}

/** cost null = tokens the meter could not price. */
function rec(runId: string, name: string, kind: 'desk' | 'lane', cost: number | null, over: Partial<RunRecord> = {}, estimate?: string): RunRecord {
  return {
    runId, agent: 'opencode', startedAt: 1, status: 'success', producer: 'other', desk: { stack: 't', name, kind },
    totals: {
      inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: cost ?? 0,
      ...(cost === null ? { costUnpriced: true } : {}),
      ...(estimate !== undefined ? { costEstimate: estimate } : {}),
    },
    ...over,
  };
}

async function stack(records: RunRecord[], entries: RosterEntry[] = [entry('ORCH', { runId: 'r-now' })]): Promise<{ costs: DeskCostRow[]; rows: RosterRow[] }> {
  const stateDir = mkdtempSync(join(tmpdir(), 'ach-desks-totals-'));
  roots.push(stateDir);
  for (const e of entries) await putEntry(stateDir, 't', e);
  for (const r of records) writeRunRecord(stateDir, r);
  const costs = await deskCosts({ stateDir, stack: 't' });
  return { costs, rows: (await deskRoster({ stateDir, stack: 't', prune: false })).rows };
}

/** The cost keys of a row, so an extra or missing key fails. */
const COST_KEYS = ['costUsd', 'costPartial', 'unpricedRuns', 'treeCostUsd', 'treeCostPartial', 'treeUnpricedRuns'];
const costKeys = (r: object): Record<string, unknown> => Object.fromEntries(Object.entries(r).filter(([k]) => COST_KEYS.includes(k)));

describe('desk tree cost', () => {
  const lane = (id: string, cost: number | null, parent = 'r-now', estimate?: string): RunRecord => rec(id, id, 'lane', cost, { parentRunId: parent }, estimate);

  it('no price anywhere in the tree: null, with the number of runs', async () => {
    const { rows } = await stack([rec('r-now', 'ORCH', 'desk', null), lane('l1', null), lane('l2', null, 'l1')]);
    assert.deepEqual(costKeys(rows[0]!), { costUsd: null, treeCostUsd: null, treeUnpricedRuns: 3 });
  });

  it('some prices: the known sum, marked partial with the number missing', async () => {
    const { rows } = await stack([rec('r-now', 'ORCH', 'desk', 1), lane('l1', null), lane('l2', 0.5, 'l1')]);
    assert.deepEqual(costKeys(rows[0]!), { costUsd: 1, treeCostUsd: 1.5, treeCostPartial: true, treeUnpricedRuns: 1 });
  });

  it('a priced lane under an unpriced desk is still counted', async () => {
    const { rows } = await stack([rec('r-now', 'ORCH', 'desk', null), lane('l1', 0.5)]);
    assert.deepEqual(costKeys(rows[0]!), { costUsd: null, treeCostUsd: 0.5, treeCostPartial: true, treeUnpricedRuns: 1 });
  });

  it('all priced: a plain number and no extra keys', async () => {
    const { rows } = await stack([rec('r-now', 'ORCH', 'desk', 1), lane('l1', 0.25)]);
    assert.deepEqual(costKeys(rows[0]!), { costUsd: 1, treeCostUsd: 1.25 });
  });

  it('a true zero stays 0, also beside an unpriced run', async () => {
    const zero = await stack([rec('r-now', 'ORCH', 'desk', 0), lane('l1', 0)]);
    assert.deepEqual(costKeys(zero.rows[0]!), { costUsd: 0, treeCostUsd: 0 });
    const mixed = await stack([rec('r-now', 'ORCH', 'desk', 0), lane('l1', null)]);
    assert.deepEqual(costKeys(mixed.rows[0]!), { costUsd: 0, treeCostUsd: 0, treeCostPartial: true, treeUnpricedRuns: 1 });
  });

  it('an off desk follows the same rule', async () => {
    const { rows } = await stack([rec('r-now', 'ORCH', 'desk', 1), lane('l1', null)], [entry('ORCH', { runId: 'r-now', off: { at: 1, by: 'human' } })]);
    assert.equal(rows[0]!.state, 'off');
    assert.deepEqual(costKeys(rows[0]!), { costUsd: 1, treeCostUsd: 1, treeCostPartial: true, treeUnpricedRuns: 1 });
  });

  it('a live lane with no record yet is a missing run; a record with no usage is not', async () => {
    const live = [entry('ORCH', { runId: 'r-now' }), entry('l1', { kind: 'lane', runId: 'l1', parentRunId: 'r-now', port: 12 })];
    const none = await stack([rec('r-now', 'ORCH', 'desk', 1)], live);
    assert.deepEqual(costKeys(none.rows[0]!), { costUsd: 1, treeCostUsd: 1, treeCostPartial: true, treeUnpricedRuns: 1 });
    const idle = rec('l1', 'l1', 'lane', 0, { parentRunId: 'r-now', producer: 'ach-desk-host', totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 } });
    const empty = await stack([rec('r-now', 'ORCH', 'desk', 1), idle], live);
    assert.deepEqual(costKeys(empty.rows[0]!), { costUsd: 1, treeCostUsd: 1 });
  });

  it('keeps the estimate reasons beside a partial cost', async () => {
    const { rows } = await stack([rec('r-now', 'ORCH', 'desk', 1, {}, 'reason a'), lane('l1', null), lane('l2', 0.5, 'r-now', 'reason b')]);
    assert.equal(rows[0]!.treeCostPartial, true);
    assert.equal(rows[0]!.costEstimate, 'reason a');
    assert.equal(rows[0]!.treeCostEstimate, 'reason a; reason b');
  });
});

describe('a desk with earlier runs', () => {
  const old = (id: string, cost: number | null, estimate?: string): RunRecord => rec(id, 'ORCH', 'desk', cost, {}, estimate);

  it('no run priced: null, and the tree counts every run', async () => {
    const { costs, rows } = await stack([old('r-1', null), old('r-2', null), old('r-now', null), rec('l1', 'l1', 'lane', null, { parentRunId: 'r-1' })]);
    assert.deepEqual(costKeys(costs[0]!), { costUsd: null, unpricedRuns: 3 });
    assert.deepEqual(costKeys(rows[0]!), { costUsd: null, unpricedRuns: 3, treeCostUsd: null, treeUnpricedRuns: 4 });
  });

  it('some runs priced: partial with the count, on the cost row and on the roster row', async () => {
    const { costs, rows } = await stack([old('r-1', null), old('r-2', null, undefined), old('r-now', 0.5, 'reason a'), rec('l1', 'l1', 'lane', null, { parentRunId: 'r-1' })]);
    assert.deepEqual(costKeys(costs[0]!), { costUsd: 0.5, costPartial: true, unpricedRuns: 2 });
    assert.equal(costs[0]!.costEstimate, 'reason a');
    assert.deepEqual(costKeys(rows[0]!), { costUsd: 0.5, costPartial: true, unpricedRuns: 2, treeCostUsd: 0.5, treeCostPartial: true, treeUnpricedRuns: 3 });
  });

  it('all runs priced, and all runs truly zero: no extra keys', async () => {
    assert.deepEqual(costKeys((await stack([old('r-1', 1), old('r-now', 0.5)])).costs[0]!), { costUsd: 1.5 });
    assert.deepEqual(costKeys((await stack([old('r-1', 0), old('r-now', 0)])).costs[0]!), { costUsd: 0 });
  });
});

describe('desk cost text', () => {
  const row = (over: Partial<RosterRow>): RosterRow => ({ ...entry('ORCH'), state: 'idle', queueDepth: 0, costUsd: null, treeCostUsd: null, ...over });
  const roster = (over: Partial<RosterRow>): string =>
    formatRoster({ version: 'desks-api/1', stack: 't', portBase: 1, rows: [row(over)], pendingLanes: [], openDecisions: [] } as RosterView);

  it('roster: partial is noted, unknown is a dash, priced and zero are plain', () => {
    assert.match(roster({ costUsd: 1, treeCostUsd: 1.5, treeCostPartial: true, treeUnpricedRuns: 2 }), /\$1\.5000 \(partial, \+2 unpriced\)\n/);
    assert.match(roster({ treeUnpricedRuns: 2 }), / -\n$/);
    assert.match(roster({ costUsd: 1, treeCostUsd: 1.5 }), /\$1\.5000\n$/);
    assert.match(roster({ costUsd: 0, treeCostUsd: 0 }), /\$0\.0000\n$/);
  });

  it('roster: a partial estimate keeps its mark and its reason', () => {
    assert.match(roster({ treeCostUsd: 1.5, treeCostPartial: true, treeUnpricedRuns: 1, treeCostEstimate: 'reason a' }), /\$1\.5000≈ \(partial, \+1 unpriced\)\n≈ estimate: reason a\n$/);
  });

  it('lane status: same cell', () => {
    const lane = (over: Partial<RosterRow>): string => formatLaneStatus([row({ kind: 'lane', launchedBy: 'human', ...over })]);
    assert.match(lane({ costUsd: 0.5, costPartial: true, unpricedRuns: 1 }), /\$0\.5000 \(partial, \+1 unpriced\) {2}human\n$/);
    assert.match(lane({}), / - +human\n$/);
    assert.match(lane({ costUsd: 0 }), /\$0\.0000 +human\n$/);
  });

  it('desk costs: a merged desk row is noted, others are not', async () => {
    const base = { kind: 'desk', inputTokens: 1, outputTokens: 1, lanes: [] };
    const rows = [
      { ...base, name: 'SOME', runId: 'a', costUsd: 0.5, costPartial: true, unpricedRuns: 2 },
      { ...base, name: 'NONE', runId: 'b', costUsd: null, unpricedRuns: 2 },
      { ...base, name: 'ALL', runId: 'c', costUsd: 1 },
      { ...base, name: 'ZERO', runId: 'd', costUsd: 0 },
    ];
    const out: string[] = [];
    const code = await cmdDesk(['costs'], { service: { deskCosts: async () => rows } as unknown as DeskDeps['service'], stdout: (s) => void out.push(s), env: {} });
    assert.equal(code, 0);
    const line = (n: string): string => out.join('').split('\n').find((l) => l.startsWith(n))!;
    assert.match(line('SOME'), /\$0\.5000 \(partial, \+2 unpriced\)$/);
    assert.match(line('NONE'), / -$/);
    assert.match(line('ALL'), /\$1\.0000$/);
    assert.match(line('ZERO'), /\$0\.0000$/);
  });
});

describe('desks.html cost totals', () => {
  const html = readFileSync(join(import.meta.dirname, '..', 'src', 'web', 'desks.html'), 'utf8');

  interface Node { className: string; textContent: string; title: string; style: Record<string, string>; kids: Node[]; appendChild(n: Node): void; addEventListener(): void; setAttribute(): void }
  /** The page's own functions, run against a bare DOM. */
  function page(): { ctx: any; byId: Record<string, Node> } {
    const node = (): Node => ({ className: '', textContent: '', title: '', style: {}, kids: [], appendChild(n) { this.kids.push(n); }, addEventListener() {}, setAttribute() {} });
    const byId: Record<string, Node> = { 'costs-body': node(), totalCost: node() };
    const ctx: any = createContext({
      document: { createElement: node, createTextNode: (t: string) => ({ ...node(), textContent: t }) },
      $: (id: string) => byId[id],
      clear: (n: Node) => { n.kids = []; },
      powerButton: () => ({ action: 'off', label: 'off', title: '' }),
      laneStatus: () => 'idle',
    });
    const src: string[] = [];
    for (const n of ['el', 'estMark', 'fmtCost', 'fmtElapsed', 'missingRuns', 'unpricedNote', 'costText', 'deskCostSpan', 'budgetBar', 'renderCosts']) {
      const f = new RegExp(`\\n  function ${n}\\([^\\n]*(?:\\}\\n|\\n[\\s\\S]*?\\n  \\}\\n)`).exec(html)?.[0];
      if (f !== undefined) src.push(f);
    }
    runInContext(src.join('\n'), ctx);
    return { ctx, byId };
  }
  const run = (cost: number | null, over: object = {}, lanes: object[] = []): object => ({ name: 'A', kind: 'desk', costUsd: cost, lanes, ...over });
  const total = (rows: object[]): string => {
    const p = page();
    p.ctx.renderCosts(rows);
    return p.byId.totalCost!.textContent;
  };

  it('total: unknown, partial with the count, plain, zero', () => {
    assert.equal(total([run(null), run(null, {}, [run(null)])]), 'n/a (+3 unpriced)');
    assert.equal(total([run(1), run(null, {}, [run(0.5)])]), '$1.500 (partial, +1 unpriced)');
    assert.equal(total([run(1), run(0.5)]), '$1.500');
    assert.equal(total([run(0), run(0)]), '$0.000');
  });

  it('total: a merged desk row counts every run it stands for', () => {
    assert.equal(total([run(1, { costPartial: true, unpricedRuns: 2 }), run(null, { unpricedRuns: 3 })]), '$1.000 (partial, +5 unpriced)');
    assert.equal(total([run(null, { unpricedRuns: 3 })]), 'n/a (+3 unpriced)');
  });

  it('table cell: a merged desk row is noted, a single run without a price is n/a', () => {
    const p = page();
    p.ctx.renderCosts([run(0.5, { costPartial: true, unpricedRuns: 2 }), run(null)]);
    const trs = p.byId['costs-body']!.kids[0]!.kids.slice(1);
    assert.deepEqual(trs.map((tr) => tr.kids[1]!.textContent), ['$0.500 (partial, +2 unpriced)', 'n/a']);
  });

  it('desk header: the tree cost with its count', () => {
    const text = (row: object): string => page().ctx.deskCostSpan({ kind: 'desk', ...row }).textContent;
    assert.equal(text({ costUsd: 1, treeCostUsd: 1.5, treeCostPartial: true, treeUnpricedRuns: 2 }), '$1.500 (partial, +2 unpriced)');
    assert.equal(text({ costUsd: null, treeCostUsd: null, treeUnpricedRuns: 2 }), 'n/a (+2 unpriced)');
    assert.equal(text({ costUsd: 1, treeCostUsd: 1.5 }), '$1.500');
    assert.equal(text({ costUsd: 0, treeCostUsd: 0 }), '$0.000');
  });

  it('budget bar: an unknown cost is not 0% used', () => {
    const bar = (row: object): Node => page().ctx.budgetBar({ kind: 'lane', budgetUsd: 2, ...row });
    const unknown = bar({ costUsd: null });
    assert.match(unknown.className, /\bunknown\b/);
    assert.equal(unknown.kids.length, 0, 'no fill to read as a share');
    assert.equal(unknown.title, 'cost unknown (n/a of $2.000)');
    const zero = bar({ costUsd: 0 });
    assert.doesNotMatch(zero.className, /unknown/);
    assert.equal(zero.kids[0]!.style.width, '0%');
    assert.equal(bar({ costUsd: 0.5 }).kids[0]!.style.width, '25%');
    assert.match(bar({ costUsd: 3 }).className, /\bover\b/);
    assert.match(html, /\.budget\.unknown/);
    assert.match(html, /card\.appendChild\(budgetBar\(row\)\)/);
    assert.match(html, /h\.appendChild\(deskCostSpan\(row\)\)/);
  });
});

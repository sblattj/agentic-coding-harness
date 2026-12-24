// Summed costs in the web dashboard and the HTML report: no price at all is
// null / n/a, some priced is the known part marked partial, a true zero stays 0,
// and an unknown cost never sorts as the cheapest.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext, runInNewContext } from 'node:vm';
import { describe, it } from 'node:test';

import type { RunRecord } from '../src/core/registry.ts';
import { renderReport } from '../src/report/html.ts';
import { computeLeaderboard } from '../src/report/leaderboard.ts';
import { loadedRunFromRecord, toLoadedRun, type LoadedRun } from '../src/report/model.ts';
import { computeCompareRows } from '../src/web/compare.ts';
import { computeGlobalStats } from '../src/web/stats.ts';

const page = (name: string): string => readFileSync(new URL(`../src/web/${name}.html`, import.meta.url), 'utf8');

/** One named function out of a page's inline script. */
function source(name: string, fn: string): string {
  const html = page(name);
  const start = html.indexOf(`function ${fn}(`);
  assert.ok(start >= 0, `${name}: ${fn}`);
  let depth = 0;
  for (let i = html.indexOf('{', start); i < html.length; i++) {
    if (html[i] === '{') depth++;
    if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(`unclosed ${fn}`);
}

const totals = (costUsd: number): NonNullable<RunRecord['totals']> => ({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd });
const rec = (costUsd: number, over: Partial<RunRecord> = {}): RunRecord => ({ runId: 'r', agent: 'a', startedAt: 1, endedAt: 2, status: 'success', totals: totals(costUsd), ...over });
const usdOff = { tokens: { available: true }, usd: { available: false }, credits: { available: false }, context: { available: false, source: 'derived' } } as unknown as RunRecord['usage'];
const unknown = (over: Partial<RunRecord> = {}): RunRecord => rec(0, { usage: usdOff, ...over });
/** A desk record: its costUsd 0 is a placeholder. */
const placeholder = (over: Partial<RunRecord> = {}): RunRecord => rec(0, { totals: { ...totals(0), costUnpriced: true }, ...over });

describe('GET /api/stats sums', () => {
  const cost = (...rs: RunRecord[]) => {
    const s = computeGlobalStats(rs);
    const pick = (g: { costUsd: number | null; costPartial?: true; unpricedRuns: number }) => [g.costUsd, g.costPartial, g.unpricedRuns];
    if (rs.length > 0) {
      assert.deepEqual(pick(s.byAgent.a!), pick(s), 'byAgent follows the same rule');
      assert.deepEqual(pick(s.byModel.unknown!), pick(s), 'byModel follows the same rule');
    }
    assert.equal('costPartial' in s, s.costPartial === true, 'present only when partial');
    return pick(s);
  };
  it('none priced: null', () => assert.deepEqual(cost(unknown(), unknown()), [null, undefined, 2]));
  it('some priced: the known sum, partial, with the count', () => assert.deepEqual(cost(rec(2), unknown(), rec(1)), [3, true, 1]));
  it('all priced: a plain number', () => assert.deepEqual(cost(rec(2), rec(1)), [3, undefined, 0]));
  it('a true zero stays 0, and so does an empty window', () => {
    assert.deepEqual(cost(rec(0)), [0, undefined, 0]);
    assert.deepEqual(cost(), [0, undefined, 0]);
  });
  it('a costUnpriced placeholder 0 is unpriced, also in the per-run figures', () => {
    assert.deepEqual(cost(placeholder()), [null, undefined, 1]);
    assert.deepEqual(cost(rec(2), placeholder()), [2, true, 1]);
    assert.equal(computeGlobalStats([placeholder()]).perRun.costUsd, null);
  });
});

describe('compare and league rows', () => {
  it('a costUnpriced placeholder 0 leaves mean and median null', () => {
    const rows = [rec(2), placeholder()];
    const row = computeCompareRows(rows, ['agent'])[0]!;
    assert.deepEqual([row.avgCostUsd, row.unpricedRuns], [null, 1]);
    const league = computeLeaderboard(rows).rows[0]!;
    assert.deepEqual([league.avgCostUsd, league.medianCostUsd, league.unpricedRuns], [null, null, 1]);
  });
  it('compare.html sorts an unknown cost last both ways', () => {
    const sort = (dir: number): unknown => runInNewContext(
      ['isMetric', 'metricValue', 'sortedRows'].map((f) => source('compare', f)).join('\n') + '\nsortedRows(store).map(function (r) { return r.avgCostUsd; }).join(",")',
      {
        METRIC_COLS: ['avgCostUsd'], OUTCOME_COLS: [],
        store: { sort: { key: 'avgCostUsd', dir }, rows: [null, 2, 0, null, 1].map((avgCostUsd) => ({ avgCostUsd })) },
      },
    );
    assert.equal(sort(1), '0,1,2,,');
    assert.equal(sort(-1), '2,1,0,,');
  });
});

describe('dashboard pages', () => {
  const aggregate = (name: 'index' | 'grid', records: RunRecord[]): string => {
    const out = { textContent: '' };
    const index = name === 'index';
    const fn = index ? 'renderAggregate' : 'updateAggregates';
    const code = source(name, 'runCost') + source(name, 'unpricedNote') + (index ? source(name, 'fmtCost') : '') + source(name, fn);
    runInNewContext(`${code}\n${fn}();`, {
      runs: index ? records : new Map(records.map((r, i) => [i, { rec: r }])),
      $: () => out, elRuns: {}, elTok: {}, elCost: out, isLive: () => false, tokensOf: () => 10, fmtTok: String,
      provMark: () => '', PROV_MARK: { computed: '*', estimated: '~' },
    });
    return out.textContent;
  };
  for (const name of ['index', 'grid'] as const) {
    const usd = (n: number): string => `$${n.toFixed(name === 'index' ? 4 : 2)}`;
    it(`${name}: the run-list sum`, () => {
      const ends = (rs: RunRecord[], want: string) => assert.ok(aggregate(name, rs).endsWith(want), `${aggregate(name, rs)} should end with ${want}`);
      ends([unknown(), placeholder()], 'n/a (+2 unpriced)');
      ends([rec(2), unknown(), placeholder()], `${usd(2)} (partial, +2 unpriced)`);
      ends([rec(2), rec(1)], usd(3));
      ends([rec(0)], usd(0));
      ends([], usd(0));
    });
  }

  it('index: the stats bar spend', () => {
    type Node = { textContent: string; children: Node[]; appendChild(n: Node): void };
    const el = (_t = '', _c = '', text = ''): Node => ({ textContent: text, children: [], appendChild(n) { this.children.push(n); } });
    const spend = (...rs: RunRecord[]): string => {
      const box = el();
      runInNewContext(['unpricedNote', 'fmtCost', 'fmtPct', 'renderStats'].map((f) => source('index', f)).join('\n') + '\nrenderStats(st);', {
        // As the browser gets it: through JSON.
        st: JSON.parse(JSON.stringify(computeGlobalStats(rs))),
        $: () => box, el, STATS_WINDOWS: [], statsWindow: 'all', loadStats() {}, fmtTok: String, fmtDur: String, showModelsKv: () => false, PROV_MARK: { estimated: '~' },
      });
      return box.children.find((c) => c.children[0]?.textContent === 'spend')!.children[1]!.textContent;
    };
    assert.equal(spend(unknown()), 'n/a (+1 unpriced)');
    assert.equal(spend(rec(2), unknown()), '$2.0000 (partial, +1 unpriced)');
    assert.equal(spend(rec(2), rec(1)), '$3.0000');
    assert.equal(spend(rec(0)), '$0.0000');
    assert.equal(spend(), '$0.0000');
  });

  it('trio: a costUnpriced placeholder 0 is n/a, a true zero is not', () => {
    const html = page('trio');
    const blk = (n: string): string => html.split(`/* ${n}:begin */`)[1]!.split(`/* ${n}:end */`)[0]!;
    const view = (r: RunRecord): string => {
      const on = { ...r, usage: { tokens: { available: true }, usd: { available: true } } };
      return runInNewContext(`${blk('provenance')}${blk('trio-cost')}\ncostView(rec, obs).text`, { rec: on, obs: { totalCostUsd: 0 } }) as string;
    };
    assert.equal(view(placeholder()), 'n/a');
    assert.match(view(rec(0)), /^\$0\.000/);
  });
});

describe('ach report', () => {
  const load = (r: RunRecord, over: Partial<LoadedRun> = {}): LoadedRun => ({ ...loadedRunFromRecord(r, '/t', 't'), ...over });
  const render = (runs: LoadedRun[], records: RunRecord[] = []): string =>
    renderReport({ rootDir: '/t', labels: ['t'], runs, ...(records.length > 0 ? { leaderboard: computeLeaderboard(records) } : {}) }, { version: '0' });
  const chart = (html: string): string => /<h3>cost \(USD\)<\/h3>[\s\S]*?<\/section>/.exec(html)![0];

  it('a record with no price: no cost, and totalCost null in --json, never 0', () => {
    for (const r of [unknown(), placeholder(), rec(0, { metering: 'none' })]) {
      const run = load(r);
      assert.equal(run.costUsd, undefined);
      assert.equal(JSON.parse(JSON.stringify(run)).result.totalCost, null);
    }
    assert.deepEqual([load(rec(0)).costUsd, load(rec(0)).result.totalCost], [0, 0]);
  });

  it('the cost chart draws no bar for an unknown cost and says how many are missing', () => {
    const names = (html: string): string[] => [...chart(html).matchAll(/<title>([^<]*)<\/title>/g)].map((m) => m[1]!);
    const mixed = render([load(rec(2, { agent: 'known' })), load(placeholder({ agent: 'gone' })), load(rec(0, { agent: 'free' }))]);
    assert.deepEqual(names(mixed), ['known: $2.00', 'free: $0.0000']);
    assert.match(chart(mixed), /1 unpriced run not shown/);
    assert.deepEqual(names(render([load(rec(2), { usdUnavailable: true })])), [], 'a cost the run disowns is not drawn');
    const none = render([load(placeholder())]);
    assert.match(chart(none), /no cost data/);
    assert.doesNotMatch(chart(none), /\$0/);
    assert.doesNotMatch(chart(render([load(rec(2))])), /unpriced/);
  });

  it('spend by git branch', () => {
    const html = render([
      load(unknown(), { branch: 'none' }),
      load(rec(2), { branch: 'some' }), load(placeholder(), { branch: 'some' }),
      load(rec(2), { branch: 'all' }), load(rec(1), { branch: 'all' }),
      load(rec(0), { branch: 'zero' }),
    ]);
    const table = /id="branch-spend">[\s\S]*?<\/table>/.exec(html)![0];
    const cell = (b: string): string[] => new RegExp(`<tr><td data-v="${b}".*?</td><td.*?</td><td data-v="([^"]*)"[^>]*>([^<]*)<`).exec(table)!.slice(1, 3);
    assert.deepEqual(cell('none'), ['', 'n/a (+1 unpriced)']);
    assert.deepEqual(cell('some'), ['2', '$2.00 (partial, +1 unpriced)']);
    assert.deepEqual(cell('all'), ['3', '$3.00']);
    assert.deepEqual(cell('zero'), ['0', '$0.0000']);
  });

  // The shipped sorter over a fake table built from the rendered rows.
  const sorted = (html: string, id: string, key: string, clicks: number): string[] => {
    const table = new RegExp(`id="${id}">[\\s\\S]*?</table>`).exec(html)![0];
    const parse = (row: string) => ({
      children: [...row.matchAll(/<td([^>]*)>/g)].map((m) => ({ getAttribute: (a: string): string | null => new RegExp(`${a}="([^"]*)"`).exec(m[1]!)?.[1] ?? null })),
    });
    let rows = table.slice(table.indexOf('<tbody>')).split('\n').filter((l) => l.includes('<tr')).map(parse);
    const heads = [...table.matchAll(/<th data-k="([^"]*)"/g)].map((m) => ({ key: m[1]!, click: () => {}, classList: { add() {}, remove() {} }, addEventListener(_e: string, f: () => void) { this.click = f; } }));
    const tbody = { querySelectorAll: () => rows, appendChild: (r: (typeof rows)[number]) => { rows = [...rows.filter((x) => x !== r), r]; } };
    const fake = { id, querySelector: () => tbody, querySelectorAll: () => heads };
    const ctx = createContext({ document: { querySelectorAll: (s: string) => (s === 'table.sortable' ? [fake] : []) } });
    runInContext(/<script>([\s\S]*?)<\/script>/.exec(html)![1]!, ctx);
    for (let i = 0; i < clicks; i++) heads.find((h) => h.key === key)!.click();
    return rows.map((r) => r.children[0]!.getAttribute('data-v')!);
  };

  it('sorting by cost puts unknown last both ways, and a partial sum is never cheapest', () => {
    const b = (r: RunRecord, branch: string) => load(r, { branch });
    const html = render([b(unknown(), 'none'), b(rec(1), 'some'), b(unknown(), 'some'), b(rec(3), 'all'), b(rec(2), 'two')]);
    assert.deepEqual(sorted(html, 'branch-spend', 'cost', 1), ['two', 'all', 'some', 'none']);
    assert.deepEqual(sorted(html, 'branch-spend', 'cost', 2), ['all', 'two', 'some', 'none']);
  });

  it('the run table and the league table sort unknown last both ways', () => {
    const records = [unknown({ agent: 'x' }), rec(2, { agent: 'two' }), rec(0, { agent: 'zero' })].map((r, i) => ({ ...r, runId: `r${i}`, experiment: r.agent }));
    const html = render(records.map((r) => load(r)), records);
    for (const [id, key] of [['comparison', 'cost'], ['league', 'avgCostUsd'], ['league', 'medianCostUsd']] as const) {
      assert.deepEqual(sorted(html, id, key, 1), ['zero', 'two', 'x'], `${id} ${key} asc`);
      assert.deepEqual(sorted(html, id, key, 2), ['two', 'zero', 'x'], `${id} ${key} desc`);
    }
  });

  it('a run with a message nothing can price is an unpriced run, not its known part', () => {
    const msg = (model: string, costUsd?: number) => ({ agent: 'a', model, inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, timestamp: 1, ...(costUsd === undefined ? {} : { costUsd }) });
    const cost = (tokens: ReturnType<typeof msg>[], totalCost: number) => {
      const r = toLoadedRun('a', { runId: 'r', sessionId: 's', events: [], tokens, totalCost, durationMs: 1, exitStatus: 'success', warnings: [] } as never, '/t', 't', null, false);
      return [r.costUsd, r.costProvenance];
    };
    assert.deepEqual(cost([msg('m', 2), msg('no-such-model')], 2), [undefined, undefined]);
    assert.deepEqual(cost([msg('m', 2), msg('claude-sonnet-4')], 2.5), [2.5, 'computed'], 'the run total priced the rest');
    assert.deepEqual(cost([msg('m', 2), msg('m', 1)], 3), [3, 'reported']);
    assert.deepEqual(cost([msg('m', 0)], 0), [0, 'reported']);
  });
});

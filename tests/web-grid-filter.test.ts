// #325: the grid's tile bodies let the wheel chain to the page at their edge.
// #326: /grid filters to one run, experiment or suite by URL, through
// /api/runs's new run / experiment / suite params.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { after, before, describe, it } from 'node:test';
import { writeRunRecord, type RunRecord } from '../src/core/registry.ts';
import { applyRunFilter, parseRunFilter, RUN_FILTER_PARAMS } from '../src/web/run-filter.ts';

const RUNNER = new URL('./helpers/web-server-runner.ts', import.meta.url).pathname;
const isBun = spawnSync('bun', ['--version'], { encoding: 'utf8' }).status === 0;
const DAY = 86_400_000;
const html = readFileSync(new URL('../src/web/grid.html', import.meta.url), 'utf8');

function rec(id: string, startedAt: number, over: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: id, agent: 'claude', startedAt, updatedAt: startedAt, endedAt: startedAt,
    status: 'success', exitStatus: 'success', promptPreview: `prompt ${id}`,
    totals: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 },
    ...over,
  };
}

/** Cut a named top-level function out of grid.html by brace matching. */
function gridFn(name: string): string {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `grid.html defines ${name}`);
  for (let i = html.indexOf('{', start), depth = 0; i < html.length; i++) {
    if (html[i] === '{') depth++;
    if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(`unbalanced ${name}`);
}

describe('grid tile bodies chain the wheel to the page (#325)', () => {
  it('.tbody keeps its own scroll but drops overscroll-behavior: contain', () => {
    const rule = /\n\.tbody \{([^}]*)\}/.exec(html);
    assert.ok(rule, 'a .tbody rule exists');
    assert.match(rule[1]!, /overflow-y:\s*auto/);
    assert.doesNotMatch(rule[1]!, /overscroll-behavior\s*:/);
    // no other rule re-adds containment to the tile body or the grid
    assert.doesNotMatch(html, /\.tbody[^{]*\{[^}]*overscroll-behavior:\s*contain/);
  });
});

describe('/api/runs run / experiment / suite filters (#326, pure)', () => {
  const runs = [
    rec('a', 5, { experiment: 'fin-q', variant: 'opus', sessionId: 'sess-a' }),
    rec('b', 4, { experiment: 'fin-q', variant: 'fable' }),
    rec('c', 3, { experiment: 'other' }),
    rec('d', 2, { experiment: 'suite/smoke' }),
    rec('e', 1),
  ];
  const ids = async (qs: string): Promise<string[]> => {
    const p = parseRunFilter(new URLSearchParams(qs));
    assert.ok(p.ok, qs);
    assert.equal(p.active, true, `${qs} switches to the filtered shape`);
    return (await applyRunFilter(runs, p.filter, { now: 10 })).records.map((r) => r.runId);
  };

  it('the new params are filter params', () => {
    for (const k of ['run', 'experiment', 'suite']) assert.ok((RUN_FILTER_PARAMS as readonly string[]).includes(k), k);
  });
  it('experiment= matches the label exactly, comma list = any', async () => {
    assert.deepEqual(await ids('experiment=fin-q'), ['a', 'b']);
    assert.deepEqual(await ids('experiment=fin-q,other'), ['a', 'b', 'c']);
    assert.deepEqual(await ids('experiment=fin'), []);
  });
  it('suite=<name> matches the suite/<name> experiment trial suite writes', async () => {
    assert.deepEqual(await ids('suite=smoke'), ['d']);
    assert.deepEqual(await ids('suite=smoke&experiment=other'), ['c', 'd']);
  });
  it('run= matches runIds or sessionIds', async () => {
    assert.deepEqual(await ids('run=c,e'), ['c', 'e']);
    assert.deepEqual(await ids('run=sess-a'), ['a']);
  });
  it('combines with the other filters (AND)', async () => {
    assert.deepEqual(await ids('experiment=fin-q&q=prompt%20b'), ['b']);
    assert.deepEqual(await ids('experiment=fin-q&order=newest&limit=1'), ['a']);
  });
});

describe('grid filter URL helpers (#326, pure)', () => {
  const src = ['filterKeys', 'filterQuery', 'unfilteredSearch', 'filteredSearch'].map(gridFn).join('\n');
  const run = <T>(expr: string): T => runInNewContext(`${src}\n${expr}`, { URLSearchParams }) as T;

  it('filterQuery keeps only filter params, trimmed, non-empty', () => {
    assert.equal(run('filterQuery("?token=t&stack=s&experiment=fin-q&run=")'), 'experiment=fin-q');
    assert.equal(run('filterQuery("?token=t")'), '');
    assert.equal(run('filterQuery("?suite=%20smoke%20&agent=codex")'), 'suite=smoke&agent=codex');
  });
  it('unfilteredSearch (the clear link) keeps token and stack, drops every filter', () => {
    assert.equal(run('unfilteredSearch("?token=t&experiment=fin-q&q=x&stack=s")'), '?token=t&stack=s');
    assert.equal(run('unfilteredSearch("?run=a")'), '');
  });
  it('filteredSearch swaps in one filter and ignores unknown keys or blanks', () => {
    assert.equal(run('filteredSearch("?token=t&run=a", "experiment", " fin-q ")'), '?token=t&experiment=fin-q');
    assert.equal(run('filteredSearch("?token=t&run=a", "experiment", "  ")'), '?token=t');
    assert.equal(run('filteredSearch("", "bogus", "x")'), '');
  });
  it('a runs-socket push under a filter refetches instead of applying the unfiltered list', () => {
    assert.match(html, /if \(FILTERQ\) scheduleFiltered\(\);\s*else applyRunList\(msg\);/);
    assert.match(html, /fetch\("\/api\/runs\?" \+ FILTERQ \+ "&order=newest&limit=1000"/);
  });
  it('the page has a visible filter form and a clear-filter link', () => {
    assert.match(html, /<form id="filter" role="search"/);
    assert.match(html, /clear\.textContent = "clear filter"/);
  });
});

describe('/api/runs?experiment= over HTTP, older than the bounded window (bun subprocess)', { skip: isBun ? false : 'bun not on PATH' }, () => {
  let state = '';
  let child: ChildProcess | undefined;
  let base = '';
  const now = Date.now();

  before(async () => {
    state = mkdtempSync(join(tmpdir(), 'harness-grid-filter-'));
    for (let i = 0; i < 80; i++) writeRunRecord(state, rec(`n${String(i).padStart(3, '0')}`, now - i * 60_000));
    // two labelled runs older than the 7-day window and the 20-run page
    writeRunRecord(state, rec('old-x', now - 30 * DAY, { experiment: 'fin-q', variant: 'opus' }));
    writeRunRecord(state, rec('old-y', now - 31 * DAY, { experiment: 'fin-q', variant: 'fable' }));
    child = spawn('bun', [RUNNER, state, '', JSON.stringify({ recentMs: 7 * DAY, pageSize: 20 })], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout!.setEncoding('utf8');
    let out = '';
    const port = await new Promise<number>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('server never ready')), 20_000);
      child!.stdout!.on('data', (c: string) => {
        out += c;
        const m = /READY (\d+)\n/.exec(out);
        if (m) { clearTimeout(t); resolve(Number(m[1])); }
      });
    });
    base = `http://127.0.0.1:${port}`;
  });

  after(() => {
    child?.kill('SIGTERM');
    if (state) rmSync(state, { recursive: true, force: true });
  });

  it('the bare list leaves them out; the filtered list finds both, newest first', async () => {
    const bare = (await (await fetch(`${base}/api/runs`)).json()) as { records: RunRecord[] };
    assert.ok(!bare.records.some((r) => r.experiment === 'fin-q'));
    const res = await fetch(`${base}/api/runs?experiment=fin-q&order=newest&limit=1000`);
    assert.equal(res.status, 200);
    const page = (await res.json()) as { records: RunRecord[]; total: number; window?: unknown };
    assert.deepEqual(page.records.map((r) => r.runId), ['old-x', 'old-y']);
    assert.equal(page.total, 2);
    assert.equal(page.window, undefined, 'no window: the grid prunes against the full filtered set');
  });

  it('/grid serves the filter bar', async () => {
    const page = await (await fetch(`${base}/grid?experiment=fin-q`)).text();
    assert.match(page, /id="filter-val"/);
  });
});

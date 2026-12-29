// The dashboards ask for the same files again and again: `ach dash` twice a
// second, a live run page every 500 ms. These tests count reads, not seconds,
// so a change that brings the full re-read back fails here.
import assert from 'node:assert/strict';
import fs, { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { DashRows, frame } from '../src/cli/dash.ts';
import { fileStampOf, TranscriptIndex, transcriptView } from '../src/cli/transcript-view.ts';
import { PRICING_OVERRIDE_ENV } from '../src/core/pricing.ts';
import { RunRecordReader, scanRunRecords, writeRunRecord, type RunRecord } from '../src/core/registry.ts';
import type { AgentEvent } from '../src/core/types.ts';
import { scanOptionsForRoot } from '../src/monitors/transcripts.ts';
import { RunEventHub } from '../src/web/hub.ts';
import { JsonlTail, type RunTranscriptTail } from '../src/web/jsonl-tail.ts';
import { startWebServer } from '../src/web/server.ts';

const T0 = 1_760_000_000_000;
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function state(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ach-reread-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'raw'));
  mkdirSync(join(dir, 'runs'));
  return dir;
}

function rec(runId: string, over: Partial<RunRecord> = {}): RunRecord {
  return { runId, agent: 'claude', startedAt: T0, updatedAt: T0, status: 'success',
    totals: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.25 }, ...over } as RunRecord;
}

/** A clock an hour ahead: every stamp on disk counts as settled. */
const later = (): number => Date.now() + 3_600_000;

/** Names of the run records read, and folder listings made, while `fn` runs. */
async function recordReads<T>(fn: () => T | Promise<T>): Promise<{ value: T; read: string[]; listed: number }> {
  const real = fs.readFileSync;
  const realList = fs.readdirSync;
  const read: string[] = [];
  let listed = 0;
  fs.readdirSync = ((...a: unknown[]) => { listed++; return (realList as (...x: unknown[]) => unknown)(...a); }) as typeof fs.readdirSync;
  fs.readFileSync = ((file: string, ...rest: unknown[]) => {
    if (typeof file === 'string' && file.includes(`${join('runs', '')}`)) read.push(file.slice(file.lastIndexOf('/') + 1));
    return (real as (...a: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.readFileSync;
  try {
    return { value: await fn(), read, listed };
  } finally {
    fs.readFileSync = real;
    fs.readdirSync = realList;
  }
}

describe('RunRecordReader', () => {
  it('reads and lists nothing when nothing changed, and only the record that did', async () => {
    const dir = state();
    const runs = join(dir, 'runs');
    for (let i = 0; i < 20; i++) writeRunRecord(dir, rec(`run-${i}`, { startedAt: T0 - (i % 3) * 1000 }));
    writeFileSync(join(runs, 'bad.json'), '{ nope');
    const reader = new RunRecordReader(dir, later);
    const first = await recordReads(() => reader.scan());
    assert.equal(first.read.length, 21);
    assert.deepEqual(first.value, scanRunRecords(dir), 'same records, order and skipped files as a plain scan');

    const quiet = await recordReads(() => reader.scan());
    assert.deepEqual(quiet.read, []);
    assert.equal(quiet.listed, 0);
    assert.deepEqual(quiet.value, first.value);

    quiet.value.records.push(rec('added-by-the-caller'));
    assert.equal(reader.scan().records.length, 20, 'a caller may add rows to its own list');

    writeRunRecord(dir, rec('run-7', { lastEvent: 'changed' }));
    const one = await recordReads(() => reader.scan());
    assert.deepEqual(one.read, ['run-7.json']);
    assert.deepEqual(one.value, scanRunRecords(dir));
  });

  it('sees an edit in place, a new record and a removed one', () => {
    const dir = state();
    const runs = join(dir, 'runs');
    for (const id of ['a', 'b']) writeRunRecord(dir, rec(id));
    const reader = new RunRecordReader(dir, later);
    reader.scan();
    // Leaves the folder's stamp alone, unlike a tmp + rename write.
    writeFileSync(join(runs, 'a.json'), JSON.stringify(rec('a', { lastEvent: 'edited' })));
    assert.equal(reader.scan().records.find((r) => r.runId === 'a')!.lastEvent, 'edited');
    writeFileSync(join(runs, 'a.json'), '{ broken');
    assert.deepEqual(reader.scan(), scanRunRecords(dir));
    writeRunRecord(dir, rec('c'));
    unlinkSync(join(runs, 'b.json'));
    assert.deepEqual(reader.scan(), scanRunRecords(dir));
    rmSync(runs, { recursive: true });
    assert.deepEqual(reader.scan(), { records: [], skipped: [] });
  });

  it('is right on a file system that keeps times to whole seconds', () => {
    const dir = state();
    const runs = join(dir, 'runs');
    for (const id of ['a', 'b']) writeRunRecord(dir, rec(id, { lastEvent: 'one' }));
    const real = fs.statSync;
    // Two-second times, and no inode change to help.
    const patch = fs as unknown as { statSync: unknown };
    patch.statSync = (...a: unknown[]) => {
      const st = (real as (...x: unknown[]) => fs.Stats)(...a);
      const coarse = (ms: number) => Math.floor(ms / 2_000) * 2_000;
      return { dev: st.dev, ino: 1, size: 0, mtimeMs: coarse(st.mtimeMs), ctimeMs: coarse(st.ctimeMs) };
    };
    try {
      const reader = new RunRecordReader(dir);
      reader.scan();
      writeFileSync(join(runs, 'a.json'), JSON.stringify(rec('a', { lastEvent: 'two' }), null, 2));
      unlinkSync(join(runs, 'b.json'));
      writeRunRecord(dir, rec('c'));
      const now = reader.scan().records;
      assert.deepEqual(now.map((r) => r.runId).sort(), ['a', 'c']);
      assert.equal(now.find((r) => r.runId === 'a')!.lastEvent, 'two');
    } finally {
      patch.statSync = real;
    }
  });

  it('lists the folder again after a listing that failed', () => {
    const dir = state();
    writeRunRecord(dir, rec('a'));
    const reader = new RunRecordReader(dir, later);
    const real = fs.readdirSync;
    fs.readdirSync = (() => { throw new Error('EMFILE'); }) as unknown as typeof fs.readdirSync;
    try {
      assert.deepEqual(reader.scan().records, []);
    } finally {
      fs.readdirSync = real;
    }
    assert.equal(reader.scan().records.length, 1);
  });
});

function usage(session: string, id: string, input: number, model = 'claude-haiku-4-5'): string {
  return JSON.stringify({ type: 'assistant', sessionId: session, timestamp: '2026-11-14T10:00:00Z', requestId: `r-${id}`,
    message: { id: `m-${id}`, model, usage: { input_tokens: input, output_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 5 } } }) + '\n';
}

/** Sessions spread over several files, whose file times run against the scan order. */
function history() {
  const home = state();
  const proj = join(home, '.claude', 'projects', 'p');
  const files: string[] = [];
  for (let i = 0; i < 6; i++) {
    const sid = `s-${i}`;
    mkdirSync(join(proj, sid, 'subagents'), { recursive: true });
    for (const [n, f] of [join(proj, `${sid}.jsonl`), join(proj, sid, 'subagents', 'agent-1.jsonl')].entries()) {
      writeFileSync(f, usage(sid, `${i}-${n}`, 1_111 * (i + 1) + n, n === 0 ? 'claude-haiku-4-5' : 'claude-opus-4-5'));
      utimesSync(f, T0 / 1000 + i * 100 + n, T0 / 1000 + i * 100 + n);
      files.push(f);
    }
  }
  return { home, files, scan: scanOptionsForRoot(home) };
}

describe('ach dash rows', () => {
  it('a refresh with nothing new parses no transcript and draws the same frame as a full read', async () => {
    const h = history();
    writeRunRecord(h.home, rec('owned', { sessionId: 's-2' }));
    let now = T0;
    const rows = new DashRows(h.home, false, h.scan);
    const draw = (rs: RunRecord[]) => frame(rs, h.home, true, 160, false);
    const full = async () => { const { records } = scanRunRecords(h.home); return [...records, ...await transcriptView(h.home, records, h.scan)]; };
    const first = (await rows.read(() => now)).records;
    assert.equal(first.length, 6, 'one owned run, five transcript sessions');
    assert.deepEqual(first.map((r) => r.runId), (await full()).map((r) => r.runId), 'same rows in the same order');
    assert.equal(draw(first), draw(await full()));
    const parsed = rows.transcripts.parseCount;
    assert.equal(parsed, 12);
    for (let i = 0; i < 3; i++) { now += 31_000; await rows.read(() => now); }
    assert.equal(rows.transcripts.parseCount, parsed, 'unchanged transcripts are not read again');

    appendFileSync(h.files[0]!, usage('s-0', 'late', 9));
    now += 1_000;
    await rows.read(() => now);
    assert.equal(rows.transcripts.parseCount, parsed, 'nothing is looked at before the 30s are up');
    now += 31_000;
    const fresh = (await rows.read(() => now)).records;
    assert.equal(rows.transcripts.parseCount, parsed + 1, 'only the changed transcript');
    assert.equal(draw(fresh), draw(await full()));
  });

  it('a transcript that becomes readable shows up', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    const h = history();
    fs.chmodSync(h.files[0]!, 0o000);
    fs.chmodSync(h.files[1]!, 0o000);
    let now = T0;
    const rows = new DashRows(h.home, false, h.scan);
    assert.equal((await rows.read(() => now)).records.length, 5);
    fs.chmodSync(h.files[0]!, 0o644);
    now += 31_000;
    assert.equal((await rows.read(() => now)).records.length, 6);
  });

  it('the skipped count stays when the transcripts cannot be read', async () => {
    const h = history();
    writeFileSync(join(h.home, 'runs', 'bad.json'), '{ nope');
    const rows = new DashRows(h.home, false, h.scan);
    rows.transcripts.update = () => Promise.reject(new Error('no folder'));
    const got = await rows.read();
    assert.deepEqual(got.records, []);
    assert.equal(got.skipped.length, 1);
  });

  it('the live screen itself reads nothing again', () => {
    const h = history();
    for (let i = 0; i < 5; i++) writeRunRecord(h.home, rec(`run-${i}`));
    const out = join(h.home, 'counts.json');
    const src = (p: string) => JSON.stringify(new URL(`../src/${p}`, import.meta.url).href);
    // A real `ach dash` loop with a terminal faked, on a clock 100 times as
    // fast, so each redraw is also due a transcript refresh.
    writeFileSync(join(h.home, 'child.mjs'), `
      import fs from 'node:fs';
      const start = Date.now(), wall = Date.now;
      Date.now = () => start + (wall() - start) * 100;
      const real = fs.readFileSync; let reads = 0;
      fs.readFileSync = (f, ...a) => { if (typeof f === 'string' && /runs.[^/]*json$/.test(f)) reads++; return real(f, ...a); };
      const { TranscriptIndex } = await import(${src('cli/transcript-view.ts')});
      const { cmdDash } = await import(${src('cli/dash.ts')});
      const update = TranscriptIndex.prototype.update; let index, passes = 0;
      TranscriptIndex.prototype.update = async function (o) { index = this; await update.call(this, o); passes++; };
      Object.defineProperty(process.stdout, 'isTTY', { value: true });
      const mark = () => ({ reads, passes, parsed: index?.parseCount });
      void cmdDash(['--all', '--no-help', '--state-dir', ${JSON.stringify(h.home)}]);
      const until = async (n) => { for (let i = 0; i < 400 && passes < n; i++) await new Promise((r) => setTimeout(r, 25)); };
      await until(2); const a = mark(); await until(5); const b = mark();
      fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ a, b }));
      process.emit('SIGTERM');
    `);
    const bun = process.versions.bun !== undefined;
    const p = spawnSync(process.execPath, [...(bun ? [] : ['--import', 'tsx']), join(h.home, 'child.mjs')], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
      // Nothing inherited: a variable such as COPILOT_HOME would point it at real history.
      env: { PATH: process.env.PATH ?? '', TMPDIR: tmpdir(), HOME: h.home, NO_COLOR: '1' },
    });
    assert.ok(fs.existsSync(out), p.stderr);
    const { a, b } = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(b.passes, 5);
    assert.equal(a.parsed, 12);
    assert.equal(b.parsed, 12, 'no transcript is parsed again');
    assert.equal(b.reads, a.reads, 'no run record is read again');
    assert.match(p.stdout, /s-0|run-0/);
  });

  it('--state-only never looks at transcripts', async () => {
    const h = history();
    const rows = new DashRows(h.home, true, h.scan);
    assert.deepEqual((await rows.read()).records, []);
    assert.equal(rows.transcripts.parseCount, 0);
  });

  it('prices again when the price override file changes', async () => {
    const h = history();
    const file = join(h.home, 'prices.json');
    const before = process.env[PRICING_OVERRIDE_ENV];
    const write = (n: number) => writeFileSync(file, JSON.stringify({ 'claude-haiku-4-5': { input: n, output: n, cacheRead: n, cacheWrite: n } }, null, n));
    try {
      process.env[PRICING_OVERRIDE_ENV] = file;
      write(1);
      const idx = new TranscriptIndex(h.home, h.scan);
      await idx.update();
      const cost = async () => (await idx.rows([])).map((r) => r.totals!.costUsd);
      const old = await cost();
      write(4);
      await idx.update();
      assert.notDeepEqual(await cost(), old);
      const fresh = await transcriptView(h.home, [], h.scan);
      assert.deepEqual((await idx.rows([])).map((r) => r.totals!.costUsd.toFixed(9)), fresh.map((r) => r.totals!.costUsd.toFixed(9)));
    } finally {
      if (before === undefined) delete process.env[PRICING_OVERRIDE_ENV];
      else process.env[PRICING_OVERRIDE_ENV] = before;
    }
  });

  it('a fresh stamp in whole seconds is not kept, one with finer times is', () => {
    const st = { ino: 1, size: 5, mtimeMs: T0, ctimeMs: T0 };
    assert.equal(fileStampOf(st, T0 + 900).settled, false);
    assert.equal(fileStampOf(st, T0 + 5_000).settled, true);
    assert.equal(fileStampOf({ ...st, ctimeMs: T0 + 0.25 }, T0 + 900).settled, true);
  });

  it('retryUnread reads a file again while it gives only a warning', async () => {
    const home = state();
    const threads = join(home, '.local/share/amp/threads');
    mkdirSync(threads, { recursive: true });
    writeFileSync(join(threads, 'thread.json'), '{ half');
    const idx = new TranscriptIndex(home, scanOptionsForRoot(home));
    await idx.update({ retryUnread: true });
    await idx.update({ retryUnread: true });
    assert.equal(idx.parseCount, 2);
    await idx.update();
    await idx.update();
    assert.equal(idx.parseCount, 3, 'without the option it is read once');
  });
});

const ev = (n: number): AgentEvent => ({ type: 'text', agent: 'claude', sessionId: 's', timestamp: T0 + n, text: `line ${n} é` }) as unknown as AgentEvent;
const line = (n: number): string => JSON.stringify(ev(n)) + '\n';

describe('live run page tail', () => {
  function live() {
    const dir = state();
    const raw = join(dir, 'raw', 'live.jsonl');
    writeFileSync(raw, line(1) + line(2));
    writeRunRecord(dir, rec('live', { rawTranscript: raw, status: 'running', updatedAt: Date.now() }));
    const hub = new RunEventHub(dir);
    return { dir, raw, hub, tail: hub.tailTranscript('live') };
  }

  it('reads each byte once and hands out what readTranscript would add', async () => {
    const { raw, hub, tail } = live();
    assert.deepEqual(tail.next().events, [ev(1), ev(2)]);
    const start = tail.bytesRead;
    assert.equal(start, fs.statSync(raw).size);
    for (let i = 0; i < 5; i++) assert.deepEqual(tail.next().events, []);
    assert.equal(tail.bytesRead, start, 'a quiet transcript costs no bytes');
    appendFileSync(raw, line(3));
    assert.deepEqual(tail.next().events, [ev(3)]);
    const cost = tail.bytesRead - start - Buffer.byteLength(line(3));
    assert.ok(cost >= 0 && cost <= 256, 'the new bytes, plus a short check that the old ones are still there');
    assert.deepEqual(await hub.readTranscript('live'), [ev(1), ev(2), ev(3)]);
  });

  it('a line written in pieces, split inside a character, comes once and whole', () => {
    const { raw, tail } = live();
    tail.next();
    const bytes = Buffer.from(line(3));
    const cut = bytes.indexOf(0xc3) + 1;
    appendFileSync(raw, bytes.subarray(0, cut));
    assert.deepEqual(tail.next().events, []);
    appendFileSync(raw, bytes.subarray(cut, bytes.length - 1));
    assert.deepEqual(tail.next().events, [ev(3)], 'a last line counts without its newline');
    appendFileSync(raw, '\n' + line(4));
    assert.deepEqual(tail.next().events, [ev(4)], 'and is not repeated once the newline is there');
  });

  it('a transcript that shrinks, is replaced or is gone for a while repeats nothing', () => {
    const { raw, tail } = live();
    tail.next();
    truncateSync(raw, Buffer.byteLength(line(1)));
    assert.deepEqual(tail.next().events, []);
    appendFileSync(raw, line(2) + line(3));
    assert.deepEqual(tail.next().events, [ev(3)]);
    writeFileSync(`${raw}.new`, [1, 2, 3, 4].map(line).join(''));
    renameSync(`${raw}.new`, raw);
    assert.deepEqual(tail.next().events, [ev(4)]);
    renameSync(raw, `${raw}.away`);
    assert.deepEqual(tail.next().events, []);
    renameSync(`${raw}.away`, raw);
    appendFileSync(raw, line(5));
    assert.deepEqual(tail.next().events, [ev(5)]);
  });

  it('a transcript rewritten in place is counted anew, whatever its size', () => {
    const { raw, tail } = live();
    tail.next();
    const long = (n: number, pad: number) => JSON.stringify({ ...ev(n), text: 'x'.repeat(pad) }) + '\n';
    writeFileSync(raw, long(1, 500) + line(2) + line(3)); // longer, same inode
    assert.deepEqual(tail.next().events, [ev(3)]);
    const size = fs.statSync(raw).size;
    const head = line(1) + line(2) + line(3) + line(4);
    writeFileSync(raw, head + long(5, size - Buffer.byteLength(head) - Buffer.byteLength(long(5, 0)))); // same size
    assert.equal(fs.statSync(raw).size, size);
    assert.deepEqual(tail.next().events.map((e) => (e as { timestamp: number }).timestamp), [T0 + 4, T0 + 5]);
  });

  it('a rewrite is still noticed when the file could not be opened at first', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
    const { raw, tail } = live();
    tail.next();
    writeFileSync(raw, JSON.stringify({ ...ev(1), text: 'x'.repeat(500) }) + '\n' + line(2) + line(3));
    fs.chmodSync(raw, 0o000);
    assert.deepEqual(tail.next().events, []);
    fs.chmodSync(raw, 0o644);
    assert.deepEqual(tail.next().events, [ev(3)]);
  });

  it('a socket on a live run gets backlog, new events and the end without a full re-read', async () => {
    const { dir, raw } = live();
    const real = RunEventHub.prototype.readTranscript;
    let full = 0;
    RunEventHub.prototype.readTranscript = function (...a) { full++; return real.apply(this, a); };
    const realTail = RunEventHub.prototype.tailTranscript;
    const tails: RunTranscriptTail[] = [];
    RunEventHub.prototype.tailTranscript = function (id) { const t = realTail.call(this, id); tails.push(t); return t; };
    const server = await startWebServer({ port: 0, host: '127.0.0.1', token: 't', stateDir: dir });
    const got: Array<{ type: string; events?: unknown[]; event?: { timestamp: number } }> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws?runId=live&token=t`);
    ws.on('message', (m) => got.push(JSON.parse(String(m))));
    const until = async (done: () => boolean) => {
      for (const end = Date.now() + 8_000; !done(); ) {
        assert.ok(Date.now() < end, `timed out with ${JSON.stringify(got.map((g) => g.type))}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    try {
      await until(() => got.some((g) => g.type === 'backlog'));
      appendFileSync(raw, line(3));
      await until(() => got.some((g) => g.type === 'event'));
      // The last event and the end of the run land together: the event still comes first.
      appendFileSync(raw, line(4));
      writeRunRecord(dir, rec('live', { rawTranscript: raw }));
      await until(() => got.some((g) => g.type === 'end'));
      assert.deepEqual(got.map((g) => g.type), ['record', 'backlog', 'event', 'event', 'end']);
      assert.equal(got[1]!.events!.length, 2);
      assert.deepEqual(got.slice(2, 4).map((g) => g.event!.timestamp), [T0 + 3, T0 + 4]);
      assert.equal(full, 0);
      assert.equal(tails.length, 1, 'one reader for the whole visit');
      assert.ok(tails[0]!.bytesRead <= fs.statSync(raw).size + 2 * 256);
    } finally {
      ws.close();
      await server.close();
      RunEventHub.prototype.readTranscript = real;
      RunEventHub.prototype.tailTranscript = realTail;
    }
  });
});

describe('JsonlTail (desks stream)', () => {
  it('starts at the end, skips bad lines and starts over when the file shrinks', () => {
    const file = join(state(), 'm.jsonl');
    writeFileSync(file, '{"n":1}\n');
    const tail = new JsonlTail(file);
    assert.deepEqual(tail.read(), []);
    appendFileSync(file, '{"n":2}\nnope\n\n{"n":');
    assert.deepEqual(tail.read(), [{ n: 2 }]);
    appendFileSync(file, '3}\n');
    assert.deepEqual(tail.read(), [{ n: 3 }]);
    writeFileSync(file, '{"n":4}\n');
    assert.deepEqual(tail.read(), [{ n: 4 }]);
  });
});

import { fileURLToPath } from "node:url";
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { GeminiAdapter, GEMINI_CAPABILITIES, geminiModelTokens, parseGeminiLine } from '../src/adapters/gemini.ts';
import { createDriver } from '../src/core/driver.ts';
import { listRunRecords } from '../src/core/registry.ts';
import { measureTranscripts } from '../src/bakeoff/measure.ts';
import type { CanonicalEvent } from '../src/adapters/types.ts';
import { FakeChild, fakeSpawnFn, splitMidFirstLine, type FakeSpawnCall } from './helpers/fake-child.ts';

const FIXTURE = readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/gemini-session.ndjson'), 'utf8');

async function collect(handle: { events: AsyncIterable<CanonicalEvent>; wait(): Promise<number> }) {
  const events: CanonicalEvent[] = [];
  for await (const event of handle.events) events.push(event);
  const code = await handle.wait();
  return { events, code };
}

describe('gemini capabilities', () => {
  it('declares headless/streaming/resume with ACP and tmux fallback', () => {
    assert.deepEqual(new GeminiAdapter().capabilities, {
      headless: true,
      streaming: true,
      resume: true,
      acp: true,
      tmuxFallback: true,
    });
    assert.equal(new GeminiAdapter().id, 'gemini');
    assert.deepEqual(GEMINI_CAPABILITIES, new GeminiAdapter().capabilities);
  });
});

describe('gemini parseGeminiLine (recorded NDJSON)', () => {
  const events = FIXTURE.trim().split('\n').flatMap((line) => parseGeminiLine(line));

  it('maps init to a session event', () => {
    assert.deepEqual(events[0], { type: 'session', sessionId: 'sess-g-9f31c2' });
  });

  it('maps tool_use/tool_result to tool start + result events', () => {
    const toolEvents = events.filter((e) => e.type === 'tool') as Extract<
      CanonicalEvent,
      { type: 'tool' }
    >[];
    assert.equal(toolEvents.length, 2);
    assert.deepEqual(toolEvents[0], {
      type: 'tool',
      toolName: 'read_file',
      phase: 'start',
      toolCallId: 'toolu_1',
      input: { path: 'notes.txt' },
    });
    assert.deepEqual(toolEvents[1], {
      type: 'tool',
      toolName: 'read_file',
      phase: 'result',
      toolCallId: 'toolu_1',
      output: 'hello world',
      status: 'success',
    });
  });

  it('maps message content blocks to a message event', () => {
    const message = events.find((e) => e.type === 'message' && !('response' in e)) as Extract<
      CanonicalEvent,
      { type: 'message' }
    >;
    assert.deepEqual(message, { type: 'message', role: 'assistant', text: "Done: notes.txt contains 'hello world'." });
  });

  it('extracts a CanonicalTokenRecord from result.stats with stats.input winning over the derived fallback', () => {
    // Fixture: input_tokens=2000, cached=700 → derived fallback would be 1300,
    // but the CLI's explicit input slice is 1250 and MUST win.
    const usage = events.find((e) => e.type === 'usage') as Extract<CanonicalEvent, { type: 'usage' }>;
    assert.deepEqual(usage.tokens, {
      inputTokens: 1250,
      cacheReadTokens: 700,
      cacheWriteTokens: 0,
      // #314: explicit thoughts are counted inside output (300 + 100).
      outputTokens: 400,
      reasoningTokens: 100,
      totalTokens: 3105,
      durationMs: 5432,
      raw: {
        total_tokens: 3105,
        input_tokens: 2000,
        output_tokens: 300,
        cached: 700,
        input: 1250,
        thoughts: 100,
        duration_ms: 5432,
      },
    });
  });

  it('derives uncached input as input_tokens − cached when stats.input is absent', () => {
    const [usage] = parseGeminiLine(
      JSON.stringify({
        type: 'result',
        status: 'success',
        stats: { total_tokens: 2200, input_tokens: 2000, output_tokens: 200, cached: 700 },
      }),
    ) as Extract<CanonicalEvent, { type: 'usage' }>[];
    assert.equal(usage.tokens.inputTokens, 1300);
    assert.equal(usage.tokens.cacheReadTokens, 700);
    assert.equal(usage.tokens.cacheWriteTokens, 0);
    assert.equal(usage.tokens.outputTokens, 200);
    assert.equal(usage.tokens.reasoningTokens, null);
    assert.equal(usage.tokens.durationMs, null);
  });

  it('emits result.response as a message and non-success status as an error', () => {
    const events = parseGeminiLine(
      JSON.stringify({ type: 'result', status: 'error', error: { message: 'quota exceeded' }, stats: undefined }),
    );
    assert.deepEqual(events, [{ type: 'error', message: 'quota exceeded' }]);
  });

  it('ignores unknown event types and throws on malformed JSON', () => {
    assert.deepEqual(parseGeminiLine(JSON.stringify({ type: 'totally_new', x: 1 })), []);
    assert.throws(() => parseGeminiLine('{{'));
  });
});

describe('gemini spawn integration (fake child, real plumbing)', () => {
  it('runs `gemini -p <prompt> --output-format stream-json --approval-mode yolo`', async () => {
    const child = new FakeChild();
    const calls: FakeSpawnCall[] = [];
    const adapter = new GeminiAdapter({ spawnFn: fakeSpawnFn(child, calls) });
    const handle = adapter.spawn('read notes.txt');
    const collected = collect(handle);

    const [head, tail] = splitMidFirstLine(FIXTURE);
    child.writeStdout(head);
    child.writeStderr('gemini: loading extensions…\n');
    child.writeStdout(tail);
    child.close(0);

    const { events, code } = await collected;
    assert.equal(code, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, 'gemini');
    assert.deepEqual(calls[0]!.args, [
      '-p',
      'read notes.txt',
      '--output-format',
      'stream-json',
      '--approval-mode',
      'yolo',
    ]);

    const types = events.map((e) => e.type);
    // stderr preceded the first complete stdout line; init still leads all
    // stdout-derived events.
    const firstStdoutEvent = events[types.findIndex((t) => t !== 'progress')];
    assert.equal(firstStdoutEvent!.type, 'session', 'init leads stdout-derived events');
    assert.ok(types.includes('progress'));
    assert.ok(types.includes('usage'), 'usage extracted despite mid-line chunk boundary');
    assert.equal(child.stdinEnded, true);
  });

  it('resume runs `gemini -r <sessionId> -p <prompt> …`', async () => {
    const child = new FakeChild();
    const calls: FakeSpawnCall[] = [];
    const adapter = new GeminiAdapter({ spawnFn: fakeSpawnFn(child, calls) });
    const handle = adapter.resume('sess-g-9f31c2', 'continue');
    const collected = collect(handle);
    child.writeStdout(FIXTURE);
    child.close(0);
    await collected;
    assert.deepEqual(calls[0]!.args, [
      '-r',
      'sess-g-9f31c2',
      '-p',
      'continue',
      '--output-format',
      'stream-json',
      '--approval-mode',
      'yolo',
    ]);
  });

  it('surfaces a non-zero exit as an error event and resolves wait() with the code', async () => {
    const child = new FakeChild();
    const adapter = new GeminiAdapter({ spawnFn: fakeSpawnFn(child) });
    const { events, code } = await collect((() => {
      const h = adapter.spawn('boom');
      child.writeStdout(FIXTURE);
      child.close(2);
      return h;
    })());
    assert.equal(code, 2);
    const error = events.find((e) => e.type === 'error') as Extract<CanonicalEvent, { type: 'error' }>;
    assert.match(error.message, /exited with code 2/);
  });

  it('abort kills the child with SIGTERM', async () => {
    const child = new FakeChild();
    const adapter = new GeminiAdapter({ spawnFn: fakeSpawnFn(child) });
    const handle = adapter.spawn('long running');
    const collected = collect(handle);
    await new Promise((r) => setTimeout(r, 0));
    adapter.abort();
    assert.deepEqual(child.signals, ['SIGTERM']);
    child.close(null, 'SIGTERM');
    const { code } = await collected;
    assert.equal(code, -1);
  });
});

describe('gemini launch (driver contract)', () => {
  it('launch() yields canonical events and wait() resolves success on exit 0', async () => {
    const child = new FakeChild();
    const calls: FakeSpawnCall[] = [];
    const adapter = new GeminiAdapter({ spawnFn: fakeSpawnFn(child, calls) });

    const launchPromise = adapter.launch({ prompt: 'read notes.txt', model: 'gemini-3-pro' });
    child.writeStdout(FIXTURE);
    child.close(0);
    const handle = await launchPromise;

    const events: { type: string; [key: string]: unknown }[] = [];
    for await (const event of handle.attach()) {
      events.push(event as { type: string; [key: string]: unknown });
    }
    assert.equal(await handle.wait(), 'success');

    assert.deepEqual(calls[0]!.args, [
      '-p',
      'read notes.txt',
      '--output-format',
      'stream-json',
      '--approval-mode',
      'yolo',
      '-m',
      'gemini-3-pro',
    ]);
    assert.equal(handle.sessionId, 'sess-g-9f31c2');

    const types = events.map((e) => e.type);
    assert.equal(types[0], 'session');
    assert.ok(types.includes('message'));
    assert.ok(types.includes('tool_call'));
    assert.ok(types.includes('tool_result'));
    assert.ok(types.includes('usage'));

    const usage = events.find((e) => e.type === 'usage')!.usage as Record<string, number>;
    // stats.input (1250) is the uncached slice; cached (700) is cacheRead.
    assert.equal(usage.inputTokens, 1250);
    assert.equal(usage.cacheReadTokens, 700);
    assert.equal(usage.cacheWriteTokens, 0);
    // #314: thoughts are counted inside output (300 visible + 100 thoughts).
    assert.equal(usage.outputTokens, 400);
    assert.equal(usage.reasoningTokens, 100);
  });

  it('launch() maps resume onto `-r <id>` and wait() resolves error on non-zero exit', async () => {
    const child = new FakeChild();
    const calls: FakeSpawnCall[] = [];
    const adapter = new GeminiAdapter({ spawnFn: fakeSpawnFn(child, calls) });

    const launchPromise = adapter.launch({ prompt: 'continue', resume: 'sess-g-9f31c2' });
    child.close(2);
    const handle = await launchPromise;
    assert.deepEqual(calls[0]!.args.slice(0, 2), ['-r', 'sess-g-9f31c2']);
    assert.equal(await handle.wait(), 'error');
  });
});

// #314: gemini's result.stats.models breakdown. Synthetic fixture (no real
// prompts, paths or ids); the four model entries carry the four shapes seen in
// real stream-json result lines.
const MODELS_FIXTURE = readFileSync(
  join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/gemini/stream-models-thoughts.ndjson'),
  'utf8',
);
/** Sum of every model's total_tokens in the fixture: gemini's own count. */
const MODELS_TOTAL = 120000 + 50000 + 26000 + 2500;

describe('gemini per-model stats (#314)', () => {
  it('folds each model on its total_tokens: thoughts are the remainder, inside output', () => {
    // input_tokens includes cached (builder): 120000 - 4000 - 60000 - 50000 = 6000 thoughts.
    assert.deepEqual(
      geminiModelTokens('b', { total_tokens: 120000, input_tokens: 110000, output_tokens: 4000, cached: 60000, input: 50000 }),
      { model: 'b', input: 50000, cacheRead: 60000, output: 10000, reasoning: 6000, total: 120000 },
    );
    // input_tokens < cached (utility model, input reported as 0): uncached input is input_tokens.
    assert.deepEqual(
      geminiModelTokens('a', { total_tokens: 50000, input_tokens: 9000, output_tokens: 500, cached: 40000, input: 0 }),
      { model: 'a', input: 9000, cacheRead: 40000, output: 1000, reasoning: 500, total: 50000 },
    );
    // Slices add up to more than total_tokens: uncached input clamped to what is left, no thoughts.
    assert.deepEqual(
      geminiModelTokens('o', { total_tokens: 26000, input_tokens: 11000, output_tokens: 300, cached: 16000, input: 0 }),
      { model: 'o', input: 9700, cacheRead: 16000, output: 300, reasoning: 0, total: 26000 },
    );
    // No cache, small remainder.
    assert.deepEqual(
      geminiModelTokens('c', { total_tokens: 2500, input_tokens: 1500, output_tokens: 50, cached: 0, input: 1500 }),
      { model: 'c', input: 1500, cacheRead: 0, output: 1000, reasoning: 950, total: 2500 },
    );
    // No total_tokens: an explicit thoughts count is used as is.
    assert.deepEqual(
      geminiModelTokens('t', { input_tokens: 100, output_tokens: 10, cached: 40, thoughts: 5 }),
      { model: 't', input: 60, cacheRead: 40, output: 15, reasoning: 5, total: 115 },
    );
  });

  it('the usage event sums every model, keeps raw verbatim and carries the per-model split', () => {
    const resultLine = MODELS_FIXTURE.trim().split('\n').at(-1)!;
    const [usage] = parseGeminiLine(resultLine).filter((e) => e.type === 'usage') as Extract<CanonicalEvent, { type: 'usage' }>[];
    const t = usage!.tokens as typeof usage.tokens & { extra?: { perModel?: { model: string; total: number }[] } };
    assert.equal(t.inputTokens, 50000 + 9000 + 9700 + 1500);
    assert.equal(t.cacheReadTokens, 116000);
    assert.equal(t.cacheWriteTokens, 0);
    assert.equal(t.outputTokens, 10000 + 1000 + 300 + 1000);
    assert.equal(t.reasoningTokens, 6000 + 500 + 950);
    assert.equal(t.totalTokens, MODELS_TOTAL);
    assert.equal(t.inputTokens + t.cacheReadTokens + t.outputTokens, MODELS_TOTAL);
    assert.deepEqual(
      t.extra?.perModel?.map((m) => [m.model, m.total]),
      [['gem-builder', 120000], ['gem-util-a', 50000], ['gem-util-b', 26000], ['gem-util-c', 2500]],
    );
    assert.deepEqual(t.raw, JSON.parse(resultLine).stats);
  });

  it("the run record's totals equal gemini's own per-model total_tokens", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'gemini-314-state-'));
    const child = new FakeChild();
    const driver = createDriver({ adapters: { gemini: new GeminiAdapter({ spawnFn: fakeSpawnFn(child) }) }, stateDir, registry: { stateDir } });
    const running = driver.run('gemini', { prompt: 'fixture prompt' });
    setTimeout(() => {
      child.writeStdout(MODELS_FIXTURE);
      child.close(0);
    }, 10);
    await running;
    const [rec] = listRunRecords(stateDir);
    const t = rec!.totals!;
    // On main the record said 51500 + 4850 + 116000 = 172350: thoughts and the
    // utility models' uncached input were dropped.
    assert.equal(t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens, MODELS_TOTAL);
    assert.equal(t.outputTokens, 12300);
  });

  it("the run record and the bakeoff token measure agree on the run's own raw log (#313 x #314)", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'gemini-314-pin-'));
    const child = new FakeChild();
    const driver = createDriver({ adapters: { gemini: new GeminiAdapter({ spawnFn: fakeSpawnFn(child) }) }, stateDir, registry: { stateDir } });
    const started = Date.now();
    const running = driver.run('gemini', { prompt: 'fixture prompt' });
    setTimeout(() => {
      child.writeStdout(MODELS_FIXTURE);
      child.close(0);
    }, 10);
    await running;
    const [rec] = listRunRecords(stateDir);
    assert.ok(rec?.rawTranscript, 'the run wrote a raw log');
    const m = measureTranscripts({
      agent: 'gemini',
      runId: rec.runId,
      sessionId: rec.sessionId ?? undefined,
      rawTranscript: rec.rawTranscript,
      cwd: stateDir,
      startedAt: started - 1000,
      endedAt: Date.now() + 1000,
      geminiDir: join(stateDir, 'no-gemini-chats'),
    });
    assert.ok(m, 'the measure read the raw log');
    assert.equal(m.source, 'ach-raw');
    const t = rec.totals!;
    assert.equal(t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens, m.total);
    assert.equal(m.total, MODELS_TOTAL);
  });
});

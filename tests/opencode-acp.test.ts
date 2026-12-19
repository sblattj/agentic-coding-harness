import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { OpenCodeAdapter, type OpenCodeAdapterOptions } from '../src/adapters/opencode.ts';
import { OPENCODE_ACP_ARGS } from '../src/adapters/opencode-acp.ts';
import { opencodeConfigFromFlags } from '../src/cli/ach.ts';
import { RunSpecSchema, type AgentEvent, type RunSpec } from '../src/core/types.ts';
import type { ChildProcessLike, SpawnFn } from '../src/adapters/shared.ts';

// opencode over the generic ACP client (#329). Every run drives the fake
// server, which replays the REAL opencode 1.19.0 recording; the real CLI is
// never called.

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = join(HERE, '..');
const RECORDING = join(HERE, 'fixtures/opencode/acp-prompt-1.19.0.jsonl');
const SERVER = join(HERE, 'fixtures/opencode/fake-opencode-acp.ts');
const TMP = mkdtempSync(join(tmpdir(), 'opencode-acp-'));
const isBun = (process.versions as { bun?: string }).bun !== undefined;

// Expectations come from the recording itself, not hand-copied values.
const recordedLines = readFileSync(RECORDING, 'utf8').split('\n');
const recorded = recordedLines
  .filter((l) => l.trim() && !l.startsWith('# ') && !l.startsWith('>> '))
  .map((l) => JSON.parse(l) as Record<string, any>);
const newResult = recorded.find((m) => m.result?.sessionId)!.result;
const promptResult = recorded.find((m) => m.result?.stopReason !== undefined)!.result;
const recordedText = recorded
  .filter((m) => m.params?.update?.sessionUpdate === 'agent_message_chunk')
  .map((m) => m.params.update.content.text)
  .join('');

interface Harness {
  spawnFn: SpawnFn;
  command: string;
  argv: string[];
  log: string;
}

function harness(): Harness {
  const log = join(TMP, `stdin-${Math.random().toString(36).slice(2)}.log`);
  const h: Harness = { spawnFn: () => ({}) as ChildProcessLike, command: '', argv: [], log };
  h.spawnFn = (command, args, spawnOpts) => {
    h.command = command;
    h.argv = args;
    const child = spawn(process.execPath, isBun ? [SERVER, ...args] : ['--import', 'tsx', SERVER, ...args], {
      ...spawnOpts,
      cwd: REPO_ROOT,
      env: { ...process.env, FAKE_ACP_STDIN_LOG: log },
      shell: false,
    });
    return child as unknown as ChildProcessLike;
  };
  return h;
}

function methods(log: string): string[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => (JSON.parse(l) as { method?: string }).method ?? '<response>');
}

function sent(log: string, method: string): Record<string, any> | undefined {
  if (!existsSync(log)) return undefined;
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, any>)
    .find((m) => m.method === method);
}

async function run(
  spec: Partial<RunSpec> = {},
  opts: Partial<OpenCodeAdapterOptions> = {},
): Promise<{ events: AgentEvent[]; status: string; sessionId: string | undefined; h: Harness }> {
  const h = harness();
  const adapter = new OpenCodeAdapter({ command: 'opencode-test', spawnFn: h.spawnFn, ...opts });
  const handle = await adapter.launch({ prompt: 'reply with the word ok', cwd: TMP, ...spec } as RunSpec);
  const events: AgentEvent[] = [];
  for await (const e of handle.attach()) events.push(e);
  const status = await handle.wait();
  return { events, status, sessionId: handle.sessionId, h };
}

const ofType = (events: AgentEvent[], t: string): AgentEvent[] => events.filter((e) => e.type === t);

describe('the opencode 1.19.0 ACP recording', () => {
  it('is a real, scrubbed recording of one trivial turn', () => {
    assert.match(recordedLines[0]!, /^# REAL recording: `opencode acp` from opencode 1\.19\.0/);
    assert.equal(promptResult.stopReason, 'end_turn');
    assert.equal(recordedText, 'ok');
    const raw = readFileSync(RECORDING, 'utf8');
    assert.ok(!/\/Users\/|\/home\//.test(raw), 'no home paths');
  });

  it('carries no token_usage although session.tokenUsage was advertised: usage is the prompt result', () => {
    const init = recordedLines.find((l) => l.startsWith('>> ') && l.includes('"initialize"'))!;
    assert.deepEqual(JSON.parse(init.slice(3)).params.clientCapabilities.session, { tokenUsage: {} });
    const kinds = recorded.map((m) => m.params?.update?.sessionUpdate).filter(Boolean);
    assert.ok(!kinds.includes('token_usage'));
    assert.ok(kinds.includes('usage_update'));
    assert.equal(typeof promptResult.usage.inputTokens, 'number');
  });
});

describe('OpenCodeAdapter over ACP (#329)', () => {
  it('RunSpec.opencode.transport acp runs `opencode acp` through the generic client on the recording', async () => {
    const { events, status, sessionId, h } = await run({ opencode: { transport: 'acp' } } as Partial<RunSpec>);
    assert.equal(status, 'success');
    assert.equal(h.command, 'opencode-test');
    assert.deepEqual(h.argv, ['acp']);
    assert.deepEqual(OPENCODE_ACP_ARGS, ['acp']);
    assert.deepEqual(methods(h.log), ['initialize', 'session/new', 'session/prompt']);
    assert.equal(sessionId, newResult.sessionId);
    assert.deepEqual(ofType(events, 'error'), []);
    assert.ok(events.every((e) => (e as { agent?: string }).agent === 'opencode'));
    const text = ofType(events, 'message')
      .map((e) => (e as { content: string }).content)
      .join('');
    assert.equal(text, recordedText);
  });

  it('asks for UNSTABLE token_usage in initialize, keeping fs and terminal off', async () => {
    const { h } = await run({ opencode: { transport: 'acp' } } as Partial<RunSpec>);
    const caps = sent(h.log, 'initialize')!.params.clientCapabilities;
    assert.deepEqual(caps.session, { tokenUsage: {} });
    assert.deepEqual(caps.fs, { readTextFile: false, writeTextFile: false });
    assert.equal(caps.terminal, false);
  });

  it('token usage is the recorded prompt-result usage, counted once', async () => {
    const { events } = await run({ opencode: { transport: 'acp' } } as Partial<RunSpec>);
    const usage = ofType(events, 'usage') as Array<{ usage: { inputTokens: number; outputTokens: number; extra?: Record<string, unknown> } }>;
    assert.equal(usage.length, 1);
    assert.equal(usage[0]!.usage.inputTokens, promptResult.usage.inputTokens);
    assert.equal(usage[0]!.usage.outputTokens, promptResult.usage.outputTokens);
    assert.equal(usage[0]!.usage.extra?.source, 'acp');
  });

  it('the adapter-level transport option selects ACP when the spec says nothing', async () => {
    const { status, h } = await run({}, { transport: 'acp' });
    assert.equal(status, 'success');
    assert.deepEqual(h.argv, ['acp']);
  });

  it('the spec wins over the adapter option (headless spec on an acp adapter stays headless)', async () => {
    const { h } = await run({ opencode: { transport: 'headless' } } as Partial<RunSpec>, { transport: 'acp' });
    assert.equal(h.argv[0], 'run');
  });

  it('headless stays the default: no transport anywhere runs `opencode run`', async () => {
    const { h } = await run();
    assert.equal(h.argv[0], 'run');
    assert.deepEqual(methods(h.log), []);
  });

  it('a model is applied through the session model config option before the prompt', async () => {
    const want = newResult.configOptions.find((o: { id: string }) => o.id === 'model').options[1].value as string;
    const { status, h } = await run({ opencode: { transport: 'acp' }, model: want } as Partial<RunSpec>);
    assert.equal(status, 'success');
    assert.deepEqual(methods(h.log), ['initialize', 'session/new', 'session/set_config_option', 'session/prompt']);
    assert.deepEqual(sent(h.log, 'session/set_config_option')!.params, {
      sessionId: newResult.sessionId,
      configId: 'model',
      value: want,
    });
    assert.ok(!h.argv.includes('--model'), 'opencode acp takes no --model on argv');
  });

  it('resume goes through session/resume (advertised by 1.19.0), never a new session', async () => {
    const { status, sessionId, h } = await run({ opencode: { transport: 'acp' }, resume: 'ses_old_1' } as Partial<RunSpec>);
    assert.equal(status, 'success');
    assert.deepEqual(methods(h.log), ['initialize', 'session/resume', 'session/prompt']);
    assert.equal(sessionId, 'ses_old_1');
  });

  it('extraArgs are appended after `acp`', async () => {
    const { h } = await run({ opencode: { transport: 'acp' }, extraArgs: ['--pure'] } as Partial<RunSpec>);
    assert.deepEqual(h.argv, ['acp', '--pure']);
  });
});

describe('opencode transport config surface', () => {
  it('RunSpecSchema accepts opencode.transport headless|acp and rejects anything else', () => {
    assert.ok(RunSpecSchema.safeParse({ prompt: 'p', opencode: { transport: 'acp' } }).success);
    assert.ok(RunSpecSchema.safeParse({ prompt: 'p', opencode: { transport: 'headless' } }).success);
    assert.ok(!RunSpecSchema.safeParse({ prompt: 'p', opencode: { transport: 'serve' } }).success);
  });

  it('--opencode-transport maps to RunSpec.opencode; no flag means no config (headless default)', () => {
    assert.deepEqual(opencodeConfigFromFlags({ 'opencode-transport': 'acp' }), { transport: 'acp' });
    assert.equal(opencodeConfigFromFlags({}), undefined);
    assert.throws(() => opencodeConfigFromFlags({ 'opencode-transport': 'bogus' }), /--opencode-\*/);
  });
});

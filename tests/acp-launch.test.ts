import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { launchAcp, type LaunchAcpOptions } from '../src/adapters/acp/index.ts';
import type { AgentEvent, AgentHandle, RunSpec } from '../src/core/types.ts';
import type { ChildProcessLike, SpawnFn } from '../src/adapters/shared.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = join(HERE, '..');
const AGENT = join(HERE, 'fixtures/acp/fake-acp-agent.ts');
const TMP = mkdtempSync(join(tmpdir(), 'acp-launch-'));
const isBun = (process.versions as { bun?: string }).bun !== undefined;

interface Harness {
  spawnFn: SpawnFn;
  command: string;
  argv: string[];
  log: string;
}

function harness(scenario: string): Harness {
  const log = join(TMP, `stdin-${scenario}-${Math.random().toString(36).slice(2)}.log`);
  const h: Harness = { spawnFn: () => ({}) as ChildProcessLike, command: '', argv: [], log };
  h.spawnFn = (command, args, spawnOpts) => {
    h.command = command;
    h.argv = args;
    const child = spawn(process.execPath, isBun ? [AGENT] : ['--import', 'tsx', AGENT], {
      ...spawnOpts,
      cwd: REPO_ROOT,
      env: { ...process.env, FAKE_ACP_SCENARIO: scenario, FAKE_ACP_STDIN_LOG: log },
      shell: false,
    });
    return child as unknown as ChildProcessLike;
  };
  return h;
}

function methods(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => String((JSON.parse(l) as { method?: string }).method ?? '<response>'));
}

async function run(
  scenario: string,
  spec: Partial<RunSpec> = {},
  opts: Partial<LaunchAcpOptions> = {},
  during?: (handle: AgentHandle, h: Harness) => void,
): Promise<{ events: AgentEvent[]; status: string; handle: AgentHandle; h: Harness }> {
  const h = harness(scenario);
  const handle = await launchAcp({ prompt: 'hello', cwd: REPO_ROOT, ...spec } as RunSpec, {
    agent: 'fakehost',
    command: 'fakehost-cli',
    args: ['acp'],
    spawnFn: h.spawnFn,
    startupMs: 5_000,
    ...opts,
  });
  const events: AgentEvent[] = [];
  const draining = (async () => {
    for await (const e of handle.attach()) events.push(e);
  })();
  during?.(handle, h);
  await draining;
  const status = await handle.wait();
  return { events, status, handle, h };
}

const ofType = (events: AgentEvent[], t: string): AgentEvent[] => events.filter((e) => e.type === t);

describe('launchAcp', () => {
  it('runs a turn end to end: argv as given, canonical core events, success', async () => {
    const { events, status, handle, h } = await run('ok');
    assert.equal(status, 'success');
    assert.equal(h.command, 'fakehost-cli');
    assert.deepEqual(h.argv, ['acp']);
    assert.deepEqual(methods(h.log), ['initialize', 'session/new', 'session/prompt']);
    assert.equal(handle.sessionId, 'sess-synth-1');
    assert.deepEqual(ofType(events, 'error'), []);
    assert.ok(events.every((e) => (e as { agent?: string }).agent === 'fakehost'));
    const msgs = ofType(events, 'message').map((e) => (e as { content: string }).content);
    assert.deepEqual(msgs, ['Reading the file first.', 'Let me look.', 'It is a demo README.']);
    assert.equal(ofType(events, 'tool_call').length, 1);
    assert.equal(ofType(events, 'tool_result').length, 1);
    const usage = ofType(events, 'usage') as Array<{ usage: { inputTokens: number; model: string; extra?: Record<string, unknown> } }>;
    assert.equal(usage.length, 1);
    assert.equal(usage[0]!.usage.inputTokens, 100);
    assert.equal(usage[0]!.usage.extra?.source, 'acp');
    // The model the token_usage update names is the record's model, so the run prices (not 'unknown').
    assert.equal(usage[0]!.usage.model, 'fake-model-1');
  });

  it('appends spec.extraArgs after the host args', async () => {
    const { h } = await run('ok', { extraArgs: ['--x'] } as Partial<RunSpec>);
    assert.deepEqual(h.argv, ['acp', '--x']);
  });

  it('resume goes through session/resume and never opens a new session', async () => {
    const { status, handle, h } = await run('ok', { resume: 'sess-old-9' } as Partial<RunSpec>);
    assert.equal(status, 'success');
    assert.deepEqual(methods(h.log), ['initialize', 'session/resume', 'session/prompt']);
    assert.equal(handle.sessionId, 'sess-old-9');
  });

  it('applies a requested mode before the prompt', async () => {
    const { status, h } = await run('ok', {}, { mode: 'plan' });
    assert.equal(status, 'success');
    assert.deepEqual(methods(h.log), ['initialize', 'session/new', 'session/set_mode', 'session/prompt']);
  });

  it('a failed handshake is ONE error event naming the phase, no prompt sent, wait resolves error', async () => {
    const { events, status, h } = await run('silent-initialize', {}, { startupMs: 300 });
    assert.equal(status, 'error');
    const errs = ofType(events, 'error') as Array<{ message: string }>;
    assert.equal(errs.length, 1);
    assert.match(errs[0]!.message, /^fakehost acp failed in phase 'initialize': /);
    assert.ok(!methods(h.log).includes('session/prompt'));
  });

  it('a resume the agent cannot do fails in phase session/resume, no prompt sent', async () => {
    const { events, status, h } = await run('no-resume', { resume: 'sess-old-9' } as Partial<RunSpec>);
    assert.equal(status, 'error');
    const errs = ofType(events, 'error') as Array<{ message: string }>;
    assert.equal(errs.length, 1);
    assert.match(errs[0]!.message, /phase 'session\/resume'/);
    assert.deepEqual(methods(h.log), ['initialize']);
  });

  it('abort sends session/cancel and the run ends aborted', async () => {
    // Abort once the agent has the prompt: a fixed 150ms timer raced the
    // handshake on slow CI runners, so the abort sometimes came before there
    // was a session to cancel. (handle.sessionId is no signal: it falls back
    // to a generated id from the start.)
    const { status, h } = await run('slow-prompt', {}, {}, (handle, harness) => {
      const poll = setInterval(() => {
        if (!methods(harness.log).includes('session/prompt')) return;
        clearInterval(poll);
        handle.abort();
      }, 10);
    });
    assert.equal(status, 'aborted');
    assert.ok(methods(h.log).includes('session/cancel'));
  });

  it('a crash mid-prompt is an error event naming session/prompt', async () => {
    const { events, status } = await run('crash-mid-prompt');
    assert.equal(status, 'error');
    const errs = ofType(events, 'error') as Array<{ message: string }>;
    assert.equal(errs.length, 1);
    assert.match(errs[0]!.message, /phase 'session\/prompt'/);
  });

  it('permission requests are denied by default and surfaced as a clientRequest step', async () => {
    const { events } = await run('permission');
    const step = ofType(events, 'step').find((e) => (e as { data?: { kind?: string } }).data?.kind === 'clientRequest');
    assert.ok(step, 'clientRequest step present');
    assert.deepEqual((step as { data: { answered: unknown } }).data.answered, { outcome: { outcome: 'cancelled' } });
  });
});

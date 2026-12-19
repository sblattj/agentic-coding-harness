/**
 * Gemini over the generic ACP client (#329): a per-host lane choice
 * (`RunSpec.gemini.transport`, `--gemini-transport`), headless by default.
 *
 * The ACP lane is driven against the REAL gemini-cli 0.56.0 recording
 * (fixtures/gemini/acp-prompt-0.56.0.jsonl) through a replay agent; no test
 * calls the real CLI. Expectations are read from the recording, not copied.
 */
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as gemini from '../src/adapters/gemini.ts';
import * as coreTypes from '../src/core/types.ts';
import * as achCli from '../src/cli/ach.ts';
import * as toolsRun from '../src/mcp/tools-run.ts';
import type { AgentEvent, AgentHandle, RunSpec } from '../src/core/types.ts';
import type { ChildProcessLike, SpawnFn } from '../src/adapters/shared.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = join(HERE, '..');
const REPLAY = join(HERE, 'fixtures/gemini/acp-replay-agent.ts');
const FIXTURE = join(HERE, 'fixtures/gemini/acp-prompt-0.56.0.jsonl');
const TMP = mkdtempSync(join(tmpdir(), 'gemini-acp-'));
const isBun = (process.versions as { bun?: string }).bun !== undefined;

const recorded = readFileSync(FIXTURE, 'utf8')
  .split('\n')
  .filter((l) => l.trim() && !l.startsWith('>> ') && !l.startsWith('!! '))
  .map((l) => JSON.parse(l) as Record<string, any>);
const recordedSessionId: string = recorded.find((m) => m.result?.sessionId)!.result.sessionId;
const recordedPrompt = recorded.find((m) => m.result?.stopReason !== undefined)!.result;
const recordedQuota = recordedPrompt._meta.quota;
const recordedText = recorded
  .filter((m) => m.params?.update?.sessionUpdate === 'agent_message_chunk')
  .map((m) => m.params.update.content.text)
  .join('');

interface Spawned {
  command: string;
  argv: string[];
  log: string;
  spawnFn: SpawnFn;
}

/** spawnFn that records the argv the adapter asked for and runs the replay agent instead. */
function replaySpawn(fixture?: string): Spawned {
  const log = join(TMP, `stdin-${Math.random().toString(36).slice(2)}.log`);
  const s: Spawned = { command: '', argv: [], log, spawnFn: () => ({}) as ChildProcessLike };
  s.spawnFn = (command, args, opts) => {
    s.command = command;
    s.argv = args;
    const child = spawn(process.execPath, isBun ? [REPLAY] : ['--import', 'tsx', REPLAY], {
      ...opts,
      cwd: REPO_ROOT,
      env: { ...process.env, GEMINI_REPLAY_STDIN_LOG: log, ...(fixture !== undefined ? { GEMINI_REPLAY_FIXTURE: fixture } : {}) },
      shell: false,
    });
    return child as unknown as ChildProcessLike;
  };
  return s;
}

/** spawnFn for the headless lane: records argv, runs a child that exits 0 at once. */
function headlessSpawn(): Spawned {
  const s: Spawned = { command: '', argv: [], log: '', spawnFn: () => ({}) as ChildProcessLike };
  s.spawnFn = (command, args, opts) => {
    s.command = command;
    s.argv = args;
    return spawn(process.execPath, ['-e', ''], { ...opts, shell: false }) as unknown as ChildProcessLike;
  };
  return s;
}

function methods(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { method?: string; argv?: unknown })
    .filter((m) => m.argv === undefined && m.method !== undefined)
    .map((m) => String(m.method));
}

function logged(path: string, method: string): Record<string, any> | undefined {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, any>)
    .find((m) => m.method === method);
}

async function drain(handle: AgentHandle): Promise<{ events: AgentEvent[]; status: string }> {
  const events: AgentEvent[] = [];
  for await (const e of handle.attach()) events.push(e);
  return { events, status: await handle.wait() };
}

const ofType = (events: AgentEvent[], t: string): AgentEvent[] => events.filter((e) => e.type === t);

async function runAcp(spec: Partial<RunSpec> = {}, adapterOpts: Record<string, unknown> = {}, fixture?: string) {
  const s = replaySpawn(fixture);
  const adapter = new gemini.GeminiAdapter({ spawnFn: s.spawnFn, ...adapterOpts } as gemini.GeminiAdapterOptions);
  const handle = await adapter.launch({
    prompt: 'reply with the word ok',
    cwd: REPO_ROOT,
    gemini: { transport: 'acp' },
    ...spec,
  } as RunSpec);
  const { events, status } = await drain(handle);
  return { s, handle, events, status };
}

describe('gemini transport selection (per-host lane choice)', () => {
  it('headless stays the default: no gemini config spawns `-p ... --output-format stream-json`, never --acp', async () => {
    const s = headlessSpawn();
    const handle = await new gemini.GeminiAdapter({ spawnFn: s.spawnFn }).launch({ prompt: 'hi', cwd: REPO_ROOT } as RunSpec);
    await drain(handle);
    assert.equal(s.command, 'gemini');
    assert.ok(s.argv.includes('-p'));
    assert.ok(s.argv.includes('stream-json'));
    assert.ok(!s.argv.includes('--acp'));
  });

  it('gemini.transport "headless" is the headless lane too', async () => {
    const s = headlessSpawn();
    const handle = await new gemini.GeminiAdapter({ spawnFn: s.spawnFn }).launch({
      prompt: 'hi',
      cwd: REPO_ROOT,
      gemini: { transport: 'headless' },
    } as RunSpec);
    await drain(handle);
    assert.ok(s.argv.includes('-p'));
    assert.ok(!s.argv.includes('--acp'));
  });

  it('gemini.transport "acp" spawns `gemini --acp` (the 0.56.0 flag, not the deprecated --experimental-acp) with no -p', async () => {
    const { s } = await runAcp();
    assert.equal(s.command, 'gemini');
    assert.equal(s.argv[0], '--acp');
    assert.ok(!s.argv.includes('--experimental-acp'));
    assert.ok(!s.argv.includes('-p'));
    assert.ok(!s.argv.includes('--output-format'));
  });

  it('the adapter-level transport option selects ACP, and RunSpec.gemini.transport overrides it', async () => {
    const viaOption = replaySpawn();
    const h1 = await new gemini.GeminiAdapter({ spawnFn: viaOption.spawnFn, transport: 'acp' } as gemini.GeminiAdapterOptions).launch({
      prompt: 'hi',
      cwd: REPO_ROOT,
    } as RunSpec);
    await drain(h1);
    assert.equal(viaOption.argv[0], '--acp');

    const overridden = headlessSpawn();
    const h2 = await new gemini.GeminiAdapter({ spawnFn: overridden.spawnFn, transport: 'acp' } as gemini.GeminiAdapterOptions).launch({
      prompt: 'hi',
      cwd: REPO_ROOT,
      gemini: { transport: 'headless' },
    } as RunSpec);
    await drain(h2);
    assert.ok(overridden.argv.includes('-p'));
  });

  it('RunSpecSchema accepts gemini.transport headless|acp and rejects anything else', () => {
    const ok = coreTypes.RunSpecSchema.safeParse({ prompt: 'x', gemini: { transport: 'acp' } });
    assert.equal(ok.success, true);
    assert.deepEqual((ok.data as Record<string, unknown> | undefined)?.gemini, { transport: 'acp' });
    const bad = coreTypes.RunSpecSchema.safeParse({ prompt: 'x', gemini: { transport: 'stdio' } });
    assert.equal(bad.success, false);
  });

  it('`ach run --gemini-transport acp` builds gemini.transport; no flag leaves it unset', () => {
    const fromFlags = (achCli as Record<string, unknown>).geminiConfigFromFlags as
      | ((v: Record<string, unknown>) => unknown)
      | undefined;
    assert.equal(typeof fromFlags, 'function');
    assert.deepEqual(fromFlags!({ 'gemini-transport': 'acp' }), { transport: 'acp' });
    assert.equal(fromFlags!({}), undefined);
  });

  it('MCP harness_run carries gemini.transport into the RunSpec', () => {
    const args = toolsRun.RunArgsSchema.parse({ agent: 'gemini', prompt: 'x', gemini: { transport: 'acp' } });
    const spec = toolsRun.toRunSpec(args, []);
    assert.deepEqual((spec as Record<string, unknown>).gemini, { transport: 'acp' });
  });
});

describe('gemini on ACP against the REAL gemini-cli 0.56.0 recording', () => {
  it('runs the recorded turn: initialize, session/new, set_mode yolo, prompt; session id and text from the recording', async () => {
    const { s, handle, events, status } = await runAcp();
    assert.equal(status, 'success');
    assert.deepEqual(methods(s.log), ['initialize', 'session/new', 'session/set_mode', 'session/prompt']);
    assert.equal(handle.sessionId, recordedSessionId);
    assert.deepEqual(ofType(events, 'error'), []);
    assert.ok(events.every((e) => (e as { agent?: string }).agent === 'gemini'));
    const text = ofType(events, 'message')
      .map((e) => (e as { content: string }).content)
      .join('');
    assert.equal(text, recordedText);
  });

  it('defaults approval to yolo like headless, mapped onto the ACP mode ids the recording advertises', async () => {
    const { s } = await runAcp();
    assert.equal(logged(s.log, 'session/set_mode')?.params?.modeId, 'yolo');
    const map = (gemini as Record<string, unknown>).geminiAcpMode as ((p: string | undefined) => string) | undefined;
    assert.equal(typeof map, 'function');
    const advertised = recorded
      .find((m) => m.result?.modes)!
      .result.modes.availableModes.map((m: { id: string }) => m.id) as string[];
    for (const [asked, want] of [
      [undefined, 'yolo'],
      ['ask', 'default'],
      ['default', 'default'],
      ['dontAsk', 'yolo'],
      ['yolo', 'yolo'],
      ['auto_edit', 'autoEdit'],
      ['plan', 'plan'],
    ] as const) {
      assert.equal(map!(asked), want, `permissionMode ${String(asked)}`);
      assert.ok(advertised.includes(want), `${want} is an advertised mode`);
    }
  });

  it('token tap: reads the prompt result _meta.quota (gemini sends no token_usage), one usage event, model on extra', async () => {
    const { events } = await runAcp();
    const usage = ofType(events, 'usage') as Array<{
      usage: { inputTokens: number; outputTokens: number; extra?: Record<string, any> };
    }>;
    assert.equal(usage.length, 1);
    assert.equal(usage[0]!.usage.inputTokens, recordedQuota.token_count.input_tokens);
    assert.equal(usage[0]!.usage.outputTokens, recordedQuota.token_count.output_tokens);
    assert.equal(usage[0]!.usage.extra?.source, 'acp');
    assert.equal(usage[0]!.usage.extra?.usageSource, '_meta.quota');
    assert.equal(usage[0]!.usage.extra?.model, recordedQuota.model_usage[0].model);
    assert.deepEqual(
      usage[0]!.usage.extra?.perModel?.map((m: { model: string }) => m.model),
      recordedQuota.model_usage.map((m: { model: string }) => m.model),
    );
  });

  it('the gemini normalizer never double counts: a turn that sent token_usage ignores _meta.quota', () => {
    const make = (gemini as Record<string, unknown>).createGeminiAcpNormalizer as (() => any) | undefined;
    assert.equal(typeof make, 'function');
    const n = make!();
    n.session('s1');
    const pushed = n.push({
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: { sessionUpdate: 'token_usage', model: 'm', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
      },
    });
    const out = n.promptResult(recordedPrompt);
    const usage = [...pushed, ...out, ...n.flush()].filter((e: { type: string }) => e.type === 'usage');
    assert.equal(usage.length, 1);
    assert.equal(usage[0].tokens.inputTokens, 10);
    assert.notEqual(usage[0].tokens.extra?.usageSource, '_meta.quota');
  });

  it('-m model rides on argv (gemini selects its model there); spec.extraArgs are appended', async () => {
    const { s } = await runAcp({ model: 'gemini-3.5-flash', extraArgs: ['--debug'] } as Partial<RunSpec>);
    assert.deepEqual(s.argv, ['--acp', '-m', 'gemini-3.5-flash', '--debug']);
  });

  it('resume goes through session/load (gemini advertises loadSession, no resume) and never opens a new session', async () => {
    const { s, handle, status } = await runAcp({ resume: 'sess-old-1' } as Partial<RunSpec>);
    assert.equal(status, 'success');
    assert.deepEqual(methods(s.log), ['initialize', 'session/load', 'session/set_mode', 'session/prompt']);
    assert.equal(handle.sessionId, 'sess-old-1');
  });

  it('validateProfile refuses headless-only sandbox fields on the ACP lane instead of dropping them', () => {
    const adapter = new gemini.GeminiAdapter();
    const check = adapter.validateProfile({
      prompt: 'x',
      gemini: { transport: 'acp' },
      sandbox: { allowedTools: ['read_file'] },
    } as RunSpec);
    assert.equal(check.ok, false);
    assert.ok(check.errors.some((e) => e.field === 'sandbox.allowedTools'));
    const headless = adapter.validateProfile({ prompt: 'x', sandbox: { allowedTools: ['read_file'] } } as RunSpec);
    assert.equal(headless.ok, true);
  });
});

const YOLO_FIXTURE = 'acp-yolo-model-0.56.0.jsonl';
const UNTRUSTED_FIXTURE = 'acp-set-mode-untrusted-0.56.0.jsonl';
const fixtureLines = (name: string) =>
  readFileSync(join(HERE, 'fixtures/gemini', name), 'utf8')
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('!! '));
const yoloAgent = fixtureLines(YOLO_FIXTURE)
  .filter((l) => !l.startsWith('>> '))
  .map((l) => JSON.parse(l) as Record<string, any>);
const yoloClientArgsModel = 'gemini-3.5-flash';
const yoloQuota = yoloAgent.find((m) => m.result?.stopReason !== undefined)!.result._meta.quota;
const yoloChunks: string[] = yoloAgent
  .filter((m) => m.params?.update?.sessionUpdate === 'agent_message_chunk')
  .map((m) => m.params.update.content.text);
const untrustedDetails: string = fixtureLines(UNTRUSTED_FIXTURE)
  .filter((l) => !l.startsWith('>> '))
  .map((l) => JSON.parse(l) as Record<string, any>)
  .find((m) => m.error !== undefined)!.error.data.details;

describe('gemini on ACP against the second REAL 0.56.0 recording: set_mode yolo and -m', () => {
  it('the recording itself: yolo was accepted only with --skip-trust, and gemini announced it as a "[MODE_UPDATE] yolo" text chunk', () => {
    assert.ok(yoloChunks.includes('[MODE_UPDATE] yolo'));
    assert.match(untrustedDetails, /untrusted folder/);
  });

  it('gemini.trustWorkspace puts --skip-trust before -m; the recorded yolo turn succeeds with model and tokens from the recording', async () => {
    const { s, events, status } = await runAcp(
      { model: yoloClientArgsModel, gemini: { transport: 'acp', trustWorkspace: true } } as Partial<RunSpec>,
      {},
      YOLO_FIXTURE,
    );
    assert.equal(status, 'success');
    assert.deepEqual(s.argv, ['--acp', '--skip-trust', '-m', yoloClientArgsModel]);
    assert.deepEqual(methods(s.log), ['initialize', 'session/new', 'session/set_mode', 'session/prompt']);
    assert.equal(logged(s.log, 'session/set_mode')?.params?.modeId, 'yolo');
    assert.deepEqual(ofType(events, 'error'), []);
    const usage = ofType(events, 'usage') as Array<{ usage: { model: string; inputTokens: number; outputTokens: number } }>;
    assert.equal(usage.length, 1);
    assert.equal(usage[0]!.usage.inputTokens, yoloQuota.token_count.input_tokens);
    assert.equal(usage[0]!.usage.model, yoloQuota.model_usage[0].model);
  });

  it('the "[MODE_UPDATE] <mode>" chunk is a mode notice, not reply text: the run text is only the model reply', async () => {
    const { events } = await runAcp({ gemini: { transport: 'acp', trustWorkspace: true } } as Partial<RunSpec>, {}, YOLO_FIXTURE);
    const text = ofType(events, 'message')
      .map((e) => (e as { content: string }).content)
      .join('');
    assert.equal(text, yoloChunks.filter((c) => !c.startsWith('[MODE_UPDATE] ')).join(''));
    assert.ok(!text.includes('MODE_UPDATE'));
  });

  it('trust is opt-in: without gemini.trustWorkspace no --skip-trust, and an untrusted folder fails loudly with gemini\'s own reason', async () => {
    const { s, events, status } = await runAcp({ model: yoloClientArgsModel } as Partial<RunSpec>, {}, UNTRUSTED_FIXTURE);
    assert.ok(!s.argv.includes('--skip-trust'));
    assert.equal(status, 'error');
    assert.deepEqual(methods(s.log), ['initialize', 'session/new', 'session/set_mode']);
    const errors = ofType(events, 'error').map((e) => String((e as { message?: string }).message));
    assert.equal(errors.length, 1);
    assert.ok(errors[0]!.includes(untrustedDetails), errors[0]);
  });

  it('headless honours gemini.trustWorkspace too (--skip-trust); RunSpecSchema, `ach run --gemini-trust-workspace` and MCP carry it', async () => {
    const h = headlessSpawn();
    const adapter = new gemini.GeminiAdapter({ spawnFn: h.spawnFn } as gemini.GeminiAdapterOptions);
    await drain(await adapter.launch({ prompt: 'x', cwd: REPO_ROOT, gemini: { trustWorkspace: true } } as RunSpec));
    assert.ok(h.argv.includes('--skip-trust'));
    assert.ok(!h.argv.includes('--acp'));
    assert.equal(coreTypes.RunSpecSchema.safeParse({ prompt: 'x', gemini: { trustWorkspace: true } }).success, true);
    assert.equal(coreTypes.RunSpecSchema.safeParse({ prompt: 'x', gemini: { trustWorkspace: 'yes' } }).success, false);
    assert.deepEqual(achCli.geminiConfigFromFlags({ 'gemini-trust-workspace': true }), { trustWorkspace: true });
    const spec = toolsRun.toRunSpec(toolsRun.RunArgsSchema.parse({ agent: 'gemini', prompt: 'x', gemini: { trustWorkspace: true } }), []);
    assert.equal(spec.gemini?.trustWorkspace, true);
  });
});

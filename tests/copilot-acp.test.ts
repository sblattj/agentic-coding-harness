// Copilot over the generic ACP client (#329): `copilot.transport: 'acp'` runs
// `copilot --acp` through launchAcp; headless stays the default.
//
// Every run here talks to tests/fixtures/copilot/fake-copilot-acp.ts, which
// replays the REAL copilot 1.0.94 recording (acp-prompt-1.0.94.jsonl). No test
// calls the real CLI. Expected numbers are read from the recording itself.
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { COPILOT_CAPABILITIES, CopilotAdapter } from '../src/adapters/copilot.ts';
import { RunSpecSchema, type AgentEvent, type RunSpec } from '../src/core/types.ts';
import type { ChildProcessLike, SpawnFn } from '../src/adapters/shared.ts';
import { copilotConfigFromFlags } from '../src/cli/ach.ts';
import { COPILOT_INPUT_SCHEMA, RunArgsSchema } from '../src/mcp/tools-run.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = join(HERE, '..');
const AGENT = join(HERE, 'fixtures/copilot/fake-copilot-acp.ts');
const TMP = mkdtempSync(join(tmpdir(), 'copilot-acp-'));
const isBun = (process.versions as { bun?: string }).bun !== undefined;

// ---- facts from the recording ------------------------------------------------
const recorded = readFileSync(join(HERE, 'fixtures/copilot/acp-prompt-1.0.94.jsonl'), 'utf8')
  .split('\n')
  .filter((l) => l.trim() && !l.startsWith('#') && !l.startsWith('>> '))
  .map((l) => JSON.parse(l) as Record<string, any>);
const REC_SESSION: string = recorded.find((m) => m.result?.sessionId)!.result.sessionId;
const REC_CHECKPOINT = recorded.find((m) => m.params?.type === 'session.usage_checkpoint')!.params.data;
const REC_MODEL = REC_CHECKPOINT.providerModelMetrics[0];
const REC_PROMPT_USAGE = recorded.find((m) => m.result?.stopReason !== undefined)!.result.usage;
const REC_TEXT = recorded
  .filter((m) => m.params?.update?.sessionUpdate === 'agent_message_chunk')
  .map((m) => m.params.update.content.text)
  .join('');

// ---- harness -------------------------------------------------------------------
interface Harness {
  spawnFn: SpawnFn;
  command: string;
  argv: string[];
  log: string;
}

/** Spawns the replay agent for an `--acp` argv; any other argv gets a child that exits at once. */
function harness(scenario = 'ok'): Harness {
  const log = join(TMP, `stdin-${scenario}-${Math.random().toString(36).slice(2)}.log`);
  const h: Harness = { spawnFn: () => ({}) as ChildProcessLike, command: '', argv: [], log };
  h.spawnFn = (command, args, spawnOpts) => {
    h.command = command;
    h.argv = args;
    const argv = args.includes('--acp')
      ? isBun
        ? [AGENT]
        : ['--import', 'tsx', AGENT]
      : ['-e', 'process.exit(0)'];
    const child = spawn(process.execPath, argv, {
      ...spawnOpts,
      cwd: REPO_ROOT,
      env: { ...process.env, ...(spawnOpts?.env ?? {}), FAKE_COPILOT_SCENARIO: scenario, FAKE_COPILOT_STDIN_LOG: log },
      shell: false,
    });
    return child as unknown as ChildProcessLike;
  };
  return h;
}

function sent(path: string): Array<Record<string, any>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, any>);
}
const methods = (path: string): string[] => sent(path).map((m) => String(m.method ?? '<response>'));

async function run(
  spec: Partial<RunSpec>,
  scenario = 'ok',
): Promise<{ events: AgentEvent[]; status: string; h: Harness }> {
  const h = harness(scenario);
  const adapter = new CopilotAdapter({ spawnFn: h.spawnFn, command: 'copilot' });
  const handle = await adapter.launch({ prompt: 'reply with the word ok', cwd: REPO_ROOT, ...spec } as RunSpec);
  const events: AgentEvent[] = [];
  for await (const e of handle.attach()) events.push(e);
  const status = await handle.wait();
  return { events, status, h };
}

const ACP = { copilot: { transport: 'acp' } } as Partial<RunSpec>;
const usages = (events: AgentEvent[]) => events.filter((e) => e.type === 'usage') as Array<Extract<AgentEvent, { type: 'usage' }>>;

// ---- tests ---------------------------------------------------------------------
describe('copilot transport selection', () => {
  it('no copilot config still runs headless (`--output-format json`, never `--acp`)', async () => {
    const { h } = await run({});
    assert.ok(h.argv.includes('--output-format') && h.argv.includes('json'), `headless argv: ${h.argv.join(' ')}`);
    assert.ok(!h.argv.includes('--acp'));
  });

  it("copilot.transport 'headless' is the same headless argv", async () => {
    const { h } = await run({ copilot: { transport: 'headless' } } as Partial<RunSpec>);
    assert.ok(h.argv.includes('--output-format'));
    assert.ok(!h.argv.includes('--acp'));
  });

  it('RunSpecSchema accepts copilot.transport headless|acp and rejects anything else', () => {
    const base = { agent: 'copilot', prompt: 'p' };
    assert.equal(RunSpecSchema.safeParse({ ...base, copilot: { transport: 'acp' } }).success, true);
    assert.equal(RunSpecSchema.safeParse({ ...base, copilot: { transport: 'headless' } }).success, true);
    assert.equal(RunSpecSchema.safeParse({ ...base, copilot: { transport: 'tmux' } }).success, false);
    const parsed = RunSpecSchema.parse({ ...base, copilot: { transport: 'acp' } }) as RunSpec & { copilot?: unknown };
    assert.deepEqual(parsed.copilot, { transport: 'acp' }, 'the driver keeps the field');
  });

  it('--copilot-transport maps to RunSpec.copilot; no flag leaves it unset; a bad value is a usage error', () => {
    assert.equal(copilotConfigFromFlags({}), undefined);
    assert.deepEqual(copilotConfigFromFlags({ 'copilot-transport': 'acp' }), { transport: 'acp' });
    assert.deepEqual(copilotConfigFromFlags({ 'copilot-transport': 'headless' }), { transport: 'headless' });
    assert.throws(() => copilotConfigFromFlags({ 'copilot-transport': 'tmux' }), /copilot-transport/);
  });

  it('MCP run args accept copilot.transport and advertise it in the tool schema', () => {
    assert.equal(RunArgsSchema.safeParse({ agent: 'copilot', prompt: 'p', copilot: { transport: 'acp' } }).success, true);
    assert.equal(RunArgsSchema.safeParse({ agent: 'copilot', prompt: 'p', copilot: { transport: 'x' } }).success, false);
    assert.deepEqual(COPILOT_INPUT_SCHEMA.properties.transport.enum, ['headless', 'acp']);
  });

  it('capabilities advertise acp (opt-in lane)', () => {
    assert.equal(COPILOT_CAPABILITIES.acp, true);
  });
});

describe('copilot over ACP on the REAL 1.0.94 recording', () => {
  it("spawns `copilot --acp --no-auto-update` and runs initialize, session/new, session/prompt", async () => {
    const { h, status } = await run(ACP);
    assert.equal(h.command, 'copilot');
    assert.deepEqual(h.argv.slice(0, 2), ['--acp', '--no-auto-update']);
    assert.ok(!h.argv.some((a) => a.startsWith('--prompt')), 'the prompt rides session/prompt, not argv');
    assert.ok(!h.argv.includes('--output-format'));
    assert.deepEqual(methods(h.log), ['initialize', 'session/new', 'session/prompt']);
    assert.equal(status, 'success');
  });

  it('initialize declares a non-interactive client, no fs/terminal, tokenUsage, and subscribes to usage checkpoints', async () => {
    const { h } = await run(ACP);
    const init = sent(h.log).find((m) => m.method === 'initialize')!;
    const caps = init.params.clientCapabilities;
    assert.deepEqual(caps.fs, { readTextFile: false, writeTextFile: false });
    assert.equal(caps.terminal, false);
    assert.deepEqual(caps.session, { tokenUsage: {} });
    const meta = caps._meta['github.com/copilot'];
    assert.equal(meta.interactive, false);
    assert.ok(meta.events.includes('session.usage_checkpoint'));
    assert.ok(meta.events.includes('assistant.idle'));
  });

  it('emits the recorded session id and assistant text', async () => {
    const { events } = await run(ACP);
    const session = events.find((e) => e.type === 'session') as { sessionId?: string } | undefined;
    assert.equal(session?.sessionId, REC_SESSION);
    const text = events
      .filter((e) => e.type === 'message' && (e as { source?: string }).source === 'agent')
      .map((e) => (e as { content?: unknown }).content)
      .join('');
    assert.equal(text, REC_TEXT);
  });

  it('turns the usage checkpoint into ONE AIU-priced usage record (no double count with the prompt-result usage)', async () => {
    const { events } = await run(ACP);
    const u = usages(events);
    assert.equal(u.length, 1, `usage events: ${JSON.stringify(u.map((e) => e.usage))}`);
    const rec = u[0]!.usage;
    const mu = REC_MODEL.metrics.usage;
    assert.equal(rec.model, REC_MODEL.modelId);
    assert.equal(rec.inputTokens, mu.inputTokens - mu.cacheReadTokens - mu.cacheWriteTokens);
    assert.equal(rec.outputTokens, mu.outputTokens);
    assert.equal(rec.costUsd, REC_MODEL.metrics.totalNanoAiu / 1e11);
    assert.equal(rec.extra?.aiuSource, 'acp-checkpoint');
    assert.equal(rec.extra?.vendorMetered, true);
    assert.equal(u[0]!.finalAccounting, true);
  });

  it('passes the model on argv and never calls session/set_model (the session offers no model option)', async () => {
    const { h, status } = await run({ ...ACP, model: 'gpt-5.4' });
    assert.ok(h.argv.includes('--acp'), 'acp lane');
    const i = h.argv.indexOf('--model');
    assert.ok(i >= 0 && h.argv[i + 1] === 'gpt-5.4', h.argv.join(' '));
    assert.ok(!methods(h.log).includes('session/set_model'));
    assert.ok(!methods(h.log).includes('session/set_config_option'));
    assert.equal(status, 'success');
  });

  it('default permission policy matches headless --allow-all-tools: allow_once is selected', async () => {
    const { events } = await run(ACP, 'permission');
    const text = events.filter((e) => e.type === 'message').map((e) => JSON.stringify(e)).join('');
    assert.match(text, /permission:selected:allow_once/);
  });

  it("permissionMode 'plan' sets Copilot's plan mode by its URL id and denies permission requests", async () => {
    const { h, events } = await run({ ...ACP, sandbox: { permissionMode: 'plan' } } as Partial<RunSpec>, 'permission');
    const setMode = sent(h.log).find((m) => m.method === 'session/set_mode');
    assert.equal(setMode?.params.modeId, 'https://agentclientprotocol.com/protocol/session-modes#plan');
    assert.ok(!h.argv.some((a) => a.startsWith('--mode')), 'mode goes over ACP, not argv');
    const text = events.filter((e) => e.type === 'message').map((e) => JSON.stringify(e)).join('');
    assert.match(text, /permission:cancelled/);
  });

  it('tool restrictions ride argv like headless (--available-tools / --excluded-tools)', async () => {
    const { h } = await run({ ...ACP, sandbox: { allowedTools: ['view'], disallowedTools: ['bash'] } } as Partial<RunSpec>);
    assert.ok(h.argv.includes('--acp'), 'acp lane');
    assert.ok(h.argv.includes('--available-tools=view'));
    assert.ok(h.argv.includes('--excluded-tools=bash'));
  });
});

describe('copilot ACP token tap edge cases (SYNTHETIC edits of the recording)', () => {
  it('checkpoints are cumulative: the last one wins, never summed', async () => {
    const { events } = await run(ACP, 'two-checkpoints');
    const u = usages(events);
    assert.equal(u.length, 1);
    assert.equal(u[0]!.usage.outputTokens, REC_MODEL.metrics.usage.outputTokens * 2);
    assert.equal(u[0]!.usage.costUsd, (REC_MODEL.metrics.totalNanoAiu * 2) / 1e11);
  });

  it('no checkpoint: falls back to the prompt-result usage, tokens only, cost never estimated', async () => {
    const { events } = await run(ACP, 'no-checkpoint');
    const u = usages(events);
    assert.equal(u.length, 1);
    assert.equal(u[0]!.usage.inputTokens, REC_PROMPT_USAGE.inputTokens - REC_PROMPT_USAGE.cachedReadTokens - REC_PROMPT_USAGE.cachedWriteTokens);
    assert.equal(u[0]!.usage.outputTokens, REC_PROMPT_USAGE.outputTokens);
    assert.equal(u[0]!.usage.costUsd, undefined);
    assert.equal(u[0]!.usage.extra?.vendorMetered, true, 'the pricer must not price it from tokens');
  });

  it('resume loads the session (no session/resume advertised) and subtracts the prior session.shutdown', async () => {
    const home = join(TMP, `home-${Math.random().toString(36).slice(2)}`);
    const sid = 'c0c0c0c0-0000-4000-8000-0000000000aa';
    mkdirSync(join(home, 'session-state', sid), { recursive: true });
    const prior = {
      totalNanoAiu: 44_630_000,
      modelMetrics: {
        [REC_MODEL.modelId]: {
          requests: { count: 0, cost: 0 },
          usage: { inputTokens: 4_438, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          totalNanoAiu: 44_630_000,
        },
      },
    };
    writeFileSync(join(home, 'session-state', sid, 'events.jsonl'), JSON.stringify({ type: 'session.shutdown', data: prior }) + '\n');
    const { h, events, status } = await run({ ...ACP, resume: sid, env: { COPILOT_HOME: home } });
    assert.deepEqual(methods(h.log), ['initialize', 'session/load', 'session/prompt']);
    assert.equal(status, 'success');
    const u = usages(events);
    assert.equal(u.length, 1);
    assert.equal(u[0]!.usage.inputTokens, REC_MODEL.metrics.usage.inputTokens - 4_438);
    assert.equal(u[0]!.usage.costUsd, (REC_MODEL.metrics.totalNanoAiu - 44_630_000) / 1e11);
  });
});

import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  AcpClient,
  AcpError,
  type AcpClientOptions,
  type AcpNotification,
  type AcpWireDirection,
} from '../src/adapters/acp/index.ts';

// ---------------------------------------------------------------------------
// Harness: the host-agnostic fake agent (standard ACP v1 only), plus the Kiro
// fake server, which replays the REAL kiro-cli 2.21.2 recording.
// ---------------------------------------------------------------------------

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = join(HERE, '..');
const AGENT = join(HERE, 'fixtures/acp/fake-acp-agent.ts');
const KIRO_SERVER = join(HERE, 'fixtures/kiro/fake-acp-server.ts');
const isBun = (process.versions as { bun?: string }).bun !== undefined;
const argvFor = (file: string): string[] => (isBun ? [file] : ['--import', 'tsx', file]);
const TMP = mkdtempSync(join(tmpdir(), 'acp-client-test-'));
const clients: AcpClient[] = [];

function makeClient(
  scenario: string,
  opts: Partial<AcpClientOptions> & { log?: string; server?: string } = {},
): AcpClient {
  const { log, server, ...rest } = opts;
  const client = new AcpClient({
    command: process.execPath,
    args: argvFor(server ?? AGENT),
    cwd: REPO_ROOT,
    env: { FAKE_ACP_SCENARIO: scenario, ...(log ? { FAKE_ACP_STDIN_LOG: log } : {}) },
    startupMs: 15_000,
    termGraceMs: 300,
    killGraceMs: 300,
    clientInfo: { name: 'acp-client-test', version: '0.0.1' },
    ...rest,
  });
  clients.push(client);
  client.start();
  return client;
}

function collect(client: AcpClient): { seen: AcpNotification[]; closed: Promise<void> } {
  const seen: AcpNotification[] = [];
  const closed = (async () => {
    for await (const n of client.notifications) seen.push(n);
  })();
  return { seen, closed };
}

function logLines(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const methods = (path: string): string[] => logLines(path).map((m) => String(m.method ?? '<response>'));
const logPath = (name: string): string => join(TMP, `${name}-${Math.random().toString(36).slice(2)}.log`);
const updateKinds = (seen: AcpNotification[]): string[] =>
  seen
    .filter((n) => n.method === 'session/update')
    .map((n) => String((n.params as { update?: { sessionUpdate?: string } }).update?.sessionUpdate));

after(async () => {
  await Promise.all(clients.map((c) => c.close()));
});

describe('AcpClient: new session and prompt', () => {
  it('initialize -> session/new, then streams every update of the turn in order', async () => {
    const log = logPath('ok');
    const client = makeClient('ok', { log });
    const { seen, closed } = collect(client);
    const opened = await client.openSession({ cwd: REPO_ROOT });
    assert.equal(opened.sessionId, 'sess-synth-1');
    assert.equal(opened.resumed, false);
    assert.equal(opened.via, 'session/new');
    assert.equal(opened.init.agentInfo?.name, 'fake-acp-agent');

    const result = await client.prompt(opened.sessionId, 'read the readme');
    assert.equal(result.stopReason, 'end_turn');
    await client.close();
    await closed;

    assert.deepEqual(updateKinds(seen), [
      'agent_thought_chunk',
      'plan',
      'agent_message_chunk',
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
      'tool_call_update',
      'token_usage',
      'agent_message_chunk',
      'usage_update',
    ]);
    assert.deepEqual(methods(log), ['initialize', 'session/new', 'session/prompt']);
    const [init, , prompt] = logLines(log);
    const initParams = init!.params as Record<string, any>;
    assert.equal(initParams.protocolVersion, 1);
    assert.deepEqual(initParams.clientInfo, { name: 'acp-client-test', version: '0.0.1' });
    assert.deepEqual(initParams.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    assert.deepEqual((prompt!.params as Record<string, unknown>).prompt, [{ type: 'text', text: 'read the readme' }]);
  });

  it('passes custom clientCapabilities through to initialize (token_usage opt-in)', async () => {
    const log = logPath('caps');
    const caps = { fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { tokenUsage: {} } };
    const client = makeClient('ok', { log, clientCapabilities: caps });
    await client.openSession({ cwd: REPO_ROOT });
    await client.close();
    assert.deepEqual((logLines(log)[0]!.params as Record<string, unknown>).clientCapabilities, caps);
  });

  it('accepts ContentBlock[] prompts verbatim', async () => {
    const log = logPath('blocks');
    const client = makeClient('ok', { log });
    const { sessionId } = await client.openSession({ cwd: REPO_ROOT });
    const blocks = [
      { type: 'text', text: 'see' },
      { type: 'resource_link', uri: 'file:///README.md', name: 'README.md' },
    ];
    await client.prompt(sessionId, blocks);
    await client.close();
    const prompt = logLines(log).find((m) => m.method === 'session/prompt')!;
    assert.deepEqual((prompt.params as Record<string, unknown>).prompt, blocks);
  });

  it('setMode sends session/set_mode and the agent confirms with current_mode_update', async () => {
    const log = logPath('mode');
    const client = makeClient('ok', { log });
    const { seen, closed } = collect(client);
    const { sessionId } = await client.openSession({ cwd: REPO_ROOT });
    await client.setMode(sessionId, 'plan');
    await client.close();
    await closed;
    const set = logLines(log).find((m) => m.method === 'session/set_mode')!;
    assert.deepEqual(set.params, { sessionId, modeId: 'plan' });
    assert.ok(updateKinds(seen).includes('current_mode_update'));
  });

  it('a JSON-RPC error carries its data detail and the phase', async () => {
    const client = makeClient('prompt-error');
    const { sessionId } = await client.openSession({ cwd: REPO_ROOT });
    await assert.rejects(client.prompt(sessionId, 'x'), (err: unknown) => {
      assert.ok(err instanceof AcpError);
      assert.equal(err.phase, 'session/prompt');
      assert.match(err.message, /^acp \[session\/prompt\]: session\/prompt failed: Internal error: model quota exhausted \(code -32603\)/);
      return true;
    });
  });

  it('an object data detail ({details}, as gemini-cli 0.56.0 sends) reaches the message too', async () => {
    const client = makeClient('prompt-error-details');
    const { sessionId } = await client.openSession({ cwd: REPO_ROOT });
    await assert.rejects(client.prompt(sessionId, 'x'), (err: unknown) => {
      assert.ok(err instanceof AcpError);
      assert.match(
        err.message,
        /session\/prompt failed: Internal error: Cannot enable privileged approval modes in an untrusted folder\. \(code -32603\)/,
      );
      return true;
    });
  });
});

describe('AcpClient: resume', () => {
  it("resumeMethod 'auto' uses session/resume when the agent advertises it (no session/new, no replay)", async () => {
    const log = logPath('resume');
    const client = makeClient('ok', { log });
    const { seen, closed } = collect(client);
    const opened = await client.openSession({ cwd: REPO_ROOT, resume: 'sess-old-9' });
    assert.equal(opened.sessionId, 'sess-old-9');
    assert.equal(opened.resumed, true);
    assert.equal(opened.via, 'session/resume');
    await client.close();
    await closed;
    assert.deepEqual(methods(log), ['initialize', 'session/resume']);
    const resume = logLines(log)[1]!;
    assert.deepEqual(resume.params, { sessionId: 'sess-old-9', cwd: REPO_ROOT, mcpServers: [] });
    assert.equal(client.replayedCount, 0);
    assert.deepEqual(updateKinds(seen), []);
  });

  it("resumeMethod 'auto' falls back to session/load and swallows the history replay", async () => {
    const log = logPath('load');
    const client = makeClient('load-only', { log });
    const { seen, closed } = collect(client);
    const opened = await client.openSession({ cwd: REPO_ROOT, resume: 'sess-old-9' });
    assert.equal(opened.via, 'session/load');
    const result = await client.prompt(opened.sessionId, 'continue');
    assert.equal(result.stopReason, 'end_turn');
    await client.close();
    await closed;
    assert.deepEqual(methods(log), ['initialize', 'session/load', 'session/prompt']);
    assert.equal(client.replayedCount, 2, 'the two replayed history updates were counted');
    assert.ok(
      !seen.some((n) => JSON.stringify(n.params).includes('old answer')),
      'replayed history never reaches notifications',
    );
  });

  it("resumeMethod 'load' forces session/load even when session/resume is offered", async () => {
    const log = logPath('force-load');
    const client = makeClient('ok', { log });
    const opened = await client.openSession({ cwd: REPO_ROOT, resume: 'sess-old-9', resumeMethod: 'load' });
    assert.equal(opened.via, 'session/load');
    await client.close();
    assert.deepEqual(methods(log), ['initialize', 'session/load']);
  });

  it('refuses to resume when the agent offers neither method, and sends nothing after initialize', async () => {
    const log = logPath('no-resume');
    const client = makeClient('no-resume', { log });
    await assert.rejects(client.openSession({ cwd: REPO_ROOT, resume: 'sess-old-9' }), (err: unknown) => {
      assert.ok(err instanceof AcpError);
      assert.equal(err.phase, 'session/resume');
      assert.match(err.message, /cannot resume 'sess-old-9'/);
      return true;
    });
    await client.close();
    assert.deepEqual(methods(log), ['initialize']);
  });
});

describe('AcpClient: agent->client requests', () => {
  it('denies permission by default and records the request and answer', async () => {
    const client = makeClient('permission');
    const { seen, closed } = collect(client);
    const { sessionId } = await client.openSession({ cwd: REPO_ROOT });
    await client.prompt(sessionId, 'write notes');
    await client.close();
    await closed;
    const req = seen.find((n) => n.method === '__client_request')!;
    const p = req.params as { method: string; answered: unknown };
    assert.equal(p.method, 'session/request_permission');
    assert.deepEqual(p.answered, { outcome: { outcome: 'cancelled' } });
    assert.ok(JSON.stringify(seen).includes('permission:cancelled:-'));
  });

  it('answers with the injected policy', async () => {
    const asked: unknown[] = [];
    const client = makeClient('permission', {
      onPermission: async (params) => {
        asked.push(params);
        return { outcome: { outcome: 'selected', optionId: 'opt-allow' } };
      },
    });
    const { seen, closed } = collect(client);
    const { sessionId } = await client.openSession({ cwd: REPO_ROOT });
    await client.prompt(sessionId, 'write notes');
    await client.close();
    await closed;
    assert.equal(asked.length, 1);
    assert.ok(JSON.stringify(seen).includes('permission:selected:opt-allow'));
  });

  it('answers fs/* with -32601 because it advertises fs:false', async () => {
    const client = makeClient('fs-request');
    const { seen, closed } = collect(client);
    const { sessionId } = await client.openSession({ cwd: REPO_ROOT });
    await client.prompt(sessionId, 'read hosts');
    await client.close();
    await closed;
    assert.ok(JSON.stringify(seen).includes('fs:-32601'));
  });
});

describe('AcpClient: cancel, crash, deadlines', () => {
  it('cancel sends the session/cancel notification and the turn ends cancelled', async () => {
    const log = logPath('cancel');
    const client = makeClient('slow-prompt', { log });
    const { sessionId } = await client.openSession({ cwd: REPO_ROOT });
    const pending = client.prompt(sessionId, 'long job');
    await new Promise((r) => setTimeout(r, 100));
    client.cancel(sessionId);
    const result = await pending;
    assert.equal(result.stopReason, 'cancelled');
    await client.close();
    const cancel = logLines(log).find((m) => m.method === 'session/cancel')!;
    assert.equal(cancel.id, undefined, 'cancel is a notification, no id');
    assert.deepEqual(cancel.params, { sessionId });
  });

  it('a child that dies mid-prompt rejects the prompt with phase session/prompt', async () => {
    const client = makeClient('crash-mid-prompt');
    const { sessionId } = await client.openSession({ cwd: REPO_ROOT });
    await assert.rejects(client.prompt(sessionId, 'x'), (err: unknown) => {
      assert.ok(err instanceof AcpError);
      assert.equal(err.phase, 'session/prompt');
      assert.match(err.message, /child exited \(code 3\)/);
      return true;
    });
    assert.equal(client.exitCode, 3);
  });

  it('a silent initialize times out naming the phase and tears the child down', async () => {
    const client = makeClient('silent-initialize', { startupMs: 300 });
    await assert.rejects(client.openSession({ cwd: REPO_ROOT }), (err: unknown) => {
      assert.ok(err instanceof AcpError);
      assert.equal(err.phase, 'initialize');
      assert.match(err.message, /^acp \[initialize\]: initialize did not respond within 300ms/);
      return true;
    });
    assert.equal(client.exited, true);
  });

  it('uses a host label in its error text', async () => {
    const client = makeClient('silent-initialize', { startupMs: 200, label: 'gemini acp' });
    await assert.rejects(client.initialize(), (err: unknown) => {
      assert.ok(err instanceof AcpError);
      assert.match(err.message, /^gemini acp \[initialize\]: /);
      return true;
    });
  });
});

describe('AcpClient: wire tap', () => {
  it('onWire sees every line both ways, as framed', async () => {
    const wire: Array<{ dir: AcpWireDirection; line: string }> = [];
    const client = makeClient('ok', { onWire: (dir, line) => wire.push({ dir, line }) });
    const { sessionId } = await client.openSession({ cwd: REPO_ROOT });
    await client.prompt(sessionId, 'hi');
    await client.close();
    const out = wire.filter((w) => w.dir === 'out').map((w) => (JSON.parse(w.line) as { method?: string }).method);
    assert.deepEqual(out, ['initialize', 'session/new', 'session/prompt']);
    const inbound = wire.filter((w) => w.dir === 'in');
    // 2 handshake responses + 10 updates + 1 prompt response
    assert.equal(inbound.length, 13);
    assert.ok(inbound.every((w) => !w.line.endsWith('\n')));
  });

  it('observe() tees notifications without consuming them', async () => {
    const client = makeClient('ok');
    const teed: string[] = [];
    const stop = client.observe((n) => teed.push(n.method));
    const { seen, closed } = collect(client);
    const { sessionId } = await client.openSession({ cwd: REPO_ROOT });
    await client.prompt(sessionId, 'hi');
    stop();
    await client.close();
    await closed;
    assert.equal(teed.length, seen.length);
    assert.ok(teed.length >= 10);
  });
});

describe('AcpClient on the REAL kiro-cli 2.21.2 recording', () => {
  // Expectations come from the recording itself, not hand-copied values.
  const recorded = readFileSync(join(HERE, 'fixtures/kiro/acp-prompt-2.21.2.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('>> ') && !l.startsWith('!! '))
    .map((l) => JSON.parse(l) as Record<string, any>);
  const newResult = recorded.find((m) => m.result?.sessionId)!.result;
  const promptResult = recorded.filter((m) => m.result?.stopReason !== undefined).at(-1)!.result;

  it('the bare generic client opens a session and runs the recorded prompt turn', async () => {
    const log = logPath('kiro-real');
    const client = makeClient('ok', { server: KIRO_SERVER, log });
    const { seen, closed } = collect(client);
    const opened = await client.openSession({ cwd: REPO_ROOT });
    assert.equal(opened.sessionId, newResult.sessionId);
    const result = await client.prompt(opened.sessionId, 'hello');
    assert.equal(result.stopReason, promptResult.stopReason);
    await client.close();
    await closed;
    assert.deepEqual(methods(log), ['initialize', 'session/new', 'session/prompt']);
    assert.ok(updateKinds(seen).includes('agent_message_chunk'));
  });
});

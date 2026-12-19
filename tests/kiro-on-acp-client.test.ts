import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { AcpClient, AcpError, denyAllPermissions as genericDeny } from '../src/adapters/acp/index.ts';
import { denyAllPermissions, KiroAcpClient, KiroAcpError } from '../src/adapters/kiro-acp.ts';

// Proof that Kiro runs THROUGH the generic client (#329), against the real
// kiro-cli 2.21.2 recording replayed by the Kiro fake server.

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = join(HERE, '..');
const SERVER = join(HERE, 'fixtures/kiro/fake-acp-server.ts');
const isBun = (process.versions as { bun?: string }).bun !== undefined;
const clients: KiroAcpClient[] = [];

after(async () => {
  await Promise.all(clients.map((c) => c.close()));
});

function makeKiro(scenario: string, onWire?: (dir: 'in' | 'out', line: string) => void, startupMs = 15_000): KiroAcpClient {
  const client = new KiroAcpClient({
    command: process.execPath,
    args: isBun ? [SERVER] : ['--import', 'tsx', SERVER],
    cwd: REPO_ROOT,
    env: { FAKE_ACP_SCENARIO: scenario },
    startupMs,
    termGraceMs: 300,
    killGraceMs: 300,
    ...(onWire ? { onWire } : {}),
  });
  clients.push(client);
  return client;
}

describe('KiroAcpClient is the generic AcpClient', () => {
  it('is an instance of AcpClient, and KiroAcpError of AcpError', () => {
    const client = makeKiro('ok');
    assert.ok(client instanceof AcpClient);
    const err = new KiroAcpError('initialize', 'x');
    assert.ok(err instanceof AcpError);
    assert.equal(err.name, 'KiroAcpError');
    assert.equal(err.message, 'kiro acp [initialize]: x');
    assert.equal(denyAllPermissions, genericDeny, 'one shared deny-all policy');
  });

  it("the base wire tap sees the recorded 2.21.2 traffic during a Kiro handshake and prompt", async () => {
    const wire: Array<{ dir: string; line: string }> = [];
    const client = makeKiro('ok', (dir, line) => wire.push({ dir, line }));
    client.start();
    const drained = (async () => {
      for await (const _ of client.notifications) void _;
    })();
    const receipt = await client.handshake({ cwd: REPO_ROOT, model: 'claude-haiku-4.5', requireModelAck: true });
    await client.prompt(receipt.sessionId, 'hello');
    await client.close();
    await drained;

    const recorded = readFileSync(join(HERE, 'fixtures/kiro/acp-prompt-2.21.2.jsonl'), 'utf8');
    const sessionId = (/"sessionId":"([^"]+)"/.exec(recorded) ?? [])[1];
    assert.equal(receipt.sessionId, sessionId);

    const out = wire.filter((w) => w.dir === 'out').map((w) => (JSON.parse(w.line) as { method?: string }).method);
    assert.deepEqual(out, ['initialize', 'session/new', 'session/set_model', 'session/prompt']);
    const inbound = wire.filter((w) => w.dir === 'in').map((w) => w.line);
    assert.ok(inbound.some((l) => l.includes('_kiro.dev/')), 'vendor notices pass through the generic tap');
    assert.ok(inbound.some((l) => l.includes(`"sessionId":"${sessionId}"`)));
  });

  it('keeps the kiro error prefix on a generic transport failure', async () => {
    const client = makeKiro('silent-initialize', undefined, 300);
    client.start();
    await assert.rejects(client.handshake({ cwd: REPO_ROOT }), (err: unknown) => {
      assert.ok(err instanceof KiroAcpError);
      assert.equal(err.phase, 'initialize');
      assert.match(err.message, /^kiro acp \[initialize\]: initialize did not respond within 300ms/);
      return true;
    });
  });
});

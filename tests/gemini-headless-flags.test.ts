// Gemini CLI 0.56.0 rejects `--blocked-tools` and `--mcp-config` with
// "Unknown arguments" and exits 1, so a sandboxed headless run died before
// it started. The adapter now blocks tools through a `--policy` TOML file
// (deny rules) and loads MCP servers through a per-run system settings file
// named by GEMINI_CLI_SYSTEM_SETTINGS_PATH. These tests pin the argv, the
// files the adapter writes, the env it sets, and the cleanup.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { GeminiAdapter, geminiSandboxArgs } from '../src/adapters/gemini.ts';
import { FakeChild, fakeSpawnFn, type FakeSpawnCall } from './helpers/fake-child.ts';

const REMOVED_FLAGS = ['--blocked-tools', '--mcp-config'];

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'ach-gemini-flags-test-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** An adapter whose "OS default" system settings file lives in a temp dir (absent unless written). */
function makeAdapter(child: FakeChild, calls: FakeSpawnCall[], systemSettingsPath?: string): GeminiAdapter {
  return new GeminiAdapter({
    spawnFn: fakeSpawnFn(child, calls),
    systemSettingsPath: systemSettingsPath ?? path.join(tempDir(), 'no-such-system-settings.json'),
  });
}

function flagValues(args: string[], flag: string): string[] {
  const out: string[] = [];
  args.forEach((a, i) => {
    if (a === flag) out.push(args[i + 1]!);
  });
  return out;
}

/** HOME with no ~/.gemini/policies, so only ach's policy file is passed. */
function bareHome(): Record<string, string> {
  return { HOME: tempDir(), GEMINI_CLI_HOME: '' };
}

describe('gemini headless flags accepted by gemini 0.56.0', () => {
  it('geminiSandboxArgs never emits --blocked-tools or --mcp-config', () => {
    const args = geminiSandboxArgs({
      allowedTools: ['read_file'],
      disallowedTools: ['run_shell_command'],
      permissionMode: 'ask',
      mcpConfig: '/tmp/mcp.json',
    });
    for (const f of REMOVED_FLAGS) assert.ok(!args.includes(f), `${f} must not be emitted`);
    assert.deepEqual(args, ['--allowed-tools', 'read_file', '--approval-mode', 'default']);
  });

  it('launch() blocks disallowedTools through a --policy deny file, not --blocked-tools', async () => {
    const child = new FakeChild();
    const calls: FakeSpawnCall[] = [];
    const adapter = makeAdapter(child, calls);
    const p = adapter.launch({
      prompt: 'x',
      env: bareHome(),
      sandbox: { disallowedTools: ['run_shell_command', 'write_file'] },
    });
    const args = calls[0]!.args;
    for (const f of REMOVED_FLAGS) assert.ok(!args.includes(f), `${f} must not be emitted`);
    const policies = flagValues(args, '--policy');
    assert.equal(policies.length, 1, 'one --policy (no user policies dir in this HOME)');
    const policyFile = policies[0]!;
    const toml = readFileSync(policyFile, 'utf8');
    assert.match(toml, /\[\[rule\]\]\ntoolName = \["run_shell_command","write_file"\]\ndecision = "deny"\npriority = 999\n/);
    assert.equal(statSync(policyFile).mode & 0o777, 0o600);
    // The default yolo still applies; the deny rule (user tier 4.999) outranks yolo's allow-all (1.998).
    assert.deepEqual(flagValues(args, '--approval-mode'), ['yolo']);
    child.close(0);
    await (await p).wait();
    assert.ok(!existsSync(policyFile), 'per-run policy file is removed after the run');
  });

  it('launch() keeps the user ~/.gemini/policies dir, which --policy would otherwise replace', async () => {
    const home = tempDir();
    const userPolicies = path.join(home, '.gemini', 'policies');
    mkdirSync(userPolicies, { recursive: true });
    const child = new FakeChild();
    const calls: FakeSpawnCall[] = [];
    const p = makeAdapter(child, calls).launch({
      prompt: 'x',
      env: { HOME: home, GEMINI_CLI_HOME: '' },
      sandbox: { disallowedTools: ['run_shell_command'] },
    });
    const policies = flagValues(calls[0]!.args, '--policy');
    assert.equal(policies.length, 2);
    assert.equal(policies[1], userPolicies);
    child.close(0);
    await p;
  });

  it('launch() honours GEMINI_CLI_HOME for the user policies dir', async () => {
    const gHome = tempDir();
    const userPolicies = path.join(gHome, '.gemini', 'policies');
    mkdirSync(userPolicies, { recursive: true });
    const child = new FakeChild();
    const calls: FakeSpawnCall[] = [];
    const p = makeAdapter(child, calls).launch({
      prompt: 'x',
      env: { HOME: tempDir(), GEMINI_CLI_HOME: gHome },
      sandbox: { disallowedTools: ['run_shell_command'] },
    });
    assert.deepEqual(flagValues(calls[0]!.args, '--policy').slice(1), [userPolicies]);
    child.close(0);
    await p;
  });

  it('policy TOML escapes names and maps run_shell_command(<prefix>) to commandPrefix', async () => {
    const child = new FakeChild();
    const calls: FakeSpawnCall[] = [];
    const p = makeAdapter(child, calls).launch({
      prompt: 'x',
      env: bareHome(),
      sandbox: { disallowedTools: ['we"ird\\tool', 'run_shell_command(git push)'] },
    });
    const toml = readFileSync(flagValues(calls[0]!.args, '--policy')[0]!, 'utf8');
    assert.ok(toml.includes('toolName = ["we\\"ird\\\\tool"]'), toml);
    assert.ok(toml.includes('toolName = "run_shell_command"\ncommandPrefix = "git push"\ndecision = "deny"'), toml);
    child.close(0);
    await p;
  });

  it('a parenthesised entry on any other tool is an error, not a silent no-op', async () => {
    const adapter = makeAdapter(new FakeChild(), []);
    await assert.rejects(
      adapter.launch({ prompt: 'x', env: bareHome(), sandbox: { disallowedTools: ['read_file(/etc)'] } }),
      /read_file\(\/etc\)/,
    );
  });

  it('launch() loads mcpConfig servers through GEMINI_CLI_SYSTEM_SETTINGS_PATH, not --mcp-config', async () => {
    const child = new FakeChild();
    const calls: FakeSpawnCall[] = [];
    const servers = { probe: { type: 'stdio', command: '/usr/bin/true' } };
    const p = makeAdapter(child, calls).launch({
      prompt: 'x',
      env: bareHome(),
      sandbox: { mcpConfig: { mcpServers: servers } },
    });
    const { args, opts } = calls[0]!;
    for (const f of REMOVED_FLAGS) assert.ok(!args.includes(f), `${f} must not be emitted`);
    const settingsPath = opts.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
    assert.ok(settingsPath, 'GEMINI_CLI_SYSTEM_SETTINGS_PATH is set for the child');
    assert.deepEqual(JSON.parse(readFileSync(settingsPath, 'utf8')), { mcpServers: servers });
    assert.equal(statSync(settingsPath).mode & 0o777, 0o600);
    child.close(0);
    await (await p).wait();
    assert.ok(!existsSync(settingsPath), 'per-run settings file is removed after the run');
  });

  it('a string mcpConfig is a file path read relative to cwd', async () => {
    const cwd = tempDir();
    const servers = { fromfile: { command: 'node', args: ['srv.js'] } };
    writeFileSync(path.join(cwd, 'mcp.json'), JSON.stringify({ mcpServers: servers }));
    const child = new FakeChild();
    const calls: FakeSpawnCall[] = [];
    const p = makeAdapter(child, calls).launch({ prompt: 'x', cwd, env: bareHome(), sandbox: { mcpConfig: 'mcp.json' } });
    const settings = JSON.parse(readFileSync(calls[0]!.opts.env!.GEMINI_CLI_SYSTEM_SETTINGS_PATH!, 'utf8'));
    assert.deepEqual(settings.mcpServers, servers);
    child.close(0);
    await p;
  });

  it('a missing or malformed mcpConfig file fails the launch with its path', async () => {
    const cwd = tempDir();
    writeFileSync(path.join(cwd, 'bad.json'), '{"mcpServers": ');
    writeFileSync(path.join(cwd, 'noservers.json'), '{"servers": {}}');
    const adapter = makeAdapter(new FakeChild(), []);
    for (const file of ['missing.json', 'bad.json', 'noservers.json']) {
      await assert.rejects(
        adapter.launch({ prompt: 'x', cwd, env: bareHome(), sandbox: { mcpConfig: file } }),
        new RegExp(file.replace('.', '\\.')),
      );
    }
  });

  it('an existing system settings file is kept: its keys survive and its servers win a name clash', async () => {
    const sys = path.join(tempDir(), 'settings.json');
    writeFileSync(sys, JSON.stringify({ general: { vimMode: true }, mcpServers: { shared: { command: 'admin' }, adminonly: { command: 'a' } } }));
    const child = new FakeChild();
    const calls: FakeSpawnCall[] = [];
    const p = makeAdapter(child, calls, sys).launch({
      prompt: 'x',
      env: bareHome(),
      sandbox: { mcpConfig: { mcpServers: { shared: { command: 'mine' }, mine: { command: 'm' } } } },
    });
    const written = calls[0]!.opts.env!.GEMINI_CLI_SYSTEM_SETTINGS_PATH!;
    assert.notEqual(written, sys);
    assert.deepEqual(JSON.parse(readFileSync(written, 'utf8')), {
      general: { vimMode: true },
      mcpServers: { shared: { command: 'admin' }, adminonly: { command: 'a' }, mine: { command: 'm' } },
    });
    child.close(0);
    await p;
  });

  it('a GEMINI_CLI_SYSTEM_SETTINGS_PATH already in the child env is the base file', async () => {
    const sys = path.join(tempDir(), 'custom-system.json');
    writeFileSync(sys, JSON.stringify({ security: { folderTrust: { enabled: false } } }));
    const child = new FakeChild();
    const calls: FakeSpawnCall[] = [];
    const p = makeAdapter(child, calls).launch({
      prompt: 'x',
      env: { ...bareHome(), GEMINI_CLI_SYSTEM_SETTINGS_PATH: sys },
      sandbox: { mcpConfig: { mcpServers: { m: { command: 'm' } } } },
    });
    const written = JSON.parse(readFileSync(calls[0]!.opts.env!.GEMINI_CLI_SYSTEM_SETTINGS_PATH!, 'utf8'));
    assert.deepEqual(written, { security: { folderTrust: { enabled: false } }, mcpServers: { m: { command: 'm' } } });
    child.close(0);
    await p;
  });

  it('an unparseable existing system settings file fails loudly instead of being dropped', async () => {
    const sys = path.join(tempDir(), 'settings.json');
    writeFileSync(sys, '{ not json');
    await assert.rejects(
      makeAdapter(new FakeChild(), [], sys).launch({ prompt: 'x', env: bareHome(), sandbox: { mcpConfig: { mcpServers: {} } } }),
      /settings\.json/,
    );
  });

  it('spawn() and resume() use the same replacements', async () => {
    for (const mode of ['spawn', 'resume'] as const) {
      const child = new FakeChild();
      const calls: FakeSpawnCall[] = [];
      const adapter = makeAdapter(child, calls);
      const sandbox = { disallowedTools: ['run_shell_command'], mcpConfig: { mcpServers: { m: { command: 'm' } } } };
      const handle =
        mode === 'spawn'
          ? adapter.spawn('x', { env: bareHome(), sandbox })
          : adapter.resume('sess-1', 'x', { env: bareHome(), sandbox });
      const { args, opts } = calls[0]!;
      for (const f of REMOVED_FLAGS) assert.ok(!args.includes(f), `${mode}: ${f} must not be emitted`);
      assert.equal(flagValues(args, '--policy').length, 1, `${mode}: --policy`);
      const settingsPath = opts.env!.GEMINI_CLI_SYSTEM_SETTINGS_PATH!;
      assert.ok(existsSync(settingsPath), `${mode}: settings file written`);
      child.close(0);
      await handle.wait();
      assert.ok(!existsSync(settingsPath), `${mode}: settings file removed`);
    }
  });

  it('no disallowedTools and no mcpConfig: no --policy, no settings env, no scratch (control)', async () => {
    const child = new FakeChild();
    const calls: FakeSpawnCall[] = [];
    const p = makeAdapter(child, calls).launch({ prompt: 'x', env: bareHome(), sandbox: { permissionMode: 'ask' } });
    assert.ok(!calls[0]!.args.includes('--policy'));
    assert.equal(calls[0]!.opts.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH, undefined);
    child.close(0);
    await p;
  });
});

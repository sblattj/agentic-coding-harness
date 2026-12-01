// Abort must end a run whose agent CLI forked a stdio-sharing worker.
//
// Real process tree, no fake spawnFn: tests/fixtures/process-tree/gemini is a
// launcher that no-ops SIGTERM and relaunches itself as a worker with stdio
// inherited; the worker writes stderr forever. Killing only the direct child
// leaves the worker holding the harness's pipes, so 'close' never fires and
// the run never settles (the wall timer fires, but nothing ends). A fake
// child that emits 'close' on kill would pass on the broken code, which is
// why every case here spawns the real fixture.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AgyAdapter } from '../src/adapters/agy.ts';
import { ClaudeCodeAdapter } from '../src/adapters/claude.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { GeminiAdapter } from '../src/adapters/gemini.ts';
import { ABORT_DRAIN_MS } from '../src/adapters/shared.ts';
import type { AgentAdapter } from '../src/core/types.ts';
import { createDriver } from '../src/core/driver.ts';
import { listRunRecords } from '../src/core/registry.ts';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(here, 'fixtures', 'process-tree');
const FIXTURE = join(FIXTURE_DIR, 'gemini');
const CLI = join(here, '..', 'src', 'cli', 'ach.ts');
const isBun = (process.versions as { bun?: string }).bun !== undefined;
const posix = process.platform !== 'win32';

// The adapter's SIGTERM -> SIGKILL grace (runJsonlCli killGraceMs default).
const KILL_GRACE_MS = 5000;
// launchDriverHandle waits up to 2s for a session id before launch() returns,
// and the wall clock starts after that; the fixture never reports one to claude.
const LAUNCH_WAIT_MS = 2000;
// Upper bound for a run cut off at wallMs: launch wait + wall + TERM->KILL
// grace + the post-KILL drain (ABORT_DRAIN_MS) + scheduling slack.
const bound = (wallMs: number): number => LAUNCH_WAIT_MS + wallMs + KILL_GRACE_MS + ABORT_DRAIN_MS + 2000;

const tmp = (p: string): string => mkdtempSync(join(tmpdir(), `ach-ptree-${p}-`));

function fixturePids(pidfile: string): { role: string; pid: number }[] {
  if (!existsSync(pidfile)) return [];
  return readFileSync(pidfile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [role, pid] = l.split(' ');
      return { role: role!, pid: Number(pid) };
    });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Test hygiene only: a failed (red) run must not leak the fixture tree. */
function reap(pidfile: string): void {
  for (const { pid } of fixturePids(pidfile)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

/** Resolve p, or reject with a named timeout after ms. */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: still running after ${ms}ms (hung)`)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

interface CliRun {
  child: ReturnType<typeof spawn>;
  done: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
}

function startCli(args: string[], env: Record<string, string>): CliRun {
  const child = spawn(process.execPath, isBun ? [CLI, ...args] : ['--import', 'tsx', CLI, ...args], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (b: Buffer) => (stdout += b.toString('utf8')));
  child.stderr!.on('data', (b: Buffer) => (stderr += b.toString('utf8')));
  // 'exit', not 'close': on the broken code a leaked worker keeps ach's
  // inherited pipes open after ach itself is gone.
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve) => {
    child.once('exit', (code, signal) => setTimeout(() => resolve({ code, signal, stdout, stderr }), 200));
  });
  return { child, done };
}

describe('abort kills the whole agent process tree (launcher + stdio-sharing worker)', { skip: !posix }, () => {
  // Bound for driver.run: wall + the adapter's TERM->KILL grace + drain slack.
  // The fixture stands in for each CLI: the run loop under test is the
  // adapter's spawn/abort/drain, not its stdout parser.
  const ADAPTERS: Record<string, () => AgentAdapter> = {
    gemini: () => new GeminiAdapter({ command: FIXTURE }),
    agy: () => new AgyAdapter({ command: FIXTURE }),
    codex: () => new CodexAdapter({ command: FIXTURE }),
    claude: () => new ClaudeCodeAdapter({ command: FIXTURE, stateDir: tmp('claude-state') }),
  };

  const driverRun = async (agent: string, wallMs: number, env: Record<string, string>, pidfile: string) => {
    const regDir = tmp('reg');
    const driver = createDriver({
      adapters: { [agent]: ADAPTERS[agent]!() },
      stateDir: tmp('state'),
      registry: { stateDir: regDir },
    });
    const started = Date.now();
    const result = await within(
      driver.run(agent, { prompt: 'x', model: 'stub', budget: { wallMs }, env: { FIXTURE_PIDFILE: pidfile, ...env } }),
      bound(wallMs),
      'driver.run',
    );
    const elapsed = Date.now() - started;
    assert.equal(result.exitStatus, 'timeout');
    assert.ok(result.warnings.some((w) => w.includes(`wall-clock ${wallMs}ms exceeded`)), `warnings: ${result.warnings.join(' | ')}`);
    assert.ok(elapsed < bound(wallMs), `run took ${elapsed}ms`);
    const recs = listRunRecords(regDir);
    assert.equal(recs.length, 1);
    assert.equal(recs[0]!.status, 'aborted');
    assert.equal(recs[0]!.exitStatus, 'timeout');
    const pids = fixturePids(pidfile);
    assert.deepEqual(pids.map((p) => p.role).sort(), ['parent', 'worker']);
    return pids;
  };

  for (const [agent, name, env] of [
    ['gemini', 'the launcher no-ops SIGTERM, the worker dies on it', {}],
    ['gemini', 'the worker no-ops SIGTERM too, so only the group SIGKILL ends it', { FIXTURE_WORKER_IGNORES_TERM: '1' }],
    ['agy', 'the worker no-ops SIGTERM too', { FIXTURE_WORKER_IGNORES_TERM: '1' }],
    ['codex', 'the worker no-ops SIGTERM too', { FIXTURE_WORKER_IGNORES_TERM: '1' }],
    ['claude', 'the worker no-ops SIGTERM too', { FIXTURE_WORKER_IGNORES_TERM: '1' }],
  ] as const) {
    it(`driver.run through the ${agent} adapter (${name}): the wall ends the run, the record is finalized, no fixture pid survives`, async () => {
      const pidfile = join(tmp('pids'), 'pids');
      try {
        const pids = await driverRun(agent, 500, env, pidfile);
        assert.ok(await waitFor(() => pids.every((p) => !alive(p.pid)), 2000), `fixture pids still alive: ${pids.filter((p) => alive(p.pid)).map((p) => `${p.role} ${p.pid}`).join(', ')}`);
      } finally {
        reap(pidfile);
      }
    });
  }

  for (const agent of ['gemini', 'claude'] as const) it(`${agent}: a worker that escapes the process group but keeps the pipes cannot hold the run open (bounded drain)`, async () => {
    const pidfile = join(tmp('pids'), 'pids');
    try {
      const pids = await driverRun(agent, 500, { FIXTURE_WORKER_ESCAPES: '1' }, pidfile);
      // The group kill reached the launcher; the escaped worker is out of
      // reach by design (the test reaps it below). The run settled anyway.
      const parent = pids.find((p) => p.role === 'parent')!;
      assert.ok(await waitFor(() => !alive(parent.pid), 2000), 'launcher survived the group kill');
    } finally {
      reap(pidfile);
    }
  });

  it('ach run --agent gemini: the wall ends the run and ach prints its RunResult', async () => {
    const pidfile = join(tmp('pids'), 'pids');
    const state = tmp('cli-state');
    const wallMs = 500;
    const run = startCli(['run', '--agent', 'gemini', '--model', 'stub', '--wall-ms', String(wallMs), '--json', 'x'], {
      PATH: `${FIXTURE_DIR}:${process.env.PATH ?? ''}`,
      AGENTIC_CODING_HARNESS_STATE_DIR: state,
      FIXTURE_PIDFILE: pidfile,
    });
    try {
      const out = await within(run.done, wallMs + KILL_GRACE_MS + 8000, 'ach run');
      const result = JSON.parse(out.stdout) as { exitStatus: string; runId: string };
      assert.equal(result.exitStatus, 'timeout', out.stderr.slice(-2000));
      const recs = listRunRecords(state);
      assert.equal(recs.length, 1);
      assert.equal(recs[0]!.runId, result.runId);
      assert.equal(recs[0]!.status, 'aborted');
      const pids = fixturePids(pidfile);
      assert.ok(await waitFor(() => pids.every((p) => !alive(p.pid)), 2000), 'fixture tree survived ach');
    } finally {
      run.child.kill('SIGKILL');
      reap(pidfile);
    }
  });

  it('a SIGTERMed ach run still prints its RunResult and finalizes the record (not "running")', async () => {
    const pidfile = join(tmp('pids'), 'pids');
    const state = tmp('cli-term');
    const run = startCli(['run', '--agent', 'gemini', '--model', 'stub', '--wall-ms', '60000', '--json', 'x'], {
      PATH: `${FIXTURE_DIR}:${process.env.PATH ?? ''}`,
      AGENTIC_CODING_HARNESS_STATE_DIR: state,
      FIXTURE_PIDFILE: pidfile,
    });
    try {
      assert.ok(await waitFor(() => fixturePids(pidfile).some((p) => p.role === 'worker'), 15000), 'fixture worker never started');
      await new Promise((r) => setTimeout(r, 300));
      run.child.kill('SIGTERM');
      const out = await within(run.done, KILL_GRACE_MS + 5000, 'ach run after SIGTERM');
      assert.notEqual(out.stdout.trim(), '', `empty RunResult; stderr: ${out.stderr.slice(-2000)}`);
      const result = JSON.parse(out.stdout) as { exitStatus: string; runId: string };
      assert.equal(result.exitStatus, 'aborted');
      const recs = listRunRecords(state);
      assert.equal(recs.length, 1);
      assert.equal(recs[0]!.runId, result.runId);
      assert.notEqual(recs[0]!.status, 'running');
      assert.equal(recs[0]!.status, 'aborted');
      const pids = fixturePids(pidfile);
      assert.ok(await waitFor(() => pids.every((p) => !alive(p.pid)), 2000), 'fixture tree survived ach');
    } finally {
      run.child.kill('SIGKILL');
      reap(pidfile);
    }
  });
});

// A host process that runs one agent through the driver, for
// tests/adapter-process-tree.test.ts. The agent is the launcher-shaped fixture
// next to this file. argv[2] picks the adapter, argv[3] the host's own signal
// handling:
//   none     no handler of its own (ach workflow, a bakeoff, a script)
//   abort    driver.installSignalAbort: the run is aborted and settles, then
//            the host writes the outcome to $HOST_OUTFILE and exits normally
//   isolate  an --isolate --cleanup workspace (src/core/isolate.ts), whose
//            handler removes the worktree and exits only when no one else listens
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCodeAdapter } from '../../../src/adapters/claude.ts';
import { GeminiAdapter } from '../../../src/adapters/gemini.ts';
import { createDriver } from '../../../src/core/driver.ts';
import { prepareIsolation } from '../../../src/core/isolate.ts';

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'gemini');
const tmp = (p: string): string => mkdtempSync(join(tmpdir(), `ach-host-${p}-`));
const agent = process.argv[2] ?? 'gemini';
const mode = process.argv[3] ?? 'none';
const adapter = agent === 'claude' ? new ClaudeCodeAdapter({ command: fixture, stateDir: tmp('claude') }) : new GeminiAdapter({ command: fixture });
const driver = createDriver({ adapters: { [agent]: adapter }, stateDir: tmp('state'), registry: { stateDir: tmp('reg') } });
const runId = `host-${process.pid}`;

let cwd: string | undefined;
if (mode === 'isolate') {
  const repo = tmp('repo');
  const git = (...a: string[]): void => {
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { stdio: 'ignore' });
  };
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  const ws = prepareIsolation(runId, repo, { cleanup: true, stateDir: tmp('iso') });
  cwd = ws.path;
  writeFileSync(process.env.HOST_OUTFILE ?? '/dev/null', `worktree ${ws.path}\n`);
}
if (mode === 'abort') driver.installSignalAbort(runId);

const result = await driver.run(agent, {
  runId,
  prompt: 'x',
  model: 'stub',
  budget: { wallMs: 60_000 },
  ...(cwd !== undefined ? { cwd } : {}),
  env: { FIXTURE_PIDFILE: process.env.FIXTURE_PIDFILE ?? '', FIXTURE_WORKER_QUIET: '1' },
});
if (mode === 'abort') writeFileSync(process.env.HOST_OUTFILE ?? '/dev/null', `status ${result.exitStatus}\n`);

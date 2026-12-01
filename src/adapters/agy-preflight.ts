/**
 * Antigravity CLI (`agy`) preflight (#301): prove as much of an agy run's
 * setup as can be proven WITHOUT sending a prompt, before any run starts.
 *
 * Checks, in order:
 *   executable  `agy --version` starts and exits 0
 *   keychain    (macOS) the run HOME can reach a login keychain: agy keeps
 *               its Google sign-in in the OS keychain, and keychain search
 *               follows HOME, so an isolated run HOME without
 *               <HOME>/Library/Keychains is signed out
 *   auth        `agy models` under the run HOME lists models. It is a
 *               model-list call, not a prompt: no tokens are spent. A
 *               signed-out agy prints "Please sign in ..." and exits 1
 *               (observed on agy 1.5.21 with a fresh HOME; the same call
 *               lists models once <HOME>/Library/Keychains links the real
 *               login keychains).
 *   model       a requested --model is one of the listed ids. A miss is
 *               `unproven`, not `failed`: agy also accepts ids it does not
 *               list (observed: `--model gemini-4-neon` runs, though only
 *               gemini-4-neon-<effort> ids are listed). A bogus id fails at
 *               the run's start with 0 tokens anyway.
 *
 * An API key in env does not replace the sign-in: with GEMINI_API_KEY set and
 * a fresh HOME, agy 1.5.21 ends `-p` with "authentication failed or timed
 * out", so `auth` does not pass on a key alone.
 *
 * HONESTY. Every check is verified / failed / unproven, and the receipt lists
 * what a preflight cannot prove. A green preflight is about setup, never
 * about outcome.
 */

import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from '../core/home.ts';
import { maskIdentity, type PreflightStatus } from './kiro-preflight.ts';
import { defaultSpawnFn, type SpawnFn } from './shared.ts';

export type AgyPreflightCheckName = 'executable' | 'keychain' | 'auth' | 'model';

export interface AgyPreflightCheck {
  name: AgyPreflightCheckName;
  status: PreflightStatus;
  detail: string;
  hint?: string;
  ms: number;
}

export interface AgyPreflightReceipt {
  ok: boolean;
  checks: AgyPreflightCheck[];
  /** What this preflight structurally cannot prove. */
  unproven: string[];
  receipt: {
    cliVersion?: string;
    home: string;
    models?: string[];
  };
}

export interface AgyPreflightConfig {
  /** The agy binary. Default `agy` on the env's PATH, the adapter's default. */
  command?: string;
  spawnFn?: SpawnFn;
  cwd?: string;
  /** The HOME the run will use. Default: the env's HOME. */
  home?: string;
  /** Model whose availability to verify. */
  model?: string;
  /** Base env for the probes (HOME is overridden by `home`). Default process.env. */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Per-probe timeout. Default 30 s. */
  timeoutMs?: number;
}

export const AGY_SIGN_IN_HINT =
  'run `agy` once (no arguments) and sign in; for an isolated run HOME on macOS, link <HOME>/Library/Keychains to ~/Library/Keychains';

const ALWAYS_UNPROVEN = ['task success', 'downstream tool dependencies', 'quota left on the subscription'];

interface Captured {
  code: number | null;
  stdout: string;
  stderr: string;
}

function capture(spawnFn: SpawnFn, command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Captured> {
  return new Promise<Captured>((resolve) => {
    let child;
    try {
      child = spawnFn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: null, stdout: '', stderr: err instanceof Error ? err.message : String(err) });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => {
      stdout += c;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (c: string) => {
      stderr += c;
    });
    let settled = false;
    const done = (r: Captured): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try {
        child?.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      done({ code: null, stdout, stderr: `${stderr}\ntimed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();
    child.once('error', (err: Error) => done({ code: null, stdout, stderr: `${stderr}${err.message}` }));
    child.once('close', (code: number | null) => done({ code, stdout, stderr }));
  });
}

/** Model ids from `agy models` output: `<id>\t<label>` rows; the "Fetching ..." banner is skipped. */
export function parseAgyModels(stdout: string): string[] {
  const ids: string[] = [];
  for (const line of stdout.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const id = line.slice(0, tab).trim();
    if (/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)) ids.push(id);
  }
  return ids;
}

function lastLine(s: string): string {
  const lines = s.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  return maskIdentity(lines[lines.length - 1] ?? '');
}

/** True when `<home>/Library/Keychains` resolves to a dir holding a login keychain. */
function keychainState(home: string): { ok: boolean; detail: string } {
  const dir = path.join(home, 'Library', 'Keychains');
  let real: string;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return { ok: false, detail: `${dir} does not exist: agy cannot read its Google sign-in from the login keychain under this HOME` };
  }
  let names: string[];
  try {
    names = fs.readdirSync(real);
  } catch (e) {
    return { ok: false, detail: `${dir} is not readable: ${e instanceof Error ? e.message : String(e)}` };
  }
  const login = names.find((n) => n.startsWith('login.keychain'));
  if (login === undefined) return { ok: false, detail: `${dir} holds no login keychain` };
  return { ok: true, detail: `${dir}${real !== dir ? ` -> ${real}` : ''} holds ${login}` };
}

/**
 * Run every provable check. Resolves a receipt and never throws on a failed
 * check: a failure IS the result.
 */
export async function agyPreflight(cfg: AgyPreflightConfig = {}): Promise<AgyPreflightReceipt> {
  const baseEnv = cfg.env ?? process.env;
  const home = cfg.home ?? homeDir(baseEnv);
  const env: NodeJS.ProcessEnv = { ...baseEnv, HOME: home };
  const command = cfg.command ?? 'agy';
  const spawnFn = cfg.spawnFn ?? defaultSpawnFn;
  const cwd = cfg.cwd ?? process.cwd();
  const platform = cfg.platform ?? process.platform;
  const timeoutMs = cfg.timeoutMs ?? 30_000;
  const checks: AgyPreflightCheck[] = [];
  const receipt: AgyPreflightReceipt['receipt'] = { home };
  const add = (name: AgyPreflightCheckName, status: PreflightStatus, detail: string, ms: number, hint?: string): void => {
    checks.push({ name, status, detail, ms, ...(hint !== undefined && status === 'failed' ? { hint } : {}) });
  };

  // --- executable --------------------------------------------------------
  let t0 = Date.now();
  const v = await capture(spawnFn, command, ['--version'], cwd, env, timeoutMs);
  const versionLine = v.stdout.trim().split('\n')[0]?.trim() ?? '';
  if (v.code === 0 && versionLine !== '') {
    receipt.cliVersion = versionLine;
    add('executable', 'verified', `${command} --version -> ${versionLine}`, Date.now() - t0);
  } else {
    add(
      'executable',
      'failed',
      `${command} --version ${v.code === null ? 'did not run' : `exited ${v.code}`}: ${lastLine(v.stderr || v.stdout) || '(no output)'}`,
      Date.now() - t0,
      'install the Antigravity CLI (its installer puts `agy` in ~/.local/bin) or put `agy` on PATH',
    );
    add('keychain', 'unproven', 'skipped: the binary did not start', 0);
    add('auth', 'unproven', 'skipped: the binary did not start', 0);
    if (cfg.model !== undefined) add('model', 'unproven', 'skipped: the binary did not start', 0);
    return { ok: false, checks, unproven: ALWAYS_UNPROVEN, receipt };
  }

  // --- keychain (macOS) ---------------------------------------------------
  t0 = Date.now();
  if (platform === 'darwin') {
    const k = keychainState(home);
    add('keychain', k.ok ? 'verified' : 'failed', k.detail, Date.now() - t0, `link ${path.join(home, 'Library', 'Keychains')} to ~/Library/Keychains, or run with the real HOME`);
  } else {
    add('keychain', 'unproven', `not macOS (${platform}): where agy keeps its sign-in here is not checked`, 0);
  }

  // --- auth (and the model list) -------------------------------------------
  t0 = Date.now();
  const m = await capture(spawnFn, command, ['models'], cwd, env, timeoutMs);
  const models = m.code === 0 ? parseAgyModels(m.stdout) : [];
  const keyNames = ['GEMINI_API_KEY', 'GOOGLE_API_KEY'].filter((k) => (baseEnv[k] ?? '') !== '');
  const keyNote = keyNames.length > 0 ? ` (${keyNames.join(', ')} set in env; agy does not sign in with a key alone)` : '';
  if (m.code === 0 && models.length > 0) {
    receipt.models = models;
    add('auth', 'verified', `agy models under HOME=${home} listed ${models.length} model(s)${keyNote}`, Date.now() - t0);
  } else {
    const why = lastLine(m.stderr || m.stdout) || '(no output)';
    add(
      'auth',
      'failed',
      `agy models under HOME=${home} ${m.code === null ? 'did not finish' : m.code === 0 ? 'listed no models' : `exited ${m.code}`}: ${why}${keyNote}`,
      Date.now() - t0,
      /sign in/i.test(m.stdout + m.stderr) ? AGY_SIGN_IN_HINT : 'check the network and run `agy models` by hand under that HOME',
    );
  }

  // --- model --------------------------------------------------------------
  if (cfg.model !== undefined) {
    if (receipt.models === undefined) add('model', 'unproven', `cannot check '${cfg.model}': no model list (auth failed)`, 0);
    else if (receipt.models.includes(cfg.model)) add('model', 'verified', `'${cfg.model}' is listed by agy models`, 0);
    else {
      add('model', 'unproven', `'${cfg.model}' is not listed by agy models (listed: ${receipt.models.join(', ')}); agy also accepts some unlisted ids, so only the run can tell`, 0);
    }
  }

  return { ok: checks.every((c) => c.status !== 'failed'), checks, unproven: ALWAYS_UNPROVEN, receipt };
}

/** One line per failed check, for an error message. */
export function agyPreflightFailures(r: AgyPreflightReceipt): string {
  return r.checks
    .filter((c) => c.status === 'failed')
    .map((c) => `${c.name}: ${c.detail}${c.hint !== undefined ? ` (fix: ${c.hint})` : ''}`)
    .join('; ');
}

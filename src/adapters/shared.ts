import { randomUUID } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import type { CanonicalEvent, RunHandle, RunOptions } from './types.ts';
import type {
  AdapterExit,
  AdapterProfileCheck,
  AdapterProfileIssue,
  AgentEvent as CoreAgentEvent,
  AgentHandle as CoreAgentHandle,
  CanonicalTokenRecord as CoreTokenRecord,
  KiroEffective,
} from '../core/types.js';

/**
 * Injectable child-process factory. Tests supply a fake that replays recorded
 * NDJSON fixtures through the exact same stdout/stderr plumbing production
 * uses; the default is node's spawn with shell:false.
 */
export type SpawnFn = (
  command: string,
  args: string[],
  opts: SpawnOptions,
) => ChildProcessLike;

export interface ChildProcessLike {
  /** OS pid; absent on fakes and on a failed spawn. Used for the group kill. */
  readonly pid?: number | undefined;
  stdout: Readable | null;
  stderr: Readable | null;
  stdin: Writable | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: 'error', listener: (err: Error) => void): this;
}

export const defaultSpawnFn: SpawnFn = (command, args, opts) =>
  nodeSpawn(command, args, { ...opts, shell: false });

/**
 * Agent CLIs run in their own process group (#292) so an abort reaches every
 * process they started: gemini-cli's launcher, for one, no-ops SIGTERM and
 * relaunches itself as a worker that inherits the stdio. Killing only the
 * direct child leaves that worker holding the harness's pipes, so the child's
 * 'close' never fires and the run never settles. Not on Windows (no groups).
 */
export const SPAWN_IN_OWN_GROUP = process.platform !== 'win32';

/**
 * Signal the process group a child leads (spawned with `detached:
 * SPAWN_IN_OWN_GROUP`), or the child alone when there is no group to reach:
 * Windows, a fake child without a pid, or an injected spawnFn that ignored
 * `detached` (ESRCH on the group). Never throws: an abort path must not.
 */
export function signalChildTree(child: { readonly pid?: number | undefined; kill(signal?: NodeJS.Signals): boolean }, signal: NodeJS.Signals): void {
  const pid = child.pid;
  // pid 0 or 1 would make -pid signal our own group or every process we own.
  if (SPAWN_IN_OWN_GROUP && typeof pid === 'number' && Number.isInteger(pid) && pid > 1) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      /* no such group: fall back to the child itself */
    }
  }
  try {
    child.kill(signal);
  } catch {
    /* already gone */
  }
}

/**
 * Terminal signals forwarded to live agent groups. A terminal sends Ctrl-C (and
 * a hangup, and `kill -TERM -<pgid>`) to its foreground process GROUP. An agent
 * leading its own group (#292) is outside it, so without forwarding, a host that
 * dies of the signal orphans the agent tree. That is every host except `ach run`:
 * ach workflow, a bakeoff, the MCP server, or a script that imports ach.
 */
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const liveGroups = new Set<number>();
const forwarders = new Map<NodeJS.Signals, () => void>();

function removeForwarders(): void {
  for (const [sig, h] of forwarders) process.removeListener(sig, h);
  forwarders.clear();
}

function installForwarders(): void {
  if (forwarders.size > 0 || liveGroups.size === 0) return;
  for (const sig of FORWARDED_SIGNALS) {
    const h = (): void => {
      // Prepended, so this runs before every other listener of this emit, and
      // the snapshot sees the host's own handlers even the ones that remove
      // themselves when they run (abortOnSignal, installSignalAbort).
      const othersHandle = process.listeners(sig).some((l) => l !== h);
      // The same signal the agents would have got from the terminal before
      // #292 (they were in the host's group then): same semantics as before.
      for (const pgid of liveGroups) {
        try {
          process.kill(-pgid, sig);
        } catch {
          /* group gone */
        }
      }
      // Off before the others run, so a host that exits only when no listener
      // is left (isolate.ts) still sees zero.
      removeForwarders();
      if (othersHandle) {
        // The host owns shutdown. Forward again on a later signal while any
        // agent is still alive.
        setImmediate(installForwarders);
        return;
      }
      // Nobody else handles it: die of it as the host would without us.
      process.kill(process.pid, sig);
    };
    forwarders.set(sig, h);
    process.prependListener(sig, h);
  }
}

/**
 * Track the process group a spawned agent leads, so the host's terminal
 * signals reach it (see FORWARDED_SIGNALS). Returns the untrack function; call
 * it once the run has settled (the group may outlive the direct child). A
 * no-op without own groups (Windows) or without a usable pid.
 */
export function trackChildGroup(pid: number | undefined): () => void {
  if (!SPAWN_IN_OWN_GROUP || typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1) return () => {};
  liveGroups.add(pid);
  installForwarders();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    liveGroups.delete(pid);
    if (liveGroups.size === 0) removeForwarders();
  };
}

/**
 * After the group SIGKILL, how long the run waits for the child's stdio to
 * close before it stops reading and settles anyway (#292): a descendant that
 * left the group (its own setsid/detached) can hold the pipes forever.
 */
export const ABORT_DRAIN_MS = 1000;

/** Accumulates stdout chunks and yields complete newline-terminated lines. */
export class LineAssembler {
  #buf = '';

  push(chunk: string): string[] {
    this.#buf += chunk;
    const lines: string[] = [];
    let idx: number;
    while ((idx = this.#buf.indexOf('\n')) !== -1) {
      lines.push(this.#buf.slice(0, idx).replace(/\r$/, ''));
      this.#buf = this.#buf.slice(idx + 1);
    }
    return lines;
  }

  /** Flush any trailing unterminated line (crash mid-line still yields data). */
  flush(): string[] {
    const rest = this.#buf.replace(/\r$/, '');
    this.#buf = '';
    return rest.length > 0 ? [rest] : [];
  }
}

type QueueState<T> =
  | { kind: 'open'; buffered: T[]; wake: (() => void) | null }
  | { kind: 'closed'; buffered: T[] };

/** Push-based async iterable of events (house CanonicalEvent by default). */
export class EventQueue<T = CanonicalEvent> implements AsyncIterable<T> {
  #state: QueueState<T> = { kind: 'open', buffered: [], wake: null };

  push(...events: T[]): void {
    // A zero-event push (e.g. a parsed line that maps to nothing) must not
    // wake a parked consumer: the wake closure treats "woken with an empty
    // buffer" as end-of-stream, which only close() may signal.
    if (events.length === 0) return;
    const s = this.#state;
    if (s.kind !== 'open') return;
    s.buffered.push(...events);
    const wake = s.wake;
    s.wake = null;
    wake?.();
  }

  /** Events pushed and not yet taken by a consumer. */
  get size(): number {
    return this.#state.buffered.length;
  }

  /** Stop accepting events; consumers may still drain what was buffered. */
  close(): void {
    const s = this.#state;
    if (s.kind !== 'open') return;
    this.#state = { kind: 'closed', buffered: s.buffered };
    s.wake?.();
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        const s = this.#state;
        if (s.buffered.length > 0) {
          return Promise.resolve({ value: s.buffered.shift()!, done: false });
        }
        if (s.kind === 'closed') {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          s.wake = () => {
            s.wake = null;
            if (s.buffered.length > 0) {
              resolve({ value: s.buffered.shift()!, done: false });
            } else {
              // Woken by close() with nothing buffered.
              resolve({ value: undefined, done: true });
            }
          };
        });
      },
    };
  }
}

export interface JsonlRunSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  /**
   * SandboxPolicy.scrubEnv (issue #8): `true` removes the known provider
   * credential/config-dir vars from the merged child env just before spawn;
   * a string array removes exactly those names. Applied AFTER spec.env
   * overlays process.env.
   */
  scrubEnv?: boolean | string[];
  /**
   * Text written to the child's stdin before it is closed (custom-agent
   * `--prompt-stdin`, #37). Absent: stdin is closed immediately, as before.
   */
  stdin?: string;
}

export interface JsonlRunConfig {
  spec: JsonlRunSpec;
  /** Parse one stdout JSONL record into zero or more canonical events. */
  parseLine: (line: string) => CanonicalEvent[];
  spawnFn?: SpawnFn;
  /** Grace period between SIGTERM and SIGKILL on abort. */
  killGraceMs?: number;
  /** After the SIGKILL, how long to wait for stdio to close (default ABORT_DRAIN_MS). */
  drainMs?: number;
  /**
   * Raw stdout tap: called with each stdout chunk EXACTLY as received (chunk
   * boundaries preserved, no line assembly) BEFORE the chunk is fed to
   * parseLine — so raw stdout is populated alongside canonical events. A
   * throwing tap never breaks the run (the exception is swallowed).
   */
  onOutput?: (chunk: string) => void;
  /**
   * Optional stderr hook. stderr lines are ALWAYS forwarded as `progress`
   * events (unchanged behaviour); when this is present it is called first for
   * every non-blank line and any events it returns are pushed BEFORE the
   * progress event. Used by the kiro adapter to turn
   * `[warn] failed to set model ...` into a `step` with `payload.kind:'modelAck'`.
   */
  onStderrLine?: (line: string) => CanonicalEvent[] | void;
  /**
   * Optional end-of-stdout hook: called once after the last stdout line was
   * parsed, before the queue closes. A stateful parser returns whatever it
   * still buffers (kiro's deferred tool starts, #107). A throwing hook never
   * breaks the run.
   */
  onStdoutEnd?: () => CanonicalEvent[] | void;
}

/**
 * Extract a function-typed `onOutput` from a passthrough RunSpec/RunOptions
 * (RunSpecSchema is .passthrough(), so callers can smuggle anything in).
 * Returns undefined for anything that is not a function.
 */
export function takeOnOutput(spec: { onOutput?: unknown; [key: string]: unknown }): ((chunk: string) => void) | undefined {
  return typeof spec.onOutput === 'function' ? (spec.onOutput as (chunk: string) => void) : undefined;
}

// ---------------------------------------------------------------------------
// Sandbox policy translation helpers (issue #8)
// ---------------------------------------------------------------------------

/**
 * Provider credential / config-dir env vars removed by
 * SandboxPolicy.scrubEnv:true before spawn. Credentials for the five backed
 * CLIs (claude: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN,
 * CLAUDE_CODE_OAUTH_TOKEN; codex: OPENAI_API_KEY; gemini: GEMINI_API_KEY,
 * GOOGLE_API_KEY, GOOGLE_APPLICATION_CREDENTIALS; kiro: KIRO_API_KEY plus
 * the AWS_* chain it authenticates through; prime: PRIME_API_KEY,
 * PRIME_TEAM_ID; copilot: COPILOT_GITHUB_TOKEN plus the BYOK provider keys —
 * GH_TOKEN / GITHUB_TOKEN are deliberately NOT scrubbed, other tools need
 * them, so pass them in an explicit scrubEnv array) and the config-dir overrides
 * that point a child at the caller's real authenticated config.
 * Harness-managed vars (e.g. the per-run CLAUDE_CONFIG_DIR the claude
 * adapter creates) are re-applied by each adapter after the scrub.
 */
export const PROVIDER_CREDENTIAL_ENV_VARS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'KIRO_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'PRIME_API_KEY',
  'PRIME_TEAM_ID',
  'COPILOT_GITHUB_TOKEN',
  'COPILOT_PROVIDER_API_KEY',
  'COPILOT_PROVIDER_BEARER_TOKEN',
  'COPILOT_HOME',
  'CURSOR_API_KEY',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'OPENCODE_CONFIG',
];

/**
 * Return a copy of `env` with the scrubbed vars removed (issue #8):
 * `true` drops PROVIDER_CREDENTIAL_ENV_VARS; a string array drops exactly
 * those names; undefined/false returns the input unchanged (no copy).
 */
export function scrubEnvVars<T extends Record<string, string | undefined>>(
  env: T,
  policy: boolean | string[] | undefined,
): T {
  if (policy === undefined || policy === false) return env;
  const drop = policy === true ? PROVIDER_CREDENTIAL_ENV_VARS : policy;
  const out = { ...env };
  for (const name of drop) delete out[name];
  return out;
}

/**
 * SandboxPolicy.mcpConfig as a CLI token: a string (file path) passes through
 * verbatim; an object is JSON-stringified for CLIs that accept inline JSON.
 */
export function mcpConfigToken(mcpConfig: string | Record<string, unknown>): string {
  return typeof mcpConfig === 'string' ? mcpConfig : JSON.stringify(mcpConfig);
}

// ---------------------------------------------------------------- profiles

/** Build an ok profile check (issue #9); warnings pass through untouched. */
export function profileCheckOk(warnings: AdapterProfileIssue[] = []): AdapterProfileCheck {
  return { ok: true, errors: [], warnings };
}

/**
 * Common spec sanity every CLI-lane adapter owns for itself (issue #9):
 * `model` and `resume` flow into CLI argv as bare values, so empty strings,
 * whitespace, and path separators are malformed, and a leading '-' risks the
 * CLI parsing the value as one of its own flags. Session ids never start
 * with '-' (they are uuid-ish tokens), so that is an error for resume and a
 * warning for model (exotic model ids at least plausibly exist).
 */
export function validateCliSessionProfile(
  spec: { model?: unknown; resume?: unknown },
): AdapterProfileCheck {
  const errors: AdapterProfileIssue[] = [];
  const warnings: AdapterProfileIssue[] = [];

  if (spec.model !== undefined) {
    if (typeof spec.model !== 'string' || spec.model.trim() === '') {
      errors.push({ field: 'model', message: 'must be a non-empty string when provided' });
    } else if (spec.model.startsWith('-')) {
      warnings.push({ field: 'model', message: `'${spec.model}' starts with '-' and may be parsed as a CLI flag` });
    }
  }

  if (spec.resume !== undefined) {
    if (typeof spec.resume !== 'string' || spec.resume.trim() === '') {
      errors.push({ field: 'resume', message: 'must be a non-empty session id when provided' });
    } else if (/[\s/\\]/.test(spec.resume)) {
      errors.push({ field: 'resume', message: `session id '${spec.resume}' must not contain whitespace or path separators` });
    } else if (spec.resume.startsWith('-')) {
      errors.push({ field: 'resume', message: `session id '${spec.resume}' starts with '-' and would be parsed as a CLI flag` });
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

/** ANSI escape sequences (CSI and OSC) a CLI may paint its stderr with. */
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** Strip ANSI escape sequences from one line of child output. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

/**
 * How many non-empty stderr lines (and bytes per line) the exit-reason tail
 * keeps. Wide enough that a real error is not pushed out by trailing routine
 * log lines (kiro-cli prints `[INFO] ...` lines after the failure).
 */
const STDERR_TAIL_LINES = 20;
const STDERR_TAIL_BYTES = 4096;

const WARN_LEVEL_RE = /\[warn(?:ing)?\]|(?:^|\s)WARN(?:ING)?(?=[\s:]|$)|\blevel=["']?warn(?:ing)?\b/i;
/** `error` stays a substring match so `TypeError:`/`ActionRequiredError:` still count. */
const FAILURE_RE = /error|\b(?:failed|not offered|denied|exceeded|unauthori[sz]ed|forbidden)\b/i;

/**
 * Routine log lines: `[INFO]`, ` DEBUG `, `TRACE:`, `level=info` and similar.
 * The bare token must be uppercase so prose like "no info" is not skipped.
 */
function isRoutineLogLine(line: string): boolean {
  return (
    /\[(?:info|debug|trace)\]/i.test(line) ||
    /(?:^|\s)(?:INFO|DEBUG|TRACE)(?=[\s:]|$)/.test(line) ||
    /\blevel=["']?(?:info|debug|trace)\b/i.test(line)
  );
}

/**
 * Pick the most telling stderr line for a nonzero-exit message. Routine
 * INFO/DEBUG/TRACE log lines are never picked. In order: the last line that
 * looks like a failure (error, failed, not offered, denied, ...), else the last
 * WARN line, else the last other non-empty line. Undefined when there is none.
 */
export function pickStderrReason(lines: readonly string[]): string | undefined {
  const clean = lines
    .map((l) => stripAnsi(l).trim())
    .filter((l) => l !== '' && !isRoutineLogLine(l));
  const last = (re: RegExp): string | undefined => {
    for (let i = clean.length - 1; i >= 0; i--) if (re.test(clean[i]!)) return clean[i];
    return undefined;
  };
  return last(FAILURE_RE) ?? last(WARN_LEVEL_RE) ?? clean[clean.length - 1];
}

/**
 * Shared run loop: spawn the CLI, feed stdout JSONL through parseLine, forward
 * stderr as progress events, and surface a non-zero exit as an error event.
 */
export function runJsonlCli(config: JsonlRunConfig): RunHandle {
  const { spec, parseLine } = config;
  const onStderrLine = config.onStderrLine;
  const onOutput = config.onOutput;
  const spawnFn = config.spawnFn ?? defaultSpawnFn;
  const killGraceMs = config.killGraceMs ?? 5000;
  const drainMs = config.drainMs ?? ABORT_DRAIN_MS;

  const queue = new EventQueue();
  let child: ChildProcessLike | null = null;
  let killed = false;
  // Set once the run has settled ('close', or the forced settle after abort).
  let closed = false;
  let untrackGroup: () => void = () => {};
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  const clearAbortTimers = (): void => {
    if (killTimer !== null) clearTimeout(killTimer);
    if (drainTimer !== null) clearTimeout(drainTimer);
    killTimer = null;
    drainTimer = null;
  };
  let resolveExit: ((code: number) => void) | null = null;
  const exitPromise = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  const settleExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    resolveExit?.(code !== null ? code : signal ? -1 : 0);
  };

  const start = (): ChildProcessLike => {
    const opts: SpawnOptions = {
      cwd: spec.cwd,
      // Snapshot the merged env (never alias live process.env into the
      // spawn options) and apply scrubEnv (issue #8) so ambient credentials
      // and anything layered in via spec.env are both covered.
      env: scrubEnvVars({ ...process.env, ...spec.env }, spec.scrubEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
      // Own process group, so abort() can signal every process the CLI
      // starts (#292). See SPAWN_IN_OWN_GROUP.
      detached: SPAWN_IN_OWN_GROUP,
    };
    const proc = spawnFn(spec.command, spec.args, opts);
    child = proc;
    // Forward the host's terminal signals to the group until the run settles.
    untrackGroup = trackChildGroup(proc.pid);

    proc.once('error', (err: Error) => {
      queue.push({ type: 'error', message: `failed to spawn ${spec.command}: ${err.message}` });
    });

    // An adapter hook (onStderrLine / onStdoutEnd) that already raised its own
    // error event has explained the failure; the exit message then stays bare
    // so the reason is not reported twice.
    let hookRaisedError = false;

    const assembler = new LineAssembler();
    proc.stdout?.on('data', (chunk: Buffer | string) => {
      // Raw tap first (exact chunk, boundaries preserved), always guarded:
      // a consumer tap must never break the run loop.
      if (onOutput) {
        try {
          onOutput(String(chunk));
        } catch {
          /* tap errors are deliberately swallowed */
        }
      }
      for (const line of assembler.push(String(chunk))) {
        if (line.trim() === '') continue;
        try {
          queue.push(...parseLine(line));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          queue.push({ type: 'error', message: `unparseable stdout line: ${message}` });
        }
      }
    });
    proc.stdout?.on('end', () => {
      for (const line of assembler.flush()) {
        if (line.trim() === '') continue;
        try {
          queue.push(...parseLine(line));
        } catch {
          queue.push({ type: 'error', message: 'unparseable trailing stdout line' });
        }
      }
      if (config.onStdoutEnd) {
        try {
          const tail = config.onStdoutEnd();
          if (tail) {
            if (tail.some((e) => e.type === 'error')) hookRaisedError = true;
            queue.push(...tail);
          }
        } catch {
          /* an end hook must never break the run */
        }
      }
    });

    const stderrAsm = new LineAssembler();
    // Bounded tail of stderr, so a nonzero exit can say why the child died
    // (e.g. kiro-cli's "monthly usage limit has been reached").
    const stderrTail: string[] = [];
    const emitStderr = (line: string): void => {
      if (line.trim() === '') return;
      stderrTail.push(line.length > STDERR_TAIL_BYTES ? line.slice(-STDERR_TAIL_BYTES) : line);
      if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift();
      if (onStderrLine) {
        try {
          const extra = onStderrLine(line);
          if (extra) {
            if (extra.some((e) => e.type === 'error')) hookRaisedError = true;
            queue.push(...extra);
          }
        } catch {
          /* a stderr hook must never break the run */
        }
      }
      queue.push({ type: 'progress', text: line });
    };
    proc.stderr?.on('data', (chunk: Buffer | string) => {
      for (const line of stderrAsm.push(String(chunk))) emitStderr(line);
    });
    proc.stderr?.on('end', () => {
      for (const line of stderrAsm.flush()) emitStderr(line);
    });

    if (spec.stdin !== undefined && proc.stdin) {
      // A child that exits without reading stdin raises EPIPE on the stream;
      // that is the child's choice, never a harness crash.
      proc.stdin.on('error', () => {});
      proc.stdin.end(spec.stdin);
    } else {
      proc.stdin?.end();
    }

    proc.once('close', (code, signal) => {
      closed = true;
      untrackGroup();
      if (killed) {
        // Aborted: reap whatever is left in the group (a member that closed
        // its stdio can outlive the leader), then drop the pending timers.
        signalChildTree(proc, 'SIGKILL');
        clearAbortTimers();
      }
      settleExit(code, signal);
      if (!killed && code !== null && code !== 0) {
        // Drain any unterminated trailing stderr so its reason is not lost
        // when 'close' wins the race with the stream's 'end'.
        for (const line of stderrAsm.flush()) emitStderr(line);
        const reason = hookRaisedError ? undefined : pickStderrReason(stderrTail);
        queue.push({
          type: 'error',
          message: `${spec.command} exited with code ${code}${signal ? ` (signal ${signal})` : ''}${reason ? `: ${reason}` : ''}`,
        });
      }
      queue.close();
    });

    return proc;
  };

  // Spawn eagerly: constructing a run starts the process, so abort() works
  // immediately and wait() cannot double-start.
  start();

  // Abort is TERM to the whole group, KILL to the whole group after the
  // grace, then a bounded drain (#292). The KILL is sent whether or not the
  // direct child is still alive (the launcher can be gone while its worker
  // lives), and the run cannot settle before it: the drain timer is armed
  // only after the KILL, and it is what settles a run whose pipes never close.
  const forceSettle = (proc: ChildProcessLike): void => {
    if (closed) return;
    closed = true;
    untrackGroup();
    try {
      proc.stdout?.destroy();
      proc.stderr?.destroy();
    } catch {
      /* best effort */
    }
    queue.push({
      type: 'progress',
      text: `harness: ${spec.command} stdio still open ${drainMs}ms after SIGKILL (a process outside its group holds it); stopped reading`,
    });
    settleExit(null, 'SIGKILL');
    queue.close();
  };

  const abort = (): void => {
    if (!child || killed) return;
    killed = true;
    const dying = child;
    signalChildTree(dying, 'SIGTERM');
    killTimer = setTimeout(() => {
      killTimer = null;
      signalChildTree(dying, 'SIGKILL');
      drainTimer = setTimeout(() => {
        drainTimer = null;
        forceSettle(dying);
      }, drainMs);
    }, killGraceMs);
  };

  const wait = (): Promise<number> => exitPromise;

  return { events: queue, wait, abort };
}

// ---------------------------------------------------------------------------
// Driver-contract bridge (src/core/types.ts)
//
// Maps the adapter-lane vocabulary (CanonicalEvent / CanonicalTokenRecord from
// ./types.ts, plus the per-adapter `step` / `usage.cost` extensions) onto the
// core AgentEvent union and AgentHandle shape consumed by src/core/driver.ts.
// ---------------------------------------------------------------------------

/** House token record (adapters/types.ts) — input is UNCACHED input only. */
export interface HouseTokens {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** 1h-TTL subset of cacheWriteTokens, when the producer split it (issue #105). */
  cacheWrite1hTokens?: number;
  /** Whole prompt length when these tokens are exactly one model request (core/types.ts). */
  requestPromptTokens?: number;
  outputTokens: number;
  reasoningTokens: number | null;
  totalTokens: number | null;
  durationMs: number | null;
  raw: unknown;
  /**
   * Producer sidecar (kiro credits metering: `credits`, `creditsCumulative`,
   * `tokensAvailable:false`, `contextUsagePercentage`, …). MERGED through the
   * bridge below — never rebuilt — so the driver, registry and report can tell
   * "credits only, tokens unavailable" from "zero tokens".
   */
  extra?: Record<string, unknown>;
}

/** House event or a lane extension ({type:'step'} from opencode, {type:'step',
 *  payload} from kiro, {type:'usage', cost} from opencode). */
export type HouseEventLike =
  | CanonicalEvent
  | { type: 'step'; payload?: unknown }
  | { type: 'usage'; tokens: HouseTokens; cost?: number | null };

export function toCoreTokenRecord(
  agent: string,
  tokens: HouseTokens,
  opts: { model?: string; costUsd?: number } = {},
): CoreTokenRecord {
  return {
    agent,
    model: opts.model ?? 'unknown',
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    cacheReadTokens: tokens.cacheReadTokens ?? 0,
    cacheWriteTokens: tokens.cacheWriteTokens ?? 0,
    ...(tokens.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: tokens.cacheWrite1hTokens } : {}),
    ...(tokens.requestPromptTokens !== undefined ? { requestPromptTokens: tokens.requestPromptTokens } : {}),
    ...(tokens.reasoningTokens !== null && tokens.reasoningTokens !== undefined
      ? { reasoningTokens: tokens.reasoningTokens }
      : {}),
    ...(opts.costUsd !== undefined ? { costUsd: opts.costUsd } : {}),
    // Bridge extras: the house-level totals FIRST, then the producer's own
    // `extra` on top. Merging (not rebuilding) is what carries kiro's
    // `credits` / `tokensAvailable:false` to the driver — see the note in
    // src/adapters/kiro-events.ts.
    extra: {
      totalTokens: tokens.totalTokens,
      durationMs: tokens.durationMs,
      raw: tokens.raw,
      ...(tokens.extra ?? {}),
    },
  };
}

/**
 * Map one house event onto the core AgentEvent union (mirrors the bridging in
 * src/core/driver.ts). Session ids ride the top-level `sessionId` field so
 * launchDriverHandle can capture them; usage events carry a pre-normalized
 * CanonicalTokenRecord on `usage` (the driver prices from that without
 * re-normalizing). Unknown event types are dropped (returns null).
 */
export function houseEventToCore(agent: string, event: HouseEventLike): CoreAgentEvent | null {
  const timestamp = Date.now();
  switch (event.type) {
    case 'session':
      return { type: 'session', agent, sessionId: event.sessionId, timestamp };
    case 'step': {
      const ext = event as { type: 'step'; payload?: unknown };
      return {
        type: 'step',
        agent,
        ...(ext.payload !== undefined ? { data: ext.payload } : {}),
        timestamp,
      };
    }
    case 'message':
      return {
        type: 'message',
        agent,
        source: event.role === 'assistant' ? 'agent' : event.role,
        content: event.text,
        ...(event.reasoning === true ? { reasoning: true } : {}),
        timestamp,
      };
    case 'tool': {
      const toolTs = typeof event.timestamp === 'number' && Number.isFinite(event.timestamp) ? event.timestamp : timestamp;
      if (event.phase === 'start') {
        return {
          type: 'tool_call',
          agent,
          toolCallId: event.toolCallId ?? '',
          functionName: event.toolName,
          arguments: (event.input as Record<string, unknown> | string | undefined) ?? '',
          ...(event.title !== undefined ? { title: event.title } : {}),
          ...(event.locations !== undefined ? { locations: event.locations } : {}),
          timestamp: toolTs,
        };
      }
      return {
        type: 'tool_result',
        agent,
        toolCallId: event.toolCallId ?? '',
        content: (event.output as string | Record<string, unknown> | undefined) ?? '',
        ...(event.status !== undefined ? { isError: event.status === 'error' } : {}),
        timestamp: toolTs,
      };
    }
    case 'usage': {
      const ext = event as { type: 'usage'; tokens: HouseTokens; cost?: number | null };
      const costUsd = ext.cost ?? undefined;
      // A producer that knows the model puts it on the sidecar (the ACP token
      // tap: extra.model); without it the record prices as 'unknown'.
      const model = typeof ext.tokens.extra?.model === 'string' && ext.tokens.extra.model !== '' ? ext.tokens.extra.model : undefined;
      return {
        type: 'usage',
        agent,
        usage: toCoreTokenRecord(agent, ext.tokens, { costUsd, ...(model !== undefined ? { model } : {}) }),
        data: ext.tokens.raw,
        timestamp,
      };
    }
    case 'model_call': {
      const ext = event as {
        type: 'model_call';
        phase: 'start' | 'end';
        callId: string;
        model?: string;
        outputTokens?: number;
        provenance?: 'estimated';
      };
      const model = ext.model !== undefined ? { model: ext.model } : {};
      const provenance = ext.provenance !== undefined ? { provenance: ext.provenance } : {};
      if (ext.phase === 'start') {
        return { type: 'model_call_start', agent, callId: ext.callId, ...model, ...provenance, timestamp };
      }
      return {
        type: 'model_call_end',
        agent,
        callId: ext.callId,
        ...model,
        ...(ext.outputTokens !== undefined ? { outputTokens: ext.outputTokens } : {}),
        ...provenance,
        timestamp,
      };
    }
    case 'progress':
      return { type: 'progress', agent, text: event.text, timestamp };
    case 'error':
      return { type: 'error', agent, message: event.message, timestamp };
    default:
      return null;
  }
}

/** Adapter exit verdict from the child's exit code and the abort flag. */
export function exitCodeToStatus(code: number, aborted: boolean): AdapterExit {
  if (aborted) return 'aborted';
  return code === 0 ? 'success' : 'error';
}

export interface DriverLaunchConfig<TEvent> {
  agent: string;
  /** House event stream; completes when the run ends. */
  events: AsyncIterable<TEvent>;
  /** One house event to zero+ core events. */
  mapEvent: (event: TEvent) => CoreAgentEvent | CoreAgentEvent[] | null | undefined;
  /** Resolves with the child's exit code (-1 on signal). */
  exit: Promise<number>;
  /** Kill the in-flight run (SIGTERM, existing escalation logic OK). */
  abort: () => void;
  /** True once abort() was requested out-of-band (e.g. adapter-level sweep). */
  isAborted?: () => boolean;
  /** Session id captured so far, when the source tracks it out-of-band. */
  liveSessionId?: () => string | undefined;
  fallbackSessionId?: string;
  /** How long launch() waits for a stream-captured session id (default 2s). */
  sessionIdWaitMs?: number;
  /**
   * Handle -> driver hand-off for the kiro requested-vs-effective config.
   * Passed straight through to `AgentHandle.kiro` (src/core/types.ts); kiro
   * runs only, and only meaningful once wait() has settled.
   */
  kiro?: () => KiroEffective | undefined;
}

/**
 * Wrap a house run (events + exit code + abort) in the core AgentHandle
 * contract: attach() yields mapped core events, wait() resolves the adapter
 * exit verdict, and sessionId settles to the first id the stream reports (or
 * the fallback / spec.resume id when the CLI never emits one).
 */
export async function launchDriverHandle<TEvent>(config: DriverLaunchConfig<TEvent>): Promise<CoreAgentHandle> {
  const { agent, events, mapEvent, exit, sessionIdWaitMs } = config;
  const queue = new EventQueue<CoreAgentEvent>();
  let liveId: string | undefined;
  let resolveCaptured: (() => void) | undefined;
  const captured = new Promise<void>((resolve) => {
    resolveCaptured = resolve;
  });

  const noteSession = (event: CoreAgentEvent): void => {
    if (!liveId && typeof event.sessionId === 'string' && event.sessionId !== '') {
      liveId = event.sessionId;
      resolveCaptured?.();
    }
  };

  // Pump eagerly so events buffer while the caller is still awaiting launch(),
  // and so sessionId capture starts immediately.
  void (async () => {
    try {
      for await (const houseEvent of events) {
        const mapped = mapEvent(houseEvent);
        if (!mapped) continue;
        for (const coreEvent of Array.isArray(mapped) ? mapped : [mapped]) {
          noteSession(coreEvent);
          queue.push(coreEvent);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      queue.push({ type: 'error', agent, content: `event stream failed: ${message}`, timestamp: Date.now() });
    } finally {
      queue.close();
    }
  })();

  // Namespaced fallback (`<agent>-<uuid>`): load-bearing for transcript file
  // naming (<stateDir>/raw/<agent>-<sessionId>.jsonl) and multi-agent
  // uniqueness — adapters must NOT replace it with their native id. Kiro
  // surfaces its bare on-disk id alongside, via extra.kiroSessionId on usage
  // records (KiroAdapter.#mapWithNativeSession) and KiroRunHandle.nativeSessionId().
  const fallback = config.fallbackSessionId ?? `${agent}-${randomUUID()}`;
  let aborted = false;
  const handle: CoreAgentHandle = {
    get sessionId() {
      return config.liveSessionId?.() ?? liveId ?? fallback;
    },
    attach: (): AsyncIterable<CoreAgentEvent> => queue,
    abort: (): void => {
      if (aborted) return;
      aborted = true;
      config.abort();
    },
    wait: (): Promise<AdapterExit> =>
      exit.then((code) => exitCodeToStatus(code, aborted || (config.isAborted?.() ?? false))),
    ...(config.kiro ? { kiro: config.kiro } : {}),
  };

  if ((sessionIdWaitMs ?? 2000) > 0) {
    await Promise.race([
      captured,
      exit.then(() => undefined),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, sessionIdWaitMs ?? 2000);
        timer.unref?.();
      }),
    ]);
  }
  return handle;
}

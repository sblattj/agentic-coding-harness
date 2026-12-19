/**
 * Host-agnostic Agent Client Protocol (ACP) client (#329).
 *
 * ACP agents speak newline-delimited JSON-RPC 2.0 on stdio (not the
 * Content-Length framing LSP uses). This module is the transport every
 * ACP-speaking host shares: spawn, framing, request/response routing,
 * agent->client requests, per-phase startup deadlines, staged shutdown, the
 * session lifecycle (`initialize`, `session/new`, `session/load`,
 * `session/resume`, `session/set_mode`, `session/set_config_option`,
 * `session/prompt`, `session/cancel`) and a raw wire tap.
 *
 * It was factored out of the Kiro client (src/adapters/kiro-acp.ts), which now
 * extends it and keeps only Kiro rules: argv, trust policy, the agent/model
 * handshake and engine v3 selection. Protocol shapes follow the ACP v1 schema
 * (schema/v1/schema.json, crate 1.39.0); `session/set_model` is NOT in that
 * schema and stays here only because Kiro 2.21 implements it.
 *
 * This file does not normalize events (see ./normalize.ts) and does not know
 * about any host.
 */

import { VERSION } from '../../version.ts';
import {
  ABORT_DRAIN_MS,
  defaultSpawnFn,
  EventQueue,
  LineAssembler,
  scrubEnvVars,
  signalChildTree,
  SPAWN_IN_OWN_GROUP,
  trackChildGroup,
  type ChildProcessLike,
  type SpawnFn,
} from '../shared.ts';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type AcpPhase =
  | 'spawn'
  | 'initialize'
  | 'session/new'
  /** `session/load` on resume: a load that errors or kills the child is fatal. */
  | 'session/load'
  /** `session/resume` (ACP v1, `sessionCapabilities.resume`): restores without replay. */
  | 'session/resume'
  /** Not in the ACP v1 schema; Kiro 2.21 implements it. */
  | 'session/set_model'
  | 'session/set_mode'
  | 'session/set_config_option'
  | 'session/prompt'
  /** Not a request phase: a host's MCP-startup gate (kiro-acp-launch.ts). */
  | 'mcp';

export class AcpError extends Error {
  readonly phase: AcpPhase;
  readonly stderrTail: string;
  readonly cause?: unknown;

  constructor(phase: AcpPhase, message: string, stderrTail = '', cause?: unknown, label = 'acp') {
    super(`${label} [${phase}]: ${message}`);
    this.name = 'AcpError';
    this.phase = phase;
    this.stderrTail = stderrTail;
    this.cause = cause;
  }
}

export type AcpErrorFactory = (phase: AcpPhase, message: string, stderrTail: string, cause?: unknown) => Error;

// ---------------------------------------------------------------------------
// Protocol shapes (structural; agents add vendor fields we pass through)
// ---------------------------------------------------------------------------

export interface AcpMcpServer {
  name: string;
  [k: string]: unknown;
}

export interface AcpMode {
  id: string;
  name?: string;
  description?: string;
  [k: string]: unknown;
}

export interface AcpModel {
  modelId: string;
  name?: string;
  description?: string;
  [k: string]: unknown;
}

/** A session config option (ACP `configOptions`), e.g. `mode`, `model`, `effortLevel` as `select`s. */
export interface AcpConfigOption {
  id: string;
  type?: string;
  name?: string;
  currentValue?: unknown;
  options?: Array<{ value: unknown; name?: string; [k: string]: unknown }>;
  [k: string]: unknown;
}

export interface AcpNewSessionResult {
  sessionId: string;
  modes?: { currentModeId?: string; availableModes?: AcpMode[] };
  models?: { currentModelId?: string; availableModels?: AcpModel[] };
  configOptions?: AcpConfigOption[];
  [k: string]: unknown;
}

/** `session/load` and `session/resume` results: the `session/new` blocks, minus `sessionId` (the caller named it). */
export type AcpLoadSessionResult = Omit<AcpNewSessionResult, 'sessionId'>;

export interface AcpInitializeResult {
  protocolVersion?: number;
  agentCapabilities?: {
    loadSession?: boolean;
    sessionCapabilities?: { resume?: unknown; [k: string]: unknown };
    [k: string]: unknown;
  };
  agentInfo?: { name?: string; version?: string; [k: string]: unknown };
  [k: string]: unknown;
}

export interface AcpPromptResult {
  stopReason?: string;
  [k: string]: unknown;
}

/** An ACP content block (`text`, `resource_link`, `image`, ...); passed through verbatim. */
export interface AcpContentBlock {
  type: string;
  [k: string]: unknown;
}

/** Anything the agent pushes at us without an id, plus our own `__client_request` records. */
export interface AcpNotification {
  method: string;
  params: unknown;
}

export interface AcpPermissionOutcome {
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };
}

export type OnPermissionFn = (params: unknown) => Promise<AcpPermissionOutcome>;

/**
 * Default permission policy: DENY. We never auto-select an allow option: a
 * transport that silently broadens tool access defeats the point of a host's
 * trust policy.
 */
export const denyAllPermissions: OnPermissionFn = async () => ({ outcome: { outcome: 'cancelled' } });

/** `'out'` = client->agent, `'in'` = agent->client. */
export type AcpWireDirection = 'in' | 'out';
export type AcpWireTap = (dir: AcpWireDirection, line: string) => void;

/** The capabilities this client advertises unless told otherwise: no fs, no terminal. */
export const DEFAULT_CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
} as const;

export interface AcpClientOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  /**
   * SandboxPolicy.scrubEnv (issue #8): scrub provider credential/config-dir
   * env vars from the merged child env before spawn (`true` = known set,
   * string array = exactly those names).
   */
  scrubEnv?: boolean | string[];
  spawnFn?: SpawnFn;
  /** Per-phase deadline for every startup request (initialize, session/*, set_*). */
  startupMs?: number;
  clientInfo?: { name: string; version: string };
  /**
   * Sent verbatim in `initialize`. fs and terminal requests are answered
   * -32601 whatever this says: this client implements neither. Opt in to the
   * UNSTABLE `token_usage` update with `session: { tokenUsage: {} }`.
   */
  clientCapabilities?: Record<string, unknown>;
  onPermission?: OnPermissionFn;
  /** Raw wire tap: every JSON-RPC line, both directions, without its newline. */
  onWire?: AcpWireTap;
  /** stdin-end -> SIGTERM grace. */
  termGraceMs?: number;
  /** SIGTERM -> SIGKILL grace. */
  killGraceMs?: number;
  /** Bounded stderr ring buffer size, in lines. */
  stderrLines?: number;
  /** Error prefix, `<label> [phase]: ...` (default `acp`). */
  label?: string;
  /** Build the error for a transport failure (default: `AcpError` with `label`). */
  makeError?: AcpErrorFactory;
}

/** How `openSession` resumes an existing session. */
export type AcpResumeMethod = 'auto' | 'resume' | 'load';

export interface AcpOpenSessionOptions {
  cwd: string;
  mcpServers?: AcpMcpServer[];
  /** Resume this session id instead of creating one. */
  resume?: string;
  /**
   * `'auto'` (default): `session/resume` when the agent advertises
   * `sessionCapabilities.resume`, else `session/load` when it advertises
   * `loadSession: true`, else fail in phase `session/resume`.
   * `'load'`: always `session/load`, refused only when the agent says
   * `loadSession: false` (Kiro's behavior). `'resume'`: always `session/resume`.
   */
  resumeMethod?: AcpResumeMethod;
}

export interface AcpOpenedSession {
  init: AcpInitializeResult;
  sessionId: string;
  /** The session/new result, or the load/resume result with `sessionId` filled in. */
  session: AcpNewSessionResult;
  resumed: boolean;
  via: 'session/new' | 'session/load' | 'session/resume';
  durationsMs: { initialize: number; newSession: number; loadSession: number; resumeSession: number; total: number };
}

const FS_TERMINAL_METHODS = /^(fs\/|terminal\/)/;

interface Pending {
  phase: AcpPhase;
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  timer: NodeJS.Timeout | null;
}

export class AcpClient {
  readonly #command: string;
  readonly #args: string[];
  readonly #cwd: string | undefined;
  readonly #env: Record<string, string> | undefined;
  readonly #scrubEnv: boolean | string[] | undefined;
  readonly #spawnFn: SpawnFn;
  readonly #startupMs: number;
  readonly #clientInfo: { name: string; version: string };
  readonly #clientCapabilities: Record<string, unknown>;
  readonly #onPermission: OnPermissionFn;
  readonly #onWire: AcpWireTap | undefined;
  readonly #termGraceMs: number;
  readonly #killGraceMs: number;
  readonly #stderrLines: number;
  readonly #makeError: AcpErrorFactory;

  #child: (ChildProcessLike & { pid?: number }) | null = null;
  #nextId = 0;
  #pending = new Map<number, Pending>();
  #stderrRing: string[] = [];
  #exited = false;
  #closePromise: Promise<number | null> | null = null;
  #untrackGroup: () => void = () => {};
  #exitWaiters: Array<(code: number | null) => void> = [];
  #observers = new Set<(n: AcpNotification) => void>();
  /** Session whose history replay is being swallowed while its `session/load` is in flight. */
  #replaySession: string | null = null;
  #replayed = 0;

  pid: number | undefined;
  exitCode: number | null = null;
  /** Every agent->client message that is not a response: notifications and `__client_request` records. */
  readonly notifications = new EventQueue<AcpNotification>();

  constructor(opts: AcpClientOptions) {
    this.#command = opts.command;
    this.#args = opts.args;
    this.#cwd = opts.cwd;
    this.#env = opts.env;
    this.#scrubEnv = opts.scrubEnv;
    this.#spawnFn = opts.spawnFn ?? defaultSpawnFn;
    this.#startupMs = opts.startupMs ?? 60_000;
    this.#clientInfo = opts.clientInfo ?? { name: 'agentic-coding-harness', version: VERSION };
    this.#clientCapabilities = opts.clientCapabilities ?? {
      fs: { ...DEFAULT_CLIENT_CAPABILITIES.fs },
      terminal: DEFAULT_CLIENT_CAPABILITIES.terminal,
    };
    this.#onPermission = opts.onPermission ?? denyAllPermissions;
    this.#onWire = opts.onWire;
    this.#termGraceMs = opts.termGraceMs ?? 2_000;
    this.#killGraceMs = opts.killGraceMs ?? 3_000;
    this.#stderrLines = opts.stderrLines ?? 200;
    const label = opts.label ?? 'acp';
    this.#makeError = opts.makeError ?? ((phase, message, tail, cause) => new AcpError(phase, message, tail, cause, label));
  }

  /** Last lines the child wrote to stderr (bounded ring buffer). */
  stderrTail(lines = 20): string {
    return this.#stderrRing.slice(-lines).join('\n');
  }

  /** True once the child has exited (or failed to spawn). */
  get exited(): boolean {
    return this.#exited;
  }

  /** The per-phase startup deadline in ms. */
  get startupMs(): number {
    return this.#startupMs;
  }

  /** Number of history `session/update` notifications swallowed by `loadSession`. */
  get replayedCount(): number {
    return this.#replayed;
  }

  /** Build this client's error for a phase (hosts use it for their own checks). */
  protected error(phase: AcpPhase, message: string, cause?: unknown): Error {
    return this.#makeError(phase, message, this.stderrTail(), cause);
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start(): void {
    if (this.#child) return;
    let child: ChildProcessLike & { pid?: number };
    try {
      child = this.#spawnFn(this.#command, this.#args, {
        cwd: this.#cwd,
        env: scrubEnvVars(this.#env ? { ...process.env, ...this.#env } : process.env, this.#scrubEnv),
        stdio: ['pipe', 'pipe', 'pipe'],
        // Own process group, so close() reaches every process the agent starts
        // (see SPAWN_IN_OWN_GROUP in ../shared.ts).
        detached: SPAWN_IN_OWN_GROUP,
      }) as ChildProcessLike & { pid?: number };
    } catch (err) {
      throw this.#makeError('spawn', `failed to spawn ${this.#command}`, '', err);
    }
    this.#child = child;
    this.pid = child.pid;
    // Forward the host's terminal signals to the group until the child exits.
    this.#untrackGroup = trackChildGroup(child.pid);

    const stdout = new LineAssembler();
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      for (const line of stdout.push(chunk)) this.#onLine(line);
    });
    child.stdout?.on('end', () => {
      for (const line of stdout.flush()) this.#onLine(line);
    });

    const stderr = new LineAssembler();
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      for (const line of stderr.push(chunk)) this.#pushStderr(line);
    });

    child.once('error', (err: Error) => {
      this.#pushStderr(`spawn error: ${err.message}`);
      this.#onExit(null);
    });
    child.once('close', (code: number | null) => {
      this.#onExit(code);
    });
  }

  #pushStderr(line: string): void {
    this.#stderrRing.push(line);
    if (this.#stderrRing.length > this.#stderrLines) {
      this.#stderrRing.splice(0, this.#stderrRing.length - this.#stderrLines);
    }
  }

  #onExit(code: number | null): void {
    if (this.#exited) return;
    this.#exited = true;
    this.#untrackGroup();
    this.exitCode = code;
    for (const [, p] of this.#pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(
        this.#makeError(p.phase, `child exited (code ${code ?? 'null'}) with ${p.method} in flight`, this.stderrTail()),
      );
    }
    this.#pending.clear();
    this.notifications.close();
    const waiters = this.#exitWaiters;
    this.#exitWaiters = [];
    for (const w of waiters) w(code);
  }

  #waitForExit(): Promise<number | null> {
    if (this.#exited) return Promise.resolve(this.exitCode);
    return new Promise((resolve) => this.#exitWaiters.push(resolve));
  }

  /**
   * stdin end -> wait `termGraceMs` -> SIGTERM -> wait `killGraceMs` -> SIGKILL,
   * each signal to the child's whole process group. Resolves once the child
   * has exited, or `ABORT_DRAIN_MS` after the SIGKILL if a process outside the
   * group still holds its stdio. Idempotent.
   */
  close(): Promise<number | null> {
    if (this.#closePromise) return this.#closePromise;
    this.#closePromise = this.#doClose();
    return this.#closePromise;
  }

  async #doClose(): Promise<number | null> {
    const child = this.#child;
    if (!child) return this.exitCode;
    if (this.#exited) return this.exitCode;
    try {
      child.stdin?.end();
    } catch {
      /* already closed */
    }
    if (await this.#raceExit(this.#termGraceMs)) return this.exitCode;
    // TERM, then KILL, to the whole group, whether or not the direct child is
    // still alive: a launcher that exits can leave a worker holding the pipes.
    signalChildTree(child, 'SIGTERM');
    if (await this.#raceExit(this.#killGraceMs)) {
      signalChildTree(child, 'SIGKILL'); // reap what is left in the group
      return this.exitCode;
    }
    signalChildTree(child, 'SIGKILL');
    if (await this.#raceExit(ABORT_DRAIN_MS)) return this.exitCode;
    // A process outside the group still holds the stdio pipes, so 'close'
    // may never come: stop reading and settle instead of hanging.
    try {
      child.stdout?.destroy();
      child.stderr?.destroy();
    } catch {
      /* best effort */
    }
    this.#pushStderr(
      `harness: ${this.#command} stdio still open ${ABORT_DRAIN_MS}ms after SIGKILL (a process outside its group holds it); stopped reading`,
    );
    this.#onExit(null);
    return this.exitCode;
  }

  /** Resolves true if the child exited within `ms`. */
  #raceExit(ms: number): Promise<boolean> {
    if (this.#exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.#exited), ms);
      timer.unref?.();
      void this.#waitForExit().then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  // -------------------------------------------------------------------------
  // Wire
  // -------------------------------------------------------------------------

  #write(msg: unknown): void {
    const child = this.#child;
    if (!child || this.#exited) return;
    const line = JSON.stringify(msg);
    this.#tap('out', line);
    child.stdin?.write(`${line}\n`);
  }

  #tap(dir: AcpWireDirection, line: string): void {
    if (!this.#onWire) return;
    try {
      this.#onWire(dir, line);
    } catch {
      /* a tap must never break the transport */
    }
  }

  #notify(n: AcpNotification): void {
    for (const fn of this.#observers) {
      try {
        fn(n);
      } catch {
        /* an observer must never break the transport */
      }
    }
    this.notifications.push(n);
  }

  #onLine(line: string): void {
    const text = line.trim();
    if (!text) return;
    this.#tap('in', text);
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Not JSON-RPC (an agent that logs to stdout). A stray line must not
      // kill the transport: keep it as diagnostics.
      this.#pushStderr(`non-json stdout: ${text.slice(0, 400)}`);
      return;
    }
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && typeof msg.method === 'string') {
      void this.#onClientRequest(msg.id as number | string, msg.method, msg.params);
      return;
    }
    if (hasId) {
      this.#onResponse(msg);
      return;
    }
    if (typeof msg.method === 'string') {
      if (
        this.#replaySession !== null &&
        msg.method === 'session/update' &&
        (msg.params as { sessionId?: unknown } | undefined)?.sessionId === this.#replaySession
      ) {
        // History replay of a session being loaded: not this run's output.
        this.#replayed++;
        return;
      }
      this.#notify({ method: msg.method, params: msg.params });
    }
  }

  #onResponse(msg: Record<string, unknown>): void {
    const id = Number(msg.id);
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    const err = msg.error as { code?: number; message?: string; data?: unknown } | undefined;
    if (err) {
      // Agents put the real reason in `data` behind a generic message, e.g.
      // `Internal error` + `Failed to start session: Session not found: <id>`.
      // gemini-cli sends an object: `data: { details: "..." }`.
      const d = err.data as { details?: unknown; message?: unknown } | undefined;
      const detail =
        typeof err.data === 'string'
          ? err.data
          : typeof d?.details === 'string'
            ? d.details
            : typeof d?.message === 'string'
              ? d.message
              : '';
      const data = detail !== '' ? `: ${detail}` : '';
      pending.reject(
        this.#makeError(
          pending.phase,
          `${pending.method} failed: ${err.message ?? 'unknown error'}${data} (code ${err.code ?? '?'})`,
          this.stderrTail(),
          err,
        ),
      );
      return;
    }
    pending.resolve(msg.result);
  }

  /**
   * Agent->client requests. fs and terminal are not implemented, so those are
   * answered `-32601`; permission requests go through the injected policy,
   * whose default denies. Everything is surfaced on `notifications` as
   * `__client_request` so the run evidence shows what was asked and answered.
   */
  async #onClientRequest(id: number | string, method: string, params: unknown): Promise<void> {
    let answered: unknown;
    if (method === 'session/request_permission') {
      let outcome: AcpPermissionOutcome;
      try {
        outcome = await this.#onPermission(params);
      } catch {
        outcome = { outcome: { outcome: 'cancelled' } };
      }
      answered = outcome;
      this.#write({ jsonrpc: '2.0', id, result: outcome });
    } else if (FS_TERMINAL_METHODS.test(method)) {
      const error = {
        code: -32601,
        message: `Method not found: ${method} (client advertises fs:false, terminal:false)`,
      };
      answered = { error };
      this.#write({ jsonrpc: '2.0', id, error });
    } else {
      const error = { code: -32601, message: `Method not found: ${method}` };
      answered = { error };
      this.#write({ jsonrpc: '2.0', id, error });
    }
    this.#notify({ method: '__client_request', params: { method, params, answered } });
  }

  /**
   * Send one JSON-RPC request. `deadlineMs` null = no deadline. A startup
   * request that misses its deadline tears the child down before it rejects,
   * so a timeout can never leak a live agent. Hosts use this for vendor methods.
   */
  request<T>(method: string, params: unknown, phase: AcpPhase, deadlineMs: number | null): Promise<T> {
    if (!this.#child) this.start();
    if (this.#exited) {
      return Promise.reject(
        this.#makeError(phase, `child already exited (code ${this.exitCode ?? 'null'})`, this.stderrTail()),
      );
    }
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const entry: Pending = {
        phase,
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer: null,
      };
      if (deadlineMs !== null) {
        const timer = setTimeout(() => {
          this.#pending.delete(id);
          void this.close().then(() => {
            reject(this.#makeError(phase, `${method} did not respond within ${deadlineMs}ms`, this.stderrTail()));
          });
        }, deadlineMs);
        timer.unref?.();
        entry.timer = timer;
      }
      this.#pending.set(id, entry);
      this.#write({ jsonrpc: '2.0', id, method, params });
    });
  }

  /** Send a JSON-RPC notification (no id, no response). */
  notify(method: string, params: unknown): void {
    this.#write({ jsonrpc: '2.0', method, params });
  }

  // -------------------------------------------------------------------------
  // Protocol methods
  // -------------------------------------------------------------------------

  /**
   * `initialize`. Send `clientInfo` and `clientCapabilities.terminal` always:
   * kiro-cli 2.21.2 never answers an initialize that lacks either.
   */
  initialize(): Promise<AcpInitializeResult> {
    return this.request<AcpInitializeResult>(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: this.#clientCapabilities,
        clientInfo: this.#clientInfo,
      },
      'initialize',
      this.#startupMs,
    );
  }

  newSession(opts: { cwd: string; mcpServers?: AcpMcpServer[] }): Promise<AcpNewSessionResult> {
    return this.request<AcpNewSessionResult>(
      'session/new',
      { cwd: opts.cwd, mcpServers: opts.mcpServers ?? [] },
      'session/new',
      this.#startupMs,
    );
  }

  /**
   * `session/load` (agent advertises `agentCapabilities.loadSession: true`).
   *
   * `cwd` is ALWAYS sent. kiro-cli 2.21.2 and 2.28.0 answer a `session/load`
   * without `cwd` by exiting 0 with no response and no stderr (#117), so it
   * falls back to the spawn cwd and then to this process's cwd, the same
   * directory the child was spawned in.
   *
   * While the request is in flight the agent replays the session's history as
   * `session/update` notifications for `sessionId`; those are swallowed (and
   * counted in `replayedCount`) so a resumed run never re-emits old turns.
   */
  async loadSession(
    sessionId: string,
    opts: { cwd?: string; mcpServers?: AcpMcpServer[] } = {},
  ): Promise<AcpLoadSessionResult> {
    this.#replaySession = sessionId;
    try {
      const result = await this.request<AcpLoadSessionResult | null>(
        'session/load',
        { sessionId, cwd: opts.cwd ?? this.#cwd ?? process.cwd(), mcpServers: opts.mcpServers ?? [] },
        'session/load',
        this.#startupMs,
      );
      return result ?? {};
    } finally {
      this.#replaySession = null;
    }
  }

  /**
   * `session/resume` (ACP v1, agent advertises
   * `agentCapabilities.sessionCapabilities.resume`): restores the session
   * WITHOUT replaying its history.
   */
  async resumeSession(
    sessionId: string,
    opts: { cwd?: string; mcpServers?: AcpMcpServer[] } = {},
  ): Promise<AcpLoadSessionResult> {
    const result = await this.request<AcpLoadSessionResult | null>(
      'session/resume',
      { sessionId, cwd: opts.cwd ?? this.#cwd ?? process.cwd(), mcpServers: opts.mcpServers ?? [] },
      'session/resume',
      this.#startupMs,
    );
    return result ?? {};
  }

  /** `session/set_mode` (ACP v1). The agent confirms with a `current_mode_update`. */
  setMode(sessionId: string, modeId: string): Promise<unknown> {
    return this.request<unknown>('session/set_mode', { sessionId, modeId }, 'session/set_mode', this.#startupMs);
  }

  /**
   * `session/set_config_option`. Answers `{configOptions}` with the session's
   * options after the change. Some agents (Kiro v3) accept unknown values
   * without an error, so the caller must verify the returned options.
   */
  async setConfigOption(sessionId: string, configId: string, value: string): Promise<AcpConfigOption[]> {
    const result = await this.request<{ configOptions?: AcpConfigOption[] } | null>(
      'session/set_config_option',
      { sessionId, configId, value },
      'session/set_config_option',
      this.#startupMs,
    );
    return Array.isArray(result?.configOptions) ? result.configOptions : [];
  }

  /** `session/set_model`: NOT in the ACP v1 schema; kiro-cli 2.21 implements it. */
  setModel(sessionId: string, modelId: string): Promise<unknown> {
    return this.request<unknown>('session/set_model', { sessionId, modelId }, 'session/set_model', this.#startupMs);
  }

  /**
   * No deadline: the driver's wall/idle budgets own prompt duration. A prompt
   * that never returns is a driver timeout, not a transport one. A string is
   * sent as one text block; an array of content blocks goes verbatim.
   */
  prompt(sessionId: string, prompt: string | AcpContentBlock[]): Promise<AcpPromptResult> {
    return this.request<AcpPromptResult>(
      'session/prompt',
      { sessionId, prompt: typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt },
      'session/prompt',
      null,
    );
  }

  /** Cancellation is a notification, not a request: there is no response. */
  cancel(sessionId: string): void {
    this.notify('session/cancel', { sessionId });
  }

  // -------------------------------------------------------------------------
  // Session lifecycle
  // -------------------------------------------------------------------------

  /**
   * initialize -> session/new, or with `resume`: initialize -> session/resume
   * or session/load (see `AcpOpenSessionOptions.resumeMethod`). Never a silent
   * new session on a failed resume. Fails naming the session phase when the
   * child dies right after it.
   */
  async openSession(opts: AcpOpenSessionOptions): Promise<AcpOpenedSession> {
    const t0 = Date.now();
    const resume = opts.resume !== undefined && opts.resume !== '' ? opts.resume : undefined;
    const initStart = Date.now();
    const init = await this.initialize();
    const initializeMs = Date.now() - initStart;

    let newSessionMs = 0;
    let loadSessionMs = 0;
    let resumeSessionMs = 0;
    let session: AcpNewSessionResult;
    let via: AcpOpenedSession['via'];
    if (resume === undefined) {
      const start = Date.now();
      session = await this.newSession({ cwd: opts.cwd, ...(opts.mcpServers ? { mcpServers: opts.mcpServers } : {}) });
      newSessionMs = Date.now() - start;
      via = 'session/new';
    } else {
      via = this.#pickResume(resume, init, opts.resumeMethod ?? 'auto');
      const start = Date.now();
      const args = { cwd: opts.cwd, ...(opts.mcpServers ? { mcpServers: opts.mcpServers } : {}) };
      const loaded = via === 'session/resume' ? await this.resumeSession(resume, args) : await this.loadSession(resume, args);
      if (via === 'session/resume') resumeSessionMs = Date.now() - start;
      else loadSessionMs = Date.now() - start;
      session = { ...loaded, sessionId: resume };
    }
    if (this.#exited) {
      // Safety net (#117): a session the child cannot keep alive must fail
      // HERE, naming the session phase, not later as a prompt to a dead child.
      throw this.error(via, `child exited (code ${this.exitCode ?? 'null'}) right after ${via}`);
    }
    return {
      init,
      sessionId: session.sessionId,
      session,
      resumed: resume !== undefined,
      via,
      durationsMs: {
        initialize: initializeMs,
        newSession: newSessionMs,
        loadSession: loadSessionMs,
        resumeSession: resumeSessionMs,
        total: Date.now() - t0,
      },
    };
  }

  #pickResume(
    resume: string,
    init: AcpInitializeResult,
    method: AcpResumeMethod,
  ): 'session/load' | 'session/resume' {
    const caps = init.agentCapabilities;
    if (method === 'resume') return 'session/resume';
    if (method === 'load') {
      if (caps?.loadSession === false) {
        throw this.error(
          'session/load',
          `cannot resume '${resume}': the agent advertises agentCapabilities.loadSession:false`,
        );
      }
      return 'session/load';
    }
    const resumeCap = caps?.sessionCapabilities?.resume;
    if (resumeCap !== undefined && resumeCap !== null) return 'session/resume';
    if (caps?.loadSession === true) return 'session/load';
    throw this.error(
      'session/resume',
      `cannot resume '${resume}': the agent advertises neither agentCapabilities.sessionCapabilities.resume nor loadSession`,
    );
  }

  /**
   * Tee the notification stream without consuming it: `notifications` has a
   * single consumer (the driver), so a handshake or a recorder observes here.
   * Returns the unsubscribe function.
   */
  observe(fn: (n: AcpNotification) => void): () => void {
    this.#observers.add(fn);
    return () => {
      this.#observers.delete(fn);
    };
  }
}

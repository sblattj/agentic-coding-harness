/**
 * Kiro ACP client: `kiro-cli acp` on the generic ACP transport (#329).
 *
 * The transport (spawn, framing, routing, deadlines, shutdown, session
 * methods) lives in ./acp/client.ts and is shared by every ACP host. This file
 * keeps only what is Kiro's: argv, the tool-trust permission policy, and the
 * handshake that proves the requested agent, model and effort were honoured
 * (including engine v3 selection over `session/set_config_option`).
 *
 * Measured against kiro-cli 2.21.2 (2026-09-12); the recorded traffic lives in
 * `tests/fixtures/kiro/acp-handshake-2.21.2.jsonl` and `.../acp-prompt-2.21.2.jsonl`.
 * Two facts drive the shape of the transport:
 *   1. `initialize` returns NOTHING unless `params` carries `clientInfo` AND
 *      `clientCapabilities.terminal`. Without them the agent is silent forever,
 *      so every startup phase needs a deadline that names itself.
 *   2. `-v` makes the binary write log lines to STDOUT, which would corrupt the
 *      JSON-RPC stream. This module never passes it.
 *
 * It does not normalize events and it does not know about `KiroAdapter`.
 */

import {
  AcpClient,
  AcpError,
  type AcpClientOptions,
  type AcpConfigOption,
  type AcpInitializeResult,
  type AcpMcpServer,
  type AcpMode,
  type AcpModel,
  type AcpNewSessionResult,
  type AcpNotification,
  type AcpPermissionOutcome,
  type AcpPhase,
  type OnPermissionFn,
} from './acp/client.ts';

export {
  denyAllPermissions,
  type AcpConfigOption,
  type AcpInitializeResult,
  type AcpLoadSessionResult,
  type AcpMcpServer,
  type AcpMode,
  type AcpModel,
  type AcpNewSessionResult,
  type AcpNotification,
  type AcpPermissionOutcome,
  type AcpPromptResult,
  type OnPermissionFn,
} from './acp/client.ts';

// ---------------------------------------------------------------------------
// Arg building
// ---------------------------------------------------------------------------

export type KiroAcpEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type KiroAcpEngine = 'v1' | 'v2' | 'v3';
export type KiroAcpTools = 'all' | 'none' | string[];

export interface KiroAcpArgsConfig {
  agent?: string;
  model?: string;
  effort?: KiroAcpEffort;
  /**
   * Trust policy. `undefined` emits NO trust flag at all so the native agent
   * config decides — an implicit `--trust-all-tools` is never correct.
   */
  tools?: KiroAcpTools;
  engine?: KiroAcpEngine;
}

/**
 * Pure argv builder for `kiro-cli acp`. Never emits `-v`.
 *
 * Engine v3 rejects `--agent`, `--model`, `--effort`, `--trust-all-tools` and
 * `--trust-tools` on `acp` (kiro-cli 2.29.0 exits 2 before answering
 * `initialize`, #127), so for v3 only `--agent-engine v3` is emitted: agent,
 * model and effort are selected over ACP during the handshake
 * (`session/set_config_option`) and tool trust is answered per request by
 * `kiroToolsPermissionPolicy`.
 */
export function buildKiroAcpArgs(cfg: KiroAcpArgsConfig = {}): string[] {
  const args = ['acp'];
  if (cfg.engine === 'v3') {
    args.push('--agent-engine', 'v3');
    return args;
  }
  if (cfg.agent) args.push('--agent', cfg.agent);
  if (cfg.model) args.push('--model', cfg.model);
  if (cfg.effort) args.push('--effort', cfg.effort);
  if (cfg.tools === 'all') {
    args.push('--trust-all-tools');
  } else if (cfg.tools === 'none') {
    args.push('--trust-tools=');
  } else if (Array.isArray(cfg.tools)) {
    args.push(`--trust-tools=${cfg.tools.join(',')}`);
  }
  if (cfg.engine) args.push('--agent-engine', cfg.engine);
  return args;
}


// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** The generic phases; `session/load` covers `--resume` (#117), `session/set_config_option` engine v3 (#127). */
export type KiroAcpPhase = AcpPhase;

/** An `AcpError` with Kiro's `kiro acp [phase]:` prefix. */
export class KiroAcpError extends AcpError {
  constructor(phase: KiroAcpPhase, message: string, stderrTail = '', cause?: unknown) {
    super(phase, message, stderrTail, cause, 'kiro acp');
    this.name = 'KiroAcpError';
  }
}

/**
 * Permission policy derived from the `kiro.tools` trust setting, for engines
 * where the trust flags cannot be passed on argv (v3, #127).
 *
 *   - `'all'`: allow (an `allow_once` option, else any `allow_*` option);
 *   - a list: allow only when the tool's id (`_meta.kiro.toolId`, `toolName`,
 *     `name`) or ACP `kind` is listed. The model-written `title` is never
 *     matched, so a tool cannot talk its way into an allow list;
 *   - `'none'`: deny;
 *   - `undefined`: no policy (the caller keeps the default deny).
 *
 * A request that offers no allow option is always cancelled.
 */
export function kiroToolsPermissionPolicy(tools: KiroAcpTools | undefined): OnPermissionFn | undefined {
  if (tools === undefined) return undefined;
  const cancelled: AcpPermissionOutcome = { outcome: { outcome: 'cancelled' } };
  if (tools === 'none') return async () => cancelled;
  const listed = tools === 'all' ? null : new Set(tools);
  return async (params: unknown) => {
    const p = (params ?? {}) as {
      toolCall?: {
        kind?: unknown;
        toolName?: unknown;
        name?: unknown;
        _meta?: { kiro?: { toolId?: unknown; toolName?: unknown } };
      };
      options?: Array<{ optionId?: unknown; kind?: unknown }>;
    };
    if (listed !== null) {
      const tc = p.toolCall ?? {};
      const ids = [tc._meta?.kiro?.toolId, tc._meta?.kiro?.toolName, tc.toolName, tc.name, tc.kind].filter(
        (v): v is string => typeof v === 'string' && v !== '',
      );
      if (!ids.some((id) => listed.has(id))) return cancelled;
    }
    const options = Array.isArray(p.options) ? p.options : [];
    const allow =
      options.find((o) => o.kind === 'allow_once') ??
      options.find((o) => typeof o.kind === 'string' && o.kind.startsWith('allow'));
    if (!allow || typeof allow.optionId !== 'string') return cancelled;
    return { outcome: { outcome: 'selected', optionId: allow.optionId } };
  };
}

export interface HandshakeReceipt {
  cliVersion: string | null;
  sessionId: string;
  currentModeId: string | null;
  availableModes: AcpMode[];
  currentModelId: string | null;
  availableModels: AcpModel[];
  modelAck: 'acknowledged' | 'rejected' | 'not-requested';
  agentVerified: boolean;
  modelVerified: boolean;
  /**
   * Engine v3 only (#127): whether a requested effort was confirmed by the
   * session's `effortLevel` config option. Engines that take `--effort` on
   * argv never acknowledge it, so they report `not-requested` here.
   */
  effortAck: 'acknowledged' | 'not-requested';
  /** The session's `effortLevel` after the handshake (v3), else null. */
  currentEffort: string | null;
  /** Methods of `_kiro.dev/mcp/*` and `_kiro.dev/webTools/*` notices seen during the handshake. */
  mcpNotices: string[];
  /** True when the session came from `session/load` (resume) rather than `session/new`. */
  resumed: boolean;
  /**
   * `session/update` notifications kiro replayed from the loaded session's
   * history while `session/load` was in flight. They are history, not this
   * run's output, so they are counted here and never reach `notifications`.
   */
  replayedUpdates: number;
  durationsMs: {
    initialize: number;
    newSession: number;
    loadSession: number;
    setModel: number;
    /** v3: the mode and effort `session/set_config_option` calls (the model one counts as setModel). */
    setConfig: number;
    total: number;
  };
}

export interface HandshakeOptions {
  cwd: string;
  mcpServers?: AcpMcpServer[];
  agent?: string;
  model?: string;
  requireModelAck?: boolean;
  /**
   * Engine v3 (#127) selects agent, model and effort with
   * `session/set_config_option` after the session exists, because v3 rejects
   * the argv flags and does not implement `session/set_model`.
   */
  engine?: KiroAcpEngine;
  /** v3 only: effort applied and verified via the `effortLevel` config option. */
  effort?: KiroAcpEffort;
  /**
   * Resume this existing session: `initialize` -> `session/load` (NO
   * `session/new`), the ACP order for an existing session (#117).
   */
  resume?: string;
}

export type KiroAcpClientOptions = Omit<AcpClientOptions, 'command' | 'label' | 'makeError'> & {
  /** Default `kiro-cli`. */
  command?: string;
};

const MCP_NOTICE_METHODS = /^_kiro\.dev\/(mcp|webTools)\//;

export class KiroAcpClient extends AcpClient {
  constructor(opts: KiroAcpClientOptions) {
    super({
      ...opts,
      command: opts.command ?? 'kiro-cli',
      label: 'kiro acp',
      makeError: (phase, message, stderrTail, cause) => new KiroAcpError(phase, message, stderrTail, cause),
    });
  }

  // -------------------------------------------------------------------------
  // Handshake
  // -------------------------------------------------------------------------

  /**
   * initialize → session/new → (session/set_model), or with `resume`:
   * initialize → session/load → (session/set_model). Returns a receipt proving
   * what the agent actually acknowledged. Throws BEFORE any prompt when a
   * requested agent or model was not honoured, or when the resumed session
   * could not be loaded (phase `session/load`; never a silent new session).
   */
  async handshake(opts: HandshakeOptions): Promise<HandshakeReceipt> {
    const mcpNotices: string[] = [];
    // v3 pushes the full option set (including `model`) as a
    // `config_option_update` right after session/new; keep the latest.
    let pushed: { options: AcpConfigOption[]; seq: number } | null = null;
    const watch = (n: AcpNotification): void => {
      if (MCP_NOTICE_METHODS.test(n.method)) mcpNotices.push(n.method);
      if (n.method === 'session/update') {
        const update = (n.params as { update?: { sessionUpdate?: unknown; configOptions?: unknown } } | undefined)
          ?.update;
        if (update?.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
          pushed = { options: update.configOptions as AcpConfigOption[], seq: (pushed?.seq ?? 0) + 1 };
        }
      }
    };
    const unwatch = this.observe(watch);
    const t0 = Date.now();
    const resume = opts.resume !== undefined && opts.resume !== '' ? opts.resume : undefined;
    const sessionPhase: KiroAcpPhase = resume !== undefined ? 'session/load' : 'session/new';
    try {
      const initStart = Date.now();
      const init = await this.initialize();
      const initializeMs = Date.now() - initStart;

      let newSessionMs = 0;
      let loadSessionMs = 0;
      let session: AcpNewSessionResult;
      if (resume !== undefined) {
        if (init.agentCapabilities?.loadSession === false) {
          throw new KiroAcpError(
            'session/load',
            `cannot resume '${resume}': the agent advertises agentCapabilities.loadSession:false`,
            this.stderrTail(),
          );
        }
        const loadStart = Date.now();
        const loaded = await this.loadSession(resume, { cwd: opts.cwd, mcpServers: opts.mcpServers });
        loadSessionMs = Date.now() - loadStart;
        session = { ...loaded, sessionId: resume };
      } else {
        const newStart = Date.now();
        session = await this.newSession({ cwd: opts.cwd, mcpServers: opts.mcpServers });
        newSessionMs = Date.now() - newStart;
      }
      if (this.exited) {
        // Safety net (#117): a session the child cannot keep alive must fail
        // HERE, naming the session phase, not later as a prompt to a dead child.
        throw new KiroAcpError(
          sessionPhase,
          `child exited (code ${this.exitCode ?? 'null'}) right after ${sessionPhase}`,
          this.stderrTail(),
        );
      }

      if (opts.engine === 'v3') {
        return await this.#v3Select({
          opts,
          init,
          session,
          sessionPhase,
          pushed: () => pushed,
          mcpNotices,
          resumed: resume !== undefined,
          t0,
          initializeMs,
          newSessionMs,
          loadSessionMs,
        });
      }

      const currentModeId = session.modes?.currentModeId ?? null;
      const availableModes = session.modes?.availableModes ?? [];
      const currentModelId = session.models?.currentModelId ?? null;
      const availableModels = session.models?.availableModels ?? [];

      if (opts.agent && currentModeId !== opts.agent) {
        throw new KiroAcpError(
          sessionPhase,
          `requested agent '${opts.agent}' is not the session mode (current '${currentModeId ?? 'none'}'); available: ${availableModes.map((m) => m.id).join(', ') || 'none'}`,
          this.stderrTail(),
        );
      }

      const modelVerified = opts.model
        ? availableModels.some((m) => m.modelId === opts.model)
        : false;

      let modelAck: HandshakeReceipt['modelAck'] = 'not-requested';
      let setModelMs = 0;
      if (opts.model) {
        if (opts.requireModelAck && !modelVerified) {
          throw new KiroAcpError(
            'session/set_model',
            `model '${opts.model}' is not offered by this session; available: ${availableModels.map((m) => m.modelId).join(', ') || 'none'}`,
            this.stderrTail(),
          );
        }
        const setStart = Date.now();
        try {
          await this.setModel(session.sessionId, opts.model);
          modelAck = 'acknowledged';
        } catch (err) {
          if (opts.requireModelAck) throw err;
          modelAck = 'rejected';
        }
        setModelMs = Date.now() - setStart;
      }

      return {
        cliVersion: init.agentInfo?.version ?? null,
        sessionId: session.sessionId,
        currentModeId,
        availableModes,
        currentModelId,
        availableModels,
        modelAck,
        agentVerified: opts.agent !== undefined && currentModeId === opts.agent,
        modelVerified,
        effortAck: 'not-requested',
        currentEffort: null,
        mcpNotices,
        resumed: resume !== undefined,
        replayedUpdates: this.replayedCount,
        durationsMs: {
          initialize: initializeMs,
          newSession: newSessionMs,
          loadSession: loadSessionMs,
          setModel: setModelMs,
          setConfig: 0,
          total: Date.now() - t0,
        },
      };
    } finally {
      unwatch();
    }
  }

  /**
   * Engine v3 selection (#127), measured on kiro-cli 2.29.0: `session/new`
   * lists custom agents as modes and carries `configOptions`, but no `models`;
   * `session/set_model` fails with -32603. Order: mode (an agent may bring its
   * own model), then model, then effort (`effortLevel` only exists for models
   * that support it). Every value is verified against the options v3 returns,
   * because v3 accepts unknown values without an error.
   */
  async #v3Select(ctx: {
    opts: HandshakeOptions;
    init: AcpInitializeResult;
    session: AcpNewSessionResult;
    sessionPhase: KiroAcpPhase;
    pushed: () => { options: AcpConfigOption[]; seq: number } | null;
    mcpNotices: string[];
    resumed: boolean;
    t0: number;
    initializeMs: number;
    newSessionMs: number;
    loadSessionMs: number;
  }): Promise<HandshakeReceipt> {
    const { opts, session } = ctx;
    const sid = session.sessionId;
    const PHASE: KiroAcpPhase = 'session/set_config_option';
    const availableModes = session.modes?.availableModes ?? [];
    let options: AcpConfigOption[] = ctx.pushed()?.options ?? session.configOptions ?? [];
    const opt = (id: string): AcpConfigOption | undefined => options.find((o) => o.id === id);
    const values = (o: AcpConfigOption | undefined): string[] =>
      (o?.options ?? []).map((v) => v.value).filter((v): v is string => typeof v === 'string');
    const current = (id: string): string | null => {
      const v = opt(id)?.currentValue;
      return typeof v === 'string' ? v : null;
    };
    const latest = (fromResult: AcpConfigOption[]): void => {
      if (fromResult.length > 0) options = fromResult;
    };
    /**
     * On a fresh workspace v3 can answer session/new and the first
     * set_config_option before its model catalog has loaded: neither carries a
     * `model` option, which only arrives later in a `config_option_update`.
     * Wait (bounded) for a push NEWER than `afterSeq` that has the option.
     */
    const waitForOption = async (id: string, afterSeq: number, ms: number): Promise<void> => {
      const deadline = Date.now() + ms;
      for (;;) {
        const p = ctx.pushed();
        if (p && p.seq > afterSeq && p.options.some((o) => o.id === id)) {
          options = p.options;
          return;
        }
        if (Date.now() >= deadline || this.exited) return;
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    const seqNow = (): number => ctx.pushed()?.seq ?? 0;
    const catalogWaitMs = Math.min(this.startupMs, 15_000);
    const effortWaitMs = Math.min(this.startupMs, 2_000);
    let setConfigMs = 0;
    let setModelMs = 0;

    // --- agent (mode) ------------------------------------------------------
    let agentVerified = false;
    if (opts.agent) {
      const offered = new Set([...availableModes.map((m) => m.id), ...values(opt('mode'))]);
      const headless = `; use --kiro-transport headless to run a custom agent on engine v3 without ACP`;
      if (!offered.has(opts.agent)) {
        throw new KiroAcpError(
          ctx.sessionPhase,
          `requested agent '${opts.agent}' is not offered by this engine v3 session; available: ${[...offered].join(', ') || 'none'}${headless}`,
          this.stderrTail(),
        );
      }
      if (current('mode') !== opts.agent && (session.modes?.currentModeId ?? null) !== opts.agent) {
        const start = Date.now();
        latest(await this.setConfigOption(sid, 'mode', opts.agent));
        setConfigMs += Date.now() - start;
      }
      const mode = current('mode') ?? session.modes?.currentModeId ?? null;
      if (mode !== opts.agent) {
        throw new KiroAcpError(
          PHASE,
          `engine v3 did not switch to agent '${opts.agent}' (current '${mode ?? 'none'}')${headless}`,
          this.stderrTail(),
        );
      }
      agentVerified = true;
    }

    // --- model -------------------------------------------------------------
    let modelAck: HandshakeReceipt['modelAck'] = 'not-requested';
    let modelVerified = false;
    if (opts.model) {
      if (!opt('model')) await waitForOption('model', 0, catalogWaitMs);
      const known = values(opt('model'));
      if (known.length > 0 && !known.includes(opts.model)) {
        // v3 would store an unknown id verbatim: never send it.
        if (opts.requireModelAck) {
          throw new KiroAcpError(
            PHASE,
            `model '${opts.model}' is not offered by this session; available: ${known.join(', ')}`,
            this.stderrTail(),
          );
        }
        modelAck = 'rejected';
      } else {
        const start = Date.now();
        const before = seqNow();
        try {
          latest(await this.setConfigOption(sid, 'model', opts.model));
        } catch (err) {
          if (opts.requireModelAck) throw err;
        }
        if (current('model') !== opts.model) await waitForOption('model', before, catalogWaitMs);
        if (current('model') !== opts.model && values(opt('model')).includes(opts.model)) {
          // The catalog loaded after our set and reset the selection: set once more.
          latest(await this.setConfigOption(sid, 'model', opts.model));
        }
        setModelMs = Date.now() - start;
        modelVerified = values(opt('model')).includes(opts.model);
        modelAck = modelVerified && current('model') === opts.model ? 'acknowledged' : 'rejected';
        if (modelAck === 'rejected' && opts.requireModelAck) {
          throw new KiroAcpError(
            PHASE,
            `model '${opts.model}' was not acknowledged (current '${current('model') ?? 'none'}'); available: ${values(opt('model')).join(', ') || 'none'}`,
            this.stderrTail(),
          );
        }
      }
    }

    // --- effort ------------------------------------------------------------
    let effortAck: HandshakeReceipt['effortAck'] = 'not-requested';
    if (opts.effort) {
      if (!opt('effortLevel')) await waitForOption('effortLevel', 0, effortWaitMs);
      const levels = values(opt('effortLevel'));
      if (!levels.includes(opts.effort)) {
        throw new KiroAcpError(
          PHASE,
          `effort '${opts.effort}' is not available for model '${current('model') ?? 'unknown'}' on engine v3; available: ${levels.join(', ') || 'none'}`,
          this.stderrTail(),
        );
      }
      if (current('effortLevel') !== opts.effort) {
        const start = Date.now();
        latest(await this.setConfigOption(sid, 'effortLevel', opts.effort));
        setConfigMs += Date.now() - start;
      }
      if (current('effortLevel') !== opts.effort) {
        throw new KiroAcpError(
          PHASE,
          `engine v3 did not apply effort '${opts.effort}' (current '${current('effortLevel') ?? 'none'}')`,
          this.stderrTail(),
        );
      }
      effortAck = 'acknowledged';
    }

    const modelOption = opt('model');
    const availableModels: AcpModel[] = (modelOption?.options ?? [])
      .filter((v) => typeof v.value === 'string')
      .map((v) => ({ modelId: v.value as string, ...(typeof v.name === 'string' ? { name: v.name } : {}) }));

    return {
      cliVersion: ctx.init.agentInfo?.version ?? null,
      sessionId: sid,
      currentModeId: current('mode') ?? session.modes?.currentModeId ?? null,
      availableModes,
      currentModelId: current('model'),
      availableModels,
      modelAck,
      agentVerified,
      modelVerified,
      effortAck,
      currentEffort: current('effortLevel'),
      mcpNotices: ctx.mcpNotices,
      resumed: ctx.resumed,
      replayedUpdates: this.replayedCount,
      durationsMs: {
        initialize: ctx.initializeMs,
        newSession: ctx.newSessionMs,
        loadSession: ctx.loadSessionMs,
        setModel: setModelMs,
        setConfig: setConfigMs,
        total: Date.now() - ctx.t0,
      },
    };
  }
}

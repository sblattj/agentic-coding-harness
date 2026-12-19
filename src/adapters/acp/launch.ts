/**
 * Generic ACP launch path (#329): RunSpec -> AgentHandle for any ACP host.
 *
 *   spawn -> initialize -> session/new | session/resume | session/load
 *         -> [session/set_mode] -> [model] -> session/prompt -> close
 *
 * This is the interface host adapters wire to: a host passes its argv and
 * agent name, the rest is shared. Kiro keeps its own launch path
 * (../kiro-acp-launch.ts) for its handshake receipts and effective-config
 * evidence, on the same transport.
 *
 * TERMINAL ARTIFACT RULE (same as Kiro). `launchAcp()` never throws for a
 * protocol failure: the caller always gets a handle. A failed handshake yields
 * exactly ONE `error` event `<agent> acp failed in phase '<phase>': ...` with
 * the stderr tail, no prompt is sent, and `wait()` resolves `'error'`.
 */

import type { AgentEvent as CoreAgentEvent, AgentHandle as CoreAgentHandle, RunSpec } from '../../core/types.js';
import { EventQueue, houseEventToCore, launchDriverHandle, type HouseEventLike, type SpawnFn } from '../shared.ts';
import {
  AcpClient,
  AcpError,
  type AcpMcpServer,
  type AcpResumeMethod,
  type OnPermissionFn,
} from './client.ts';
import { createAcpNormalizer, type AcpNormalizer } from './normalize.ts';

export interface LaunchAcpOptions {
  /** Harness agent name (`gemini`, `opencode`, ...): stamped on every event and used in error text. */
  agent: string;
  /** Binary to spawn. */
  command: string;
  /** Host argv that starts its ACP server (e.g. `['acp']`); `spec.extraArgs` is appended verbatim. */
  args: string[];
  spawnFn?: SpawnFn;
  /** Per-phase startup deadline (default 60 s). */
  startupMs?: number;
  /** Agent->client permission policy (default: deny). */
  onPermission?: OnPermissionFn;
  /** Sent verbatim in `initialize` (default: no fs, no terminal). */
  clientCapabilities?: Record<string, unknown>;
  /** MCP servers passed on `session/new` / resume. */
  mcpServers?: AcpMcpServer[];
  /** Applied with `session/set_mode` before the prompt. */
  mode?: string;
  /**
   * Applied before the prompt: the `model` config option when the session
   * offers one, else `session/set_model` (non-standard) when it lists models.
   * A host that selects its model on argv leaves this unset.
   */
  model?: string;
  /** How `spec.resume` is honoured (default `'auto'`, see `AcpOpenSessionOptions`). */
  resumeMethod?: AcpResumeMethod;
  /** Replace the default normalizer (a host with vendor notices). */
  normalizer?: AcpNormalizer;
  /**
   * Last touch on each core event before it is queued (a host that stamps the
   * model on usage rows, or marks them final accounting). Return null to drop.
   */
  decorate?: (event: CoreAgentEvent, house: HouseEventLike) => CoreAgentEvent | null;
}

/** ACP stop reasons that are NOT a failure of the run. */
export const NON_ERROR_STOP_REASONS: ReadonlySet<string> = new Set([
  'end_turn',
  'max_tokens',
  'max_turn_requests',
  'refusal',
]);

function describe(err: unknown): { phase: string; message: string } {
  if (err instanceof AcpError) {
    const tail = err.stderrTail.trim();
    return { phase: err.phase, message: tail === '' ? err.message : `${err.message}\nstderr: ${tail}` };
  }
  return { phase: 'unknown', message: err instanceof Error ? err.message : String(err) };
}

export async function launchAcp(spec: RunSpec, opts: LaunchAcpOptions): Promise<CoreAgentHandle> {
  const { agent } = opts;
  const client = new AcpClient({
    command: opts.command,
    args: [...opts.args, ...(spec.extraArgs ?? [])],
    ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
    ...(spec.env !== undefined ? { env: spec.env } : {}),
    ...(spec.sandbox?.scrubEnv !== undefined ? { scrubEnv: spec.sandbox.scrubEnv } : {}),
    ...(opts.spawnFn !== undefined ? { spawnFn: opts.spawnFn } : {}),
    ...(opts.startupMs !== undefined ? { startupMs: opts.startupMs } : {}),
    ...(opts.onPermission !== undefined ? { onPermission: opts.onPermission } : {}),
    ...(opts.clientCapabilities !== undefined ? { clientCapabilities: opts.clientCapabilities } : {}),
    label: `${agent} acp`,
  });
  const normalizer = opts.normalizer ?? createAcpNormalizer();
  const queue = new EventQueue<CoreAgentEvent>();

  let resolveExit: (code: number) => void = () => {};
  const exit = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  let aborted = false;
  let sessionId: string | undefined;

  const emit = (events: HouseEventLike[]): void => {
    for (const house of events) {
      const core = houseEventToCore(agent, house);
      const out = core && opts.decorate ? opts.decorate(core, house) : core;
      if (out) queue.push(out);
    }
  };

  // The notification queue has a single consumer: this pump.
  const pump = (async () => {
    for await (const n of client.notifications) emit(normalizer.push(n));
  })();
  // Resolves once the pump has handled everything queued so far. The pump
  // takes buffered items through microtasks only, so after one macrotask turn
  // an empty queue means every queued update went through the normalizer.
  const settlePump = async (): Promise<void> => {
    do await new Promise<void>((r) => setImmediate(r));
    while (client.notifications.size > 0);
  };

  void (async () => {
    let exitCode = 1;
    try {
      client.start();
      const resume = spec.resume !== undefined && spec.resume !== '' ? spec.resume : undefined;
      const opened = await client.openSession({
        cwd: spec.cwd ?? process.cwd(),
        ...(opts.mcpServers ? { mcpServers: opts.mcpServers } : {}),
        ...(resume !== undefined ? { resume } : {}),
        ...(opts.resumeMethod ? { resumeMethod: opts.resumeMethod } : {}),
      });
      sessionId = opened.sessionId;
      emit(normalizer.session(opened.sessionId));

      if (opts.mode !== undefined) await client.setMode(sessionId, opts.mode);
      if (opts.model !== undefined) {
        const s = opened.session;
        if (s.configOptions?.some((o) => o.id === 'model')) {
          await client.setConfigOption(sessionId, 'model', opts.model);
        } else if ((s.models?.availableModels ?? []).length > 0) {
          await client.setModel(sessionId, opts.model);
        } else {
          throw new AcpError(
            'session/set_model',
            `model '${opts.model}' requested but the session offers no model selection`,
            client.stderrTail(),
            undefined,
            `${agent} acp`,
          );
        }
      }
      if (aborted) return;

      const result = await client.prompt(sessionId, spec.prompt);
      // The client queues every update the agent sent before this response,
      // but the response resolves first. Let the pump take them all before
      // the prompt result drains the text buffer, or a slow host splits one
      // message ("Let me " + "look.") around it.
      await settlePump();
      emit(normalizer.promptResult(result));
      const stop = typeof result.stopReason === 'string' ? result.stopReason : '';
      exitCode = stop === '' || NON_ERROR_STOP_REASONS.has(stop) ? 0 : 1;
      if (stop === 'cancelled') aborted = true;
    } catch (err) {
      // An aborted run is not an error, whatever the dying child did.
      if (!aborted) {
        const { phase, message } = describe(err);
        emit([{ type: 'error', message: `${agent} acp failed in phase '${phase}': ${message}` }]);
      }
      exitCode = 1;
    } finally {
      await client.close();
      await pump;
      emit(normalizer.flush());
      queue.close();
      resolveExit(exitCode);
    }
  })();

  return launchDriverHandle<CoreAgentEvent>({
    agent,
    events: queue,
    mapEvent: (e) => e,
    exit,
    abort: () => {
      aborted = true;
      if (sessionId !== undefined) client.cancel(sessionId);
      void client.close();
    },
    isAborted: () => aborted,
    liveSessionId: () => sessionId,
    ...(spec.resume !== undefined && spec.resume !== '' ? { fallbackSessionId: spec.resume } : {}),
    sessionIdWaitMs: 0,
  });
}

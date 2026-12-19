/**
 * GitHub Copilot CLI over the generic ACP client (#329): the opt-in lane
 * `RunSpec.copilot.transport: 'acp'`. Headless (./copilot.ts) stays the
 * default. Recorded against copilot 1.0.94 (`copilot --acp --no-auto-update`,
 * tests/fixtures/copilot/acp-prompt-1.0.94.jsonl); docs/ACP.md "Copilot over
 * ACP" has the parity table.
 *
 * What the recording showed, and what this module does with it:
 *  - `session/new` offers config options `mode` (ids are ACP URLs, e.g.
 *    `https://agentclientprotocol.com/protocol/session-modes#plan`) and
 *    `allow_all`, and NO model option or model list. So the model rides argv
 *    (`--model`), and plan/autopilot go over `session/set_mode`.
 *  - No `token_usage` update even when `session.tokenUsage` is advertised.
 *    Usage arrives as `usage` on the prompt result (tokens only) and in the
 *    opt-in vendor notification `github.com/copilot/sessionEvent` type
 *    `session.usage_checkpoint`, whose `accountingSnapshot` has the same shape
 *    as the headless usage summary (`totalNanoAiu`, `modelMetrics`). The
 *    checkpoint is turned into usage through `copilotUsageEvents`, so ACP
 *    records match headless ones (AIU cost, `vendorMetered`). The prompt-result
 *    usage is the fallback when no checkpoint came, never added to it.
 *  - The checkpoint is treated as CUMULATIVE for the session (the last one
 *    wins, never summed): inferred from its `accountingSnapshot` shape, which
 *    matches the cumulative `session.shutdown` summary; one recorded turn
 *    cannot prove it. A resume subtracts the last `session.shutdown` already in
 *    `<COPILOT_HOME>/session-state/<id>/events.jsonl`, read before launch.
 *  - `agentCapabilities.loadSession: true`, no `sessionCapabilities.resume`:
 *    resume goes through `session/load` (launchAcp's `'auto'` picks it).
 */

import type { AgentEvent as CoreAgentEvent, AgentHandle as CoreAgentHandle, RunSpec, SandboxPolicy } from '../core/types.js';
import { launchAcp, type LaunchAcpOptions } from './acp/launch.ts';
import { denyAllPermissions, type AcpNotification, type AcpPromptResult, type OnPermissionFn } from './acp/client.ts';
import { createAcpNormalizer, type AcpNormalizer } from './acp/normalize.ts';
import { scrubEnvVars, type HouseEventLike, type SpawnFn } from './shared.ts';
import {
  copilotEventsPath,
  copilotSandboxArgs,
  copilotUsageEvents,
  parseCopilotShutdowns,
  parseCopilotUsageSummary,
  subtractCopilotSummary,
  type CopilotUsageSummary,
} from './copilot.ts';
import { readFileSync } from 'node:fs';

/** Copilot's vendor notification for opted-in session events (`copilot help acp`, 1.0.117; emitted by 1.0.94). */
export const COPILOT_SESSION_EVENT_METHOD = 'github.com/copilot/sessionEvent';

/** Session events this client subscribes to at `initialize`. */
export const COPILOT_ACP_EVENTS = ['assistant.turn_start', 'assistant.idle', 'session.idle', 'session.usage_checkpoint'] as const;

/**
 * `initialize` clientCapabilities: no fs, no terminal (the client answers
 * neither), the UNSTABLE token-usage opt-in, and Copilot's own `_meta` block
 * declaring an automated (non-interactive) client plus the event subscription.
 */
export function copilotAcpClientCapabilities(): Record<string, unknown> {
  return {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    session: { tokenUsage: {} },
    _meta: { 'github.com/copilot': { interactive: false, events: [...COPILOT_ACP_EVENTS] } },
  };
}

/** ACP mode id for a SandboxPolicy permission mode Copilot has as a session mode. */
export function copilotAcpModeId(permissionMode: string | undefined): string | undefined {
  if (permissionMode === 'plan' || permissionMode === 'autopilot') {
    return `https://agentclientprotocol.com/protocol/session-modes#${permissionMode}`;
  }
  return undefined;
}

/**
 * argv for `copilot --acp`. The prompt rides `session/prompt`, so there is no
 * `--prompt`/`--output-format`; the model and tool flags are the headless
 * ones (copilotSandboxArgs) minus `--mode=`, which goes over `session/set_mode`.
 * spec.extraArgs (effort's `--reasoning-effort` included) is appended by
 * launchAcp. Pure; exported for tests.
 */
export function copilotAcpArgs(opts: { model?: string; sandbox?: SandboxPolicy; extraArgs?: string[] } = {}): string[] {
  return [
    '--acp',
    '--no-auto-update',
    ...(opts.model !== undefined ? ['--model', opts.model] : []),
    ...copilotSandboxArgs(opts.sandbox).filter((a) => !a.startsWith('--mode=')),
    ...(opts.extraArgs ?? []),
  ];
}

/**
 * Permission policy matching headless: every mode that headless runs with
 * `--allow-all-tools` (unset, dontAsk, ask, autopilot) selects the agent's
 * `allow_once` option (else `allow_always`); plan and interactive deny, as
 * headless would leave those prompts unanswered.
 */
export function copilotAcpPermissionPolicy(sandbox: SandboxPolicy | undefined): OnPermissionFn {
  const mode = sandbox?.permissionMode;
  const allow = mode === undefined || mode === 'dontAsk' || mode === 'ask' || mode === 'autopilot';
  if (!allow) return denyAllPermissions;
  return async (params) => {
    const options = (params as { options?: Array<{ optionId?: unknown; kind?: unknown }> } | null)?.options ?? [];
    const pick = options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind === 'allow_always');
    return typeof pick?.optionId === 'string'
      ? { outcome: { outcome: 'selected', optionId: pick.optionId } }
      : { outcome: { outcome: 'cancelled' } };
  };
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A `session.usage_checkpoint` event's data -> the cumulative usage summary.
 * Reads `accountingSnapshot` (same shape as `--usage-output-file`), else the
 * top-level `totalNanoAiu` + `providerModelMetrics`. Null when neither parses.
 */
export function parseCopilotUsageCheckpoint(data: unknown): CopilotUsageSummary | null {
  if (!isRec(data)) return null;
  const snap = parseCopilotUsageSummary(data.accountingSnapshot);
  if (snap !== null) return snap;
  const rows = Array.isArray(data.providerModelMetrics) ? data.providerModelMetrics : [];
  const modelMetrics: Record<string, unknown> = {};
  for (const r of rows) {
    if (isRec(r) && typeof r.modelId === 'string' && isRec(r.metrics)) modelMetrics[r.modelId] = r.metrics;
  }
  return parseCopilotUsageSummary({ totalNanoAiu: data.totalNanoAiu, modelMetrics });
}

function isUsageCheckpoint(n: AcpNotification): boolean {
  return n.method === COPILOT_SESSION_EVENT_METHOD && isRec(n.params) && n.params.type === 'session.usage_checkpoint';
}

const notice = (warning: string): HouseEventLike => ({
  type: 'step',
  payload: { kind: 'stderrNotice', warning, countsAsTurn: false, transport: 'acp' },
});

/**
 * The generic normalizer plus Copilot's token tap. Usage is held until
 * `flush()` (which launchAcp runs after the child closed and the notification
 * pump drained), so the choice between checkpoint and prompt-result usage
 * never depends on arrival order. Exactly one source is emitted per run.
 */
export function createCopilotAcpNormalizer(opts: { baseline?: CopilotUsageSummary | null } = {}): AcpNormalizer {
  const inner = createAcpNormalizer();
  let checkpoint: CopilotUsageSummary | null = null;
  const fallback: HouseEventLike[] = [];

  const holdUsage = (events: HouseEventLike[]): HouseEventLike[] =>
    events.filter((e) => {
      if (e.type !== 'usage') return true;
      fallback.push(e);
      return false;
    });

  return {
    push(n: AcpNotification) {
      if (isUsageCheckpoint(n)) {
        const s = parseCopilotUsageCheckpoint((n.params as Record<string, unknown>).data);
        if (s !== null) checkpoint = s;
      }
      return holdUsage(inner.push(n));
    },
    session: (id: string) => inner.session(id),
    promptResult: (res: AcpPromptResult) => holdUsage(inner.promptResult(res)),
    flush() {
      const out = inner.flush();
      if (checkpoint !== null) {
        const { events, warnings } = copilotUsageEvents(subtractCopilotSummary(checkpoint, opts.baseline ?? null), 'acp-checkpoint');
        out.push(...(events as HouseEventLike[]), ...warnings.map(notice));
      } else if (fallback.length > 0) {
        for (const e of fallback) {
          const u = e as { tokens?: { extra?: Record<string, unknown> } };
          if (u.tokens) {
            u.tokens.extra = { ...(u.tokens.extra ?? {}), vendorMetered: true, costBasis: 'copilot-aiu', aiuSource: null };
          }
          out.push(e);
        }
        out.push(
          notice(
            'copilot acp: no session.usage_checkpoint arrived; tokens come from the prompt result, cost unavailable (never estimated from tokens)',
          ),
        );
      }
      return out;
    },
    state: () => inner.state(),
  };
}

/** The last `session.shutdown` summary already on disk for a session, or null. */
export function copilotResumeBaseline(sessionId: string, env: NodeJS.ProcessEnv): CopilotUsageSummary | null {
  try {
    const shutdowns = parseCopilotShutdowns(readFileSync(copilotEventsPath(sessionId, env), 'utf8'));
    return shutdowns[shutdowns.length - 1] ?? null;
  } catch {
    return null;
  }
}

export interface LaunchCopilotAcpOptions {
  command: string;
  spawnFn?: SpawnFn;
  /** Adapter-level extra args (CopilotAdapterOptions.extraArgs), before spec.extraArgs. */
  extraArgs?: string[];
  /** Adapter-level env, overlaid by spec.env. */
  env?: Record<string, string>;
  /** Test seam: forwarded to launchAcp. */
  startupMs?: LaunchAcpOptions['startupMs'];
}

/** One Copilot run over ACP. Never throws for a protocol failure (launchAcp's terminal-artifact rule). */
export async function launchCopilotAcp(spec: RunSpec, opts: LaunchCopilotAcpOptions): Promise<CoreAgentHandle> {
  const childEnv = opts.env !== undefined || spec.env !== undefined ? { ...opts.env, ...spec.env } : undefined;
  const resume = spec.resume !== undefined && spec.resume !== '' ? spec.resume : undefined;
  const seenEnv = scrubEnvVars({ ...process.env, ...childEnv }, spec.sandbox?.scrubEnv);
  const baseline = resume !== undefined ? copilotResumeBaseline(resume, seenEnv) : null;
  const mode = copilotAcpModeId(spec.sandbox?.permissionMode);

  return launchAcp(
    { ...spec, ...(childEnv !== undefined ? { env: childEnv } : {}) },
    {
      agent: 'copilot',
      command: opts.command,
      args: copilotAcpArgs({
        ...(spec.model !== undefined ? { model: spec.model } : {}),
        ...(spec.sandbox !== undefined ? { sandbox: spec.sandbox } : {}),
        extraArgs: opts.extraArgs ?? [],
      }),
      ...(opts.spawnFn !== undefined ? { spawnFn: opts.spawnFn } : {}),
      ...(opts.startupMs !== undefined ? { startupMs: opts.startupMs } : {}),
      clientCapabilities: copilotAcpClientCapabilities(),
      onPermission: copilotAcpPermissionPolicy(spec.sandbox),
      ...(mode !== undefined ? { mode } : {}),
      normalizer: createCopilotAcpNormalizer({ baseline }),
      decorate: (core: CoreAgentEvent, house: HouseEventLike): CoreAgentEvent => {
        if (core.type !== 'usage') return core;
        const model = (house as { model?: unknown }).model;
        // Usage is emitted at flush, after the child closed: final accounting,
        // the same as headless (a usd cap can warn but has nothing to abort).
        return { ...core, usage: typeof model === 'string' ? { ...core.usage, model } : core.usage, finalAccounting: true };
      },
    },
  );
}

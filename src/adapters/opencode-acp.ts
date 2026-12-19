/**
 * opencode over the generic ACP client (#329).
 *
 * `opencode acp` (checked on opencode 1.19.0) starts an ACP server on stdio.
 * Its argv takes no model, session or prompt flags (only --cwd, --port,
 * --hostname, --log-level, --print-logs, --pure, --mdns*, --cors), so every
 * choice goes over the protocol:
 *
 *   model   -> session/set_config_option {configId: 'model'} (session/new
 *              offers a `model` select option with provider/model values)
 *   resume  -> session/resume (advertised in sessionCapabilities.resume;
 *              loadSession is advertised too, as the fallback)
 *   tokens  -> 1.19.0 sends no UNSTABLE `token_usage` even when the client
 *              asks for it; it sends `usage_update` (context used/size, cost)
 *              and `usage` on the session/prompt result, which the shared
 *              token tap reads once per turn.
 *
 * Selected per run with RunSpec.opencode.transport = 'acp' (CLI
 * `--opencode-transport acp`) or per adapter with
 * `new OpenCodeAdapter({ transport: 'acp' })`. Headless `opencode run` stays
 * the default until ACP parity is proven (docs/ACP.md, opencode section).
 */

import type { AgentHandle as CoreAgentHandle, RunSpec } from '../core/types.js';
import { launchAcp } from './acp/index.ts';
import type { SpawnFn } from './shared.ts';

/** Host argv that starts opencode's ACP server. */
export const OPENCODE_ACP_ARGS: readonly string[] = Object.freeze(['acp']);

/**
 * Sent in `initialize`: no fs, no terminal (the client answers those -32601),
 * plus the UNSTABLE `session.tokenUsage` opt-in so a future opencode that
 * sends `token_usage` is read without a code change.
 */
export const OPENCODE_ACP_CLIENT_CAPABILITIES: Readonly<Record<string, unknown>> = Object.freeze({
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  session: { tokenUsage: {} },
});

export interface LaunchOpencodeAcpOptions {
  command: string;
  spawnFn?: SpawnFn;
  startupMs?: number;
}

export function launchOpencodeAcp(spec: RunSpec, opts: LaunchOpencodeAcpOptions): Promise<CoreAgentHandle> {
  return launchAcp(spec, {
    agent: 'opencode',
    command: opts.command,
    args: [...OPENCODE_ACP_ARGS],
    clientCapabilities: structuredClone(OPENCODE_ACP_CLIENT_CAPABILITIES) as Record<string, unknown>,
    ...(spec.model !== undefined && spec.model !== '' ? { model: spec.model } : {}),
    ...(opts.spawnFn !== undefined ? { spawnFn: opts.spawnFn } : {}),
    ...(opts.startupMs !== undefined ? { startupMs: opts.startupMs } : {}),
  });
}

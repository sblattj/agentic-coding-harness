import { fileURLToPath } from 'node:url';
/**
 * Host-agnostic fake ACP agent (newline-delimited JSON-RPC 2.0 on stdio).
 *
 * It speaks only the standard Agent Client Protocol v1 shapes (no vendor
 * methods, no `_kiro.dev/*`), replaying `prompt-turn-synth.jsonl`. That file
 * is SYNTHETIC: written from the ACP schema, not recorded from a CLI. The real
 * recordings in this repo are Kiro's, under tests/fixtures/kiro/, and the
 * generic client is driven against those too (tests/acp-client.test.ts).
 *
 * Every automated test drives this, never a real model CLI.
 *
 * Env:
 *   FAKE_ACP_SCENARIO   see SCENARIOS (default `ok`)
 *   FAKE_ACP_STDIN_LOG  optional path; every client->agent line is appended
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

type Json = Record<string, unknown>;

export const SCENARIOS = [
  'ok',
  'load-only',
  'no-resume',
  'permission',
  'fs-request',
  'slow-prompt',
  'crash-mid-prompt',
  'silent-initialize',
  'prompt-usage',
  'prompt-error',
  'prompt-error-details',
] as const;
export type FakeAcpAgentScenario = (typeof SCENARIOS)[number];

const scenario = (process.env.FAKE_ACP_SCENARIO ?? 'ok') as FakeAcpAgentScenario;
const stdinLog = process.env.FAKE_ACP_STDIN_LOG;

interface Step {
  notifications: Json[];
  result: Json;
}

function loadFixture(): Map<string, Step> {
  const text = readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), 'prompt-turn-synth.jsonl'), 'utf8');
  const steps = new Map<string, Step>();
  let current: Step | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('# ')) continue;
    if (line.startsWith('>> ')) {
      const req = JSON.parse(line.slice(3)) as Json;
      current = { notifications: [], result: {} };
      steps.set(String(req.method), current);
      continue;
    }
    const msg = JSON.parse(line) as Json;
    if (!current) continue;
    if (msg.id !== undefined && msg.id !== null) current.result = (msg.result ?? {}) as Json;
    else current.notifications.push(msg);
  }
  return steps;
}

const FIXTURE = loadFixture();
const SESSION = 'sess-synth-1';

function step(method: string): Step {
  return FIXTURE.get(method) ?? { notifications: [], result: {} };
}

function send(msg: Json): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function respond(id: unknown, result: unknown): void {
  send({ jsonrpc: '2.0', id, result } as Json);
}

function respondError(id: unknown, code: number, message: string, data?: unknown): void {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } } as Json);
}

function update(sessionId: string, u: Json): Json {
  return { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } };
}

function chunk(sessionId: string, text: string): Json {
  return update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let cancelled = false;
let mode = 'default';
const outbound = new Map<number, (msg: Json) => void>();
let outboundId = 7000;

function ask(method: string, params: unknown): Promise<Json> {
  const id = outboundId++;
  return new Promise<Json>((resolve) => {
    outbound.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params } as Json);
  });
}

function initResult(): Json {
  const base = step('initialize').result;
  const caps = { ...((base.agentCapabilities ?? {}) as Json) };
  if (scenario === 'load-only') delete caps.sessionCapabilities;
  if (scenario === 'no-resume') {
    caps.loadSession = false;
    delete caps.sessionCapabilities;
  }
  return { ...base, agentCapabilities: caps };
}

function sessionState(): Json {
  const r = step('session/new').result as { modes?: Json };
  return { modes: { ...(r.modes ?? {}), currentModeId: mode } };
}

async function handle(req: Json): Promise<void> {
  const { id, method } = req;
  const params = (req.params ?? {}) as Json;
  switch (method) {
    case 'initialize':
      if (scenario === 'silent-initialize') return;
      respond(id, initResult());
      return;
    case 'session/new':
      respond(id, step('session/new').result);
      return;
    case 'session/load': {
      const sid = String(params.sessionId ?? '');
      // ACP: the agent replays the whole conversation as session/update
      // notifications BEFORE answering session/load.
      send(update(sid, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old question' } }));
      send(chunk(sid, 'old answer'));
      respond(id, sessionState());
      return;
    }
    case 'session/resume':
      // ACP: resume restores context WITHOUT replaying history.
      respond(id, sessionState());
      return;
    case 'session/set_mode':
      mode = String(params.modeId ?? mode);
      send(update(String(params.sessionId ?? SESSION), { sessionUpdate: 'current_mode_update', currentModeId: mode }));
      respond(id, {});
      return;
    case 'session/prompt':
      await prompt(id, String(params.sessionId ?? SESSION));
      return;
    default:
      respondError(id, -32601, `Method not found: ${String(method)}`);
  }
}

async function prompt(id: unknown, sid: string): Promise<void> {
  switch (scenario) {
    case 'permission': {
      const answer = await ask('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'call-p', title: 'Write notes.md', kind: 'edit' },
        options: [
          { optionId: 'opt-allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'opt-reject', name: 'Reject', kind: 'reject_once' },
        ],
      });
      const outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome;
      send(chunk(sid, `permission:${outcome?.outcome ?? 'none'}:${outcome?.optionId ?? '-'}`));
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    case 'fs-request': {
      const answer = await ask('fs/read_text_file', { sessionId: sid, path: '/etc/hosts' });
      const code = (answer.error as { code?: number } | undefined)?.code;
      send(chunk(sid, `fs:${code ?? 'ok'}`));
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    case 'slow-prompt': {
      send(chunk(sid, 'working'));
      for (let i = 0; i < 200 && !cancelled; i++) await sleep(25);
      respond(id, { stopReason: cancelled ? 'cancelled' : 'end_turn' });
      return;
    }
    case 'crash-mid-prompt':
      send(chunk(sid, 'about to crash'));
      setTimeout(() => process.exit(3), 20);
      return;
    case 'prompt-error':
      respondError(id, -32603, 'Internal error', 'model quota exhausted');
      return;
    case 'prompt-error-details':
      // gemini-cli 0.56.0 shape (real recording): data is an object with `details`.
      respondError(id, -32603, 'Internal error', { details: 'Cannot enable privileged approval modes in an untrusted folder.' });
      return;
    default: {
      const s = step('session/prompt');
      for (const n of s.notifications) {
        const p = n.params as Json;
        send({ ...n, params: { ...p, sessionId: sid } });
      }
      const result =
        scenario === 'prompt-usage'
          ? {
              ...s.result,
              usage: { totalTokens: 300, inputTokens: 200, outputTokens: 100, thoughtTokens: null, cachedReadTokens: 50 },
            }
          : s.result;
      respond(id, result);
    }
  }
}

let buffered = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunkText: string) => {
  buffered += chunkText;
  let nl: number;
  while ((nl = buffered.indexOf('\n')) >= 0) {
    const line = buffered.slice(0, nl).trim();
    buffered = buffered.slice(nl + 1);
    if (!line) continue;
    if (stdinLog) appendFileSync(stdinLog, `${line}\n`);
    const msg = JSON.parse(line) as Json;
    if (msg.method === undefined && msg.id !== undefined) {
      const waiter = outbound.get(Number(msg.id));
      if (waiter) {
        outbound.delete(Number(msg.id));
        waiter(msg);
      }
      continue;
    }
    if (msg.method === 'session/cancel') {
      cancelled = true;
      continue;
    }
    void handle(msg);
  }
});
process.stdin.on('end', () => process.exit(0));

/**
 * Replay agent for the REAL `copilot --acp` recording (copilot 1.0.94,
 * ./acp-prompt-1.0.94.jsonl). Newline-delimited JSON-RPC 2.0 on stdio.
 *
 * Each recorded client request (`>> ` line) is answered with the recorded
 * notifications and response that followed it, written in ONE stdout chunk
 * (the real CLI sends `session.usage_checkpoint`, `assistant.idle` and the
 * prompt result within a millisecond; one chunk makes an ordering bug in the
 * client visible). Request ids are rewritten to the caller's.
 *
 * Every automated test drives this, never the real CLI.
 *
 * Env:
 *   FAKE_COPILOT_SCENARIO  `ok` (default, pure replay) or one of the
 *     SYNTHETIC variants below, each a labeled edit of the recording:
 *       `no-checkpoint`    drops the session.usage_checkpoint event
 *       `two-checkpoints`  sends a second, larger checkpoint (cumulative)
 *       `permission`       asks session/request_permission before replying
 *   FAKE_COPILOT_STDIN_LOG optional path; every client->agent line is appended
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

type Json = Record<string, any>;

const scenario = process.env.FAKE_COPILOT_SCENARIO ?? 'ok';
const stdinLog = process.env.FAKE_COPILOT_STDIN_LOG;
const HERE = fileURLToPath(new URL('.', import.meta.url));

interface Step {
  notifications: Json[];
  result: Json;
}

function loadRecording(): Map<string, Step> {
  const text = readFileSync(join(HERE, 'acp-prompt-1.0.94.jsonl'), 'utf8');
  const steps = new Map<string, Step>();
  let current: Step | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('>> ')) {
      const req = JSON.parse(line.slice(3)) as Json;
      if (req.id === undefined) continue; // session/cancel: a notification
      current = { notifications: [], result: {} };
      steps.set(String(req.method), current);
      continue;
    }
    const msg = JSON.parse(line) as Json;
    if (!current) continue;
    if (msg.id !== undefined) current.result = msg.result as Json;
    else current.notifications.push(msg);
  }
  return steps;
}

const REC = loadRecording();
const SESSION = String(REC.get('session/new')!.result.sessionId);

const isCheckpoint = (n: Json): boolean =>
  n.method === 'github.com/copilot/sessionEvent' && n.params?.type === 'session.usage_checkpoint';

function promptNotifications(): Json[] {
  const recorded = REC.get('session/prompt')!.notifications;
  if (scenario === 'no-checkpoint') return recorded.filter((n) => !isCheckpoint(n));
  if (scenario === 'two-checkpoints') {
    // SYNTHETIC: a second model call later in the same turn. Copilot's
    // checkpoint is cumulative for the session, so every figure doubles.
    const first = recorded.find(isCheckpoint)!;
    const second = JSON.parse(JSON.stringify(first)) as Json;
    const d = second.params.data;
    d.totalNanoAiu *= 2;
    d.accountingSnapshot.totalNanoAiu *= 2;
    for (const m of Object.values(d.accountingSnapshot.modelMetrics) as Json[]) {
      m.totalNanoAiu *= 2;
      m.requests.count *= 2;
      for (const k of Object.keys(m.usage)) m.usage[k] *= 2;
    }
    for (const p of d.providerModelMetrics as Json[]) {
      p.metrics.totalNanoAiu *= 2;
      p.metrics.requests.count *= 2;
      for (const k of Object.keys(p.metrics.usage)) p.metrics.usage[k] *= 2;
    }
    const at = recorded.indexOf(first);
    return [...recorded.slice(0, at + 1), second, ...recorded.slice(at + 1)];
  }
  return recorded;
}

const write = (msgs: Json[]): void => {
  process.stdout.write(msgs.map((m) => JSON.stringify(m)).join('\n') + '\n');
};
const response = (id: unknown, result: Json): Json => ({ jsonrpc: '2.0', id, result });

const outbound = new Map<number, (msg: Json) => void>();
let outboundId = 9000;
function ask(method: string, params: unknown): Promise<Json> {
  const id = outboundId++;
  return new Promise((resolve) => {
    outbound.set(id, resolve);
    write([{ jsonrpc: '2.0', id, method, params }]);
  });
}

async function handle(req: Json): Promise<void> {
  const method = String(req.method);
  switch (method) {
    case 'initialize':
    case 'session/new': {
      const s = REC.get(method)!;
      write([...s.notifications, response(req.id, s.result)]);
      return;
    }
    case 'session/load': {
      // Copilot advertises loadSession: true (and no session/resume).
      const s = REC.get('session/new')!;
      const { sessionId: _sid, ...rest } = s.result;
      write([response(req.id, rest)]);
      return;
    }
    case 'session/set_mode':
    case 'session/set_config_option':
      write([response(req.id, {})]);
      return;
    case 'session/prompt': {
      const notes = promptNotifications();
      if (scenario === 'permission') {
        const answer = await ask('session/request_permission', {
          sessionId: req.params.sessionId,
          toolCall: { toolCallId: 'call-p', title: 'Write notes.md', kind: 'edit' },
          options: [
            { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        });
        const o = answer.result?.outcome;
        notes.unshift({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: req.params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `permission:${o?.outcome ?? 'none'}:${o?.optionId ?? '-'} ` } },
          },
        });
      }
      const sid = String(req.params.sessionId);
      const retarget = (n: Json): Json => JSON.parse(JSON.stringify(n).split(SESSION).join(sid)) as Json;
      write([...notes.map(retarget), response(req.id, REC.get('session/prompt')!.result)]);
      return;
    }
    default:
      write([{ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `Method not found: ${method}` } }]);
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let i: number;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    if (stdinLog) appendFileSync(stdinLog, line + '\n');
    const msg = JSON.parse(line) as Json;
    if (msg.method === undefined && msg.id !== undefined && outbound.has(msg.id)) {
      outbound.get(msg.id)!(msg);
      outbound.delete(msg.id);
      continue;
    }
    if (msg.id === undefined) continue; // notifications (session/cancel)
    void handle(msg);
  }
});
process.stdin.on('end', () => process.exit(0));

/**
 * Replays the REAL gemini-cli 0.56.0 `gemini --acp` recording
 * (./acp-prompt-0.56.0.jsonl) as an ACP agent over stdio, so tests drive the
 * gemini ACP lane without ever calling the real CLI.
 *
 * For each client request it answers with exactly what the recording sent
 * between that request and its response (notifications first, then the
 * result), with the response id rewritten to the live request id.
 *
 * SYNTHETIC, not in the recording: `session/set_mode` (answered `{}` after a
 * `current_mode_update`, the shape the ACP v1 schema defines) and
 * `session/load` (replays the recorded agent message, then `{}`). Anything
 * else that is not in the recording is answered -32601.
 *
 * Exits 3 when no client line arrives within 5 s.
 *
 * Env: GEMINI_REPLAY_FIXTURE picks another recording in this directory by
 * file name (a recorded `session/set_mode` reply, success or error, wins over
 * the synthetic one). GEMINI_REPLAY_STDIN_LOG appends every client line and, first, one
 * `{"argv":[...]}` line with this process's argv after the script path.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

type Msg = Record<string, any>;

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, process.env.GEMINI_REPLAY_FIXTURE ?? 'acp-prompt-0.56.0.jsonl');
const LOG = process.env.GEMINI_REPLAY_STDIN_LOG;

interface Reply {
  notifications: Msg[];
  response: Msg;
}

/** method -> what the agent sent for it, in recorded order. */
function loadTable(): Map<string, Reply> {
  const table = new Map<string, Reply>();
  const lines = readFileSync(FIXTURE, 'utf8').split('\n').filter((l) => l.trim() !== '' && !l.startsWith('!! '));
  let pending: { method: string; id: unknown; notifications: Msg[] } | null = null;
  for (const line of lines) {
    if (line.startsWith('>> ')) {
      const m = JSON.parse(line.slice(3)) as Msg;
      if (m.id !== undefined) pending = { method: m.method, id: m.id, notifications: [] };
      continue;
    }
    const m = JSON.parse(line) as Msg;
    if (pending === null) continue;
    if (m.id === pending.id && (m.result !== undefined || m.error !== undefined)) {
      table.set(pending.method, { notifications: pending.notifications, response: m });
      pending = null;
    } else if (m.method !== undefined) {
      pending.notifications.push(m);
    }
  }
  return table;
}

const table = loadTable();
const recordedSession = table.get('session/new')?.response.result?.sessionId as string;

const send = (m: Msg): void => {
  process.stdout.write(`${JSON.stringify(m)}\n`);
};

if (LOG) appendFileSync(LOG, `${JSON.stringify({ argv: process.argv.slice(2) })}\n`);

// A client that never speaks ACP (e.g. the headless lane) must not hang a test.
const idle = setTimeout(() => process.exit(3), 5_000);

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  clearTimeout(idle);
  if (LOG) appendFileSync(LOG, `${line}\n`);
  let m: Msg;
  try {
    m = JSON.parse(line) as Msg;
  } catch {
    return;
  }
  if (m.id === undefined) return; // notifications (session/cancel) need no answer
  const recorded = table.get(m.method);
  if (recorded) {
    for (const n of recorded.notifications) send(n);
    send({ ...recorded.response, id: m.id });
    return;
  }
  if (m.method === 'session/set_mode') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: m.params?.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: m.params?.modeId } },
    });
    send({ jsonrpc: '2.0', id: m.id, result: {} });
    return;
  }
  if (m.method === 'session/load') {
    for (const n of table.get('session/prompt')?.notifications ?? []) {
      send({ ...n, params: { ...n.params, sessionId: m.params?.sessionId ?? recordedSession } });
    }
    send({ jsonrpc: '2.0', id: m.id, result: {} });
    return;
  }
  send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
});
rl.on('close', () => process.exit(0));

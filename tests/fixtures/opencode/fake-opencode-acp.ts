import { fileURLToPath } from 'node:url';
/**
 * Scripted fake `opencode acp` server (#329).
 *
 * Replays the REAL opencode 1.19.0 recording in `acp-prompt-1.19.0.jsonl`:
 * each client request gets the agent lines recorded for that method, with the
 * response id rewritten to match the incoming request. Methods the recording
 * never saw are answered from what the recorded `initialize` advertised:
 * `session/resume` (advertised in sessionCapabilities) and
 * `session/set_config_option` (offered in session/new configOptions).
 *
 * Every automated test drives this, never the real binary.
 *
 * Env:
 *   FAKE_ACP_STDIN_LOG  optional path; every client->server line is appended,
 *                       which is how tests assert message ORDER.
 *
 * Any non-ACP argv (the headless `run ...` path) makes it print one opencode
 * JSON error line and exit 1, so a test that wrongly takes the headless path
 * fails loudly instead of hanging.
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

type Json = Record<string, any>;

const stdinLog = process.env.FAKE_ACP_STDIN_LOG;

interface Step {
  notifications: Json[];
  result: Json;
}

function loadFixture(): Map<string, Step> {
  const text = readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), 'acp-prompt-1.19.0.jsonl'), 'utf8');
  const steps = new Map<string, Step>();
  let current: Step | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('# ') || line.startsWith('!! ')) continue;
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
const step = (method: string): Step => FIXTURE.get(method) ?? { notifications: [], result: {} };
const send = (msg: Json): void => {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
};

if (process.argv[2] !== 'acp') {
  send({ type: 'error', error: { name: 'FakeOpencode', data: { message: `fake opencode only speaks acp, got ${process.argv.slice(2).join(' ')}` } } });
  process.exit(1);
}

let configOptions: Json[] = structuredClone(step('session/new').result.configOptions ?? []);

function handle(msg: Json): void {
  const { id, method } = msg;
  if (method === 'session/cancel') return;
  if (id === undefined || id === null) return;
  if (method === 'initialize' || method === 'session/new' || method === 'session/prompt') {
    const s = step(method);
    for (const n of s.notifications) send(n);
    send({ jsonrpc: '2.0', id, result: s.result });
    return;
  }
  if (method === 'session/resume') {
    send({ jsonrpc: '2.0', id, result: { configOptions } });
    return;
  }
  if (method === 'session/set_config_option') {
    const { configId, value } = msg.params ?? {};
    configOptions = configOptions.map((o) => (o.id === configId ? { ...o, currentValue: value } : o));
    send({ jsonrpc: '2.0', id, result: { configOptions } });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let i: number;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    if (stdinLog) appendFileSync(stdinLog, `${line}\n`);
    handle(JSON.parse(line) as Json);
  }
});
process.stdin.on('end', () => process.exit(0));

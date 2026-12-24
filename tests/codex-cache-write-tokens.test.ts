// Codex counts cache reads AND cache writes inside input_tokens (OpenAI
// accounting: input + output = total). Every path that reads Codex usage must
// take both out of the input lane, so no token is counted or priced twice.
// All numbers here are invented.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseCodexLine } from "../src/adapters/codex.ts";
import { extractRawTokens } from "../src/cli/audit.ts";
import { normalizeUsage } from "../src/core/normalize.ts";
import { createPricer } from "../src/core/pricing.ts";
import { readStateDirRecords } from "../src/core/store.ts";
import { parseCodexRollout, type CodexRecordMeta } from "../src/monitors/transcripts.ts";

interface Native {
  input_tokens: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens: number;
}
interface Lanes { input: number; read: number; write: number; output: number }
interface Case { name: string; native: Native; want: Lanes }

const CASES: Case[] = [
  { name: "no cache", native: { input_tokens: 1000, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 50 }, want: { input: 1000, read: 0, write: 0, output: 50 } },
  { name: "reads only", native: { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 50 }, want: { input: 600, read: 400, write: 0, output: 50 } },
  { name: "writes only", native: { input_tokens: 1000, cached_input_tokens: 0, cache_write_input_tokens: 300, output_tokens: 50 }, want: { input: 700, read: 0, write: 300, output: 50 } },
  { name: "reads and writes", native: { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 300, output_tokens: 50 }, want: { input: 300, read: 400, write: 300, output: 50 } },
  { name: "an old log without the cache-write field", native: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 }, want: { input: 600, read: 400, write: 0, output: 50 } },
  // Not a shape Codex writes; the input lane stops at 0 and the stated lanes stay as stated.
  { name: "writes larger than input", native: { input_tokens: 1000, cached_input_tokens: 0, cache_write_input_tokens: 1200, output_tokens: 50 }, want: { input: 0, read: 0, write: 1200, output: 50 } },
];

const MODEL = "gpt-5.1-codex";

async function rollout(lines: unknown[]): Promise<Awaited<ReturnType<typeof parseCodexRollout>>> {
  const dir = mkdtempSync(join(tmpdir(), "ach-codex-writes-"));
  try {
    const file = join(dir, "rollout-2026-09-01T10-00-00-made-up.jsonl");
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return await parseCodexRollout(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const head = [
  { timestamp: "2026-09-01T10:00:00.000Z", type: "session_meta", payload: { id: "made-up", cwd: "/work" } },
  { timestamp: "2026-09-01T10:00:00.000Z", type: "turn_context", payload: { turn_id: "t1", model: MODEL } },
];
const tokenCount = (total: Native, last: Native, second = 1) => ({
  timestamp: `2026-09-01T10:00:0${second}.000Z`,
  type: "event_msg",
  payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: last } },
});

/** Each path's reading of one native usage object, in the same four lanes. */
const PATHS: Record<string, (n: Native) => Promise<Lanes>> = {
  "live stream (codex exec --json)": async (n) => {
    const [ev] = parseCodexLine(JSON.stringify({ type: "turn.completed", usage: n }));
    assert.ok(ev && ev.type === "usage");
    const t = ev.tokens;
    return { input: t.inputTokens!, read: t.cacheReadTokens!, write: t.cacheWriteTokens!, output: t.outputTokens! };
  },
  "raw usage normalizer": async (n) => {
    const r = normalizeUsage("codex", n, 0)!;
    return { input: r.inputTokens, read: r.cacheReadTokens, write: r.cacheWriteTokens, output: r.outputTokens };
  },
  "ach audit replay": async (n) => {
    const { tok } = extractRawTokens("codex", n as unknown as Record<string, unknown>)!;
    return { input: tok.inputTokens, read: tok.cacheReadTokens, write: tok.cacheWriteTokens, output: tok.outputTokens };
  },
  "session file, token_count": async (n) => {
    const [r] = await rollout([...head, tokenCount(n, n)]);
    return { input: r!.input, read: r!.cacheRead, write: r!.cacheWrite, output: r!.output };
  },
  "session file, latest call": async (n) => {
    const [r] = await rollout([...head, tokenCount(n, n)]);
    const c = (r!.extra!.codex as CodexRecordMeta).lastCall!;
    return { input: c.input, read: c.cacheRead, write: c.cacheWrite, output: c.output };
  },
  "session file, token_usage_record": async (n) => {
    const [r] = await rollout([...head, { timestamp: "2026-09-01T10:00:01.000Z", type: "token_usage_record", payload: { thread_token_usage: n } }]);
    return { input: r!.input, read: r!.cacheRead, write: r!.cacheWrite, output: r!.output };
  },
};

describe("Codex cache writes are counted once", () => {
  for (const c of CASES) {
    describe(c.name, () => {
      for (const [path, read] of Object.entries(PATHS)) {
        it(path, async () => {
          const got = await read(c.native);
          assert.deepEqual(got, c.want);
          if (got.write <= c.native.input_tokens) assert.equal(got.input + got.read + got.write + got.output, c.native.input_tokens + c.native.output_tokens);
        });
      }
    });
  }

  it("a growing session adds up to its own running total", async () => {
    const first: Native = { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 300, output_tokens: 50 };
    const second: Native = { input_tokens: 2000, cached_input_tokens: 1500, cache_write_input_tokens: 200, output_tokens: 70 };
    const total: Native = { input_tokens: 3000, cached_input_tokens: 1900, cache_write_input_tokens: 500, output_tokens: 120 };
    const rs = await rollout([...head, tokenCount(first, first, 1), tokenCount(total, second, 2)]);
    assert.deepEqual(rs.map((r) => [r.input, r.cacheRead, r.cacheWrite, r.output]), [[300, 400, 300, 50], [300, 1500, 200, 70]]);
    assert.equal(rs.reduce((s, r) => s + r.input + r.cacheRead + r.cacheWrite + r.output, 0), 3120);
    // The whole prompt of each call, which picks the price step, is still input_tokens.
    assert.deepEqual(rs.map((r) => r.requestPromptTokens), [1000, 2000]);
  });

  it("the cost charges each token at one rate", async () => {
    const n = CASES[3]!.native;
    const [r] = await rollout([...head, tokenCount(n, n)]);
    const price = (t: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }) => createPricer().price({ model: MODEL, ...t });
    const got = price({ inputTokens: r!.input, outputTokens: r!.output, cacheReadTokens: r!.cacheRead, cacheWriteTokens: r!.cacheWrite });
    const want = price({ inputTokens: 300, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }) + price({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 400, cacheWriteTokens: 0 })
      + price({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 300 }) + price({ inputTokens: 0, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 });
    assert.ok(want > 0);
    assert.ok(Math.abs(got - want) < 1e-12, `${got} vs ${want}`);
  });
});

describe("usage ach stored before the fix", () => {
  const old = (c: Case) => Math.max(0, c.native.input_tokens - (c.native.cached_input_tokens ?? 0));
  const line = (c: Case, inputTokens: number, timestamp: number, data?: unknown) => ({
    type: "usage", agent: "codex", sessionId: "made-up", timestamp,
    usage: { agent: "codex", model: MODEL, inputTokens, outputTokens: 50, cacheReadTokens: c.want.read, cacheWriteTokens: c.want.write },
    ...(data !== undefined ? { data } : {}),
  });
  const inState = async <T>(lines: unknown[], fn: (home: string, state: string) => Promise<T> | T): Promise<T> => {
    const home = mkdtempSync(join(tmpdir(), "ach-codex-stored-"));
    const state = join(home, "state");
    mkdirSync(join(state, "raw"), { recursive: true });
    writeFileSync(join(state, "raw", "codex-made-up.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    try {
      return await fn(home, state);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };

  for (const c of CASES) {
    it(`${c.name}: stats reads the right count from an old line and from a new one`, async () => {
      const at = Date.parse("2026-09-01T10:00:00.000Z");
      const lines = [line(c, old(c), at, c.native), line(c, old(c), at + 1, { type: "turn.completed", usage: c.native }), line(c, c.want.input, at + 2, c.native)];
      const got = await inState(lines, (_home, state) => readStateDirRecords(state));
      assert.deepEqual(got.map((r) => r.inputTokens), [c.want.input, c.want.input, c.want.input]);
    });
  }

  it("a line without Codex's own counts, or with another number, keeps what it says", async () => {
    const c = CASES[3]!;
    const got = await inState([line(c, 600, 1), line(c, 555, 2, c.native)], (_home, state) => readStateDirRecords(state));
    assert.deepEqual(got.map((r) => r.inputTokens), [600, 555]);
  });

  it("an old stored copy of a session file is not counted a second time", async () => {
    const c = CASES[3]!;
    const ts = new Date(Date.now() - 60_000).toISOString();
    const copy = { ts, agent: "codex", sessionId: "made-up", model: MODEL, inputTokens: old(c), outputTokens: 50, cacheReadTokens: c.want.read, cacheWriteTokens: c.want.write, reasoningTokens: 0 };
    const total = await inState([copy], (home, state) => {
      const dir = join(home, ".codex", "sessions", "2026", "09", "01");
      mkdirSync(dir, { recursive: true });
      const rows = [
        { timestamp: ts, type: "session_meta", payload: { id: "made-up" } },
        { timestamp: ts, type: "turn_context", payload: { model: MODEL } },
        { timestamp: ts, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: c.native, last_token_usage: c.native } } },
      ];
      writeFileSync(join(dir, "rollout-2026-09-01T10-00-00-made-up.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      const cli = new URL("../src/cli/ach.ts", import.meta.url).pathname;
      const isBun = (process.versions as { bun?: string }).bun !== undefined;
      const args = ["stats", "--days", "2", "--agent", "codex", "--json"];
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, AGENTIC_CODING_HARNESS_STATE_DIR: state };
      delete env.CODEX_HOME;
      const out = execFileSync(process.execPath, isBun ? [cli, ...args] : ["--import", "tsx", cli, ...args], { env, encoding: "utf8" });
      return (JSON.parse(out) as { total: { records: number } }).total;
    });
    // The stored copy wins, as before; it has no Codex counts beside it to correct it from.
    assert.equal(total.records, 1);
  });
});

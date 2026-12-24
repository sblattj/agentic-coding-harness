// `ach status` — one "current usage snapshot" feeding every cheap-poll surface:
//   - `ach status`                 short human block            (#45)
//   - `ach status --compact`       one stable key=value line    (#45)
//   - `ach status --json`          one schema-stable object     (#45 / #62)
//   - `ach status --write-state P` atomic state file for companions (#62)
//   - `ach statusline`             Claude Code statusLine command (#61, see statusline.ts)
//
// Sources, and why: "today" spend is aggregated from exactly the records
// `ach stats --days 1` aggregates (the trailing 24h of <stateDir>/raw, plus the
// machine claude/codex/gemini transcripts only with --transcripts), so the two
// numbers agree on the same snapshot. Run counts come from the run registry
// (<stateDir>/runs); registry `totals` are NOT summed as spend, because the
// driver writes the same usage into raw/ too and that would double count.
//
// Honesty: a number this tool cannot know is null / "n/a", never 0. Block
// (5-hour window) cost comes from a BlockCostProvider; the CLI passes
// currentBlockCost (#18's currentBlock over the snapshot's own records), and
// a library caller that passes none gets null.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { HarnessError } from "../core/types.ts";
import { stateDir, readAllRecords } from "../core/store.ts";
import { effectiveStatus, listRunRecords, type RunRecord } from "../core/registry.ts";
import { writeJsonAtomic } from "../core/run-artifacts.ts";
import { createPricer, priceDetail, statedCostUsd } from "../core/pricing.ts";
import { markerFor } from "../core/provenance.ts";
import { scanAll } from "../monitors/transcripts.ts";
import { costTotal, unpricedNote } from "../core/cost-total.ts";
import { aggregate, fmtUsd, type AggregatableRecord, type UsageBucket } from "./lib.ts";
import { currentBlock } from "../core/usage-windows.ts";
import { noDataExitCode, parseExitCodesMode } from "./exit-codes.ts";

/** Bump only on a breaking change (rename/remove/retype). Additive fields do not bump.
 *  2: costUsd, remainingUsd and usedFraction are null when no record has a price
 *  (they were 0), and budget.state can be "unknown". */
export const STATUS_SCHEMA_VERSION = 2;
/** Budget state flips ok -> near at this fraction of the budget used. */
export const BUDGET_NEAR_FRACTION = 0.8;
/** Trailing window "today" covers — identical to `ach stats --days 1`. */
export const TODAY_WINDOW_MS = 86_400_000;
/** Default refresh cadence of `--write-state` without `--once` (the `ach watch` poll). */
export const DEFAULT_INTERVAL_MS = 5_000;
export const BUDGET_ENV = "AGENTIC_CODING_HARNESS_BUDGET_USD";

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

// ---------------------------------------------------------------- schema

const RunStatusEnum = z.enum(["running", "interrupted", "success", "error", "aborted", "unavailable"]);

const BudgetSchema = z.discriminatedUnion("configured", [
  z.object({ configured: z.literal(false) }),
  z.object({
    configured: z.literal(true),
    usd: z.number(),
    /** Null when the spend is unknown; at most this much is left when costPartial. */
    remainingUsd: z.number().nullable(),
    /** Null when the spend is unknown; at least this much is used when costPartial. */
    usedFraction: z.number().nullable(),
    /** "unknown": no record has a price, or the priced ones alone are still under nearFraction. */
    state: z.enum(["ok", "near", "exceeded", "unknown"]),
    costPartial: z.literal(true).optional(),
    nearFraction: z.number(),
  }),
]);

export const StatusSnapshotSchema = z.object({
  schemaVersion: z.literal(STATUS_SCHEMA_VERSION),
  generatedAt: z.string(),
  window: z.object({ kind: z.literal("trailing-24h"), since: z.string(), until: z.string() }),
  sources: z.array(z.enum(["state", "transcripts"])),
  runs: z.object({
    total: z.number().int(),
    running: z.number().int(),
    success: z.number().int(),
    error: z.number().int(),
    aborted: z.number().int(),
    interrupted: z.number().int(),
    unavailable: z.number().int(), // #60: vendor outage / no data, not a failure
  }),
  activeByAgent: z.record(z.string(), z.number().int()),
  newestRun: z
    .object({
      runId: z.string(),
      agent: z.string(),
      status: RunStatusEnum,
      startedAt: z.string(),
      durationMs: z.number().nullable(),
    })
    .nullable(),
  today: z.object({
    /** Null when no record has a price; a true zero is 0. */
    costUsd: z.number().nullable(),
    /** True when only some records have a price: costUsd is then a lower bound. */
    costPartial: z.literal(true).optional(),
    records: z.number().int(),
    byAgent: z.record(
      z.string(),
      z.object({
        costUsd: z.number().nullable(),
        costPartial: z.literal(true).optional(),
        records: z.number().int(),
        unpricedRecords: z.number().int().optional(),
        estimatedRecords: z.number().int().optional(),
      }),
    ),
    /** Records with no cost (unknown model, nothing reported): excluded from
     *  costUsd, which is then a lower bound. Optional only so snapshots written
     *  before 0.11.1 still parse; every current snapshot carries it. */
    unpricedRecords: z.number().int().optional(),
    /** Records whose cost is only an estimate, and why; absent when there are none. */
    estimatedRecords: z.number().int().optional(),
    costEstimates: z.array(z.string()).optional(),
  }),
  // `estimated` only when the block's cost is an estimate; `today.costEstimates` says why.
  block: z.object({ costUsd: z.number().nullable(), source: z.enum(["unavailable", "provider"]), estimated: z.literal(true).optional(), costPartial: z.literal(true).optional(), unpricedRecords: z.number().int().optional() }),
  budget: BudgetSchema,
});

export type StatusSnapshot = z.infer<typeof StatusSnapshotSchema>;
export type BudgetView = z.infer<typeof BudgetSchema>;

/** Documented top-level key order of the snapshot (stable; new keys append). */
export const STATUS_JSON_KEYS = [
  "schemaVersion",
  "generatedAt",
  "window",
  "sources",
  "runs",
  "activeByAgent",
  "newestRun",
  "today",
  "block",
  "budget",
] as const;

// ---------------------------------------------------------------- compute

/**
 * Seam for 5-hour block accounting (#18): return the current block's cost in
 * USD, or null when unknown. Absent => block.costUsd is null ("n/a").
 * `records` are the trailing-24h records the snapshot already collected (same
 * sources as `today`), so a provider need not scan again.
 */
export type BlockCostProvider = (ctx: {
  now: number;
  stateDir: string;
  records?: readonly AggregatableRecord[];
}) => BlockCost | Promise<BlockCost>;
/** A plain number is an exact cost; `unpricedRecords` counts the block's records with no price. */
export type BlockCost = number | null | { costUsd: number | null; estimated?: boolean; costPartial?: boolean; unpricedRecords?: number };

/**
 * The default provider `ach status` / `ach statusline` use: the open Claude
 * 5h block (currentBlock, src/core/usage-windows.ts) over the snapshot's
 * records. null when no block is open or none of its records is priced.
 * Limitation: blocks are chained from the trailing-24h records only, so a
 * block chain of continuous activity older than 24h may start differently
 * than `ach stats --blocks` over a longer window would place it.
 */
export const currentBlockCost: BlockCostProvider = ({ now, records }) => {
  if (!records) return null;
  const block = currentBlock(records, now);
  if (!block || block.costUsd === null) return null;
  if (block.estimatedRecords === undefined && !block.costPartial) return block.costUsd;
  return {
    costUsd: block.costUsd,
    estimated: block.estimatedRecords !== undefined,
    ...(block.costPartial ? { costPartial: true, unpricedRecords: block.unpricedRecords } : {}),
  };
};

export interface SnapshotOptions {
  now?: number;
  /** Also scan machine claude/codex/gemini transcripts (like `ach stats` without --state-only). */
  includeTranscripts?: boolean;
  /** Budget in USD; undefined => read AGENTIC_CODING_HARNESS_BUDGET_USD (unset/invalid => unconfigured). */
  budgetUsd?: number;
  blockCost?: BlockCostProvider;
}

/**
 * Where the spend stands against the budget. An unknown spend (null) is never
 * "ok"; a partial one can only prove "near" or "exceeded", never "ok".
 */
export function deriveBudget(costUsd: number | null, budgetUsd: number | undefined, partial = false): BudgetView {
  if (budgetUsd === undefined) return { configured: false };
  if (costUsd === null) {
    return { configured: true, usd: budgetUsd, remainingUsd: null, usedFraction: null, state: "unknown", nearFraction: BUDGET_NEAR_FRACTION };
  }
  const usedFraction = budgetUsd > 0 ? round6(costUsd / budgetUsd) : costUsd > 0 ? Infinity : 0;
  const state = usedFraction >= 1 ? "exceeded" : usedFraction >= BUDGET_NEAR_FRACTION ? "near" : partial ? "unknown" : "ok";
  return {
    configured: true,
    usd: budgetUsd,
    remainingUsd: round6(budgetUsd - costUsd),
    // JSON has no Infinity: a zero budget with any spend reports 1 (fully used).
    usedFraction: Number.isFinite(usedFraction) ? usedFraction : 1,
    state,
    ...(partial ? { costPartial: true as const } : {}),
    nearFraction: BUDGET_NEAR_FRACTION,
  };
}

/** Budget from env; an unparseable value is reported, never guessed. */
export function budgetFromEnv(): { usd?: number; warning?: string } {
  const raw = process.env[BUDGET_ENV];
  if (raw === undefined || raw === "") return {};
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return { warning: `${BUDGET_ENV}='${raw}' is not a non-negative number; budget ignored` };
  return { usd: n };
}

/** Same composite identity `ach stats` dedupes on (state record vs transcript copy). */
function dedupeKey(r: {
  agent?: string;
  sessionId?: string | null;
  model?: string | null;
  ts?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
}): string {
  return JSON.stringify([
    r.agent ?? "",
    r.sessionId ?? "",
    r.model ?? "",
    r.ts ?? "",
    r.inputTokens,
    r.outputTokens,
    r.cacheReadTokens,
    r.cacheWriteTokens,
    r.reasoningTokens ?? 0,
  ]);
}

/**
 * The records `ach stats --days 1` aggregates. Mirrors cmdStats's collection
 * (src/cli/ach.ts); tests/status.test.ts pins parity with the real command so
 * the two cannot drift silently.
 */
async function collectTodayRecords(sinceTs: number, includeTranscripts: boolean): Promise<AggregatableRecord[]> {
  const stateRecords = await readAllRecords({ sinceTs });
  // Same per-record cost as `ach stats` (auto mode, src/cli/ach.ts costFor):
  // the CLI-reported cost when the line stored one (an explicit 0 included,
  // except where statedCostUsd says that 0 is no price), else token x bundled
  // price; an unpriceable record keeps costUsd undefined and is counted as
  // unpriced by aggregate(), never summed as $0. Pricing warnings are dropped:
  // statusline output must stay quiet on stderr.
  const pricer = createPricer();
  const records: AggregatableRecord[] = stateRecords.map((r) => {
    const row: AggregatableRecord = {
      ts: r.ts,
      agent: r.agent,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens,
      cacheWriteTokens: r.cacheWriteTokens,
      reasoningTokens: r.reasoningTokens ?? 0,
    };
    let costUsd = statedCostUsd(pricer, { ...r, costUsd: r.reportedCostUsd });
    let costEstimate: string | undefined;
    if (costUsd === undefined && r.model && r.model !== "unknown" && r.extra?.tokensAvailable !== false) {
      const d = priceDetail(
        pricer,
        {
          model: r.model,
          inputTokens: r.inputTokens,
          outputTokens: r.outputTokens,
          cacheReadTokens: r.cacheReadTokens,
          cacheWriteTokens: r.cacheWriteTokens,
          ...(r.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: r.cacheWrite1hTokens } : {}),
          ...(r.requestPromptTokens !== undefined ? { requestPromptTokens: r.requestPromptTokens } : {}),
          ...(r.extra !== undefined ? { extra: r.extra } : {}),
        },
        // A meaningless 0 was dropped: the other models of the record keep what they stated.
        { computedOnly: r.reportedCostUsd === undefined },
      );
      if (!Number.isNaN(d.costUsd)) {
        costUsd = d.costUsd;
        costEstimate = d.estimate;
      }
    }
    return costUsd === undefined ? row : { ...row, costUsd, ...(costEstimate !== undefined ? { costEstimate } : {}) };
  });
  if (!includeTranscripts) {
    pricer.drainWarnings();
    return records;
  }
  const seen = new Set(stateRecords.map(dedupeKey));
  for await (const rec of scanAll()) {
    const tsMs = rec.timestamp ? Date.parse(rec.timestamp) : NaN;
    if (!Number.isFinite(tsMs) || tsMs < sinceTs) continue;
    const row = {
      ts: new Date(tsMs).toISOString(),
      agent: rec.agent,
      sessionId: rec.sessionId ?? "unknown",
      model: rec.model ?? undefined,
      inputTokens: rec.input,
      outputTokens: rec.output,
      cacheReadTokens: rec.cacheRead,
      cacheWriteTokens: rec.cacheWrite,
      ...(rec.cacheWrite1h !== undefined ? { cacheWrite1hTokens: rec.cacheWrite1h } : {}),
      reasoningTokens: rec.reasoning,
    };
    const key = dedupeKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    let costUsd: number | undefined;
    let costEstimate: string | undefined;
    // Vendor-metered rows (copilot AIU) carry their own USD and no token price.
    if (rec.extra?.vendorMetered === true) {
      if (rec.costUsd !== undefined) costUsd = rec.costUsd;
    } else if (rec.model) {
      const d = priceDetail(pricer, {
        model: rec.model,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        cacheReadTokens: row.cacheReadTokens,
        cacheWriteTokens: row.cacheWriteTokens,
        ...(row.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: row.cacheWrite1hTokens } : {}),
        ...(rec.requestPromptTokens !== undefined ? { requestPromptTokens: rec.requestPromptTokens } : {}),
      });
      if (!Number.isNaN(d.costUsd)) {
        costUsd = d.costUsd;
        costEstimate = d.estimate;
      }
    }
    records.push(costUsd === undefined ? { ...row } : { ...row, costUsd, ...(costEstimate !== undefined ? { costEstimate } : {}) });
  }
  pricer.drainWarnings();
  return records;
}

function runEnd(rec: RunRecord, status: string, now: number): number | undefined {
  if (rec.endedAt !== undefined) return rec.endedAt;
  if (status === "running") return now;
  return rec.updatedAt;
}

export async function computeStatusSnapshot(opts: SnapshotOptions = {}): Promise<StatusSnapshot> {
  const now = opts.now ?? Date.now();
  const since = now - TODAY_WINDOW_MS;
  const dir = stateDir();
  const includeTranscripts = opts.includeTranscripts === true;

  // Runs: started inside the window, plus anything still live regardless of age.
  const runs = { total: 0, running: 0, success: 0, error: 0, aborted: 0, interrupted: 0, unavailable: 0 };
  const activeByAgent: Record<string, number> = {};
  let newest: { rec: RunRecord; status: z.infer<typeof RunStatusEnum> } | undefined;
  for (const rec of listRunRecords(dir)) {
    // Imported (#25) sessions are history, not runs: no verdict to count.
    if (rec.source === "imported") continue;
    const status = effectiveStatus(rec, now);
    if (rec.startedAt < since && status !== "running") continue;
    runs.total += 1;
    runs[status] += 1;
    if (status === "running") activeByAgent[rec.agent] = (activeByAgent[rec.agent] ?? 0) + 1;
    if (!newest || rec.startedAt > newest.rec.startedAt) newest = { rec, status };
  }

  const todayRecords = await collectTodayRecords(since, includeTranscripts);
  const agg = aggregate(todayRecords);
  const estimated = (b: UsageBucket) => (b.estimatedRecords ? { estimatedRecords: b.estimatedRecords } : {});
  const costEstimates = [...new Set(todayRecords.flatMap((r) => (r.costEstimate !== undefined ? [r.costEstimate] : [])))].sort();
  const byAgent: StatusSnapshot["today"]["byAgent"] = {};
  for (const [agent, b] of Object.entries(agg.byAgent).sort(([a], [b]) => a.localeCompare(b))) {
    byAgent[agent] = { ...costTotal(b.costUsd ?? 0, b.records, b.unpricedRecords), records: b.records, unpricedRecords: b.unpricedRecords, ...estimated(b) };
  }

  let blockCostUsd: number | null = null;
  let blockNotes: Omit<StatusSnapshot["block"], "costUsd" | "source"> = {};
  if (opts.blockCost) {
    const v = await opts.blockCost({ now, stateDir: dir, records: todayRecords });
    const usd = typeof v === "object" && v !== null ? v.costUsd : v;
    blockCostUsd = typeof usd === "number" && Number.isFinite(usd) ? round6(usd) : null;
    if (blockCostUsd !== null && typeof v === "object" && v !== null) {
      blockNotes = {
        ...(v.estimated ? { estimated: true as const } : {}),
        ...(v.costPartial ? { costPartial: true as const } : {}),
        ...(v.unpricedRecords ? { unpricedRecords: v.unpricedRecords } : {}),
      };
    }
  }

  const budgetUsd = opts.budgetUsd ?? budgetFromEnv().usd;
  const end = newest ? runEnd(newest.rec, newest.status, now) : undefined;

  const snap: StatusSnapshot = {
    schemaVersion: STATUS_SCHEMA_VERSION,
    generatedAt: new Date(now).toISOString(),
    window: { kind: "trailing-24h", since: new Date(since).toISOString(), until: new Date(now).toISOString() },
    sources: includeTranscripts ? ["state", "transcripts"] : ["state"],
    runs,
    activeByAgent,
    newestRun: newest
      ? {
          runId: newest.rec.runId,
          agent: newest.rec.agent,
          status: newest.status,
          startedAt: new Date(newest.rec.startedAt).toISOString(),
          durationMs: end === undefined ? null : Math.max(0, end - newest.rec.startedAt),
        }
      : null,
    today: { ...costTotal(agg.totals.costUsd ?? 0, agg.totals.records, agg.totals.unpricedRecords), records: agg.totals.records, byAgent, unpricedRecords: agg.totals.unpricedRecords, ...estimated(agg.totals), ...(costEstimates.length > 0 ? { costEstimates } : {}) },
    block: { costUsd: blockCostUsd, source: blockCostUsd === null ? "unavailable" : "provider", ...blockNotes },
    budget: deriveBudget(agg.totals.costUsd, budgetUsd, agg.totals.costPartial === true),
  };
  return snap;
}

// ---------------------------------------------------------------- render

/**
 * `runs=N running=N success=N error=N cost_today=$X.XXXX[ budget_left=$X.XXXX][ unpriced=N]`
 * Fixed key order; budget_left only when a budget is configured; unpriced
 * only when some record in the window carried no cost (cost_today excludes it);
 * estimated=N only when the cost of N records is an estimate; costPartial=true
 * only when some records are priced and some are not. An unknown cost_today or
 * budget_left is `n/a`.
 */
export function formatCompact(s: StatusSnapshot): string {
  const parts = [
    `runs=${s.runs.total}`,
    `running=${s.runs.running}`,
    `success=${s.runs.success}`,
    `error=${s.runs.error}`,
    `cost_today=${usdOrNa(s.today.costUsd)}`,
  ];
  if (s.budget.configured) parts.push(`budget_left=${usdOrNa(s.budget.remainingUsd)}`);
  // Additive trailing key, only when some record in the window has no cost.
  const unpriced = s.today.unpricedRecords ?? 0;
  if (unpriced > 0) parts.push(`unpriced=${unpriced}`);
  if (s.today.estimatedRecords) parts.push(`estimated=${s.today.estimatedRecords}`);
  if (s.today.costPartial) parts.push("costPartial=true");
  return parts.join(" ");
}

const usdOrNa = (n: number | null): string => (n === null ? "n/a" : fmtUsd(n));

/** ` (partial, +N unpriced)` for a block whose cost leaves records out, else "". */
export const blockNote = (b: StatusSnapshot["block"]): string => (b.costPartial ? ` (partial, +${b.unpricedRecords ?? 0} unpriced)` : "");

function fmtDuration(ms: number): string {
  const sec = Math.round(ms / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0 ? `${h}h${String(m).padStart(2, "0")}m` : m > 0 ? `${m}m${String(s).padStart(2, "0")}s` : `${s}s`;
}

export function formatBudgetCell(b: BudgetView): string {
  if (!b.configured) return "n/a";
  if (b.remainingUsd === null || b.usedFraction === null) return `n/a left of ${fmtUsd(b.usd)} (spend unknown)`;
  const pct = (b.usedFraction * 100).toFixed(0);
  if (b.costPartial) return `at most ${fmtUsd(b.remainingUsd)} left of ${fmtUsd(b.usd)} (at least ${pct}% used, ${b.state})`;
  return `${fmtUsd(b.remainingUsd)} left of ${fmtUsd(b.usd)} (${pct}% used, ${b.state})`;
}

const EST = markerFor("estimated");

/** `n/a`, or the dollars with the estimate marker. */
const estCost = (b: { costUsd: number | null; estimatedRecords?: number | undefined }): string =>
  b.costUsd === null ? "n/a" : `${fmtUsd(b.costUsd)}${b.estimatedRecords ? EST : ""}`;

export function formatHuman(s: StatusSnapshot): string {
  const r = s.runs;
  const active = Object.entries(s.activeByAgent)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([a, n]) => `${a}=${n}`)
    .join(" ");
  const perAgent = Object.entries(s.today.byAgent)
    .map(([a, b]) => `${a}=${estCost(b)}${unpricedNote(b.records, b.unpricedRecords ?? 0)}`)
    .join(" ");
  const nr = s.newestRun;
  const lines = [
    `runs       ${r.total} (running=${r.running} success=${r.success} error=${r.error} aborted=${r.aborted} interrupted=${r.interrupted} unavailable=${r.unavailable}) · trailing 24h`,
    `active     ${r.running}${active ? ` (${active})` : ""}`,
    `today      ${estCost(s.today)}${perAgent ? ` (${perAgent})` : ""}${unpricedNote(s.today.records, s.today.unpricedRecords ?? 0)}${s.sources.includes("transcripts") ? "" : " · state dir only"}`,
    `block      ${s.block.costUsd === null ? "n/a" : fmtUsd(s.block.costUsd) + (s.block.estimated ? EST : "") + blockNote(s.block)}`,
    `budget     ${formatBudgetCell(s.budget)}${s.budget.configured && s.today.estimatedRecords ? " (cost is an estimate)" : ""}`,
    `newest     ${nr ? `${nr.agent} ${nr.status} ${nr.runId} · ${nr.durationMs === null ? "n/a" : fmtDuration(nr.durationMs)} wall-clock` : "-"}`,
    ...(s.today.costEstimates ?? []).map((reason) => `estimate   ${reason}`),
  ];
  return lines.join("\n");
}

/** Atomic snapshot write (tmp + rename via writeJsonAtomic); creates the parent dir. */
export function writeStateFile(file: string, s: StatusSnapshot): void {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  writeJsonAtomic(file, s);
}

// ---------------------------------------------------------------- cli

function parseUsd(v: string | undefined, flag: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new HarnessError(`${flag} expects a non-negative number, got '${v}'`, "USAGE");
  return n;
}

function parseInterval(v: string | undefined): number {
  if (v === undefined) return DEFAULT_INTERVAL_MS;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HarnessError(`--interval-ms expects a positive integer, got '${v}'`, "USAGE");
  return n;
}

export async function cmdStatus(rest: string[]): Promise<number> {
  const args = parseArgs({
    args: rest,
    options: {
      compact: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      once: { type: "boolean", default: false },
      "write-state": { type: "string" },
      "interval-ms": { type: "string" },
      transcripts: { type: "boolean", default: false },
      "budget-usd": { type: "string" },
      "exit-codes": { type: "string" },
    },
    allowPositionals: false,
  });
  const v = args.values;
  const exitMode = parseExitCodesMode(v["exit-codes"]);
  // #31 ladder: nothing to report (no run and no usage record in the window)
  // exits 30, the same rule `ach stats` applies; binary mode stays 0.
  const exitFor = (s: StatusSnapshot) => noDataExitCode(s.runs.total + s.today.records, exitMode);
  if (v.compact && v.json) throw new HarnessError("--compact and --json are mutually exclusive", "USAGE");
  const intervalMs = parseInterval(v["interval-ms"]);
  let budgetUsd = parseUsd(v["budget-usd"], "--budget-usd");
  if (budgetUsd === undefined) {
    const env = budgetFromEnv();
    if (env.warning) process.stderr.write(`[warn] ${env.warning}\n`);
    budgetUsd = env.usd;
  }
  const opts: SnapshotOptions = {
    includeTranscripts: v.transcripts,
    blockCost: currentBlockCost,
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
  };

  const print = (s: StatusSnapshot) => {
    if (v.json) process.stdout.write(JSON.stringify(s, null, 2) + "\n");
    else if (v.compact) process.stdout.write(formatCompact(s) + "\n");
    else process.stdout.write(formatHuman(s) + "\n");
  };

  const target = v["write-state"];
  if (target === undefined) {
    const snap = await computeStatusSnapshot(opts);
    print(snap);
    return exitFor(snap);
  }
  // --write-state: silent on stdout unless --json/--compact asks for it too.
  const tick = async (): Promise<StatusSnapshot> => {
    const s = await computeStatusSnapshot(opts);
    writeStateFile(target, s);
    if (v.json || v.compact) print(s);
    return s;
  };
  const first = await tick();
  if (v.once) return exitFor(first);
  // Long-running companion feed: refresh on the watch cadence until killed.
  let busy = false;
  setInterval(() => {
    if (busy) return;
    busy = true;
    tick()
      .catch((e: unknown) => process.stderr.write(`[warn] status refresh failed: ${e instanceof Error ? e.message : String(e)}\n`))
      .finally(() => {
        busy = false;
      });
  }, intervalMs);
  await new Promise<never>(() => {});
  return 0; // unreachable
}

// dash — live run dashboard over the driver registry (src/core/registry.ts).
// Default view: ANSI full-screen table redrawn ~2/s over <stateDir>/runs.
// --json dumps RunRecords (+ live flag and effectiveStatus) for tools and
// tests; no TTY falls back to that same dump with a hint on stderr.
import { costTotal, unpricedNote } from "../core/cost-total.ts";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { HarnessError } from "../core/types.ts";
import { stateDir } from "../core/store.ts";
import { flushAndExit } from "./stdio-flush.ts";
import { resolveDirFlag } from "./lib.ts";
import { describeAlert } from "../core/budget-alerts.ts";
import { PACE_WINDOWS, paceFromSamples, type Pace, type PaceSample } from "../core/usage-windows.ts";
import {
  effectiveStatus,
  isLive,
  RunRecordReader,
  scanRunRecords,
  skippedRunRecordsWarning,
  type RunRecord,
  type RunRecordScan,
} from "../core/registry.ts";
import type { ScanOptions } from "../monitors/transcripts.ts";
import { collectQuota, dashQuotaCell, type QuotaRow } from "../core/quota.ts";
import { markerFor, PROVENANCE_LEGEND, PROVENANCE_MARKER, provenanceOf } from "../core/provenance.ts";
import { modelChipsText } from "../core/model-chips.ts";
import { modelProvenanceText, usageScopeBadge } from "../core/usage-scope.ts";

import { collectQueueViews, fmtDuration, queueSummaryLine, sliceDetail, QUEUE_RECENT_HOURS, type QueueView } from "../core/queue-view.ts";
import { CreditTotals, creditUnitOfAgent } from "../core/credit-units.ts";
import { TranscriptIndex, transcriptView } from "./transcript-view.ts";
import { installOfflineGuard } from "../core/offline.ts";
import { lastNDays, sparkline, sparkSupported } from "./sparkline.ts";

const REDRAW_MS = 500;
/** Quota sources are files on disk (rollouts, statusline snapshot); re-read at most this often. */
const QUOTA_REFRESH_MS = 30_000;
const QUOTA_W = 9;
const HOUR_MS = 3_600_000;

// ---------------------------------------------------------------- formatting

function compact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

function fmtCost(usd: number): string {
  return `$${usd.toFixed(4)}`;
}

function fmtCredits(c: number | undefined): string {
  return c === undefined ? "" : `${c.toFixed(2)}cr`;
}

// Truthful usage (RunResult.usage / RunRecord.usage): a run whose agent
// reports no token counts prints `n/a`, never `0`, and no `$0.0000` cost.
// A record WITHOUT `usage` (written before this landed) renders exactly as
// before — the checks are `=== false`, not falsy.
function tokensUnavailable(rec: RunRecord): boolean {
  return rec.usage?.tokens.available === false;
}

function usdUnavailable(rec: RunRecord): boolean {
  // costUnpriced: a desk record, whose costUsd 0 is a placeholder.
  return rec.usage?.usd.available === false || rec.totals?.costUnpriced === true;
}

/**
 * How many runs a cost total covers and how many of them have no dollar cost
 * (credits-only runs included). A run that has used nothing yet has nothing to
 * price and is not counted.
 */
function pricedAmong(recs: RunRecord[]): { count: number; unpriced: number } {
  let count = 0;
  let unpriced = 0;
  for (const r of recs) {
    const t = r.totals;
    if (t === undefined) continue;
    if (usdUnavailable(r)) {
      const tokens = t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens;
      const credits = t.credits !== undefined || r.usage?.credits?.available === true;
      if (tokens === 0 && !credits && t.costUnpriced !== true) continue;
      unpriced++;
    }
    count++;
  }
  return { count, unpriced };
}

/** `≈10.0k (5.0%)` — DERIVED occupancy (provenance: estimated), visually distinct from billed tokens. */
function fmtContext(rec: RunRecord): string {
  const ctx = rec.usage?.context;
  if (ctx === undefined) return ""; // pre-#21 record: unchanged
  // #141: aggregate (turn-total) usage is cumulative, not occupancy: n/a plus
  // the labelled cumulative count; a stored percentage is never shown.
  if (ctx.basis === "turn-total") {
    const cum = ctx.cumulativeTokens ?? ctx.tokens;
    return cum === undefined ? "n/a" : `n/a (cum ${compact(cum)})`;
  }
  // #21: a run whose occupancy is unknowable (e.g. unknown model window) is n/a, never guessed.
  if (ctx.available !== true || ctx.tokens === undefined) return "n/a";
  const pct = ctx.percentage === undefined ? "" : ` (${ctx.percentage.toFixed(1)}%)`;
  return `${PROVENANCE_MARKER.estimated}${compact(ctx.tokens)}${pct}`;
}

/**
 * `usage <run8> partial · parent-only (2 child sessions, 1 missing) · model observed X (requested Y)`
 * for a run whose verdict carries coverage or model provenance; undefined otherwise.
 */
export function usageDetailLine(rec: RunRecord): string | undefined {
  const u = rec.usage;
  if (u === undefined || (u.tokens.coverage === undefined && u.model === undefined)) return undefined;
  const parts: string[] = [];
  const badge = usageScopeBadge(u);
  if (badge !== undefined) parts.push(badge.text);
  else if (u.tokens.available === false) parts.push("tokens n/a");
  const model = modelProvenanceText(u.model);
  if (model !== undefined) parts.push(`model ${model}`);
  return `usage ${rec.runId.slice(0, 8)} ${parts.join(" · ")}`;
}

function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

function padR(s: string, w: number): string {
  return s.length >= w ? s.slice(0, w) : s + " ".repeat(w - s.length);
}

function padL(s: string, w: number): string {
  return s.length >= w ? s.slice(0, w) : " ".repeat(w - s.length) + s;
}

// STATUS glyphs: plain ASCII base, colored when the terminal allows it
// (● green running / ✓ success / ✗ red error / ! yellow aborted, and the
// same ! yellow for interrupted — derived via effectiveStatus, never stored).
type Status = NonNullable<RunRecord["status"]>;
const GLYPHS: Record<Status, string> = {
  running: "*",
  success: "+",
  error: "x",
  aborted: "!",
  interrupted: "!",
  unavailable: "?", // CLI/service outage, no task verdict (#60)
};

// Second STATUS character: the post-run checker verdict (`ach run --verify`,
// #29) — ✓ green pass / ✗ red fail / ? yellow error when the terminal allows
// color, ASCII p / f / e otherwise; blank when the run was never verified.
const VERIFY_PLAIN = { pass: "p", fail: "f", error: "e" } as const;
const VERIFY_ANSI = { pass: "\x1b[32m✓\x1b[0m", fail: "\x1b[31m✗\x1b[0m", error: "\x1b[33m?\x1b[0m" } as const;

function statusCell(rec: RunRecord, ansi: boolean, w: number): string {
  // Transcript rows and imported (#25) sessions carry no task verdict.
  if (rec.metadata?.source === "transcript" || rec.source === "imported") return padR("?", w);
  const status = effectiveStatus(rec);
  const v = rec.verify?.status;
  const plain = padR(GLYPHS[status] + (v !== undefined ? VERIFY_PLAIN[v] : ""), w);
  if (!ansi) return plain;
  const mark = v !== undefined ? VERIFY_ANSI[v] : "";
  const rest = plain.slice(v !== undefined ? 2 : 1);
  if (status === "success") return GLYPHS[status] + mark + rest;
  const glyph = status === "running" ? "●" : status === "error" ? "✗" : "!";
  return `\x1b[${status === "running" ? 32 : status === "error" ? 31 : 33}m${glyph}\x1b[0m` + mark + rest;
}

// ---------------------------------------------------------------- table

const COL = {
  status: 3,
  agent: 8,
  runId: 8,
  session: 8,
  elapsed: 7,
  in: 8,
  out: 8,
  cache: 8,
  cost: 11, // up to "$9999.9999*": padL truncates, and the provenance marker is the char it would drop
  credits: 8,
  ctx: 15,
} as const;

const HEADER =
  `${padR("STATUS", COL.status)} ${padR("AGENT", COL.agent)} ${padR("RUNID", COL.runId)} ` +
  `${padR("SESSION", COL.session)} ${padR("ELAPSED", COL.elapsed)} ${padL("IN", COL.in)} ` +
  `${padL("OUT", COL.out)} ${padL("CACHE", COL.cache)} ${padL("COST", COL.cost)} ` +
  `${padL("CREDITS", COL.credits)} ${padL("CTX", COL.ctx)} LAST EVENT`;

// Default view: live runs plus finished runs from the last hour; --all
// widens to every record on disk (dash prunes display, never files; `ach gc` prunes files, #70).
function isVisible(rec: RunRecord, now: number, showAll: boolean): boolean {
  if (showAll) return true;
  if (isLive(rec, now)) return true;
  return rec.status !== "running" && now - (rec.updatedAt ?? rec.startedAt) < HOUR_MS;
}

function tableRow(rec: RunRecord, now: number, ansi: boolean, lastW: number, quota?: QuotaRow[]): string {
  const live = isLive(rec, now);
  const end = live ? now : (rec.updatedAt ?? rec.startedAt);
  // Local records always carry totals; an exotic record without one still
  // renders a row (zeros) rather than crashing the table.
  const t = rec.totals ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
  const cache = t.cacheReadTokens + t.cacheWriteTokens;
  const cells = [
    statusCell(rec, ansi, COL.status),
    padR(rec.agent, COL.agent),
    padR(rec.runId.slice(0, COL.runId), COL.runId),
    padR((rec.sessionId ?? "-").slice(0, COL.session), COL.session),
    padL(fmtElapsed(end - rec.startedAt), COL.elapsed),
    padL(tokensUnavailable(rec) ? "n/a" : compact(t.inputTokens), COL.in),
    padL(tokensUnavailable(rec) ? "n/a" : compact(t.outputTokens), COL.out),
    padL(tokensUnavailable(rec) ? "n/a" : compact(cache), COL.cache),
    padL(usdUnavailable(rec) ? "n/a" : fmtCost(t.costUsd) + markerFor(provenanceOf(rec).costUsd), COL.cost),
    padL(fmtCredits(t.credits) + (t.credits === undefined ? "" : markerFor(provenanceOf(rec).credits)), COL.credits),
    padL(fmtContext(rec), COL.ctx),
  ];
  // QUOTA: vendor-reported headroom for this row's agent (src/core/quota.ts),
  // only when the caller supplied quota rows — legacy frames stay unchanged.
  if (quota !== undefined) cells.push(padL(dashQuotaCell(quota, rec.agent), QUOTA_W));
  cells.push(rec.metadata?.source === "transcript" ? "source: transcript" : padR(rec.lastEvent ?? "", lastW));
  return cells.join(" ");
}

function footer(visible: RunRecord[]): string {
  let input = 0;
  let output = 0;
  let cost = 0;
  // Per-unit: kiro credits and copilot AIU are different units (#23).
  const credits = new CreditTotals();
  // A sum with any computed part is itself computed (issue #33).
  let costComputed = false;
  let costEstimated = false;
  for (const r of visible) {
    // Unavailable rows contribute nothing: a fleet total must not silently
    // absorb a credits-only run as "0 tokens, $0".
    const t = r.totals;
    if (t !== undefined && !tokensUnavailable(r)) {
      input += t.inputTokens;
      output += t.outputTokens;
    }
    if (t !== undefined && !usdUnavailable(r)) {
      cost += t.costUsd;
      const p = provenanceOf(r).costUsd;
      if (p === "computed") costComputed = true;
      if (p === "estimated") costEstimated = true;
    }
    if (t?.credits !== undefined) {
      credits.add(creditUnitOfAgent(r.agent), t.credits);
    }
  }
  const { count, unpriced } = pricedAmong(visible);
  const total = costTotal(cost, count, unpriced);
  const parts = [
    `${visible.length} run${visible.length === 1 ? "" : "s"}`,
    `in ${compact(input)}`,
    `out ${compact(output)}`,
    `cost ${total.costUsd === null ? "n/a" : `${fmtCost(total.costUsd)}${costEstimated ? PROVENANCE_MARKER.estimated : costComputed ? PROVENANCE_MARKER.computed : ""}`}${unpricedNote(count, unpriced)}`,
  ];
  if (!credits.isEmpty) parts.push(credits.format((n) => fmtCredits(n)));
  parts.push("? help", "q quit");
  return parts.join("  ");
}

// ---------------------------------------------------------------- pace (#19)

/**
 * Per-run cumulative samples across redraws, so the trailing-window rate is
 * refresh-to-refresh rather than a lifetime average. Every run is seeded with
 * the true observation {startedAt, $0, 0 tok}; with no redraw history the
 * rate degrades to the average since start (paceFromSamples interpolates).
 */
export class PaceTracker {
  private readonly samples = new Map<string, PaceSample[]>();

  observe(rec: RunRecord, t: number): void {
    const list = this.samples.get(rec.runId) ?? [];
    list.push(sampleOf(rec, t));
    // Keep one sample at/before the longest window's start for interpolation.
    while (list.length > 2 && list[1]!.t <= t - PACE_WINDOWS["1h"]) list.shift();
    this.samples.set(rec.runId, list);
  }

  /** Drop runs no longer live so an ended run's pace never lingers. */
  retain(liveIds: Set<string>): void {
    for (const id of this.samples.keys()) if (!liveIds.has(id)) this.samples.delete(id);
  }

  pace(rec: RunRecord, now: number, budgetUsd: number | undefined): Pace {
    const seed: PaceSample = {
      t: rec.startedAt,
      costUsd: usdUnavailable(rec) ? null : 0,
      tokens: tokensUnavailable(rec) ? null : 0,
    };
    const hist = this.samples.get(rec.runId) ?? [sampleOf(rec, now)];
    return paceFromSamples([seed, ...hist], { now, ...(budgetUsd !== undefined ? { budgetUsd } : {}) });
  }
}

function sampleOf(rec: RunRecord, t: number): PaceSample {
  const tot = rec.totals;
  return {
    t,
    costUsd: tot === undefined || usdUnavailable(rec) ? null : tot.costUsd,
    tokens:
      tot === undefined || tokensUnavailable(rec)
        ? null
        : tot.inputTokens + tot.outputTokens + tot.cacheReadTokens + tot.cacheWriteTokens,
  };
}

function hhmmLocal(isoTs: string): string {
  const d = new Date(isoTs);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function paceRow(rec: RunRecord, p: Pace): string {
  const est = provenanceOf(rec).costUsd === "estimated" ? PROVENANCE_MARKER.estimated : "";
  const cell = (w: Pace["windows"]["1h"]): string =>
    `${w.usdPerHour === null ? "n/a" : `$${w.usdPerHour.toFixed(4)}/h${est}`} ${w.tokensPerMinute === null ? "n/a" : `${w.tokensPerMinute.toFixed(1)} tok/min`}`;
  const parts = [`pace  ${rec.runId.slice(0, COL.runId)}`, `15m ${cell(p.windows["15m"])}`, `1h ${cell(p.windows["1h"])}`];
  if (p.budget === "unknown") parts.push(`budget $${p.budgetUsd} spend n/a`);
  else if (p.budget === "exhausted") parts.push(`budget exhausted ($${p.spentUsd?.toFixed(4)}${est} of $${p.budgetUsd})`);
  else if (p.budget === "ok") {
    const eta = p.windows["1h"].etaBudgetHit ?? p.windows["15m"].etaBudgetHit;
    parts.push(`budget $${p.budgetUsd} hit at ${eta === null ? "n/a" : hhmmLocal(eta) + est}`);
  }
  return parts.join("  ");
}

export interface FrameOptions {
  /** ETA target for the pace row (dash --budget-usd / env). */
  budgetUsd?: number;
  /** Redraw-to-redraw sample history; omitted → average since run start. */
  tracker?: PaceTracker;
  /** Rows from collectQuota (#17): adds the QUOTA column; omitted = legacy frame. */
  quota?: QuotaRow[];
  /** Registry files that failed to parse; > 0 adds a warning line above the footer. */
  skippedRunRecords?: number;
  /** Queue views (#115): adds a "Queues" section; omitted or empty = no section. */
  queues?: QueueView[];
  /** #85: add a `cost trend:` line under the footer; ascii = plain min-max text. Omitted = off. */
  spark?: { ascii: boolean };
}

const SPARK_MAX_DAYS = 30;

/** Cost per UTC startedAt day over the days the visible runs span (capped at the latest 30). Pure. */
export function sparkCostLine(visible: RunRecord[], ascii: boolean): string {
  const byDay: Record<string, { costUsd: number | null; inputTokens: number; outputTokens: number }> = {};
  let first = Infinity;
  let last = -Infinity;
  let est = "";
  let runs = 0;
  let unpriced = 0;
  for (const r of visible) {
    if (r.totals === undefined) continue;
    const { count, unpriced: missing } = pricedAmong([r]);
    if (count === 0) continue;
    const ms = r.startedAt;
    if (!Number.isFinite(ms)) continue;
    const day = new Date(ms).toISOString().slice(0, 10);
    const t = Date.parse(`${day}T00:00:00Z`);
    first = Math.min(first, t);
    last = Math.max(last, t);
    const b = (byDay[day] ??= { costUsd: null, inputTokens: 0, outputTokens: 0 });
    runs++;
    unpriced += missing;
    if (missing > 0) continue;
    b.costUsd = (b.costUsd ?? 0) + r.totals.costUsd;
    if (provenanceOf(r).costUsd === "estimated") est = PROVENANCE_MARKER.estimated;
  }
  const span = Number.isFinite(first) ? Math.round((last - first) / 86_400_000) + 1 : 0;
  const values = span === 0 ? [] : lastNDays(byDay, Math.min(span, SPARK_MAX_DAYS), "cost");
  return `cost trend: ${sparkline(values, { ascii, fmt: (n) => fmtCost(n) + est })}${unpricedNote(runs, unpriced)}`;
}

/** The "Queues" section: a summary line per queue, then one row per slice. Pure. */
export function queueLines(queues: QueueView[], width: number, ansi: boolean): string[] {
  if (queues.length === 0) return [];
  const paint = (t: string, code: string): string => (ansi ? `\x1b[${code}m${t}\x1b[0m` : t);
  const out: string[] = [`Queues (running, or ended < ${QUEUE_RECENT_HOURS}h ago)`];
  for (const q of queues) {
    out.push(q.died ? paint(queueSummaryLine(q), "31") : queueSummaryLine(q));
    if (q.died) out.push(paint(`  queue process died (pid ${q.queuePid}) — ${q.resumeHint}`, "31"));
    out.push(`  ${padR("SLICE", 18)} ${padR("AGENT/MODEL", 22)} ${padR("STATUS", 10)} ${padR("RUNS/PID", 18)} ELAPSED`);
    for (const sl of q.slices) {
      const am = sl.model !== undefined ? `${sl.agent}/${sl.model}` : sl.agent;
      const elapsed = sl.elapsedMs !== undefined ? fmtDuration(sl.elapsedMs) : "";
      const color = sl.status === "failed" || sl.status === "pre-failed" ? "31" : sl.status === "running" ? "32" : sl.status === "done" ? "2" : "";
      const status = padR(sl.status, 10);
      const row = `  ${padR(sl.label, 18)} ${padR(am, 22)} ${color ? paint(status, color) : status} ${padR(sliceDetail(sl), 18)} ${elapsed}`;
      out.push(row.length > width + 40 ? row.slice(0, width + 40) : row);
      if (sl.error !== undefined) out.push(`    ${sl.error}`);
    }
  }
  out.push("");
  return out;
}

/** One rendered dashboard frame. Exported for tests (pure: no TTY, no I/O). */
export function frame(
  recs: RunRecord[],
  dir: string,
  showAll: boolean,
  width: number,
  ansi: boolean,
  opts: FrameOptions = {},
): string {
  const quota = opts.quota;
  const now = Date.now();
  const visible = recs.filter((r) => isVisible(r, now, showAll));
  const extra = quota === undefined ? 0 : QUOTA_W + 1;
  const fixed = Object.values(COL).reduce((a, w) => a + w, 0) + Object.keys(COL).length + extra;
  const lastW = Math.max(10, width - fixed);
  const header = quota === undefined ? HEADER : HEADER.replace(" LAST EVENT", ` ${padL("QUOTA", QUOTA_W)} LAST EVENT`);
  const lines: string[] = [`harness dash — ${dir}${showAll ? "  (--all)" : ""}`];
  // Banner rows (#20): one per visible run that crossed a budget / near-limit
  // threshold, showing its latest alert. Data-derived from RunRecord.alerts,
  // so every refresh shows the same banner — the engine already fired once.
  for (const r of visible) {
    const last = r.alerts?.[r.alerts.length - 1];
    if (last === undefined) continue;
    const text = `ALERT ${r.runId.slice(0, 8)} ${r.agent} ${describeAlert(last)}`;
    lines.push(ansi ? `\x1b[33m${text}\x1b[0m` : text);
  }
  lines.push(header);
  if (visible.length === 0) {
    lines.push(
      "no runs yet — start one with: harness run --agent claude \"your prompt\"",
    );
  } else {
    lines.push(PROVENANCE_LEGEND);
    for (const r of visible) lines.push(tableRow(r, now, ansi, lastW, quota));
  }
  // #140/#142: runs whose usage verdict consulted native evidence (codex
  // rollout) get one detail line: counter scope/completeness + model provenance.
  for (const r of visible) {
    const line = usageDetailLine(r);
    if (line !== undefined) lines.push(line);
  }
  // #67: runs that used 2+ models get one per-model cost line; single-model
  // and slice-less runs print nothing extra (the plain aggregate stays).
  for (const r of visible) {
    const chips = usdUnavailable(r) ? null : modelChipsText(r.totals?.byModel);
    if (chips !== null) lines.push(`models ${r.runId.slice(0, COL.runId)} ${chips}`);
  }
  for (const r of visible) {
    const latest = r.regrades?.at(-1);
    if (latest) lines.push(`scores ${r.runId.slice(0, 8)} original=${r.verify?.status ?? "n/a"} latest=${latest.status} regrades=${r.regrades!.length} (full history: ach report / web)`);
  }
  // Pace rows: live runs only, so a finished run's row disappears instead of
  // freezing at its last rate.
  const live = visible.filter((r) => isLive(r, now));
  opts.tracker?.retain(new Set(live.map((r) => r.runId)));
  if (live.length > 0) lines.push("");
  for (const r of live) {
    opts.tracker?.observe(r, now);
    lines.push(paceRow(r, (opts.tracker ?? new PaceTracker()).pace(r, now, opts.budgetUsd)));
  }
  lines.push("");
  lines.push(...queueLines(opts.queues ?? [], width, ansi));
  if (opts.skippedRunRecords !== undefined && opts.skippedRunRecords > 0) {
    const text = `skipped ${opts.skippedRunRecords} unreadable run record(s) — run \`ach dash --json\` for details on stderr`;
    lines.push(ansi ? `\x1b[33m${text}\x1b[0m` : text);
  }
  lines.push(footer(visible));
  if (opts.spark !== undefined) lines.push(sparkCostLine(visible, opts.spark.ascii));
  return lines.join("\n");
}

// ---------------------------------------------------------------- key help (#97)

/**
 * THE key table: the single source for both the `onKey` handler and the `?`
 * overlay. To add a key to dash, add ONE line here (bytes, label, one-line
 * description, action) and handle the new action in `onKey`; the overlay lists
 * it automatically. Flag-driven behaviors that are not keys go in FLAG_HELP.
 */
export type KeyAction = "quit" | "help";
export const KEY_TABLE: ReadonlyArray<{ bytes: readonly number[]; label: string; desc: string; action: KeyAction }> = [
  { bytes: [0x3f], label: "?", desc: "show this key help", action: "help" },
  { bytes: [0x71, 0x03], label: "q / Ctrl-C", desc: "quit", action: "quit" },
];

/** CLI behaviors that are not keys, so the TUI teaches its own flags. */
export const FLAG_HELP: ReadonlyArray<{ flag: string; desc: string }> = [
  { flag: "--all", desc: "show runs older than the last hour" },
  { flag: "--json", desc: "dump RunRecords as JSON instead of the TUI" },
  { flag: "--dir <path>", desc: "read a different state directory (alias --state-dir)" },
  { flag: "--spark", desc: "add a cost-trend sparkline under the footer (off by default)" },
  { flag: "--no-spark", desc: "with --spark, use plain min-max text instead of block bars" },
  { flag: "--help-keys", desc: "show this help on launch, even if already seen" },
  { flag: "--no-help", desc: "never auto-show this help (scripts, CI)" },
  { flag: "--set-terminal-title[=FMT]", desc: "keep run counts in the tab title" },
];

/** Status glyph legend (plain ASCII base; the TUI colors the same marks). */
const GLYPH_LEGEND: ReadonlyArray<{ status: Status; desc: string; color: number }> = [
  { status: "running", desc: "running", color: 32 },
  { status: "success", desc: "success", color: 0 },
  { status: "error", desc: "error", color: 31 },
  { status: "aborted", desc: "aborted / interrupted", color: 33 },
  { status: "unavailable", desc: "outage, no task verdict", color: 0 },
];

/** Action for one input byte, or undefined when the key is unbound. */
export function keyAction(b: number): KeyAction | undefined {
  return KEY_TABLE.find((k) => k.bytes.includes(b))?.action;
}

/** Pure overlay content. ansi=false yields plain text with no escape codes. */
export function keyHelpLines(ansi: boolean, width: number): string[] {
  const bold = (t: string): string => (ansi ? `\x1b[1m${t}\x1b[0m` : t);
  const fit = (t: string): string => (t.length > width ? t.slice(0, Math.max(0, width - 1)) + "~" : t);
  const out: string[] = [bold(fit("ach dash - key help")), "", bold("Keys")];
  const kw = Math.max(...KEY_TABLE.map((k) => k.label.length));
  for (const k of KEY_TABLE) out.push(fit(`  ${k.label.padEnd(kw)}  ${k.desc}`));
  out.push("", bold("Status glyphs"));
  for (const g of GLYPH_LEGEND) {
    const mark = GLYPHS[g.status];
    const shown = ansi && g.color !== 0 ? `\x1b[${g.color}m${mark}\x1b[0m` : mark;
    out.push(`  ${shown}  ${fit(g.desc).slice(0, Math.max(0, width - 5))}`);
  }
  out.push(fit("  (second mark: p/f/e = --verify pass/fail/error)"));
  out.push("", bold("Flags"));
  const fw = Math.max(...FLAG_HELP.map((f) => f.flag.length));
  for (const f of FLAG_HELP) out.push(fit(`  ${f.flag.padEnd(fw)}  ${f.desc}`));
  out.push("", fit("press any key to close"));
  return out;
}

const HELP_SEEN_FILE = "dash-help-seen";

export function helpSeenPath(dir: string): string {
  return path.join(dir, HELP_SEEN_FILE);
}

/** First-run rule: auto-show unless --no-help, or already seen; --help-keys always shows. */
export function shouldShowHelp(dir: string, opts: { helpKeys?: boolean; noHelp?: boolean }): boolean {
  if (opts.helpKeys) return true;
  if (opts.noHelp) return false;
  return !fs.existsSync(helpSeenPath(dir));
}

/** Remember dismissal (single seen-flag file). Best-effort: never breaks the TUI. */
export function markHelpSeen(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(helpSeenPath(dir), new Date().toISOString() + "\n");
  } catch {
    /* read-only state dir: the hint just shows again next launch */
  }
}

// ---------------------------------------------------------------- terminal title (#92)

export const DEFAULT_TITLE_FORMAT = "{active} running · {done}/{total}";

export interface TitleStats {
  active: number;
  done: number;
  total: number;
  /** Summed USD of runs started today (local day); unpriced runs add nothing. */
  spendUsd: number;
  /** True when part of spendUsd is only an estimate. */
  spendEstimated?: boolean;
  /** True when today's runs used tokens and none of them has a cost. */
  spendUnknown?: boolean;
  /** How many of today's runs used tokens and have no cost, when others have one. */
  spendUnpricedRuns?: number;
}

/**
 * Counts behind the title, over the same rows the table shows: `total` is the
 * visible local runs, `active` the live ones, `done` the rest. Transcript rows
 * have no run status, so they never count.
 */
export function titleStats(recs: RunRecord[], showAll: boolean, now: number = Date.now()): TitleStats {
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  let active = 0;
  let total = 0;
  let spendUsd = 0;
  let spendEstimated = false;
  const today: RunRecord[] = [];
  for (const r of recs) {
    if (r.metadata?.source === "transcript") continue;
    if (r.startedAt >= dayStart.getTime()) {
      today.push(r);
      if (r.totals !== undefined && !usdUnavailable(r)) {
        spendUsd += r.totals.costUsd;
        if (provenanceOf(r).costUsd === "estimated") spendEstimated = true;
      }
    }
    if (!isVisible(r, now, showAll)) continue;
    total++;
    if (isLive(r, now)) active++;
  }
  const { count, unpriced } = pricedAmong(today);
  return { active, done: total - active, total, spendUsd, ...(spendEstimated ? { spendEstimated: true } : {}), ...(unpriced > 0 ? (unpriced === count ? { spendUnknown: true } : { spendUnpricedRuns: unpriced }) : {}) };
}

/** Renders FORMAT; an unknown `{token}` stays as written. */
export function renderTitle(format: string, s: TitleStats): string {
  const values: Record<string, string> = {
    active: String(s.active),
    done: String(s.done),
    total: String(s.total),
    pct: String(s.total === 0 ? 0 : Math.round((s.done / s.total) * 100)),
    spend: s.spendUnknown ? "n/a" : `$${s.spendUsd.toFixed(2)}${s.spendEstimated ? PROVENANCE_MARKER.estimated : ""}${s.spendUnpricedRuns ? ` (partial, +${s.spendUnpricedRuns} unpriced)` : ""}`,
  };
  return format.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);
}

/** OSC 0 title sequence. Control bytes in the text are dropped so a format can never end the sequence early. */
export function titleSequence(text: string): string {
  return `\x1b]0;${text.replace(/[\x00-\x1f\x7f]/g, "")}\x07`;
}

/**
 * Pulls `--set-terminal-title[=FORMAT]` out of argv before parseArgs: a string
 * option would swallow the next argument when the flag is given bare.
 */
export function takeTitleFlag(argv: string[]): { rest: string[]; format: string | undefined } {
  let format: string | undefined;
  const rest: string[] = [];
  for (const a of argv) {
    if (a === "--set-terminal-title") format = DEFAULT_TITLE_FORMAT;
    else if (a.startsWith("--set-terminal-title=")) format = a.slice("--set-terminal-title=".length) || DEFAULT_TITLE_FORMAT;
    else rest.push(a);
  }
  return { rest, format };
}

// ---------------------------------------------------------------- modes

const TRANSCRIPT_REFRESH_MS = 30_000;

/**
 * The rows behind each redraw: run records, then transcript rows refreshed
 * every 30s. Both sides keep what they parsed, so a redraw or refresh with
 * nothing new on disk reads no file content again.
 */
export class DashRows {
  readonly registry: RunRecordReader;
  /** The index `ach web` uses, in memory only. */
  readonly transcripts: TranscriptIndex;
  private transcriptRows: RunRecord[] = [];
  private transcriptAt = 0;

  constructor(dir: string, private readonly stateOnly: boolean, scan: ScanOptions = {}) {
    this.registry = new RunRecordReader(dir);
    this.transcripts = new TranscriptIndex(dir, scan);
  }

  async read(clock: () => number = Date.now): Promise<RunRecordScan> {
    const { records, skipped } = this.registry.scan();
    if (this.stateOnly) return { records, skipped };
    if (clock() - this.transcriptAt > TRANSCRIPT_REFRESH_MS) {
      try {
        await this.transcripts.update({ retryUnread: true });
        this.transcriptRows = await this.transcripts.rows(records);
      } catch {
        return { records: [], skipped }; // an empty table until a refresh works, still with the skipped count
      }
      this.transcriptAt = clock();
    }
    records.push(...this.transcriptRows);
    return { records, skipped };
  }
}

async function liveLoop(dir: string, showAll: boolean, budgetUsd: number | undefined, stateOnly: boolean, showHelpAtStart: boolean, titleFormat: string | undefined, spark?: { ascii: boolean }): Promise<number> {
  const ansi = !process.env.NO_COLOR;
  const tracker = new PaceTracker();
  const frameOpts: FrameOptions = { tracker, ...(budgetUsd !== undefined ? { budgetUsd } : {}), ...(spark !== undefined ? { spark } : {}) };
  const width = (): number => process.stdout.columns ?? 120;
  process.stdout.write(ansi ? "\x1b[?1049h\x1b[?25l" : "");

  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const stdin = process.stdin;

  let helpOpen = showHelpAtStart;
  const drawHelp = (): void => {
    const lines = keyHelpLines(ansi, width());
    process.stdout.write((ansi ? "\x1b[H\x1b[2J" : "") + lines.join("\n") + "\n");
  };
  const onKey = (buf: Buffer): void => {
    for (const b of buf) {
      const action = keyAction(b);
      if (action === "quit" && (b === 0x03 || !helpOpen)) {
        cleanup();
        void flushAndExit(0);
        return;
      }
      if (helpOpen) {
        // Any key (q included) dismisses the overlay and is remembered.
        helpOpen = false;
        markHelpSeen(dir);
        void draw();
        return;
      }
      if (action === "help") {
        helpOpen = true;
        drawHelp();
        return;
      }
    }
  };
  const onSignal = (): void => {
    cleanup();
    void flushAndExit(0);
  };

  function cleanup(): void {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    stdin.removeListener("data", onKey);
    try {
      if (stdin.isTTY) stdin.setRawMode(false);
    } catch {
      /* stdin already gone */
    }
    stdin.pause();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    if (ansi) process.stdout.write("\x1b[?25h\x1b[?1049l");
    // Final title from a fresh scan, so the tab never keeps a mid-run count.
    if (titleFormat !== undefined) {
      let recs: RunRecord[] = [];
      try {
        recs = scanRunRecords(dir).records;
      } catch {
        /* state dir unreadable: the summary shows zeros */
      }
      process.stdout.write(titleSequence(renderTitle(titleFormat, titleStats(recs, showAll))));
    }
  }

  let quota: QuotaRow[] | undefined;
  let quotaAt = 0;
  const refreshQuota = (): void => {
    if (Date.now() - quotaAt < QUOTA_REFRESH_MS) return;
    quotaAt = Date.now();
    collectQuota({ stateDir: dir })
      .then((rows) => {
        quota = rows;
      })
      .catch(() => {
        /* quota is best-effort; the column shows n/a until a read succeeds */
      });
  };

  const rows = new DashRows(dir, stateOnly);
  let drawing = false;
  const draw = async (): Promise<void> => {
    if (drawing) return;
    drawing = true;
    refreshQuota();
    let recs: RunRecord[];
    let skippedRunRecords = 0;
    try {
      const read = await rows.read();
      recs = read.records;
      skippedRunRecords = read.skipped.length;
    } catch {
      recs = [];
    }
    drawing = false;
    if (titleFormat !== undefined) process.stdout.write(titleSequence(renderTitle(titleFormat, titleStats(recs, showAll))));
    if (helpOpen) {
      drawHelp();
      return;
    }
    process.stdout.write(
      "\x1b[H\x1b[2J" + frame(recs, dir, showAll, width(), ansi, { ...frameOpts, quota: quota ?? [], skippedRunRecords, queues: collectQueueViews(dir) }) + "\n",
    );
  };

  if (stdin.isTTY && typeof stdin.setRawMode === "function") {
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onKey);
  }
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  draw();
  timer = setInterval(draw, REDRAW_MS);
  await new Promise<never>(() => {});
  return 0; // unreachable: the promise above never resolves
}

// ---------------------------------------------------------------- command

export async function cmdDash(argv: string[]): Promise<number> {
  const { rest, format: titleFormat } = takeTitleFlag(argv);
  const args = parseArgs({
    args: rest,
    options: {
      json: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      "state-only": { type: "boolean", default: false },
      offline: { type: "boolean", default: false },
      "help-keys": { type: "boolean", default: false },
      "no-help": { type: "boolean", default: false },
      queues: { type: "boolean", default: false },
      spark: { type: "boolean", default: false },
      "no-spark": { type: "boolean", default: false },
      dir: { type: "string" },
      "state-dir": { type: "string" },
      "budget-usd": { type: "string" },
    },
    allowPositionals: true,
  });
  if (args.values.offline) installOfflineGuard();
  // Same flag-over-env rule as `ach run --budget-usd`.
  const budgetRaw = args.values["budget-usd"] ?? (process.env.AGENTIC_CODING_HARNESS_BUDGET_USD || undefined);
  let budgetUsd: number | undefined;
  if (budgetRaw !== undefined) {
    budgetUsd = Number(budgetRaw);
    if (!Number.isFinite(budgetUsd) || budgetUsd < 0) {
      throw new HarnessError(`dash --budget-usd expects a non-negative number, got '${budgetRaw}'`, "USAGE");
    }
  }
  if (args.values.dir === undefined && rest.some((a) => a.startsWith("--dir"))) {
    throw new HarnessError("dash --dir expects a state directory path", "USAGE");
  }
  if (args.values["state-dir"] === undefined && rest.some((a) => a.startsWith("--state-dir"))) {
    throw new HarnessError("dash --state-dir expects a state directory path", "USAGE");
  }
  const dir = resolveDirFlag(args.values, "state-dir") ?? stateDir();
  if (args.values["help-keys"] && !args.values.json && !process.stdout.isTTY) {
    // Non-TTY: the overlay as plain text (never escape codes), then exit.
    process.stdout.write(keyHelpLines(false, 100).join("\n") + "\n");
    return 0;
  }
  if (args.values.json || !process.stdout.isTTY) {
    if (!args.values.json) {
      process.stderr.write("dash: stdout is not a TTY — dumping JSON (pass --json to silence this hint)\n");
    }
    const scan = scanRunRecords(dir);
    const records = scan.records;
    const skippedWarning = skippedRunRecordsWarning(dir, scan.skipped);
    if (skippedWarning) process.stderr.write(skippedWarning + "\n");
    if (!args.values["state-only"]) records.push(...await transcriptView(dir, records));
    const recs = records.map((r) => ({
      ...r,
      source: r.metadata?.source === "transcript" ? "transcript" : r.source ?? "local",
      live: isLive(r),
      effectiveStatus: r.metadata?.source === "transcript" || r.source === "imported" ? null : effectiveStatus(r),
    }));
    // Default output stays a bare array (existing consumers); --queues wraps it
    // as { records, queues } with the queue views (#115).
    const payload = args.values.queues ? { records: recs, queues: collectQueueViews(dir) } : recs;
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    return 0;
  }
  const showHelp = shouldShowHelp(dir, { helpKeys: args.values["help-keys"], noHelp: args.values["no-help"] });
  return liveLoop(dir, args.values.all, budgetUsd, args.values["state-only"], showHelp, titleFormat,
    args.values.spark ? { ascii: args.values["no-spark"] || !sparkSupported() } : undefined);
}

// Single-file HTML report renderer for `harness report`.
//
// Everything the browser needs — CSS, chart SVGs, sorting/show-more JS — is
// inlined; the output has zero external resources. All agent-derived text
// (names, models, event content) passes through esc() before embedding.
import fs from "node:fs/promises";
import type { LoadedRun, TrialSet } from "./model.ts";
import type { LeaderboardDoc, LeaderboardRow } from "./leaderboard.ts";
import { VERSION } from "../version.ts";
import { repeatStats } from "../core/repeat-stats.ts";
import { NO_BRANCH } from "../cli/stats-dims.ts";
import { costTotal, unpricedNote } from "../core/cost-total.ts";
import { markerFor, PROVENANCE_LEGEND } from "../core/provenance.ts";
import { modelProvenanceText, usageScopeBadge } from "../core/usage-scope.ts";
import { describePrivacy, type PrivacyMode } from "../core/privacy.ts";

const MESSAGE_CAP = 2000;
const TIMELINE_CAP = 500;

// ---------------------------------------------------------------- escaping

export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ---------------------------------------------------------------- formats

function fmtInt(n: number): string {
  return n.toLocaleString("en-US");
}

function fmtCost(usd: number | undefined): string {
  if (usd === undefined) return "n/a";
  return `$${usd >= 1 ? usd.toFixed(2) : usd.toFixed(4)}`;
}

function toMs(t: unknown): number | null {
  if (typeof t === "number" && Number.isFinite(t)) return t;
  if (typeof t === "string") {
    const p = Date.parse(t);
    if (Number.isFinite(p)) return p;
  }
  return null;
}

function fmtOffset(ms: number | null, t0: number | null): string {
  if (ms === null || t0 === null) return "";
  const d = Math.max(0, ms - t0);
  if (d < 1000) return `${d}ms`;
  if (d < 60_000) return `${(d / 1000).toFixed(1)}s`;
  const m = Math.floor(d / 60_000);
  return `${m}m${Math.round((d % 60_000) / 1000)}s`;
}

function fmtDuration(run: LoadedRun): string {
  const ms =
    typeof run.result.durationMs === "number" && Number.isFinite(run.result.durationMs)
      ? run.result.durationMs
      : run.wallSecs !== null
        ? run.wallSecs * 1000
        : null;
  return ms === null ? "n/a" : fmtOffset(ms, 0).replace(/^0ms$/, "0s");
}

function clip(s: string, max: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
}

// ---------------------------------------------------------------- timeline

function eventSummary(run: LoadedRun, e: Record<string, unknown>): string {
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  switch (e.type) {
    case "message": {
      const src = str(e.source) || str(e.role) || "?";
      const content = typeof e.content === "string" ? e.content : str(e.data);
      return `${src}: ${clip(content, 140)}`;
    }
    case "tool":
    case "tool_call": {
      const name = str(e.toolName) || str(e.functionName) || "?";
      return e.phase === "result" ? `${name} → result` : name;
    }
    case "tool_result":
      return `${str(e.toolCallId) || "tool"} ${e.isError ? "✗ error" : "→ result"}`;
    case "usage": {
      const u = (e.usage ?? {}) as Record<string, unknown>;
      const i = Number(u.inputTokens ?? 0);
      const o = Number(u.outputTokens ?? 0);
      return `in ${fmtInt(Number.isFinite(i) ? i : 0)} · out ${fmtInt(Number.isFinite(o) ? o : 0)}`;
    }
    case "progress":
      return clip(str(e.text) || str(e.data), 140);
    case "error":
      return clip(str(e.message) || str(e.data), 140);
    case "session":
      return str(e.sessionId) ? `id ${str(e.sessionId)}` : "";
    default:
      return clip(str(e.data), 100);
  }
}

function finalAssistantMessage(events: unknown[]): string | null {
  let last: string | null = null;
  for (const e of events) {
    if (typeof e !== "object" || e === null) continue;
    const o = e as Record<string, unknown>;
    if (o.type !== "message") continue;
    const src = o.source ?? o.role;
    if (src !== "agent" && src !== "assistant") continue;
    const content = typeof o.content === "string" ? o.content : "";
    if (content.trim()) last = content;
  }
  return last;
}

function renderTimeline(run: LoadedRun): string {
  const events = run.result.events as unknown[];
  if (events.length === 0) return `<p class="muted">no events</p>`;
  const times = events.map((e) =>
    toMs(typeof e === "object" && e !== null ? (e as Record<string, unknown>).timestamp : null),
  );
  const t0 = times.find((t) => t !== null) ?? null;
  const shown = events.slice(0, TIMELINE_CAP);
  const rows = shown
    .map((e, i) => {
      const o = (typeof e === "object" && e !== null ? e : {}) as Record<string, unknown>;
      const type = esc(String(o.type ?? "?"));
      const time = esc(fmtOffset(times[i] ?? null, t0));
      const summary = esc(eventSummary(run, o));
      return `        <tr><td class="t">${time}</td><td class="ty">${type}</td><td>${summary || '<span class="muted">—</span>'}</td></tr>`;
    })
    .join("\n");
  const more =
    events.length > TIMELINE_CAP
      ? `\n      <p class="muted">… ${fmtInt(events.length - TIMELINE_CAP)} more events not shown</p>`
      : "";
  return `    <table class="timeline">
      <thead><tr><th>time</th><th>type</th><th>summary</th></tr></thead>
      <tbody>
${rows}
      </tbody>
    </table>${more}`;
}

function renderFinalMessage(events: unknown[]): string {
  const msg = finalAssistantMessage(events);
  if (msg === null) return "";
  const full = esc(msg);
  if (full.length <= MESSAGE_CAP) {
    return `    <h4>final assistant message</h4>
    <pre class="msg">${full}</pre>`;
  }
  const head = full.slice(0, MESSAGE_CAP);
  const tail = full.slice(MESSAGE_CAP);
  return `    <h4>final assistant message</h4>
    <pre class="msg"><span class="msg-head">${head}</span><span class="msg-tail" hidden>${tail}</span><button type="button" class="show-more" data-target="msg-tail" data-label-more="show more (${fmtInt(msg.length - MESSAGE_CAP)} chars)" data-label-less="show less">show more (${fmtInt(msg.length - MESSAGE_CAP)} chars)</button></pre>`;
}

// ---------------------------------------------------------------- charts

interface BarClass {
  key: keyof Pick<
    LoadedRun,
    "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "reasoningTokens"
  >;
  label: string;
  color: string;
}

const TOKEN_CLASSES: BarClass[] = [
  { key: "inputTokens", label: "input", color: "#7aa2f7" },
  { key: "outputTokens", label: "output", color: "#9ece6a" },
  { key: "cacheReadTokens", label: "cache read", color: "#e0af68" },
  { key: "cacheWriteTokens", label: "cache write", color: "#bb9af7" },
  { key: "reasoningTokens", label: "reasoning", color: "#f7768e" },
];

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (m * pow >= v) return m * pow;
  }
  return 10 * pow;
}

function fmtAxis(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k`;
  return String(n);
}

/** Grouped token bars per agent + a cost-per-agent bar chart, both hand-rolled
 * SVG. Agents with no token data at all are skipped; an empty state renders
 * when nothing is chartable. */
function renderCharts(runs: LoadedRun[]): string {
  const withTokens = runs.filter((r) =>
    TOKEN_CLASSES.some((c) => r[c.key] > 0),
  );
  const tokenSvg = withTokens.length === 0 ? emptyChart("no token data") : tokenBarChart(withTokens);
  // An unknown cost gets no bar: a bar at the axis would read as $0.
  const costRuns = runs.filter((r): r is PricedRun => !r.usdUnavailable && r.costUsd !== undefined);
  const missing = runs.length - costRuns.length;
  const costSvg =
    costRuns.length === 0
      ? emptyChart("no cost data")
      : costBarChart(costRuns) + (missing > 0 ? `<div class="legend">${missing} unpriced run${missing === 1 ? "" : "s"} not shown</div>` : "");
  return `  <section class="charts">
    <div class="chart-card"><h3>tokens by class</h3>${tokenSvg}</div>
    <div class="chart-card"><h3>cost (USD)</h3>${costSvg}</div>
  </section>`;
}

function emptyChart(note: string): string {
  return `<div class="chart-empty">${esc(note)}</div>`;
}

const AXIS_LABELS = 4;

function tokenBarChart(runs: LoadedRun[]): string {
  const barW = 10;
  const barGap = 2;
  const groupGap = 18;
  const h = 180;
  const padL = 40;
  const padB = 34;
  const padT = 10;
  const plotH = h - padB - padT;
  const groups = runs.length;
  const groupW = TOKEN_CLASSES.length * (barW + barGap) - barGap;
  const w = padL + groups * groupW + (groups - 1) * groupGap + 10;
  const max = niceMax(Math.max(...runs.flatMap((r) => TOKEN_CLASSES.map((c) => r[c.key]))));
  const gridlines: string[] = [];
  for (let i = 0; i <= AXIS_LABELS; i++) {
    const y = padT + plotH - (plotH * i) / AXIS_LABELS;
    const v = (max * i) / AXIS_LABELS;
    gridlines.push(
      `    <line x1="${padL}" y1="${y.toFixed(1)}" x2="${w - 4}" y2="${y.toFixed(1)}" class="grid"/><text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="axis">${fmtAxis(v)}</text>`,
    );
  }
  let x = padL;
  const bars: string[] = [];
  const labels: string[] = [];
  for (const r of runs) {
    TOKEN_CLASSES.forEach((c, ci) => {
      const v = r[c.key];
      if (v <= 0) return;
      const bh = Math.max(1, (plotH * v) / max);
      const bx = x + ci * (barW + barGap);
      bars.push(
        `    <rect x="${bx}" y="${(padT + plotH - bh).toFixed(1)}" width="${barW}" height="${bh.toFixed(1)}" fill="${c.color}" rx="1"><title>${esc(r.agent)} ${c.label}: ${fmtInt(v)}</title></rect>`,
      );
    });
    labels.push(
      `    <text x="${(x + groupW / 2).toFixed(1)}" y="${h - 14}" text-anchor="middle" class="axis agent-label">${esc(r.agent)}</text>`,
    );
    x += groupW + groupGap;
  }
  const legend = TOKEN_CLASSES.map(
    (c) =>
      `<span class="legend-key"><span class="swatch" style="background:${c.color}"></span>${esc(c.label)}</span>`,
  ).join("");
  return `<div class="chart-wrap"><svg viewBox="0 0 ${w.toFixed(0)} ${h}" role="img" aria-label="tokens by class per agent" preserveAspectRatio="xMidYMid meet">
${gridlines.join("\n")}
${bars.join("\n")}
${labels.join("\n")}
  </svg><div class="legend">${legend}</div></div>`;
}

type PricedRun = LoadedRun & { costUsd: number };

function costBarChart(runs: PricedRun[]): string {
  const barW = 26;
  const gap = 16;
  const h = 180;
  const padL = 56;
  const padB = 34;
  const padT = 10;
  const plotH = h - padB - padT;
  const w = padL + runs.length * (barW + gap) - gap + 10;
  const maxVal = Math.max(...runs.map((r) => r.costUsd));
  const max = niceMax(maxVal <= 0 ? 1 : maxVal);
  const gridlines: string[] = [];
  for (let i = 0; i <= AXIS_LABELS; i++) {
    const y = padT + plotH - (plotH * i) / AXIS_LABELS;
    const v = (max * i) / AXIS_LABELS;
    gridlines.push(
      `    <line x1="${padL}" y1="${y.toFixed(1)}" x2="${w - 4}" y2="${y.toFixed(1)}" class="grid"/><text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="axis">$${fmtAxis(v)}</text>`,
    );
  }
  const bars: string[] = [];
  const labels: string[] = [];
  runs.forEach((r, i) => {
    const v = r.costUsd;
    const bh = Math.max(1, (plotH * v) / max);
    const bx = padL + i * (barW + gap);
    bars.push(
      `    <rect x="${bx}" y="${(padT + plotH - bh).toFixed(1)}" width="${barW}" height="${bh.toFixed(1)}" fill="#7dcfff" rx="2"><title>${esc(r.agent)}: ${fmtCost(r.costUsd)}${r.costProvenance === "estimated" ? markerFor("estimated") : ""}</title></rect>`,
    );
    labels.push(
      `    <text x="${(bx + barW / 2).toFixed(1)}" y="${h - 14}" text-anchor="middle" class="axis agent-label">${esc(r.agent)}</text>`,
    );
  });
  return `<div class="chart-wrap"><svg viewBox="0 0 ${w.toFixed(0)} ${h}" role="img" aria-label="cost in USD per agent" preserveAspectRatio="xMidYMid meet">
${gridlines.join("\n")}
${bars.join("\n")}
${labels.join("\n")}
  </svg></div>`;
}

// ---------------------------------------------------------------- table

/** Seal verdict cell text (#59): ✓ only for an intact, sealed chain. */
function sealText(s: "ok" | "tampered" | "unsealed" | "open"): string {
  return s === "ok" ? "✓ sealed" : s === "tampered" ? "✗ TAMPERED" : s === "open" ? "open (no seal)" : "unsealed (legacy)";
}

function statusBadge(s: string): string {
  return `<span class="badge st-${esc(s)}">${esc(s)}</span>`;
}

/** Token-scope cell (#142): `partial · parent-only (…)`, reasons in the tooltip; n/a when no claim. */
function scopeCell(r: LoadedRun): string {
  const b = usageScopeBadge(r.usage);
  if (b === undefined) return `<td data-v="" class="na">n/a</td>`;
  return `<td data-v="${esc(b.text)}" class="scope-${b.status}" title="${esc(b.reasons.join("; "))}">${esc(b.text)}</td>`;
}

/** `n/a` cell — the honest rendering of an unknowable number (never `0`). */
const NA_CELL = `<td data-v="" class="num na">n/a</td>`;

/** DERIVED context occupancy, worded so it can't be mistaken for billed tokens. */
function contextCell(r: LoadedRun): string {
  const ctx = r.usage?.context;
  // #141: aggregate (turn-total) usage is cumulative, NOT occupancy. Occupancy
  // renders n/a and the cumulative count sits beside it, labelled; a stored
  // percentage (pre-#141 records) is never shown and data-v stays empty so the
  // column does not sort it among occupancy readings.
  if (ctx?.basis === "turn-total") {
    const cum = ctx.cumulativeTokens ?? ctx.tokens;
    if (cum === undefined) return NA_CELL;
    return (
      `<td data-v="" class="num na ctx-aggregate" title="occupancy unavailable: only usage summed over a turn's model calls was reported">` +
      `ctx n/a <span class="ctx-cum">· cumulative ${fmtInt(cum)} tok</span></td>`
    );
  }
  if (ctx?.available !== true || ctx.tokens === undefined) return NA_CELL;
  const pct = ctx.percentage === undefined ? "" : ` (${ctx.percentage.toFixed(1)}%)`;
  const title =
    ctx.windowSource === "assumed"
      ? " title=\"context window assumed, not reported\""
      : ctx.windowSource === "reported"
        ? " title=\"context window reported by the agent\""
        : "";
  return `<td data-v="${ctx.tokens}" class="num"${title}>ctx ≈ ${fmtInt(ctx.tokens)} tok${esc(pct)}</td>`;
}

function renderComparisonTable(runs: LoadedRun[], multiTrial: boolean): string {
  const showCredits = runs.some((r) => r.credits !== null);
  const showContext = runs.some((r) => r.usage?.context?.available === true || r.usage?.context?.basis === "turn-total");
  const showVerify = runs.some((r) => r.verify !== undefined);
  const showSeal = runs.some((r) => r.seal !== undefined);
  // #142: counter completeness / scope, only when some run's verdict states it.
  const showScope = runs.some((r) => usageScopeBadge(r.usage) !== undefined);
  // Identity column (spec §6.3): when ANY run carries a variant label the
  // comparison groups by variant (matching the live /compare view's default
  // experiment×variant rollup); otherwise the historical by-agent column.
  // Both groupings render through this one table builder.
  const byVariant = runs.some((r) => r.variant !== undefined);
  const groupKey = byVariant ? "variant" : "agent";
  const head = [
    `<th data-k="${groupKey}" data-t="s">${groupKey}</th>`,
    ...(multiTrial ? [`<th data-k="trial" data-t="s">trial</th>`] : []),
    `<th data-k="model" data-t="s">model</th>`,
    `<th data-k="input" data-t="n" class="num">input</th>`,
    `<th data-k="output" data-t="n" class="num">output</th>`,
    `<th data-k="cacheread" data-t="n" class="num">cache read</th>`,
    `<th data-k="cachewrite" data-t="n" class="num">cache write</th>`,
    `<th data-k="reasoning" data-t="n" class="num">reasoning</th>`,
    `<th data-k="cost" data-t="n" class="num">cost USD</th>`,
    ...(showCredits ? [`<th data-k="credits" data-t="n" class="num">credits</th>`] : []),
    ...(showContext ? [`<th data-k="context" data-t="n" class="num">context</th>`] : []),
    `<th data-k="dur" data-t="n" class="num">duration</th>`,
    `<th data-k="exit" data-t="s">exit status</th>`,
    ...(showVerify ? [`<th data-k="verify" data-t="s">verify</th>`] : []),
    ...(showSeal ? [`<th data-k="seal" data-t="s">seal</th>`] : []),
    ...(showScope ? [`<th data-k="usagescope" data-t="s">token scope</th>`] : []),
  ].join("");
  const rows = runs
    .map((r) => {
      // `usage.usd.available === false` is a positive claim that no price is
      // derivable (kiro: credits only) — never print $0.0000 for it.
      const costCell =
        r.usdUnavailable || r.costUsd === undefined
          ? NA_CELL
          : `<td data-v="${r.costUsd}" class="num"${r.costProvenance === "estimated" && r.result.costEstimate ? ` title="${esc(`estimate: ${r.result.costEstimate}`)}"` : ""}>${esc(fmtCost(r.costUsd) + markerFor(r.costProvenance))}</td>`;
      const tokenCell = (v: number): string =>
        r.tokensUnavailable ? NA_CELL : `<td data-v="${v}" class="num">${fmtInt(v)}</td>`;
      const cells = [
        byVariant
          ? `<td data-v="${esc(r.variant ?? "")}" class="agent-cell">${r.variant ? esc(r.variant) : '<span class="muted">—</span>'}</td>`
          : `<td data-v="${esc(r.agent)}" class="agent-cell">${esc(r.agent)}</td>`,
        ...(multiTrial ? [`<td data-v="${esc(r.trialLabel)}">${esc(r.trialLabel)}</td>`] : []),
        `<td data-v="${esc(r.model ?? "")}">${r.model ? esc(r.model) : '<span class="muted">—</span>'}</td>`,
        tokenCell(r.inputTokens),
        tokenCell(r.outputTokens),
        tokenCell(r.cacheReadTokens),
        tokenCell(r.cacheWriteTokens),
        tokenCell(r.reasoningTokens),
        costCell,
        ...(showCredits
          ? [
              r.credits === null
                ? NA_CELL
                : r.agent === "copilot"
                  ? // AIU ("AI credits", $0.01 each) are fractional and a different unit from kiro credits (#23).
                    `<td data-v="${r.credits}" class="num" title="Copilot AI credits (AIU), not kiro credits">${r.credits.toFixed(2)} AIU</td>`
                  : `<td data-v="${r.credits}" class="num">${fmtInt(r.credits)}</td>`,
            ]
          : []),
        ...(showContext ? [contextCell(r)] : []),
        `<td data-v="${esc(fmtDuration(r))}" class="num">${esc(fmtDuration(r))}</td>`,
        `<td data-v="${esc(r.result.exitStatus ?? "unknown")}">${statusBadge(r.result.exitStatus ?? "unknown")}</td>`,
        ...(showVerify
          ? [
              r.verify === undefined
                ? `<td data-v="" class="na">n/a</td>`
                : `<td data-v="${esc(r.verify.status)}" title="${esc(r.verify.command)}">${statusBadge(r.verify.status)}</td>`,
            ]
          : []),
        ...(showSeal
          ? [
              r.seal === undefined
                ? `<td data-v="" class="na">n/a</td>`
                : `<td data-v="${esc(r.seal.status)}" title="${esc(r.seal.detail)}">${esc(sealText(r.seal.status))}</td>`,
            ]
          : []),
        ...(showScope ? [scopeCell(r)] : []),
      ];
      return `      <tr data-agent="${esc(r.agent)}" data-trial="${esc(r.trialLabel)}">${cells.join("")}</tr>`;
    })
    .join("\n");
  return `  <table class="cmp sortable" id="comparison">
    <thead><tr>${head}</tr></thead>
    <tbody>
${rows}
    </tbody>
  </table>`;
}

/**
 * Availability summary (#60): per adapter, how many runs were `unavailable`
 * (CLI/service outage, no task verdict) and the success rate over the runs
 * that DID produce a verdict. An adapter with no verdicts reads n/a.
 */
function renderAvailability(runs: LoadedRun[]): string {
  const byAgent = new Map<string, { runs: number; unavailable: number; success: number }>();
  for (const r of runs) {
    const b = byAgent.get(r.agent) ?? { runs: 0, unavailable: 0, success: 0 };
    b.runs++;
    if (r.result.exitStatus === "unavailable") b.unavailable++;
    else if (r.result.exitStatus === "success") b.success++;
    byAgent.set(r.agent, b);
  }
  const rows = [...byAgent.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([agent, b]) => {
      const verdicts = b.runs - b.unavailable;
      const rate =
        verdicts > 0
          ? `<td data-v="${b.success / verdicts}" class="num">${((b.success / verdicts) * 100).toFixed(1)}%</td>`
          : NA_CELL;
      return `      <tr><td class="agent-cell">${esc(agent)}</td><td class="num">${b.runs}</td><td class="num">${b.unavailable}</td>${rate}</tr>`;
    })
    .join("\n");
  return `  <table class="cmp" id="availability">
    <thead><tr><th>agent</th><th class="num">runs</th><th class="num">unavailable</th><th class="num">success rate (excl. unavailable)</th></tr></thead>
    <tbody>
${rows}
    </tbody>
  </table>`;
}

// ------------------------------------------------------- repeat statistics

const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;

/** Repeat statistics (#30) over VERIFIED runs, grouped like the comparison
 *  table (variant when any run has one, else agent). Empty string when no
 *  run carries a verdict. k=1 groups render pass@1 with n/a for the CI and
 *  k-draw columns — never a degenerate interval. */
function renderRepeatStats(runs: LoadedRun[]): string {
  const scored = runs.filter((r) => r.verify !== undefined);
  if (scored.length === 0) return "";
  const byVariant = runs.some((r) => r.variant !== undefined);
  const groupKey = byVariant ? "variant" : "agent";
  const groups = new Map<string, boolean[]>();
  for (const r of scored) {
    const key = byVariant ? (r.variant ?? "—") : r.agent;
    const list = groups.get(key) ?? [];
    list.push(r.verify!.status === "pass");
    groups.set(key, list);
  }
  const na = `<td data-v="" class="num na">n/a</td>`;
  const rows = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, outcomes]) => {
      const s = repeatStats(outcomes)!;
      const cells = [
        `<td data-v="${esc(key)}" class="agent-cell">${esc(key)}</td>`,
        `<td data-v="${s.k}" class="num">${s.k}</td>`,
        `<td data-v="${s.passes}" class="num">${s.passes}</td>`,
        `<td data-v="${s.passAt1}" class="num">${pct(s.passAt1)}</td>`,
        s.wilsonLo === undefined || s.wilsonHi === undefined
          ? na
          : `<td data-v="${s.wilsonLo}" class="num">${pct(s.wilsonLo)} – ${pct(s.wilsonHi)}</td>`,
        s.passHatK === undefined ? na : `<td data-v="${s.passHatK}" class="num">${pct(s.passHatK)}</td>`,
        s.anyPassAtK === undefined ? na : `<td data-v="${s.anyPassAtK}" class="num">${pct(s.anyPassAtK)}</td>`,
      ];
      return `      <tr>${cells.join("")}</tr>`;
    })
    .join("\n");
  return `  <section>
    <h3>repeat statistics</h3>
    <p class="meta">k = verified runs per ${groupKey}; pass@1 with a Wilson 95% interval; pass^k = all k passed; any-pass@k = at least one passed. Verifier errors count as not passed.</p>
  <table class="cmp sortable" id="repeat-stats">
    <thead><tr><th data-k="${groupKey}" data-t="s">${groupKey}</th><th data-k="k" data-t="n" class="num">k</th><th data-k="passes" data-t="n" class="num">passes</th><th data-k="p1" data-t="n" class="num">pass@1</th><th data-k="ci" data-t="n" class="num">Wilson 95% CI</th><th data-k="phk" data-t="n" class="num">pass^k</th><th data-k="apk" data-t="n" class="num">any-pass@k</th></tr></thead>
    <tbody>
${rows}
    </tbody>
  </table>
  </section>
`;
}

/** Task packs (#91): which pack content produced these numbers, one row per
 *  name@version + hash. Shown only when some run came from `ach trial --pack`.
 *  The manifest path is left out: the pack is named by its identity, not its location. */
function renderPackTable(runs: LoadedRun[]): string {
  if (!runs.some((r) => r.pack !== undefined)) return "";
  const groups = new Map<string, { ref: string; hash: string; state: string; runs: number; tasks: Set<string> }>();
  for (const r of runs) {
    if (r.pack === undefined) continue;
    const p = r.pack;
    const state = !p.locked ? "unlocked" : p.drift !== undefined && p.drift.length > 0 ? `DRIFT (--allow-drift): ${p.drift.join(", ")}` : "locked";
    const key = `${p.name}@${p.version}|${p.hash}|${state}`;
    const g = groups.get(key) ?? { ref: `${p.name}@${p.version}`, hash: p.hash, state, runs: 0, tasks: new Set<string>() };
    g.runs++;
    g.tasks.add(r.trialLabel);
    groups.set(key, g);
  }
  const rows = [...groups.values()]
    .sort((a, b) => a.ref.localeCompare(b.ref) || a.hash.localeCompare(b.hash))
    .map(
      (g) =>
        `      <tr><td data-v="${esc(g.ref)}" class="agent-cell">${esc(g.ref)}</td><td data-v="${esc(g.hash)}"><code>${esc(g.hash)}</code></td><td data-v="${esc(g.state)}">${esc(g.state)}</td><td data-v="${g.tasks.size}" class="num">${g.tasks.size}</td><td data-v="${g.runs}" class="num">${g.runs}</td></tr>`,
    )
    .join("\n");
  return `  <section>
    <h3>task packs</h3>
    <p class="meta">The pack content each run executed: name@version and the content hash recorded on the run (docs/TASK-PACKS.md).</p>
  <table class="cmp sortable" id="task-packs">
    <thead><tr><th data-k="pack" data-t="s">pack</th><th data-k="hash" data-t="s">content hash</th><th data-k="state" data-t="s">lock</th><th data-k="tasks" data-t="n" class="num">tasks</th><th data-k="runs" data-t="n" class="num">runs</th></tr></thead>
    <tbody>
${rows}
    </tbody>
  </table>
  </section>
`;
}

/** Spend by git branch (#47): runs, cost and tokens per branch label. Shown
 *  only when some run carries a branch; runs without one fall in the same
 *  `(no branch)` bucket as `ach stats --by branch`. */
function renderBranchTable(runs: LoadedRun[]): string {
  if (!runs.some((r) => r.branch !== undefined)) return "";
  const groups = new Map<string, { runs: number; cost: number; unpriced: number; estimated: boolean; tokens: number }>();
  for (const r of runs) {
    const key = r.branch ?? NO_BRANCH;
    const g = groups.get(key) ?? { runs: 0, cost: 0, unpriced: 0, estimated: false, tokens: 0 };
    g.runs++;
    if (r.usdUnavailable || r.costUsd === undefined) g.unpriced++;
    else {
      g.cost += r.costUsd;
      if (r.costProvenance === "estimated") g.estimated = true;
    }
    if (!r.tokensUnavailable) g.tokens += r.inputTokens + r.outputTokens;
    groups.set(key, g);
  }
  const rows = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, g]) => {
      const { costUsd, costPartial } = costTotal(g.cost, g.runs, g.unpriced);
      const cost = fmtCost(costUsd ?? undefined) + (g.estimated ? markerFor("estimated") : "") + unpricedNote(g.runs, g.unpriced);
      const cells = [
        `<td data-v="${esc(key)}" class="agent-cell">${esc(key)}</td>`,
        `<td data-v="${g.runs}" class="num">${g.runs}</td>`,
        `<td data-v="${costUsd ?? ""}"${costPartial ? ' data-partial="1"' : ""} class="num">${esc(cost)}</td>`,
        `<td data-v="${g.tokens}" class="num">${fmtInt(g.tokens)}</td>`,
      ];
      return `      <tr>${cells.join("")}</tr>`;
    })
    .join("\n");
  return `  <section>
    <h3>spend by git branch</h3>
    <p class="meta">Branch captured at run start; tokens = input + output. Runs with no recorded branch fall in ${esc(NO_BRANCH)}.</p>
  <table class="cmp sortable" id="branch-spend">
    <thead><tr><th data-k="branch" data-t="s">branch</th><th data-k="runs" data-t="n" class="num">runs</th><th data-k="cost" data-t="n" class="num">cost USD</th><th data-k="tokens" data-t="n" class="num">tokens</th></tr></thead>
    <tbody>
${rows}
    </tbody>
  </table>
  </section>
`;
}

// ---------------------------------------------------------------- league table

/** One league-table column: the leaderboard.json field it shows and how. */
interface LeagueCol {
  field: keyof LeaderboardRow;
  label: string;
  num: boolean;
  text: (v: number) => string;
}

const LEAGUE_COLS: LeagueCol[] = [
  { field: "runs", label: "runs", num: true, text: (v) => String(v) },
  { field: "successRate", label: "success rate", num: true, text: (v) => pct(v) },
  { field: "avgCostUsd", label: "mean cost", num: true, text: (v) => fmtCost(v) },
  { field: "medianCostUsd", label: "median cost", num: true, text: (v) => fmtCost(v) },
  { field: "avgTotalTokens", label: "mean tokens", num: true, text: (v) => fmtInt(Math.round(v)) },
  { field: "medianTotalTokens", label: "median tokens", num: true, text: (v) => fmtInt(Math.round(v)) },
  { field: "avgDurationMs", label: "mean wall", num: true, text: (v) => fmtOffset(Math.round(v), 0).replace(/^0ms$/, "0s") },
  { field: "medianDurationMs", label: "median wall", num: true, text: (v) => fmtOffset(Math.round(v), 0).replace(/^0ms$/, "0s") },
  { field: "passRate", label: "pass rate", num: true, text: (v) => pct(v) },
];

/**
 * League table (#90): one row per experiment x variant, the same rows as
 * leaderboard.json (every cell's data-v is the raw JSON value, `data-f` names
 * the field) and the same rollup as /api/compare. Sortable client-side.
 */
function renderLeagueTable(doc: LeaderboardDoc | undefined): string {
  if (doc === undefined || doc.rows.length === 0) return "";
  const showPass = doc.rows.some((r) => r.passRate !== null);
  const cols = LEAGUE_COLS.filter((c) => showPass || c.field !== "passRate");
  const head = [
    `<th data-k="experiment" data-t="s">experiment</th>`,
    `<th data-k="variant" data-t="s">variant</th>`,
    `<th data-k="agent" data-t="s">agent</th>`,
    ...cols.map((c) => `<th data-k="${c.field}" data-t="n" class="num">${esc(c.label)}</th>`),
    `<th data-k="members" data-t="s">runs aggregated</th>`,
  ].join("");
  const rows = doc.rows
    .map((r) => {
      const cells = [
        `<td data-f="experiment" data-v="${esc(r.experiment)}" class="agent-cell">${esc(r.experiment)}</td>`,
        r.variant === null
          ? `<td data-f="variant" data-v="" class="na">n/a</td>`
          : `<td data-f="variant" data-v="${esc(r.variant)}">${esc(r.variant)}</td>`,
        `<td data-f="agent" data-v="${esc(r.agent)}">${esc(r.agent)}</td>`,
        ...cols.map((c) => {
          const v = r[c.field] as number | null;
          if (v === null) {
            const note = c.field === "avgCostUsd" || c.field === "medianCostUsd" ? ` title="${r.unpricedRuns} unpriced run(s)"` : "";
            return `<td data-f="${c.field}" data-v="" class="num na"${note}>n/a</td>`;
          }
          const est = r.estimatedRuns && (c.field === "avgCostUsd" || c.field === "medianCostUsd");
          return `<td data-f="${c.field}" data-v="${v}" class="num"${est ? ` title="${r.estimatedRuns} run(s) with an estimated cost"` : ""}>${esc(c.text(v) + (est ? markerFor("estimated") : ""))}</td>`;
        }),
        `<td data-f="members" data-v="${esc(r.members.map((m) => m.runId).join(" "))}" class="members">${r.members
          .map(
            (m) =>
              `<span class="member" data-run="${esc(m.runId)}" data-seal="${m.seal ?? ""}"><code>${esc(m.runId)}</code> ${
                m.seal === null ? '<span class="muted">no record</span>' : esc(sealText(m.seal))
              }</span>`,
          )
          .join("")}</td>`,
      ];
      return `      <tr data-experiment="${esc(r.experiment)}" data-variant="${esc(r.variant ?? "")}">${cells.join("")}</tr>`;
    })
    .join("\n");
  return `  <section>
    <h3>league table</h3>
    <p class="meta">One row per experiment &times; variant over ${doc.runs} run${doc.runs === 1 ? "" : "s"}, the same rollup as <code>/api/compare</code>: success rate = successes / runs with a verdict; cost n/a when any run in the row is unpriced; tokens = input + output; wall = end minus start. The same rows are in <code>leaderboard.json</code> (schema ${esc(doc.schema)} v${doc.schemaVersion}).</p>
  <table class="cmp sortable" id="league">
    <thead><tr>${head}</tr></thead>
    <tbody>
${rows}
    </tbody>
  </table>
  </section>
`;
}

// ---------------------------------------------------------------- sections

function renderAgentSection(r: LoadedRun): string {
  const events = r.result.events as unknown[];
  const warnings = (Array.isArray(r.result.warnings) ? r.result.warnings : [])
    .filter((w) => typeof w === "string" && w !== "")
    .map((w) => `      <li>${esc(w)}</li>`)
    .join("\n");
  const warnBlock =
    warnings === ""
      ? ""
      : `    <h4>warnings</h4>\n    <ul class="warnings">\n${warnings}\n    </ul>`;
  const meta = [
    `session <code>${esc(r.result.sessionId ?? "?")}</code>`,
    r.model ? `model <code>${esc(r.model)}</code>` : null,
    // #140: observed vs requested, labelled; #142: counter scope.
    modelProvenanceText(r.usage?.model) !== undefined ? `model provenance ${esc(modelProvenanceText(r.usage?.model)!)}` : null,
    usageScopeBadge(r.usage) !== undefined ? `tokens ${esc(usageScopeBadge(r.usage)!.text)}` : null,
    r.wallSecs !== null ? `wall ${r.wallSecs}s` : null,
    r.hasStderr ? "stderr captured" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return `  <details class="agent-sec" data-agent="${esc(r.agent)}" data-trial="${esc(r.trialLabel)}">
    <summary>${esc(r.agent)} <span class="muted">· ${esc(r.trialLabel)}</span> ${statusBadge(r.result.exitStatus ?? "unknown")}</summary>
    <div class="sec-meta">${meta}</div>
${renderTimeline(r)}
${renderFinalMessage(events)}
${warnBlock}
  </details>`;
}

// ---------------------------------------------------------------- page

const CSS = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; padding: 32px 24px 48px; background: #16161e; color: #c0caf5;
  font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1080px; margin: 0 auto; }
h1 { margin: 0 0 4px; font-size: 26px; color: #e6e6ef; letter-spacing: -0.02em; }
h3 { margin: 0 0 12px; font-size: 14px; color: #9aa5ce; text-transform: uppercase; letter-spacing: 0.08em; }
h4 { margin: 18px 0 6px; font-size: 12px; color: #9aa5ce; text-transform: uppercase; letter-spacing: 0.08em; }
.meta { color: #9aa5ce; margin: 0 0 28px; font-size: 13px; }
.meta .sep { margin: 0 8px; color: #565f89; }
.chips { display: flex; flex-wrap: wrap; gap: 8px; margin: 14px 0 0; }
.chip { background: #1f2335; border: 1px solid #2f334d; border-radius: 999px;
  padding: 3px 12px; font-size: 12px; color: #a9b1d6; }
.chip b { color: #e6e6ef; font-weight: 600; }
section { margin: 26px 0; }
table { border-collapse: collapse; width: 100%; font-size: 13px; }
th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid #2f334d; }
th { color: #9aa5ce; font-weight: 600; font-size: 12px; text-transform: uppercase;
  letter-spacing: 0.05em; white-space: nowrap; }
th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; }
tbody tr:hover { background: #1c1e2e; }
.sortable th { cursor: pointer; user-select: none; }
.sortable th:hover { color: #e6e6ef; }
th.sorted-asc::after { content: " ↑"; color: #7dcfff; }
th.sorted-desc::after { content: " ↓"; color: #7dcfff; }
.na { color: #565f89; font-style: italic; }
.muted { color: #565f89; }
.agent-cell { font-weight: 600; color: #e6e6ef; }
.badge { display: inline-block; border-radius: 6px; padding: 1px 8px; font-size: 11px;
  font-weight: 600; letter-spacing: 0.03em; vertical-align: middle; }
.st-success, .st-pass { background: #1f2b23; color: #9ece6a; border: 1px solid #2d4a33; }
.st-fail { background: #2d1f23; color: #f7768e; border: 1px solid #4a2d33; }
.st-error { background: #2d1f23; color: #f7768e; border: 1px solid #4a2d33; }
.st-timeout, .st-aborted, .st-cancelled, .st-budget_exceeded, .st-turn_limit {
  background: #2d281f; color: #e0af68; border: 1px solid #4a3f2d; }
.st-unavailable { background: #1f2330; color: #7aa2f7; border: 1px solid #2f3a5a; }
.charts { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; }
@media (max-width: 800px) { .charts { grid-template-columns: 1fr; } }
.chart-card { background: #1a1a26; border: 1px solid #2f334d; border-radius: 10px; padding: 16px; }
.chart-wrap { overflow-x: auto; }
.chart-wrap svg { display: block; width: 100%; min-width: 320px; height: auto; }
.chart-empty { color: #565f89; font-style: italic; padding: 24px 8px; text-align: center; }
.grid { stroke: #2f334d; stroke-width: 1; }
.axis { fill: #9aa5ce; font-size: 10px; font-family: ui-monospace, "SF Mono", Menlo, monospace; }
.agent-label { fill: #c0caf5; font-size: 11px; }
.legend { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 8px; font-size: 12px; color: #a9b1d6; }
.legend-key { display: inline-flex; align-items: center; gap: 5px; }
.swatch { width: 10px; height: 10px; border-radius: 2px; display: inline-block; }
details.agent-sec { background: #1a1a26; border: 1px solid #2f334d; border-radius: 10px;
  padding: 12px 16px; margin: 10px 0; }
details.agent-sec summary { cursor: pointer; font-weight: 600; color: #e6e6ef;
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.sec-meta { color: #9aa5ce; font-size: 12px; margin: 8px 0 2px; }
.sec-meta code { background: #1f2335; padding: 1px 6px; border-radius: 4px; font-size: 11px; }
.timeline { font-size: 12px; margin-top: 8px; }
.timeline td, .timeline th { padding: 4px 8px; }
.timeline .t { color: #565f89; font-variant-numeric: tabular-nums; white-space: nowrap; width: 1%; }
.timeline .ty { color: #7dcfff; white-space: nowrap; width: 1%; }
pre.msg { background: #10101a; border: 1px solid #2f334d; border-radius: 8px; padding: 12px;
  overflow-x: auto; white-space: pre-wrap; word-break: break-word;
  font: 12px/1.55 ui-monospace, "SF Mono", Menlo, Consolas, monospace; color: #a9b1d6; }
button.show-more { background: #1f2335; color: #7dcfff; border: 1px solid #2f334d;
  border-radius: 6px; padding: 2px 10px; font-size: 11px; cursor: pointer; margin-top: 6px; }
button.show-more:hover { background: #2f334d; }
.members .member { display: inline-block; margin: 0 10px 2px 0; white-space: nowrap; font-size: 12px; }
.members code { background: #1f2335; padding: 1px 6px; border-radius: 4px; font-size: 11px; }
.warnings { color: #e0af68; font-size: 12px; padding-left: 20px; }
footer { margin-top: 40px; color: #565f89; font-size: 12px; border-top: 1px solid #2f334d; padding-top: 14px; }
`;

const JS = `
(function () {
  "use strict";
  var STATE = {};
  function rank(cell, v, asc) {
    if (v === null || v === "") return 2;
    return asc && cell && cell.getAttribute("data-partial") ? 1 : 0;
  }
  document.querySelectorAll("table.sortable").forEach(function (table) {
    var tbody = table.querySelector("tbody");
    if (!tbody) return;
    table.querySelectorAll("thead th").forEach(function (th, col) {
      th.addEventListener("click", function () {
        var asc = STATE[table.id] === col + ":a" ? false : true;
        STATE[table.id] = col + ":" + (asc ? "a" : "d");
        table.querySelectorAll("th").forEach(function (o) { o.classList.remove("sorted-asc", "sorted-desc"); });
        th.classList.add(asc ? "sorted-asc" : "sorted-desc");
        var rows = Array.prototype.slice.call(tbody.querySelectorAll("tr"));
        rows.sort(function (ra, rb) {
          var va = ra.children[col] ? ra.children[col].getAttribute("data-v") : "";
          var vb = rb.children[col] ? rb.children[col].getAttribute("data-v") : "";
          // n/a stays last both ways, and a partial sum never ranks as the cheapest.
          var ka = rank(ra.children[col], va, asc), kb = rank(rb.children[col], vb, asc);
          if (ka !== kb) return ka - kb;
          var na = va !== null && va !== "" && !isNaN(parseFloat(va)) && isFinite(Number(va));
          var cmp;
          if (na && vb !== null && vb !== "" && !isNaN(parseFloat(vb)) && isFinite(Number(vb))) {
            cmp = parseFloat(va) - parseFloat(vb);
          } else {
            cmp = String(va === null ? "" : va).localeCompare(String(vb === null ? "" : vb));
          }
          return asc ? cmp : -cmp;
        });
        rows.forEach(function (r) { tbody.appendChild(r); });
      });
    });
  });
  document.querySelectorAll("button.show-more").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var span = btn.closest("pre").querySelector("." + btn.getAttribute("data-target"));
      if (!span) return;
      span.hidden = !span.hidden;
      btn.textContent = span.hidden
        ? btn.getAttribute("data-label-more")
        : btn.getAttribute("data-label-less");
    });
  });
})();
`;

export interface RenderOptions {
  version: string;
  /** Footer generation time (wall clock). Optional since #90: `ach report` passes dataAsOf instead, so output is byte-stable. */
  generatedAt?: Date;
  /** #90: the newest run time in the set, printed as "data as of" in the footer. */
  dataAsOf?: Date;
  /** #46: the privacy mode the model was sanitized with; stamped in the page when set and not `off`. */
  privacy?: PrivacyMode;
}

/** Render the complete self-contained HTML document for a loaded trial set. */
function renderScoreHistory(runs: LoadedRun[]): string {
  const scored = runs.filter((r) => r.verify || r.regrades?.length);
  if (!scored.length) return "";
  const rows = scored.flatMap((r) => [
    ...(r.verify ? [{ label: "original", verdict: r.verify }] : []),
    ...(r.regrades ?? []).map((verdict, i) => ({ label: `regrade ${i + 1}`, verdict })),
  ].map(({ label, verdict: v }) => {
    const at = v.at === undefined ? "n/a" : new Date(v.at).toISOString();
    return `<tr><td>${esc(r.agent)} / ${esc(r.result.runId ?? r.trialLabel)}</td><td>${label}</td><td>${statusBadge(v.status)}</td><td>${esc(v.command)}</td><td>${esc(at)}</td><td>${v.exitCode ?? "n/a"}</td></tr>`;
  })).join("\n");
  return `<section><h3>score history</h3><p class="muted">Original verification and all saved regrades. Repeat statistics use original verdicts only.</p><table><thead><tr><th>run</th><th>score</th><th>verdict</th><th>verifier</th><th>time</th><th>exit</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

export function renderReport(trialSet: TrialSet, opts: RenderOptions): string {
  const { runs, labels } = trialSet;
  const multiTrial = labels.length > 1;
  const task = runs.find((r) => r.task)?.task ?? null;
  const tsChips = labels
    .map((l) => `<span class="chip">${esc(labelToTimestamp(l) ?? l)}</span>`)
    .join("");
  const agents = [...new Set(runs.map((r) => r.agent))];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agentic-coding-harness report · ${esc(labels.join(", "))}</title>
${privacyMeta(opts.privacy)}<style>${CSS}</style>
</head>
<body>
<main>
  <header>
    <h1>Agent trial report</h1>
    <p class="meta">${multiTrial ? `${labels.length} trials` : `trial ${esc(labels[0] ?? "")}`}<span class="sep">·</span>${agents.length} agent${agents.length === 1 ? "" : "s"}<span class="sep">·</span>task: ${task ? esc(clip(task, 120)) : "same-prompt comparison (task not captured)"}</p>
    <div class="chips">${tsChips}</div>
${privacyStamp(opts.privacy)}  </header>
${renderLeagueTable(trialSet.leaderboard)}  <section>
    <h3>comparison</h3>
${renderComparisonTable(runs, multiTrial)}
    <p class="muted legend">${esc(PROVENANCE_LEGEND)}</p>
  </section>
  <section>
    <h3>availability</h3>
${renderAvailability(runs)}
  </section>
${renderScoreHistory(runs)}${renderRepeatStats(runs)}${renderPackTable(runs)}${renderBranchTable(runs)}${renderCharts(runs)}
  <section>
    <h3>per-agent detail</h3>
${runs.map(renderAgentSection).join("\n")}
  </section>
  <footer>generated by agentic-coding-harness ${esc(opts.version)}${opts.generatedAt !== undefined ? ` · ${esc(opts.generatedAt.toISOString())}` : ""}${opts.dataAsOf !== undefined ? ` · data as of ${esc(opts.dataAsOf.toISOString())}` : ""}</footer>
</main>
<script>${JS}</script>
</body>
</html>
`;
}

/** #46: a machine-readable stamp in <head> (empty when privacy is off or unset, so the page is unchanged). */
function privacyMeta(mode: PrivacyMode | undefined): string {
  return mode === undefined || mode === "off" ? "" : `<meta name="ach-privacy" content="${esc(mode)}">\n`;
}

/** #46: the visible stamp under the header (empty when privacy is off or unset). */
function privacyStamp(mode: PrivacyMode | undefined): string {
  return mode === undefined || mode === "off" ? "" : `    <p class="meta privacy" data-privacy="${esc(mode)}">${esc(describePrivacy(mode))}</p>\n`;
}

/**
 * Trial dir names are `YYYYMMDD-HHMMSS` wall-clock stamps (examples/trial-all.sh
 * uses `date +%Y%m%d-%H%M%S`, the creating machine's local time); render the
 * digits as written. No zone is known, so none is claimed, and the output does
 * not depend on the zone of the process rendering it.
 */
function labelToTimestamp(label: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(label);
  if (!m) return null;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d || t.getUTCHours() !== h || t.getUTCMinutes() !== mi || t.getUTCSeconds() !== se) return null;
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
}

/** Package version for the footer. */
export async function readVersion(): Promise<string> {
  return VERSION;
}

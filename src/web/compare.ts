// Compare rollup math for /api/compare (spec §6.1): group run records by
// experiment × variant (or workflow × agent) and compute per-group means —
// runs, avg total tokens, avg cost, avg duration, success rate. Pure
// functions only: no server, no fs, no rounding. Field mapping follows THIS
// tree's RunRecord (totals/endedAt/status), not the spec's older names.
import { runVerdict, type RunRecord } from "../core/registry.ts";
import { repeatStats, type RepeatStats } from "../core/repeat-stats.ts";
import { branchLabel, NO_BRANCH, NO_PR } from "../cli/stats-dims.ts";

export const COMPARE_GROUP_KEYS = ["experiment", "variant", "workflow", "agent", "branch", "pr"] as const;

/** Alternate spellings accepted for a group key (#47: the issue names `git.branch`). */
export const COMPARE_GROUP_ALIASES: Readonly<Record<string, CompareGroupKey>> = { "git.branch": "branch" };

/** True when `k` is a canonical group key or a known alias. */
export function isCompareGroupKey(k: string): boolean {
  return (COMPARE_GROUP_KEYS as readonly string[]).includes(k) || k in COMPARE_GROUP_ALIASES;
}

export type CompareGroupKey = (typeof COMPARE_GROUP_KEYS)[number];

const DEFAULT_GROUP_BY: CompareGroupKey[] = ["experiment", "variant"];

export interface CompareRow {
  [key: string]: string | number | null | RepeatStats | undefined;
  runs: number;
  avgTotalTokens: number;
  avgCostUsd: number | null;
  /** Runs lacking a trustworthy USD value. */
  unpricedRuns?: number;
  /** Runs whose cost is only an estimate; present only when > 0. */
  estimatedRuns?: number;
  avgDurationMs: number;
  /** successes / runs with a verdict (success, error, aborted); the same rule
   *  as the `ach web` header and `ach stats`. Unavailable (#60), interrupted,
   *  running and status-less runs are out of the denominator; null when no
   *  run in the group has a verdict. */
  successRate: number | null;
  /** Runs whose exitStatus was `unavailable`; present only when > 0. */
  unavailable?: number;
  /** Runs with no verdict (interrupted, still running, status-less); present only when > 0. */
  noVerdict?: number;
  /** Share of VERIFIED runs whose checker passed (#29). Present only when at
   *  least one record in the group carries a `verify` verdict (else n/a). */
  passRate?: number;
  /** Repeat statistics over the group's verified runs (#30); k=1 omits CI. */
  repeats?: RepeatStats;
}

/** Filter to the allowed keys; an empty (or all-unknown) list means the
 *  default grouping. The route validates and 400s before calling this, so
 *  here unknown keys are dropped rather than thrown — tolerant, like every
 *  other read path in the registry. */
export function resolveCompareGroupBy(groupBy: string[]): CompareGroupKey[] {
  const keys: CompareGroupKey[] = [];
  for (const raw of groupBy) {
    const k = COMPARE_GROUP_ALIASES[raw] ?? raw;
    if ((COMPARE_GROUP_KEYS as readonly string[]).includes(k) && !keys.includes(k as CompareGroupKey)) {
      keys.push(k as CompareGroupKey);
    }
  }
  return keys.length > 0 ? keys : DEFAULT_GROUP_BY;
}

/** Group-key value for one record: `experiment` falls back to `agent` so
 *  unlabeled local runs still group (spec §6.1); other keys pass through,
 *  possibly undefined. */
function groupValue(rec: RunRecord, key: CompareGroupKey): string | undefined {
  if (key === "experiment") return rec.experiment ?? rec.agent;
  // Same labels as `ach stats --by branch` (#47): name, `(detached <sha>)`, `(no branch)`.
  if (key === "branch") return branchLabel(rec) ?? NO_BRANCH;
  // Same labels as `ach stats --by pr` (#48): the number, or `none`.
  if (key === "pr") return rec.pr ? String(rec.pr) : NO_PR;
  return rec[key];
}

/** A run's cost, or null when it has no trustworthy price. `costUnpriced` marks
 *  a desk record whose costUsd 0 is only a placeholder. */
export function pricedCost(rec: RunRecord): number | null {
  const value = rec.totals?.costUsd;
  if (rec.metering === "none" || rec.usage?.usd.available === false || rec.totals?.costUnpriced === true) return null;
  return value === undefined || !Number.isFinite(value) ? null : value;
}

/** Aggregate records into one CompareRow per distinct group-key tuple.
 *  Undefined group values OMIT the column (JSON drops it); rows sort by
 *  group-key values ascending with undefined last, then runs descending. */
export function computeCompareRows(records: RunRecord[], groupBy: string[], now: number = Date.now()): CompareRow[] {
  return computeCompareGroups(records, groupBy, now).map((g) => g.row);
}

/** One compare group: its rollup row plus the records it folds (#90: the
 *  league table reuses this so its rows ARE the /api/compare rows). */
export interface CompareGroup {
  row: CompareRow;
  records: RunRecord[];
}

/** computeCompareRows with group membership kept: same grouping, same math,
 *  same row order; `records` keep their input order. */
export function computeCompareGroups(records: RunRecord[], groupBy: string[], now: number = Date.now()): CompareGroup[] {
  const keys = resolveCompareGroupBy(groupBy);
  const groups = new Map<string, { values: (string | undefined)[]; records: RunRecord[] }>();
  for (const rec of records) {
    const values = keys.map((k) => groupValue(rec, k));
    const id = JSON.stringify(values);
    let group = groups.get(id);
    if (group === undefined) {
      group = { values, records: [] };
      groups.set(id, group);
    }
    group.records.push(rec);
  }

  const rows: CompareGroup[] = [];
  for (const group of groups.values()) {
    const runs = group.records.length;
    let totalTokens = 0;
    let costUsd = 0;
    let unpricedRuns = 0;
    let estimatedRuns = 0;
    let durationMs = 0;
    let successes = 0;
    // CLI/service outages (#60) carry no task verdict: counted, but kept
    // out of the success-rate denominator.
    let unavailable = 0;
    // Interrupted, still-running and status-less runs have no verdict either:
    // counted in `runs`, never in the denominator.
    let noVerdict = 0;
    let verdicts = 0;
    // Outcome axis (#29/#30): only records with a run-time verify verdict are
    // scored; a verifier error counts as not-passed. Later regrades are a
    // separate history and never rewrite the run-time verdict.
    const outcomes: boolean[] = [];
    for (const rec of group.records) {
      if (rec.verify !== undefined) outcomes.push(rec.verify.status === "pass");
      totalTokens += (rec.totals?.inputTokens ?? 0) + (rec.totals?.outputTokens ?? 0);
      const value = pricedCost(rec);
      if (value === null) unpricedRuns++;
      else {
        costUsd += value;
        if (rec.totals?.costEstimate !== undefined) estimatedRuns++;
      }
      const end = rec.endedAt ?? rec.updatedAt ?? rec.startedAt;
      durationMs += Math.max(0, end - rec.startedAt);
      const v = runVerdict(rec, now);
      if (v === "unavailable") unavailable++;
      else if (v === "none") noVerdict++;
      else {
        verdicts++;
        if (v === "success") successes++;
      }
    }
    const row: CompareRow = {
      agent: group.records[0]!.agent, // display convenience: first record's agent
      runs,
      avgTotalTokens: totalTokens / runs,
      avgCostUsd: unpricedRuns ? null : costUsd / runs,
      ...(unpricedRuns ? { unpricedRuns } : {}),
      ...(estimatedRuns ? { estimatedRuns } : {}),
      avgDurationMs: durationMs / runs,
      // A group with no verdicts (all unavailable, interrupted or running):
      // null (rendered n/a), never a fabricated 0%.
      successRate: verdicts > 0 ? successes / verdicts : null,
      ...(unavailable > 0 ? { unavailable } : {}),
      ...(noVerdict > 0 ? { noVerdict } : {}),
    };
    const stats = repeatStats(outcomes);
    if (stats !== undefined) {
      row.passRate = stats.passAt1;
      row.repeats = stats;
    }
    keys.forEach((key, i) => {
      const value = group.values[i];
      if (value !== undefined) row[key] = value;
    });
    rows.push({ row, records: group.records });
  }

  rows.sort(({ row: a }, { row: b }) => {
    for (const key of keys) {
      const av = a[key];
      const bv = b[key];
      if (av === bv) continue;
      if (av === undefined || av === null) return 1; // undefined sorts last
      if (bv === undefined || bv === null) return -1;
      return av < bv ? -1 : 1;
    }
    return b.runs - a.runs;
  });
  return rows;
}

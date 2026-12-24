// Trials: outcome verification (#29), repeat groups (#57), and the
// per-repeat-group rollup `ach stats` prints (#57 → #30).
//
// `ach run` stays a thin shell over these helpers. The driver itself is not
// touched: the verifier runs AFTER driver.run() has settled (its final
// registry write is synchronous and forced), and the verdict + labels are
// patched onto the run's registry file here. A run without --verify /
// --repeat / --experiment / --variant never reaches annotateRunRecord, so
// its record is byte-identical to before.
import { costTotal, unpricedNote } from "../core/cost-total.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { Driver } from "../core/driver.ts";
import { patchRunRecord, registryDir, type PackRunInfo, type RepeatMembership, type RunRecord } from "../core/registry.ts";
import { HermeticSyncError, runHermetic, type HermeticSyncErrorInfo, type RunHermeticOptions } from "../core/hermetic.ts";
import { finishIsolation, prepareIsolation, type IsolateOptions, type IsolatedWorkspace } from "../core/isolate.ts";
import { repeatStats, type RepeatStats } from "../core/repeat-stats.ts";
import { HarnessError, type RunResult, type RunSpec } from "../core/types.ts";
import { withRunTrace } from "../core/trace-context.ts";
import { runVerifier, type VerifyResult } from "../core/verify.ts";
import type { Finding } from "../core/masking.ts";
import { computeOutcome, runJudge, type JudgeResult, type JudgeRunOptions, type OutcomeOptions, type RunOutcomeScore } from "../core/judge.ts";

export interface VerifyRequest {
  command: string;
  timeoutMs: number;
  cwd: string;
  /** Checker env (default process.env); `ach trial --matrix` adds ACH_* cell vars. */
  env?: NodeJS.ProcessEnv;
}

/**
 * #50: grade the settled run with an LLM judge (src/core/judge.ts) after
 * --verify, and record `judge` + `outcome` on its RunRecord. Everything a
 * judge call needs except the target, which runOnce supplies.
 */
export interface JudgeRequest extends Omit<JudgeRunOptions, "stateDir" | "target" | "verify">, Omit<OutcomeOptions, "now"> {
  /** `--mask preview`: called with the findings; no judge is launched for that run. */
  onPreview?: (findings: Finding[]) => void;
}

export interface RunLabels {
  experiment?: string;
  variant?: string;
  /** `ach trial --matrix` cell identity (#56): agent:task:model:trialN. */
  cellId?: string;
  /** #91: `ach trial --pack` provenance (name, version, content hash). */
  pack?: PackRunInfo;
}

/** Merge `patch` into the run's registry file, reading the RAW JSON (not the
 *  schema-parsed view, which would inject defaults like source:"local").
 *  Returns false when the record does not exist or cannot be rewritten. */
export function annotateRunRecord(stateDir: string, runId: string, patch: Partial<RunRecord>): boolean {
  return patchRunRecord(stateDir, runId, patch);
}

/** Read one registry record as raw JSON (see annotateRunRecord). */
export function readRawRunRecord(stateDir: string, runId: string): RunRecord | null {
  // Run ids are uuids; refuse anything that could walk out of runs/.
  if (runId === "" || runId.includes("/") || runId.includes("\\") || runId.startsWith(".")) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(registryDir(stateDir), `${runId}.json`), "utf8")) as RunRecord;
  } catch {
    return null;
  }
}

export interface TrialOutcome {
  index: number;
  result?: RunResult;
  verify?: VerifyResult;
  /** #50: the LLM-judge verdict and the blended outcome score (with --judge). */
  judge?: JudgeResult;
  outcome?: RunOutcomeScore;
  /** driver.run() threw (launch failure etc.) — the child still counts as attempted. */
  error?: string;
  /** HarnessError code of the throw (e.g. UNAVAILABLE → exit 20 under the ladder). */
  errorCode?: string;
  /** #113: hermetic sync-back failure detail (code, message, keptDir, source) when the run itself settled. */
  syncError?: HermeticSyncErrorInfo;
  repeat?: RepeatMembership;
  /** Registry annotation failed (record missing/unwritable) — surfaced as a warning. */
  annotateFailed?: boolean;
}

/** A child "passed the gate" when the agent succeeded and, if a checker ran,
 *  the checker passed. This is what the CLI exit code reflects. */
export function outcomeOk(o: TrialOutcome): boolean {
  if (o.result?.exitStatus !== "success") return false;
  return !gateFails(o);
}

/**
 * Whether the run's graders failed it (#29 checker, #50 judge). A checker
 * that did not pass ALWAYS fails the gate, whatever the judge or blended
 * score says (owner ruling on #50), and so does a judge that errored. Only
 * then does the outcome's `--threshold` verdict decide.
 */
export function gateFails(o: Pick<TrialOutcome, "verify" | "judge" | "outcome">): boolean {
  if (o.verify !== undefined && o.verify.status !== "pass") return true;
  if (o.judge !== undefined && o.judge.status !== "scored") return true;
  return o.outcome?.pass === false;
}

export interface RunOnceOptions {
  driver: Pick<Driver, "run">;
  agent: string;
  spec: RunSpec;
  stateDir: string;
  verify?: VerifyRequest;
  /** #50: LLM-judge the run after the checker (`ach run --judge`). */
  judge?: JudgeRequest;
  labels?: RunLabels;
  repeat?: RepeatMembership;
  /**
   * #106: run in a hermetic temp copy of spec.cwd (src/core/hermetic.ts),
   * synced back BEFORE the verifier runs, so the checker sees the edits.
   */
  hermetic?: Omit<RunHermeticOptions, "stateDir">;
  /**
   * #75: run in a fresh git worktree + branch of spec.cwd (src/core/isolate.ts).
   * Nothing syncs back; --verify runs inside the worktree, before --cleanup.
   */
  isolate?: Omit<IsolateOptions, "stateDir">;
}

/**
 * #292: a driver whose runs abort cleanly on SIGTERM/SIGINT/SIGHUP. Agent CLIs
 * now run in their own process group, so the terminal's signal no longer
 * reaches them; ach has to end them itself. One handler per wrapper: the first
 * signal aborts every in-flight run (the adapter kills the whole agent tree and
 * the record is finalized as aborted; a run still launching is aborted as soon
 * as the driver can) and no new run starts after it. Each run
 * gets a runId up front (kept if the caller set one) so it can be aborted.
 *
 * - reraise false (single `ach run`): the aborted run settles normally, so ach
 *   still prints its RunResult and exits.
 * - reraise true (--repeat): once every in-flight run has settled, the signal
 *   is raised again with the default action, so ach dies the way it did before
 *   and an interrupted repeat child is never annotated into its group.
 *
 * After the first signal the handlers are gone, so a second one kills ach.
 */
export function abortOnSignal(
  driver: Pick<Driver, "run" | "abort">,
  opts: { reraise?: boolean; signals?: readonly NodeJS.Signals[] } = {},
): Pick<Driver, "run"> {
  const signals = opts.signals ?? (["SIGTERM", "SIGINT", "SIGHUP"] as const);
  const inFlight = new Set<string>();
  let caught: NodeJS.Signals | undefined;
  const handlers = new Map<NodeJS.Signals, () => void>();
  const uninstall = (): void => {
    for (const [sig, h] of handlers) process.removeListener(sig, h);
    handlers.clear();
  };
  const install = (): void => {
    if (handlers.size > 0 || caught !== undefined) return;
    for (const sig of signals) {
      const h = (): void => {
        caught = sig;
        uninstall();
        // A run still inside launch (the driver registers it for abort only
        // once launch returns) is not abortable yet: retry until it is, or
        // until it settles on its own.
        for (const id of inFlight) {
          if (driver.abort(id)) continue;
          const retry = setInterval(() => {
            if (!inFlight.has(id) || driver.abort(id)) clearInterval(retry);
          }, 100);
        }
      };
      handlers.set(sig, h);
      process.on(sig, h);
    }
  };
  return {
    run: async (agent, spec) => {
      if (caught !== undefined) throw new Error(`ach: ${caught} received; not starting another run`);
      const runId = typeof spec.runId === "string" && spec.runId !== "" ? spec.runId : randomUUID();
      inFlight.add(runId);
      install();
      try {
        return await driver.run(agent, { ...spec, runId });
      } finally {
        inFlight.delete(runId);
        if (inFlight.size === 0) uninstall();
        if (caught !== undefined && opts.reraise === true && inFlight.size === 0) process.kill(process.pid, caught);
      }
    },
  };
}

/** Verify + annotate one settled run. Throws only if driver.run (or the
 *  hermetic preparation / sync-back) throws. */
export async function runOnce(opts: RunOnceOptions): Promise<TrialOutcome> {
  let result: RunResult;
  let iso: IsolatedWorkspace | undefined;
  let spec = opts.spec;
  // #326: hand the experiment/variant labels to the driver so the run's first
  // registry record carries them (a live run is filterable by experiment).
  // The post-run annotate below still writes them, as before.
  if (opts.labels?.experiment !== undefined && spec.experiment === undefined) spec = { ...spec, experiment: opts.labels.experiment };
  if (opts.labels?.variant !== undefined && spec.variant === undefined) spec = { ...spec, variant: opts.labels.variant };
  if (opts.isolate !== undefined) {
    const runId = typeof spec.runId === "string" && spec.runId !== "" ? spec.runId : randomUUID();
    iso = prepareIsolation(runId, spec.cwd ?? process.cwd(), { ...opts.isolate, stateDir: opts.stateDir });
    spec = { ...spec, runId, cwd: iso.agentCwd };
  }
  try {
    result =
      opts.hermetic !== undefined
        ? await runHermetic(opts.driver, opts.agent, spec, { ...opts.hermetic, stateDir: opts.stateDir })
        : await opts.driver.run(opts.agent, spec);
  } catch (err) {
    if (iso !== undefined) finishIsolation(iso);
    // #113: sync-back failed but the run itself settled. Keep what it
    // produced: grade --verify against the KEPT temp copy (the original
    // workspace never received the edits), label the record, and hand the
    // partial outcome to the caller on the error so `--json` can still emit it.
    if (err instanceof HermeticSyncError && err.result !== undefined) {
      const partial: TrialOutcome = { index: opts.repeat?.index ?? 0, result: err.result };
      if (opts.repeat !== undefined) partial.repeat = opts.repeat;
      if (opts.verify !== undefined) {
        partial.verify = await runVerifier({
          command: opts.verify.command,
          cwd: err.keptDir,
          // #73: the checker is a child of the run's span too.
          env: withRunTrace(opts.verify.env ?? process.env, err.result.trace),
          timeoutMs: opts.verify.timeoutMs,
        });
      }
      const patch: Partial<RunRecord> = {
        ...(opts.labels?.experiment !== undefined ? { experiment: opts.labels.experiment } : {}),
        ...(opts.labels?.variant !== undefined ? { variant: opts.labels.variant } : {}),
        ...(opts.labels?.cellId !== undefined ? { cellId: opts.labels.cellId } : {}),
        ...(opts.labels?.pack !== undefined ? { pack: opts.labels.pack } : {}),
        ...(opts.repeat !== undefined ? { repeat: opts.repeat } : {}),
        ...(partial.verify !== undefined ? { verify: partial.verify } : {}),
      };
      if (Object.keys(patch).length > 0 && !annotateRunRecord(opts.stateDir, err.result.runId, patch)) {
        partial.annotateFailed = true;
      }
      err.partial = partial;
    }
    throw err;
  }
  const outcome: TrialOutcome = { index: opts.repeat?.index ?? 0, result };
  if (opts.repeat !== undefined) outcome.repeat = opts.repeat;
  if (opts.verify !== undefined) {
    outcome.verify = await runVerifier({
      command: opts.verify.command,
      cwd: iso !== undefined ? iso.agentCwd : opts.verify.cwd,
      env: withRunTrace(iso !== undefined ? { ...(opts.verify.env ?? process.env), ACH_WORKSPACE: iso.agentCwd } : (opts.verify.env ?? process.env), result.trace),
      timeoutMs: opts.verify.timeoutMs,
    });
  }
  const worktree = iso !== undefined ? finishIsolation(iso) : undefined;
  if (worktree !== undefined) outcome.result = { ...result, worktree };
  const patch: Partial<RunRecord> = {
    ...(worktree !== undefined ? { worktree } : {}),
    ...(opts.labels?.experiment !== undefined ? { experiment: opts.labels.experiment } : {}),
    ...(opts.labels?.variant !== undefined ? { variant: opts.labels.variant } : {}),
    ...(opts.labels?.cellId !== undefined ? { cellId: opts.labels.cellId } : {}),
    ...(opts.labels?.pack !== undefined ? { pack: opts.labels.pack } : {}),
    ...(opts.repeat !== undefined ? { repeat: opts.repeat } : {}),
    ...(outcome.verify !== undefined ? { verify: outcome.verify } : {}),
  };
  if (Object.keys(patch).length > 0 && !annotateRunRecord(opts.stateDir, result.runId, patch)) {
    outcome.annotateFailed = true;
  }
  if (opts.judge !== undefined) await judgeSettledRun(opts.stateDir, result.runId, outcome, opts.judge);
  return outcome;
}

/**
 * #50: judge a settled run (its registry record and transcript are final),
 * then patch `judge` and `outcome` onto its record. The run's own status,
 * exitStatus and verify are never touched.
 */
export async function judgeSettledRun(stateDir: string, runId: string, outcome: TrialOutcome, req: JudgeRequest): Promise<void> {
  const target = readRawRunRecord(stateDir, runId);
  if (target === null) {
    outcome.annotateFailed = true;
    return;
  }
  const { onPreview, threshold, weight, ...judgeOpts } = req;
  const r = await runJudge({ ...judgeOpts, stateDir, target, ...(outcome.verify !== undefined ? { verify: outcome.verify } : {}) });
  if (r.kind === "preview") {
    onPreview?.(r.maskFindings);
    return;
  }
  outcome.judge = r.judge;
  outcome.outcome = computeOutcome(r.judge, outcome.verify, { ...(threshold !== undefined ? { threshold } : {}), ...(weight !== undefined ? { weight } : {}) });
  if (!annotateRunRecord(stateDir, runId, { judge: outcome.judge, outcome: outcome.outcome })) outcome.annotateFailed = true;
}

export interface RepeatOptions extends Omit<RunOnceOptions, "repeat"> {
  count: number;
  parallel?: number;
  /** Called as each child settles (for streaming summaries). */
  onSettled?: (o: TrialOutcome) => void;
  /** Group id override (tests); a fresh uuid otherwise. */
  group?: string;
}

export interface RepeatGroupResult {
  group: string;
  count: number;
  outcomes: TrialOutcome[];
}

/** Run `count` fresh sessions of the same spec, at most `parallel` at a time
 *  (default 1: sequential). A child that fails or throws never stops the
 *  rest; outcomes come back ordered by index. */
export async function runRepeatGroup(opts: RepeatOptions): Promise<RepeatGroupResult> {
  const group = opts.group ?? randomUUID();
  const width = Math.max(1, Math.min(opts.parallel ?? 1, opts.count));
  const outcomes: TrialOutcome[] = new Array(opts.count);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < opts.count) {
      const index = next++;
      const repeat: RepeatMembership = { group, index, count: opts.count };
      let outcome: TrialOutcome;
      try {
        // A fresh spec object per child: no runId is shared, so the driver
        // mints a new id and the adapter launches a brand-new session.
        const { runId: _drop, ...spec } = opts.spec;
        void _drop;
        outcome = await runOnce({ ...opts, spec: spec as RunSpec, repeat });
      } catch (err) {
        outcome = {
          // #113: a hermetic sync failure still carries the settled run + verdict.
          ...(err instanceof HermeticSyncError && err.partial !== undefined ? err.partial : {}),
          index,
          repeat,
          error: err instanceof Error ? err.message : String(err),
          ...(err instanceof HarnessError ? { errorCode: err.code } : {}),
        };
      }
      outcomes[index] = outcome;
      opts.onSettled?.(outcome);
    }
  };
  await Promise.all(Array.from({ length: width }, () => worker()));
  return { group, count: opts.count, outcomes };
}

/** Repeat statistics over a group's VERIFIED outcomes (undefined when no
 *  child ran a checker). Verifier errors count as not-passed. */
export function outcomeStats(outcomes: readonly TrialOutcome[]): RepeatStats | undefined {
  return repeatStats(outcomes.filter((o) => o.verify !== undefined).map((o) => o.verify!.status === "pass"));
}

// ------------------------------------------------------ stats rollup (#57)

export interface RepeatGroupRollup {
  group: string;
  agent: string;
  experiment?: string;
  variant?: string;
  /** Declared group size (--repeat N). */
  count: number;
  /** Records found on disk for the group (≤ count when interrupted). */
  runs: number;
  succeeded: number;
  /** Sum of the runs that have a cost; undefined when none has one. */
  totalCostUsd?: number;
  /** True when only some runs have a cost: totalCostUsd is then a lower bound. */
  costPartial?: true;
  /** Runs with no cost; present only when > 0. */
  unpricedRuns?: number;
  /** undefined when any run has no cost: a mean of some runs is not the group's mean. */
  meanCostUsd?: number;
  /** Members whose cost is only an estimate; present only when > 0. */
  estimatedRuns?: number;
  /** Present when at least one member carries a run-time verify verdict. */
  verified?: number;
  passed?: number;
  stats?: RepeatStats;
  startedAt: number;
}

/** Group registry records by `repeat.group`; newest group first. */
export function repeatGroupRollup(records: readonly RunRecord[]): RepeatGroupRollup[] {
  const groups = new Map<string, RunRecord[]>();
  for (const rec of records) {
    const g = rec.repeat?.group;
    if (g === undefined) continue;
    const list = groups.get(g) ?? [];
    list.push(rec);
    groups.set(g, list);
  }
  const out: RepeatGroupRollup[] = [];
  for (const [group, recs] of groups) {
    const first = recs[0]!;
    const priced = recs.filter((r) => r.usage?.usd.available !== false && r.totals?.costUnpriced !== true);
    const unpricedRuns = recs.length - priced.length;
    const total = costTotal(priced.reduce((s, r) => s + (r.totals?.costUsd ?? 0), 0), recs.length, unpricedRuns);
    const estimatedRuns = priced.filter((r) => r.totals?.costEstimate !== undefined).length;
    const verified = recs.filter((r) => r.verify !== undefined);
    const stats = repeatStats(verified.map((r) => r.verify!.status === "pass"));
    out.push({
      group,
      agent: first.agent,
      ...(first.experiment !== undefined ? { experiment: first.experiment } : {}),
      ...(first.variant !== undefined ? { variant: first.variant } : {}),
      count: Math.max(...recs.map((r) => r.repeat!.count)),
      runs: recs.length,
      succeeded: recs.filter((r) => r.exitStatus === "success").length,
      ...(total.costUsd !== null ? { totalCostUsd: total.costUsd } : {}),
      ...(total.costPartial ? { costPartial: true as const } : {}),
      ...(unpricedRuns > 0 ? { unpricedRuns } : {}),
      ...(total.costUsd !== null && unpricedRuns === 0 ? { meanCostUsd: total.costUsd / recs.length } : {}),
      ...(estimatedRuns > 0 ? { estimatedRuns } : {}),
      ...(stats !== undefined ? { verified: stats.k, passed: stats.passes, stats } : {}),
      startedAt: Math.min(...recs.map((r) => r.startedAt)),
    });
  }
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

/** One text line per group for `ach stats`. */
export function formatRepeatGroupLine(g: RepeatGroupRollup, fmtUsd: (n: number) => string): string {
  const parts = [
    `repeat    ${g.group.slice(0, 8)}`,
    `agent=${g.agent}`,
    ...(g.experiment !== undefined ? [`experiment=${g.experiment}`] : []),
    ...(g.variant !== undefined ? [`variant=${g.variant}`] : []),
    `runs=${g.runs}/${g.count}`,
    `succeeded=${g.succeeded}`,
    ...(g.stats !== undefined ? [`pass=${g.passed}/${g.verified}`, formatStatsInline(g.stats)] : []),
    `cost=${g.totalCostUsd === undefined ? "n/a" : fmtUsd(g.totalCostUsd)}${g.estimatedRuns ? "≈" : ""}${unpricedNote(g.runs, g.unpricedRuns ?? 0)}`,
    `mean=${g.meanCostUsd === undefined ? "n/a" : `${fmtUsd(g.meanCostUsd)}${g.estimatedRuns ? "≈" : ""}`}`,
  ];
  return parts.join(" ");
}

const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;

/** `pass@1=66.7% [20.8%–93.9%] pass^3=0.0% any-pass@3=100.0%` (k ≥ 2) or `pass@1=100.0% (k=1, no CI)`. */
export function formatStatsInline(s: RepeatStats): string {
  if (s.wilsonLo === undefined || s.wilsonHi === undefined) return `pass@1=${pct(s.passAt1)} (k=1, no CI)`;
  return (
    `pass@1=${pct(s.passAt1)} [${pct(s.wilsonLo)}–${pct(s.wilsonHi)}]` +
    ` pass^${s.k}=${pct(s.passHatK ?? 0)} any-pass@${s.k}=${pct(s.anyPassAtK ?? 0)}`
  );
}

/** `pass (exit 0, 1.2s)` — the verify line of a run summary. */
export function formatVerifyLine(v: VerifyResult): string {
  const secs = `${(v.durationMs / 1000).toFixed(1)}s`;
  const detail = v.timedOut
    ? `timed out after ${secs}`
    : v.exitCode !== null
      ? `exit ${v.exitCode}, ${secs}`
      : `${v.error ?? (v.signal ? `signal ${v.signal}` : "did not run")}, ${secs}`;
  return `verify     ${v.status} (${detail})`;
}

// Run registry + token records + budget for one desk host (#204). Owner: metering seat.
//
// One HostMeter per desk/lane host. It writes:
//   - the run's registry record  <stateDir>/runs/<runId>.json  (src/core/registry.ts),
//   - one canonical token record per usage sample under
//     <stateDir>/raw/<agent>/<session>.jsonl (the layout `ach stats` already reads), and
//   - budget alerts into RunRecord.alerts via the existing createRunAlerts engine.
//
// Repeated messageId: opencode re-reports a message's growing totals. We keep the
// LAST sample per messageId in memory and append only the DELTA (new - old, clamped at
// 0 per field) to the raw file. Stats sums raw lines, so the sum of deltas equals the
// latest total: idempotent for stats without any special casing. The in-memory map
// resets if the host process restarts; a restarted host's messages get new ids, so
// no double count arises in practice.
import fs from "node:fs";
import path from "node:path";
import { createRunAlerts, describeAlert, type RunAlerts } from "../core/budget-alerts.ts";
import { parseNotifyConfig, sendNotification } from "../core/notify.ts";
import { createPricer, joinEstimates, priceDetail, type Pricer } from "../core/pricing.ts";
import { patchRunRecord, readRunRecord, writeRunRecord, type RunAlert, type RunRecord } from "../core/registry.ts";
import { sanitizeSession } from "../core/store.ts";
import type { CanonicalTokenRecord } from "../core/types.ts";
import type { HostSpec, HostState } from "./types.ts";

export interface UsageSample {
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Thinking tokens when the engine reports them (opencode keeps them OUT of outputTokens). Informational: recorded, never priced or added to output. */
  reasoningTokens?: number;
  /** Engine-reported cost; null/0 from an unpriced provider -> computed by the ach pricer when the model is known. */
  costUsd: number | null;
  /** Engine message id; a repeated id replaces (not adds to) the earlier sample. */
  messageId?: string;
  at: number;
  /**
   * True when the engine's own child run already wrote token records for this usage
   * (driver engine: each turn is a core-driver run). The meter still counts it toward
   * totals and budget but writes no raw line, so `ach stats` never counts it twice.
   */
  recorded?: boolean;
  /** Why costUsd is only an estimate, when the turn's own run says so. */
  costEstimate?: string;
}

export interface HostMeter {
  /** Writes the RunRecord (status running, desk info, parentRunId, cwd, agent, sessionId). */
  begin(o: { sessionId?: string; pid: number }): void;
  usage(s: UsageSample): void;
  /** updatedAt heartbeat + lastEvent preview. */
  heartbeat(state: HostState, lastEvent?: string): void;
  /** Budget check: true when spec.budgetUsd is set and the run's cost crossed it (an alert is recorded once). */
  overBudget(): boolean;
  finish(status: "success" | "error" | "aborted"): void;
  /** costUsd is null when any message that used tokens could not be priced (unknown is never a partial sum). tokenRecordFailures counts raw token lines that could not be written (present only when > 0). */
  totals(): { costUsd: number | null; inputTokens: number; outputTokens: number; tokenRecordFailures?: number };
}

/** Optional injection points (tests); production passes nothing. */
export interface HostMeterOptions {
  now?: () => number;
  pricer?: Pricer;
  onWarning?: (w: string) => void;
}

/** Minimum gap between RunRecord totals patches (finish always patches). */
export const TOTALS_THROTTLE_MS = 2000;
/** Max chars of the lastEvent preview. */
export const LAST_EVENT_MAX = 200;

interface MessageState {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /** Engine-reported cost when > 0, else null. */
  reported: number | null;
  /** Pricer cost when the engine reported none and the model is known, else null. */
  computed: number | null;
  /** Why the effective cost is only an estimate. */
  estimate?: string;
}

const d = (next: number, prev: number): number => Math.max(0, next - prev);

export function createHostMeter(spec: HostSpec, opts: HostMeterOptions = {}): HostMeter {
  const now = opts.now ?? Date.now;
  const warn = opts.onWarning ?? (() => {});
  let pricer: Pricer | null = opts.pricer ?? null;
  const getPricer = (): Pricer => (pricer ??= createPricer());

  const stateDir = spec.stateDir;
  const runId = spec.runId;
  const desk = { stack: spec.stack, name: spec.name, kind: spec.kind } as const;

  let sessionId: string | undefined;
  let begun = false;
  let anon = 0;
  const messages = new Map<string, MessageState>();
  let lastModel: string | undefined;
  let lastTotalsWrite = Number.NEGATIVE_INFINITY;
  let dirty = false;
  let budgetCrossed = false;
  let notified = false;
  let tokenRecordFailures = 0;

  const runAlerts: RunAlerts | null =
    spec.budgetUsd !== undefined && spec.budgetUsd > 0
      ? createRunAlerts({ runId, stateDir, usd: spec.budgetUsd, alerts: [1], onWarning: warn, now })
      : null;

  const priceTokens = (model: string | undefined, t: Pick<MessageState, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">, requestPromptTokens: number | undefined): { costUsd: number; estimate?: string } | null => {
    if (!model || model === "unknown") return null;
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = t;
    const rec: CanonicalTokenRecord = { model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, ...(requestPromptTokens !== undefined ? { requestPromptTokens } : {}) };
    const p = getPricer();
    const c = priceDetail(p, rec, { computedOnly: true });
    for (const w of p.drainWarnings()) warn(w);
    return Number.isFinite(c.costUsd) ? c : null;
  };

  const effective = (m: MessageState): number | null => m.reported ?? m.computed;

  const sums = () => {
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let cost = 0;
    let anyCost = false;
    let anyUnpriced = false;
    let anyReported = false;
    let anyComputed = false;
    let costEstimate: string | undefined;
    for (const m of messages.values()) {
      inputTokens += m.inputTokens;
      outputTokens += m.outputTokens;
      cacheReadTokens += m.cacheReadTokens;
      cacheWriteTokens += m.cacheWriteTokens;
      const e = effective(m);
      if (e !== null) {
        cost += e;
        anyCost = true;
        if (m.reported !== null) anyReported = true;
        else anyComputed = true;
        if (m.estimate !== undefined) costEstimate = joinEstimates(costEstimate, m.estimate);
      } else if (m.inputTokens + m.outputTokens + m.cacheReadTokens + m.cacheWriteTokens > 0) {
        anyUnpriced = true;
      }
    }
    // Unknown is not zero: one unpriced message with tokens makes the whole total unknown (null),
    // never a partial sum. knownCostUsd is that partial sum, used only for the budget check (a lower bound).
    return {
      inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
      costUsd: anyCost && !anyUnpriced ? cost : null,
      knownCostUsd: anyCost ? cost : null,
      anyUnpriced,
      anyReported, anyComputed,
      ...(costEstimate !== undefined ? { costEstimate } : {}),
    };
  };

  const totals = () => {
    const s = sums();
    return {
      costUsd: s.costUsd,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      ...(tokenRecordFailures > 0 ? { tokenRecordFailures } : {}),
    };
  };

  const writeTotals = (): void => {
    const s = sums();
    const patch: Partial<RunRecord> = {
      totals: {
        inputTokens: s.inputTokens,
        outputTokens: s.outputTokens,
        cacheReadTokens: s.cacheReadTokens,
        cacheWriteTokens: s.cacheWriteTokens,
        // RunRecord.totals.costUsd is a required number; null (nothing priceable) is written as 0
        // exactly like a driver run with no priced usage. totals() still returns null.
        costUsd: s.costUsd ?? 0,
        // costUsd 0 here means "unknown" whenever costUnpriced is set, including a mixed run (readers print null).
        ...(s.costUsd === null && s.inputTokens + s.outputTokens + s.cacheReadTokens + s.cacheWriteTokens > 0 ? { costUnpriced: true } : {}),
        ...(s.anyReported !== s.anyComputed ? { costSource: s.anyReported ? ("reported" as const) : ("computed" as const) } : {}),
        ...(s.costUsd !== null && s.costEstimate !== undefined ? { costEstimate: s.costEstimate } : {}),
      },
      updatedAt: now(),
    };
    patchRunRecord(stateDir, runId, patch);
    lastTotalsWrite = now();
    dirty = false;
  };

  const maybeWriteTotals = (): void => {
    if (!dirty) return;
    if (now() - lastTotalsWrite >= TOTALS_THROTTLE_MS) writeTotals();
  };

  const rawFile = (): string => path.join(stateDir, "raw", spec.agent, `${sanitizeSession(sessionId ?? runId)}.jsonl`);

  const checkBudget = (): void => {
    if (spec.budgetUsd === undefined || spec.budgetUsd <= 0) return;
    const { knownCostUsd: cost, costEstimate } = sums();
    if (cost === null) return;
    if (cost >= spec.budgetUsd) budgetCrossed = true;
    if (runAlerts === null) return;
    const fired = runAlerts.observe("usd", cost, costEstimate);
    if (fired.length === 0) return;
    const rows: RunAlert[] = fired.map((a) => ({ ...a }));
    const cur = readRunRecord(stateDir, runId);
    patchRunRecord(stateDir, runId, {
      alerts: [...(cur?.alerts ?? []), ...rows],
      lastEvent: `budget.alert ${describeAlert(fired[0]!)}`.slice(0, LAST_EVENT_MAX),
    });
    if (!notified) {
      notified = true;
      try {
        if (parseNotifyConfig(process.env).events.has("budget")) {
          sendNotification(`ach desk ${spec.name}`, `budget alert: ${describeAlert(fired[0]!)}`);
        }
      } catch {
        // best effort
      }
    }
  };

  const markTokenRecordFailures = (): void => {
    if (!begun) return;
    try {
      const cur = readRunRecord(stateDir, runId);
      patchRunRecord(stateDir, runId, { metadata: { ...(cur?.metadata ?? {}), tokenRecordFailures }, updatedAt: now() });
    } catch {
      // the run record may be unwritable too; the warning and totals() count remain
    }
  };

  return {
    begin(o) {
      if (begun) {
        // The host calls begin twice: once before engine.start ({pid}) and once
        // when the session exists ({sessionId, pid}). The second call only fills
        // in the session; it never resets startedAt or totals.
        if (o.sessionId !== undefined && o.sessionId !== sessionId) {
          sessionId = o.sessionId;
          patchRunRecord(stateDir, runId, { sessionId: o.sessionId, pid: o.pid, updatedAt: now() });
        }
        return;
      }
      sessionId = o.sessionId;
      begun = true;
      const t = now();
      const rec: RunRecord = {
        runId,
        agent: spec.agent,
        ...(o.sessionId !== undefined ? { sessionId: o.sessionId } : {}),
        pid: o.pid,
        cwd: spec.cwd,
        ...(spec.parentRunId !== undefined ? { parentRunId: spec.parentRunId } : {}),
        desk: { ...desk },
        startedAt: t,
        updatedAt: t,
        status: "running",
        source: "local",
        producer: "ach-desk-host",
        totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
        ...(spec.model !== undefined ? { metadata: { model: spec.model, hostState: "starting" } } : { metadata: { hostState: "starting" } }),
      };
      writeRunRecord(stateDir, rec);
      lastTotalsWrite = t;
    },

    usage(s) {
      const model = s.model ?? spec.model;
      if (model !== undefined) lastModel = model;
      const key = s.messageId ?? `anon-${anon++}`;
      const prev = messages.get(key);
      const sampleReported = typeof s.costUsd === "number" && Number.isFinite(s.costUsd) && s.costUsd > 0 ? s.costUsd : null;
      // Once a message has a reported cost it stays engine-priced: a later sample without one keeps the
      // earlier figure, so its token delta is never handed to the stats pricer on top of that figure.
      const reported = sampleReported ?? prev?.reported ?? null;
      // An engine message is one model request; a driver turn (recorded) is a whole run's total.
      const requestPromptTokens = s.recorded !== true && s.messageId !== undefined ? s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens : undefined;
      const computed = reported === null ? priceTokens(model, s, requestPromptTokens) : null;
      const estimate = reported === null ? computed?.estimate : sampleReported !== null ? s.costEstimate : prev?.estimate;
      const next: MessageState = {
        inputTokens: s.inputTokens,
        outputTokens: s.outputTokens,
        cacheReadTokens: s.cacheReadTokens,
        cacheWriteTokens: s.cacheWriteTokens,
        reasoningTokens: s.reasoningTokens ?? 0,
        reported,
        computed: computed?.costUsd ?? null,
        ...(estimate !== undefined ? { estimate } : {}),
      };
      const delta = {
        inputTokens: d(next.inputTokens, prev?.inputTokens ?? 0),
        outputTokens: d(next.outputTokens, prev?.outputTokens ?? 0),
        cacheReadTokens: d(next.cacheReadTokens, prev?.cacheReadTokens ?? 0),
        cacheWriteTokens: d(next.cacheWriteTokens, prev?.cacheWriteTokens ?? 0),
      };
      const deltaReasoning = d(next.reasoningTokens, prev?.reasoningTokens ?? 0);
      messages.set(key, next);
      // A message that turns engine-priced late: its earlier lines carried no costUsd, so stats already
      // priced their tokens (prev.computed). This line carries the difference, negative when the engine's
      // figure is below that estimate, so the message sums to exactly the reported cost.
      const deltaReported =
        reported === null ? null : prev !== undefined && prev.reported === null ? reported - (prev.computed ?? 0) : d(reported, prev?.reported ?? 0);
      const empty = delta.inputTokens + delta.outputTokens + delta.cacheReadTokens + delta.cacheWriteTokens + deltaReasoning === 0 && !deltaReported;
      if (!empty && s.recorded !== true) {
        // Stats priced this message's earlier lines by the shorter prompt they had. When the prompt has since
        // passed the price limit, it needs those tokens to add the difference. Lines with an engine cost carry
        // them too, for `--cost-mode calculate` and the cost check. Models with one price need nothing.
        const prior =
          requestPromptTokens !== undefined && model !== undefined && prev !== undefined &&
          prev.inputTokens + prev.outputTokens + prev.cacheReadTokens + prev.cacheWriteTokens > 0 &&
          getPricer().stepLimit?.(model) !== undefined
            ? { inputTokens: prev.inputTokens, outputTokens: prev.outputTokens, cacheReadTokens: prev.cacheReadTokens, cacheWriteTokens: prev.cacheWriteTokens }
            : undefined;
        const line = {
          ts: s.at,
          agent: spec.agent,
          sessionId: sessionId ?? runId,
          ...(model !== undefined ? { model } : {}),
          ...delta,
          ...(requestPromptTokens !== undefined ? { requestPromptTokens } : {}),
          reasoningTokens: deltaReasoning,
          // An engine-REPORTED message always carries costUsd, its reported delta, even when that is 0:
          // the reported figure already covers every token of the message, and a line without costUsd
          // would be priced again by stats (auto cost mode). Unreported messages carry none, so stats
          // prices them itself and desk usage needs no special casing.
          ...(deltaReported !== null ? { costUsd: deltaReported } : {}),
          extra: { source: "desk-host", runId, desk, ...(s.messageId !== undefined ? { messageId: s.messageId } : {}), ...(prior !== undefined ? { priorRequestTokens: prior } : {}) },
        };
        try {
          const f = rawFile();
          fs.mkdirSync(path.dirname(f), { recursive: true });
          fs.appendFileSync(f, JSON.stringify(line) + "\n");
        } catch (err) {
          // A desk host must keep running, so this never throws. The loss is made visible instead:
          // a warning, a count in totals(), and metadata.tokenRecordFailures on the run record
          // (stats built from raw token lines undercount by that many lines).
          tokenRecordFailures++;
          warn(`desk metering: could not append token record (${err instanceof Error ? err.message : String(err)})`);
          markTokenRecordFailures();
        }
      }
      dirty = true;
      checkBudget();
      maybeWriteTotals();
    },

    heartbeat(state, lastEvent) {
      const cur = readRunRecord(stateDir, runId);
      const patch: Partial<RunRecord> = {
        updatedAt: now(),
        metadata: { ...(cur?.metadata ?? {}), hostState: state, ...(lastModel !== undefined ? { model: lastModel } : {}) },
        ...(lastEvent !== undefined ? { lastEvent: lastEvent.slice(0, LAST_EVENT_MAX) } : {}),
      };
      patchRunRecord(stateDir, runId, patch);
      maybeWriteTotals();
    },

    overBudget() {
      return budgetCrossed;
    },

    finish(status) {
      if (!begun) return;
      writeTotals();
      const cur = readRunRecord(stateDir, runId);
      patchRunRecord(stateDir, runId, {
        status,
        exitStatus: status,
        endedAt: now(),
        updatedAt: now(),
        metadata: { ...(cur?.metadata ?? {}), hostState: "stopping" },
      });
    },

    totals,
  };
}

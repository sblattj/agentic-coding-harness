// Run registry: one JSON file per run under <stateDir>/runs/.
//
// The driver records run lifecycle here so `ach dash` can show live + recent
// runs. Writes are atomic (tmp+rename, sync — called on hot event paths);
// reads are tolerant: a corrupt or partial file is skipped, never thrown.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { findArchivedRaw } from "./warehouse-index.ts";
import {
  EffortProvenanceSchema,
  HermeticRunInfoSchema,
  WorktreeRunInfoSchema,
  KiroEffectiveSchema,
  UsageAvailabilitySchema,
  type EffortProvenance,
  RunProfileInfoSchema,
  type RunProfileInfo,
  type HermeticRunInfo,
  type WorktreeRunInfo,
  type KiroEffective,
  type UsageAvailability,
} from "./types.ts";
import { VerifyResultSchema, type VerifyResult } from "./verify.ts";
import { JudgeResultSchema, RunOutcomeScoreSchema, type JudgeResult, type RunOutcomeScore } from "./judge-result.ts";
import { PROVENANCE_CLASSES, type ProvenanceMap } from "./provenance.ts";
import type { RunSeal } from "./hash-chain.ts";
import { RunTraceContextSchema, type RunTraceContext } from "./trace-context.ts";

/**
 * #91: the versioned task pack a run came from (`ach trial --pack name@version`).
 * `hash` is the content hash of the pack as it ran (never the locked hash);
 * `drift` lists the task ids whose content differed from the lockfile when the
 * run went ahead under `--allow-drift`.
 */
export const PackRunInfoSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  hash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  /** The task's own content hash (sha256:...). */
  taskHash: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
  /** `path` (an explicit manifest path) or `registry` (a packs dir entry). */
  resolvedFrom: z.enum(["path", "registry"]),
  /** Absolute path of the ach-pack.json that was resolved. */
  manifestPath: z.string().min(1),
  /** True when an ach-pack.lock.json pinned the content. */
  locked: z.boolean(),
  drift: z.array(z.string()).optional(),
});
export type PackRunInfo = z.infer<typeof PackRunInfoSchema>;

// Fields marked LOCAL-PROCESS-ONLY are optional so an external producer's
// record (source:"external") validates without inventing a local pid, cwd, or
// transcript path; the driver always fills them for local runs.
export interface RunRecord {
  runId: string; // driver-generated uuid
  agent: string; // 'claude' | 'kiro' | ...
  sessionId?: string; // set once the adapter reports it
  pid?: number; // harness CLI process pid (LOCAL-PROCESS-ONLY)
  cwd?: string;
  branch?: string; // git branch of cwd at run start (#47); absent when detached or not a repo
  commit?: string; // short HEAD sha at run start (#47); the only marker of a detached HEAD
  pr?: number; // PR number this run belongs to (#48; the issue's `git.pr`); absent = unlinked
  prSource?: "flag" | "env" | "branch" | "gh"; // how `pr` was resolved (#48)
  promptPreview?: string; // first 120 chars of prompt
  startedAt: number; // ms epoch
  updatedAt?: number; // ms epoch — heartbeat
  status?: "running" | "interrupted" | "success" | "error" | "aborted" | "unavailable"; // 'unavailable': CLI/service outage, no task verdict (#60); 'interrupted' is derived (effectiveStatus), never written to disk
  exitStatus?: string; // final RunResult.exitStatus
  totals?: {
    // running aggregates, updated per usage event
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costUsd: number;
    /** Which cost path fed costUsd (issue #28); absent when both or neither did. */
    costSource?: "reported" | "computed";
    /** Why costUsd is only an estimate (a run total over a two-step model's price limit); absent = it is not one. */
    costEstimate?: string;
    /** Desk host meter: tokens were seen but no cost could be priced (unknown model), so costUsd 0 means unknown, not free. */
    costUnpriced?: boolean;
    credits?: number;
    /** Latest DERIVED context-window occupancy (not billed tokens). */
    contextTokens?: number;
    /** Per-field provenance (issue #33): reported | computed | estimated; a lane with no entry is n/a. */
    provenance?: ProvenanceMap;
    /**
     * Per-model cost split (#67), present only when the run used 2+ models,
     * ordered by cost desc (unpriced last). costUsd null = unpriced model.
     */
    byModel?: Array<{ model: string; costUsd: number | null; tokens: number; estimated?: true }>;
  };
  lastEvent?: string; // one-line preview of the latest event
  lastEventAt?: number; // ms epoch of the latest agent event (#74 idle alerts); unlike updatedAt, a keepalive write never moves it
  rawTranscript?: string; // absolute path to <stateDir>/raw/<agent>-<session>.jsonl (LOCAL-PROCESS-ONLY)
  /** Dashboard mirror of RunResult.kiro (kiro runs only). */
  kiro?: Pick<KiroEffective, "transport" | "modelAck" | "nativeSessionId" | "cliVersion">;
  /** Dashboard mirror of RunResult.usage. */
  usage?: UsageAvailability;
  /** #54: requested vs applied reasoning effort; present on every run that passed `--effort`. */
  effort?: EffortProvenance;
  // --- public run-record contract (0.9.0): provenance + labeling ---
  experiment?: string; // compare-view grouping label
  variant?: string; // compare-view variant within an experiment
  workflow?: string; // e.g. "implement" | "review" | "plan"
  source?: "local" | "external" | "imported"; // external/imported records carry no local pid to probe; imported = `ach import` (#25)
  producer?: string; // e.g. "acme-feed/bridge@1"
  endedAt?: number; // ms epoch — explicit wall-clock end for external runs
  metadata?: Record<string, unknown>; // free-form provenance (request_id, region, ...)
  /** Additive audit trail: one entry per aggregate `ach audit --fix` rewrote. */
  corrections?: RunCorrection[];
  /** Threshold crossings fired during the run (#20), oldest first; dash banner + web. */
  alerts?: RunAlert[];
  // --- custom agents (#37/#38); absent on built-in adapter runs ---
  metering?: "tap" | "none"; // "none": no usage source — tokens/cost are n/a, not 0
  command?: string[]; // resolved argv, prompt redacted as <prompt:N chars>
  // --- outcome scoring + repeat trials (0.11.0, #29/#57/#89) ---
  /** Post-run checker verdict (`ach run --verify`); absent when no checker ran. */
  verify?: VerifyResult;
  /** `ach run --repeat N` membership: shared group id, 0-based index, group size. */
  repeat?: RepeatMembership;
  /** Later `ach regrade` verdicts, oldest first; `verify` is never rewritten. */
  regrades?: VerifyResult[];
  /** #50: LLM-judge rubric verdict (`ach judge` / `ach run --judge`); absent when no judge ran. */
  judge?: JudgeResult;
  /** #50: the blended outcome score (judge, plus `verify` when both exist) and its threshold verdict. */
  outcome?: RunOutcomeScore;
  /** `ach trial --matrix` cell (#56): deterministic agent:task:model:trialN. */
  cellId?: string;
  /** Latency metrics (#32) derived at finalize from the run's events (deriveLatency). */
  latency?: RunLatency;
  /** Terminal seal of the raw transcript's hash chain (#59); `ach verify-run` anchor. */
  seal?: RunSeal;
  // --- ancestor instruction files + hermetic runs (#106) ---
  /** Instruction files the agent would load from ANCESTOR dirs of `cwd`; absent when none. */
  ancestorInstructions?: string[];
  /** Set by `--hermetic`: the run executed in a temp copy, synced back to `cwd`. */
  hermetic?: HermeticRunInfo;
  /** Set by `--isolate` (#75): the run executed in its own git worktree + branch. */
  worktree?: WorktreeRunInfo;
  // --- desks and lanes (#204) ---
  /** Lanes and per-turn child runs: runId of the run that launched this one (a desk, or a desk's own run). */
  parentRunId?: string;
  /** Set on every desk/lane run (and the driver engine's per-turn child runs). */
  desk?: RunDeskInfo;
  /** #77: the agent profile (`ach run --profile`) and the full option set the run used. */
  profile?: RunProfileInfo;
  /** #72: the content-capture tier applied at record time (src/core/capture.ts); absent on records written before #72. */
  captureMode?: "off" | "metadata" | "full";
  /** #72: where that tier came from: `agent:<name>`, `flag`, `env:ACH_CAPTURE_MODE`, `config`, `spec` or `default`. */
  captureSource?: string;
  /** #73: W3C trace context (trace id, this run's span id, upstream parent span id). */
  trace?: RunTraceContext;
  /** #91: the task pack (name, version, content hash) the run executed. */
  pack?: PackRunInfo;
}

/** Desk membership of a run (#204). */
export interface RunDeskInfo {
  stack: string;
  name: string;
  kind: "desk" | "lane" | "turn";
}

/** Shape of src/core/latency.ts LatencyMetrics; null = not measurable from the log. */
export type RunLatency = z.infer<typeof RunLatencySchema>;

export interface RepeatMembership {
  group: string;
  index: number;
  count: number;
}

/** One fired budget alert / near-limit warning (mirror of a budget.alert event). */
export interface RunAlert {
  at: number; // ms epoch
  family: "budget" | "near-limit";
  metric: "usd" | "turns" | "wall" | "context";
  threshold: number; // fraction in (0, 1]
  value: number; // observed value (usd | turns | ms | context percentage points)
  limit: number; // the cap it is a fraction of
  costEstimate?: string; // why a usd `value` is only an estimate
}

export interface RunCorrection {
  at: number; // ms epoch
  field: string; // e.g. "totals.cacheReadTokens" | "usage.usd.value"
  from: number;
  to: number;
  by?: string; // e.g. "ach audit --fix"
}

const RunCorrectionSchema = z.object({
  at: z.number(),
  field: z.string().min(1),
  from: z.number(),
  to: z.number(),
  by: z.string().optional(),
});

const DurationStatsSchema = z.object({
  count: z.number(),
  totalMs: z.number(),
  avgMs: z.number(),
  p50Ms: z.number(),
  p95Ms: z.number(),
  maxMs: z.number(),
});

export const RunLatencySchema = z.object({
  ttft: DurationStatsSchema.nullable(),
  modelCalls: DurationStatsSchema.nullable(),
  outputTokensPerSec: z.number().nullable(),
  tpotMs: z.number().nullable(),
  tools: z.array(DurationStatsSchema.extend({ name: z.string(), errors: z.number() })),
});

const TotalsSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  costUsd: z.number(),
  costSource: z.enum(["reported", "computed"]).optional(),
  costEstimate: z.string().optional(),
  costUnpriced: z.boolean().optional(),
  credits: z.number().optional(),
  contextTokens: z.number().optional(),
  provenance: z.record(z.string(), z.enum(PROVENANCE_CLASSES)).optional(),
  byModel: z.array(z.object({ model: z.string(), costUsd: z.number().nullable(), tokens: z.number(), estimated: z.literal(true).optional() })).optional(),
});

export const RunRecordSchema = z.object({
  runId: z.string(),
  agent: z.string(),
  sessionId: z.string().optional(),
  pid: z.number().int().optional(),
  cwd: z.string().optional(),
  branch: z.string().optional(),
  commit: z.string().optional(),
  pr: z.number().int().positive().optional(),
  prSource: z.enum(["flag", "env", "branch", "gh"]).optional(),
  promptPreview: z.string().optional(),
  startedAt: z.number(),
  updatedAt: z.number().optional(),
  status: z.enum(["running", "interrupted", "success", "error", "aborted", "unavailable"]).optional(),
  exitStatus: z.string().optional(),
  totals: TotalsSchema.optional(),
  lastEvent: z.string().optional(),
  lastEventAt: z.number().optional(),
  rawTranscript: z.string().optional(),
  kiro: KiroEffectiveSchema.pick({
    transport: true,
    modelAck: true,
    nativeSessionId: true,
    cliVersion: true,
  }).optional(),
  usage: UsageAvailabilitySchema.optional(),
  effort: EffortProvenanceSchema.optional(),
  experiment: z.string().min(1).optional(),
  variant: z.string().min(1).optional(),
  workflow: z.string().min(1).optional(),
  source: z.enum(["local", "external", "imported"]).default("local"),
  producer: z.string().min(1).optional(),
  endedAt: z.number().int().optional(),
  metering: z.enum(["tap", "none"]).optional(),
  command: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  parentRunId: z.string().min(1).optional(),
  desk: z.object({ stack: z.string().min(1), name: z.string().min(1), kind: z.enum(["desk", "lane", "turn"]) }).optional(),
  corrections: z.array(RunCorrectionSchema).optional(),
  alerts: z
    .array(
      z.object({
        at: z.number(),
        family: z.enum(["budget", "near-limit"]),
        metric: z.enum(["usd", "turns", "wall", "context"]),
        threshold: z.number(),
        value: z.number(),
        limit: z.number(),
        costEstimate: z.string().optional(),
      }),
    )
    .optional(),
  verify: VerifyResultSchema.optional(),
  repeat: z
    .object({ group: z.string().min(1), index: z.number().int().min(0), count: z.number().int().min(1) })
    .optional(),
  regrades: z.array(VerifyResultSchema).optional(),
  judge: JudgeResultSchema.optional(),
  outcome: RunOutcomeScoreSchema.optional(),
  cellId: z.string().min(1).optional(),
  latency: RunLatencySchema.optional(),
  seal: z
    .object({
      v: z.literal(1),
      algo: z.literal("sha256"),
      eventCount: z.number().int().min(0),
      lastHash: z.string().regex(/^[0-9a-f]{64}$/),
      sealHash: z.string().regex(/^[0-9a-f]{64}$/),
      totalsHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
      at: z.number(),
    })
    .optional(),
  ancestorInstructions: z.array(z.string()).optional(),
  hermetic: HermeticRunInfoSchema.optional(),
  worktree: WorktreeRunInfoSchema.optional(),
  profile: RunProfileInfoSchema.optional(),
  captureMode: z.enum(["off", "metadata", "full"]).optional(),
  captureSource: z.string().optional(),
  trace: RunTraceContextSchema.optional(),
  pack: PackRunInfoSchema.optional(),
});

export function registryDir(stateDir: string): string {
  return path.join(stateDir, "runs");
}

/** Atomic write: <runId>.json.tmp-<pid> then rename. */
export function writeRunRecord(stateDir: string, rec: RunRecord): void {
  const dir = registryDir(stateDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${rec.runId}.json`);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2));
  fs.renameSync(tmp, file);
}

/** Merge `patch` into the run's registry file, reading the RAW JSON (not the
 *  schema-parsed view, which would inject defaults like source:"local").
 *  Returns false when the record does not exist or cannot be rewritten. */
export function patchRunRecord(stateDir: string, runId: string, patch: Partial<RunRecord>): boolean {
  const file = path.join(registryDir(stateDir), `${runId}.json`);
  let current: RunRecord;
  try {
    current = JSON.parse(fs.readFileSync(file, "utf8")) as RunRecord;
  } catch {
    return false;
  }
  try {
    writeRunRecord(stateDir, { ...current, ...patch });
    return true;
  } catch {
    return false;
  }
}

function isErrnoException(e: unknown): e is NodeJS.ErrnoException {
  return typeof e === "object" && e !== null && "code" in e;
}

export type ParsedRunRecord = { ok: true; record: RunRecord } | { ok: false; reason: string };

export function parseRunRecordDetailed(text: string): ParsedRunRecord {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { ok: false, reason: `invalid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  const parsed = RunRecordSchema.safeParse(json);
  if (parsed.success) return { ok: true, record: parsed.data as RunRecord };
  const issue = parsed.error.issues[0];
  const where = issue && issue.path.length > 0 ? issue.path.join(".") : "(root)";
  return { ok: false, reason: `schema: ${where}: ${issue?.message ?? "invalid"}` };
}

function parseRunRecord(text: string): RunRecord | null {
  const r = parseRunRecordDetailed(text);
  return r.ok ? r.record : null;
}

export function readRunRecord(stateDir: string, runId: string): RunRecord | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(registryDir(stateDir), `${runId}.json`), "utf8");
  } catch {
    return null;
  }
  return parseRunRecord(text);
}

/**
 * Resolve a record's transcript path, tolerating a state dir that moved.
 *
 * Records store an ABSOLUTE `rawTranscript` written at run time, so every run
 * predating commit 77cf64e (`~/.agent-harness` → `~/.agentic-coding-harness`)
 * still points at a directory that no longer exists. When the stored path is
 * gone but a file of the same basename sits under the CURRENT
 * `<stateDir>/raw/`, that relocated path is returned instead. Records on disk
 * are never rewritten. When neither exists but `ach archive` snapshotted the
 * file into <stateDir>/warehouse, the newest archived copy is returned. When
 * none of those exist the stored path comes back
 * unchanged so callers keep their existing "missing → empty" behaviour.
 */
export function resolveRawTranscript(stateDir: string, rec: RunRecord): string {
  const stored = rec.rawTranscript;
  if (stored === undefined) return ""; // external records carry no transcript path
  if (fs.existsSync(stored)) return stored;
  const relocated = path.join(stateDir, "raw", path.basename(stored));
  if (fs.existsSync(relocated)) return relocated;
  // #79: the live file was pruned — fall back to the newest `ach archive` copy.
  return findArchivedRaw(stateDir, path.basename(stored)) ?? stored;
}

/** A `<stateDir>/runs/*.json` file that could not be parsed as a RunRecord. */
export interface SkippedRunRecord {
  file: string;
  reason: string;
}

/**
 * Every parseable run record (newest first) plus the files that were not.
 * A file that is not JSON or fails the schema is COUNTED in `skipped` so
 * callers can surface it — never dropped silently. A file that disappears
 * between readdir and read (the atomic-rename / prune race) is not a
 * malformed record and is ignored, as before.
 */
export function scanRunRecords(stateDir: string): RunRecordScan {
  let names: string[];
  try {
    names = fs.readdirSync(registryDir(stateDir));
  } catch {
    return { records: [], skipped: [] };
  }
  return collectRunRecords(names, (name) => {
    try {
      return parseRunRecordDetailed(fs.readFileSync(path.join(registryDir(stateDir), name), "utf8"));
    } catch {
      return null;
    }
  });
}

/** Sort the loaded `.json` files into records (newest first) and skipped ones; null = the file is gone. */
function collectRunRecords(names: readonly string[], load: (name: string) => ParsedRunRecord | null): RunRecordScan {
  const records: RunRecord[] = [];
  const skipped: SkippedRunRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const r = load(name);
    if (r === null) continue;
    if (r.ok) records.push(r.record);
    else skipped.push({ file: name, reason: r.reason });
  }
  records.sort((a, b) => b.startedAt - a.startedAt);
  return { records, skipped };
}

export interface RunRecordScan {
  records: RunRecord[];
  skipped: SkippedRunRecord[];
}

/** A stamp this fresh is not trusted: some file systems keep times to 1 or 2 seconds, so a second write can carry the same ones. */
const STAMP_SETTLE_MS = 2_100;

/** Identity, size and times of a file or folder, or null when it is gone; `settled` = safe to reuse what was read under it. */
function readStamp(file: string, now: number): { stamp: string; settled: boolean } | null {
  try {
    const st = fs.statSync(file);
    return {
      stamp: `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`,
      settled: Math.abs(now - Math.max(st.mtimeMs, st.ctimeMs)) > STAMP_SETTLE_MS,
    };
  } catch {
    return null;
  }
}

/**
 * Run records for a screen that asks again and again (`ach dash`, the live run
 * page). Every scan returns what scanRunRecords returns, but it lists the
 * folder only when the folder's stamp moved and reads only the files whose own
 * stamp moved. The file stamps matter too: an edit in place leaves the folder's
 * stamp alone. The record objects are shared between scans, so callers must not
 * change them; the arrays are new each time.
 */
export class RunRecordReader {
  private names: string[] = [];
  private dirStamp: string | null = null;
  private readonly files = new Map<string, { stamp: string; parsed: ParsedRunRecord }>();

  constructor(private readonly stateDir: string, private readonly now: () => number = Date.now) {}

  scan(): RunRecordScan {
    const dir = registryDir(this.stateDir);
    // The stamp comes before the listing, so a file added in between moves it for the next scan.
    const st = readStamp(dir, this.now());
    if (st === null || !st.settled || st.stamp !== this.dirStamp) {
      try {
        this.names = fs.readdirSync(dir);
        this.dirStamp = st !== null && st.settled ? st.stamp : null;
      } catch {
        // Not kept: the next scan lists again, whatever went wrong.
        this.names = [];
        this.dirStamp = null;
      }
      const listed = new Set(this.names);
      for (const name of this.files.keys()) if (!listed.has(name)) this.files.delete(name);
    }
    return collectRunRecords(this.names, (name) => this.load(name));
  }

  /** One record, as readRunRecord returns it. */
  read(runId: string): RunRecord | null {
    const r = this.load(`${runId}.json`);
    return r !== null && r.ok ? r.record : null;
  }

  private load(name: string): ParsedRunRecord | null {
    const file = path.join(registryDir(this.stateDir), name);
    const st = readStamp(file, this.now());
    const have = this.files.get(name);
    if (st !== null && have !== undefined && have.stamp === st.stamp) return have.parsed;
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      this.files.delete(name);
      return null;
    }
    const parsed = parseRunRecordDetailed(text);
    if (st !== null && st.settled) this.files.set(name, { stamp: st.stamp, parsed });
    else this.files.delete(name);
    return parsed;
  }
}

/** One stderr-ready warning line for skipped records, or null when none were skipped. */
export function skippedRunRecordsWarning(stateDir: string, skipped: readonly SkippedRunRecord[]): string | null {
  if (skipped.length === 0) return null;
  const MAX = 3;
  const shown = skipped.slice(0, MAX).map((s) => `${s.file} (${s.reason})`).join("; ");
  const more = skipped.length > MAX ? `; +${skipped.length - MAX} more` : "";
  return `[warn] registry: skipped ${skipped.length} unreadable run record(s) in ${registryDir(stateDir)}: ${shown}${more}`;
}

export function listRunRecords(stateDir: string): RunRecord[] {
  return scanRunRecords(stateDir).records;
}

/** Spec public-API helper: just the runIds of listRunRecords, newest first. */
export function listRunIds(stateDir: string): string[] {
  return listRunRecords(stateDir).map((r) => r.runId);
}

/** Live = still running, heartbeat fresh (<=15s), and the pid answers kill(pid, 0). */
export function isLive(rec: RunRecord, now: number = Date.now()): boolean {
  if (rec.source === "external" || rec.source === "imported") return false;
  if (rec.pid === undefined) return false;
  if (rec.status !== "running") return false;
  if (rec.updatedAt === undefined || now - rec.updatedAt > 15_000) return false;
  try {
    process.kill(rec.pid, 0);
  } catch (e) {
    if (isErrnoException(e) && e.code === "ESRCH") return false;
  }
  return true;
}

/** Consumer view of status: a `running` record whose process is gone (dead
 *  pid or stale heartbeat — see isLive) reports `interrupted` without the
 *  file being mutated; terminal states pass through unchanged. */
export function effectiveStatus(rec: RunRecord, now: number = Date.now()): NonNullable<RunRecord["status"]> {
  // A record with no status at all (external producer) is never "running":
  // it reports interrupted, same derived verdict as a dead local process.
  if (rec.status === undefined) return "interrupted";
  if (rec.status !== "running") return rec.status;
  return isLive(rec, now) ? "running" : "interrupted";
}

export type RunVerdict = "success" | "failure" | "unavailable" | "none";

/** The one success-rate rule, shared by the `ach web` header, `ach stats` and
 *  `/api/compare`: rate = successes / runs that reached a verdict. `success`
 *  and `failure` (error, aborted) are verdicts; `unavailable` (outage) and
 *  `none` (interrupted, still running, status-less) are not, though every one
 *  still counts in `runs`. */
export function runVerdict(rec: RunRecord, now: number = Date.now()): RunVerdict {
  if (rec.exitStatus === "unavailable" || rec.status === "unavailable") return "unavailable";
  const status = effectiveStatus(rec, now);
  if (status === "success") return "success";
  if (status === "error" || status === "aborted") return "failure";
  return "none";
}

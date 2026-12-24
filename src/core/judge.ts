// LLM-judge rubric scoring (#50).
//
// `ach judge <runId> --rubric rubric.md` (and `ach run --judge rubric.md`)
// grade open-ended work that no shell command can decide. The judge is an
// ORDINARY ach run: it goes through createDriver with the registry on, so its
// tokens and cost land on its own RunRecord (linked back via parentRunId,
// workflow "judge" and metadata.judgeOf), and the target record only gains
// additive `judge` and `outcome` fields.
//
// Honesty rules:
//  - the judge must reply with JSON `{"criteria": {name: 0..1}, "summary"}`;
//    a reply that does not parse, misses a criterion, names an unknown one or
//    scores outside [0, 1] is retried (each retry is a new metered run) and
//    then recorded as status "error" with NO score. Nothing is clamped,
//    filled in or guessed.
//  - every judge call is capped: a token cap across all attempts (mid-run
//    abort when the adapter streams usage, a post-run check when usage only
//    arrives as final accounting) and one wall-clock deadline across all
//    attempts. Hitting either is terminal: no more attempts, status "error".
//  - the transcript leaves the machine (it is sent to the judge model), so it
//    goes through the maskForExport chokepoint (sink "judge"); `preview`
//    launches nothing.
//  - the judge runs in a fresh empty temp dir, never in the target's
//    workspace, so it cannot edit what it grades.
import { costTotal } from "./cost-total.ts";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createDriver } from "./driver.ts";
import { JudgeResultSchema, type JudgeAttempt, type JudgeResult, type RunOutcomeScore } from "./judge-result.ts";
import { maskForExport, NO_MASK, type Finding, type MaskPolicy } from "./masking.ts";
import { joinEstimates, type Pricer } from "./pricing.ts";
import { patchRunRecord, resolveRawTranscript, type RunRecord } from "./registry.ts";
import type { CapturePolicy, CaptureMode } from "./capture.ts";
import type { AgentAdapter, AgentEvent, CanonicalTokenRecord, RunResult } from "./types.ts";
import type { VerifyResult } from "./verify.ts";

export type { JudgeAttempt, JudgeResult, RunOutcomeScore } from "./judge-result.ts";
export { JudgeResultSchema };

export const DEFAULT_JUDGE_AGENT = "claude";
export const DEFAULT_JUDGE_RETRIES = 2;
/** Token cap across every attempt of one judge call (input + output + cache). */
export const DEFAULT_JUDGE_MAX_TOKENS = 200_000;
/** Wall-clock deadline across every attempt of one judge call. */
export const DEFAULT_JUDGE_WALL_MS = 300_000;
/** Judge weight in the judge + checker blend (the issue's `--weight 0.6`). */
export const DEFAULT_JUDGE_WEIGHT = 0.6;
/** Transcript characters sent to the judge; longer transcripts keep head + tail. */
export const DEFAULT_JUDGE_TRANSCRIPT_CHARS = 120_000;
const TOOL_TEXT_CHARS = 2_000;

// ---------------------------------------------------------------- rubric

export interface RubricCriterion {
  name: string;
  weight: number;
  description?: string;
}

const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s+(.*)$/;
const WEIGHT = /\s*[([]\s*(?:weight|w)\s*[:=]?\s*([0-9]*\.?[0-9]+)\s*[)\]]\s*/i;

/**
 * Parse a rubric: a markdown list of criteria. Each top-level item is one
 * criterion, `- <name>: <description>`, with an optional weight anywhere in
 * the item as `(weight 2)`, `(weight: 2)`, `[w=2]` (default 1). The name is
 * the text before the first colon (bold markers dropped). Indented lines
 * continue the previous item's description; other lines are ignored.
 */
export function parseRubric(text: string): RubricCriterion[] {
  const out: RubricCriterion[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const indented = /^\s{2,}\S/.test(raw);
    const line = raw.trim();
    const m = indented ? null : LIST_ITEM.exec(line);
    if (m === null) {
      const prev = out.at(-1);
      if (indented && prev !== undefined && line !== "") {
        prev.description = prev.description !== undefined ? `${prev.description} ${line.replace(LIST_ITEM, "$1")}` : line;
      }
      continue;
    }
    let body = m[1]!;
    let weight = 1;
    const w = WEIGHT.exec(body);
    if (w !== null) {
      weight = Number(w[1]);
      body = (body.slice(0, w.index) + " " + body.slice(w.index + w[0].length)).trim();
    }
    if (!Number.isFinite(weight) || weight <= 0) throw new Error(`rubric: criterion '${body}' has a weight that is not > 0`);
    const colon = body.indexOf(":");
    const name = (colon >= 0 ? body.slice(0, colon) : body).replace(/\*\*|__|`/g, "").trim();
    const description = colon >= 0 ? body.slice(colon + 1).trim() : "";
    if (name === "") throw new Error(`rubric: a list item has no criterion name ('${line}')`);
    if (out.some((c) => c.name.toLowerCase() === name.toLowerCase())) throw new Error(`rubric: criterion '${name}' appears twice`);
    out.push({ name, weight, ...(description !== "" ? { description } : {}) });
  }
  if (out.length === 0) throw new Error("rubric: no criteria found (expected a markdown list, one '- name: description' item per criterion)");
  return out;
}

// ---------------------------------------------------------------- reply

export type JudgeReplyParse =
  | { ok: true; criteria: Record<string, number>; summary?: string }
  | { ok: false; reason: string };

/** JSON object candidates in a reply: the whole text, fenced blocks, then balanced {...} spans (last first). */
function jsonCandidates(text: string): string[] {
  const out: string[] = [text.trim()];
  for (const m of text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)) out.push(m[1]!.trim());
  const spans: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "{") continue;
    let depth = 0;
    let inStr = false;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) {
        if (c === "\\") j++;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        spans.push(text.slice(i, j + 1));
        i = j;
        break;
      }
    }
  }
  return [...out, ...spans.reverse()];
}

/**
 * Validate a judge reply against the rubric. Valid = a JSON object whose
 * `criteria` scores EVERY rubric criterion (names match case-insensitively)
 * with a finite number in [0, 1] and names no other criterion; `summary`,
 * when present, is a string. Anything else is a reason to retry.
 */
export function parseJudgeReply(text: string, rubric: readonly RubricCriterion[]): JudgeReplyParse {
  if (text.trim() === "") return { ok: false, reason: "the judge returned no reply text" };
  let obj: Record<string, unknown> | undefined;
  for (const c of jsonCandidates(text)) {
    try {
      const v = JSON.parse(c) as unknown;
      if (typeof v === "object" && v !== null && !Array.isArray(v) && "criteria" in v) {
        obj = v as Record<string, unknown>;
        break;
      }
    } catch {
      /* next candidate */
    }
  }
  if (obj === undefined) return { ok: false, reason: 'reply has no JSON object with a "criteria" key' };
  const crit = obj.criteria;
  if (typeof crit !== "object" || crit === null || Array.isArray(crit)) return { ok: false, reason: '"criteria" is not an object' };
  const byLower = new Map(rubric.map((c) => [c.name.toLowerCase(), c.name]));
  const scores: Record<string, number> = {};
  for (const [k, v] of Object.entries(crit as Record<string, unknown>)) {
    const name = byLower.get(k.trim().toLowerCase());
    if (name === undefined) return { ok: false, reason: `"criteria" names '${k}', which is not in the rubric` };
    if (typeof v !== "number" || !Number.isFinite(v)) return { ok: false, reason: `criterion '${name}' score is not a number` };
    if (v < 0 || v > 1) return { ok: false, reason: `criterion '${name}' score ${v} is outside [0, 1]` };
    scores[name] = v;
  }
  const missing = rubric.filter((c) => scores[c.name] === undefined).map((c) => c.name);
  if (missing.length > 0) return { ok: false, reason: `"criteria" is missing ${missing.map((n) => `'${n}'`).join(", ")}` };
  if (obj.summary !== undefined && typeof obj.summary !== "string") return { ok: false, reason: '"summary" is not a string' };
  return { ok: true, criteria: scores, ...(typeof obj.summary === "string" ? { summary: obj.summary } : {}) };
}

const round = (n: number): number => Math.round(n * 1e6) / 1e6;

/** Weighted mean of the per-criterion scores, in [0, 1]. */
export function rubricScore(rubric: readonly RubricCriterion[], criteria: Record<string, number>): number {
  let sum = 0;
  let weights = 0;
  for (const c of rubric) {
    sum += c.weight * criteria[c.name]!;
    weights += c.weight;
  }
  return round(sum / weights);
}

// ---------------------------------------------------------------- outcome

export interface OutcomeOptions {
  threshold?: number;
  weight?: number;
  now?: number;
}

/**
 * The record's outcome score. Judge only: the judge score. Judge plus a
 * checker verdict: `weight * judge + (1 - weight) * verify`, verify 1 for
 * pass and 0 for fail OR error (only an explicit pass counts, as in
 * isVerifyPass). A judge error records no score and never passes.
 *
 * Pass/fail (owner ruling on #50): a checker that did not pass ALWAYS fails
 * the run, whatever the judge or blended score says, with or without a
 * threshold (`failedBy: "verify"`). Only when the checker passed, or there is
 * none, does `--threshold` decide: `pass = score >= threshold`
 * (`failedBy: "threshold"` when it falls short). With neither a failed checker
 * nor a threshold, `pass` is absent.
 */
export function computeOutcome(judge: JudgeResult, verify: VerifyResult | undefined, opts: OutcomeOptions = {}): RunOutcomeScore {
  const at = opts.now ?? Date.now();
  const threshold = opts.threshold !== undefined ? { threshold: opts.threshold } : {};
  const checkerFailed = verify !== undefined && verify.status !== "pass";
  const verdict = (score: number | undefined): Pick<RunOutcomeScore, "pass" | "failedBy"> => {
    if (checkerFailed) return { pass: false, failedBy: "verify" };
    if (opts.threshold === undefined) return {};
    if (score !== undefined && score >= opts.threshold) return { pass: true };
    return { pass: false, failedBy: "threshold" };
  };
  if (judge.status !== "scored" || judge.score === undefined) {
    return { status: "error", error: judge.error ?? "judge produced no score", ...threshold, ...verdict(undefined), at };
  }
  if (verify === undefined) {
    const score = judge.score;
    return { status: "scored", score, judge: score, ...threshold, ...verdict(score), at };
  }
  const weight = opts.weight ?? DEFAULT_JUDGE_WEIGHT;
  const v = verify.status === "pass" ? 1 : 0;
  const score = round(weight * judge.score + (1 - weight) * v);
  return { status: "scored", score, judge: judge.score, verify: v, weight, ...threshold, ...verdict(score), at };
}

// ---------------------------------------------------------------- transcript

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)} [... ${s.length - n} chars cut]` : s;
}

function textOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === undefined || v === null) return "";
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export interface RenderedTranscript {
  text: string;
  /** Content-bearing lines (messages, tool calls/results, errors). */
  entries: number;
  truncated: boolean;
}

/**
 * Render a raw NDJSON transcript (<stateDir>/raw/<agent>-<session>.jsonl) as
 * plain text for the judge prompt: messages, tool calls and results (each
 * tool text clipped), errors. Over `maxChars`, the head quarter and the tail
 * are kept around a marker (the end of a run is where its result is).
 */
export function renderTranscript(ndjson: string, maxChars = DEFAULT_JUDGE_TRANSCRIPT_CHARS): RenderedTranscript {
  const lines: string[] = [];
  for (const raw of ndjson.split("\n")) {
    if (raw.trim() === "") continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    switch (e.type) {
      case "message": {
        const body = textOf(e.content ?? e.text);
        if (body.trim() === "") break;
        const who = e.source === "user" || e.role === "user" ? "user" : e.role === "system" ? "system" : "agent";
        lines.push(`[${who}] ${body}`);
        break;
      }
      case "tool_call":
        lines.push(`[tool call ${textOf(e.functionName ?? e.toolName)}] ${clip(textOf(e.arguments ?? e.input), TOOL_TEXT_CHARS)}`);
        break;
      case "tool_result":
        lines.push(`[tool result] ${clip(textOf(e.content ?? e.output), TOOL_TEXT_CHARS)}`);
        break;
      case "error":
        lines.push(`[error] ${textOf(e.message)}`);
        break;
    }
  }
  const full = lines.join("\n");
  if (full.length <= maxChars) return { text: full, entries: lines.length, truncated: false };
  const head = Math.floor(maxChars / 4);
  const tail = maxChars - head;
  return {
    text: `${full.slice(0, head)}\n[... ${full.length - maxChars} characters of transcript omitted ...]\n${full.slice(full.length - tail)}`,
    entries: lines.length,
    truncated: true,
  };
}

// ---------------------------------------------------------------- prompt

export function buildJudgePrompt(input: {
  rubric: readonly RubricCriterion[];
  transcript: string;
  task?: string;
  verify?: VerifyResult;
  retryReason?: string;
}): string {
  const crit = input.rubric
    .map((c, i) => `${i + 1}. ${c.name} (weight ${c.weight})${c.description !== undefined ? `: ${c.description}` : ""}`)
    .join("\n");
  const example = JSON.stringify({ criteria: Object.fromEntries(input.rubric.map((c) => [c.name, 0.5])), summary: "..." });
  const parts = [
    "You are a strict, fair judge grading the work of a coding agent against a rubric.",
    "Score each criterion with partial credit from 0.0 (not met at all) to 1.0 (fully met), based only on the transcript below.",
    "",
    input.task !== undefined && input.task !== "" ? `Task given to the agent (preview): ${input.task}\n` : "",
    "Rubric criteria:",
    crit,
    "",
    input.verify !== undefined ? `Automated checker: ${input.verify.status} (exit ${input.verify.exitCode ?? "none"}) for \`${input.verify.command}\`\n` : "",
    "Transcript of the agent's run:",
    "<<<TRANSCRIPT",
    input.transcript,
    "TRANSCRIPT>>>",
    "",
    "Reply with ONLY one JSON object and nothing else, in exactly this shape:",
    example,
    "Use every criterion name exactly as written above, each with a number from 0.0 to 1.0, and a one or two sentence summary.",
    "Do not use any tools.",
  ];
  if (input.retryReason !== undefined) {
    parts.push("", `Your previous reply could not be used (${input.retryReason}). Reply with the JSON object only.`);
  }
  return parts.filter((p, i, a) => !(p === "" && a[i - 1] === "")).join("\n");
}

// ---------------------------------------------------------------- run

export interface JudgeRunOptions {
  stateDir: string;
  /** The run being judged (raw registry JSON). */
  target: RunRecord;
  rubric: { text: string; path?: string };
  /** Adapter registry the judge driver launches through (defaultAdapters() + any custom agent). */
  adapters: Record<string, AgentAdapter>;
  agent?: string;
  model?: string;
  retries?: number;
  maxTokens?: number;
  wallMs?: number;
  /** The checker verdict to show the judge (the target's `verify` by default). */
  verify?: VerifyResult;
  pricer?: Pricer;
  /** Export gate policy for the transcript (sink "judge"). Omitted: no masking; the CLI always passes the resolved policy (built-in default all). */
  mask?: MaskPolicy;
  /** Recording tier of the judge's own run (the reply is read from the raw live tap either way). */
  capture?: { mode?: CaptureMode; modeSource?: string; policy?: CapturePolicy };
  maxTranscriptChars?: number;
  now?: () => number;
}

export type JudgeRunOutcome =
  | { kind: "judged"; judge: JudgeResult; maskFindings: Finding[] }
  /** `--mask preview`: findings only, nothing launched or recorded. */
  | { kind: "preview"; maskFindings: Finding[] };

function tokenSum(t: Pick<CanonicalTokenRecord, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">): number {
  return (t.inputTokens || 0) + (t.outputTokens || 0) + (t.cacheReadTokens || 0) + (t.cacheWriteTokens || 0);
}

/** Exit statuses after which another attempt cannot help. */
const TERMINAL_EXITS: ReadonlySet<string> = new Set(["timeout", "budget_exceeded", "turn_limit", "aborted", "cancelled", "unavailable"]);

/**
 * Judge one run. Every attempt is a metered run through `adapters`; the
 * returned JudgeResult is NOT written to the target record (the caller
 * patches it together with the outcome).
 */
export async function runJudge(opts: JudgeRunOptions): Promise<JudgeRunOutcome> {
  const now = opts.now ?? Date.now;
  const agent = opts.agent ?? DEFAULT_JUDGE_AGENT;
  const retries = opts.retries ?? DEFAULT_JUDGE_RETRIES;
  const maxTokens = opts.maxTokens ?? DEFAULT_JUDGE_MAX_TOKENS;
  const wallMs = opts.wallMs ?? DEFAULT_JUDGE_WALL_MS;
  const rubric = parseRubric(opts.rubric.text);
  const verify = opts.verify ?? opts.target.verify;
  const weights = Object.fromEntries(rubric.map((c) => [c.name, c.weight]));
  const base = {
    weights,
    agent,
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    rubric: { ...(opts.rubric.path !== undefined ? { path: opts.rubric.path } : {}), sha256: createHash("sha256").update(opts.rubric.text).digest("hex") },
    limits: { maxTokens, wallMs, retries },
  };
  const attempts: JudgeAttempt[] = [];
  let tokens = 0;
  let costUsd = 0;
  let unpriced = 0;
  let costEstimate: string | undefined;
  let lastModel: string | undefined;
  const finish = (r: { status: "scored"; score: number; criteria: Record<string, number>; summary?: string; judgeRunId: string } | { status: "error"; error: string }, truncated?: boolean): JudgeResult => {
    const judgeRunId = r.status === "scored" ? r.judgeRunId : attempts.at(-1)?.runId;
    return {
      ...r,
      ...base,
      ...(base.model === undefined && lastModel !== undefined ? { model: lastModel } : {}),
      ...(judgeRunId !== undefined ? { judgeRunId } : {}),
      attempts,
      tokens,
      ...costTotal(round(costUsd), attempts.filter((a) => a.exitStatus !== "launch-failed").length, unpriced),
      ...(unpriced > 0 ? { unpricedAttempts: unpriced } : {}),
      ...(costEstimate !== undefined ? { costEstimate } : {}),
      ...(truncated === true ? { transcriptTruncated: true } : {}),
      at: now(),
    } as JudgeResult;
  };

  // The transcript the judge reads.
  const file = resolveRawTranscript(opts.stateDir, opts.target);
  let ndjson: string | null = null;
  try {
    if (file) ndjson = fs.readFileSync(file, "utf8");
  } catch {
    ndjson = null;
  }
  if (ndjson === null) {
    return { kind: "judged", judge: finish({ status: "error", error: `run ${opts.target.runId} has no readable transcript${file ? ` (${file})` : ""}; nothing to judge` }), maskFindings: [] };
  }
  const rendered = renderTranscript(ndjson, opts.maxTranscriptChars);
  if (rendered.entries === 0) {
    const tier = opts.target.captureMode !== undefined && opts.target.captureMode !== "full" ? ` (recorded at capture mode '${opts.target.captureMode}')` : "";
    return { kind: "judged", judge: finish({ status: "error", error: `run ${opts.target.runId} transcript carries no message or tool content${tier}; nothing to judge` }), maskFindings: [] };
  }
  // #71/#46 export chokepoint: the transcript, task preview and checker command leave the machine.
  const gate = maskForExport({ transcript: rendered.text, task: opts.target.promptPreview ?? "", verifyCommand: verify?.command ?? "" }, opts.mask ?? NO_MASK);
  if (gate.mode === "preview") return { kind: "preview", maskFindings: gate.findings };

  const deadline = now() + wallMs;
  let retryReason: string | undefined;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const remaining = deadline - now();
    if (remaining <= 0) return { kind: "judged", judge: finish({ status: "error", error: `judge deadline of ${wallMs}ms passed before attempt ${attempt + 1}` }, rendered.truncated), maskFindings: gate.findings };
    const runId = randomUUID();
    const replies: string[] = [];
    let liveTokens = 0;
    let capHit = false;
    const driver = createDriver({
      adapters: opts.adapters,
      stateDir: opts.stateDir,
      registry: { stateDir: opts.stateDir },
      ...(opts.pricer !== undefined ? { pricer: opts.pricer } : {}),
      // The reply is read from the live tap, unstripped, whatever tier the judge run is recorded at.
      capture: { ...(opts.capture ?? {}), liveEvents: "raw" },
      onEvent: (e: AgentEvent) => {
        if (e.type === "message" && (e as { source?: string }).source !== "user" && (e as { role?: string }).role !== "user") {
          const t = (e as { content?: unknown; text?: unknown }).content ?? (e as { text?: unknown }).text;
          if (typeof t === "string") replies.push(t);
        }
        const u = e.type === "usage" ? (e as { usage?: CanonicalTokenRecord; finalAccounting?: boolean }) : undefined;
        if (u?.usage !== undefined && u.finalAccounting !== true) {
          liveTokens += tokenSum(u.usage);
          if (!capHit && tokens + liveTokens > maxTokens) {
            capHit = true;
            driver.abort(runId);
          }
        }
      },
    });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ach-judge-"));
    let result: RunResult | undefined;
    let launchError: string | undefined;
    try {
      result = await driver.run(agent, {
        runId,
        prompt: buildJudgePrompt({ rubric, transcript: gate.value.transcript, task: gate.value.task, ...(verify !== undefined ? { verify: { ...verify, command: gate.value.verifyCommand } } : {}), ...(retryReason !== undefined ? { retryReason } : {}) }),
        cwd,
        ...(opts.model !== undefined ? { model: opts.model } : {}),
        timeoutMs: Math.max(1, Math.floor(remaining)),
        parentRunId: opts.target.runId,
      });
    } catch (err) {
      launchError = err instanceof Error ? err.message : String(err);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
    if (result === undefined) {
      attempts.push({ runId, exitStatus: "launch-failed", tokens: 0, costUsd: 0, error: launchError ?? "judge run failed to launch" });
      return { kind: "judged", judge: finish({ status: "error", error: `judge run could not launch: ${launchError}` }, rendered.truncated), maskFindings: gate.findings };
    }
    patchRunRecord(opts.stateDir, result.runId, { workflow: "judge", metadata: { judgeOf: opts.target.runId, attempt: attempt + 1 } });
    const used = result.tokens.reduce((s, t) => s + tokenSum(t), 0);
    tokens += used;
    // A judge run with no usable price has a placeholder 0: unknown, not free.
    const cost = result.usage?.usd.available === false || !Number.isFinite(result.totalCost) ? null : result.totalCost;
    if (cost === null) unpriced += 1;
    else costUsd += cost;
    if (result.costEstimate !== undefined) costEstimate = joinEstimates(costEstimate, result.costEstimate);
    for (const t of result.tokens) if (t.model) lastModel = t.model;
    const record = (error?: string): void => {
      attempts.push({ runId: result!.runId, exitStatus: result!.exitStatus, tokens: used, costUsd: cost === null ? null : round(cost), ...(result!.costEstimate !== undefined ? { costEstimate: result!.costEstimate } : {}), ...(error !== undefined ? { error } : {}) });
    };
    if (capHit || tokens > maxTokens) {
      const why = `judge token cap ${maxTokens} exceeded (${tokens} tokens used)`;
      record(why);
      return { kind: "judged", judge: finish({ status: "error", error: why }, rendered.truncated), maskFindings: gate.findings };
    }
    if (TERMINAL_EXITS.has(result.exitStatus)) {
      const why = result.exitStatus === "timeout" ? `judge run hit the ${wallMs}ms deadline` : `judge run ended '${result.exitStatus}'`;
      record(why);
      return { kind: "judged", judge: finish({ status: "error", error: why }, rendered.truncated), maskFindings: gate.findings };
    }
    // The last reply that parses wins; else the reason the final one failed.
    let parsed: JudgeReplyParse = parseJudgeReply(replies.at(-1) ?? "", rubric);
    for (const text of [...replies].reverse()) {
      if (parsed.ok) break;
      const p = parseJudgeReply(text, rubric);
      if (p.ok) parsed = p;
    }
    if (parsed.ok) {
      record();
      return {
        kind: "judged",
        judge: finish({ status: "scored", score: rubricScore(rubric, parsed.criteria), criteria: parsed.criteria, ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}), judgeRunId: result.runId }, rendered.truncated),
        maskFindings: gate.findings,
      };
    }
    const why = result.exitStatus !== "success" ? `${parsed.reason} (judge run ended '${result.exitStatus}')` : parsed.reason;
    record(why);
    retryReason = parsed.reason;
  }
  return {
    kind: "judged",
    judge: finish({ status: "error", error: `no valid JSON verdict after ${retries + 1} attempt${retries === 0 ? "" : "s"}: ${retryReason}` }, rendered.truncated),
    maskFindings: gate.findings,
  };
}

/** `judge      0.85 (3 criteria, run 1a2b3c4d, 1234 tokens)` for run summaries. */
export function formatJudgeLine(j: JudgeResult): string {
  const run = j.judgeRunId !== undefined ? `, judge run ${j.judgeRunId.slice(0, 8)}` : "";
  if (j.status === "error") return `judge      error (${j.error ?? "no score"}${run})`;
  return `judge      ${j.score!.toFixed(2)} (${Object.keys(j.criteria ?? {}).length} criteria${run}, ${j.tokens} tokens)`;
}

/** `outcome    0.85 pass (threshold 0.80; judge 0.75 x 0.6 + verify 1)`. */
export function formatOutcomeScoreLine(o: RunOutcomeScore): string {
  const verdict = o.pass === undefined ? "" : o.pass ? " pass" : " fail";
  const th = o.threshold !== undefined ? `threshold ${o.threshold.toFixed(2)}` : "";
  if (o.status === "error") return `outcome    error${verdict}${th !== "" ? ` (${th})` : ""}`;
  const blend = o.weight !== undefined ? `judge ${o.judge!.toFixed(2)} x ${o.weight} + verify ${o.verify} x ${round(1 - o.weight)}` : "";
  const why = o.failedBy === "verify" ? "checker failed" : "";
  const detail = [why, th, blend].filter((s) => s !== "").join("; ");
  return `outcome    ${o.score!.toFixed(2)}${verdict}${detail !== "" ? ` (${detail})` : ""}`;
}

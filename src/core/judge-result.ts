// RunRecord shapes for LLM-judge rubric scoring (#50).
//
// Kept apart from src/core/judge.ts so the registry can import the schema
// without pulling in the driver (judge.ts launches runs through it).
import { z } from "zod";

/** One judge attempt: an ordinary metered run in the registry. */
export interface JudgeAttempt {
  runId: string;
  /** The judge run's RunResult.exitStatus ("launch-failed" when driver.run threw). */
  exitStatus: string;
  /** Tokens this attempt used (input + output + cache read + cache write). */
  tokens: number;
  /** Null when the attempt used tokens nothing could price. */
  costUsd: number | null;
  /** Why costUsd is only an estimate; absent = it is not one. */
  costEstimate?: string;
  /** Why this attempt produced no score (malformed reply, timeout, token cap). */
  error?: string;
}

/**
 * `RunRecord.judge`: the rubric verdict. `status: "error"` carries NO score:
 * a judge that never returned valid JSON is recorded as an error, never as a
 * guessed number.
 */
export interface JudgeResult {
  status: "scored" | "error";
  /** Weighted mean of the per-criterion scores, in [0, 1]; only when scored. */
  score?: number;
  /** Per-criterion scores in [0, 1], keyed by the rubric's criterion names. */
  criteria?: Record<string, number>;
  /** The rubric weight of every criterion. */
  weights: Record<string, number>;
  summary?: string;
  /** Why no score was recorded (status "error" only). */
  error?: string;
  /** The judge run that produced the verdict (the last attempt when none did). */
  judgeRunId?: string;
  /** Every attempt, oldest first; each runId is a metered RunRecord. */
  attempts: JudgeAttempt[];
  agent: string;
  /** --model when given, else the last model the judge run reported. */
  model?: string;
  rubric: { path?: string; sha256: string };
  /** Sums over every attempt: what judging this run cost. */
  tokens: number;
  /** Null when no attempt has a cost; a lower bound when costPartial. */
  costUsd: number | null;
  costPartial?: true;
  /** Attempts with no cost, left out of costUsd; absent when 0. */
  unpricedAttempts?: number;
  /** Why costUsd is only an estimate; absent = it is not one. */
  costEstimate?: string;
  /** The caps the judge ran under. */
  limits: { maxTokens: number; wallMs: number; retries: number };
  /** True when the transcript sent to the judge was cut to fit the prompt. */
  transcriptTruncated?: boolean;
  at: number;
}

/**
 * `RunRecord.outcome`: one outcome score for the record. With both a
 * checker verdict and a judge score, `score = weight * judge + (1 - weight)
 * * verify` (verify counts 1 for pass, 0 for fail or error); with only a
 * judge, `score` is the judge score. A checker that did not pass always sets
 * `pass: false` (`failedBy: "verify"`), whatever the score; otherwise `pass`
 * exists only when a threshold was given. A judge error never passes.
 */
export interface RunOutcomeScore {
  status: "scored" | "error";
  score?: number;
  pass?: boolean;
  /** Why `pass` is false: the checker did not pass, or the score fell short of the threshold. */
  failedBy?: "verify" | "threshold";
  threshold?: number;
  /** Judge weight in the blend; present only when a checker verdict was blended in. */
  weight?: number;
  /** The inputs: judge score and checker score (1 pass, 0 fail/error). */
  judge?: number;
  verify?: number;
  error?: string;
  at: number;
}

const unit = z.number().min(0).max(1);

export const JudgeResultSchema = z.object({
  status: z.enum(["scored", "error"]),
  score: unit.optional(),
  criteria: z.record(z.string(), unit).optional(),
  weights: z.record(z.string(), z.number().positive()),
  summary: z.string().optional(),
  error: z.string().optional(),
  judgeRunId: z.string().min(1).optional(),
  attempts: z.array(
    z.object({
      runId: z.string().min(1),
      exitStatus: z.string(),
      tokens: z.number().min(0),
      costUsd: z.number().min(0).nullable(),
      costEstimate: z.string().optional(),
      error: z.string().optional(),
    }),
  ),
  agent: z.string().min(1),
  model: z.string().optional(),
  rubric: z.object({ path: z.string().optional(), sha256: z.string().regex(/^[0-9a-f]{64}$/) }),
  tokens: z.number().min(0),
  costUsd: z.number().min(0).nullable(),
  costPartial: z.literal(true).optional(),
  unpricedAttempts: z.number().int().positive().optional(),
  costEstimate: z.string().optional(),
  limits: z.object({ maxTokens: z.number().int().positive(), wallMs: z.number().int().positive(), retries: z.number().int().min(0) }),
  transcriptTruncated: z.boolean().optional(),
  at: z.number(),
});

export const RunOutcomeScoreSchema = z.object({
  status: z.enum(["scored", "error"]),
  score: unit.optional(),
  pass: z.boolean().optional(),
  failedBy: z.enum(["verify", "threshold"]).optional(),
  threshold: unit.optional(),
  weight: unit.optional(),
  judge: unit.optional(),
  verify: unit.optional(),
  error: z.string().optional(),
  at: z.number(),
});

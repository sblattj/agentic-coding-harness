// `ach judge <runId> --rubric rubric.md` and the `ach run --judge` flags (#50).
//
// The judge itself lives in src/core/judge.ts; this file parses flags,
// resolves the judge agent through the same adapter registry `ach run` uses
// (built-ins, `custom` templates, agents.d descriptors), and records the
// verdict on the target RunRecord.
import fs from "node:fs";
import { parseArgs } from "node:util";

import { defaultAdapters } from "../core/driver.ts";
import {
  computeOutcome,
  DEFAULT_JUDGE_AGENT,
  DEFAULT_JUDGE_MAX_TOKENS,
  DEFAULT_JUDGE_RETRIES,
  DEFAULT_JUDGE_WALL_MS,
  DEFAULT_JUDGE_WEIGHT,
  formatJudgeLine,
  formatOutcomeScoreLine,
  parseRubric,
  runJudge,
  type JudgeResult,
} from "../core/judge.ts";
import { MASK_OPTIONS, type MaskPolicy } from "../core/masking.ts";
import { PRIVACY_OPTIONS } from "../core/privacy.ts";
import { createPricer } from "../core/pricing.ts";
import { stateDir as defaultStateDir } from "../core/store.ts";
import { HarnessError, isKnownAgent, type AgentAdapter } from "../core/types.ts";
import type { Pricer } from "../core/pricing.ts";
import { loadCatalog, reportCatalogIssues, resolveRunAgent, type CustomRunFlags } from "./custom-agents.ts";
import { maskPolicyFor, noteMasked, notePrivacy, writeMaskPreview } from "./mask-cli.ts";
import { annotateRunRecord, readRawRunRecord, type JudgeRequest } from "./trials.ts";

/** `ach run` flags that turn on (and tune) the judge. */
export const RUN_JUDGE_OPTIONS = {
  judge: { type: "string" },
  "judge-agent": { type: "string" },
  "judge-model": { type: "string" },
  "judge-retries": { type: "string" },
  "judge-max-tokens": { type: "string" },
  "judge-wall-ms": { type: "string" },
  threshold: { type: "string" },
  weight: { type: "string" },
} as const;

export interface JudgeLimitFlags {
  retries?: string | undefined;
  maxTokens?: string | undefined;
  wallMs?: string | undefined;
  threshold?: string | undefined;
  weight?: string | undefined;
}

function nonNegInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new HarnessError(`${flag} expects an integer >= 0, got '${raw}'`, "USAGE");
  return n;
}

function posInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new HarnessError(`${flag} expects a positive integer, got '${raw}'`, "USAGE");
  return n;
}

function unit(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n) || n < 0 || n > 1) throw new HarnessError(`${flag} expects a number from 0 to 1, got '${raw}'`, "USAGE");
  return n;
}

/** Validate the numeric judge flags up front (before any agent launches). */
export function parseJudgeLimits(f: JudgeLimitFlags, names: { retries: string; maxTokens: string; wallMs: string }) {
  return {
    retries: nonNegInt(f.retries, names.retries) ?? DEFAULT_JUDGE_RETRIES,
    maxTokens: posInt(f.maxTokens, names.maxTokens) ?? DEFAULT_JUDGE_MAX_TOKENS,
    wallMs: posInt(f.wallMs, names.wallMs) ?? DEFAULT_JUDGE_WALL_MS,
    threshold: unit(f.threshold, "--threshold"),
    weight: unit(f.weight, "--weight"),
  };
}

/** Read and parse a rubric file (usage error when missing or empty of criteria). */
export function readRubric(file: string): { text: string; path: string } {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new HarnessError(`cannot read --rubric '${file}': ${e instanceof Error ? e.message : String(e)}`, "USAGE");
  }
  try {
    parseRubric(text);
  } catch (e) {
    throw new HarnessError(`${file}: ${e instanceof Error ? e.message : String(e)}`, "USAGE");
  }
  return { text, path: file };
}

/** The adapter registry for the judge agent: built-ins plus a custom template or agents.d descriptor. */
export async function judgeAdapters(agent: string, flags: CustomRunFlags = {}): Promise<{ adapters: Record<string, AgentAdapter>; pricer: Pricer }> {
  const catalog = isKnownAgent(agent) ? null : loadCatalog();
  if (catalog) reportCatalogIssues(catalog);
  const custom = resolveRunAgent(agent, flags, catalog ?? { descriptors: [], errors: [], warnings: [] });
  const base = await defaultAdapters();
  const pricer = createPricer();
  return {
    adapters: custom.adapter ? { ...base, [agent]: custom.adapter } : base,
    pricer: custom.wrapPricer ? custom.wrapPricer(pricer) : pricer,
  };
}

/**
 * `ach run --judge <rubric>`: build the runOnce judge request, or undefined
 * without --judge. The tuning flags without --judge are a usage error, and
 * --weight without --verify too (there is nothing to blend).
 */
export async function runJudgeRequest(v: Record<string, unknown>, hasVerify: boolean): Promise<JudgeRequest | undefined> {
  const str = (k: string): string | undefined => (typeof v[k] === "string" ? (v[k] as string) : undefined);
  const rubricFile = str("judge");
  const tuning = Object.keys(RUN_JUDGE_OPTIONS).filter((k) => k !== "judge" && v[k] !== undefined);
  if (rubricFile === undefined) {
    if (tuning.length > 0) throw new HarnessError(`${tuning.map((k) => `--${k}`).join(", ")} require${tuning.length === 1 ? "s" : ""} --judge <rubric.md>`, "USAGE");
    return undefined;
  }
  if (rubricFile.trim() === "") throw new HarnessError("--judge expects a rubric file", "USAGE");
  if (v.weight !== undefined && !hasVerify) throw new HarnessError("--weight blends the judge with --verify; it requires --verify '<cmd>'", "USAGE");
  const limits = parseJudgeLimits(
    { retries: str("judge-retries"), maxTokens: str("judge-max-tokens"), wallMs: str("judge-wall-ms"), threshold: str("threshold"), weight: str("weight") },
    { retries: "--judge-retries", maxTokens: "--judge-max-tokens", wallMs: "--judge-wall-ms" },
  );
  const rubric = readRubric(rubricFile);
  const agent = str("judge-agent") ?? DEFAULT_JUDGE_AGENT;
  const { adapters, pricer } = await judgeAdapters(agent);
  const mask = maskPolicyFor("judge", {});
  const model = str("judge-model");
  return {
    rubric,
    adapters,
    pricer,
    agent,
    ...(model !== undefined ? { model } : {}),
    retries: limits.retries,
    maxTokens: limits.maxTokens,
    wallMs: limits.wallMs,
    mask,
    ...(limits.threshold !== undefined ? { threshold: limits.threshold } : {}),
    ...(limits.weight !== undefined ? { weight: limits.weight } : {}),
    onPreview: (findings) => {
      writeMaskPreview("judge transcript", findings, process.stderr);
      process.stderr.write("[judge] mask preview: no judge was launched\n");
    },
  };
}

/** Criterion lines under the judge line of a summary. */
export function formatJudgeBlock(j: JudgeResult): string {
  const lines = [formatJudgeLine(j)];
  if (j.status === "scored") {
    for (const [name, s] of Object.entries(j.criteria ?? {})) lines.push(`  ${s.toFixed(2)}  ${name} (weight ${j.weights[name] ?? 1})`);
    if (j.summary !== undefined && j.summary !== "") lines.push(`  summary: ${j.summary}`);
  }
  return lines.join("\n");
}

export const JUDGE_USAGE = `ach judge <runId> --rubric rubric.md [--agent claude] [--model M]
          [--judge-retries 2] [--max-tokens 200000] [--wall-ms 300000]
          [--threshold T] [--weight W] [--template '<cmd>'] [--mask ...] [--privacy ...] [--json]
  Grades a recorded run against a markdown rubric with an LLM judge (#50).
  The judge is an ordinary metered ach run (its own RunRecord, workflow
  "judge", parentRunId = the judged run) launched in an empty temp dir with
  the run's transcript in its prompt (masked by the "judge" mask sink).
  It must reply with JSON {"criteria": {"<name>": 0.0-1.0}, "summary": "..."};
  an invalid reply is retried up to --judge-retries times, then recorded as
  judge.status "error" with no score. Writes RunRecord.judge (score,
  criteria, summary, judgeRunId, model) and RunRecord.outcome: the judge
  score, or with a recorded --verify verdict W x judge + (1 - W) x verify
  (default W ${DEFAULT_JUDGE_WEIGHT}). A recorded checker that failed always
  sets outcome.pass false, whatever the score; otherwise --threshold sets it.
  --max-tokens and --wall-ms cap the whole judge call, every attempt included.
  Rubric items: '- name: what good looks like (weight 2)'; weight defaults to 1.
  exit 0: scored, checker not failed (and passed, with --threshold) · 1: judge error,
  failed checker, or below threshold`;

export async function cmdJudge(rest: string[]): Promise<number> {
  const args = parseArgs({
    args: rest,
    options: {
      rubric: { type: "string" },
      agent: { type: "string" },
      model: { type: "string" },
      "judge-retries": { type: "string" },
      "max-tokens": { type: "string" },
      "wall-ms": { type: "string" },
      threshold: { type: "string" },
      weight: { type: "string" },
      template: { type: "string" },
      "prompt-stdin": { type: "boolean", default: false },
      "template-shell": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      ...MASK_OPTIONS,
      ...PRIVACY_OPTIONS,
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
  });
  if (args.values.help) {
    process.stdout.write(JUDGE_USAGE + "\n");
    return 0;
  }
  const runId = args.positionals[0];
  if (runId === undefined || args.positionals.length !== 1) throw new HarnessError("judge requires exactly one <runId>", "USAGE");
  const rubricFile = args.values.rubric;
  if (rubricFile === undefined || rubricFile.trim() === "") throw new HarnessError("judge requires --rubric <rubric.md>", "USAGE");
  const limits = parseJudgeLimits(
    { retries: args.values["judge-retries"], maxTokens: args.values["max-tokens"], wallMs: args.values["wall-ms"], threshold: args.values.threshold, weight: args.values.weight },
    { retries: "--judge-retries", maxTokens: "--max-tokens", wallMs: "--wall-ms" },
  );
  const rubric = readRubric(rubricFile);
  const mask: MaskPolicy = maskPolicyFor("judge", args.values);

  const dir = defaultStateDir();
  const target = readRawRunRecord(dir, runId);
  if (target === null) throw new HarnessError(`no run record '${runId}' under ${dir}/runs`, "NOT_FOUND");
  if (target.workflow === "judge") throw new HarnessError(`run '${runId}' is itself a judge run; judge the run it graded (${String(target.metadata?.judgeOf ?? "unknown")})`, "USAGE");
  if (limits.weight !== undefined && target.verify === undefined) {
    throw new HarnessError(`--weight blends the judge with the run's --verify verdict, and run '${runId}' has none`, "USAGE");
  }
  const agent = args.values.agent ?? DEFAULT_JUDGE_AGENT;
  const { adapters, pricer } = await judgeAdapters(agent, {
    ...(args.values.template !== undefined ? { template: args.values.template } : {}),
    "prompt-stdin": args.values["prompt-stdin"],
    "template-shell": args.values["template-shell"],
  });

  const r = await runJudge({
    stateDir: dir,
    target,
    rubric,
    adapters,
    pricer,
    agent,
    ...(args.values.model !== undefined ? { model: args.values.model } : {}),
    retries: limits.retries,
    maxTokens: limits.maxTokens,
    wallMs: limits.wallMs,
    mask,
  });
  if (r.kind === "preview") {
    writeMaskPreview(`run ${runId} transcript`, r.maskFindings);
    return 0;
  }
  if (mask.mode === "all") noteMasked(`run ${runId} transcript`, r.maskFindings);
  notePrivacy(`run ${runId} transcript`, mask.privacy?.mode ?? "off");
  const judge = r.judge;
  const outcome = computeOutcome(judge, target.verify, {
    ...(limits.threshold !== undefined ? { threshold: limits.threshold } : {}),
    ...(limits.weight !== undefined ? { weight: limits.weight } : {}),
  });
  if (!annotateRunRecord(dir, runId, { judge, outcome })) {
    throw new HarnessError(`could not write the judge verdict to run record '${runId}'`, "IO");
  }
  if (args.values.json) {
    process.stdout.write(JSON.stringify({ runId, judge, outcome }, null, 2) + "\n");
  } else {
    process.stdout.write(`run        ${runId}\n${formatJudgeBlock(judge)}\n${formatOutcomeScoreLine(outcome)}\n`);
  }
  return judge.status === "scored" && outcome.pass !== false ? 0 : 1;
}

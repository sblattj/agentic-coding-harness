// `ach bakeoff` (#281): the plan file. A zod mirror of BakeoffPlan (types.ts,
// frozen) plus the run-major cell order the engine walks.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

import { EFFORT_LEVELS, HarnessError } from "../core/types.ts";
import type { BakeoffPlan, BuilderSpec, CellId, MethodSpec } from "./types.ts";

const ID_RE = /^[A-Za-z0-9._-]+$/;
const IdSchema = z.string().regex(ID_RE, { error: "id must match [A-Za-z0-9._-]+ (no ':', it separates cellId parts)" });
const EffortSchema = z.enum(EFFORT_LEVELS);

const MethodSchema = z
  .object({
    id: IdSchema,
    label: z.string().optional(),
    version: z.string().optional(),
    versionCmd: z.string().min(1).optional(),
    init: z.string().min(1).optional(),
    preamble: z.string(),
    traceGlobs: z.array(z.string()).optional(),
    traceWords: z.array(z.string()).optional(),
    markers: z.array(z.string().min(1)).optional(),
  })
  .strict();

const BuilderSchema = z
  .object({
    id: IdSchema,
    agent: z.string().min(1),
    model: z.string().min(1).optional(),
    effort: EffortSchema.optional(),
    extraArgs: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export const BakeoffPlanSchema = z
  .object({
    experiment: z.string().min(1),
    base: z
      .object({
        repo: z.string().min(1),
        sha: z.string().regex(/^[0-9a-f]{40}$/, { error: "base.sha must be a full 40-char lowercase hex SHA" }),
        setup: z.string().min(1).optional(),
      })
      .strict(),
    contract: z
      .object({
        issue: z.number().int().positive().optional(),
        title: z.string().min(1),
        promptFile: z.string().min(1),
        acceptanceCmd: z.string().min(1),
        smokeCmd: z.string().min(1).optional(),
        scoreTimeoutMs: z.number().int().positive().optional(),
      })
      .strict(),
    methods: z.array(MethodSchema).min(1),
    builders: z.array(BuilderSchema).min(1),
    runs: z.number().int().min(1),
    wallMinutes: z.number().positive(),
    retries: z.number().int().min(0).optional(),
    parallel: z.number().int().min(1).optional(),
    parallelBy: z.literal("agent").optional(),
    maxTokens: z.number().int().min(1).optional(),
    judge: z
      .object({
        agent: z.string().min(1),
        model: z.string().min(1).optional(),
        effort: EffortSchema.optional(),
        wallMinutes: z.number().positive().optional(),
      })
      .strict(),
    globalWatch: z.array(z.string().min(1)).optional(),
    watch: z
      .object({
        /** Globs (`~/...` or absolute) dropped before classifying; replaces the default ["~/.claude/skills/synced/**"]. */
        ignore: z.array(z.string().min(1)).optional(),
        /** true: every global change is contamination (the pre-classifier behaviour). */
        strict: z.boolean().optional(),
      })
      .strict()
      .optional(),
    sandbox: z.enum(["auto", "seatbelt", "home", "off"]).optional(),
    outDir: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    for (const [key, list] of [["methods", p.methods], ["builders", p.builders]] as const) {
      const seen = new Set<string>();
      for (const item of list) {
        if (seen.has(item.id)) ctx.addIssue({ code: "custom", path: [key], message: `duplicate ${key.slice(0, -1)} id '${item.id}'` });
        seen.add(item.id);
      }
    }
  });

/** Validate a parsed plan object. Paths are left as given (see loadPlan). Throws HarnessError USAGE (exit 2). */
export function parsePlan(input: unknown, source = "plan"): BakeoffPlan {
  const r = BakeoffPlanSchema.safeParse(input);
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.length > 0 ? i.path.join(".") : "(root)"}: ${i.message}`).join("; ");
    throw new HarnessError(`bakeoff ${source}: ${msg}`, "USAGE", 2);
  }
  return r.data as BakeoffPlan;
}

/**
 * Read + validate a plan file. contract.promptFile and outDir are resolved
 * against the plan file's directory; outDir defaults to
 * `<plan dir>/<experiment>-out`. A local base.repo path is resolved too.
 */
export function loadPlan(planPath: string): BakeoffPlan {
  const abs = path.resolve(planPath);
  let raw: string;
  try {
    raw = fs.readFileSync(abs, "utf8");
  } catch (e) {
    throw new HarnessError(`bakeoff: cannot read plan ${abs}: ${e instanceof Error ? e.message : String(e)}`, "USAGE", 2);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new HarnessError(`bakeoff: plan ${abs} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`, "USAGE", 2);
  }
  const plan = parsePlan(json, abs);
  const dir = path.dirname(abs);
  const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(plan.base.repo) || /^[^/]+@[^:]+:/.test(plan.base.repo);
  return {
    ...plan,
    base: { ...plan.base, repo: isUrl ? plan.base.repo : path.resolve(dir, plan.base.repo) },
    contract: { ...plan.contract, promptFile: path.resolve(dir, plan.contract.promptFile) },
    outDir: path.resolve(dir, plan.outDir ?? `${plan.experiment.replace(/[^A-Za-z0-9._-]/g, "-")}-out`),
  };
}

export interface PlannedCell {
  cellId: CellId;
  method: MethodSpec;
  builder: BuilderSpec;
  run: number;
}

export function cellIdOf(method: string, builder: string, run: number): CellId {
  return `${method}:${builder}:run${run}`;
}

/** Cell dir name: the cellId with ':' replaced by '_'. */
export function cellDirName(cellId: CellId): string {
  return cellId.replace(/:/g, "_");
}

/**
 * Every cell, run-major: run 1 of every method x builder, then run 2, ...
 * so a matrix stopped part-way still covers every combination once.
 */
export function planCells(plan: BakeoffPlan): PlannedCell[] {
  const out: PlannedCell[] = [];
  for (let run = 1; run <= plan.runs; run++) {
    for (const method of plan.methods) {
      for (const builder of plan.builders) {
        out.push({ cellId: cellIdOf(method.id, builder.id, run), method, builder, run });
      }
    }
  }
  return out;
}

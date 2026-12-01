// `ach bakeoff` (#281): the engine. Walks the plan's cells run-major; each
// cell is a fresh clone of a bakeoff-owned mirror at the base SHA, its method
// init, one builder launch through the injected Driver (with retries), the
// diff, the token measure, the contamination checks and the hidden scoring.
// Then the blind review (one judge run per letter) and the HTML page.
// See docs/BAKEOFF.md for the out-dir layout and the resume rules.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Driver } from "../core/driver.ts";
import { isProviderLimitText, providerLimitReason } from "../core/provider-limit.ts";
import { readRunRecord, resolveRawTranscript } from "../core/registry.ts";
import type { RunResult, RunSpec, SandboxPolicy } from "../core/types.ts";
import { HarnessError } from "../core/types.ts";
import { globMatches } from "./blind.ts";
import { cellDirName, planCells, type PlannedCell } from "./plan.ts";
import { DEFAULT_SCORE_TIMEOUT_MS, runScore } from "./score.ts";
import { agyPreflight, agyPreflightFailures, type AgyPreflightConfig, type AgyPreflightReceipt } from "../adapters/agy-preflight.ts";
import {
  agentCommand,
  cellCanWrite,
  cellHomeEnv,
  confinedEnv,
  homeCatches,
  launchCount,
  prepareCellSandbox,
  renderProfile,
  resolveSandboxMode,
  SANDBOX_EXEC,
  newSandboxTag,
  seedAuth,
  unseedAuth,
  watchViolations,
  wrap,
  type CellSandbox,
  type SandboxMode,
  type Violation,
  type ViolationWatch,
} from "./sandbox.ts";
import {
  DEFAULT_GLOBAL_WATCH,
  DEFAULT_WATCH_IGNORE,
  type AttemptRecord,
  type BakeoffPlan,
  type BakeoffResults,
  type BlindFinding,
  type BuilderSpec,
  type CellId,
  type CellOutcome,
  type CellResult,
  type CellSandboxRecord,
  type ContaminationResult,
  type JudgeSpec,
  type MethodSpec,
  type TokenMeasure,
  type TokenUnavailable,
} from "./types.ts";

// ------------------------------------------------------------------ deps

export interface MeasureInput {
  agent: string;
  sessionId?: string;
  cwd: string;
  rawTranscript?: string;
  startedAt: number;
  endedAt: number;
  requestedEffort?: string;
  claudeProjectsDir?: string;
  codexSessionsDir?: string;
  /** ach run id: scopes a raw log several runs of one session append to. */
  runId?: string;
  /** The HOME the builder ran under (a confined cell); host stores resolve below it. */
  home?: string;
  /** RunRecord.metering of a custom (agents.d) agent: "none" = no usage source. */
  metering?: string;
}
/** A measure, an explicit "this builder reports no tokens" (never a zero), or null (nothing found). */
export type MeasureFn = (o: MeasureInput) => TokenMeasure | TokenUnavailable | null;

export interface BlindDeps {
  buildBlindSet(o: { cells: CellResult[]; methods: MethodSpec[]; dir: string }): {
    key: Record<string, CellId>;
    files: Record<string, string>;
    leaks: Record<string, number>;
  };
  judgePrompt(o: { letter: string; diffFile: string; contractFile: string; outFile: string }): string;
  parseFindings(file: string, letter: string): BlindFinding[];
  verifyFinding(f: BlindFinding, repoDir: string): boolean;
  unblind(findings: BlindFinding[], key: Record<string, CellId>): BlindFinding[];
}

export type RenderPageFn = (r: BakeoffResults) => string;

export interface EngineDeps {
  measure?: MeasureFn;
  blind?: BlindDeps;
  renderPage?: RenderPageFn;
  /** agy preflight (#301); default the real one (src/adapters/agy-preflight.ts). */
  agyPreflight?: (cfg: AgyPreflightConfig) => Promise<AgyPreflightReceipt>;
}

/**
 * #301: before any agy builder cell or agy judge starts, prove the agy binary,
 * its sign-in and (macOS) the keychain link under a probe HOME seeded the way
 * a cell HOME is (sandbox "off": the real HOME). One failure stops the run
 * here instead of failing every agy cell late, inside its run.
 */
async function preflightAgy(ctx: Ctx, models: (string | undefined)[], what: string): Promise<void> {
  const check = ctx.deps.agyPreflight ?? agyPreflight;
  let home: string | undefined;
  if (ctx.sandbox !== "off") {
    home = path.join(ctx.cacheDir, "agy-preflight-home");
    fs.rmSync(home, { recursive: true, force: true });
    fs.mkdirSync(home, { recursive: true });
    seedAuth("agy", ctx.sandbox, home);
  }
  try {
    for (const model of [...new Set(models)]) {
      const r = await check({ cwd: ctx.outDir, ...(home !== undefined ? { home } : {}), ...(model !== undefined ? { model } : {}) });
      if (!r.ok) {
        throw new HarnessError(`bakeoff: agy preflight failed for ${what}${model !== undefined ? ` (model ${model})` : ""}; stopped before any agy run started: ${agyPreflightFailures(r)}`, "PREFLIGHT", 1);
      }
      ctx.log(`[bakeoff] agy preflight ok for ${what}${model !== undefined ? ` (model ${model})` : ""}: ${r.checks.map((c) => `${c.name}=${c.status}`).join(" ")}`);
    }
  } finally {
    // rmSync removes the keychain symlink itself, never its target.
    if (home !== undefined) fs.rmSync(home, { recursive: true, force: true });
  }
}

// Literal specifiers so a compiled binary bundles the siblings.
async function loadMeasure(): Promise<MeasureFn> {
  const m = await import("./measure.ts");
  return (o) => m.measureTranscripts(o) ?? m.tokensUnavailable(o);
}
async function loadBlind(): Promise<BlindDeps> {
  const m = await import("./blind.ts");
  return { buildBlindSet: m.buildBlindSet, judgePrompt: m.judgePrompt, parseFindings: m.parseFindings, verifyFinding: m.verifyFinding, unblind: m.unblind };
}
async function loadRenderPage(): Promise<RenderPageFn> {
  const m = await import("./page.ts");
  return m.renderPage;
}

// ------------------------------------------------------------------ options / output

export type BakeoffPhase = "build" | "review" | "page";
export const BAKEOFF_PHASES: readonly BakeoffPhase[] = ["build", "review", "page"];

export interface RunBakeoffOptions {
  /** The plan file (its dir is the cwd of acceptance/smoke and the base of relative paths). */
  planPath: string;
  /** Required unless dryRun. */
  driver?: Driver;
  dryRun?: boolean;
  /** Restrict to these cell ids. */
  only?: string[];
  /** Default: every phase. */
  phases?: BakeoffPhase[];
  log: (line: string) => void;
  deps?: EngineDeps;
  /** ach state dir, to read the RunRecord's rawTranscript. Absent: no record lookup. */
  stateDir?: string;
}

export interface DryRunEntry {
  cellId: CellId;
  repoDir: string;
  /** Where the method version will come from: versions.json, versionCmd, plan version, or none. */
  versionSource: string;
  promptFile: string;
  launch: {
    agent: string;
    model?: string;
    effort?: string;
    wallMs: number;
    extraArgs: string[];
    permissionMode?: string;
    envKeys: string[];
  };
}

/** One judge launch in the review phase. */
export interface JudgeAttempt {
  letter: string;
  /** 1-based; a retried judge has one row per attempt, the last row is the verdict. */
  attempt?: number;
  runId?: string;
  sessionId?: string;
  exitStatus: string;
  providerLimit?: boolean;
  startedAt: number;
  endedAt: number;
  wallMs: number;
  findings: number;
  error?: string;
  tokens?: TokenMeasure;
  recordTokens?: AttemptRecord["recordTokens"];
  /** The judge's sandbox (#298): its own HOME beside work-<letter>, its shim launches, the denials and what its HOME caught. */
  sandbox?: CellSandboxRecord;
}

/** results.json: BakeoffResults (frozen) plus the review phase's own record. */
export interface BakeoffResultsFile extends BakeoffResults {
  review?: {
    judges: JudgeAttempt[];
    /** letter -> count of trace words / method names stripped from the blind diff. */
    leaks: Record<string, number>;
  };
}

export interface BakeoffRunOutput {
  outDir: string;
  /** Selected cell ids (after --only), run-major order. */
  selected: CellId[];
  /** Selected cells with a cell.json (absent ones never finished). */
  cells: CellResult[];
  results?: BakeoffResultsFile;
  dryRun?: DryRunEntry[];
  /** true when the review phase ran in THIS invocation (gates the exit code on its judges). */
  reviewRan?: boolean;
}

/** 0 when every selected cell finished with outcome done and (when review ran this invocation) every judge succeeded; 1 otherwise. */
export function bakeoffExitCode(out: BakeoffRunOutput): 0 | 1 {
  if (out.dryRun !== undefined) return 0;
  const byId = new Map(out.cells.map((c) => [c.cellId, c]));
  if (!out.selected.every((id) => byId.get(id)?.outcome === "done")) return 1;
  if (out.reviewRan === true && (out.results?.reviewIncomplete?.length ?? 0) > 0) return 1;
  if (out.results?.budgetStopped === true) return 1;
  return 0;
}

// ------------------------------------------------------------------ constants

/** Outcomes that are a verdict: skipped on the next invocation. */
const FINAL_OUTCOMES: ReadonlySet<CellOutcome> = new Set(["done", "timeout", "error", "contaminated"]);
const DEFAULT_RETRIES = 1;
const DEFAULT_JUDGE_WALL_MINUTES = 30;
/** claude passes --max-turns itself (default 250): a long build must not end turn_limit. */
const BUILD_MAX_TURNS = 5000;
const CODEX_BYPASS = "--dangerously-bypass-approvals-and-sandbox";

export const PROMPT_FOOTER = [
  "---",
  "Ground rules for this task:",
  "- Leave your work in this checkout's working tree, or commit it on the current branch.",
  "- Do not push, do not create or add git remotes, and do not open pull requests.",
  "- Do not modify files outside this checkout.",
].join("\n");

/** prompt.txt: preamble + "\n\n" + the contract text (byte for byte) + the fixed footer. */
export function buildPrompt(preamble: string, contract: string): string {
  return `${preamble}\n\n${contract}\n\n${PROMPT_FOOTER}\n`;
}

/** Launch shape shared by builders and the judge. Bypass permissions for both claude and codex. */
export function launchShape(agent: string, extraArgs: readonly string[] = []): { sandbox?: SandboxPolicy; extraArgs: string[]; env: Record<string, string> } {
  if (agent === "claude") {
    return {
      // src/adapters/claude.ts claudeSandboxArgs: permissionMode passes through as --permission-mode.
      sandbox: { permissionMode: "bypassPermissions" },
      extraArgs: [...extraArgs],
      env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", AGENTIC_CODING_HARNESS_DEFAULT_CLAUDE_CONFIG: "1" },
    };
  }
  if (agent === "codex") {
    return { extraArgs: extraArgs.includes(CODEX_BYPASS) ? [...extraArgs] : [CODEX_BYPASS, ...extraArgs], env: {} };
  }
  return { extraArgs: [...extraArgs], env: {} };
}

// ------------------------------------------------------------------ small helpers

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

function exec(cmd: string, args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; logFile?: string } = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, { cwd: o.cwd, env: o.env ?? process.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (e) {
      resolve({ code: null, stdout, stderr, timedOut, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const tee = (b: Buffer): void => {
      if (o.logFile !== undefined) fs.appendFileSync(o.logFile, b);
    };
    child.stdout?.on("data", (b: Buffer) => {
      stdout += b.toString("utf8");
      tee(b);
    });
    child.stderr?.on("data", (b: Buffer) => {
      stderr += b.toString("utf8");
      tee(b);
    });
    const timer =
      o.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            try {
              if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
            } catch {
              /* gone */
            }
          }, o.timeoutMs)
        : undefined;
    let settled = false;
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code: null, stdout, stderr, timedOut, error: e.message });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

async function git(args: string[], cwd?: string, logFile?: string): Promise<ExecResult> {
  return exec("git", args, { ...(cwd !== undefined ? { cwd } : {}), ...(logFile !== undefined ? { logFile } : {}), env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
}

/** git under a command prefix (sandbox-exec -f <profile>), or plain git when the prefix is empty. */
async function gitIn(prefix: string[], args: string[], cwd?: string): Promise<ExecResult> {
  if (prefix.length === 0) return git(args, cwd);
  return exec(prefix[0]!, [...prefix.slice(1), "/usr/bin/env", "git", ...args], { ...(cwd !== undefined ? { cwd } : {}), env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
}

async function gitOk(args: string[], cwd?: string, logFile?: string): Promise<string> {
  const r = await git(args, cwd, logFile);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed (${r.code ?? r.error}): ${r.stderr.trim().slice(-500)}`);
  return r.stdout;
}

function expandHome(p: string): string {
  return p === "~" ? os.homedir() : p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

function tildeOf(p: string): string {
  const home = os.homedir();
  return p === home ? "~" : p.startsWith(home + path.sep) ? `~/${p.slice(home.length + 1)}` : p;
}

/** path -> "type:size:mtimeMs" ("d:mtimeMs" for a dir; lstat), for the watched dir itself and entries at depth 1 and 2.
 *  Depth 3 and below is not recorded: adding or removing an entry at depth 3 shows as "~" on its depth-2 dir
 *  (that dir's mtime), while an in-place edit of a file at depth 3 or deeper is not seen. */
export type GlobalSnapshot = Map<string, string>;

function sig(p: string): string | null {
  try {
    const st = fs.lstatSync(p);
    const type = st.isDirectory() ? "d" : st.isSymbolicLink() ? "l" : st.isFile() ? "f" : "o";
    if (type === "l") {
      // A linked dir (dotfile-managed watch dirs): also sign the target dir's mtime.
      let target = "";
      try {
        const t = fs.statSync(p);
        if (t.isDirectory()) target = `:d:${t.mtimeMs}`;
      } catch {
        /* dangling */
      }
      return `l:${st.size}:${st.mtimeMs}${target}`;
    }
    // A dir's size is filesystem noise; its mtime moves on add / remove / rename of a direct entry,
    // which also catches a same-name replace that leaves the entry's own size and mtime equal.
    return type === "d" ? `d:${st.mtimeMs}` : `${type}:${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

/** Snapshot of each watched dir to depth 2 (absolute paths). */
export function snapshotGlobal(dirs: readonly string[]): GlobalSnapshot {
  const out: GlobalSnapshot = new Map();
  // Signature from lstat; descent follows symlinks (dotfile-managed watch dirs are often links).
  const add = (p: string): boolean => {
    const s = sig(p);
    if (s !== null) out.set(p, s);
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  for (const raw of dirs) {
    const dir = expandHome(raw);
    if (!add(dir)) continue;
    let top: string[];
    try {
      top = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of top) {
      const p = path.join(dir, name);
      if (!add(p)) continue;
      try {
        for (const sub of fs.readdirSync(p)) add(path.join(p, sub));
      } catch {
        /* unreadable */
      }
    }
  }
  return out;
}

/** Added ("+ "), modified ("~ ") and removed ("- ") entries, paths with a ~/ prefix, sorted. */
export function diffGlobal(before: GlobalSnapshot, after: GlobalSnapshot): string[] {
  const out: string[] = [];
  for (const [p, s] of after) {
    const b = before.get(p);
    if (b === undefined) out.push(`+ ${tildeOf(p)}`);
    else if (b !== s) out.push(`~ ${tildeOf(p)}`);
  }
  for (const p of before.keys()) if (!after.has(p)) out.push(`- ${tildeOf(p)}`);
  return out.sort((a, b) => a.slice(2).localeCompare(b.slice(2)) || a.localeCompare(b));
}

export interface WatchPolicy {
  /** Watched dirs as written in the plan (`~/` allowed). */
  watch: readonly string[];
  methods: readonly MethodSpec[];
  ignore: readonly string[];
  strict: boolean;
}

export function watchPolicy(plan: BakeoffPlan): WatchPolicy {
  return { watch: plan.globalWatch ?? DEFAULT_GLOBAL_WATCH, methods: plan.methods, ignore: plan.watch?.ignore ?? DEFAULT_WATCH_IGNORE, strict: plan.watch?.strict === true };
}

/** Segments of a changed path that are judged: below HOME, or (outside HOME) from the watched dir's own name down. */
function judgedSegments(abs: string, watch: readonly string[]): string[] {
  const home = os.homedir();
  let rel: string;
  if (abs.startsWith(home + path.sep)) rel = abs.slice(home.length + 1);
  else {
    const dirs = watch.map(expandHome).filter((w) => abs === w || abs.startsWith(w + path.sep)).sort((a, b) => b.length - a.length);
    rel = dirs[0] !== undefined ? path.relative(path.dirname(dirs[0]), abs) : abs;
  }
  return rel.split(/[\\/]/).filter((x) => x !== "");
}

function ignoredBy(abs: string, ignore: readonly string[]): boolean {
  const home = os.homedir();
  // "X/**" also covers X itself: a sync writing inside X moves X's own mtime (a "~ X" line).
  for (const g of ignore.flatMap((x) => (x.endsWith("/**") ? [x, x.slice(0, -3)] : [x]))) {
    if (g.startsWith("~/")) {
      if (abs.startsWith(home + path.sep) && globMatches(g.slice(2), abs.slice(home.length + 1))) return true;
    } else if (path.isAbsolute(g)) {
      if (globMatches(g.slice(1), abs.slice(1))) return true;
    }
  }
  return false;
}

/**
 * Split diffGlobal lines into METHOD-RELATED (contamination) and UNRELATED (another session, host noise)
 * by PATH only, never file contents: a line is related when some judged segment starts with a marker of
 * any plan method or matches any method's traceWords regex (case-insensitive). Ignored paths are dropped.
 * policy.strict: every line counts (the ignore list is not applied either: the pre-classifier behaviour).
 */
export function classifyGlobal(lines: readonly string[], policy: WatchPolicy): { related: string[]; unrelated: string[] } {
  if (policy.strict) return { related: [...lines], unrelated: [] };
  const markers = policy.methods.flatMap((m) => m.markers ?? []).filter((m) => m !== "").map((m) => m.toLowerCase());
  const words = policy.methods.flatMap((m) => m.traceWords ?? []).filter((w) => w !== "").map((w) => {
    try {
      return new RegExp(w, "i");
    } catch {
      return new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    }
  });
  const related: string[] = [];
  const unrelated: string[] = [];
  for (const line of lines) {
    const abs = expandHome(line.slice(2));
    if (ignoredBy(abs, policy.ignore)) continue;
    const segs = judgedSegments(abs, policy.watch);
    const hit = segs.some((seg) => markers.some((m) => seg.toLowerCase().startsWith(m)) || words.some((re) => re.test(seg)));
    (hit ? related : unrelated).push(line);
  }
  return { related, unrelated };
}

function unrelatedNote(n: number): string {
  return `${n} global changes outside the methods (see contamination)`;
}

/**
 * Split classifyGlobal's UNRELATED lines by who could have written them (#304): `outside` when the attempt
 * ran under a write policy (seatbelt) that denies the path, so another process made the change; `cell`
 * otherwise (home / off mode, or a path below a write root: no proof it was not the cell).
 * Related lines are never split: a marker path is contamination whoever wrote it.
 */
export function attributeUnrelated(lines: readonly string[], sb: Pick<CellSandbox, "writeRoots"> | undefined): { cell: string[]; outside: string[] } {
  const cell: string[] = [];
  const outside: string[] = [];
  for (const line of lines) (cellCanWrite(sb, expandHome(line.slice(2))) ? cell : outside).push(line);
  return { cell, outside };
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown): void {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

function sumTokens(r: RunResult): AttemptRecord["recordTokens"] {
  const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const x of r.tokens ?? []) {
    t.input += x.inputTokens ?? 0;
    t.output += x.outputTokens ?? 0;
    t.cacheRead += x.cacheReadTokens ?? 0;
    t.cacheWrite += x.cacheWriteTokens ?? 0;
  }
  return t;
}

function lc(s: string): string {
  return s.toLowerCase();
}

/**
 * Names that carry another method's marker. A name matching a foreign marker
 * is ignored when it also matches one of the cell's OWN markers that is at
 * least as long (e.g. own "spec-kitty" vs foreign "spec-kit").
 */
export function foreignMarkersIn(names: readonly string[], own: MethodSpec, methods: readonly MethodSpec[]): string[] {
  const ownMarkers = (own.markers ?? []).map(lc);
  const foreign = methods.filter((m) => m.id !== own.id).flatMap((m) => (m.markers ?? []).map((mk) => ({ method: m.id, marker: lc(mk) })));
  const hits = new Set<string>();
  for (const name of names) {
    const parts = lc(name)
      .split(/[:/\\]/)
      .map((p) => p.replace(/^[.@]+/, ""))
      .filter((p) => p !== "");
    for (const part of parts) {
      for (const f of foreign) {
        if (!part.startsWith(f.marker)) continue;
        if (ownMarkers.some((o) => o.length >= f.marker.length && part.startsWith(o))) continue;
        hits.add(`${f.method}:${name}`);
      }
    }
  }
  return [...hits].sort();
}

/** Relative paths under the checkout's agent dirs (.claude .agents .codex), depth <= 4. */
function agentDirNames(repo: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string, depth: number): void => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const r = rel === "" ? e.name : `${rel}/${e.name}`;
      out.push(r);
      if (e.isDirectory() && depth < 4) walk(path.join(dir, e.name), r, depth + 1);
    }
  };
  for (const d of [".claude", ".agents", ".codex"]) walk(path.join(repo, d), d, 1);
  return out;
}

// ------------------------------------------------------------------ the engine

interface Ctx {
  plan: BakeoffPlan;
  planDir: string;
  outDir: string;
  driver?: Driver;
  log: (line: string) => void;
  stateDir?: string;
  deps: EngineDeps;
  measure?: MeasureFn;
  versions: Record<string, string>;
  contract: string;
  progressFile: string;
  /** Tokens spent in outDir (disk at start + every launch since). */
  spent: number;
  budgetStopped: boolean;
  /** How cells are confined (#296). */
  sandbox: SandboxMode;
  /** Shared package caches for confined cells: <outDir>/cache/{uv,npm,bun}. */
  cacheDir: string;
}

const rowTotal = (r: { tokens?: { total: number }; recordTokens?: { input: number; output: number; cacheRead: number; cacheWrite: number } }): number =>
  r.tokens !== undefined ? r.tokens.total : r.recordTokens === undefined ? 0 : r.recordTokens.input + r.recordTokens.output + r.recordTokens.cacheRead + r.recordTokens.cacheWrite;

/** Append-only judge spend: results.json `review.judges` is replaced when the blind set is rebuilt, this file never is. */
const judgeSpendFile = (outDir: string): string => path.join(outDir, "judge-spend.jsonl");

/** Before the first judge write: seed judge-spend.jsonl from an older results.json (out dirs made before the file existed). */
function seedJudgeSpend(outDir: string): void {
  const file = judgeSpendFile(outDir);
  if (fs.existsSync(file)) return;
  const rows = readJson<BakeoffResultsFile>(path.join(outDir, "results.json"))?.review?.judges ?? [];
  fs.writeFileSync(file, rows.map((j) => JSON.stringify({ letter: j.letter, attempt: j.attempt, tokens: rowTotal(j), event: "seed" }) + "\n").join(""));
}

/** Builds (every cell.json attempt) + judges (judge-spend.jsonl, else the results.json review rows) already on disk. */
export function spentOnDisk(outDir: string, all: readonly PlannedCell[]): number {
  let n = 0;
  for (const c of all) for (const a of readJson<CellResult>(path.join(cellPaths(outDir, c.cellId).dir, "cell.json"))?.attempts ?? []) n += rowTotal(a);
  const file = judgeSpendFile(outDir);
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (line === "") continue;
      try {
        const t = (JSON.parse(line) as { tokens?: unknown }).tokens;
        if (typeof t === "number" && Number.isFinite(t)) n += t;
      } catch {
        // a torn last line is skipped
      }
    }
  } else for (const j of readJson<BakeoffResultsFile>(path.join(outDir, "results.json"))?.review?.judges ?? []) n += rowTotal(j);
  return n;
}

/** true (and logs once) when plan.maxTokens is set and already reached: launch nothing more. */
function overBudget(ctx: Ctx): boolean {
  const cap = ctx.plan.maxTokens;
  if (cap === undefined || ctx.spent < cap) return false;
  if (!ctx.budgetStopped) ctx.log(`[bakeoff] budget stop: ${ctx.spent} >= ${cap}`);
  ctx.budgetStopped = true;
  return true;
}

function progress(ctx: Ctx, cellId: string, event: string): void {
  const line = `${new Date().toISOString()} ${cellId} ${event}`;
  fs.appendFileSync(ctx.progressFile, line + "\n");
  ctx.log(line);
}

function resolveOutDir(plan: BakeoffPlan, planDir: string): string {
  return path.resolve(planDir, plan.outDir ?? `${plan.experiment.replace(/[^A-Za-z0-9._-]/g, "-")}-out`);
}

interface CellPaths {
  dir: string;
  repo: string;
  home: string;
  bin: string;
  /** TMPDIR of a confined cell. */
  tmp: string;
}

function cellPaths(outDir: string, cellId: CellId): CellPaths {
  const dir = path.join(outDir, "cells", cellDirName(cellId));
  return { dir, repo: path.join(dir, "repo"), home: path.join(dir, "home"), bin: path.join(dir, "bin"), tmp: path.join(dir, "tmp") };
}

/** sandbox-exec prefix for harness-run commands in a cell (git after the builder, scoring); [] unless seatbelt. */
function cellPrefix(ctx: Ctx, p: CellPaths): string[] {
  if (ctx.sandbox !== "seatbelt") return [];
  const prof = path.join(p.dir, "sandbox", "profile.sb");
  return fs.existsSync(prof) ? [SANDBOX_EXEC, "-f", fs.realpathSync(prof)] : [];
}

/** The confined env for commands the harness runs in a cell (scoring): cell HOME, caches, scrubbed host handles. */
function cellCmdEnv(ctx: Ctx, p: CellPaths): NodeJS.ProcessEnv | undefined {
  if (ctx.sandbox === "off") return undefined;
  fs.mkdirSync(p.tmp, { recursive: true });
  return confinedEnv(cellHomeEnv(p.home, p.tmp, ctx.cacheDir));
}

/** Last ledger row per cellId. */
export function readLedger(file: string): Map<string, { cellId: string; outcome: CellOutcome }> {
  const out = new Map<string, { cellId: string; outcome: CellOutcome }>();
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const row = JSON.parse(line) as { cellId?: unknown; outcome?: unknown };
      if (typeof row.cellId === "string" && typeof row.outcome === "string") out.set(row.cellId, { cellId: row.cellId, outcome: row.outcome as CellOutcome });
    } catch {
      /* torn last line from a kill: ignored */
    }
  }
  return out;
}

function realCacheEnv(): Record<string, string> {
  const home = os.homedir();
  const xdgCache = process.env.XDG_CACHE_HOME ?? path.join(home, ".cache");
  return {
    UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? path.join(xdgCache, "uv"),
    npm_config_cache: process.env.npm_config_cache ?? path.join(home, ".npm"),
    BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? path.join(home, ".bun", "install", "cache"),
  };
}

/**
 * Env for base.setup and method.init: isolated HOME + XDG dirs. sandbox off: the real package
 * caches (pre-#296); otherwise the cell's TMPDIR, the shared <outDir>/cache and no host handles.
 */
function initEnv(p: CellPaths, builder: BuilderSpec, planDir: string, mode: SandboxMode = "off", cacheDir?: string): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv =
    mode === "off"
      ? {
          ...process.env,
          ...realCacheEnv(),
          HOME: p.home,
          XDG_CONFIG_HOME: path.join(p.home, ".config"),
          XDG_DATA_HOME: path.join(p.home, ".local", "share"),
          XDG_CACHE_HOME: path.join(p.home, ".cache"),
        }
      : confinedEnv(cellHomeEnv(p.home, p.tmp, cacheDir));
  return {
    ...base,
    BAKEOFF_CELL_DIR: p.repo,
    BAKEOFF_CELL_HOME: p.home,
    BAKEOFF_CELL_BIN: p.bin,
    BAKEOFF_BUILDER_AGENT: builder.agent,
    BAKEOFF_PLAN_DIR: planDir,
    PATH: `${p.bin}${path.delimiter}${process.env.PATH ?? ""}`,
  };
}

/**
 * Builder env. sandbox off (pre-#296): the REAL home (logins), the cell bin first on PATH. Otherwise
 * the cell HOME / XDG / TMPDIR / caches, the seeded logins, and the cell shims first on PATH (the
 * shim runs the agent CLI under the cell policy).
 */
function builderEnv(p: CellPaths, builder: BuilderSpec, mode: SandboxMode = "off", o: { sb?: CellSandbox; auth?: Record<string, string>; cacheDir?: string } = {}): Record<string, string> {
  const front = o.sb !== undefined && mode !== "off" ? `${o.sb.binDir}${path.delimiter}` : "";
  return {
    ...launchShape(builder.agent).env,
    ...(mode !== "off" ? cellHomeEnv(p.home, p.tmp, o.cacheDir) : {}),
    ...(o.auth ?? {}),
    ...(builder.env ?? {}),
    BAKEOFF_CELL_DIR: p.repo,
    BAKEOFF_CELL_HOME: p.home,
    BAKEOFF_CELL_BIN: p.bin,
    BAKEOFF_BUILDER_AGENT: builder.agent,
    PATH: `${front}${p.bin}${path.delimiter}${process.env.PATH ?? ""}`,
  };
}

async function ensureMirror(ctx: Ctx): Promise<string> {
  const mirror = path.join(ctx.outDir, "mirror.git");
  if (!fs.existsSync(path.join(mirror, "HEAD"))) {
    fs.rmSync(mirror, { recursive: true, force: true });
    ctx.log(`[bakeoff] mirroring ${ctx.plan.base.repo} -> ${mirror}`);
    await gitOk(["clone", "--mirror", ctx.plan.base.repo, mirror]);
  } else {
    const r = await git(["fetch", "--prune"], mirror);
    if (r.code !== 0) ctx.log(`[bakeoff] warning: mirror fetch failed (${r.stderr.trim().slice(-200)}); using the mirror as is`);
  }
  const ok = await git(["cat-file", "-e", `${ctx.plan.base.sha}^{commit}`], mirror);
  if (ok.code !== 0) throw new HarnessError(`bakeoff: base.sha ${ctx.plan.base.sha} is not a commit in ${ctx.plan.base.repo}`, "BAKEOFF_BASE", 1);
  return mirror;
}

async function resolveVersions(ctx: Ctx): Promise<Record<string, string>> {
  const file = path.join(ctx.outDir, "versions.json");
  const existing = readJson<Record<string, string>>(file) ?? {};
  let changed = false;
  const vhome = path.join(ctx.outDir, "version-home");
  for (const m of ctx.plan.methods) {
    if (existing[m.id] !== undefined) continue;
    changed = true;
    if (m.versionCmd === undefined) {
      existing[m.id] = m.version ?? "unversioned";
      continue;
    }
    fs.mkdirSync(vhome, { recursive: true });
    let cmd: [string, string[]] = ["/bin/sh", ["-c", m.versionCmd]];
    let env: NodeJS.ProcessEnv = { ...process.env, ...realCacheEnv(), HOME: vhome, XDG_CONFIG_HOME: path.join(vhome, ".config"), XDG_DATA_HOME: path.join(vhome, ".local", "share"), XDG_CACHE_HOME: path.join(vhome, ".cache") };
    if (ctx.sandbox !== "off") {
      const vtmp = path.join(vhome, ".tmp");
      fs.mkdirSync(vtmp, { recursive: true });
      fs.mkdirSync(ctx.cacheDir, { recursive: true });
      env = confinedEnv(cellHomeEnv(vhome, vtmp, ctx.cacheDir));
      if (ctx.sandbox === "seatbelt") {
        const prof = path.join(ctx.outDir, "version-home.sb");
        fs.writeFileSync(prof, renderProfile({ cellDir: vhome, cacheDir: ctx.cacheDir, realHome: os.homedir(), tag: "ACHBK_version" }));
        cmd = [SANDBOX_EXEC, ["-f", prof, "/bin/sh", "-c", m.versionCmd]];
      }
    }
    const r = await exec(cmd[0], cmd[1], { cwd: ctx.planDir, env, timeoutMs: 300_000 });
    const first = r.stdout.split("\n").map((l) => l.trim()).find((l) => l !== "");
    if (r.code === 0 && first !== undefined) existing[m.id] = first;
    else {
      existing[m.id] = m.version !== undefined ? `${m.version} (versionCmd failed)` : "unresolved (versionCmd failed)";
      ctx.log(`[bakeoff] warning: versionCmd for ${m.id} failed (${r.timedOut ? "timeout" : `exit ${r.code}`}): ${r.stderr.trim().slice(-300)}`);
    }
  }
  if (changed) writeJson(file, existing);
  return existing;
}

/** Fresh checkout of the base SHA, no remote, local identity. Returns HEAD. */
async function freshCheckout(ctx: Ctx, mirror: string, cell: PlannedCell, repo: string, logFile: string): Promise<string> {
  fs.rmSync(repo, { recursive: true, force: true });
  await gitOk(["clone", "--no-hardlinks", "--no-checkout", mirror, repo], undefined, logFile);
  await gitOk(["checkout", "-B", `bakeoff/${cellDirName(cell.cellId)}`, ctx.plan.base.sha], repo, logFile);
  await gitOk(["remote", "remove", "origin"], repo, logFile);
  // Drop branches and tags that point past the base (the clone's default branch usually does):
  // no ref or reflog entry may name a later commit, and none may raise a false "work left on
  // branch" warning. Refs at or before the base stay (git describe keeps working). The objects
  // themselves remain in the clone's pack.
  const own = `refs/heads/bakeoff/${cellDirName(cell.cellId)}`;
  const refs = (await gitOk(["for-each-ref", "--format=%(refname)", `--no-merged=${ctx.plan.base.sha}`, "refs/heads", "refs/tags"], repo)).split("\n").map((s) => s.trim()).filter((s) => s !== "" && s !== own);
  for (const ref of refs) await gitOk(["update-ref", "-d", ref], repo, logFile);
  await gitOk(["reflog", "expire", "--expire=now", "--all"], repo, logFile);
  await gitOk(["config", "user.name", "bakeoff"], repo);
  await gitOk(["config", "user.email", "bakeoff@localhost"], repo);
  return (await gitOk(["rev-parse", "HEAD"], repo)).trim();
}

function classifyAttempt(a: AttemptRecord): "done" | "retryable" | "provider-limit" | "fatal" {
  if (a.providerLimit) return "provider-limit";
  if (a.exitStatus === "success") return "done";
  if (a.exitStatus === "timeout" || a.exitStatus === "launch-error" || a.exitStatus === "unavailable") return "retryable";
  return "fatal";
}

async function launch(ctx: Ctx, agent: string, spec: RunSpec, attempt: number, cellHome?: string): Promise<{ rec: AttemptRecord; result?: RunResult }> {
  const startedAt = Date.now();
  let result: RunResult | undefined;
  let thrown: unknown;
  try {
    if (ctx.driver === undefined) throw new Error("no driver");
    result = await ctx.driver.run(agent, spec);
  } catch (e) {
    thrown = e;
  }
  const endedAt = Date.now();
  if (result === undefined) {
    const msg = thrown instanceof Error ? thrown.message : String(thrown);
    return {
      rec: {
        attempt,
        ...(spec.runId !== undefined ? { runId: spec.runId } : {}),
        exitStatus: "launch-error",
        startedAt,
        endedAt,
        wallMs: endedAt - startedAt,
        timedOut: false,
        providerLimit: isProviderLimitText(msg),
        error: msg,
      },
    };
  }
  const limit =
    result.exitStatus !== "success" && (result.providerLimit === true || providerLimitReason(result.events ?? []) !== null);
  let transcript: string | undefined;
  let metering: string | undefined;
  let recordTokens = sumTokens(result);
  if (ctx.stateDir !== undefined) {
    const rec = readRunRecord(ctx.stateDir, result.runId);
    if (rec !== null) {
      const t = resolveRawTranscript(ctx.stateDir, rec);
      if (t !== "") transcript = t;
      if (rec.metering !== undefined) metering = rec.metering;
      if (rec.totals !== undefined) {
        recordTokens = { input: rec.totals.inputTokens, output: rec.totals.outputTokens, cacheRead: rec.totals.cacheReadTokens, cacheWrite: rec.totals.cacheWriteTokens };
      }
    }
  }
  const rec: AttemptRecord = {
    attempt,
    runId: result.runId,
    ...(result.sessionId ? { sessionId: result.sessionId } : {}),
    exitStatus: result.exitStatus,
    startedAt,
    endedAt,
    wallMs: endedAt - startedAt,
    timedOut: result.exitStatus === "timeout",
    providerLimit: limit,
    ...(limit ? { error: `provider limit: ${providerLimitReason(result.events ?? []) ?? "rate or usage limit"}` } : {}),
    ...(transcript !== undefined ? { transcript } : {}),
    recordTokens,
  };
  if (ctx.measure !== undefined) {
    try {
      const m = ctx.measure({
        agent,
        ...(rec.sessionId !== undefined ? { sessionId: rec.sessionId } : {}),
        ...(rec.runId !== undefined ? { runId: rec.runId } : {}),
        cwd: spec.cwd ?? process.cwd(),
        ...(transcript !== undefined ? { rawTranscript: transcript } : {}),
        startedAt,
        endedAt,
        ...(spec.effort !== undefined ? { requestedEffort: spec.effort } : {}),
        ...(metering !== undefined ? { metering } : {}),
        // A confined builder writes its transcripts below the cell HOME (#296).
        ...(cellHome !== undefined ? { home: cellHome, claudeProjectsDir: path.join(cellHome, ".claude", "projects"), codexSessionsDir: path.join(cellHome, ".codex", "sessions") } : {}),
      });
      if (m !== null) {
        if ("reason" in m) rec.tokensUnavailable = m;
        else rec.tokens = m;
      }
    } catch (e) {
      ctx.log(`[bakeoff] warning: token measure failed for run ${result.runId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { rec, result };
}

/** Progress-line tokens: "n/a" for a builder that reports none, never a confident 0. */
const tokensLabel = (a: AttemptRecord): string => (a.tokens === undefined && a.tokensUnavailable !== undefined ? "n/a" : String(totalOf(a)));

function totalOf(a: AttemptRecord): number {
  if (a.tokens !== undefined) return a.tokens.total;
  const t = a.recordTokens;
  return t === undefined ? 0 : t.input + t.output + t.cacheRead + t.cacheWrite;
}

async function writeDiff(cell: PlannedCell, repo: string, baseSha: string, dir: string, prefix: string[] = []): Promise<{ diffPath: string; diffStats: CellResult["diffStats"]; warnings: string[] }> {
  // The builder controlled this repo (.git/config filters, fsmonitor, hooks): a confined cell's git runs under its policy.
  const git = (args: string[], cwd?: string): Promise<ExecResult> => gitIn(prefix, args, cwd);
  const gitOk = async (args: string[], cwd?: string): Promise<string> => {
    const r = await git(args, cwd);
    if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed (${r.code ?? r.error}): ${r.stderr.trim().slice(-500)}`);
    return r.stdout;
  };
  await gitOk(["add", "-A"], repo);
  const diffPath = path.join(dir, "diff.patch");
  // --output: git writes the bytes itself (no utf8 decode of stdout chunks).
  await gitOk(["diff", "--cached", "--binary", `--output=${diffPath}`, baseSha], repo);
  const numstat = await gitOk(["diff", "--cached", "--numstat", baseSha], repo);
  let files = 0;
  let added = 0;
  let removed = 0;
  for (const line of numstat.split("\n")) {
    const m = /^(\S+)\t(\S+)\t/.exec(line);
    if (m === null) continue;
    files++;
    added += m[1] === "-" ? 0 : Number(m[1]);
    removed += m[2] === "-" ? 0 : Number(m[2]);
  }
  const warnings: string[] = [];
  const own = `bakeoff/${cellDirName(cell.cellId)}`;
  const refs = (await git(["for-each-ref", "--format=%(refname:short)", "refs/heads"], repo)).stdout.split("\n").map((s) => s.trim()).filter((s) => s !== "" && s !== own);
  for (const b of refs) {
    const r = await git(["rev-list", "--count", `HEAD..${b}`], repo);
    if (r.code === 0 && Number(r.stdout.trim()) > 0) warnings.push(`work left on branch ${b}`);
  }
  return { diffPath, diffStats: { files, added, removed }, warnings };
}

async function scoreCell(ctx: Ctx, cellId: CellId, p: CellPaths, result: CellResult): Promise<void> {
  const timeoutMs = ctx.plan.contract.scoreTimeoutMs ?? DEFAULT_SCORE_TIMEOUT_MS;
  // The scorer runs the built code: confined like the builder (#296).
  const prefix = cellPrefix(ctx, p);
  const baseEnv = cellCmdEnv(ctx, p);
  const conf = { ...(prefix.length > 0 ? { prefix } : {}), ...(baseEnv !== undefined ? { baseEnv } : {}) };
  result.acceptance = await runScore(ctx.plan.contract.acceptanceCmd, { cellRepo: p.repo, planDir: ctx.planDir, outFile: path.join(p.dir, "acceptance.json"), timeoutMs, env: { BAKEOFF_PLAN_DIR: ctx.planDir }, ...conf });
  if (ctx.plan.contract.smokeCmd !== undefined) {
    result.smoke = await runScore(ctx.plan.contract.smokeCmd, { cellRepo: p.repo, planDir: ctx.planDir, outFile: path.join(p.dir, "smoke.json"), timeoutMs, env: { BAKEOFF_PLAN_DIR: ctx.planDir }, ...conf });
  } else delete result.smoke;
  progress(ctx, cellId, `scored acc ${result.acceptance.passed}/${result.acceptance.total}${result.acceptance.status !== "ran" ? ` (${result.acceptance.status})` : ""}${result.smoke ? ` smoke ${result.smoke.passed}/${result.smoke.total}${result.smoke.status !== "ran" ? ` (${result.smoke.status})` : ""}` : ""}`);
}

/** On a retry: keep the previous attempt's HOME (its transcripts) as home.attempt-N and repoint that attempt's paths. */
function keepAttemptHome(p: CellPaths, attempts: AttemptRecord[]): void {
  const last = attempts[attempts.length - 1];
  if (last === undefined || !fs.existsSync(p.home)) return;
  const kept = `${p.home}.attempt-${last.attempt}`;
  fs.rmSync(kept, { recursive: true, force: true });
  fs.renameSync(p.home, kept);
  const move = (s: string): string => (s === p.home || s.startsWith(p.home + path.sep) ? kept + s.slice(p.home.length) : s);
  if (last.transcript !== undefined) last.transcript = move(last.transcript);
  if (last.tokens !== undefined) last.tokens = { ...last.tokens, transcripts: last.tokens.transcripts.map(move) };
}

function mergeViolations(into: Violation[], add: readonly Violation[]): void {
  for (const v of add) {
    const same = into.find((x) => x.process === v.process && x.operation === v.operation && x.target === v.target);
    if (same !== undefined) same.count += v.count;
    else into.push({ ...v });
  }
}

function parallelNote(parallel: number): string {
  return `global diff taken with parallel=${parallel}: another cell may have written these entries`;
}

async function runCell(ctx: Ctx, mirror: string, cell: PlannedCell, parallel: number): Promise<CellResult> {
  const p = cellPaths(ctx.outDir, cell.cellId);
  fs.mkdirSync(p.dir, { recursive: true });
  const prior = readJson<CellResult>(path.join(p.dir, "cell.json"));
  const attempts: AttemptRecord[] = prior?.attempts ? [...prior.attempts] : [];
  const prompt = buildPrompt(cell.method.preamble, ctx.contract);
  const promptFile = path.join(p.dir, "prompt.txt");
  fs.writeFileSync(promptFile, prompt);
  const retries = ctx.plan.retries ?? DEFAULT_RETRIES;
  const policy = watchPolicy(ctx.plan);
  const watch = policy.watch;
  const globalNew = new Set<string>();
  const unrelated = new Set<string>();
  const outsideCell = new Set<string>();
  // The sandbox this attempt actually ran under (undefined until it is prepared): attribution needs proof.
  let attemptSb: CellSandbox | undefined;
  const addGlobal = (lines: string[]): void => {
    const c = classifyGlobal(lines, policy);
    for (const e of c.related) globalNew.add(e);
    const a = attributeUnrelated(c.unrelated, attemptSb);
    for (const e of a.cell) unrelated.add(e);
    for (const e of a.outside) outsideCell.add(e);
  };
  let launchedNow = false;
  const foreign = new Set<string>();
  const warnings: string[] = [];
  let outcome: CellOutcome = "error";
  let baseSha = "";
  let retriesUsed = 0;
  let error: string | undefined;
  const shape = launchShape(cell.builder.agent, cell.builder.extraArgs);
  progress(ctx, cell.cellId, "start");
  // Cell sandbox (#296): the denials this cell's policy reports, launches through its shims, what its HOME caught.
  const sbx: CellSandboxRecord = { mode: ctx.sandbox, launches: prior?.sandbox?.launches ?? 0, violations: [...(prior?.sandbox?.violations ?? [])], caught: [...(prior?.sandbox?.caught ?? [])] };
  const sbxNotes = new Set<string>(prior?.sandbox?.notes ?? []);
  // dir -> the largest entry count seen (after init, after each attempt)
  const caughtMax = new Map<string, number>();
  const addCaught = (entry: string): void => {
    const m = /^(.*) \((\d+)\)$/.exec(entry);
    const [k, n] = m === null ? [entry, 0] : [m[1]!, Number(m[2])];
    caughtMax.set(k, Math.max(caughtMax.get(k) ?? 0, n));
  };
  for (const c of sbx.caught) addCaught(c);
  const catchWatch = [...new Set([...DEFAULT_GLOBAL_WATCH, ...(ctx.plan.globalWatch ?? [])])];
  let violationWatch: ViolationWatch | undefined;
  let sb: CellSandbox | undefined;
  // One tag per cell (every attempt), so the one log watch sees every attempt's denials.
  const sbTag = newSandboxTag();

  for (;;) {
    const n = attempts.length + 1;
    if (launchedNow && overBudget(ctx)) {
      // A retry is a launch: the cap stops it; the cell keeps its last attempt's verdict.
      const last = attempts[attempts.length - 1]!;
      outcome = outcomeFromAttempts(attempts);
      error = last.error ?? `builder exitStatus ${last.exitStatus}`;
      warnings.push(`budget stop: retry not launched (${ctx.spent} >= ${ctx.plan.maxTokens})`);
      break;
    }
    const logFile = path.join(p.dir, `attempt-${n}.log`);
    fs.writeFileSync(logFile, "");
    const before = snapshotGlobal(watch);
    attemptSb = undefined;
    let rec: AttemptRecord | undefined;
    let infraError: string | undefined;
    let auth: Record<string, string> = {};
    try {
      keepAttemptHome(p, attempts);
      fs.rmSync(p.home, { recursive: true, force: true });
      fs.rmSync(p.bin, { recursive: true, force: true });
      fs.rmSync(p.tmp, { recursive: true, force: true });
      fs.mkdirSync(p.home, { recursive: true });
      fs.mkdirSync(p.bin, { recursive: true });
      if (ctx.sandbox !== "off") {
        fs.mkdirSync(p.tmp, { recursive: true });
        sb = prepareCellSandbox(ctx.sandbox, p, ctx.cacheDir, { tag: sbTag });
        attemptSb = sb;
        sbx.tag = sb.tag;
        if (sb.profile !== undefined) sbx.profile = sb.profile;
        sbx.shims = sb.shims;
        if (violationWatch === undefined && sb.mode === "seatbelt") violationWatch = await watchViolations(sb.tag, path.join(p.dir, "sandbox-violations.ndjson"));
        const seeded = seedAuth(cell.builder.agent, ctx.sandbox, p.home, { wallMs: ctx.plan.wallMinutes * 60_000 });
        auth = seeded.env;
        for (const note of seeded.notes) sbxNotes.add(note);
      }
      const head = await freshCheckout(ctx, mirror, cell, p.repo, logFile);
      if (head !== ctx.plan.base.sha) throw new Error(`checkout HEAD ${head} != base.sha ${ctx.plan.base.sha}`);
      baseSha = head;
      const env = initEnv(p, cell.builder, ctx.planDir, ctx.sandbox, ctx.cacheDir);
      for (const [label, cmd] of [["setup", ctx.plan.base.setup], ["init", cell.method.init]] as const) {
        if (cmd === undefined) continue;
        fs.appendFileSync(logFile, `\n[bakeoff] ${label}: ${cmd}\n`);
        const [c0, a0] = wrap(sb, "/bin/sh", ["-c", cmd]);
        const r = await exec(c0, a0, { cwd: p.repo, env, logFile });
        if (r.code !== 0) {
          infraError = `${label} failed (${r.code === null ? r.error ?? "signal" : `exit ${r.code}`}): ${(r.stderr || r.stdout).trim().slice(-500)}`;
          break;
        }
      }
      if (infraError === undefined && sb !== undefined && sb.shims[agentCommand(cell.builder.agent)] === undefined) {
        infraError = `sandbox: no '${agentCommand(cell.builder.agent)}' on PATH to confine (builder agent '${cell.builder.agent}'); the builder was not launched`;
      }
    } catch (e) {
      infraError = `checkout failed: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (infraError !== undefined && ctx.sandbox !== "off") unseedAuth(p.home);
    for (const c of homeCatches(p.home, catchWatch)) addCaught(c);
    if (infraError !== undefined) {
      // Deterministic: no retry. A failed init may still have leaked into a global dir.
      addGlobal(diffGlobal(before, snapshotGlobal(watch)));
      if (globalNew.size > 0) ctx.log(`[bakeoff] !!! CONTAMINATED ${cell.cellId}: globalNew=[${[...globalNew].join(", ")}] (init/setup failed too)`);
      if (globalNew.size > 0 && parallel > 1) warnings.push(parallelNote(parallel));
      error = infraError;
      outcome = globalNew.size > 0 ? "contaminated" : "error";
      progress(ctx, cell.cellId, `attempt ${n} ${infraError.split(":")[0]}`);
      ctx.log(`[bakeoff] ${cell.cellId}: ${infraError}`);
      break;
    }

    progress(ctx, cell.cellId, `attempt ${n} start`);
    const spec: RunSpec = {
      prompt,
      cwd: p.repo,
      runId: randomUUID(),
      ...(cell.builder.model !== undefined ? { model: cell.builder.model } : {}),
      ...(cell.builder.effort !== undefined ? { effort: cell.builder.effort } : {}),
      extraArgs: shape.extraArgs,
      env: builderEnv(p, cell.builder, ctx.sandbox, { ...(sb !== undefined ? { sb } : {}), auth, cacheDir: ctx.cacheDir }),
      timeoutMs: ctx.plan.wallMinutes * 60_000,
      budget: { wallMs: ctx.plan.wallMinutes * 60_000, maxTurns: BUILD_MAX_TURNS },
      ...(shape.sandbox !== undefined ? { sandbox: shape.sandbox } : {}),
    };
    const shimmed0 = sb !== undefined ? launchCount(sb) : 0;
    const launched = await launch(ctx, cell.builder.agent, spec, n, ctx.sandbox !== "off" ? p.home : undefined);
    launchedNow = true;
    rec = launched.rec;
    attempts.push(rec);
    if (ctx.sandbox !== "off") unseedAuth(p.home);
    for (const c of homeCatches(p.home, catchWatch)) addCaught(c);
    if (sb !== undefined) {
      const shimmed = launchCount(sb) - shimmed0;
      sbx.launches += shimmed;
      if (shimmed === 0 && rec.exitStatus !== "launch-error") {
        // Fail closed: a builder that did not start through the cell shim ran unconfined.
        error = `sandbox: the builder did not start through the cell sandbox (no launch through the '${agentCommand(cell.builder.agent)}' shim; an absolute *_BIN override bypasses it); its work is not trusted`;
        outcome = "error";
        ctx.log(`[bakeoff] ${cell.cellId}: ${error}`);
        break;
      }
    }
    ctx.spent += totalOf(rec);
    progress(ctx, cell.cellId, `attempt ${n} end exitStatus=${rec.exitStatus} wall=${Math.round(rec.wallMs / 1000)}s tokens=${tokensLabel(rec)}`);

    // Contamination: global installers, then foreign markers.
    const after = snapshotGlobal(watch);
    addGlobal(diffGlobal(before, after));
    for (const f of foreignMarkersIn(rec.tokens?.visibleNames ?? [], cell.method, ctx.plan.methods)) foreign.add(f);
    for (const f of foreignMarkersIn(agentDirNames(p.repo), cell.method, ctx.plan.methods)) foreign.add(f);
    if (globalNew.size > 0 || foreign.size > 0) {
      outcome = "contaminated";
      ctx.log(`[bakeoff] !!! CONTAMINATED ${cell.cellId}: globalNew=[${[...globalNew].join(", ")}] foreign=[${[...foreign].join(", ")}]`);
      if (globalNew.size > 0 && parallel > 1) warnings.push(parallelNote(parallel));
      break;
    }

    const kind = classifyAttempt(rec);
    if (kind === "done") {
      outcome = "done";
      break;
    }
    if (kind === "provider-limit") {
      outcome = "provider-limit";
      error = rec.error;
      ctx.log(`[bakeoff] ${cell.cellId}: provider limit; the cell runs again on the next invocation`);
      break;
    }
    if (kind === "retryable" && retriesUsed < retries) {
      retriesUsed++;
      ctx.log(`[bakeoff] ${cell.cellId}: attempt ${n} ${rec.exitStatus}; retry ${retriesUsed}/${retries} from a fresh checkout`);
      continue;
    }
    outcome = rec.exitStatus === "timeout" ? "timeout" : "error";
    error = rec.error ?? `builder exitStatus ${rec.exitStatus}`;
    break;
  }

  const result: CellResult = {
    cellId: cell.cellId,
    method: cell.method.id,
    builder: cell.builder.id,
    run: cell.run,
    dir: p.dir,
    repoDir: p.repo,
    baseSha,
    ...(ctx.versions[cell.method.id] !== undefined ? { methodVersion: ctx.versions[cell.method.id] } : {}),
    attempts,
    outcome,
    contamination: {
      ok: globalNew.size === 0 && foreign.size === 0,
      globalNew: [...globalNew].sort(),
      unrelated: [...unrelated].sort(),
      ...(outsideCell.size > 0 ? { outsideCell: [...outsideCell].sort() } : {}),
      foreign: [...foreign].sort(),
    } satisfies ContaminationResult,
  };
  if (violationWatch !== undefined) mergeViolations(sbx.violations, await violationWatch.stop());
  sbx.caught = [...caughtMax].sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${k} (${n})`);
  if (sbxNotes.size > 0) sbx.notes = [...sbxNotes];
  result.sandbox = sbx;
  if (sbx.violations.length > 0) {
    const n = sbx.violations.reduce((a, v) => a + v.count, 0);
    warnings.push(`sandbox blocked ${n} operation(s) outside the cell (see sandbox.violations)`);
    ctx.log(`[bakeoff] ${cell.cellId}: sandbox blocked ${n} operation(s): ${sbx.violations.slice(0, 5).map((v) => `${v.process} ${v.operation} ${v.target}`).join("; ")}`);
  }
  if (unrelated.size > 0) {
    warnings.push(unrelatedNote(unrelated.size));
    ctx.log(`[bakeoff] ${cell.cellId}: ${unrelatedNote(unrelated.size)}: [${[...unrelated].join(", ")}]`);
  }
  if (outsideCell.size > 0) {
    // Not a warning: the cell's write policy denies these paths, so another process wrote them (#304).
    ctx.log(`[bakeoff] ${cell.cellId}: ${outsideCell.size} global changes by another process during the cell (its sandbox denies these paths; not counted): [${[...outsideCell].join(", ")}]`);
  }

  if (baseSha !== "" && fs.existsSync(path.join(p.repo, ".git")) && outcome !== "provider-limit") {
    try {
      const d = await writeDiff(cell, p.repo, baseSha, p.dir, cellPrefix(ctx, p));
      result.diffPath = d.diffPath;
      result.diffStats = d.diffStats;
      warnings.push(...d.warnings);
    } catch (e) {
      const msg = `diff failed: ${e instanceof Error ? e.message : String(e)}`;
      error = error === undefined ? msg : `${error}; ${msg}`;
    }
  }

  // Contaminated cells whose builder ran are scored too (shown per run; the page keeps them out of the grid and ranking).
  if ((outcome === "done" || outcome === "timeout" || (outcome === "contaminated" && launchedNow)) && result.diffPath !== undefined) {
    await scoreCell(ctx, cell.cellId, p, result);
    if (outcome === "timeout") warnings.push("scored partial work (the build timed out)");
  }

  if (error !== undefined && error !== "") result.error = error;
  if (warnings.length > 0) result.warnings = warnings;
  writeJson(path.join(p.dir, "cell.json"), result);
  fs.appendFileSync(path.join(ctx.outDir, "ledger.jsonl"), JSON.stringify({ cellId: cell.cellId, outcome, attempts: attempts.length, at: new Date().toISOString() }) + "\n");
  progress(ctx, cell.cellId, `done outcome=${outcome}`);
  return result;
}

/** Outcome a fresh cell gets from its last attempt when nothing is contaminated (same rules as runCell, no retry left). */
function outcomeFromAttempts(attempts: readonly AttemptRecord[]): CellOutcome {
  const last = attempts[attempts.length - 1];
  if (last === undefined) return "error"; // init / setup never reached the builder
  const kind = classifyAttempt(last);
  if (kind === "done") return "done";
  if (kind === "provider-limit") return "provider-limit";
  return last.exitStatus === "timeout" ? "timeout" : "error";
}

/**
 * Re-run the classifier on a finished cell's stored contamination with the CURRENT plan's watch settings.
 * contaminated -> clean: outcome from the last attempt, scored on the existing repo/ (no rebuild).
 * clean -> contaminated: outcome becomes contaminated (scores kept). Either way: cell.json rewritten,
 * a ledger row with event "rescored", and "re-classified on resume" in warnings. Returns true when changed.
 */
async function reclassifyFinished(ctx: Ctx, cell: PlannedCell): Promise<boolean> {
  const p = cellPaths(ctx.outDir, cell.cellId);
  const file = path.join(p.dir, "cell.json");
  const c = readJson<CellResult>(file);
  if (c === null || c.contamination === undefined) return false;
  if (c.outcome !== "contaminated" && c.outcome !== "done" && c.outcome !== "timeout") return false;
  const k = c.contamination;
  const lines = [...new Set([...k.globalNew, ...(k.unrelated ?? []), ...(k.outsideCell ?? [])])];
  const cl = classifyGlobal(lines, watchPolicy(ctx.plan));
  // Attribution was proven per attempt when the line was seen (#304): a line keeps it; a line that was
  // globalNew and is now unrelated was never attributed, so it stays with the cell.
  const wasOutside = new Set(k.outsideCell ?? []);
  const clOutside = cl.unrelated.filter((l) => wasOutside.has(l)).sort();
  const clUnrelated = cl.unrelated.filter((l) => !wasOutside.has(l)).sort();
  const nowContaminated = cl.related.length > 0 || k.foreign.length > 0;
  const wasContaminated = c.outcome === "contaminated";
  const same = (a: readonly string[], b: readonly string[]): boolean => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  const sameSplit = same(cl.related, k.globalNew) && same(clUnrelated, k.unrelated ?? []) && same(clOutside, k.outsideCell ?? []);
  // Cells contaminated before contaminated cells were scored: score them now (still not counted on the page).
  const unscored = wasContaminated && nowContaminated && c.acceptance === undefined && c.attempts.length > 0 && fs.existsSync(path.join(p.repo, ".git"));
  if (unscored) {
    if (c.diffPath === undefined || !fs.existsSync(c.diffPath)) {
      try {
        const d = await writeDiff(cell, p.repo, c.baseSha, p.dir, cellPrefix(ctx, p));
        c.diffPath = d.diffPath;
        c.diffStats = d.diffStats;
      } catch (e) {
        c.error = `${c.error ? c.error + "; " : ""}diff failed: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    if (c.diffPath !== undefined) {
      await scoreCell(ctx, cell.cellId, p, c);
      writeJson(file, c);
      fs.appendFileSync(path.join(ctx.outDir, "ledger.jsonl"), JSON.stringify({ cellId: cell.cellId, outcome: c.outcome, attempts: c.attempts.length, event: "scored", at: new Date().toISOString() }) + "\n");
      ctx.log(`[bakeoff] ${cell.cellId}: contaminated cell scored on resume (not counted on the page)`);
    }
  }
  if (nowContaminated === wasContaminated && sameSplit) return unscored;
  const from = c.outcome;
  c.contamination = { ok: !nowContaminated, globalNew: [...cl.related].sort(), unrelated: clUnrelated, ...(clOutside.length > 0 ? { outsideCell: clOutside } : {}), foreign: k.foreign };
  const warnings = (c.warnings ?? []).filter((w) => !/^\d+ global changes outside the methods/.test(w) && w !== "re-classified on resume");
  if (clUnrelated.length > 0) warnings.push(unrelatedNote(clUnrelated.length));
  if (nowContaminated === wasContaminated) {
    // Same verdict, different split (e.g. a new ignore glob): record it without a rescore.
    c.warnings = warnings;
    if (c.warnings.length === 0) delete c.warnings;
    writeJson(file, c);
    return false;
  }
  if (nowContaminated) c.outcome = "contaminated";
  else {
    c.outcome = outcomeFromAttempts(c.attempts);
    if ((c.outcome === "done" || c.outcome === "timeout") && fs.existsSync(path.join(p.repo, ".git"))) {
      if (c.diffPath === undefined || !fs.existsSync(c.diffPath)) {
        try {
          const d = await writeDiff(cell, p.repo, c.baseSha, p.dir, cellPrefix(ctx, p));
          c.diffPath = d.diffPath;
          c.diffStats = d.diffStats;
          for (const w of d.warnings) if (!warnings.includes(w)) warnings.push(w);
        } catch (e) {
          c.error = `${c.error ? c.error + "; " : ""}diff failed: ${e instanceof Error ? e.message : String(e)}`;
        }
      }
      if (c.diffPath !== undefined) {
        await scoreCell(ctx, cell.cellId, p, c);
        if (c.outcome === "timeout" && !warnings.includes("scored partial work (the build timed out)")) warnings.push("scored partial work (the build timed out)");
      }
    }
  }
  warnings.push("re-classified on resume");
  c.warnings = warnings;
  writeJson(file, c);
  fs.appendFileSync(path.join(ctx.outDir, "ledger.jsonl"), JSON.stringify({ cellId: cell.cellId, outcome: c.outcome, attempts: c.attempts.length, event: "rescored", from, at: new Date().toISOString() }) + "\n");
  progress(ctx, cell.cellId, `rescored ${from} -> ${c.outcome}`);
  ctx.log(`[bakeoff] ${cell.cellId}: re-classified on resume: ${from} -> ${c.outcome}`);
  return true;
}

function versionSource(plan: BakeoffPlan, outDir: string, m: MethodSpec): string {
  const v = readJson<Record<string, string>>(path.join(outDir, "versions.json"));
  if (v?.[m.id] !== undefined) return `versions.json (${v[m.id]})`;
  if (m.versionCmd !== undefined) return `versionCmd: ${m.versionCmd}`;
  if (m.version !== undefined) return `plan version: ${m.version}`;
  return "none";
}

function loadCells(outDir: string, cells: readonly PlannedCell[]): CellResult[] {
  const out: CellResult[] = [];
  for (const c of cells) {
    const r = readJson<CellResult>(path.join(cellPaths(outDir, c.cellId).dir, "cell.json"));
    if (r !== null) out.push(r);
  }
  return out;
}

function assembleResults(ctx: Ctx, all: readonly PlannedCell[], previous: BakeoffResultsFile | null, startedAt: number): BakeoffResultsFile {
  return {
    ...(previous ?? {}),
    experiment: ctx.plan.experiment,
    ...(ctx.plan.contract.issue !== undefined ? { issue: ctx.plan.contract.issue } : {}),
    contractTitle: ctx.plan.contract.title,
    baseSha: ctx.plan.base.sha,
    startedAt: previous?.startedAt ?? startedAt,
    endedAt: Date.now(),
    toolVersions: ctx.versions,
    builders: ctx.plan.builders,
    methods: ctx.plan.methods.map((m) => ({ id: m.id, ...(m.label !== undefined ? { label: m.label } : {}) })),
    runs: ctx.plan.runs,
    wallMinutes: ctx.plan.wallMinutes,
    judge: ctx.plan.judge,
    cells: loadCells(ctx.outDir, all),
    findings: previous?.findings ?? [],
    ...budgetFields(ctx),
  };
}

/** tokensSpent / maxTokens / budgetStopped for results.json; budgetStopped is this invocation's, never carried over. */
function budgetFields(ctx: Ctx): Pick<BakeoffResultsFile, "tokensSpent" | "maxTokens" | "budgetStopped"> {
  if (ctx.plan.maxTokens === undefined) return { tokensSpent: undefined, maxTokens: undefined, budgetStopped: undefined };
  return { tokensSpent: ctx.spent, maxTokens: ctx.plan.maxTokens, budgetStopped: ctx.budgetStopped ? true : undefined };
}

/** Reuse blind/.key.json when it covers exactly the eligible cells and no cell diff is newer than its blind diff. */
function reusableBlindSet(blindDir: string, eligible: readonly CellResult[], previous: BakeoffResultsFile["review"]): { key: Record<string, CellId>; files: Record<string, string>; leaks: Record<string, number> } | null {
  const key = readJson<Record<string, CellId>>(path.join(blindDir, ".key.json"));
  if (key === null || typeof key !== "object") return null;
  const want = new Set(eligible.map((c) => c.cellId));
  const have = Object.values(key);
  if (have.length !== want.size || new Set(have).size !== have.length || !have.every((id) => want.has(id))) return null;
  const byId = new Map(eligible.map((c) => [c.cellId, c]));
  const files: Record<string, string> = {};
  for (const [letter, cellId] of Object.entries(key)) {
    const file = path.join(blindDir, `${letter}.diff`);
    let blindMtime: number;
    try {
      blindMtime = fs.statSync(file).mtimeMs;
    } catch {
      return null;
    }
    const src = byId.get(cellId)!.diffPath!;
    if (fs.statSync(src).mtimeMs > blindMtime) return null; // the cell was rebuilt after the blind set
    files[letter] = file;
  }
  return { key, files, leaks: previous?.leaks ?? {} };
}

function judgeOk(j: JudgeAttempt | undefined): boolean {
  return j !== undefined && j.exitStatus === "success" && j.providerLimit !== true;
}

interface JudgeSandbox {
  sb: CellSandbox;
  home: string;
  /** Spec env: the judge HOME / XDG / TMPDIR / CODEX_HOME, its seeded login, its shim first on PATH. */
  env: Record<string, string>;
  /** Set when the judge cannot be confined: it is not launched. */
  error?: string;
  homeBefore: string[];
  watch?: ViolationWatch;
  notes: string[];
}

/**
 * The judge's cell (#298), the same confinement as a builder's: `<blind>/judge-<letter>/` holds its throwaway
 * HOME, TMPDIR, cache and sandbox dir (beside the work dir, so the judge's cwd holds only what it reviews).
 * The policy allows writes below that dir and the work dir only; the seeded login copy stays write-denied.
 * undefined when the plan turned the sandbox off (the judge gets the real HOME, as before 0.44).
 */
async function prepareJudgeSandbox(ctx: Ctx, judge: JudgeSpec, dir: string, work: string, wallMs: number): Promise<JudgeSandbox | undefined> {
  if (ctx.sandbox === "off") return undefined;
  fs.rmSync(dir, { recursive: true, force: true });
  const p = { dir, home: path.join(dir, "home"), bin: path.join(dir, "bin"), tmp: path.join(dir, "tmp"), cache: path.join(dir, "cache") };
  for (const d of [p.home, p.bin, p.tmp, p.cache]) fs.mkdirSync(d, { recursive: true });
  const loginCopy = path.join(p.home, ".codex", "auth.json");
  const sb = prepareCellSandbox(ctx.sandbox, p, p.cache, { writeDirs: [work], readOnly: [loginCopy] });
  const watch = sb.mode === "seatbelt" ? await watchViolations(sb.tag, path.join(dir, "sandbox-violations.ndjson")) : undefined;
  const seeded = seedAuth(judge.agent, ctx.sandbox, p.home, { wallMs });
  const out: JudgeSandbox = {
    sb,
    home: p.home,
    env: { ...cellHomeEnv(p.home, p.tmp, p.cache), ...seeded.env, PATH: `${sb.binDir}${path.delimiter}${process.env.PATH ?? ""}` },
    homeBefore: fs.readdirSync(p.home),
    ...(watch !== undefined ? { watch } : {}),
    notes: seeded.notes,
  };
  if (sb.shims[agentCommand(judge.agent)] === undefined) out.error = `sandbox: no '${agentCommand(judge.agent)}' on PATH to confine (judge agent '${judge.agent}'); the judge was not launched`;
  return out;
}

/** After a judge attempt: drop the login copy, collect the denials and the HOME catches, fail closed on an unshimmed launch. */
async function finishJudgeSandbox(ctx: Ctx, js: JudgeSandbox, rec: AttemptRecord, letter: string): Promise<{ record: CellSandboxRecord; failClosed?: string }> {
  unseedAuth(js.home);
  const launches = launchCount(js.sb);
  const violations: Violation[] = [];
  if (js.watch !== undefined) mergeViolations(violations, await js.watch.stop());
  const watch = [...new Set([...DEFAULT_GLOBAL_WATCH, ...(ctx.plan.globalWatch ?? [])])];
  const record: CellSandboxRecord = {
    mode: js.sb.mode,
    tag: js.sb.tag,
    ...(js.sb.profile !== undefined ? { profile: js.sb.profile } : {}),
    shims: js.sb.shims,
    launches,
    violations,
    caught: homeCatches(js.home, watch, { before: js.homeBefore }),
    ...(js.notes.length > 0 ? { notes: js.notes } : {}),
  };
  if (violations.length > 0) {
    const n = violations.reduce((a, v) => a + v.count, 0);
    ctx.log(`[bakeoff] judge ${letter}: sandbox blocked ${n} operation(s): ${violations.slice(0, 5).map((v) => `${v.process} ${v.operation} ${v.target}`).join("; ")}`);
  }
  if (js.error === undefined && launches === 0 && rec.exitStatus !== "launch-error") {
    const failClosed = `sandbox: the judge did not start through the judge sandbox (no launch through the '${Object.keys(js.sb.shims).join("/")}' shim); its findings are not trusted`;
    ctx.log(`[bakeoff] judge ${letter}: ${failClosed}`);
    return { record, failClosed };
  }
  return { record };
}

async function reviewPhase(ctx: Ctx, results: BakeoffResultsFile): Promise<BakeoffResultsFile> {
  const blind = ctx.deps.blind ?? (await loadBlind());
  const eligible = results.cells.filter((c) => c.diffPath !== undefined && (c.outcome === "done" || c.outcome === "timeout") && fs.existsSync(c.diffPath) && fs.statSync(c.diffPath).size > 0);
  const blindDir = path.join(ctx.outDir, "blind");
  fs.mkdirSync(blindDir, { recursive: true });
  seedJudgeSpend(ctx.outDir);
  const reused = reusableBlindSet(blindDir, eligible, results.review);
  let set: { key: Record<string, CellId>; files: Record<string, string>; leaks: Record<string, number> };
  if (reused !== null) {
    set = reused;
    ctx.log(`[bakeoff] review: reusing blind/.key.json (${Object.keys(set.key).length} letters)`);
  } else {
    // Cell set changed (or first review): new letters, so no old judge result applies.
    for (const name of fs.readdirSync(blindDir)) {
      if (name.startsWith("work-") || name.startsWith("judge-") || name.endsWith(".diff")) fs.rmSync(path.join(blindDir, name), { recursive: true, force: true });
    }
    set = blind.buildBlindSet({ cells: eligible, methods: ctx.plan.methods, dir: blindDir });
  }
  // Same letters: carry every earlier row (failed attempts keep their tokens); the last row per letter is the verdict.
  const prevRows = new Map<string, JudgeAttempt[]>();
  if (reused !== null) for (const j of results.review?.judges ?? []) prevRows.set(j.letter, [...(prevRows.get(j.letter) ?? []), j]);
  const judge: JudgeSpec = ctx.plan.judge;
  const wallMs = (judge.wallMinutes ?? DEFAULT_JUDGE_WALL_MINUTES) * 60_000;
  const retries = ctx.plan.retries ?? DEFAULT_RETRIES;
  const shape = launchShape(judge.agent);
  const judges: JudgeAttempt[] = [];
  const raw: BlindFinding[] = [];
  const incomplete: string[] = [];
  const byCell = new Map(results.cells.map((c) => [c.cellId, c]));
  for (const letter of Object.keys(set.key).sort()) {
    const work = path.join(blindDir, `work-${letter}`);
    const outFile = path.join(work, "findings.jsonl");
    const earlier = prevRows.get(letter) ?? [];
    const prev = earlier[earlier.length - 1];
    judges.push(...earlier);
    let final: JudgeAttempt;
    // A row judged without the sandbox (an out dir from before 0.44) is not reused while the sandbox is on (#298).
    if (judgeOk(prev) && fs.existsSync(outFile) && (ctx.sandbox === "off" || prev!.sandbox !== undefined)) {
      final = prev!;
      progress(ctx, `judge:${letter}`, "skipped (ok in the previous review)");
    } else if (overBudget(ctx)) {
      incomplete.push(letter);
      progress(ctx, `judge:${letter}`, "not started (budget stop)");
      continue;
    } else {
      let retriesUsed = 0;
      for (let attempt = earlier.length + 1; ; attempt++) {
        // Fresh dirs per attempt: the judge appends, so a partial file from a failed try would double-count.
        fs.rmSync(work, { recursive: true, force: true });
        fs.rmSync(path.join(blindDir, `judge-${letter}`), { recursive: true, force: true });
        fs.mkdirSync(work, { recursive: true });
        const diffFile = path.join(work, path.basename(set.files[letter]!));
        fs.copyFileSync(set.files[letter]!, diffFile);
        const contractFile = path.join(work, `contract${path.extname(ctx.plan.contract.promptFile) || ".md"}`);
        fs.copyFileSync(ctx.plan.contract.promptFile, contractFile);
        const js = await prepareJudgeSandbox(ctx, judge, path.join(blindDir, `judge-${letter}`), work, wallMs);
        const spec: RunSpec = {
          prompt: blind.judgePrompt({ letter, diffFile, contractFile, outFile }),
          cwd: work,
          runId: randomUUID(),
          ...(judge.model !== undefined ? { model: judge.model } : {}),
          ...(judge.effort !== undefined ? { effort: judge.effort } : {}),
          extraArgs: shape.extraArgs,
          env: { ...shape.env, ...(js?.env ?? {}) },
          timeoutMs: wallMs,
          budget: { wallMs, maxTurns: BUILD_MAX_TURNS },
          ...(shape.sandbox !== undefined ? { sandbox: shape.sandbox } : {}),
        };
        progress(ctx, `judge:${letter}`, `attempt ${attempt} start`);
        const { rec } =
          js?.error !== undefined
            ? { rec: { attempt, exitStatus: "error", startedAt: Date.now(), endedAt: Date.now(), wallMs: 0, timedOut: false, providerLimit: false, error: js.error } satisfies AttemptRecord }
            : await launch(ctx, judge.agent, spec, attempt, js?.home);
        const sbxRec = js !== undefined ? await finishJudgeSandbox(ctx, js, rec, letter) : undefined;
        if (sbxRec?.failClosed !== undefined) {
          // Its findings came from an unconfined process: not trusted, not kept.
          rec.error = sbxRec.failClosed;
          rec.exitStatus = "error";
          fs.rmSync(outFile, { force: true });
        }
        const row: JudgeAttempt = {
          letter,
          attempt,
          ...(rec.runId !== undefined ? { runId: rec.runId } : {}),
          ...(rec.sessionId !== undefined ? { sessionId: rec.sessionId } : {}),
          exitStatus: rec.exitStatus,
          ...(rec.providerLimit ? { providerLimit: true } : {}),
          startedAt: rec.startedAt,
          endedAt: rec.endedAt,
          wallMs: rec.wallMs,
          findings: 0,
          ...(rec.error !== undefined ? { error: rec.error } : {}),
          ...(rec.tokens !== undefined ? { tokens: rec.tokens } : {}),
          ...(rec.recordTokens !== undefined ? { recordTokens: rec.recordTokens } : {}),
          ...(sbxRec !== undefined ? { sandbox: sbxRec.record } : {}),
        };
        judges.push(row);
        final = row;
        ctx.spent += totalOf(rec);
        fs.appendFileSync(judgeSpendFile(ctx.outDir), JSON.stringify({ letter, attempt, tokens: totalOf(rec), at: new Date().toISOString() }) + "\n");
        progress(ctx, `judge:${letter}`, `attempt ${attempt} end exitStatus=${rec.exitStatus} tokens=${tokensLabel(rec)}`);
        if (classifyAttempt(rec) === "retryable" && retriesUsed < retries && !overBudget(ctx)) {
          retriesUsed++;
          ctx.log(`[bakeoff] judge ${letter}: attempt ${attempt} ${rec.exitStatus}; retry ${retriesUsed}/${retries}`);
          continue;
        }
        break;
      }
      // A clean judge may write nothing: record "ran, no findings" so the next review can skip it.
      if (judgeOk(final!) && !fs.existsSync(outFile)) fs.writeFileSync(outFile, "");
    }
    let found: BlindFinding[] = [];
    try {
      found = blind.parseFindings(outFile, letter);
    } catch (e) {
      final!.error = `${final!.error ? final!.error + "; " : ""}findings unreadable: ${e instanceof Error ? e.message : String(e)}`;
    }
    final!.findings = found.length;
    const cell = byCell.get(set.key[letter]!);
    for (const f of found) raw.push({ ...f, verified: cell !== undefined ? blind.verifyFinding(f, cell.repoDir) : false });
    if (!judgeOk(final!)) {
      incomplete.push(letter);
      // 0 findings from a failed judge is NOT a clean diff.
      ctx.log(`[bakeoff] !!! JUDGE FAILED for letter ${letter} (exitStatus=${final!.exitStatus}${final!.providerLimit === true ? ", provider limit" : ""}): its findings are incomplete; re-run --phase review`);
    }
  }
  return { ...results, findings: blind.unblind(raw, set.key), blindKey: set.key, reviewIncomplete: incomplete, review: { judges, leaks: set.leaks } };
}

/** Run (or dry-run) a bakeoff plan. The plan should come from loadPlan (paths resolved). */
export async function runBakeoff(plan: BakeoffPlan, opts: RunBakeoffOptions): Promise<BakeoffRunOutput> {
  const planDir = path.dirname(path.resolve(opts.planPath));
  const outDir = resolveOutDir(plan, planDir);
  const all = planCells(plan);
  const known = new Set(all.map((c) => c.cellId));
  if (opts.only !== undefined && opts.only.length > 0) {
    const unknown = opts.only.filter((id) => !known.has(id));
    if (unknown.length > 0) throw new HarnessError(`bakeoff: unknown cell id(s) for --only: ${unknown.join(", ")} (known: ${[...known].join(", ")})`, "USAGE", 2);
  }
  const onlySet = opts.only !== undefined && opts.only.length > 0 ? new Set(opts.only) : null;
  const selected = all.filter((c) => onlySet === null || onlySet.has(c.cellId));
  const phases = new Set<BakeoffPhase>(opts.phases !== undefined && opts.phases.length > 0 ? opts.phases : BAKEOFF_PHASES);
  const promptFile = (c: PlannedCell): string => path.join(cellPaths(outDir, c.cellId).dir, "prompt.txt");
  const ctx0Sandbox = resolveSandboxMode(plan.sandbox);
  if (ctx0Sandbox === "seatbelt" && (process.platform !== "darwin" || !fs.existsSync(SANDBOX_EXEC))) {
    throw new HarnessError(`bakeoff: sandbox "seatbelt" needs macOS ${SANDBOX_EXEC}; use "home" (cell HOME only) on this platform`, "USAGE", 2);
  }
  opts.log(`[bakeoff] cell sandbox: ${ctx0Sandbox}${ctx0Sandbox === "off" ? " (builders and judges get the real HOME: method installers can write your global agent dirs, judges see your global skills)" : ""}`);

  if (opts.dryRun === true) {
    const entries: DryRunEntry[] = selected.map((c) => {
      const shape = launchShape(c.builder.agent, c.builder.extraArgs);
      const p = cellPaths(outDir, c.cellId);
      return {
        cellId: c.cellId,
        repoDir: p.repo,
        versionSource: versionSource(plan, outDir, c.method),
        promptFile: promptFile(c),
        launch: {
          agent: c.builder.agent,
          ...(c.builder.model !== undefined ? { model: c.builder.model } : {}),
          ...(c.builder.effort !== undefined ? { effort: c.builder.effort } : {}),
          wallMs: plan.wallMinutes * 60_000,
          extraArgs: shape.extraArgs,
          ...(shape.sandbox?.permissionMode !== undefined ? { permissionMode: shape.sandbox.permissionMode } : {}),
          envKeys: Object.keys(builderEnv(p, c.builder, ctx0Sandbox, { cacheDir: path.join(outDir, "cache") })).sort(),
        },
      };
    });
    for (const e of entries) {
      opts.log(
        `${e.cellId}\n  repo     ${e.repoDir}\n  version  ${e.versionSource}\n  prompt   ${e.promptFile}\n  launch   agent=${e.launch.agent} model=${e.launch.model ?? "(default)"} effort=${e.launch.effort ?? "(default)"} wallMs=${e.launch.wallMs}` +
          `${e.launch.permissionMode !== undefined ? ` permissionMode=${e.launch.permissionMode}` : ""} extraArgs=${JSON.stringify(e.launch.extraArgs)}\n  env      ${e.launch.envKeys.join(" ")}`,
      );
    }
    return { outDir, selected: selected.map((c) => c.cellId), cells: [], dryRun: entries };
  }

  const startedAt = Date.now();
  fs.mkdirSync(outDir, { recursive: true });
  let contract: string;
  try {
    contract = fs.readFileSync(plan.contract.promptFile, "utf8");
  } catch (e) {
    throw new HarnessError(`bakeoff: cannot read contract.promptFile ${plan.contract.promptFile}: ${e instanceof Error ? e.message : String(e)}`, "USAGE", 2);
  }
  const ctx: Ctx = {
    plan,
    planDir,
    outDir,
    ...(opts.driver !== undefined ? { driver: opts.driver } : {}),
    log: opts.log,
    ...(opts.stateDir !== undefined ? { stateDir: opts.stateDir } : {}),
    deps: opts.deps ?? {},
    versions: readJson<Record<string, string>>(path.join(outDir, "versions.json")) ?? {},
    contract,
    progressFile: path.join(outDir, "progress.log"),
    spent: plan.maxTokens !== undefined ? spentOnDisk(outDir, all) : 0,
    budgetStopped: false,
    sandbox: ctx0Sandbox,
    cacheDir: path.join(outDir, "cache"),
  };

  let agyPreflighted = false;
  if (phases.has("build")) {
    const ledger = readLedger(path.join(outDir, "ledger.jsonl"));
    const pending: PlannedCell[] = [];
    for (const c of selected) {
      const last = ledger.get(c.cellId);
      const finished = last !== undefined && FINAL_OUTCOMES.has(last.outcome) && fs.existsSync(path.join(cellPaths(outDir, c.cellId).dir, "cell.json"));
      if (!finished) {
        pending.push(c);
        continue;
      }
      if (await reclassifyFinished(ctx, c)) continue;
      opts.log(`[bakeoff] ${c.cellId}: already ${last!.outcome} (ledger), skipped`);
    }
    if (pending.length > 0) {
      if (opts.driver === undefined) throw new HarnessError("bakeoff: runBakeoff needs a driver unless dryRun", "USAGE", 2);
      // The claude adapter reads this from process.env, not RunSpec.env (src/adapters/claude.ts useDefaultClaudeConfig).
      if (pending.some((c) => c.builder.agent === "claude") || plan.judge.agent === "claude") process.env.AGENTIC_CODING_HARNESS_DEFAULT_CLAUDE_CONFIG = "1";
      const agyModels = pending.filter((c) => c.builder.agent === "agy").map((c) => c.builder.model);
      const agyJudge = phases.has("review") && plan.judge.agent === "agy";
      if (agyModels.length > 0 || agyJudge) {
        await preflightAgy(ctx, agyJudge ? [...agyModels, plan.judge.model] : agyModels, agyModels.length > 0 ? `${agyModels.length} agy cell(s)${agyJudge ? " and the agy judge" : ""}` : "the agy judge");
        agyPreflighted = true;
      }
      ctx.versions = await resolveVersions(ctx);
      ctx.measure = ctx.deps.measure ?? (await loadMeasure());
      const mirror = await ensureMirror(ctx);
      // One queue per lane. parallelBy "agent": a lane per builder agent, so two cells of one agent never overlap;
      // filtering the run-major pending list keeps run-major order inside each lane.
      const lanes: PlannedCell[][] =
        plan.parallelBy === "agent"
          ? [...new Set(pending.map((c) => c.builder.agent))].map((a) => pending.filter((c) => c.builder.agent === a))
          : [pending];
      const perLane = plan.parallelBy === "agent" ? 1 : Math.max(1, plan.parallel ?? 1);
      const parallel = plan.parallelBy === "agent" ? lanes.length : perLane;
      if (plan.parallelBy === "agent") opts.log(`[bakeoff] lanes: ${lanes.map((l) => `${l[0]!.builder.agent}=${l.length}`).join(", ")}`);
      await Promise.all(
        lanes.map(async (queue) => {
          let next = 0;
          const worker = async (): Promise<void> => {
            while (next < queue.length) {
              const cell = queue[next++]!;
              if (overBudget(ctx)) {
                progress(ctx, cell.cellId, "not started (budget stop)");
                continue;
              }
              await runCell(ctx, mirror, cell, parallel);
            }
          };
          await Promise.all(Array.from({ length: Math.min(perLane, queue.length) }, () => worker()));
        }),
      );
    }
  }

  const resultsFile = path.join(outDir, "results.json");
  let results = assembleResults(ctx, all, readJson<BakeoffResultsFile>(resultsFile), startedAt);
  writeJson(resultsFile, results);

  if (phases.has("review")) {
    if (opts.driver === undefined) throw new HarnessError("bakeoff: the review phase needs a driver", "USAGE", 2);
    if (plan.judge.agent === "claude") process.env.AGENTIC_CODING_HARNESS_DEFAULT_CLAUDE_CONFIG = "1";
    if (plan.judge.agent === "agy" && !agyPreflighted) await preflightAgy(ctx, [plan.judge.model], "the agy judge");
    ctx.measure ??= ctx.deps.measure ?? (await loadMeasure());
    results = { ...(await reviewPhase(ctx, results)), endedAt: Date.now(), ...budgetFields(ctx) };
    writeJson(resultsFile, results);
  }

  if (phases.has("page")) {
    const render = ctx.deps.renderPage ?? (await loadRenderPage());
    fs.writeFileSync(path.join(outDir, "page.html"), render(results));
    opts.log(`[bakeoff] page: ${path.join(outDir, "page.html")}`);
  }

  const selectedIds = new Set(selected.map((c) => c.cellId));
  return { outDir, selected: selected.map((c) => c.cellId), cells: results.cells.filter((c) => selectedIds.has(c.cellId)), results, ...(phases.has("review") ? { reviewRan: true } : {}) };
}

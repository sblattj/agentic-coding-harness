// `ach bakeoff` (#281): token totals and the effort actually used, read from the
// builder's OWN transcripts (claude project jsonl + subagents, codex rollouts +
// spawned sub-agent rollouts), never from launch flags. Port of the throwaway
// tokens.py used for the opsx-vs-bare experiment, with the hard-coded paths gone.
//
// Sources (observed, see the verification notes in the PR):
//   claude  <projects>/<slug>/<sessionId>.jsonl (+ <sessionId>/subagents/*.jsonl).
//           Assistant lines are deduped by message.id (last wins); usage.iterations[]
//           (advisor_message iterations carry their own model) replace the top-level
//           usage when present. Effort: assistant `effort` + `api-request`
//           params.output_config.effort. Visible names: attachment skill_listing.names.
//   codex   rollout-<ts>-<sessionId>.jsonl under <sessions>/YYYY/MM/DD. Usage = deltas of
//           token_count.info.total_token_usage (input_tokens INCLUDES cached_input_tokens
//           and output_tokens INCLUDES reasoning_output_tokens). Effort: turn_context.
//           Spawned sub-agents write their own rollouts whose session_meta carries
//           parent_thread_id (also source.subagent.thread_spawn.parent_thread_id).
//   agy     no plain-text host transcript; ach's own raw log (raw/agy-<session>.jsonl) holds one
//           canonical `usage` event per model call plus a residual from result.usage (#302).
//           Summed per model, same rule as the driver's RunRecord.totals; lines of another
//           run appended to the same session file (a resume) are skipped by ach_chain.run.
//           output INCLUDES thinking; agy reports no effort, so effortSeen stays empty.
//   opencode opencode.db `session` rows: the root (native ses_ id from the raw log's `session`
//           event) + child sessions by parent_id (not in ach's raw log). tokens_reasoning is
//           added to output. Effort: model.variant (#313).
//   gemini  gemini's own per-model result stats, kept verbatim in ach's raw log (usage.extra.raw.models):
//           every model incl. the CLI's routing / compression calls, thoughts = total_tokens minus the
//           rest (the run record drops them). A run killed before its result line: the chat log
//           ~/.gemini/tmp/*/chats/session-*-<id8>.jsonl + chats/<sessionId>/*.jsonl sub-agents,
//           messages deduped by id (builder-model turns only) (#313).
//   copilot ~/.copilot/session-state/<id>/events.jsonl: last session.shutdown modelMetrics
//           (cumulative, so minus the last one before the run); inputTokens INCLUDES cache.
//   prime   ~/.prime/agent/sessions/<id>.jsonl + session-artifacts/<id>/**/*.jsonl children.
//   cursor, null, agents.d descriptors: ach's raw log, like agy (cursor's store.db has no tokens).
//   kiro, kiro-ide, metering:"none" descriptors: no token data at all -> tokensUnavailable(), never 0.
// ach's own rawTranscript is a normalized event log, not stream-json: for claude it is read only
// for a genuine stream-json `system`/`init` line (skills + slash_commands) and, when
// the host transcript is missing, for its final `usage` accounting.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ModelTokens, TokenMeasure, TokenUnavailable } from "./types.ts";

export interface MeasureOptions {
  agent: string;
  sessionId?: string;
  /** ach run id; scopes a raw log shared by several runs of one session (agy). */
  runId?: string;
  cwd: string;
  rawTranscript?: string;
  startedAt: number;
  endedAt: number;
  requestedEffort?: string;
  claudeProjectsDir?: string;
  codexSessionsDir?: string;
  /** The HOME the agent ran under (a confined cell or judge HOME); default: this process's HOME. Codex's
   *  visible skills and prompts are listed from here, never from the operator's real HOME (#298). */
  home?: string;
  /** RunRecord.metering: "none" means the agent has no usage source at all (an agents.d descriptor). */
  metering?: string;
  /** Test overrides for host stores; default: resolved under `home`. */
  opencodeDb?: string;
  geminiDir?: string;
  copilotStateDir?: string;
  primeAgentDir?: string;
}

const zero = (): ModelTokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 });
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

interface Acc {
  byModel: Record<string, ModelTokens>;
  effortSeen: Record<string, number>;
  names: Set<string>;
  transcripts: string[];
  subagents: number;
  /** Tokens of `advisor_message` usage iterations (identified by type, not model name). */
  advisor: number;
  advisorModels: Set<string>;
}

const newAcc = (): Acc => ({ byModel: {}, effortSeen: {}, names: new Set(), transcripts: [], subagents: 0, advisor: 0, advisorModels: new Set() });

function addTokens(acc: Acc, model: string, t: Partial<ModelTokens>): void {
  const slot = (acc.byModel[model] ??= zero());
  slot.input += t.input ?? 0;
  slot.output += t.output ?? 0;
  slot.cacheRead += t.cacheRead ?? 0;
  slot.cacheWrite += t.cacheWrite ?? 0;
  slot.reasoning += t.reasoning ?? 0;
}

function noteEffort(acc: Acc, v: unknown): void {
  if (typeof v === "string" && v !== "") acc.effortSeen[v] = (acc.effortSeen[v] ?? 0) + 1;
}

function readLines(file: string): Record<string, unknown>[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      const o: unknown = JSON.parse(line);
      if (isObj(o)) out.push(o);
    } catch {
      // a torn or non-JSON line is skipped, like the reference script
    }
  }
  return out;
}

function finish(acc: Acc, requestedEffort: string | undefined): TokenMeasure {
  const tokens = zero();
  for (const t of Object.values(acc.byModel)) {
    tokens.input += t.input;
    tokens.output += t.output;
    tokens.cacheRead += t.cacheRead;
    tokens.cacheWrite += t.cacheWrite;
    tokens.reasoning += t.reasoning;
  }
  const levels = Object.keys(acc.effortSeen);
  const total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  return {
    total,
    advisor: acc.advisor,
    excludingAdvisor: total - acc.advisor,
    advisorModels: [...acc.advisorModels].sort(),
    tokens,
    byModel: acc.byModel,
    subagents: acc.subagents,
    effortSeen: acc.effortSeen,
    effortOk: requestedEffort !== undefined && requestedEffort !== "" && levels.length > 0 && levels.every((l) => l === requestedEffort),
    transcripts: acc.transcripts,
    visibleNames: [...acc.names].sort(),
  };
}

// ---------------------------------------------------------------- claude

/** Claude's project dir name: every non-alphanumeric char of the cwd becomes `-` ("/", "." and "_" all observed). */
export function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

function findClaudeTranscript(projects: string, cwd: string, sessionId: string): string | undefined {
  const cwds = [cwd];
  try {
    const real = fs.realpathSync(cwd);
    if (real !== cwd) cwds.push(real);
  } catch {
    // cwd gone: the slug of the literal path still applies
  }
  for (const c of cwds) {
    const p = path.join(projects, claudeProjectSlug(c), `${sessionId}.jsonl`);
    if (fs.existsSync(p)) return p;
  }
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    return undefined;
  }
  for (const d of dirs) {
    const p = path.join(projects, d, `${sessionId}.jsonl`);
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

/** Fold one claude transcript (project file, subagent file, or stream-json raw) into acc. */
function foldClaudeLines(acc: Acc, lines: Record<string, unknown>[]): void {
  const last = new Map<string, Record<string, unknown>>();
  let anon = 0;
  for (const o of lines) {
    if (o.type === "api-request") {
      const params = isObj(o.params) ? o.params : {};
      const oc = isObj(params.output_config) ? params.output_config : {};
      noteEffort(acc, oc.effort);
    }
    if (o.type === "attachment" && isObj(o.attachment) && o.attachment.type === "skill_listing") {
      const names = o.attachment.names;
      if (Array.isArray(names)) {
        for (const n of names) if (typeof n === "string") acc.names.add(n);
      } else if (typeof o.attachment.content === "string") {
        for (const m of o.attachment.content.matchAll(/^- ([^\s:]+)/gm)) if (m[1] !== undefined) acc.names.add(m[1]);
      }
    }
    if (o.type === "system" && o.subtype === "init") collectInitNames(acc, o);
    if (o.type !== "assistant" || !isObj(o.message)) continue;
    const id = typeof o.message.id === "string" && o.message.id !== "" ? o.message.id : `anon-${anon++}`;
    last.set(id, o);
  }
  for (const o of last.values()) {
    const m = o.message as Record<string, unknown>;
    noteEffort(acc, o.effort);
    const model = typeof m.model === "string" ? m.model : "unknown";
    const u = isObj(m.usage) ? m.usage : {};
    const its = Array.isArray(u.iterations) && u.iterations.length > 0 ? u.iterations.filter(isObj) : [u];
    for (const it of its) {
      const isAdvisor = it.type === "advisor_message";
      const itModel = isAdvisor && typeof it.model === "string" ? it.model : model;
      const t = { input: num(it.input_tokens), output: num(it.output_tokens), cacheRead: num(it.cache_read_input_tokens), cacheWrite: num(it.cache_creation_input_tokens) };
      addTokens(acc, itModel, t);
      if (isAdvisor) {
        acc.advisor += t.input + t.output + t.cacheRead + t.cacheWrite;
        acc.advisorModels.add(itModel);
      }
    }
  }
}

function collectInitNames(acc: Acc, o: Record<string, unknown>): void {
  for (const key of ["skills", "slash_commands"]) {
    const v = o[key];
    if (!Array.isArray(v)) continue;
    for (const n of v) {
      if (typeof n === "string") acc.names.add(n);
      else if (isObj(n) && typeof n.name === "string") acc.names.add(n.name);
    }
  }
}

/** ach's normalized raw log: the last accounting-final `usage` event holds per-model totals. */
function foldAchRaw(acc: Acc, lines: Record<string, unknown>[]): boolean {
  let pick: Record<string, unknown> | undefined;
  for (const o of lines) {
    if (o.type !== "usage" || !isObj(o.data)) continue;
    if (o.finalAccounting === true || pick === undefined) pick = o.data;
  }
  if (pick === undefined || !Array.isArray(pick.models)) return false;
  for (const m of pick.models) {
    if (!isObj(m)) continue;
    addTokens(acc, typeof m.model === "string" ? m.model : "unknown", {
      input: num(m.input),
      output: num(m.output),
      cacheRead: num(m.cacheRead),
      cacheWrite: num(m.cacheWrite),
      reasoning: num(m.reasoning),
    });
  }
  return true;
}

function measureClaude(o: MeasureOptions): TokenMeasure | null {
  const projects = o.claudeProjectsDir ?? path.join(os.homedir(), ".claude", "projects");
  const acc = newAcc();
  const main = o.sessionId !== undefined ? findClaudeTranscript(projects, o.cwd, o.sessionId) : undefined;
  const rawLines = o.rawTranscript !== undefined && fs.existsSync(o.rawTranscript) ? readLines(o.rawTranscript) : [];
  if (main !== undefined && o.sessionId !== undefined) {
    foldClaudeLines(acc, readLines(main));
    acc.transcripts.push(main);
    const subDir = path.join(path.dirname(main), o.sessionId, "subagents");
    let subs: string[] = [];
    try {
      subs = fs.readdirSync(subDir).filter((f) => f.endsWith(".jsonl")).sort();
    } catch {
      // no subagents
    }
    for (const f of subs) {
      foldClaudeLines(acc, readLines(path.join(subDir, f)));
      acc.transcripts.push(path.join(subDir, f));
      acc.subagents++;
    }
    // Raw is used here only for init names (a genuine stream-json capture); its tokens are NOT added.
    for (const l of rawLines) if (l.type === "system" && l.subtype === "init") collectInitNames(acc, l);
    return finish(acc, o.requestedEffort);
  }
  if (rawLines.length === 0 || o.rawTranscript === undefined) return null;
  // Host transcript missing: fall back to the raw file (stream-json assistant lines, else ach's usage events).
  if (rawLines.some((l) => l.type === "assistant")) foldClaudeLines(acc, rawLines);
  else {
    if (!foldAchRaw(acc, rawLines)) return null;
    for (const l of rawLines) if (l.type === "system" && l.subtype === "init") collectInitNames(acc, l);
  }
  acc.transcripts.push(o.rawTranscript);
  return finish(acc, o.requestedEffort);
}

// ---------------------------------------------------------------- codex

function localDayDirs(root: string, from: number, to: number): string[] {
  const dirs: string[] = [];
  const d = new Date(from);
  d.setHours(0, 0, 0, 0);
  const end = new Date(to);
  end.setHours(0, 0, 0, 0);
  for (let guard = 0; d.getTime() <= end.getTime() && guard < 400; guard++) {
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    dirs.push(path.join(root, String(d.getFullYear()), mm, dd));
    d.setDate(d.getDate() + 1);
  }
  return dirs;
}

function rolloutsIn(dirs: string[]): string[] {
  const out: string[] = [];
  for (const dir of dirs) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names.sort()) if (/^rollout-.*\.jsonl$/.test(n)) out.push(path.join(dir, n));
  }
  return out;
}

function allRollouts(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let ents: fs.Dirent[] = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (e.isFile() && /^rollout-.*\.jsonl$/.test(e.name)) out.push(p);
    }
  };
  walk(root, 0);
  return out.sort();
}

interface RolloutMeta {
  file: string;
  id: string;
  parent?: string;
  cwd?: string;
  ts?: number;
  isSub: boolean;
}

function rolloutMeta(file: string): RolloutMeta | undefined {
  let first = "";
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(1 << 20);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      first = buf.subarray(0, n).toString("utf8").split("\n")[0] ?? "";
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
  let o: unknown;
  try {
    o = JSON.parse(first);
  } catch {
    // The first line can exceed the buffer (huge base_instructions): fall back to a full read.
    o = readLines(file)[0];
  }
  if (!isObj(o) || o.type !== "session_meta" || !isObj(o.payload)) return undefined;
  const p = o.payload;
  const spawn = isObj(p.source) && isObj(p.source.subagent) && isObj(p.source.subagent.thread_spawn) ? p.source.subagent.thread_spawn : undefined;
  const parent = typeof p.parent_thread_id === "string" ? p.parent_thread_id : typeof spawn?.parent_thread_id === "string" ? spawn.parent_thread_id : undefined;
  const ts = typeof p.timestamp === "string" ? Date.parse(p.timestamp) : undefined;
  return {
    file,
    id: typeof p.id === "string" ? p.id : "",
    ...(parent !== undefined ? { parent } : {}),
    ...(typeof p.cwd === "string" ? { cwd: p.cwd } : {}),
    ...(ts !== undefined && !Number.isNaN(ts) ? { ts } : {}),
    isSub: spawn !== undefined,
  };
}

/** Fold one rollout: usage = deltas of cumulative total_token_usage, attributed to the model of the latest turn_context. Returns spawn_agent call count. */
function foldCodexRollout(acc: Acc, file: string): number {
  let model = "unknown";
  let prev = zero();
  let spawns = 0;
  for (const o of readLines(file)) {
    const p = isObj(o.payload) ? o.payload : {};
    if (o.type === "turn_context") {
      if (typeof p.model === "string" && p.model !== "") model = p.model;
      const cm = isObj(p.collaboration_mode) && isObj(p.collaboration_mode.settings) ? p.collaboration_mode.settings : {};
      const eff = p.effort ?? p.reasoning_effort ?? cm.reasoning_effort;
      noteEffort(acc, eff);
    } else if (o.type === "response_item" && p.type === "function_call" && p.name === "spawn_agent") {
      spawns++;
    } else if (o.type === "event_msg" && p.type === "token_count" && isObj(p.info) && isObj(p.info.total_token_usage)) {
      const u = p.info.total_token_usage;
      const cached = num(u.cached_input_tokens);
      const write = num(u.cache_write_input_tokens);
      // input_tokens includes cached (and cache-write) tokens; split them out so total never double counts.
      const cur: ModelTokens = {
        input: Math.max(0, num(u.input_tokens) - cached - write),
        output: num(u.output_tokens),
        cacheRead: cached,
        cacheWrite: write,
        reasoning: num(u.reasoning_output_tokens),
      };
      const reset = cur.output < prev.output || cur.input + cur.cacheRead + cur.cacheWrite < prev.input + prev.cacheRead + prev.cacheWrite;
      const base = reset ? zero() : prev;
      addTokens(acc, model, {
        input: cur.input - base.input,
        output: cur.output - base.output,
        cacheRead: cur.cacheRead - base.cacheRead,
        cacheWrite: cur.cacheWrite - base.cacheWrite,
        reasoning: cur.reasoning - base.reasoning,
      });
      prev = cur;
    }
  }
  acc.transcripts.push(file);
  return spawns;
}

function listDir(dir: string, want: "dirs" | "mdfiles"): string[] {
  let ents: string[] = [];
  try {
    ents = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const n of ents) {
    if (n.startsWith(".")) continue;
    let st: fs.Stats;
    try {
      st = fs.statSync(path.join(dir, n));
    } catch {
      continue;
    }
    if (want === "dirs" && st.isDirectory()) out.push(n);
    if (want === "mdfiles" && st.isFile() && n.endsWith(".md")) out.push(n.slice(0, -3));
  }
  return out;
}

function measureCodex(o: MeasureOptions): TokenMeasure | null {
  const root = o.codexSessionsDir ?? path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"), "sessions");
  const dirs = localDayDirs(root, o.startedAt - 86_400_000, o.endedAt + 86_400_000); // +-1 day: a rollout dir is the local start date; children can cross midnight
  const inWindow = rolloutsIn(dirs);
  let metas = inWindow.map(rolloutMeta).filter((m): m is RolloutMeta => m !== undefined);
  let main: RolloutMeta | undefined;
  if (o.sessionId !== undefined) {
    main = metas.find((m) => m.id === o.sessionId || path.basename(m.file).includes(o.sessionId as string));
    if (main === undefined) {
      const hit = allRollouts(root).find((f) => path.basename(f).includes(o.sessionId as string));
      const meta = hit !== undefined ? rolloutMeta(hit) : undefined;
      if (meta !== undefined) {
        main = meta;
        metas = [...metas, meta];
      }
    }
  } else {
    const cands = metas.filter((m) => !m.isSub && m.cwd === o.cwd && m.ts !== undefined && m.ts >= o.startedAt - 60_000 && m.ts <= o.endedAt);
    main = cands.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0))[0];
  }
  if (main === undefined) return null;

  // Spawned sub-agents: their own rollouts, linked by parent_thread_id; recurse for grandchildren.
  const family: RolloutMeta[] = [main];
  const ids = new Set([main.id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const m of metas) {
      if (m.parent !== undefined && ids.has(m.parent) && !ids.has(m.id)) {
        ids.add(m.id);
        family.push(m);
        grew = true;
      }
    }
  }

  const acc = newAcc();
  let spawns = 0;
  for (const m of family) spawns += foldCodexRollout(acc, m.file);
  const children = family.length - 1;
  // Children found are folded in; if fewer rollouts than spawn calls turned up, the spawn count is the floor.
  acc.subagents = Math.max(children, spawns);

  const home = o.home ?? os.homedir();
  for (const dir of [path.join(o.cwd, ".agents", "skills"), path.join(home, ".agents", "skills")]) for (const n of listDir(dir, "dirs")) acc.names.add(n);
  for (const dir of [path.join(o.cwd, ".codex", "prompts"), path.join(home, ".codex", "prompts")]) for (const n of listDir(dir, "mdfiles")) acc.names.add(n);
  return finish(acc, o.requestedEffort);
}

// ---------------------------------------------------------------- agy

function measureAgy(o: MeasureOptions): TokenMeasure | null {
  if (o.rawTranscript === undefined || !fs.existsSync(o.rawTranscript)) return null;
  const acc = newAcc();
  let seen = false;
  for (const l of readLines(o.rawTranscript)) {
    if (l.type !== "usage" || !isObj(l.usage)) continue;
    const chainRun = isObj(l.ach_chain) && typeof l.ach_chain.run === "string" ? l.ach_chain.run : undefined;
    if (o.runId !== undefined && chainRun !== undefined && chainRun !== o.runId) continue;
    const u = l.usage;
    // Placeholder zeros (extra.tokensAvailable === false) never count, as in the driver's totals.
    if (isObj(u.extra) && u.extra.tokensAvailable === false) continue;
    seen = true;
    addTokens(acc, typeof u.model === "string" && u.model !== "" ? u.model : "unknown", {
      input: num(u.inputTokens),
      output: num(u.outputTokens),
      cacheRead: num(u.cacheReadTokens),
      cacheWrite: num(u.cacheWriteTokens),
      reasoning: num(u.reasoningTokens),
    });
  }
  if (!seen) return null;
  acc.transcripts.push(o.rawTranscript);
  return { ...finish(acc, o.requestedEffort), source: "ach-raw" };
}

// ---------------------------------------------------------------- ach raw log (agy, cursor, null, descriptors; fallback for the rest)

/** Canonical `usage` events of this run in ach's own raw log, summed per model (the driver's RunRecord.totals
 *  rule): lines of another run appended to the same session file (a resume) are skipped by ach_chain.run,
 *  placeholder records (extra.tokensAvailable === false) never count, and a log whose records are all zero
 *  is no measure (kiro writes zero records without the flag). NOT independent of recordTokens. */
function foldRawUsage(acc: Acc, file: string, runId: string | undefined, foldReasoning: boolean): boolean {
  let sum = 0;
  for (const l of readLines(file)) {
    if (l.type !== "usage" || !isObj(l.usage)) continue;
    const chainRun = isObj(l.ach_chain) && typeof l.ach_chain.run === "string" ? l.ach_chain.run : undefined;
    if (runId !== undefined && chainRun !== undefined && chainRun !== runId) continue;
    const u = l.usage;
    if (isObj(u.extra) && u.extra.tokensAvailable === false) continue;
    const t = { input: num(u.inputTokens), output: num(u.outputTokens), cacheRead: num(u.cacheReadTokens), cacheWrite: num(u.cacheWriteTokens), reasoning: num(u.reasoningTokens) };
    // Hosts whose output EXCLUDES reasoning (opencode) fold it in, so total keeps "reasoning inside output".
    if (foldReasoning) t.output += t.reasoning;
    sum += t.input + t.output + t.cacheRead + t.cacheWrite;
    addTokens(acc, typeof u.model === "string" && u.model !== "" ? u.model : "unknown", t);
  }
  return sum > 0;
}

function measureAchRaw(o: MeasureOptions, foldReasoning = false): TokenMeasure | null {
  if (o.rawTranscript === undefined || !fs.existsSync(o.rawTranscript)) return null;
  const acc = newAcc();
  if (!foldRawUsage(acc, o.rawTranscript, o.runId, foldReasoning)) return null;
  acc.transcripts.push(o.rawTranscript);
  return { ...finish(acc, o.requestedEffort), source: "ach-raw" };
}

/** Native session ids announced in ach's raw log (`session` events) for this run, first seen first. */
function rawSessionIds(o: MeasureOptions): string[] {
  if (o.rawTranscript === undefined) return [];
  const out: string[] = [];
  for (const l of readLines(o.rawTranscript)) {
    if (l.type !== "session" || typeof l.sessionId !== "string") continue;
    const chainRun = isObj(l.ach_chain) && typeof l.ach_chain.run === "string" ? l.ach_chain.run : undefined;
    if (o.runId !== undefined && chainRun !== undefined && chainRun !== o.runId) continue;
    if (!out.includes(l.sessionId)) out.push(l.sessionId);
  }
  return out;
}

const homeOf = (o: MeasureOptions): string => o.home ?? os.homedir();
/** XDG_DATA_HOME applies only to the operator's own HOME; a cell HOME is always <home>/.local/share (cellHomeEnv). */
const dataHome = (o: MeasureOptions): string =>
  o.home === undefined && process.env.XDG_DATA_HOME !== undefined && process.env.XDG_DATA_HOME !== "" ? process.env.XDG_DATA_HOME : path.join(homeOf(o), ".local", "share");

// ---------------------------------------------------------------- opencode

interface OpencodeRow {
  id: string;
  parent_id: string | null;
  model: string | null;
  tokens_input: number;
  tokens_output: number;
  tokens_reasoning: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
}

const OPENCODE_COLS = "id, parent_id, model, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write";

/** Read-only `sqlite3 -json` query (the opencode adapter's Node path; synchronous, no driver dependency). */
function sqliteJson(db: string, sql: string): Record<string, unknown>[] | null {
  try {
    const out = execFileSync("sqlite3", ["-readonly", "-json", db, sql], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (out === "") return [];
    const v: unknown = JSON.parse(out);
    return Array.isArray(v) ? v.filter(isObj) : null;
  } catch {
    return null;
  }
}

const sqlStr = (s: string): string => `'${s.replace(/'/g, "''")}'`;

function opencodeRows(db: string, where: string): OpencodeRow[] | null {
  const rows = sqliteJson(db, `SELECT ${OPENCODE_COLS} FROM session WHERE ${where}`);
  if (rows === null) return null;
  return rows.map((r) => ({
    id: String(r.id),
    parent_id: typeof r.parent_id === "string" ? r.parent_id : null,
    model: typeof r.model === "string" ? r.model : null,
    tokens_input: num(r.tokens_input),
    tokens_output: num(r.tokens_output),
    tokens_reasoning: num(r.tokens_reasoning),
    tokens_cache_read: num(r.tokens_cache_read),
    tokens_cache_write: num(r.tokens_cache_write),
  }));
}

function measureOpencode(o: MeasureOptions): TokenMeasure | null {
  const db = o.opencodeDb ?? path.join(dataHome(o), "opencode", "opencode.db");
  if (!fs.existsSync(db)) return measureAchRaw(o, true);
  // ach usually records the `opencode-<uuid>` fallback id; the native ses_ id is in the raw log's `session` events
  // (older records carry it as sessionId). With neither, the root is the top-level session of this cwd and window.
  let roots: OpencodeRow[] = [];
  const ids = [...(o.sessionId?.startsWith("ses_") ? [o.sessionId] : []), ...rawSessionIds(o)].filter((s, i, a) => a.indexOf(s) === i);
  if (ids.length > 0) roots = opencodeRows(db, `id IN (${ids.map(sqlStr).join(", ")})`) ?? [];
  else {
    roots = opencodeRows(db, `parent_id IS NULL AND directory = ${sqlStr(o.cwd)} AND time_created BETWEEN ${Math.floor(o.startedAt - 60_000)} AND ${Math.ceil(o.endedAt)}`) ?? [];
    // Two top-level sessions in one cwd and window: which is this run's is unknown, so never sum both.
    if (roots.length > 1) {
      const raw = measureAchRaw(o, true);
      return raw === null ? null : { ...raw, notes: [`opencode.db has ${roots.length} top-level sessions for this cwd and window; measured from ach's raw log instead`] };
    }
  }
  if (roots.length === 0) return measureAchRaw(o, true);
  // Sub-agent (task tool) sessions are their own rows, linked by parent_id: neither in the parent row nor in ach's raw log.
  const family = [...roots];
  const seen = new Set(roots.map((r) => r.id));
  let frontier = roots.map((r) => r.id);
  for (let depth = 0; frontier.length > 0 && depth < 8; depth++) {
    const kids = (opencodeRows(db, `parent_id IN (${frontier.map(sqlStr).join(", ")})`) ?? []).filter((r) => !seen.has(r.id));
    for (const k of kids) seen.add(k.id);
    family.push(...kids);
    frontier = kids.map((k) => k.id);
  }
  const acc = newAcc();
  for (const r of family) {
    let model = "unknown";
    try {
      const m: unknown = r.model === null ? null : JSON.parse(r.model);
      if (isObj(m)) {
        if (typeof m.id === "string" && m.id !== "") model = typeof m.providerID === "string" && m.providerID !== "" ? `${m.providerID}/${m.id}` : m.id;
        if (r.parent_id === null || roots.some((x) => x.id === r.id)) noteEffort(acc, m.variant);
      }
    } catch {
      // a non-JSON model column keeps "unknown"
    }
    // opencode's output EXCLUDES reasoning (a step with output 0, reasoning 8268): fold it in so total keeps it.
    addTokens(acc, model, { input: r.tokens_input, output: r.tokens_output + r.tokens_reasoning, cacheRead: r.tokens_cache_read, cacheWrite: r.tokens_cache_write, reasoning: r.tokens_reasoning });
  }
  acc.subagents = family.length - roots.length;
  acc.transcripts.push(`${db}#session=${roots.map((r) => r.id).join(",")}`);
  return { ...finish(acc, o.requestedEffort), source: "host" };
}

// ---------------------------------------------------------------- gemini

function listFiles(dir: string, re: RegExp): string[] {
  try {
    return fs.readdirSync(dir).filter((n) => re.test(n)).sort().map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

function geminiHeader(file: string): Record<string, unknown> | undefined {
  const first = readLines(file)[0];
  return first !== undefined && typeof first.sessionId === "string" ? first : undefined;
}

/** Fold one gemini chat file: `type:"gemini"` messages deduped by id (the CLI rewrites a message 2-3 times), last wins. */
function foldGeminiChat(acc: Acc, file: string): boolean {
  const last = new Map<string, Record<string, unknown>>();
  const take = (m: unknown): void => {
    if (!isObj(m) || m.type !== "gemini" || typeof m.id !== "string" || !isObj(m.tokens)) return;
    last.set(m.id, m);
  };
  for (const l of readLines(file)) {
    if (isObj(l.$set) && Array.isArray(l.$set.messages)) for (const m of l.$set.messages) take(m);
    else take(l);
  }
  for (const m of last.values()) {
    const t = m.tokens as Record<string, unknown>;
    const cached = num(t.cached);
    // input INCLUDES cached; output EXCLUDES thoughts (total = input + output + thoughts + tool).
    addTokens(acc, typeof m.model === "string" && m.model !== "" ? m.model : "unknown", {
      input: Math.max(0, num(t.input) - cached),
      output: num(t.output) + num(t.thoughts) + num(t.tool),
      cacheRead: cached,
      cacheWrite: 0,
      reasoning: num(t.thoughts),
    });
  }
  return last.size > 0;
}

function measureGemini(o: MeasureOptions): TokenMeasure | null {
  // gemini's own per-model result stats cover the whole run: the builder model with its sub-agents AND the CLI's
  // routing / compression calls on other models (often most of the spend). ach keeps them verbatim in the raw
  // log; its run record maps them without thoughts. Preferred whenever the run reached its result line.
  const stats = newAcc();
  const statModels = foldGeminiStats(stats, o);
  if (statModels.length > 0) {
    stats.transcripts.push(o.rawTranscript as string);
    return { ...finish(stats, o.requestedEffort), source: "ach-raw", notes: [`gemini's own per-model result stats (${statModels.join(", ")}), thoughts included; ach's run record omits thoughts`] };
  }
  // No result stats (killed or timed-out run): the chat log, which holds the builder model's turns only.
  const host = measureGeminiChats(o);
  if (host !== null) return host;
  return measureAchRaw(o);
}

function measureGeminiChats(o: MeasureOptions): TokenMeasure | null {
  const tmp = o.geminiDir ?? path.join(homeOf(o), ".gemini", "tmp");
  let projects: string[] = [];
  try {
    projects = fs.readdirSync(tmp).sort();
  } catch {
    return null;
  }
  const sid = o.sessionId !== undefined && !o.sessionId.startsWith("gemini-") ? o.sessionId : undefined;
  let hash: string | undefined;
  try {
    hash = createHash("sha256").update(fs.realpathSync(o.cwd)).digest("hex");
  } catch {
    hash = createHash("sha256").update(o.cwd).digest("hex");
  }
  const mains: { file: string; id: string }[] = [];
  for (const p of projects) {
    const chats = path.join(tmp, p, "chats");
    for (const f of listFiles(chats, /^session-.*\.jsonl$/)) {
      if (sid !== undefined && !path.basename(f).includes(sid.slice(0, 8))) continue;
      const h = geminiHeader(f);
      if (h === undefined || h.kind === "subagent") continue;
      if (sid !== undefined ? h.sessionId === sid : h.projectHash === hash && inWindow(h.startTime, o)) mains.push({ file: f, id: h.sessionId as string });
    }
  }
  // Two sessions in one cwd and window: which is this run's is unknown, so never sum both.
  if (mains.length === 0 || (sid === undefined && mains.length > 1)) return null;
  const acc = newAcc();
  for (const m of mains) {
    foldGeminiChat(acc, m.file);
    acc.transcripts.push(m.file);
    // Sub-agents write chats/<parentSessionId>/<subagentSessionId>.jsonl.
    for (const f of listFiles(path.join(path.dirname(m.file), m.id), /\.jsonl$/)) {
      if (foldGeminiChat(acc, f)) acc.subagents++;
      acc.transcripts.push(f);
    }
  }
  if (Object.keys(acc.byModel).length === 0) return null;
  return {
    ...finish(acc, o.requestedEffort),
    source: "host",
    notes: ["the run ended before gemini's result stats: measured from its chat log, which holds the builder model's turns only (the CLI's own calls on other models are missing)"],
  };
}

/** This run's per-model gemini result stats (usage.extra.raw.models) from ach's raw log. total_tokens is the one
 *  consistent field: input_tokens INCLUDES cached for some models, EXCLUDES it for others (input_tokens < cached),
 *  and for some the slices even add up to more than total_tokens. So each model's total is total_tokens; output
 *  and cache read are taken as reported, uncached input is clamped to what is left, and thoughts are the rest. */
function foldGeminiStats(acc: Acc, o: MeasureOptions): string[] {
  if (o.rawTranscript === undefined) return [];
  const added = new Set<string>();
  for (const l of readLines(o.rawTranscript)) {
    if (l.type !== "usage" || !isObj(l.usage)) continue;
    const chainRun = isObj(l.ach_chain) && typeof l.ach_chain.run === "string" ? l.ach_chain.run : undefined;
    if (o.runId !== undefined && chainRun !== undefined && chainRun !== o.runId) continue;
    const models = isObj(l.usage.extra) && isObj(l.usage.extra.raw) && isObj(l.usage.extra.raw.models) ? l.usage.extra.raw.models : {};
    for (const [model, v] of Object.entries(models)) {
      if (!isObj(v)) continue;
      const cached = num(v.cached);
      const inTok = num(v.input_tokens);
      const out = num(v.output_tokens);
      const total = num(v.total_tokens);
      let uncached = inTok >= cached ? inTok - cached : inTok;
      let cacheRead = cached;
      let thoughts = 0;
      if (total > 0) {
        cacheRead = Math.min(cached, Math.max(0, total - out));
        uncached = Math.min(uncached, Math.max(0, total - out - cacheRead));
        thoughts = Math.max(0, total - out - cacheRead - uncached);
      }
      if (uncached + cacheRead + out + thoughts === 0) continue;
      addTokens(acc, model, { input: uncached, output: out + thoughts, cacheRead, cacheWrite: 0, reasoning: thoughts });
      added.add(model);
    }
  }
  return [...added];
}

function inWindow(iso: unknown, o: MeasureOptions): boolean {
  const t = typeof iso === "string" ? Date.parse(iso) : NaN;
  return !Number.isNaN(t) && t >= o.startedAt - 60_000 && t <= o.endedAt;
}

// ---------------------------------------------------------------- copilot

type CopilotUsage = Record<string, ModelTokens>;

function copilotShutdownUsage(d: Record<string, unknown>): CopilotUsage {
  const out: CopilotUsage = {};
  const mm = isObj(d.modelMetrics) ? d.modelMetrics : {};
  for (const [model, v] of Object.entries(mm)) {
    const u = isObj(v) && isObj(v.usage) ? v.usage : undefined;
    if (u === undefined) continue;
    const cacheRead = num(u.cacheReadTokens);
    const cacheWrite = num(u.cacheWriteTokens);
    // inputTokens INCLUDES the cache slices (31354 = 14586 uncached + 16768 cache read): split them out.
    out[model] = { input: Math.max(0, num(u.inputTokens) - cacheRead - cacheWrite), output: num(u.outputTokens), cacheRead, cacheWrite, reasoning: num(u.reasoningTokens) };
  }
  return out;
}

function measureCopilot(o: MeasureOptions): TokenMeasure | null {
  const root = o.copilotStateDir ?? path.join(o.home === undefined && process.env.COPILOT_HOME ? process.env.COPILOT_HOME : path.join(homeOf(o), ".copilot"), "session-state");
  const ids = [...(o.sessionId !== undefined ? [o.sessionId] : []), ...rawSessionIds(o)].filter((s, i, a) => a.indexOf(s) === i && /^[A-Za-z0-9-]+$/.test(s));
  const file = ids.map((s) => path.join(root, s, "events.jsonl")).find((f) => fs.existsSync(f));
  if (file === undefined) return measureAchRaw(o);
  // Each session.shutdown is CUMULATIVE for the session: this run = last shutdown in the run minus the last one before it (a resume).
  let final: CopilotUsage | undefined;
  let base: CopilotUsage | undefined;
  const acc = newAcc();
  for (const l of readLines(file)) {
    const d = isObj(l.data) ? l.data : {};
    const t = typeof l.timestamp === "string" ? Date.parse(l.timestamp) : NaN;
    // Effort of an earlier run of a resumed session is not this run's.
    if (l.type === "session.model_change" && !(t < o.startedAt)) noteEffort(acc, d.reasoningEffort);
    if (l.type !== "session.shutdown") continue;
    if (!Number.isNaN(t) && t < o.startedAt) base = copilotShutdownUsage(d);
    else final = copilotShutdownUsage(d);
  }
  if (final === undefined) return measureAchRaw(o);
  for (const [model, f] of Object.entries(final)) {
    const b = base?.[model] ?? zero();
    addTokens(acc, model, { input: f.input - b.input, output: f.output - b.output, cacheRead: f.cacheRead - b.cacheRead, cacheWrite: f.cacheWrite - b.cacheWrite, reasoning: f.reasoning - b.reasoning });
  }
  acc.transcripts.push(file);
  return { ...finish(acc, o.requestedEffort), source: "host" };
}

// ---------------------------------------------------------------- prime

function foldPrimeSession(acc: Acc, file: string): boolean {
  let any = false;
  for (const l of readLines(file)) {
    if (l.type === "thinking_level_change") noteEffort(acc, l.thinkingLevel);
    if (l.type !== "message" || !isObj(l.message) || l.message.role !== "assistant" || !isObj(l.message.usage)) continue;
    const u = l.message.usage;
    const t = { input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite) };
    if (t.input + t.output + t.cacheRead + t.cacheWrite === 0) continue;
    any = true;
    addTokens(acc, typeof l.message.model === "string" && l.message.model !== "" ? l.message.model : "unknown", t);
  }
  return any;
}

function walkJsonl(dir: string, depth = 0): string[] {
  let ents: fs.Dirent[] = [];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth < 6) out.push(...walkJsonl(p, depth + 1));
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

function measurePrime(o: MeasureOptions): TokenMeasure | null {
  const agentDir = o.primeAgentDir ?? path.join(homeOf(o), ".prime", "agent");
  const sid = o.sessionId;
  const root = sid !== undefined && /^[A-Za-z0-9-]+$/.test(sid) ? path.join(agentDir, "sessions", `${sid}.jsonl`) : undefined;
  if (root === undefined || !fs.existsSync(root)) return measureAchRaw(o);
  const acc = newAcc();
  if (!foldPrimeSession(acc, root)) return measureAchRaw(o);
  acc.transcripts.push(root);
  // Child sessions: session-artifacts/<rootId>/sub-*/<id>.jsonl. The root's child_usage_attributed lines are NOT used.
  for (const f of walkJsonl(path.join(agentDir, "session-artifacts", sid as string))) {
    if (foldPrimeSession(acc, f)) acc.subagents++;
    acc.transcripts.push(f);
  }
  return { ...finish(acc, o.requestedEffort), source: "host" };
}

// ---------------------------------------------------------------- no token data

/** Agents whose every usage record is a placeholder: they meter credits, never tokens. */
const CREDITS_ONLY = new Set(["kiro", "kiro-ide"]);

/**
 * Why a run that measureTranscripts could not measure has NO token data at all, or null when it may simply
 * be missing (no transcript, failed run). Never a zero: a builder that reports no tokens is "unavailable".
 */
export function tokensUnavailable(o: MeasureOptions): TokenUnavailable | null {
  if (CREDITS_ONLY.has(o.agent)) {
    let credits = 0;
    let records = 0;
    if (o.rawTranscript !== undefined) {
      for (const l of readLines(o.rawTranscript)) {
        if (l.type !== "usage" || !isObj(l.usage)) continue;
        const chainRun = isObj(l.ach_chain) && typeof l.ach_chain.run === "string" ? l.ach_chain.run : undefined;
        if (o.runId !== undefined && chainRun !== undefined && chainRun !== o.runId) continue;
        records++;
        if (isObj(l.usage.extra)) credits += num(l.usage.extra.credits);
      }
    }
    return {
      reason: `${o.agent} reports no token counts (its usage records carry extra.tokensAvailable false or zeros); it meters credits only`,
      ...(records > 0 ? { credits: Math.round(credits * 1e6) / 1e6 } : {}),
    };
  }
  if (o.metering === "none") return { reason: `${o.agent} has no usage source (RunRecord.metering "none"): tokens are n/a, not 0` };
  return null;
}

/** Token totals + recorded effort for one builder run; null when no transcript can be found (see tokensUnavailable). */
export function measureTranscripts(o: MeasureOptions): TokenMeasure | null {
  switch (o.agent) {
    case "claude":
      return measureClaude(o);
    case "codex":
      return measureCodex(o);
    case "agy":
      return measureAgy(o);
    case "opencode":
      return measureOpencode(o);
    case "gemini":
      return measureGemini(o);
    case "copilot":
      return measureCopilot(o);
    case "prime":
      return measurePrime(o);
    default:
      // cursor, null, kiro (only if a record ever carries real tokens), agents.d descriptors.
      return measureAchRaw(o);
  }
}

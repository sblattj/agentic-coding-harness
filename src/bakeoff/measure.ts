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
// ach's own rawTranscript is a normalized event log, not stream-json: for claude it is read only
// for a genuine stream-json `system`/`init` line (skills + slash_commands) and, when
// the host transcript is missing, for its final `usage` accounting.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ModelTokens, TokenMeasure } from "./types.ts";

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
  return finish(acc, o.requestedEffort);
}

/** Token totals + recorded effort for one builder run; null when no transcript can be found. */
export function measureTranscripts(o: MeasureOptions): TokenMeasure | null {
  if (o.agent === "claude") return measureClaude(o);
  if (o.agent === "codex") return measureCodex(o);
  if (o.agent === "agy") return measureAgy(o);
  return null;
}

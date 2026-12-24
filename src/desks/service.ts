// Stack service (#204): the ONE API the CLI (src/cli/desk.ts), the MCP desk
// tools (src/mcp/tools-desks.ts) and the Web API (src/web/desks-api.ts) call.
// Signatures are frozen by the orchestrator (wave 0); bodies are filled by the
// service seat. Every function takes an optional `stack` (default: the active
// stack, see resolveStack) and `stateDir` (default: core/store.ts stateDir()).
//
// Service-owned files in the stack dir (besides the ones listed in types.ts):
//   terminal.json  {kind, tmuxSession?, tmuxSocket?}: the terminal the panes live on,
//                  so lane windows, engine switches and `desk down` (other processes,
//                  no term options) reach the same tmux server. Absent = no panes.
//   lanes.log      one JSON line per lane start/stop.

import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { listRunRecords, type RunRecord } from "../core/registry.ts";
import { addKnownCost, costTotal } from "../core/cost-total.ts";
import { joinEstimates } from "../core/pricing.ts";
import { AGENTS, isKnownAgent } from "../core/types.ts";
import { resolveCaptureMode, STRIPPED } from "../core/capture.ts";
import { configuredCapturePolicy } from "../cli/config.ts";
import { stateDir as defaultStateDir } from "../core/store.ts";
import { loadLayout, deskPort, roleFiles } from "./config.ts";
import { engineKindFor } from "./engines/index.ts";
import { feedCallLive } from "./feeds.ts";
import { achSelfArgv } from "./self.ts";
import { compareVersions } from "./versions.ts";
import { VERSION } from "../version.ts";
import { hostAttach, hostEvents, hostHealth, hostRecord, hostSend, hostStop, hostStopIfIdle, hostTarget, type HostTarget } from "./host-client.ts";
import { spawnHost } from "./host.ts";
import {
  appendDecisionEvent,
  appendMessage,
  appendPendingLane,
  assertStackName,
  deskPaths,
  isEntryAlive,
  nextDecisionId,
  nextPendingLaneId,
  putEntry,
  readDecisions,
  readMessages,
  readHostToken,
  readPendingLanes,
  readRoster,
  removeEntry,
  reservedName,
  updateRoster,
  validName,
} from "./roster.ts";
import { fmtEscape, paneCommand } from "./term/tmux.ts";
import { terminalDriver } from "./term/index.ts";
import { DESKS_API_VERSION, ENGINE_PORT_OFFSET } from "./types.ts";
import type {
  DeskCostRow,
  DeskMessage,
  DeskSpec,
  Decision,
  DecisionOption,
  HostEvent,
  HostHealth,
  HostSpec,
  LaneRequest,
  LaneReservation,
  Layout,
  PaneSlot,
  PendingLane,
  Roster,
  RosterEntry,
  GoalStatus,
  RosterRow,
  RosterView,
  Sender,
  TerminalDriver,
  TerminalKind,
  TerminalRef,
} from "./types.ts";

export interface StackOpts {
  stack?: string;
  stateDir?: string;
}

export interface UpOpts extends StackOpts {
  /** desks.yaml path; default: ./desks.yaml, else ~/.config/ach/desks.yaml, else the built-in default layout. */
  layoutFile?: string;
  /** Override layout.portBase (test stacks run beside the live one). */
  portBase?: number;
  term?: TerminalKind;
  /** tmux: session that gets the `desks` window and one window per lane. */
  tmuxSession?: string;
  /** tmux: `-L <socket>` server name (tests use a private server). */
  tmuxSocket?: string;
}

/** Persisted terminal settings of a stack (terminal.json). */
export interface StackTerminal {
  kind: TerminalKind;
  tmuxSession?: string;
  tmuxSocket?: string;
}

/** How long a fresh host may take to report idle. */
// Must stay well below the 60 s request timeout of an MCP client calling lane_new: if startHost
// outlived it, the client would see "Request timed out" while the host was killed behind its back.
export const HOST_START_TIMEOUT_MS = 45_000;
/** How long a stopping host may take to exit before SIGTERM, then SIGKILL. */
export const HOST_STOP_TIMEOUT_MS = 10_000;
/** How long laneStop waits for a busy lane to finish its turn before stopping it anyway. */
export const LANE_STOP_GRACE_MS = 15_000;
/** After a busy lane goes idle, how long laneStop waits for the goal plugin's final verdict. */
export const LANE_STOP_GOAL_SETTLE_MS = 2_000;
/** Name of the DECISIONS desk when the layout has no desk with role "decisions". */
export const DECISIONS_DESK = "DECISIONS";
/** How long a deskSwitchEngine marker shields its entry from roster pruning. */
const SWITCH_GRACE_MS = 120_000;
/** A lane-name reservation (roster.starting) or an "approving" pending lane older than this is stale (crashed starter). */
const LANE_RESERVE_MS = HOST_START_TIMEOUT_MS + 15_000;
/** Shape of a runId that may be joined into events/<runId>.jsonl. */
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function ctx(o: StackOpts): { stateDir: string; stack: string } {
  const sd = o.stateDir ?? defaultStateDir();
  return { stateDir: sd, stack: resolveStack({ ...o, stateDir: sd }) };
}

function activeStackFile(stateDir: string): string {
  return join(stateDir, "desks", "active-stack");
}

function terminalFile(stateDir: string, stack: string): string {
  return join(deskPaths(stateDir, stack).root, "terminal.json");
}

export function readStackTerminal(stateDir: string, stack: string): StackTerminal | null {
  const f = terminalFile(stateDir, stack);
  if (!existsSync(f)) return null;
  try {
    const v = JSON.parse(readFileSync(f, "utf8")) as StackTerminal;
    return v && typeof v.kind === "string" ? v : null;
  } catch {
    return null;
  }
}

function writeStackTerminal(stateDir: string, stack: string, t: StackTerminal): void {
  const f = terminalFile(stateDir, stack);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, `${JSON.stringify(t, null, 2)}\n`);
}

function pidAlive(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function kill(pid: number | undefined, sig: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(pid, sig);
  } catch {
    /* already gone */
  }
}

async function waitUntil(pred: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (pred()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
}

/** True when nothing listens on 127.0.0.1:port (we could bind it). */
export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

/** Last lines of a log, reading only bytes from `fromByte` on (the host appends; older runs' lines are not this start's). */
function logTail(file: string, lines = 15, fromByte = 0): string {
  try {
    const text = readFileSync(file).subarray(fromByte).toString("utf8").trim();
    return text === "" ? "(no output)" : text.split("\n").slice(-lines).join("\n");
  } catch {
    return "(no log)";
  }
}

function fileSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

function appendLanesLog(stateDir: string, stack: string, v: Record<string, unknown>): void {
  const f = deskPaths(stateDir, stack).lanesLog;
  mkdirSync(dirname(f), { recursive: true });
  appendFileSync(f, `${JSON.stringify({ at: Date.now(), ...v })}\n`);
}

/** State of the last `goal` event in a run's events file, or null when none (or no file). */
function lastGoalState(stateDir: string, stack: string, runId: string): GoalStatus["state"] | null {
  let text: string;
  try {
    text = readFileSync(join(deskPaths(stateDir, stack).events, `${runId}.jsonl`), "utf8");
  } catch {
    return null;
  }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] as string;
    if (l === "") continue;
    try {
      const ev = JSON.parse(l) as { type?: string; data?: { goal?: { state?: GoalStatus["state"] } } };
      if (ev.type === "goal" && typeof ev.data?.goal?.state === "string") return ev.data.goal.state;
    } catch {
      /* torn line */
    }
  }
  return null;
}

function readLanesLog(stateDir: string, stack: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(deskPaths(stateDir, stack).lanesLog, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as Record<string, unknown>];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/** The stack's resolved layout: layout.json written by deskUp, else the searched layout. */
function stackLayout(stateDir: string, stack: string): Layout {
  const f = deskPaths(stateDir, stack).layout;
  if (existsSync(f)) {
    try {
      return JSON.parse(readFileSync(f, "utf8")) as Layout;
    } catch (e) {
      throw new Error(`desks: corrupt layout ${f}: ${errText(e)}`);
    }
  }
  const { layout } = loadLayout();
  const r = readRoster(stateDir, stack);
  return { ...layout, portBase: r.portBase ?? layout.portBase, stack };
}

/** Name of the DECISIONS desk: the desk with role "decisions", else "DECISIONS". */
function decisionsName(stateDir: string, stack: string): string {
  try {
    return stackLayout(stateDir, stack).desks.find((d) => d.role === "decisions")?.name ?? DECISIONS_DESK;
  } catch {
    return DECISIONS_DESK;
  }
}

/** True for the human or the stack's decisions desk (role "decisions", else "DECISIONS"). The lane approval gate. */
export function isApprover(o: StackOpts & { name: string }): boolean {
  if (o.name === "human") return true;
  const { stateDir, stack } = ctx(o);
  return o.name === decisionsName(stateDir, stack);
}

function requireApprover(o: StackOpts & { by: Sender }, what: string): void {
  if (!isApprover({ ...o, name: o.by })) {
    throw new Error(`desks: ${what}: only the human or the decisions desk may decide pending lanes (you are ${o.by})`);
  }
}

// ---------------------------------------------------------------------------
// Host lifecycle
// ---------------------------------------------------------------------------

interface Started {
  spec: HostSpec;
  health: HostHealth;
  /** pid spawnHost returned (a launcher such as tsx when ACH_SELF_ARGV wraps the host). */
  spawnPid: number;
}

/** Write the spec, spawn the host, wait until /health says idle or busy for THIS runId. Throws with the log tail. */
async function startHost(stateDir: string, stack: string, spec: HostSpec): Promise<Started> {
  const p = deskPaths(stateDir, stack);
  mkdirSync(p.specs, { recursive: true });
  const specFile = join(p.specs, `${spec.name}.json`);
  // A fresh bearer token per host start (a switch spreads the old spec; never reuse its token).
  // It lives only in this file, so the file is 0600 (mode applies on create; chmod covers a rewrite).
  spec.token = randomBytes(32).toString("hex");
  writeFileSync(specFile, `${JSON.stringify(spec, null, 2)}\n`, { mode: 0o600 });
  chmodSync(specFile, 0o600);
  const logFile = join(p.logs, `${spec.name}.log`);
  const logStart = fileSize(logFile);
  const spawnPid = spawnHost(specFile, logFile);
  const url = `http://127.0.0.1:${spec.port}`;
  const deadline = Date.now() + HOST_START_TIMEOUT_MS;
  let last: HostHealth | null = null;
  for (;;) {
    last = await hostHealth(url, 1000);
    if (last !== null && last.runId === spec.runId) {
      // busy counts: a lane with a goal goes starting -> idle -> busy within ~60 ms, so a poll can miss idle.
      if (last.state === "idle" || last.state === "busy") return { spec, health: last, spawnPid };
      if (last.state === "error") break;
    }
    const gone = !pidAlive(spawnPid) && (last === null || last.runId !== spec.runId);
    if (gone || Date.now() >= deadline) break;
    await sleep(150);
  }
  // failed: make sure nothing is left behind
  if (last !== null && last.runId === spec.runId) {
    await stopPids(hostTarget(url, spec.token), [last.pid, spawnPid], { runId: spec.runId, specFile }, last.feedPid);
  } else {
    kill(spawnPid, "SIGKILL");
  }
  const why = last === null || last.runId !== spec.runId ? "no health answer" : `state ${last.state}`;
  throw new Error(`desks: host ${spec.name} did not become idle on port ${spec.port} (${why}); log ${logFile}:\n${logTail(logFile, 15, logStart)}`);
}

/** Which run a stop is for: the host must still answer for runId, a pid must still run this spec. */
interface HostIdent {
  runId: string;
  specFile: string;
}

/** True when pid is alive and its command line is `... desk host --spec <specFile>` (ours, not a reused pid). */
function isOurHostPid(pid: number, specFile: string): Promise<boolean> {
  if (!pidAlive(pid)) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }, (err, stdout) => {
      resolve(!err && stdout.includes("desk host") && stdout.includes(specFile));
    });
  });
}

/**
 * POST /stop (only when /health still answers for ident.runId), wait for our pids to exit (10 s),
 * then SIGTERM, then SIGKILL. A pid is ours when /health named it for this run or its command line
 * still runs ident.specFile; after a crash the port or a pid may belong to something else, which is
 * never stopped or signalled.
 */
async function stopPids(target: HostTarget, pids: number[], ident: HostIdent, _rosterFeedPid?: number): Promise<void> {
  const h = await hostHealth(target, 1500);
  const vouched = h !== null && h.runId === ident.runId;
  // The feed restarts on its own, so the roster's feedPid goes stale: only the live host's /health
  // for this run names a feed pid we may kill. Otherwise no feed pid is trusted.
  const feedPid = vouched ? h?.feedPid : undefined;
  const ours: number[] = [];
  for (const p of new Set(pids)) {
    if (!pidAlive(p)) continue;
    if ((vouched && p === h?.pid) ||(await isOurHostPid(p, ident.specFile))) ours.push(p);
  }
  if (vouched) {
    try {
      await hostStop(target);
    } catch {
      /* exiting or unreachable: fall through to signals */
    }
  }
  const all = () => ours.every((p) => !pidAlive(p));
  if (await waitUntil(all, HOST_STOP_TIMEOUT_MS)) return;
  for (const p of ours) kill(p, "SIGTERM");
  if (await waitUntil(all, 3000)) return;
  for (const p of ours) kill(p, "SIGKILL");
  // reached only while one of our host pids refuses to exit
  if (feedPid !== undefined && feedPid > 0) {
    kill(feedPid, "SIGKILL");
    try {
      process.kill(-feedPid, "SIGKILL"); // the feed leads its own process group
    } catch {
      /* gone */
    }
  }
  await waitUntil(all, 2000);
}

/** Pids recorded for an entry: the host pid, plus the launcher pid kept beside the spec. */
function entryPids(stateDir: string, stack: string, e: RosterEntry): number[] {
  const pids = [e.pid];
  const f = join(deskPaths(stateDir, stack).specs, `${e.name}.pid`);
  try {
    const n = Number.parseInt(readFileSync(f, "utf8").trim(), 10);
    if (Number.isInteger(n) && n > 0 && n !== e.pid) pids.push(n);
  } catch {
    /* none */
  }
  return pids;
}

function writeSpawnPid(stateDir: string, stack: string, name: string, pid: number): void {
  const f = join(deskPaths(stateDir, stack).specs, `${name}.pid`);
  writeFileSync(f, `${pid}\n`);
}

function specFileOf(stateDir: string, stack: string, name: string): string {
  return join(deskPaths(stateDir, stack).specs, `${name}.json`);
}

/** The entry's host with its bearer token (read from specs/<name>.json for this run). */
function entryTarget(stateDir: string, stack: string, e: Pick<RosterEntry, "name" | "url" | "runId">): HostTarget {
  return hostTarget(e.url, readHostToken(stateDir, stack, e.name, e.runId));
}

/**
 * The host of desk/lane `name` as a HostTarget (url plus its bearer token), for callers outside
 * this module that talk to a host directly (`ach desk chat`, `events --follow`). The token is
 * never part of the roster or any API answer.
 */
export function deskHostTarget(o: StackOpts & { name: string; url: string; runId?: string }): HostTarget {
  const { stateDir, stack } = ctx(o);
  return hostTarget(o.url, readHostToken(stateDir, stack, o.name, o.runId));
}

async function stopEntry(stateDir: string, stack: string, e: RosterEntry): Promise<void> {
  await stopPids(entryTarget(stateDir, stack, e), entryPids(stateDir, stack, e), { runId: e.runId, specFile: specFileOf(stateDir, stack, e.name) }, e.feedPid);
  rmSync(join(deskPaths(stateDir, stack).specs, `${e.name}.pid`), { force: true });
}

function entryFrom(s: Started, extra: Partial<RosterEntry>): RosterEntry {
  const { spec, health } = s;
  const e: RosterEntry = {
    name: spec.name,
    kind: spec.kind,
    role: spec.role,
    agent: spec.agent,
    engine: spec.engine,
    ...(spec.model !== undefined ? { model: spec.model } : {}),
    mcps: spec.mcps,
    port: spec.port,
    url: `http://127.0.0.1:${spec.port}`,
    pid: health.pid,
    runId: spec.runId,
    ...(spec.parentRunId !== undefined ? { parentRunId: spec.parentRunId } : {}),
    ...(health.sessionId !== undefined ? { sessionId: health.sessionId } : {}),
    ...(health.engineUrl !== undefined ? { engineUrl: health.engineUrl } : {}),
    cwd: spec.cwd,
    startedAt: Date.now(),
    ...(spec.goal !== undefined ? { goal: spec.goal.slice(0, 400) } : {}),
    ...(spec.launchedBy !== undefined ? { launchedBy: spec.launchedBy } : {}),
    ...(health.feedPid !== undefined ? { feedPid: health.feedPid } : {}),
    ...(spec.budgetUsd !== undefined ? { budgetUsd: spec.budgetUsd } : {}),
    ...(health.achVersion !== undefined ? { achVersion: health.achVersion } : {}),
    ...extra,
  };
  return e;
}

function pickServers(layout: Layout, mcps: string[]): HostSpec["mcpServers"] {
  if (!layout.mcpServers) return undefined;
  const out: NonNullable<HostSpec["mcpServers"]> = {};
  for (const m of mcps) if (layout.mcpServers[m]) out[m] = layout.mcpServers[m]!;
  return Object.keys(out).length > 0 ? out : undefined;
}

function deskHostSpec(stateDir: string, stack: string, layout: Layout, d: DeskSpec, port: number, agent?: string, model?: string): HostSpec {
  const ag = agent ?? d.agent ?? layout.agent ?? "opencode";
  const engine = engineKindFor(ag);
  const md = model ?? (agent === undefined ? d.model ?? layout.model : undefined);
  const servers = pickServers(layout, d.mcps);
  return {
    stack,
    stateDir,
    name: d.name,
    kind: "desk",
    role: d.role,
    roleFiles: roleFiles(layout, d.role),
    agent: ag,
    engine,
    ...(md !== undefined ? { model: md } : {}),
    mcps: [...d.mcps],
    ...(servers ? { mcpServers: servers } : {}),
    port,
    ...(engine === "opencode" ? { enginePort: port + ENGINE_PORT_OFFSET } : {}),
    cwd: d.cwd ?? layout.cwd ?? process.cwd(),
    runId: randomUUID(),
    ...(d.feed ? { feed: d.feed } : {}),
  };
}

// ---------------------------------------------------------------------------
// Terminals
// ---------------------------------------------------------------------------

async function driverFor(t: StackTerminal | null, kind?: TerminalKind): Promise<TerminalDriver | null> {
  const k = kind ?? t?.kind;
  if (!k || k === "none") return null;
  return terminalDriver(k, { tmuxSession: t?.tmuxSession, tmuxSocket: t?.tmuxSocket });
}

function tmuxRaw(socket: string | undefined, args: string[]): Promise<string> {
  const full = socket ? ["-L", socket, ...args] : args;
  return new Promise((resolve, reject) => {
    execFile("tmux", full, { encoding: "utf8", timeout: 15_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`tmux ${args[0]} failed: ${(stderr || err.message).trim()}`));
      else resolve(stdout);
    });
  });
}

/** The ref of pane `id` that `drv` just opened, carrying its ownership token when the driver has one. */
function refOf(drv: TerminalDriver, id: string): TerminalRef {
  const token = drv.tokenOf?.(id);
  return { kind: drv.kind, id, ...(token !== undefined ? { token } : {}) };
}

/**
 * A tmux ref without a token predates TerminalRef.token. Its %N may now be any pane (ids restart with the tmux
 * server) and the sidecar on disk may name a newer pane of ours that reused it, so it is never treated as ours:
 * at worst an old pane is left open, never a wrong one killed.
 */
function legacyTmuxRef(ref: TerminalRef): boolean {
  return ref.kind === "tmux" && (ref.token === undefined || ref.token === "");
}

/** True while `ref` still names the pane we opened (for tmux: the pane carries ref.token). */
async function paneAlive(drv: TerminalDriver, ref: TerminalRef | undefined): Promise<boolean> {
  if (!ref || ref.kind !== drv.kind || ref.id === "" || legacyTmuxRef(ref)) return false;
  return drv.alive(ref.id, ref.token);
}

/** Closes the pane `ref` names, only while it is still ours (exported for tests). */
export async function closePane(t: StackTerminal | null, ref: TerminalRef | undefined): Promise<void> {
  if (!ref || ref.kind === "none" || ref.id === "") return;
  if (legacyTmuxRef(ref)) {
    process.stderr.write(`desks: tmux pane ${ref.id} has no ownership token in the roster (recorded by an older version); not closing it\n`);
    return;
  }
  try {
    const drv = await driverFor(t?.kind === ref.kind ? t : { kind: ref.kind }, ref.kind);
    await drv?.close(ref.id, ref.token);
  } catch {
    /* already gone */
  }
}

type StackDir = { stateDir: string; stack: string };

async function attachArgv(e: RosterEntry, sd: StackDir): Promise<string[]> {
  try {
    return await hostAttach(entryTarget(sd.stateDir, sd.stack, e));
  } catch {
    return ["echo", `desk ${e.name}: host not reachable at ${e.url}`];
  }
}

/** Effective pane slot of desk i (unset = by index: left, right-top, right-bottom, then extra right panes). */
function slotOf(d: DeskSpec, i: number): PaneSlot | "extra" {
  if (d.pane) return d.pane;
  return (["left", "right-top", "right-bottom"] as const)[i] ?? "extra";
}

/** Opens the `desks` window (desk panes by slot) and one window per lane. Returns name -> ref. */
async function openLayout(t: StackTerminal, layout: Layout, entries: RosterEntry[], sd: StackDir): Promise<Record<string, TerminalRef>> {
  const out: Record<string, TerminalRef> = {};
  const drv = await driverFor(t);
  if (!drv) return out;
  const byName = new Map(entries.map((e) => [e.name, e]));
  const order: PaneSlot[] = ["left", "right-top", "right-bottom"];
  const desks = layout.desks
    .map((d, i) => ({ d, slot: slotOf(d, i), e: byName.get(d.name) }))
    .filter((x) => x.e !== undefined && x.e.kind === "desk" && x.slot !== "none")
    .sort((a, b) => {
      const ia = a.slot === "extra" ? 9 : order.indexOf(a.slot as PaneSlot);
      const ib = b.slot === "extra" ? 9 : order.indexOf(b.slot as PaneSlot);
      return ia - ib;
    });
  let left: string | undefined;
  let rightTop: string | undefined;
  let lastRight: string | undefined;
  let first: string | undefined;
  for (const { slot, e } of desks) {
    const entry = e as RosterEntry;
    const argv = await attachArgv(entry, sd);
    const base = { name: entry.name, cwd: entry.cwd, argv };
    let id: string;
    if (first === undefined) {
      id = await drv.open({ ...base, mode: "window", name: "desks" });
    } else if (slot === "right-top" || (slot === "right-bottom" && lastRight === undefined) || (slot === "extra" && lastRight === undefined)) {
      id = await drv.open({ ...base, mode: "right", of: left ?? first });
    } else if (slot === "left") {
      id = await drv.open({ ...base, mode: "right", of: first });
    } else {
      id = await drv.open({ ...base, mode: "down", of: lastRight ?? rightTop ?? first });
    }
    if (first === undefined) first = id;
    if (slot === "left") left = id;
    else {
      if (slot === "right-top") rightTop = id;
      lastRight = id;
    }
    out[entry.name] = refOf(drv, id);
  }
  const firstRef = first !== undefined ? refOf(drv, first) : undefined;
  for (const e of entries.filter((x) => x.kind === "lane")) {
    out[e.name] = refOf(drv, await openLaneWindow(drv, firstRef, e, sd));
  }
  return out;
}

async function openLaneWindow(drv: TerminalDriver, anyPane: TerminalRef | undefined, e: RosterEntry, sd: StackDir): Promise<string> {
  const argv = await attachArgv(e, sd);
  if (anyPane !== undefined && (await paneAlive(drv, anyPane))) {
    return drv.open({ mode: "tab", name: e.name, cwd: e.cwd, argv, of: anyPane.id });
  }
  return drv.open({ mode: "window", name: e.name, cwd: e.cwd, argv });
}

function anyDeskPane(entries: RosterEntry[], kind: TerminalKind): TerminalRef | undefined {
  return entries.find((e) => e.kind === "desk" && e.terminal?.kind === kind && e.terminal.id !== "" && !legacyTmuxRef(e.terminal))?.terminal;
}

// ---------------------------------------------------------------------------
// Stack lifecycle
// ---------------------------------------------------------------------------

/** Start every desk in the layout. Refuses when any desk of the stack is alive. */
export async function deskUp(o: UpOpts = {}): Promise<RosterView> {
  const stateDir = o.stateDir ?? defaultStateDir();
  const loaded = loadLayout(o.layoutFile);
  const layout: Layout = { ...loaded.layout };
  if (o.portBase !== undefined && o.portBase !== layout.portBase) {
    const derived = layout.portBase === 4800 ? "default" : `p${layout.portBase}`;
    if (layout.stack === undefined || layout.stack === derived) layout.stack = o.portBase === 4800 ? "default" : `p${o.portBase}`;
    layout.portBase = o.portBase;
    // parseLayout checked the file's portBase; the override moves every port, so re-check the top of the range
    // (the overlap checks are offsets and still hold).
    const top = o.portBase + layout.lanes.ports[1] + ENGINE_PORT_OFFSET;
    if (!Number.isInteger(o.portBase) || o.portBase < 1 || top > 65535) {
      throw new Error(
        `desks: portBase ${o.portBase} does not fit this layout: the last lane's opencode engine port, ${o.portBase} + ${layout.lanes.ports[1]} + ${ENGINE_PORT_OFFSET} = ${top}, must be <= 65535 (and portBase >= 1)`,
      );
    }
  }
  const stack = o.stack ?? layout.stack ?? "default";
  layout.stack = stack;
  if (layout.desks.length === 0) throw new Error("desks: the layout has no desks");

  const cur = readRoster(stateDir, stack);
  // An off desk has no host (its recorded pid may belong to someone else by now): never "alive".
  const alive = await Promise.all(Object.values(cur.entries).map(async (e) => (e.off === undefined && (await isEntryAlive(e)) ? e.name : null)));
  const live = alive.filter((n): n is string => n !== null);
  if (live.length > 0) throw new Error(`desks: stack "${stack}" is already up (alive: ${live.join(", ")}); run \`ach desk down\` first`);

  const ports = layout.desks.map((_, i) => deskPort(layout, i));
  const busy: number[] = [];
  for (const p of ports) if (!(await portFree(p))) busy.push(p);
  if (busy.length > 0) throw new Error(`desks: port(s) ${busy.join(", ")} already in use; pick another portBase (--port-base)`);

  // Resolve every spec (role files etc.) before starting anything, so a bad layout starts nothing.
  const specs = layout.desks.map((d, i) => deskHostSpec(stateDir, stack, layout, d, ports[i]!));

  const p = deskPaths(stateDir, stack);
  mkdirSync(p.root, { recursive: true });
  writeFileSync(p.layout, `${JSON.stringify(layout, null, 2)}\n`);
  await updateRoster(stateDir, stack, (r) => {
    r.entries = {};
    r.portBase = layout.portBase;
    if (loaded.file !== null) r.layoutFile = loaded.file;
    else delete r.layoutFile;
  });
  rmSync(terminalFile(stateDir, stack), { force: true });

  const results = await Promise.allSettled(specs.map((s) => startHost(stateDir, stack, s)));
  const ok = results.filter((r): r is PromiseFulfilledResult<Started> => r.status === "fulfilled").map((r) => r.value);
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed.length > 0) {
    await Promise.all(
      ok.map((s) => stopPids(hostTarget(`http://127.0.0.1:${s.spec.port}`, s.spec.token), [s.health.pid, s.spawnPid], { runId: s.spec.runId, specFile: specFileOf(stateDir, stack, s.spec.name) }, s.health.feedPid)),
    );
    throw new Error(failed.map((f) => errText(f.reason)).join("\n"));
  }
  for (const s of ok) {
    writeSpawnPid(stateDir, stack, s.spec.name, s.spawnPid);
    const pane = layout.desks.find((d) => d.name === s.spec.name)?.pane;
    await putEntry(stateDir, stack, entryFrom(s, pane !== undefined ? { pane } : {}));
  }

  mkdirSync(dirname(activeStackFile(stateDir)), { recursive: true });
  writeFileSync(activeStackFile(stateDir), `${stack}\n`);

  const term: TerminalKind = o.term ?? "tmux";
  const t: StackTerminal = { kind: term, ...(o.tmuxSession ? { tmuxSession: o.tmuxSession } : {}), ...(o.tmuxSocket ? { tmuxSocket: o.tmuxSocket } : {}) };
  writeStackTerminal(stateDir, stack, t);
  let note: string | undefined;
  if (term !== "none") {
    const entries = Object.values(readRoster(stateDir, stack).entries);
    try {
      const refs = await openLayout(t, layout, entries, { stateDir, stack });
      await updateRoster(stateDir, stack, (r) => {
        for (const [name, ref] of Object.entries(refs)) if (r.entries[name]) r.entries[name]!.terminal = ref;
      });
    } catch (e) {
      // The hosts are up and recorded: a pane failure must not leave a stack that refuses `desk up` and has no panes.
      note = `desks: stack "${stack}" is up but its ${term} panes could not be opened (${errText(e)}); run \`ach desk attach\` to open them`;
      process.stderr.write(`${note}\n`);
    }
  }
  const view = await deskRoster({ stack, stateDir });
  return note !== undefined ? { ...view, note } : view;
}

/** Stop every lane, then every desk (feed, pane, host). Leaves an empty roster and no processes. */
export async function deskDown(o: StackOpts = {}): Promise<{ stopped: string[] }> {
  const { stateDir, stack } = ctx(o);
  const t = readStackTerminal(stateDir, stack);
  const stopped: string[] = [];
  // Auto watchers first, so none turns a desk back on while the stack goes down.
  await stopAllWatchers(stateDir, stack);
  const entries = Object.values(readRoster(stateDir, stack).entries);
  const errors: string[] = [];
  for (const l of entries.filter((e) => e.kind === "lane")) {
    try {
      await laneStop({ stack, stateDir, name: l.name, by: "human", now: true });
      stopped.push(l.name);
    } catch (e) {
      if (/unknown lane/.test(errText(e))) continue; // a concurrent prune or lane stop already removed it
      errors.push(`${l.name}: ${errText(e)}`);
      // Stop it from the snapshot anyway: the roster is wiped below, so nothing may be left running.
      try {
        await closePane(t, l.terminal);
        await stopEntry(stateDir, stack, l);
      } catch (e2) {
        errors.push(`${l.name}: ${errText(e2)}`);
      }
    }
  }
  const desks = entries.filter((e) => e.kind === "desk");
  await Promise.all(
    desks.map(async (d) => {
      // Off desks too: an off whose stop failed or died midway leaves a live host behind (stopEntry is identity-checked).
      await closePane(t, d.terminal);
      await stopEntry(stateDir, stack, d);
      await removeEntry(stateDir, stack, d.name);
      stopped.push(d.name);
    }),
  );
  await updateRoster(stateDir, stack, (r) => {
    r.entries = {};
  });
  rmSync(terminalFile(stateDir, stack), { force: true });
  try {
    if (readFileSync(activeStackFile(stateDir), "utf8").trim() === stack) rmSync(activeStackFile(stateDir), { force: true });
  } catch {
    /* no active-stack */
  }
  if (errors.length > 0) throw new Error(`desks: stack "${stack}" is down, but stopping these lanes failed:\n${errors.join("\n")}`);
  return { stopped };
}

/** Close every pane of the stack and reopen the layout on `term` (sessions unchanged). */
export async function deskAttach(o: StackOpts & { term?: TerminalKind; tmuxSession?: string; tmuxSocket?: string } = {}): Promise<RosterView> {
  const { stateDir, stack } = ctx(o);
  const old = readStackTerminal(stateDir, stack);
  const entries = Object.values((await deskRoster({ stack, stateDir })).rows).filter((r) => r.state !== "dead" && r.state !== "off");
  for (const e of entries) await closePane(old, e.terminal);
  const kind: TerminalKind = o.term ?? old?.kind ?? "tmux";
  const sameKind = old?.kind === kind;
  const t: StackTerminal = {
    kind,
    ...((o.tmuxSession ?? (sameKind ? old?.tmuxSession : undefined)) ? { tmuxSession: o.tmuxSession ?? old?.tmuxSession } : {}),
    ...((o.tmuxSocket ?? (sameKind ? old?.tmuxSocket : undefined)) ? { tmuxSocket: o.tmuxSocket ?? old?.tmuxSocket } : {}),
  };
  writeStackTerminal(stateDir, stack, t);
  const refs = kind === "none" ? {} : await openLayout(t, stackLayout(stateDir, stack), entries, { stateDir, stack });
  await updateRoster(stateDir, stack, (r) => {
    for (const e of Object.values(r.entries)) {
      const ref = refs[e.name];
      if (ref) e.terminal = ref;
      else delete e.terminal;
    }
  });
  return deskRoster({ stack, stateDir });
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** Fire-and-forget delivery. Refuses self-send and unknown/dead targets (error lists known names). */
export async function deskSend(o: StackOpts & { from: Sender; to: string; text: string }): Promise<DeskMessage> {
  const { stateDir, stack } = ctx(o);
  if (o.from === o.to) throw new Error(`desks: ${o.from} cannot send to yourself`);
  if (typeof o.text !== "string" || o.text.trim() === "") throw new Error("desks: message text must not be empty");
  const roster = readRoster(stateDir, stack);
  const entries = Object.values(roster.entries);
  const aliveFlags = await Promise.all(entries.map((e) => e.off === undefined && isEntryAlive(e)));
  const live = entries.filter((_, i) => aliveFlags[i]).map((e) => e.name);
  const target = roster.entries[o.to];
  const known = live.length > 0 ? live.join(", ") : "(none)";
  if (!target) throw new Error(`desks: unknown desk or lane "${o.to}" in stack "${stack}"; live: ${known}`);
  if (target.off !== undefined) throw new DeskOffError(o.to, stack);
  if (!live.includes(o.to)) throw new Error(`desks: ${o.to} is not running (dead) in stack "${stack}"; live: ${known}`);
  const r = await hostSend(entryTarget(stateDir, stack, target), o.from, o.text);
  const message: DeskMessage = { id: r.id, from: o.from, to: o.to, text: o.text, at: Date.now(), delivered: r.delivered };
  // #72: messages.jsonl is a display log (deskInbox), delivery already went
  // through hostSend: below `full` for the recipient's agent it keeps the
  // routing fields and drops the text, like that desk's events file.
  const tier = resolveCaptureMode({ agent: target.agent, env: process.env, policy: configuredCapturePolicy() }).mode;
  appendMessage(stateDir, stack, tier === "full" ? message : { ...message, text: STRIPPED });
  const sender = roster.entries[o.from];
  if (sender && live.includes(o.from)) {
    try {
      await hostRecord(entryTarget(stateDir, stack, sender), "message_out", { message });
    } catch {
      /* the sender's transcript is best effort */
    }
  }
  return message;
}

/** Best-effort delivery: never throws (dead, unknown, human or self targets are skipped). */
async function tryDeliver(o: { stack: string; stateDir: string; from: Sender; to: Sender; text: string }): Promise<DeskMessage | null> {
  if (o.to === "human" || o.to === o.from) return null;
  try {
    return await deskSend(o);
  } catch {
    return null;
  }
}

async function rowsFor(stateDir: string, stack: string, entries: RosterEntry[], costs: DeskCostRow[]): Promise<RosterRow[]> {
  const flat = new Map<string, DeskCostRow>();
  const walk = (rs: DeskCostRow[]) => {
    for (const r of rs) {
      flat.set(r.runId, r);
      walk(r.lanes);
    }
  };
  walk(costs);
  return Promise.all(
    entries.map(async (e): Promise<RosterRow> => {
      const c0 = flat.get(e.runId);
      if (e.off !== undefined) {
        // No host to ask: an off desk is listed, never probed (its port may be someone else's now).
        const { feedPid: _f, terminal: _t, ...rest } = e;
        return { ...rest, state: "off", queueDepth: 0, ...rowCosts(c0), ...rowEstimates(c0) };
      }
      const h = await hostHealth(e.url, 1500);
      const ok = h !== null && h.runId === e.runId;
      const c = flat.get(e.runId);
      return {
        ...e,
        ...(ok && h.sessionId !== undefined ? { sessionId: h.sessionId } : {}),
        ...(ok && h.feedPid !== undefined ? { feedPid: h.feedPid } : {}),
        state: ok ? h.state : "dead",
        queueDepth: ok ? h.queueDepth : 0,
        ...(ok && h.goal !== undefined ? { goalStatus: h.goal } : {}),
        ...rowCosts(c),
        ...rowEstimates(c),
      };
    }),
  );
}

/** Live roster; prunes dead entries when prune is true (default true). */
export async function deskRoster(o: StackOpts & { me?: string; prune?: boolean } = {}): Promise<RosterView> {
  const { stateDir, stack } = ctx(o);
  let roster = readRoster(stateDir, stack);
  if (o.prune !== false) {
    const entries = Object.values(roster.entries);
    const flags = await Promise.all(entries.map((e) => e.off !== undefined || isEntryAlive(e)));
    const unhealthy = entries.filter((e, i) => !flags[i] && !isSwitching(stateDir, stack, e.name));
    // No /health answer is not proof of death (a slow host misses one probe): prune only when no
    // recorded pid is still our host process. A wedged host stays listed as dead until `desk down`.
    const hostGone = await Promise.all(
      unhealthy.map(async (e) => {
        const specFile = specFileOf(stateDir, stack, e.name);
        for (const pid of entryPids(stateDir, stack, e)) if (await isOurHostPid(pid, specFile)) return false;
        return true;
      }),
    );
    const dead = unhealthy.filter((_, i) => hostGone[i]);
    if (dead.length > 0) {
      const t = readStackTerminal(stateDir, stack);
      for (const d of dead) await closePane(t, d.terminal);
      const removed: RosterEntry[] = [];
      roster = await updateRoster(stateDir, stack, (r) => {
        for (const d of dead) {
          if (r.entries[d.name]?.runId !== d.runId || r.entries[d.name]?.off !== undefined) continue;
          delete r.entries[d.name];
          removed.push(d);
        }
      });
      // Only the caller whose update removed an entry records its end (concurrent rosters never double-log).
      for (const d of removed) {
        rmSync(join(deskPaths(stateDir, stack).specs, `${d.name}.pid`), { force: true });
        if (d.kind === "lane") {
          const goalState = lastGoalState(stateDir, stack, d.runId) ?? "dead";
          try {
            appendLanesLog(stateDir, stack, { event: "stop", name: d.name, by: "prune", goalState, runId: d.runId, entry: d });
          } catch {
            /* a roster read never fails on the log */
          }
        }
      }
    }
  }
  const entries = Object.values(roster.entries);
  const costs = await deskCosts({ stack, stateDir });
  const rows = await rowsFor(stateDir, stack, entries, costs);
  rows.sort((a, b) => (a.kind === b.kind ? a.port - b.port : a.kind === "desk" ? -1 : 1));
  return {
    version: DESKS_API_VERSION,
    stack,
    portBase: roster.portBase,
    ...(o.me !== undefined ? { me: o.me } : {}),
    rows,
    pendingLanes: readPendingLanes(stateDir, stack)
      .filter((p) => effectiveState(p) === "pending")
      .map((p) => (p.state === "pending" ? p : { ...p, state: "pending" as const })),
    openDecisions: readDecisions(stateDir, stack).filter((d) => d.state === "open"),
  };
}

/**
 * Recent messages to or from `name` (all when omitted), newest last.
 * `sinceMs` is an ABSOLUTE epoch-ms timestamp (keeps messages with at >= sinceMs), not a duration.
 * `limit` keeps the newest N after filtering.
 */
export async function deskInbox(o: StackOpts & { name?: string; limit?: number; sinceMs?: number } = {}): Promise<DeskMessage[]> {
  const { stateDir, stack } = ctx(o);
  return readMessages(stateDir, stack, {
    ...(o.name !== undefined ? { name: o.name } : {}),
    ...(o.limit !== undefined ? { limit: o.limit } : {}),
    ...(o.sinceMs !== undefined ? { sinceMs: o.sinceMs } : {}),
  });
}

function readEventsFile(file: string, since: number): HostEvent[] {
  if (!existsSync(file)) return [];
  const out: HostEvent[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line) as HostEvent;
      if (typeof ev.seq === "number" && ev.seq > since) out.push(ev);
    } catch {
      /* torn line */
    }
  }
  return out;
}

/** Host events of one desk/lane. */
export async function deskEvents(o: StackOpts & { name: string; since?: number }): Promise<HostEvent[]> {
  const { stateDir, stack } = ctx(o);
  assertDeskOrLaneName(o.name);
  const since = o.since ?? 0;
  const p = deskPaths(stateDir, stack);
  const e = readRoster(stateDir, stack).entries[o.name];
  if (e) {
    if (await isEntryAlive(e)) {
      try {
        return await hostEvents(entryTarget(stateDir, stack, e), since);
      } catch {
        /* fall back to the file */
      }
    }
    return readEventsFile(join(p.events, `${assertRunId(e.runId)}.jsonl`), since);
  }
  // Not in the roster (stopped): the last spec names its run.
  const specFile = join(p.specs, `${o.name}.json`);
  if (existsSync(specFile)) {
    let runId: unknown;
    try {
      runId = (JSON.parse(readFileSync(specFile, "utf8")) as HostSpec).runId;
    } catch {
      runId = undefined; // corrupt spec
    }
    if (runId !== undefined) return readEventsFile(join(p.events, `${assertRunId(runId)}.jsonl`), since);
  }
  throw new Error(`desks: unknown desk or lane "${o.name}" in stack "${stack}"`);
}

// ---------------------------------------------------------------------------
// Engine switch
// ---------------------------------------------------------------------------

/** Restart one desk on another engine/agent; keeps its roster slot, message history and decisions. */
export async function deskSwitchEngine(o: StackOpts & { name: string; agent: string; model?: string }): Promise<RosterEntry> {
  const { stateDir, stack } = ctx(o);
  assertDeskOrLaneName(o.name); // before the marker path is built from it
  // While the old host is down and the new one not yet in the roster, a concurrent
  // deskRoster() (MCP desk_roster, a web poll) must not prune the entry and kill its pane.
  const marker = switchingMarker(stateDir, stack, o.name);
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, `${process.pid}\n`);
  try {
    return await switchEngine({ ...o, stack, stateDir });
  } finally {
    rmSync(marker, { force: true });
  }
}

/** specs/<name>.switching: present while deskSwitchEngine restarts that desk. */
function switchingMarker(stateDir: string, stack: string, name: string): string {
  return join(deskPaths(stateDir, stack).specs, `${name}.switching`);
}

/** A fresh (< 2 min) switching marker protects an entry from pruning. */
function isSwitching(stateDir: string, stack: string, name: string): boolean {
  try {
    return Date.now() - statSync(switchingMarker(stateDir, stack, name)).mtimeMs < SWITCH_GRACE_MS;
  } catch {
    return false;
  }
}

async function switchEngine(o: StackOpts & { name: string; agent: string; model?: string }): Promise<RosterEntry> {
  const { stateDir, stack } = ctx(o);
  const old = readRoster(stateDir, stack).entries[o.name];
  if (!old) throw new Error(`desks: unknown desk "${o.name}" in stack "${stack}"`);
  if (old.kind !== "desk") throw new Error(`desks: ${o.name} is a lane; only desks switch engines`);
  if (old.off !== undefined) throw new Error(`desks: ${o.name} is off; turn it on first (\`ach desk on ${o.name}\`)`);
  if (typeof o.agent !== "string" || o.agent.trim() === "") throw new Error("desks: agent must be a non-empty string");
  // engineKindFor maps any name to the driver engine: refuse a typo here, before the running host is stopped.
  if (!isKnownAgent(o.agent)) throw new Error(`desks: unknown agent "${o.agent}"; known: ${AGENTS.join(", ")}`);
  const layout = stackLayout(stateDir, stack);
  const specFile = join(deskPaths(stateDir, stack).specs, `${o.name}.json`);
  let base: HostSpec | null = null;
  try {
    base = JSON.parse(readFileSync(specFile, "utf8")) as HostSpec;
    // A session id from an earlier reload belongs to the old engine: the new one starts fresh.
    delete base.resumeSessionId;
  } catch {
    base = null;
  }
  const d = layout.desks.find((x) => x.name === o.name);
  if (!base && !d) throw new Error(`desks: no spec or layout entry for ${o.name}`);
  const engine = engineKindFor(o.agent);
  const model = o.model ?? (o.agent === old.agent ? old.model : undefined);
  const spec: HostSpec = base
    ? {
        ...base,
        agent: o.agent,
        engine,
        runId: randomUUID(),
        port: old.port,
        roleFiles: currentRoleFiles(stateDir, stack, base),
      }
    : deskHostSpec(stateDir, stack, layout, d!, old.port, o.agent, model);
  if (model !== undefined) spec.model = model;
  else delete spec.model;
  if (engine === "opencode") spec.enginePort = old.port + ENGINE_PORT_OFFSET;
  else delete spec.enginePort;

  // The config to come back to when the new engine does not start: the old spec (or the old agent
  // from the layout) on the same port with a fresh runId (a reused runId would restart the events
  // seq and the run record; deskCosts groups a desk's runs by name, so its spend is kept).
  const restore: HostSpec = base
    ? { ...base, runId: randomUUID(), port: old.port }
    : deskHostSpec(stateDir, stack, layout, d!, old.port, old.agent, old.model);

  await stopEntry(stateDir, stack, old);
  let s: Started;
  try {
    if (!(await waitPortFree(old.port, 5000))) {
      throw new Error(`desks: port ${old.port} still busy after stopping ${o.name}`);
    }
    s = await startHost(stateDir, stack, spec);
  } catch (e) {
    // Keep the desk: restart the old config, then surface the original error.
    writeFileSync(switchingMarker(stateDir, stack, o.name), `${process.pid}\n`); // fresh grace for the restart
    let restored: Started;
    try {
      await waitPortFree(old.port, 5000);
      restored = await startHost(stateDir, stack, restore);
    } catch (e2) {
      throw new Error(`${errText(e)}\ndesks: restoring ${o.name} on ${old.agent} also failed: ${errText(e2)}`);
    }
    let paneNote = "";
    try {
      await installDesk(stateDir, stack, old, restored);
    } catch (e3) {
      paneNote = ` (pane not reopened: ${errText(e3)}; run \`ach desk attach\`)`;
    }
    throw new Error(`${errText(e)}\ndesks: ${o.name} was restored on its previous agent ${old.agent}${paneNote}`);
  }
  return installDesk(stateDir, stack, old, s);
}

/** Record a restarted desk in the roster in place of `old`, keeping its pane slot. */
async function installDesk(stateDir: string, stack: string, old: RosterEntry, s: Started): Promise<RosterEntry> {
  writeSpawnPid(stateDir, stack, s.spec.name, s.spawnPid);
  const entry = entryFrom(s, {
    ...(old.terminal ? { terminal: old.terminal } : {}),
    ...(old.pane !== undefined ? { pane: old.pane } : {}),
    ...(old.goal !== undefined && s.spec.goal === undefined ? { goal: old.goal } : {}),
  });
  await putEntry(stateDir, stack, entry);

  // Pane: keep the slot.
  const t = readStackTerminal(stateDir, stack);
  if (old.terminal && old.terminal.kind !== "none" && old.terminal.id !== "") {
    const argv = await attachArgv(entry, { stateDir, stack });
    if (old.terminal.kind === "tmux") {
      // Respawn in place only while the stored pane id is still the pane we opened (its @ach_run tag
      // matches): after a tmux restart the same %N can be a user's pane, which -k would kill.
      const tmuxDrv = await driverFor(t, "tmux");
      if (tmuxDrv !== null && (await paneAlive(tmuxDrv, old.terminal))) {
        try {
          await tmuxRaw(t?.tmuxSocket, ["respawn-pane", "-k", "-t", old.terminal.id, "-c", fmtEscape(entry.cwd), paneCommand(argv)]);
          return entry;
        } catch {
          /* pane gone: reopen below */
        }
      }
    }
    const drv = await driverFor(t, old.terminal.kind);
    if (drv) {
      await closePane(t, old.terminal);
      const others = Object.values(readRoster(stateDir, stack).entries).filter((e) => e.name !== entry.name);
      const id = await openLaneWindow(drv, anyDeskPane(others, drv.kind), entry, { stateDir, stack });
      entry.terminal = refOf(drv, id);
      await putEntry(stateDir, stack, entry);
    }
  }
  return entry;
}

async function waitPortFree(port: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await portFree(port)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
}

// ---------------------------------------------------------------------------
// Reload (same engine, same port, same agent session)
// ---------------------------------------------------------------------------

/** One desk's outcome of deskReload. */
export interface DeskReloadResult {
  name: string;
  /** True when the desk runs on a fresh host now. */
  ok: boolean;
  /** The new roster entry (ok only). */
  entry?: RosterEntry;
  /** True when the new host continues the previous agent session (same session id, history kept). */
  resumed: boolean;
  /** Agent session id before the reload, when there was one. */
  previousSessionId?: string;
  /** Agent session id after the reload. */
  sessionId?: string;
  /** Why the session was not resumed (ok but resumed false). */
  note?: string;
  /** `all` only: why this desk was left alone on purpose (the caller itself). Not an error. */
  skipped?: string;
  /** Why this desk was not reloaded (busy, self, not running, start failure). */
  error?: string;
}

/**
 * Restart a running desk's host on the same port with the same engine and agent session
 * (`ach desk reload`, MCP desk_reload, POST /api/desks/:name/reload). The new host reads its code
 * fresh, so a newer ach build and new desks MCP tools reach the desk; the spec (feed, MCPs, model)
 * and the roster slot (terminal, pane, goal) are kept, and a tmux pane ach tagged is respawned in
 * place. A busy desk (turn running, starting, or messages queued) is refused unless force: a reload
 * cuts its turn and drops its queue. `by` names the caller: a desk cannot reload itself, because
 * its own host runs the call. With `all`, every desk is reloaded in turn (the caller is skipped) and
 * lanes never are; per-desk refusals and failures come back as results instead of throwing (a desk with a
 * live call on its feed is skipped, not failed). A live call on the desk feed (feedCallLive) is refused
 * like a busy desk unless force.
 */
export async function deskReload(o: StackOpts & { name?: string; all?: boolean; force?: boolean; by?: Sender }): Promise<DeskReloadResult[]> {
  const { stateDir, stack } = ctx(o);
  if ((o.name === undefined) === (o.all !== true)) throw new Error("desks: reload takes a desk name or all, not both");
  if (o.all !== true) {
    assertDeskOrLaneName(o.name as string);
    return [await reloadMarked(stateDir, stack, o.name as string, o.force === true, o.by)];
  }
  const out: DeskReloadResult[] = [];
  const desks = Object.values(readRoster(stateDir, stack).entries)
    .filter((e) => e.kind === "desk")
    .sort((a, b) => a.port - b.port);
  for (const d of desks) {
    if (o.by !== undefined && d.name === o.by) {
      out.push({ name: d.name, ok: false, resumed: false, skipped: "a desk cannot reload itself (its own host runs this call)" });
      continue;
    }
    if (d.off !== undefined) {
      out.push({ name: d.name, ok: false, resumed: false, skipped: "the desk is off (it starts on fresh code when turned on)" });
      continue;
    }
    try {
      out.push(await reloadMarked(stateDir, stack, d.name, o.force === true, o.by));
    } catch (e) {
      const m = errText(e);
      out.push(CALL_LIVE_REFUSAL.test(m) ? { name: d.name, ok: false, resumed: false, skipped: m } : { name: d.name, ok: false, resumed: false, error: m });
    }
  }
  return out;
}

/** The refusal a reload gives while the desk feed reports a live call (--all and --stale turn it into a skip). */
const CALL_LIVE_REFUSAL = /^refused: a call is live on /;

/** `forceCall` (default: force) overrides only the live-call refusal; `--stale --force` never cuts a busy desk. */
async function reloadMarked(stateDir: string, stack: string, name: string, force: boolean, by: Sender | undefined, forceCall: boolean = force): Promise<DeskReloadResult> {
  const old = readRoster(stateDir, stack).entries[name];
  if (!old) throw new Error(`desks: unknown desk "${name}" in stack "${stack}"`);
  if (old.kind !== "desk") throw new Error(`desks: ${name} is a lane; only desks reload (stop the lane and start a new one)`);
  if (old.off !== undefined) throw new Error(`desks: ${name} is off; \`ach desk on ${name}\` starts it on the current ach`);
  if (by !== undefined && by === name) {
    throw new Error(`desks: ${name} cannot reload itself (its own host runs this call and would stop with it); ask another desk or the human`);
  }
  const h = await hostHealth(entryTarget(stateDir, stack, old), 2000);
  if (h === null || h.runId !== old.runId) throw new Error(`desks: ${name} is not running; \`ach desk up\` starts the stack`);
  if (!force && (h.state !== "idle" || h.queueDepth > 0)) throw reloadBusy(name, h.state, h.queueDepth);
  // A reload cuts the feed process with the host: never during a live call (same check as desk off).
  if (!forceCall && (await callLive(stateDir, stack, name)).live === true) {
    throw new Error(`refused: a call is live on ${name}; pass --force to reload anyway`);
  }
  // Same shield as an engine switch: a roster prune must not drop the entry while its host is down.
  const marker = switchingMarker(stateDir, stack, name);
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, `${process.pid}\n`);
  try {
    return await reloadDesk(stateDir, stack, old, h.sessionId ?? old.sessionId, force);
  } finally {
    rmSync(marker, { force: true });
  }
}

function reloadBusy(name: string, state: string, queued: number): Error {
  return new Error(
    `desks: ${name} is busy (state ${state}, ${queued} queued); a reload would cut its turn and drop its queue. Retry when it is idle, or force it (--force, MCP force: true)`,
  );
}

/**
 * The role files THIS ach resolves for a saved spec's role (reload, desk on, desk engine): the saved paths can
 * name an older install's built-in roles (a versioned install dir), so a restart after an upgrade
 * reads the new roles. Falls back to the saved paths when the role cannot be resolved.
 */
function currentRoleFiles(stateDir: string, stack: string, base: HostSpec): string[] {
  try {
    if (base.role !== undefined && base.role !== "") return roleFiles(stackLayout(stateDir, stack), base.role);
  } catch {
    /* keep the saved paths */
  }
  return base.roleFiles;
}

async function reloadDesk(stateDir: string, stack: string, old: RosterEntry, sessionId: string | undefined, force: boolean): Promise<DeskReloadResult> {
  const name = old.name;
  let base: HostSpec | null = null;
  try {
    base = JSON.parse(readFileSync(specFileOf(stateDir, stack, name), "utf8")) as HostSpec;
  } catch {
    base = null;
  }
  let spec: HostSpec;
  if (base) {
    spec = { ...base, runId: randomUUID(), port: old.port, roleFiles: currentRoleFiles(stateDir, stack, base) };
  } else {
    const layout = stackLayout(stateDir, stack);
    const d = layout.desks.find((x) => x.name === name);
    if (!d) throw new Error(`desks: no spec or layout entry for ${name}`);
    spec = deskHostSpec(stateDir, stack, layout, d, old.port, old.agent, old.model);
  }
  if (sessionId !== undefined && sessionId !== "") spec.resumeSessionId = sessionId;
  else delete spec.resumeSessionId;

  // tmux closes a pane whose command exits (the attach client ends with the old host): keep the
  // pane open while the host is down, so installDesk respawns the SAME pane id in place.
  const t = readStackTerminal(stateDir, stack);
  const paneId = old.terminal?.kind === "tmux" && old.terminal.id !== "" ? old.terminal.id : undefined;
  let held = false;
  if (paneId !== undefined) {
    const drv = await driverFor(t, "tmux");
    if (drv !== null && (await paneAlive(drv, old.terminal))) {
      try {
        await tmuxRaw(t?.tmuxSocket, ["set-option", "-p", "-t", paneId, "remain-on-exit", "on"]);
        held = true;
      } catch {
        /* the pane is reopened instead */
      }
    }
  }
  const release = async (): Promise<void> => {
    if (!held || paneId === undefined) return;
    try {
      await tmuxRaw(t?.tmuxSocket, ["set-option", "-p", "-u", "-t", paneId, "remain-on-exit"]);
    } catch {
      /* pane gone */
    }
  };

  let note: string | undefined;
  let s: Started;
  try {
    if (!force) {
      // The busy check above read a /health snapshot; a message can land after it. The host checks
      // idle again and closes its intake in one step, so nothing it accepts is cut by this stop.
      // A host older than that route answers "unsupported": the snapshot check is all it gets.
      const r = await hostStopIfIdle(entryTarget(stateDir, stack, old));
      if (r.result === "busy") throw reloadBusy(name, r.state, r.queueDepth);
    }
    await stopEntry(stateDir, stack, old);
    if (!(await waitPortFree(old.port, 5000))) throw new Error(`desks: port ${old.port} still busy after stopping ${name}`);
    try {
      s = await startHost(stateDir, stack, spec);
    } catch (e) {
      if (spec.resumeSessionId === undefined) throw e;
      // The engine could not come up on the old session: keep the desk, on a new session, and say so.
      const fresh: HostSpec = { ...spec, runId: randomUUID() };
      delete fresh.resumeSessionId;
      writeFileSync(switchingMarker(stateDir, stack, name), `${process.pid}\n`); // fresh grace for the retry
      await waitPortFree(old.port, 5000);
      try {
        s = await startHost(stateDir, stack, fresh);
      } catch (e2) {
        throw new Error(`${errText(e)}\ndesks: starting ${name} on a new session also failed: ${errText(e2)}`);
      }
      note = `resuming session ${spec.resumeSessionId} failed (${errText(e).split("\n")[0]}); ${name} started on a new session`;
    }
  } catch (e) {
    await release();
    throw e;
  }
  let entry: RosterEntry;
  try {
    entry = await installDesk(stateDir, stack, old, s);
  } finally {
    await release();
  }
  const newSession = s.health.sessionId;
  const resumed = sessionId !== undefined && note === undefined && newSession === sessionId;
  if (!resumed && note === undefined) {
    note =
      sessionId === undefined
        ? `${name} had no agent session to resume (no turn yet); it started on a new session`
        : `the ${old.agent} engine did not continue session ${sessionId}; ${name} started on ${newSession !== undefined ? `session ${newSession}` : "a new session"}`;
  }
  return {
    name,
    ok: true,
    entry,
    resumed,
    ...(sessionId !== undefined ? { previousSessionId: sessionId } : {}),
    ...(newSession !== undefined ? { sessionId: newSession } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

// ---------------------------------------------------------------------------
// Power: on / off / toggle / status / auto (issue 1)
// ---------------------------------------------------------------------------

/** Auto mode: how often the feed's activeCheck is polled. */
export const DESK_AUTO_POLL_MS = 30_000;
/** Auto mode: how long a desk stays on after its call ended, so the end-of-call handoff finishes. */
export const DESK_AUTO_GRACE_MS = 300_000;
/** While a desk's activeCheck keeps failing, the auto watcher doubles its poll interval up to this cap (or pollMs, if larger). */
export const DESK_AUTO_FAIL_BACKOFF_CAP_MS = 120_000;
/** A desk turning itself off: its host stops this long after the reply, from a detached process. */
export const DESK_SELF_OFF_DELAY_MS = 3_000;
/** A watcher may be mid-switch (a host start) when asked to stop: wait this long before SIGKILL. */
const WATCHER_STOP_MS = HOST_START_TIMEOUT_MS + 15_000;

/** `desk_send` to a desk that is switched off. `code` is "desk_off"; the message starts with "desk_off:". */
export class DeskOffError extends Error {
  readonly code = "desk_off" as const;
  constructor(
    readonly desk: string,
    stack: string,
  ) {
    super(
      `desk_off: ${desk} is off in stack "${stack}". Do not retry: turn it on (desk_power {name: "${desk}", action: "on"}, or \`ach desk on ${desk}\`), or start a short lane for the work.`,
    );
    this.name = "DeskOffError";
  }
}

export type DeskPowerAction = "status" | "on" | "off" | "toggle";

export interface DeskAutoStatus {
  running: boolean;
  pid?: number;
  pollMs?: number;
  graceMs?: number;
  startedAt?: number;
}

export interface DeskPowerStatus {
  name: string;
  /** "dead": in the roster and not off, but its host does not answer. */
  state: "on" | "off" | "dead";
  runId?: string;
  feedPid?: number;
  pane?: TerminalRef;
  sessionId?: string;
  /** From the desk feed's activeCheck; null when it has none or the check failed (see callNote). */
  callLive: boolean | null;
  callNote?: string;
  auto: DeskAutoStatus;
  off?: { at: number; by: Sender };
}

export interface DeskPowerResult {
  name: string;
  action: DeskPowerAction | "auto" | "auto_stop";
  /** False when the desk already was in the asked state (nothing was touched). */
  changed: boolean;
  /** A desk turning itself off: the reply comes first, the host stops DESK_SELF_OFF_DELAY_MS later. */
  pending?: boolean;
  message: string;
  status: DeskPowerStatus;
}

/** The desk's feed: from its last spec (what the host ran), else the stack layout. */
function deskFeed(stateDir: string, stack: string, name: string): { feed?: HostSpec["feed"]; cwd?: string } {
  try {
    const spec = JSON.parse(readFileSync(specFileOf(stateDir, stack, name), "utf8")) as HostSpec;
    return { feed: spec.feed, cwd: spec.cwd };
  } catch {
    /* no spec: the layout */
  }
  try {
    const layout = stackLayout(stateDir, stack);
    const d = layout.desks.find((x) => x.name === name);
    return { feed: d?.feed, cwd: d?.cwd ?? layout.cwd };
  } catch {
    return {};
  }
}

async function callLive(stateDir: string, stack: string, name: string): Promise<{ live: boolean | null; note?: string }> {
  const { feed, cwd } = deskFeed(stateDir, stack, name);
  return feedCallLive(feed, cwd);
}

/** A power switch in the stack's message log: `<by> -> <name>: desk_power: <what>` (never delivered to a session). */
function powerLog(stateDir: string, stack: string, by: Sender, name: string, what: string): void {
  try {
    appendMessage(stateDir, stack, { id: `power-${randomUUID().slice(0, 8)}`, from: by, to: name, text: `desk_power: ${what}`, at: Date.now(), delivered: "now", power: true });
  } catch {
    /* the log is best effort; the switch happened */
  }
}

function powerEntry(stateDir: string, stack: string, name: string): RosterEntry {
  const e = readRoster(stateDir, stack).entries[name];
  if (!e) throw new Error(`desks: unknown desk "${name}" in stack "${stack}"`);
  if (e.kind !== "desk") throw new Error(`desks: ${name} is a lane; only desks switch on and off (lane_stop ends a lane)`);
  return e;
}

async function powerStatus(stateDir: string, stack: string, name: string): Promise<DeskPowerStatus> {
  const e = powerEntry(stateDir, stack, name);
  const [call, auto] = await Promise.all([callLive(stateDir, stack, name), autoStatus(stateDir, stack, name)]);
  const common = { name, callLive: call.live, ...(call.note !== undefined ? { callNote: call.note } : {}), auto };
  if (e.off !== undefined) return { ...common, state: "off", off: e.off, ...(e.sessionId !== undefined ? { sessionId: e.sessionId } : {}) };
  const h = await hostHealth(entryTarget(stateDir, stack, e), 1500);
  const up = h !== null && h.runId === e.runId;
  const sessionId = (up ? h.sessionId : undefined) ?? e.sessionId;
  return {
    ...common,
    state: up ? "on" : "dead",
    runId: e.runId,
    ...(up && h.feedPid !== undefined && h.feedPid > 0 ? { feedPid: h.feedPid } : {}),
    ...(e.terminal !== undefined && e.terminal.id !== "" ? { pane: e.terminal } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  };
}

/**
 * Switch a desk on or off (`ach desk on|off|toggle|status`, MCP desk_power, POST /api/desks/:name/power).
 * off: its pane closes (only panes ach opened) and its host stops, which stops its feed, then the
 * roster keeps the desk with `off` set (row state "off"); off on an off desk whose host still answers
 * stops that host. on: a new host on the same port with a fresh
 * session (resume: the session saved at off), a new feed and a new pane in the desks window.
 * Turning off is refused while the feed's activeCheck reports a live call, unless force. A desk
 * turning itself off (by === name) gets its answer at once; a detached `ach desk off` stops its host
 * DESK_SELF_OFF_DELAY_MS later, so the call never kills its own host mid-reply. `delayMs`: wait, then
 * switch in this process (what that detached process runs). Every switch is logged as a message line.
 */
export async function deskPower(o: StackOpts & { name: string; action: DeskPowerAction; by?: Sender; resume?: boolean; force?: boolean; delayMs?: number }): Promise<DeskPowerResult> {
  const { stateDir, stack } = ctx(o);
  assertDeskOrLaneName(o.name);
  const { name, action } = o;
  if (!["status", "on", "off", "toggle"].includes(action)) throw new Error(`desks: unknown power action "${String(action)}"; use status, on, off or toggle`);
  const by = o.by ?? "human";
  if (o.delayMs !== undefined && o.delayMs > 0) await sleep(o.delayMs);
  const st = await powerStatus(stateDir, stack, name);
  if (action === "status") return { name, action, changed: false, message: describePower(st), status: st };
  const turnOff = action === "off" || (action === "toggle" && st.state !== "off");
  if (turnOff) {
    if (st.state === "off") {
      if (!(await stopStrandedHost(stateDir, stack, name))) return { name, action, changed: false, message: `${name} is already off`, status: st };
      powerLog(stateDir, stack, by, name, "off (stopped a host left running)");
      return { name, action, changed: true, message: `${name} was off but its host was still running; stopped it`, status: await powerStatus(stateDir, stack, name) };
    }
    if (o.force !== true && st.callLive === true) throw new Error(`refused: a call is live, ${name} stays on`);
    if (by === name && o.delayMs === undefined) {
      scheduleSelfOff(stateDir, stack, name, DESK_SELF_OFF_DELAY_MS);
      return { name, action, changed: true, pending: true, message: `${name} turns itself off in ${DESK_SELF_OFF_DELAY_MS / 1000} s (no reply follows)`, status: st };
    }
    await turnDeskOff(stateDir, stack, name, by);
    return { name, action, changed: true, message: `${name} is off`, status: await powerStatus(stateDir, stack, name) };
  }
  if (st.state === "on") return { name, action, changed: false, message: `${name} is already on`, status: st };
  const note = await turnDeskOn(stateDir, stack, name, o.resume === true);
  powerLog(stateDir, stack, by, name, o.resume === true ? "on (resume)" : "on");
  return { name, action, changed: true, message: `${name} is on${note !== undefined ? ` (${note})` : ""}`, status: await powerStatus(stateDir, stack, name) };
}

function describePower(st: DeskPowerStatus): string {
  const head =
    st.state === "on"
      ? `${st.name} on feed=${st.feedPid ?? "-"} pane=${st.pane?.id ?? "-"}`
      : st.state === "off"
        ? `${st.name} off${st.off !== undefined ? ` (by ${st.off.by})` : ""}`
        : `${st.name} dead (in the roster, host not answering)`;
  const call = st.callLive === true ? "call: live" : st.callLive === false ? "call: none" : `call: unknown (${st.callNote ?? "no activeCheck"})`;
  const a = st.auto;
  const auto = a.running ? `auto: on (pid ${a.pid ?? "?"}, poll ${(a.pollMs ?? 0) / 1000}s, grace ${(a.graceMs ?? 0) / 1000}s)` : "auto: off";
  return `${head}\n${call}\n${auto}`;
}

/** Spawn `ach <args>` fully detached, output appended to logFile. Returns its pid. */
function spawnSelfDetached(args: string[], logFile: string, stateDir: string): number {
  const [cmd, ...pre] = [...achSelfArgv(), ...args];
  mkdirSync(dirname(logFile), { recursive: true });
  const fd = openSync(logFile, "a");
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, AGENTIC_CODING_HARNESS_STATE_DIR: stateDir };
    delete env.ACH_DESK_NAME; // the child acts for the stack, its sender is passed explicitly
    delete env.ACH_DESK_STACK;
    const child = spawn(cmd as string, pre, { detached: true, stdio: ["ignore", fd, fd], env });
    child.on("error", (e) => process.stderr.write(`desks: ${cmd}: ${errText(e)}\n`));
    child.unref();
    if (child.pid === undefined) throw new Error(`desks: could not start ${cmd}`);
    return child.pid;
  } finally {
    closeSync(fd);
  }
}

function scheduleSelfOff(stateDir: string, stack: string, name: string, delayMs: number): void {
  const log = join(deskPaths(stateDir, stack).logs, `${name}-power.log`);
  spawnSelfDetached(["desk", "off", name, "--stack", stack, "--from", name, "--delay-ms", String(delayMs)], log, stateDir);
}

/**
 * Close the pane and stop the host (and its feed) first, then mark the roster off: a throw or a crash
 * midway leaves the desk on or dead, never off with a live host. The switching marker keeps a
 * concurrent prune from dropping the entry while its host is gone and `off` is not yet set.
 */
async function turnDeskOff(stateDir: string, stack: string, name: string, by: Sender): Promise<void> {
  const marker = switchingMarker(stateDir, stack, name);
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, `${process.pid}\n`);
  try {
    const e = powerEntry(stateDir, stack, name);
    const h = await hostHealth(entryTarget(stateDir, stack, e), 1500);
    const sessionId = (h !== null && h.runId === e.runId ? h.sessionId : undefined) ?? e.sessionId;
    await closePane(readStackTerminal(stateDir, stack), e.terminal);
    await stopEntry(stateDir, stack, e);
    let marked = false;
    await updateRoster(stateDir, stack, (r) => {
      const x = r.entries[name];
      if (!x || x.runId !== e.runId || x.off !== undefined) return;
      x.off = { at: Date.now(), by };
      if (sessionId !== undefined) x.sessionId = sessionId;
      delete x.terminal; // a later %N may be someone else's pane
      delete x.feedPid;
      marked = true;
    });
    if (!marked) throw new Error(`desks: ${name} changed while it was being switched off; check \`ach desk status ${name}\``);
    powerLog(stateDir, stack, by, name, "off");
  } finally {
    rmSync(marker, { force: true });
  }
}

/** An off desk whose host still answers for its run (an earlier off failed or died midway): stop it. True when one was stopped. */
async function stopStrandedHost(stateDir: string, stack: string, name: string): Promise<boolean> {
  const e = powerEntry(stateDir, stack, name);
  const h = await hostHealth(entryTarget(stateDir, stack, e), 1500);
  if (h === null || h.runId !== e.runId) return false;
  await closePane(readStackTerminal(stateDir, stack), e.terminal);
  await stopEntry(stateDir, stack, e);
  return true;
}

/** Start an off (or dead) desk on its old port from its last spec; returns a note when resume fell back to a new session. */
async function turnDeskOn(stateDir: string, stack: string, name: string, resume: boolean): Promise<string | undefined> {
  const marker = switchingMarker(stateDir, stack, name);
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, `${process.pid}\n`);
  try {
    const old = powerEntry(stateDir, stack, name);
    // Dead or off: clear what is left of the old run first (an off whose stop failed leaves a live host).
    await closePane(readStackTerminal(stateDir, stack), old.terminal);
    await stopEntry(stateDir, stack, old);
    let spec: HostSpec;
    let base: HostSpec | null = null;
    try {
      base = JSON.parse(readFileSync(specFileOf(stateDir, stack, name), "utf8")) as HostSpec;
    } catch {
      base = null;
    }
    if (base) spec = { ...base, runId: randomUUID(), port: old.port, roleFiles: currentRoleFiles(stateDir, stack, base) };
    else {
      const layout = stackLayout(stateDir, stack);
      const d = layout.desks.find((x) => x.name === name);
      if (!d) throw new Error(`desks: no spec or layout entry for ${name}`);
      spec = deskHostSpec(stateDir, stack, layout, d, old.port, old.agent, old.model);
    }
    delete spec.resumeSessionId;
    if (resume && old.sessionId !== undefined && old.sessionId !== "") spec.resumeSessionId = old.sessionId;
    if (!(await waitPortFree(old.port, 5000))) throw new Error(`desks: port ${old.port} of ${name} is in use; free it and run \`ach desk on ${name}\` again`);
    let s: Started;
    let note: string | undefined;
    try {
      s = await startHost(stateDir, stack, spec);
    } catch (e) {
      if (spec.resumeSessionId === undefined) throw e;
      const fresh: HostSpec = { ...spec, runId: randomUUID() };
      delete fresh.resumeSessionId;
      writeFileSync(marker, `${process.pid}\n`);
      await waitPortFree(old.port, 5000);
      s = await startHost(stateDir, stack, fresh);
      note = `resuming session ${spec.resumeSessionId} failed (${errText(e).split("\n")[0]}); ${name} started on a new session`;
    }
    writeSpawnPid(stateDir, stack, name, s.spawnPid);
    const entry = entryFrom(s, {
      ...(old.pane !== undefined ? { pane: old.pane } : {}),
      ...(old.goal !== undefined && s.spec.goal === undefined ? { goal: old.goal } : {}),
    });
    await putEntry(stateDir, stack, entry);
    try {
      const ref = await openDeskPane(stateDir, stack, entry);
      if (ref !== undefined) {
        await updateRoster(stateDir, stack, (r) => {
          const x = r.entries[name];
          if (x && x.runId === entry.runId) x.terminal = ref;
        });
      }
    } catch (e) {
      note = `${note !== undefined ? `${note}; ` : ""}pane not opened (${errText(e)}); run \`ach desk attach\``;
    }
    return note;
  } finally {
    rmSync(marker, { force: true });
  }
}

/** One desk pane back in the desks window, by its layout slot: a right-column desk goes under the last right pane, others right of the left one. */
async function openDeskPane(stateDir: string, stack: string, entry: RosterEntry): Promise<TerminalRef | undefined> {
  const t = readStackTerminal(stateDir, stack);
  const drv = await driverFor(t);
  if (!drv) return undefined;
  const layout = stackLayout(stateDir, stack);
  const slotFor = (n: string): PaneSlot | "extra" => {
    const i = layout.desks.findIndex((d) => d.name === n);
    return i >= 0 ? slotOf(layout.desks[i]!, i) : "extra";
  };
  const slot = slotFor(entry.name);
  if (slot === "none") return undefined;
  const others: { slot: PaneSlot | "extra"; id: string }[] = [];
  for (const e of Object.values(readRoster(stateDir, stack).entries)) {
    if (e.name === entry.name || e.kind !== "desk" || e.off !== undefined || e.terminal?.kind !== drv.kind || e.terminal.id === "") continue;
    if (!(await paneAlive(drv, e.terminal))) continue;
    others.push({ slot: slotFor(e.name), id: e.terminal.id });
  }
  const argv = await attachArgv(entry, { stateDir, stack });
  const base = { name: entry.name, cwd: entry.cwd, argv };
  let id: string;
  if (others.length === 0) id = await drv.open({ ...base, mode: "window", name: "desks" });
  else {
    const rank = (s: PaneSlot | "extra"): number => (s === "right-top" ? 0 : s === "right-bottom" ? 1 : 2);
    const rights = others.filter((x) => x.slot !== "left" && x.slot !== "none").sort((a, b) => rank(a.slot) - rank(b.slot));
    const left = others.find((x) => x.slot === "left") ?? others[0]!;
    const lastRight = rights[rights.length - 1];
    id = slot !== "left" && lastRight !== undefined ? await drv.open({ ...base, mode: "down", of: lastRight.id }) : await drv.open({ ...base, mode: "right", of: left.id });
  }
  return refOf(drv, id);
}

// --- auto watcher -----------------------------------------------------------

interface AutoRecord {
  pid: number;
  /** Passed to the watcher as --token: the pid may be a wrapper (tsx) whose child runs the loop. */
  token: string;
  pollMs: number;
  graceMs: number;
  startedAt: number;
}

function autoFile(stateDir: string, stack: string, name: string): string {
  return join(deskPaths(stateDir, stack).root, "auto", `${name}.json`);
}

function readAuto(stateDir: string, stack: string, name: string): AutoRecord | null {
  try {
    const v = JSON.parse(readFileSync(autoFile(stateDir, stack, name), "utf8")) as AutoRecord;
    return Number.isInteger(v.pid) && v.pid > 0 && typeof v.token === "string" ? v : null;
  } catch {
    return null;
  }
}

/** True when pid runs `... desk watch <name> --stack <stack> ... --token <token>` (ours, not a reused pid). */
function isOurWatcher(rec: AutoRecord, stack: string, name: string): Promise<boolean> {
  const pid = rec.pid;
  if (!pidAlive(pid)) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }, (err, stdout) => {
      resolve(!err && stdout.includes(`desk watch ${name} `) && stdout.includes(`--stack ${stack} `) && stdout.includes(`--token ${rec.token}`));
    });
  });
}

async function autoStatus(stateDir: string, stack: string, name: string): Promise<DeskAutoStatus> {
  const rec = readAuto(stateDir, stack, name);
  if (rec === null || !(await isOurWatcher(rec, stack, name))) return { running: false };
  return { running: true, pid: rec.pid, pollMs: rec.pollMs, graceMs: rec.graceMs, startedAt: rec.startedAt };
}

async function stopWatcher(stateDir: string, stack: string, name: string): Promise<boolean> {
  const rec = readAuto(stateDir, stack, name);
  rmSync(autoFile(stateDir, stack, name), { force: true });
  if (rec === null || !(await isOurWatcher(rec, stack, name))) return false;
  kill(rec.pid, "SIGTERM");
  // A watcher in the middle of a switch finishes it first (a host it started must reach the roster).
  if (!(await waitUntil(() => !pidAlive(rec.pid), WATCHER_STOP_MS))) kill(rec.pid, "SIGKILL");
  return true;
}

async function stopAllWatchers(stateDir: string, stack: string): Promise<void> {
  let names: string[] = [];
  try {
    names = readdirSync(join(deskPaths(stateDir, stack).root, "auto"))
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -".json".length))
      .filter((n) => validName(n, "desk"));
  } catch {
    return;
  }
  await Promise.all(names.map((n) => stopWatcher(stateDir, stack, n)));
}

/**
 * Start or stop a desk's auto watcher (`ach desk auto <NAME> [--stop]`, MCP desk_power auto/auto_stop).
 * The watcher is a detached `ach desk watch` process (one per desk, pid in <stack>/auto/<NAME>.json,
 * log logs/<NAME>-auto.log) running runDeskWatcher. Needs the desk's feed activeCheck.
 */
export async function deskAuto(o: StackOpts & { name: string; stop?: boolean; pollMs?: number; graceMs?: number; by?: Sender }): Promise<DeskPowerResult> {
  const { stateDir, stack } = ctx(o);
  assertDeskOrLaneName(o.name);
  const name = o.name;
  powerEntry(stateDir, stack, name);
  const by = o.by ?? "human";
  if (o.stop === true) {
    const was = await stopWatcher(stateDir, stack, name);
    if (was) powerLog(stateDir, stack, by, name, "auto stop");
    return { name, action: "auto_stop", changed: was, message: was ? `auto watcher of ${name} stopped` : `no auto watcher was running for ${name}`, status: await powerStatus(stateDir, stack, name) };
  }
  const { feed } = deskFeed(stateDir, stack, name);
  if (feed?.activeCheck === undefined || feed.activeCheck.length === 0) {
    throw new Error(`desks: ${name} has no feed activeCheck; auto mode needs one (desks.yaml: feed.activeCheck, a command printing JSON {"active": bool})`);
  }
  const pollMs = o.pollMs ?? DESK_AUTO_POLL_MS;
  const graceMs = o.graceMs ?? DESK_AUTO_GRACE_MS;
  if (!Number.isFinite(pollMs) || pollMs < 100) throw new Error("desks: auto poll must be at least 100 ms");
  if (!Number.isFinite(graceMs) || graceMs < 0) throw new Error("desks: auto grace must be >= 0");
  const cur = await autoStatus(stateDir, stack, name);
  if (cur.running) {
    return { name, action: "auto", changed: false, message: `auto watcher of ${name} is already running (pid ${cur.pid})`, status: await powerStatus(stateDir, stack, name) };
  }
  const log = join(deskPaths(stateDir, stack).logs, `${name}-auto.log`);
  const token = randomUUID().slice(0, 12);
  const f = autoFile(stateDir, stack, name);
  mkdirSync(dirname(f), { recursive: true });
  const pid = spawnSelfDetached(["desk", "watch", name, "--stack", stack, "--poll-ms", String(pollMs), "--grace-ms", String(graceMs), "--token", token], log, stateDir);
  writeFileSync(f, `${JSON.stringify({ pid, token, pollMs, graceMs, startedAt: Date.now() } satisfies AutoRecord)}\n`);
  powerLog(stateDir, stack, by, name, "auto");
  // The record names the pid now; the watcher's command line shows up once it has exec'd.
  await waitUntil(() => pidAlive(pid), 2000);
  let status = await powerStatus(stateDir, stack, name);
  for (let i = 0; i < 20 && !status.auto.running && pidAlive(pid); i++) {
    await sleep(100);
    status = { ...status, auto: await autoStatus(stateDir, stack, name) };
  }
  return { name, action: "auto", changed: true, message: `auto watcher of ${name} started (pid ${pid}, poll ${pollMs / 1000}s, grace ${graceMs / 1000}s)`, status };
}

/**
 * The auto loop (`ach desk watch`, internal): every pollMs run the desk feed's activeCheck. Live and the
 * desk off: turn it on. No call and the desk on: after graceMs without a call, turn it off; a call
 * that comes back first cancels the timer. A failed check changes nothing; while checks keep failing
 * the interval doubles up to DESK_AUTO_FAIL_BACKOFF_CAP_MS, with one log line when the check starts
 * failing and one when it recovers. It never exits on failures (a watcher lives all day, and a feed
 * script can break and come back): it ends on signal, when the desk leaves the roster (`desk down`),
 * or when its auto record names another pid (`auto --stop`).
 */
export async function runDeskWatcher(o: StackOpts & { name: string; pollMs: number; graceMs: number; signal?: AbortSignal; log?: (line: string) => void; now?: () => number; /** The token the auto record must carry; another token means a newer watcher took over. */ token?: string }): Promise<void> {
  const { stateDir, stack } = ctx(o);
  const { name, pollMs, graceMs } = o;
  const now = o.now ?? Date.now;
  const log = (l: string): void => (o.log ?? ((s: string) => void process.stdout.write(`${s}\n`)))(`${new Date(now()).toISOString()} ${l}`);
  const started = now();
  log(`watching ${name} in stack ${stack}: poll ${pollMs} ms, grace ${graceMs} ms`);
  let idleSince: number | undefined;
  const backoffCapMs = Math.max(pollMs, DESK_AUTO_FAIL_BACKOFF_CAP_MS);
  let failingSince: number | undefined;
  let failures = 0;
  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (o.signal?.aborted) return resolve();
      const onAbort = (): void => {
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(() => {
        o.signal?.removeEventListener("abort", onAbort); // one listener per poll would pile up all day
        resolve();
      }, ms);
      o.signal?.addEventListener("abort", onAbort, { once: true });
    });
  for (;;) {
    if (o.signal?.aborted) {
      log("stopped");
      return;
    }
    const rec = readAuto(stateDir, stack, name);
    if ((rec === null && now() - started > 5000) || (rec !== null && o.token !== undefined && rec.token !== o.token)) {
      log("auto record gone or taken over; exiting");
      return;
    }
    const e = readRoster(stateDir, stack).entries[name];
    if (!e) {
      log(`${name} left the roster (desk down); exiting`);
      return;
    }
    const call = await callLive(stateDir, stack, name);
    if (o.signal?.aborted) continue;
    if (call.live === null) {
      failures++;
      if (failingSince === undefined) {
        failingSince = now();
        log(`check failing since ${new Date(failingSince).toISOString()} (${call.note ?? "?"}); no change, retrying with backoff up to ${Math.round(backoffCapMs / 1000)}s`);
      }
    } else if (failingSince !== undefined) {
      log(`check recovered after ${failures} failed checks (failing since ${new Date(failingSince).toISOString()})`);
      failingSince = undefined;
      failures = 0;
    }
    if (call.live === null) {
      /* unknown: no change */
    } else if (call.live) {
      if (idleSince !== undefined) log("call live again, grace cancelled");
      idleSince = undefined;
      if (e.off !== undefined) {
        log("call live -> on");
        try {
          const r = await deskPower({ stack, stateDir, name, action: "on", by: "auto" });
          log(`on: ${r.message.split("\n")[0]}`);
        } catch (x) {
          log(`on failed: ${errText(x).split("\n")[0]}`);
        }
      }
    } else if (e.off === undefined) {
      if (idleSince === undefined) {
        idleSince = now();
        log(`no call; off in ${Math.round(graceMs / 1000)}s unless a call starts`);
      }
      const idle = now() - idleSince;
      if (idle >= graceMs) {
        try {
          const r = await deskPower({ stack, stateDir, name, action: "off", by: "auto" });
          log(`no call for ${Math.round(idle / 1000)}s -> off${r.changed ? "" : ` (${r.message})`}`);
        } catch (x) {
          log(`off failed: ${errText(x).split("\n")[0]}`);
        }
        idleSince = undefined;
      }
    } else {
      idleSince = undefined;
    }
    await pause(failures > 0 ? Math.min(pollMs * 2 ** Math.min(failures, 20), backoffCapMs) : pollMs);
  }
}

// --- reload after an ach upgrade ----------------------------------------------

/** Desks (on, not the caller) whose host runs an ach older than this one (no recorded version = older). */
export function staleDesks(entries: RosterEntry[], by?: Sender): RosterEntry[] {
  return entries
    .filter((e) => e.kind === "desk" && e.off === undefined && e.name !== by)
    .filter((e) => e.achVersion === undefined || compareVersions(e.achVersion, VERSION) < 0)
    .sort((a, b) => a.port - b.port);
}

/**
 * `ach desk reload --stale` (MCP desk_reload {stale: true}): reload each idle desk whose host runs an
 * older ach than the installed one, so new desk tools and role prompts reach it. Busy desks and desks
 * with a live call on their feed are skipped (run it again once they are idle; `force` overrides only the
 * live-call skip, never a busy desk); a desk on a NEWER ach (another install) is never
 * touched, so two installs cannot ping-pong. Off desks start on the current ach when turned on.
 */
export async function deskReloadStale(o: StackOpts & { by?: Sender; force?: boolean } = {}): Promise<DeskReloadResult[]> {
  const { stateDir, stack } = ctx(o);
  const out: DeskReloadResult[] = [];
  for (const d of staleDesks(Object.values(readRoster(stateDir, stack).entries), o.by)) {
    try {
      out.push(await reloadMarked(stateDir, stack, d.name, false, o.by, o.force === true));
    } catch (e) {
      const m = errText(e);
      out.push(
        / is busy \(state/.test(m)
          ? { name: d.name, ok: false, resumed: false, skipped: `busy; run \`ach desk reload --stale\` again once it is idle` }
          : CALL_LIVE_REFUSAL.test(m)
            ? { name: d.name, ok: false, resumed: false, skipped: m }
            : { name: d.name, ok: false, resumed: false, error: m },
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Lanes
// ---------------------------------------------------------------------------

/** The opencode engine port of a roster entry (its engineUrl's port, else port + ENGINE_PORT_OFFSET), or undefined. */
function enginePortOf(e: RosterEntry): number | undefined {
  if (e.engine !== "opencode") return undefined;
  try {
    const p = e.engineUrl ? Number(new URL(e.engineUrl).port) : NaN;
    if (Number.isInteger(p) && p > 0) return p;
  } catch {
    /* malformed URL: fall back to the offset */
  }
  return e.port + ENGINE_PORT_OFFSET;
}

/**
 * First lane port whose host port AND engine port (port + ENGINE_PORT_OFFSET, used when the lane runs opencode;
 * checked for every lane because the agent is picked per request) are taken by no roster entry (host or engine)
 * and are bindable now. Exported for tests.
 */
export async function freeLanePort(layout: Layout, roster: RosterEntry[], skip: Set<number>): Promise<number> {
  const used = new Set<number>();
  for (const e of roster) {
    used.add(e.port);
    const ep = enginePortOf(e);
    if (ep !== undefined) used.add(ep);
  }
  const [lo, hi] = layout.lanes.ports;
  for (let off = lo; off <= hi; off++) {
    const port = layout.portBase + off;
    const engine = port + ENGINE_PORT_OFFSET;
    if (skip.has(port) || used.has(port) || used.has(engine) || engine > 65535) continue;
    if ((await portFree(port)) && (await portFree(engine))) return port;
  }
  throw new Error(`desks: no free lane port in ${layout.portBase + lo}..${layout.portBase + hi}`);
}

function laneGoal(layout: Layout, goal: string): string {
  const g = goal.trim();
  const flags = layout.lanes.defaultGoalFlags?.trim();
  if (!flags || g.startsWith("--")) return g;
  return `${flags} ${g}`;
}

/** LaneRequest plus the optional silent brief (types.ts gains `brief?` on feat/desks-and-lanes 278a00d). */
type LaneReq = LaneRequest & { brief?: string };

/** Reservations in roster.starting that still hold their name (fresh and owned by a live pid). */
function liveReservations(r: Roster, now = Date.now()): Record<string, LaneReservation> {
  const out: Record<string, LaneReservation> = {};
  for (const [name, v] of Object.entries(r.starting ?? {})) {
    if (v && typeof v.at === "number" && now - v.at < LANE_RESERVE_MS && pidAlive(v.pid)) out[name] = v;
  }
  return out;
}

/** An "approving" record whose approver never finished counts as pending again. */
function effectiveState(p: PendingLane, now = Date.now()): PendingLane["state"] {
  return p.state === "approving" && now - (p.decidedAt ?? 0) >= LANE_RESERVE_MS ? "pending" : p.state;
}

/**
 * Why `name` cannot be a new lane, or null. Compares ignoring case (macOS disks are case-insensitive,
 * so `orchestrator` and `ORCHESTRATOR` would share specs/logs/pid files): roster entries, live
 * reservations, layout desks, and pending or approving lanes other than `skipPendingId`.
 */
function laneNameTaken(stateDir: string, stack: string, r: Roster, layout: Layout, name: string, skipPendingId?: string): string | null {
  const low = name.toLowerCase();
  const inUse = `desks: name "${name}" is already in use in stack "${stack}"`;
  for (const n of Object.keys(r.entries)) if (n.toLowerCase() === low) return n === name ? inUse : `${inUse} (as "${n}")`;
  for (const n of Object.keys(liveReservations(r))) if (n.toLowerCase() === low) return `${inUse} (a lane of that name is being started)`;
  for (const d of layout.desks) if (d.name.toLowerCase() === low) return `${inUse} (desk "${d.name}")`;
  for (const p of readPendingLanes(stateDir, stack)) {
    if (p.id === skipPendingId || p.request.name.toLowerCase() !== low) continue;
    const st = effectiveState(p);
    if (st === "pending" || st === "approving") return `desks: lane "${name}" is already pending approval (${p.id})`;
  }
  return null;
}

/** Drop `name` from roster.starting if `token` still holds it (and stale reservations with it). */
function dropReservation(r: Roster, name: string, token: string): boolean {
  const mine = r.starting?.[name]?.token === token;
  const live = liveReservations(r);
  if (mine) delete live[name];
  if (Object.keys(live).length > 0) r.starting = live;
  else delete r.starting;
  return mine;
}

async function startLane(stateDir: string, stack: string, req: LaneReq, skipPendingId?: string): Promise<RosterEntry> {
  const layout = stackLayout(stateDir, stack);
  // Reserve the name under the roster lock, so two concurrent starts cannot both pass the check and
  // leave a host that no roster entry (and so no `desk down`) knows about.
  const token = randomUUID();
  await updateRoster(stateDir, stack, (r) => {
    const why = laneNameTaken(stateDir, stack, r, layout, req.name, skipPendingId);
    if (why) throw new Error(why);
    r.starting = { ...liveReservations(r), [req.name]: { token, pid: process.pid, at: Date.now() } };
  });
  try {
    return await startReservedLane(stateDir, stack, req, layout, token); // success already swapped the reservation for the entry
  } catch (e) {
    try {
      await updateRoster(stateDir, stack, (r) => {
        dropReservation(r, req.name, token);
      });
    } catch {
      /* a stuck lock must not hide the start error; the reservation goes stale on its own */
    }
    throw e;
  }
}

async function startReservedLane(stateDir: string, stack: string, req: LaneReq, layout: Layout, token: string): Promise<RosterEntry> {
  const roster = readRoster(stateDir, stack);
  const launcher = roster.entries[req.launchedBy];
  const agent = req.agent ?? layout.lanes.agent ?? layout.agent ?? "opencode";
  const engine = engineKindFor(agent);
  const model = req.model ?? (req.agent === undefined ? layout.lanes.model ?? layout.model : undefined);
  const mcps = req.mcps ?? layout.lanes.defaultMcps ?? [];
  const budgetUsd = req.budgetUsd ?? layout.lanes.budgetUsd;
  const reportTo = launcher ? req.launchedBy : layout.desks.find((d) => d.role === "orchestrator")?.name ?? "ORCHESTRATOR";
  const goal = laneGoal(layout, req.goal);
  const tried = new Set<number>();
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    // Refresh the reservation per attempt, so a slow retry never outlives it.
    await updateRoster(stateDir, stack, (r) => {
      const v = r.starting?.[req.name];
      if (v?.token === token) v.at = Date.now();
    });
    const port = await freeLanePort(layout, Object.values(readRoster(stateDir, stack).entries), tried);
    tried.add(port);
    const servers = pickServers(layout, mcps);
    const spec: HostSpec = {
      stack,
      stateDir,
      name: req.name,
      kind: "lane",
      role: "lane",
      roleFiles: roleFiles(layout, "lane"),
      agent,
      engine,
      ...(model !== undefined ? { model } : {}),
      mcps: [...mcps],
      ...(servers ? { mcpServers: servers } : {}),
      port,
      ...(engine === "opencode" ? { enginePort: port + ENGINE_PORT_OFFSET } : {}),
      cwd: req.cwd ?? layout.cwd ?? launcher?.cwd ?? process.cwd(),
      runId: randomUUID(),
      ...(launcher ? { parentRunId: launcher.runId } : {}),
      launchedBy: req.launchedBy,
      brief:
        `You are lane ${req.name}. Report to ${reportTo} when done or blocked.` +
        (req.brief && req.brief.trim() !== "" ? `\n\n${req.brief.trim()}\n\n` : " ") +
        "Your goal follows.",
      goal,
      ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    };
    let s: Started;
    try {
      s = await startHost(stateDir, stack, spec);
    } catch (e) {
      lastErr = e;
      if (/already in use/.test(errText(e))) continue; // raced another lane for the port
      throw e;
    }
    writeSpawnPid(stateDir, stack, spec.name, s.spawnPid);
    const entry = entryFrom(s, {});
    let mine = false;
    await updateRoster(stateDir, stack, (r) => {
      mine = dropReservation(r, req.name, token);
      if (mine) r.entries[entry.name] = entry; // the entry replaces the reservation in one write
    });
    if (!mine) {
      await stopPids(hostTarget(entry.url, spec.token), [s.health.pid, s.spawnPid], { runId: spec.runId, specFile: specFileOf(stateDir, stack, spec.name) }, s.health.feedPid);
      throw new Error(`desks: lane "${req.name}" lost its name reservation while its host started; stopped that host`);
    }
    appendLanesLog(stateDir, stack, { event: "start", name: req.name, by: req.launchedBy, goal, runId: spec.runId, port });
    const t = readStackTerminal(stateDir, stack);
    const drv = await driverFor(t);
    if (drv) {
      try {
        const id = await openLaneWindow(drv, anyDeskPane(Object.values(readRoster(stateDir, stack).entries), drv.kind), entry, { stateDir, stack });
        entry.terminal = refOf(drv, id);
        await putEntry(stateDir, stack, entry);
      } catch {
        /* a missing pane never fails the lane; `desk attach` reopens it */
      }
    }
    return entry;
  }
  throw lastErr instanceof Error ? lastErr : new Error(`desks: could not start lane ${req.name}`);
}

/** Start a lane; with lanes.approval="decisions" and a desk launcher (not DECISIONS, not human) returns {pending}. */
export async function laneNew(o: StackOpts & LaneRequest & { brief?: string }): Promise<RosterEntry | { pending: PendingLane }> {
  const { stateDir, stack } = ctx(o);
  if (typeof o.name === "string" && reservedName(o.name)) throw new Error(`desks: invalid lane name "${o.name}": "human" is reserved (the human's identity)`);
  if (!validName(o.name, "lane")) throw new Error(`desks: invalid lane name "${o.name}" (want /^[a-z0-9][a-z0-9_-]{0,47}$/i)`);
  if (typeof o.goal !== "string" || o.goal.trim() === "") throw new Error("desks: lane goal must not be empty");
  const launchedBy = o.launchedBy || "human";
  const layout = stackLayout(stateDir, stack);
  const taken = laneNameTaken(stateDir, stack, readRoster(stateDir, stack), layout, o.name);
  if (taken) throw new Error(taken);
  const req: LaneReq = {
    name: o.name,
    goal: o.goal,
    ...(o.brief !== undefined ? { brief: o.brief } : {}),
    ...(o.mcps !== undefined ? { mcps: o.mcps } : {}),
    ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
    ...(o.agent !== undefined ? { agent: o.agent } : {}),
    ...(o.model !== undefined ? { model: o.model } : {}),
    ...(o.budgetUsd !== undefined ? { budgetUsd: o.budgetUsd } : {}),
    launchedBy,
  };
  const dec = decisionsName(stateDir, stack);
  if (layout.lanes.approval === "decisions" && launchedBy !== "human" && launchedBy !== dec) {
    let pending!: PendingLane;
    // Check, number and append under the roster lock: two requests never share a name or an id.
    await updateRoster(stateDir, stack, (r) => {
      const why = laneNameTaken(stateDir, stack, r, layout, o.name);
      if (why) throw new Error(why);
      pending = { id: nextPendingLaneId(stateDir, stack), request: req, requestedAt: Date.now(), state: "pending" };
      appendPendingLane(stateDir, stack, pending);
    });
    await tryDeliver({
      stack,
      stateDir,
      from: launchedBy,
      to: dec,
      text: `Lane request ${pending.id}: ${req.name} goal: ${req.goal.slice(0, 400)}. Approve with lane_approve ${pending.id} or reject it.`,
    });
    return { pending };
  }
  return startLane(stateDir, stack, req);
}

function findPending(stateDir: string, stack: string, id: string): PendingLane {
  const p = readPendingLanes(stateDir, stack).find((x) => x.id === id);
  if (!p) throw new Error(`desks: no pending lane ${id} in stack "${stack}"`);
  const st = effectiveState(p);
  if (st !== "pending") throw new Error(`desks: lane request ${id} is already ${st}`);
  if (p.state === "pending") return p;
  const { decidedBy: _by, decidedAt: _at, ...rest } = p; // a stale "approving": back to plain pending
  return { ...rest, state: "pending" };
}

export async function laneApprove(o: StackOpts & { id: string; by: Sender }): Promise<RosterEntry> {
  requireApprover(o, "lane approve");
  const { stateDir, stack } = ctx(o);
  // Claim the request under the roster lock: a second approve sees "already approving".
  let p!: PendingLane;
  await updateRoster(stateDir, stack, () => {
    p = findPending(stateDir, stack, o.id);
    appendPendingLane(stateDir, stack, { ...p, state: "approving", decidedBy: o.by, decidedAt: Date.now() });
  });
  let entry: RosterEntry;
  try {
    entry = await startLane(stateDir, stack, p.request, p.id);
  } catch (e) {
    appendPendingLane(stateDir, stack, p); // back to pending, so it can be retried or rejected
    throw e;
  }
  appendPendingLane(stateDir, stack, { ...p, state: "approved", decidedBy: o.by, decidedAt: Date.now() });
  await tryDeliver({ stack, stateDir, from: o.by, to: p.request.launchedBy, text: `Lane request ${p.id} (${p.request.name}) approved; the lane is running.` });
  return entry;
}

export async function laneReject(o: StackOpts & { id: string; by: Sender; reason?: string }): Promise<PendingLane> {
  requireApprover(o, "lane reject");
  const { stateDir, stack } = ctx(o);
  const p = findPending(stateDir, stack, o.id);
  const next: PendingLane = { ...p, state: "rejected", decidedBy: o.by, decidedAt: Date.now(), ...(o.reason !== undefined ? { reason: o.reason } : {}) };
  appendPendingLane(stateDir, stack, next);
  await tryDeliver({
    stack,
    stateDir,
    from: o.by,
    to: p.request.launchedBy,
    text: `Lane request ${p.id} (${p.request.name}) rejected${o.reason ? `: ${o.reason}` : ""}.`,
  });
  return next;
}

/**
 * Refuses desk names. Closes the pane, stops the host, appends to lanes.log, removes from the roster.
 * A busy lane is first given `graceMs` (default LANE_STOP_GRACE_MS) to finish its turn, then
 * `settleMs` (default LANE_STOP_GOAL_SETTLE_MS) for the goal verdict to land, so a lane that just
 * sent DONE is not killed before its goal is judged. `now: true` skips both waits.
 */
export async function laneStop(o: StackOpts & { name: string; by?: Sender; now?: boolean; graceMs?: number; settleMs?: number }): Promise<{ stopped: string }> {
  const { stateDir, stack } = ctx(o);
  const e = readRoster(stateDir, stack).entries[o.name];
  if (!e) throw new Error(`desks: unknown lane "${o.name}" in stack "${stack}"`);
  if (e.kind !== "lane") throw new Error(`desks: ${o.name} is a desk, not a lane; lane_stop refuses desk names`);
  let h = await hostHealth(e.url, 1500);
  if (o.now !== true && h !== null && h.runId === e.runId && h.state === "busy") {
    const graceMs = o.graceMs ?? LANE_STOP_GRACE_MS;
    const deadline = Date.now() + graceMs;
    let idle = false;
    while (Date.now() < deadline) {
      await sleep(Math.min(250, Math.max(10, deadline - Date.now())));
      const n = await hostHealth(e.url, 1500);
      if (n === null || n.runId !== e.runId) break;
      h = n;
      if (n.state !== "busy") {
        idle = true;
        break;
      }
    }
    if (idle) {
      const isFinal = () => {
        const g = lastGoalState(stateDir, stack, e.runId);
        return g !== null && g !== "active" && g !== "none";
      };
      await waitUntil(isFinal, o.settleMs ?? LANE_STOP_GOAL_SETTLE_MS);
      h = (await hostHealth(e.url, 1500)) ?? h;
    }
  }
  const preStop = h !== null && h.runId === e.runId ? h.goal?.state ?? "none" : "dead";
  await closePane(readStackTerminal(stateDir, stack), e.terminal);
  await stopEntry(stateDir, stack, e);
  // The goal plugin can report its verdict while the host is stopping (after the /health read above):
  // the host's events file is complete, so its last goal event is the final state.
  const goalState = lastGoalState(stateDir, stack, e.runId) ?? preStop;
  appendLanesLog(stateDir, stack, { event: "stop", name: o.name, by: o.by ?? "human", goalState, runId: e.runId, entry: e });
  await removeEntry(stateDir, stack, o.name);
  return { stopped: o.name };
}

/** A row for a lane that was stopped (lanes.log has a stop entry, the roster no longer has it). */
function stoppedLaneRow(stateDir: string, stack: string, name: string): RosterRow | null {
  const log = readLanesLog(stateDir, stack).filter((l) => l.name === name);
  const stop = [...log].reverse().find((l) => l.event === "stop");
  if (!stop) return null;
  const start = [...log].reverse().find((l) => l.event === "start" && l.runId === stop.runId);
  const snap = stop.entry as RosterEntry | undefined;
  const runId = String(stop.runId ?? "");
  const base: RosterEntry = snap ?? {
    name,
    kind: "lane",
    role: "lane",
    agent: "-",
    engine: "opencode",
    mcps: [],
    port: typeof start?.port === "number" ? start.port : 0,
    url: "",
    pid: 0,
    runId,
    cwd: "",
    startedAt: typeof start?.at === "number" ? start.at : 0,
    ...(typeof start?.goal === "string" ? { goal: start.goal.slice(0, 400) } : {}),
    ...(typeof start?.by === "string" ? { launchedBy: start.by } : {}),
  };
  let costUsd: number | null = null;
  let costEstimate: string | undefined;
  try {
    const rec = listRunRecords(stateDir).find((r) => r.runId === runId);
    if (rec) {
      costUsd = recordCost(rec);
      if (costUsd !== null) costEstimate = rec.totals?.costEstimate;
    }
  } catch {
    /* no registry */
  }
  // The events file wins over a log entry written before laneStop read it after the stop.
  return { ...base, state: "stopped", queueDepth: 0, goalState: lastGoalState(stateDir, stack, runId) ?? (stop.goalState as RosterRow["goalState"]), costUsd, treeCostUsd: costUsd, ...(costEstimate !== undefined ? { costEstimate, treeCostEstimate: costEstimate } : {}) };
}

export async function laneStatus(o: StackOpts & { name?: string } = {}): Promise<RosterView["rows"]> {
  const v = await deskRoster(o);
  const lanes = v.rows.filter((r) => r.kind === "lane");
  if (o.name === undefined) return lanes;
  const one = lanes.filter((r) => r.name === o.name);
  if (one.length === 0) {
    if (v.rows.some((r) => r.name === o.name)) throw new Error(`desks: ${o.name} is a desk, not a lane`);
    const ended = stoppedLaneRow(ctx(o).stateDir, v.stack, o.name);
    if (ended) return [ended];
    throw new Error(`desks: unknown lane "${o.name}" in stack "${v.stack}"`);
  }
  return one;
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

function getDecision(stateDir: string, stack: string, id: string): Decision {
  const d = readDecisions(stateDir, stack).find((x) => x.id === id);
  if (!d) throw new Error(`desks: no decision ${id} in stack "${stack}"`);
  return d;
}

export async function decisionOpen(
  o: StackOpts & { question: string; options: DecisionOption[]; askedBy: Sender; openedBy: Sender },
): Promise<Decision> {
  const { stateDir, stack } = ctx(o);
  if (typeof o.question !== "string" || o.question.trim() === "") throw new Error("desks: decision question must not be empty");
  if (!Array.isArray(o.options)) throw new Error("desks: decision options must be an array");
  for (const op of o.options) if (!op || typeof op.label !== "string" || op.label === "") throw new Error("desks: every decision option needs a label");
  // Recommended options first (stable).
  const options = [...o.options.filter((x) => x.recommended), ...o.options.filter((x) => !x.recommended)];
  const decision = {
    id: nextDecisionId(stateDir, stack),
    question: o.question,
    options,
    askedBy: o.askedBy,
    openedBy: o.openedBy,
    openedAt: Date.now(),
  };
  appendDecisionEvent(stateDir, stack, { type: "open", decision });
  // DECISIONS owns the list (guide section 6): a decision opened by anyone else is relayed to it.
  const dec = decisionsName(stateDir, stack);
  if (o.openedBy !== dec) {
    await tryDeliver({ stack, stateDir, from: o.openedBy, to: dec, text: `Decision ${decision.id} opened (asked by ${o.askedBy}): ${o.question}` });
  }
  return getDecision(stateDir, stack, decision.id);
}

/** Records the answer and delivers it (from the answerer) to askedBy and, when different, to DECISIONS. */
export async function decisionAnswer(o: StackOpts & { id: string; text: string; by: Sender }): Promise<Decision> {
  const { stateDir, stack } = ctx(o);
  const d = getDecision(stateDir, stack, o.id);
  if (d.state === "closed") throw new Error(`desks: decision ${o.id} is closed`);
  if (typeof o.text !== "string" || o.text.trim() === "") throw new Error("desks: answer text must not be empty");
  appendDecisionEvent(stateDir, stack, { type: "answer", id: o.id, text: o.text, by: o.by, at: Date.now() });
  const text = `Answer to ${d.id} (${d.question.slice(0, 200)}): ${o.text}`;
  await tryDeliver({ stack, stateDir, from: o.by, to: d.askedBy, text });
  const dec = decisionsName(stateDir, stack);
  if (dec !== d.askedBy) await tryDeliver({ stack, stateDir, from: o.by, to: dec, text });
  return getDecision(stateDir, stack, o.id);
}

export async function decisionClose(o: StackOpts & { id: string; by: Sender; reason?: string }): Promise<Decision> {
  const { stateDir, stack } = ctx(o);
  const d = getDecision(stateDir, stack, o.id);
  if (d.state === "closed") return d;
  appendDecisionEvent(stateDir, stack, { type: "close", id: o.id, by: o.by, at: Date.now(), ...(o.reason !== undefined ? { reason: o.reason } : {}) });
  return getDecision(stateDir, stack, o.id);
}

export async function decisionList(o: StackOpts & { state?: Decision["state"] } = {}): Promise<Decision[]> {
  const { stateDir, stack } = ctx(o);
  const all = readDecisions(stateDir, stack);
  return o.state === undefined ? all : all.filter((d) => d.state === o.state);
}

// ---------------------------------------------------------------------------
// Costs
// ---------------------------------------------------------------------------

/** Runs without a price in a row: a merged desk row says how many, a single run is its own null. */
const unpricedRunsOf = (r: DeskCostRow): number => r.unpricedRuns ?? (r.costUsd === null ? 1 : 0);

/** Known cost of a row plus every lane below it (null when no run has a price), and the runs without one. */
function treeCost(r: DeskCostRow): { costUsd: number | null; unpriced: number } {
  let costUsd = r.costUsd;
  let unpriced = unpricedRunsOf(r);
  for (const l of r.lanes) {
    const c = treeCost(l);
    costUsd = addKnownCost(costUsd, c.costUsd);
    unpriced += c.unpriced;
  }
  return { costUsd, unpriced };
}

/** Own and tree cost of a roster row. No cost row at all is one run without a price. */
function rowCosts(r: DeskCostRow | undefined): Pick<RosterRow, "costUsd" | "costPartial" | "unpricedRuns" | "treeCostUsd" | "treeCostPartial" | "treeUnpricedRuns"> {
  const tree = r === undefined ? { costUsd: null, unpriced: 1 } : treeCost(r);
  return {
    costUsd: r?.costUsd ?? null,
    ...(r?.costPartial ? { costPartial: true } : {}),
    ...(r?.unpricedRuns !== undefined ? { unpricedRuns: r.unpricedRuns } : {}),
    treeCostUsd: tree.costUsd,
    ...(tree.costUsd !== null && tree.unpriced > 0 ? { treeCostPartial: true } : {}),
    ...(tree.unpriced > 0 ? { treeUnpricedRuns: tree.unpriced } : {}),
  };
}

/** Estimate reasons of a row's own cost and of its tree cost, each only beside a known cost. */
function rowEstimates(r: DeskCostRow | undefined): Pick<RosterRow, "costEstimate" | "treeCostEstimate"> {
  if (r === undefined) return {};
  const reasons = (x: DeskCostRow): string[] => [...(x.costEstimate !== undefined ? [x.costEstimate] : []), ...x.lanes.flatMap(reasons)];
  const tree = treeCost(r).costUsd === null ? [] : reasons(r);
  return {
    ...(r.costEstimate !== undefined ? { costEstimate: r.costEstimate } : {}),
    ...(tree.length > 0 ? { treeCostEstimate: tree.reduce((a, b) => joinEstimates(a, b)) } : {}),
  };
}

/**
 * A record's own cost, or null when it is unknown. The meter writes 0 for usage it could not price
 * (RunRecord.totals.costUsd is a required number): costUnpriced marks those; records written before
 * the flag (desk host, tokens seen, 0 cost, no costSource) are treated the same.
 */
function recordCost(rec: RunRecord): number | null {
  const t = rec.totals;
  if (!t) return null;
  if (t.costUnpriced === true) return null;
  const tokens = t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens;
  if (t.costUsd === 0 && tokens > 0 && t.costSource === undefined && rec.producer === "ach-desk-host") return null;
  return t.costUsd;
}

/** Token records the desk host failed to write for this run (RunRecord.metadata.tokenRecordFailures). */
function lostRecords(rec: RunRecord | undefined): number {
  const n = rec?.metadata?.tokenRecordFailures;
  return typeof n === "number" && n > 0 ? n : 0;
}

/** Cost per desk and per lane tree, from the run registry. */
export async function deskCosts(o: StackOpts = {}): Promise<DeskCostRow[]> {
  const { stateDir, stack } = ctx(o);
  // Cost rule (orchestrator, 92f0746 on feat/desks-and-lanes): a desk/lane's OWN cost is its
  // own RunRecord totals only. The host meter already adds each driver-engine turn's usage
  // into the desk's totals, so child runs with desk.kind "turn" are NEVER added (that would
  // count the same spend twice). A launcher's tree total = its own totals plus the lane runs
  // (desk.kind "lane") whose parentRunId chain points at it (treeCost over `lanes`).
  let records: RunRecord[] = [];
  try {
    records = listRunRecords(stateDir).filter((r) => r.desk?.stack === stack);
  } catch {
    records = [];
  }
  const byId = new Map(records.map((r) => [r.runId, r]));
  const lanesByParent = new Map<string, RunRecord[]>();
  for (const r of records) {
    if (r.desk?.kind !== "lane" || !r.parentRunId) continue;
    const list = lanesByParent.get(r.parentRunId) ?? [];
    list.push(r);
    lanesByParent.set(r.parentRunId, list);
  }
  const roster = readRoster(stateDir, stack);
  const live = Object.values(roster.entries);
  const liveIds = new Set(live.map((e) => e.runId));

  const row = (runId: string, name: string, kind: RosterEntry["kind"], parentRunId: string | undefined, seen: Set<string>): DeskCostRow => {
    seen.add(runId);
    const rec = byId.get(runId);
    const lanes = (lanesByParent.get(runId) ?? [])
      .filter((l) => !seen.has(l.runId))
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((l) => row(l.runId, l.desk?.name ?? l.runId, "lane", runId, seen));
    // Live lanes launched by this run but without a record yet (fake engine / not metered).
    for (const e of live) {
      if (e.kind === "lane" && e.parentRunId === runId && !seen.has(e.runId)) lanes.push(row(e.runId, e.name, "lane", runId, seen));
    }
    return {
      name,
      kind,
      runId,
      ...(parentRunId !== undefined ? { parentRunId } : {}),
      costUsd: rec ? recordCost(rec) : null,
      ...(rec?.totals?.costEstimate !== undefined && recordCost(rec) !== null ? { costEstimate: rec.totals.costEstimate } : {}),
      inputTokens: rec?.totals?.inputTokens ?? 0,
      outputTokens: rec?.totals?.outputTokens ?? 0,
      ...(lostRecords(rec) > 0 ? { tokenRecordFailures: lostRecords(rec) } : {}),
      lanes,
    };
  };

  /**
   * A desk's row covers every run of that desk name in the stack (an engine switch or an earlier
   * `desk up` starts a new run): own cost and tokens are summed over them (runs without a price
   * or a record make it partial, null when none has one), and lanes launched by any of them nest here.
   * runId stays the live run.
   */
  const deskRow = (e: RosterEntry, seen: Set<string>): DeskCostRow => {
    const earlier = records
      .filter((r) => r.desk?.kind === "desk" && r.desk.name === e.name && r.runId !== e.runId)
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((r) => r.runId);
    for (const id of earlier) seen.add(id);
    const parts = [row(e.runId, e.name, "desk", undefined, seen), ...earlier.map((id) => row(id, e.name, "desk", undefined, seen))];
    const first = parts[0]!;
    if (parts.length === 1) return first;
    const { costEstimate: _own, ...rest } = first;
    const unpriced = parts.filter((x) => x.costUsd === null).length;
    const cost = costTotal(parts.reduce((sum, x) => sum + (x.costUsd ?? 0), 0), parts.length, unpriced);
    const costEstimate = parts.reduce<string | undefined>((a, x) => (x.costEstimate !== undefined ? joinEstimates(a, x.costEstimate) : a), undefined);
    return {
      ...rest,
      ...cost,
      ...(unpriced > 0 ? { unpricedRuns: unpriced } : {}),
      ...(costEstimate !== undefined ? { costEstimate } : {}),
      inputTokens: parts.reduce((sum, x) => sum + x.inputTokens, 0),
      outputTokens: parts.reduce((sum, x) => sum + x.outputTokens, 0),
      ...(parts.some((x) => (x.tokenRecordFailures ?? 0) > 0)
        ? { tokenRecordFailures: parts.reduce((sum, x) => sum + (x.tokenRecordFailures ?? 0), 0) }
        : {}),
      lanes: parts.flatMap((x) => x.lanes),
    };
  };

  const seen = new Set<string>();
  const out: DeskCostRow[] = [];
  // Desks first, then lanes whose launcher is not a live roster entry (human-launched or orphaned).
  for (const e of live.filter((x) => x.kind === "desk").sort((a, b) => a.port - b.port)) out.push(deskRow(e, seen));
  for (const e of live.filter((x) => x.kind === "lane").sort((a, b) => a.port - b.port)) {
    if (seen.has(e.runId)) continue;
    if (e.parentRunId && liveIds.has(e.parentRunId)) continue; // nested above
    out.push(row(e.runId, e.name, "lane", e.parentRunId, seen));
  }
  // Stopped lanes (gone from the roster) keep their spend: top-level unless a launcher row above already holds them.
  const laneRecs = records.filter((r) => r.desk?.kind === "lane").sort((a, b) => a.startedAt - b.startedAt);
  for (const r of laneRecs) {
    if (seen.has(r.runId)) continue;
    const parent = r.parentRunId ? byId.get(r.parentRunId) : undefined;
    if (parent?.desk?.kind === "lane" && !seen.has(parent.runId)) continue; // nested when its parent lane is emitted
    out.push(row(r.runId, r.desk?.name ?? r.runId, "lane", r.parentRunId, seen));
  }
  return out;
}

/** The stack name to use: explicit, else $ACH_DESK_STACK, else <stateDir>/desks/active-stack, else "default". */
export function resolveStack(o: StackOpts = {}): string {
  if (o.stack) return assertStackName(o.stack);
  const env = process.env.ACH_DESK_STACK;
  if (env) return assertStackName(env);
  const f = activeStackFile(o.stateDir ?? defaultStateDir());
  let s = "";
  try {
    s = readFileSync(f, "utf8").trim();
  } catch {
    /* none */
  }
  return s ? assertStackName(s) : "default";
}

/** Desk and lane names become file names (specs/<name>.json, ...): refuse anything else before a path is built. */
function assertDeskOrLaneName(name: string): void {
  // The lane shape is a superset of the desk shape.
  if (typeof name !== "string" || !validName(name, "lane")) throw new Error(`desks: invalid desk or lane name ${JSON.stringify(name)}`);
}

function assertRunId(runId: unknown): string {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) throw new Error(`desks: invalid run id ${JSON.stringify(runId)}`);
  return runId;
}

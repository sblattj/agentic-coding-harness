// Is a run still working? Worked out from the saved record whenever someone
// looks, and never saved: a process that is gone cannot write that it is gone.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { answerFile } from "./config.ts";
import type { MemberResult, WorkflowRun, WorkflowStep } from "./run.ts";

/** One log line per running member this often, and a member silent for as long is quiet. */
const PROGRESS_MS = 60_000;
/** A worker says it is alive every few seconds. After this long without it, nobody can say. */
const SILENT_MS = 60_000;
/** ACH_WORKFLOW_PROGRESS_MS shortens it for tests. */
export function progressMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.ACH_WORKFLOW_PROGRESS_MS);
  return value >= 50 ? Math.min(value, 2 ** 31 - 1) : PROGRESS_MS;
}

export interface MemberLife {
  /** quiet: running, with nothing printed for a while. stopped: its worker is gone. */
  activity: "active" | "quiet" | "stopped" | "unknown";
  elapsedMs: number;
  /** Time since the host last printed something, or since the start when it printed nothing. */
  quietMs?: number;
  text: string;
}
export interface RunLife {
  checkedAt: number;
  /**
   * unknown: the record names no process, as in runs saved by an older ach, or
   * a process has that number but gave no sign of life for a minute. After a
   * restart it can be another program.
   */
  worker: "alive" | "gone" | "unknown";
  workerSilentMs?: number;
  /** Why the run will never finish. Only when the worker is gone. */
  failure?: string;
  /** By `<step>/<host:model>`, or `<step>/judge`. Running members only. */
  members: Record<string, MemberLife>;
}

export const seconds = (ms: number): string => `${Math.max(0, Math.floor(ms / 1000))} s`;
export const judgeLife = (step: WorkflowStep): string => `${step.number}/judge`;
export const savedFolder = (run: WorkflowRun, step: WorkflowStep, member: MemberResult): string =>
  join(run.runDir, `step-${step.number}`, "files", answerFile(member.member));

export function memberLife(member: MemberResult, now: number, quietAfter = PROGRESS_MS): MemberLife {
  const startedAt = member.startedAt ?? now;
  const quietMs = Math.max(0, now - (member.lastActivityAt ?? startedAt));
  const quiet = quietMs >= quietAfter;
  return {
    activity: quiet ? "quiet" : "active", elapsedMs: Math.max(0, now - startedAt), quietMs,
    text: quiet ? `quiet, no output for ${seconds(quietMs)}`
      : member.lastActivityAt === undefined ? "no output yet" : `last output ${seconds(quietMs)} ago`,
  };
}

/** Fields 3 and up of /proc/<pid>/stat. The name in field 2 can hold spaces and brackets. */
function procStat(pid: number): string[] {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
}

function processThere(pid: number): boolean {
  try {
    process.kill(pid, 0);
    // In a container nobody may collect a dead process: it keeps its number.
    try { return process.platform !== "linux" || !/^[ZX]/i.test(procStat(pid)[0]!); } catch { return true; }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The detached worker of a run, as the process that launched it saw it. */
interface Launch { pid: number; launchedAt: number; startedAs?: string; seenFrom?: string }

/**
 * Tells a process from a later one with the same number. Undefined: can't say.
 * Linux counts from boot, so a clock change can't make a live process look new.
 */
function processStart(pid: number): string | undefined {
  try {
    if (process.platform === "linux") {
      const ticks = procStat(pid)[19]; // Field 22.
      return ticks && `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()} ${ticks}`;
    }
    if (process.platform === "win32") return undefined;
    const { status, stdout } = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000, env: { LC_ALL: "C", TZ: "UTC" } });
    return status === 0 ? stdout.trim() || undefined : undefined;
  } catch {
    return undefined;
  }
}

/** Process numbers mean something in one place only: this system, or this container. */
function here(): string {
  if (process.platform !== "linux") return process.platform;
  let space = "";
  try { space = readlinkSync("/proc/self/ns/pid"); } catch { /* The name has to do. */ }
  return `linux ${hostname()} ${space}`;
}

/** A file of its own: the worker may be saving run.json at this moment. */
const launchFile = (runDir: string): string => join(runDir, "launch.json");

function launchRecord(pid: number): Launch {
  const startedAs = processStart(pid);
  return { pid, launchedAt: Date.now(), seenFrom: here(), ...(startedAs === undefined ? {} : { startedAs }) };
}

export function saveLaunch(runDir: string, pid: number, write: (path: string, data: unknown) => void): void {
  // The worker is running already. Without this file its state is unknown, never gone.
  try { write(launchFile(runDir), launchRecord(pid)); } catch { /* unknown */ }
}

function readLaunch(runDir: string): Launch | undefined {
  try {
    const launch = JSON.parse(readFileSync(launchFile(runDir), "utf8")) as Partial<Launch> | null;
    return Number.isInteger(launch?.pid) && launch!.pid! > 0 && typeof launch!.launchedAt === "number" ? launch as Launch : undefined;
  } catch {
    return undefined;
  }
}

/** The first line of worker.log that names an error, or its last line. A crash report ends with the runtime's version. */
function workerReason(runDir: string): string | undefined {
  let lines: string[];
  try {
    lines = readFileSync(join(runDir, "worker.log"), "utf8").split("\n").map((line) => line.trim())
      .filter((line) => line !== "" && !/^(?:Bun|Node\.js) v\d/.test(line));
  } catch {
    return undefined;
  }
  return (lines.find((line) => /^(?:harness: |error: |\w*Error\b)/.test(line)) ?? lines.at(-1))?.replace(/^(?:harness|error): /, "").slice(0, 300);
}

/** Queued: the launcher has saved the run, and its worker has not taken it yet. */
function queuedLife(run: WorkflowRun, now: number): RunLife {
  const launch = readLaunch(run.runDir);
  if (launch === undefined || launch.seenFrom !== here()) return { checkedAt: now, worker: "unknown", members: {} };
  const workerSilentMs = Math.max(0, now - launch.launchedAt);
  const there = processThere(launch.pid);
  const start = there && launch.startedAs !== undefined ? processStart(launch.pid) : undefined;
  if (!there || (start !== undefined && start !== launch.startedAs)) {
    const reason = workerReason(run.runDir);
    return { checkedAt: now, worker: "gone", workerSilentMs, members: {}, failure: `The worker process ended before it started the run: ${reason ?? "it left no reason in worker.log"}` };
  }
  return { checkedAt: now, worker: workerSilentMs > SILENT_MS ? "unknown" : "alive", workerSilentMs, members: {} };
}

export function runLife(run: WorkflowRun, now = Date.now()): RunLife | undefined {
  if (run.state === "queued") return queuedLife(run, now);
  if (run.state !== "running") return undefined;
  const silent = run.worker === undefined ? undefined : Math.max(0, now - run.worker.aliveAt);
  const worker = run.worker === undefined ? "unknown" : !processThere(run.worker.pid) ? "gone" : silent! > SILENT_MS ? "unknown" : "alive";
  const look = (member: MemberResult): MemberLife => {
    if (worker === "unknown") return { activity: "unknown", elapsedMs: Math.max(0, now - (member.startedAt ?? now)), text: "last activity unknown" };
    if (worker === "alive") return memberLife(member, now, run.worker!.quietAfterMs);
    const { elapsedMs } = memberLife(member, run.worker!.aliveAt);
    return { activity: "stopped", elapsedMs, text: "its worker process is gone" };
  };
  const members: Record<string, MemberLife> = {};
  for (const step of run.steps) {
    for (const [id, member] of Object.entries(step.members)) if (member.state === "running") members[`${step.number}/${id}`] = look(member);
    if (step.judge?.state === "running") members[judgeLife(step)] = look(step.judge);
  }
  return {
    checkedAt: now, worker, ...(silent === undefined ? {} : { workerSilentMs: silent }),
    ...(worker === "gone" ? { failure: `The worker process is gone in the middle of the run${existsSync(join(run.runDir, "worker.log")) ? ". What it printed is in worker.log" : ""}` } : {}),
    members,
  };
}

/**
 * The snapshot to print: `live` is added while the record has no end. A run
 * whose worker never started it is an error, not queued; one that broke off
 * keeps `running`, as before, and says so in `live`.
 */
export function withLife(run: WorkflowRun, live = runLife(run)): WorkflowRun & { live?: RunLife } {
  if (live === undefined) return run;
  return { ...run, ...(run.state === "queued" && live.failure !== undefined ? { state: "error", error: live.failure, exitCode: 1 } : {}), live };
}

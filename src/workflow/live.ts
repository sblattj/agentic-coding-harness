// Is a run still working? Worked out from the saved record whenever someone
// looks, and never saved: a process that is gone cannot write that it is gone.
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
   * unknown: the record names no process, as in runs saved before 0.54.0, or a
   * process has that number but gave no sign of life for a minute. After a
   * restart it can be another program.
   */
  worker: "alive" | "gone" | "unknown";
  workerSilentMs?: number;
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

function processThere(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function runLife(run: WorkflowRun, now = Date.now()): RunLife | undefined {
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
    members,
  };
}

/** The snapshot to print: `live` is added while the record says the run is running. */
export function withLife(run: WorkflowRun): WorkflowRun & { live?: RunLife } {
  const live = runLife(run);
  return live === undefined ? run : { ...run, live };
}

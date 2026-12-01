// `ach bakeoff` (#281): the hidden acceptance / smoke command interface
// (ContractSpec.acceptanceCmd docs in types.ts). The command runs via
// /bin/sh -c with cwd = the plan dir and env BAKEOFF_CELL_DIR / BAKEOFF_OUT;
// it writes {"checks":[{id,ok,detail?}]} to BAKEOFF_OUT. Its exit code is
// ignored; a missing or invalid BAKEOFF_OUT is status "error".
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { CheckResult, ScoreResult } from "./types.ts";

export const DEFAULT_SCORE_TIMEOUT_MS = 600_000;
const TAIL = 4000;

export interface ScoreOptions {
  /** The cell's git checkout (BAKEOFF_CELL_DIR). */
  cellRepo: string;
  /** cwd of the command: the plan file's dir. */
  planDir: string;
  /** BAKEOFF_OUT: where the command writes its JSON. Removed first so a stale file never counts. */
  outFile: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  /** Base env instead of process.env (the cell sandbox's confined env, #296). */
  baseEnv?: NodeJS.ProcessEnv;
  /** Command prefix that confines the run (sandbox-exec -f <profile>, #296). */
  prefix?: string[];
}

/** Parse a BAKEOFF_OUT document; null when it is not `{checks:[{id,ok}]}`. */
export function parseChecks(text: string): CheckResult[] | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (doc === null || typeof doc !== "object" || !Array.isArray((doc as { checks?: unknown }).checks)) return null;
  const out: CheckResult[] = [];
  for (const c of (doc as { checks: unknown[] }).checks) {
    if (c === null || typeof c !== "object") return null;
    const { id, ok, detail } = c as { id?: unknown; ok?: unknown; detail?: unknown };
    if (typeof id !== "string" || typeof ok !== "boolean") return null;
    out.push({ id, ok, ...(typeof detail === "string" ? { detail } : {}) });
  }
  return out;
}

/** Run one scoring command in its own process group; kill the group on timeout. */
export function runScore(cmd: string, o: ScoreOptions): Promise<ScoreResult> {
  const timeoutMs = o.timeoutMs ?? DEFAULT_SCORE_TIMEOUT_MS;
  fs.mkdirSync(path.dirname(o.outFile), { recursive: true });
  fs.rmSync(o.outFile, { force: true });
  const started = Date.now();
  return new Promise((resolve) => {
    let tail = "";
    const keep = (b: Buffer): void => {
      tail = (tail + b.toString("utf8")).slice(-TAIL);
    };
    let timedOut = false;
    let child;
    try {
      const pre = o.prefix ?? [];
      child = spawn(pre.length > 0 ? pre[0]! : "/bin/sh", [...pre.slice(1), ...(pre.length > 0 ? ["/bin/sh"] : []), "-c", cmd], {
        cwd: o.planDir,
        env: { ...(o.baseEnv ?? process.env), ...o.env, BAKEOFF_CELL_DIR: o.cellRepo, BAKEOFF_OUT: o.outFile, BAKEOFF_PLAN_DIR: o.planDir },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (e) {
      resolve({ status: "error", checks: [], passed: 0, total: 0, durationMs: 0, outputTail: e instanceof Error ? e.message : String(e) });
      return;
    }
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const killGroup = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    const finish = (spawnError?: Error): void => {
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      if (spawnError !== undefined) tail = (tail + spawnError.message).slice(-TAIL);
      const base = { durationMs, ...(tail !== "" ? { outputTail: tail } : {}) };
      if (timedOut) {
        resolve({ status: "timeout", checks: [], passed: 0, total: 0, ...base });
        return;
      }
      let text: string | null = null;
      try {
        text = fs.readFileSync(o.outFile, "utf8");
      } catch {
        text = null;
      }
      const checks = text === null ? null : parseChecks(text);
      if (checks === null) {
        const why = text === null ? `BAKEOFF_OUT not written (${o.outFile})` : `BAKEOFF_OUT is not {"checks":[{"id","ok"}]} JSON`;
        resolve({ status: "error", checks: [], passed: 0, total: 0, durationMs, outputTail: `${tail}\n[bakeoff] ${why}`.slice(-TAIL) });
        return;
      }
      resolve({ status: "ran", checks, passed: checks.filter((c) => c.ok).length, total: checks.length, ...base });
    };
    let settled = false;
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      finish(e);
    });
    const done = (): void => {
      if (settled) return;
      settled = true;
      finish();
    };
    child.on("close", done);
    // A smoke command may leave a background server holding the pipes open:
    // once the shell exits, kill what is left of its group and stop waiting.
    child.on("exit", () => {
      killGroup();
      setTimeout(done, 1000).unref();
    });
  });
}

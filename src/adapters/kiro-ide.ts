// Kiro IDE adapter (issue #110): drives the Kiro IDE (Electron desktop app)
// over Chrome DevTools Protocol. There is no agent CLI here: the adapter finds
// (or launches) the IDE, makes sure the chat is in Autopilot, starts a fresh
// chat session, types the prompt with CDP Input events, polls the chat text
// until a new "Elapsed time:" line appears, and parses the final text into
// the harness event vocabulary. Unlike kiro-cli, the IDE loads
// `.kiro/hooks/*.json`, so hook runs are visible and reported.
//
// Every DOM/selector fact below was observed live on Kiro IDE 1.2.4
// (2026-10-01); anything not observed is marked UNVERIFIED.
import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AdapterCapabilities,
  type AdapterExit,
  type AgentAdapter,
  type AgentEvent,
  type AgentHandle,
  type RunSpec,
} from "../core/types.ts";
import {
  CdpSession,
  DEEP_TEXT_JS,
  KIRO_IDE_SELECTORS,
  clickByTextJs,
  CLOSE_MODEL_PICKER_JS,
  HISTORY_VIEW_JS,
  LIST_MODEL_OPTIONS_JS,
  OPEN_MODEL_PICKER_JS,
  READ_MODEL_JS,
  clickModelOptionJs,
  normalizeModelName,
  pickModelOption,
  type KiroIdeModelOption,
  type KiroIdePickerState,
  KIRO_IDE_WRONG_ENDPOINT_HINT,
  checkKiroIdeEndpoint,
  endpointFrom,
  kiroIdeWrongEndpointMessage,
  listTargets,
  type CdpTarget,
  AUTOPILOT_STATE_JS,
  READ_PERMISSION_MODE_JS,
} from "./kiro-ide-cdp.ts";
import { homeDir } from "../core/home.ts";

export const KIRO_IDE_CAPABILITIES: AdapterCapabilities = {
  // A GUI app: needs a display session and a signed-in profile.
  headless: false,
  // One final snapshot per prompt, not an incremental stream.
  streaming: false,
  resume: false,
  acp: false,
  tmuxFallback: false,
};

/** Fallback model name, used only when the chat's model picker cannot be read (issue #160). */
export const KIRO_IDE_MODEL_LABEL = "kiro-ide";
const DEFAULT_PORT = 9222;

// ---------------------------------------------------------------- parser

export interface KiroIdeToolCall {
  name: string;
  args: string[];
}

export interface KiroIdeTurn {
  /** The assistant's reply text (heuristic slice, see parseKiroIdeTurn). */
  reply: string;
  credits: number | null;
  elapsedSeconds: number | null;
  /** Names listed under "Run Command Hook" blocks. */
  hooks: string[];
  toolCalls: KiroIdeToolCall[];
  /** The N in "N tool call(s)" (0 when absent). */
  toolCallCount: number;
  /** True when the prompt echo was located in the text. */
  promptFound: boolean;
  /** True when both the credits line and the elapsed line were present. */
  complete: boolean;
}

const CREDITS_RE = /Est\. Credits Used:\s*([0-9]+(?:\.[0-9]+)?)/;
// Format for >= 60 s is UNVERIFIED ("1m 5s" assumed); only "3s" was observed.
const ELAPSED_RE = /Elapsed time:\s*(?:(\d+)h\s*)?(?:(\d+)m\s*)?(\d+(?:\.\d+)?)s/;
// Kiro 1.4.x appends " · N hooks triggered" when tool-time hooks ran.
const TOOL_COUNT_RE = /^(\d+) tool calls?(?:\s*·.*)?$/;
// Heuristic: a tool NAME line is Title Case words only ("Read File"); args
// carry dots/slashes/digits/quotes. Used only to split a multi-tool block.
const TOOL_NAME_RE = /^[A-Z][a-z]+(?: [A-Z][a-z]+)*$/;

/**
 * Parse the chat webview's `document.body.innerText` after one turn.
 *
 * Observed layout (Kiro IDE 1.2.4, see tests fixture):
 *   <title> / Loading / Artifacts / 0 / Starting cloud session / Checkpoint /
 *   Restore / <prompt echo> / [Run Command Hook / <name>...] / Kiro /
 *   [N tool call(s) / <Tool Name> / <arg lines>] / <reply> /
 *   Est. Credits Used: X / Elapsed time: Ns / ... / Auto / Default / Autopilot
 *
 * Reliable: credits and elapsed (regex on labelled lines). Heuristic: the
 * prompt-echo boundary (lastIndexOf of the prompt, else the "Restore" line),
 * hook names (non-empty lines after "Run Command Hook" until "Kiro"), the
 * tool block (non-empty lines after "N tool call(s)" until the first blank
 * line; names of multiple tools are split by a Title-Case heuristic), and the
 * reply (everything after the tool block up to the credits line, so a
 * multi-step turn with interleaved tool blocks leaks later blocks into it).
 */
export function parseKiroIdeTurn(fullText: string, prompt: string): KiroIdeTurn {
  const text = fullText.replace(/\r\n/g, "\n");

  // 1. Start boundary: after the prompt echo.
  let start = 0;
  let promptFound = false;
  const p = prompt.trim();
  const at = p === "" ? -1 : text.lastIndexOf(p);
  const echoEnd = at >= 0 || p === "" ? -1 : lastEchoEnd(text, echoKey(p));
  if (at >= 0) {
    start = at + p.length;
    promptFound = true;
  } else if (echoEnd >= 0) {
    // The echo was rendered as markdown (list markers, code spans gone).
    start = echoEnd;
    promptFound = true;
  } else {
    // Fallback: the echo is the first paragraph after the last "Restore" line.
    const restore = text.lastIndexOf("\nRestore\n");
    if (restore >= 0) {
      const after = text.slice(restore + "\nRestore\n".length);
      const m = /^\s*\n[^\n]+(?:\n[^\n]+)*/.exec(after) ?? /^[^\n]+(?:\n[^\n]+)*/.exec(after);
      start = restore + "\nRestore\n".length + (m ? m[0].length : 0);
    }
  }
  // 2. This turn's footer: the first credits / elapsed lines AFTER the start. A pane that still shows
  // earlier turns (--kiro-ide-no-new-session) has their footers above it; matching from the top read the
  // first turn's credits and ran the reply past this turn's footer (live, Kiro IDE 1.4.154).
  const after = (re: RegExp): RegExpExecArray | null => {
    const m = re.exec(text.slice(start));
    if (m) m.index += start;
    return m;
  };
  const creditsMatch = after(CREDITS_RE);
  const elapsedMatch = after(ELAPSED_RE);
  const credits = creditsMatch ? Number(creditsMatch[1]) : null;
  const elapsedSeconds = elapsedMatch
    ? Number(elapsedMatch[1] ?? 0) * 3600 + Number(elapsedMatch[2] ?? 0) * 60 + Number(elapsedMatch[3])
    : null;
  // End boundary: the credits line (else the elapsed line, else the end).
  let end = creditsMatch ? creditsMatch.index : elapsedMatch ? elapsedMatch.index : text.length;
  if (end < start) end = text.length;
  const lines = text.slice(start, end).split("\n").map((l) => l.trimEnd());

  const hooks: string[] = [];
  const toolCalls: KiroIdeToolCall[] = [];
  let toolCallCount = 0;
  let i = 0;
  const THOUGHT = "Thought complete";
  const marker = (l: string) => {
    const t = l.trim();
    return t === "Kiro" || t === "Run Command Hook" || t === "Included Steering" || t === THOUGHT || TOOL_COUNT_RE.test(t);
  };
  // Kiro IDE 1.4.86 renders a turn as markers (hooks, "Kiro", the steering list, thoughts,
  // tool blocks) mixed with text. Text before a tool block is narration ("I'll read it
  // first"); the reply is the text after the last tool block. Each text run is kept as a
  // segment, and the reply is the last segment that follows the last tool block.
  const segments: { from: number; to: number; afterTools: number }[] = [];
  let blocksSeen = 0;
  while (i < lines.length) {
    const l = lines[i]!.trim();
    if (l === "Run Command Hook") {
      i++;
      while (i < lines.length && lines[i]!.trim() !== "" && !marker(lines[i]!)) hooks.push(lines[i++]!.trim());
      continue;
    }
    if (l === "Kiro") {
      i++;
      continue;
    }
    if (l === "Included Steering") {
      // Steering files Kiro loaded for this turn: the marker (shown twice) and one file name per line.
      i++;
      while (i < lines.length && lines[i]!.trim() !== "" && !marker(lines[i]!)) i++;
      continue;
    }
    if (l === THOUGHT) {
      // The model's thought summary: one paragraph, not part of the reply.
      i++;
      while (i < lines.length && lines[i]!.trim() !== "" && !marker(lines[i]!)) i++;
      continue;
    }
    const tc = TOOL_COUNT_RE.exec(l);
    if (tc) {
      const n = Number(tc[1]);
      toolCallCount += n;
      blocksSeen++;
      i++;
      const block: string[] = [];
      while (i < lines.length && lines[i]!.trim() !== "") {
        const b = lines[i]!.trim();
        if (b === THOUGHT || b === "Kiro" || b === "Included Steering" || TOOL_COUNT_RE.test(b)) break;
        i++;
        // Tool-time hooks and the "Details" toggle render inside the tool block.
        if (b === "Run Command Hook") {
          if (i < lines.length && lines[i]!.trim() !== "") hooks.push(lines[i++]!.trim());
          continue;
        }
        if (b === "Details") continue;
        block.push(b);
      }
      if (n <= 1) {
        if (block.length) toolCalls.push({ name: block[0]!, args: block.slice(1) });
      } else {
        let cur: KiroIdeToolCall | null = null;
        for (const b of block) {
          if (TOOL_NAME_RE.test(b) || !cur) {
            cur = { name: b, args: [] };
            toolCalls.push(cur);
          } else cur.args.push(b);
        }
      }
      continue;
    }
    if (l === "") {
      i++;
      continue;
    }
    // A text run: everything up to the next marker line.
    const from = i;
    while (i < lines.length && !marker(lines[i]!)) i++;
    segments.push({ from, to: i, afterTools: blocksSeen });
  }
  const afterLast = segments.filter((g) => g.afterTools === blocksSeen);
  // Normally the reply follows the last tool block; if the turn ended on a tool block,
  // fall back to the last text Kiro showed.
  const pick = afterLast.length ? afterLast : segments.slice(-1);
  const reply = pick
    .map((g) => lines.slice(g.from, g.to).join("\n").trim())
    .filter((x) => x !== "")
    .join("\n\n");

  return {
    reply,
    credits,
    elapsedSeconds,
    hooks,
    toolCalls,
    toolCallCount,
    promptFound,
    complete: credits !== null && elapsedSeconds !== null,
  };
}

// ---------------------------------------------------------------- helpers

/** Does a workbench page title identify the workspace folder `cwd`? Heuristic:
 * VS Code titles are "<folder>" or "<file> — <folder>" (observed: "ws-a",
 * "hello.txt — ws-a"), so any " — "-separated segment equal to the basename. */
export function workspaceTitleMatches(title: string, cwd: string | undefined): boolean {
  if (!cwd) return true;
  const base = path.basename(path.resolve(cwd)).toLowerCase();
  return title
    .split(/\s[—–-]\s/)
    .map((s) => s.replace(/^[●•]\s*/, "").trim().toLowerCase())
    .includes(base);
}

const HAS_INPUT_JS = `!!document.querySelector(${JSON.stringify(KIRO_IDE_SELECTORS.chatInput)})`;
const FOCUS_INPUT_JS = `(() => { const e = document.querySelector(${JSON.stringify(KIRO_IDE_SELECTORS.chatInput)}); if (!e) return false; e.focus(); return document.activeElement === e || e.contains(document.activeElement); })()`;
// Observed: a button with aria-label "New session" in the chat webview.
const NEW_SESSION_JS =
  "(() => { const b = [...document.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') || x.title || '') === 'New session'); if (!b) return 'none'; b.click(); return 'clicked'; })()";
// The chat pane's text WITHOUT the session tab bar. Tab labels are truncated copies of
// session titles / prompts, so matching against whole-body text lets a tab satisfy a
// "prompt was echoed" check (live bug, folder-switch path). The tab bar lives in
// `.session-manager-header` (observed Kiro IDE 1.2.4); fall back to the whole body.
const PANE_TEXT_JS =
  "(() => { const t = document.body.innerText; const h = document.querySelector('.session-manager-header'); if (!h) return t; const ht = h.innerText; const i = ht ? t.indexOf(ht) : -1; return i < 0 ? t : t.slice(0, i) + t.slice(i + ht.length); })()";
/** How long a re-selected session tab may take to render its conversation. */
const TAB_RENDER_WAIT_MS = 2000;
const TAB_COUNT_JS = "document.querySelectorAll('.tab-bar-item').length";
function clickTabIndexJs(i: number): string {
  return `(() => { const t = document.querySelectorAll('.tab-bar-item')[${i}]; if (!t) return 'none'; t.click(); return 'clicked'; })()`;
}
const INPUT_TEXT_JS = `(() => { const e = document.querySelector(${JSON.stringify(KIRO_IDE_SELECTORS.chatInput)}); return e ? e.innerText : null; })()`;

const countElapsed = (s: string): number => (s.match(/Elapsed time:/g) ?? []).length;
const countOccurrences = (s: string, needle: string): number => (needle === "" ? 0 : s.split(needle).length - 1);

/**
 * Markdown-insensitive form for matching the prompt against its echo in the chat pane.
 * Kiro renders the prompt as markdown: list numbers and bullets become CSS markers that
 * innerText omits, and backticks/emphasis disappear (live, Kiro IDE 1.4.62: a numbered
 * prompt never matched, so a submitted prompt was reported as "not submitted").
 * Strips line-leading list/heading/quote markers, then keeps letters and digits only.
 */
export function echoKey(s: string): string {
  return s
    .replace(/^[ \t]*(?:\d+[.)]|[-*+]|#{1,6}|>)[ \t]+/gm, "")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .toLowerCase();
}

/** The prompt probe: its first 200 echo-key characters. */
export function echoProbe(prompt: string): string {
  return echoKey(prompt).slice(0, 200);
}

/** Raw index just past the last echo of `probe` in `text`, or -1 when absent. */
export function lastEchoEnd(text: string, probe: string): number {
  if (probe === "") return -1;
  // Build the key with a raw index per kept character, skipping the same list markers
  // echoKey drops, so the key offset maps back to the raw text exactly.
  const marker = /^[ \t]*(?:\d+[.)]|[-*+]|#{1,6}|>)[ \t]+/;
  const kept = /[\p{L}\p{N}]/u;
  let key = "";
  const idx: number[] = [];
  for (let i = 0; i < text.length; ) {
    if (i === 0 || text[i - 1] === "\n") {
      const m = marker.exec(text.slice(i, i + 16));
      if (m) {
        i += m[0].length;
        continue;
      }
    }
    if (kept.test(text[i]!)) {
      key += text[i]!.toLowerCase();
      idx.push(i);
    }
    i++;
  }
  const at = key.lastIndexOf(probe);
  if (at < 0) return -1;
  let end = idx[at + probe.length - 1]! + 1;
  // Take trailing punctuation on the echo's last line ("command." not "command").
  while (end < text.length && text[end] !== "\n" && !kept.test(text[end]!)) end++;
  return end;
}

/**
 * A prompt Kiro refused, from a notification or the chat pane text, e.g. "Error sending
 * prompt: You've reached your monthly usage limit. ..." (live, Kiro IDE 1.4.62). Null when none.
 */
export function promptErrorFrom(text: string): string | null {
  const m = /Error sending prompt:\s*([^|\n]{1,300})/.exec(text);
  return m ? m[1]!.replace(/\s*\(Request ID:.*$/, "").trim() : null;
}

export interface SpawnedChild {
  pid?: number;
  exitCode?: number | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  unref?(): void;
  on?(event: string, cb: (...args: any[]) => void): unknown;
}
export type SpawnFn = (cmd: string, args: string[], opts: { detached: boolean; stdio: "ignore" }) => SpawnedChild;

export interface KiroIdeAdapterOptions {
  /** Process launcher seam (tests record calls; default node:child_process.spawn). */
  spawn?: SpawnFn;
  now?: () => number;
  /** Chat poll interval, default 1000 ms. */
  pollMs?: number;
  /** Bound on launch + ready, default 60 000 ms. */
  readyTimeoutMs?: number;
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** Wait before the one --reuse-window recovery re-invocation, default 5000 ms. */
  recoverMs?: number;
  /** Directory for the per-endpoint run lock file (default os.tmpdir()). */
  lockDir?: string;
  /** How long the prompt may take to show up as submitted (echoed in the chat, input cleared), default 15 000 ms. */
  submitTimeoutMs?: number;
  /**
   * Bound on one turn after submit, default 15 min. The driver's wall/idle
   * limits are opt-in, and a turn that never prints "Elapsed time:" would
   * otherwise poll forever.
   */
  turnTimeoutMs?: number;
  /**
   * How long one pending "Your approval is required to continue: <cmd>" prompt may stay unanswered
   * before the run fails, default 120 000 ms. ach never clicks Allow/Deny; a human approving in the
   * IDE clears the prompt and the timer restarts.
   */
  approvalTimeoutMs?: number;
  /** Bound on the model picker settling after a click (label read-back, popup options), default 3000 ms. */
  modelSettleMs?: number;
}

export function defaultKiroBin(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "darwin") return "/Applications/Kiro.app/Contents/MacOS/Kiro";
  // UNVERIFIED (never observed on Windows): installer default per-user location.
  if (platform === "win32") return path.win32.join(env.LOCALAPPDATA ?? "", "Programs", "Kiro", "Kiro.exe");
  // UNVERIFIED (never observed on Linux): assume `kiro` on PATH.
  return "kiro";
}

class EventQueue {
  private items: AgentEvent[] = [];
  private waiters: Array<() => void> = [];
  private closed = false;
  push(e: AgentEvent): void {
    this.items.push(e);
    this.wake();
  }
  close(): void {
    this.closed = true;
    this.wake();
  }
  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }
  async *iterate(): AsyncIterable<AgentEvent> {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((r) => this.waiters.push(r));
    }
  }
}

class RunFailure extends Error {}
/** The user asked for something the IDE does not offer (a bad --model): a caller error, never an outage (availability.ts). */
class InvalidRequest extends RunFailure {}
class Aborted extends Error {}

// ---------------------------------------------------------------- adapter

/** True when a fetch error means nothing answers on the port. Node puts the code on
 * `cause.code` (ECONNREFUSED); Bun, which runs the release binary, puts it on `code`
 * (ConnectionRefused). Missing the Bun form made a free port read as an unidentified listener. */
export function isNothingListening(e: unknown): boolean {
  const codes = [(e as any)?.cause?.code, (e as any)?.code];
  return codes.some((c) => c === "ECONNREFUSED" || c === "ENOTFOUND" || c === "EHOSTUNREACH" || c === "ConnectionRefused");
}

export class KiroIdeAdapter implements AgentAdapter {
  readonly name = "kiro-ide";
  readonly capabilities: AdapterCapabilities = KIRO_IDE_CAPABILITIES;

  readonly #spawn: SpawnFn;
  readonly #now: () => number;
  readonly #pollMs: number;
  readonly #readyTimeoutMs: number;
  readonly #platform: NodeJS.Platform;
  readonly #homeDir: string;
  readonly #recoverMs: number;
  readonly #submitTimeoutMs: number;
  readonly #turnTimeoutMs: number;
  readonly #approvalTimeoutMs: number;
  readonly #lockDir: string;
  readonly #modelSettleMs: number;

  constructor(options: KiroIdeAdapterOptions = {}) {
    this.#spawn = options.spawn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts) as unknown as SpawnedChild);
    this.#now = options.now ?? Date.now;
    this.#pollMs = options.pollMs ?? 1000;
    this.#readyTimeoutMs = options.readyTimeoutMs ?? 60_000;
    this.#platform = options.platform ?? process.platform;
    this.#homeDir = options.homeDir ?? homeDir();
    this.#recoverMs = options.recoverMs ?? 5000;
    this.#submitTimeoutMs = options.submitTimeoutMs ?? 15_000;
    this.#turnTimeoutMs = options.turnTimeoutMs ?? 15 * 60_000;
    this.#approvalTimeoutMs = options.approvalTimeoutMs ?? 120_000;
    this.#lockDir = options.lockDir ?? os.tmpdir();
    this.#modelSettleMs = options.modelSettleMs ?? 3000;
  }

  async launch(spec: RunSpec): Promise<AgentHandle> {
    const cfg = spec.kiroIde ?? {};
    const sessionId = spec.resume && spec.resume !== "" ? spec.resume : `kiro-ide-${randomUUID()}`;
    const queue = new EventQueue();
    const ts = () => this.#now();
    const emit = (e: { type: string; [k: string]: unknown }) =>
      queue.push({ ...e, timestamp: ts(), sessionId } as AgentEvent);

    // `data` is what the CLI renderer prints (src/cli/lib.ts formatEventLine); `text` is
    // what run artifacts read (src/core/run-artifacts.ts). Emit both.
    const progress = (text: string) => emit({ type: "progress", text, data: text });
    const debug = process.env.ACH_KIRO_IDE_DEBUG === "1";
    const dbg = (text: string) => {
      if (debug) progress(`kiro-ide[debug] ${text}`);
    };

    let aborted = false;
    let wake: (() => void) | null = null;
    let freshChild: SpawnedChild | null = null;
    let freshExited = false;
    const sessions: CdpSession[] = [];

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          wake = null;
          resolve();
        }, ms);
        wake = () => {
          clearTimeout(t);
          wake = null;
          resolve();
        };
      });
    const checkAbort = () => {
      if (aborted) throw new Aborted();
    };

    const attachMode = typeof cfg.cdp === "string" && cfg.cdp.trim() !== "";
    const endpoint = attachMode ? endpointFrom(cfg.cdp, DEFAULT_PORT) : `127.0.0.1:${cfg.port ?? DEFAULT_PORT}`;
    const bin = cfg.bin ?? defaultKiroBin(this.#platform);
    const userDataDir = cfg.userDataDir ?? path.join(this.#homeDir, ".local", "state", "ach-kiro-ide", "profile");
    // `ach run` leaves spec.cwd unset and runs in process.cwd() (same fallback
    // as src/adapters/custom.ts). Without it the window is never pointed at the
    // workspace and any open folder is accepted.
    const cwd = typeof spec.cwd === "string" && spec.cwd !== "" ? spec.cwd : process.cwd();

    let launchError: Error | null = null;
    const spawnChild = (args: string[]): SpawnedChild => {
      const child = this.#spawn(bin, args, { detached: true, stdio: "ignore" });
      child.on?.("error", (e: Error) => {
        launchError = e;
      });
      child.unref?.();
      return child;
    };

    const deadline = this.#now() + this.#readyTimeoutMs;
    const timeLeft = () => deadline - this.#now();

    // Per-endpoint lock: two runs driving one IDE would fight over its single chat input.
    const lockPath = path.join(this.#lockDir, `ach-kiro-ide-${endpoint.replace(/[^A-Za-z0-9._-]/g, "_")}.lock`);
    let lockHeld = false;
    const acquireLock = (): void => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
          lockHeld = true;
          return;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") return; // unwritable lock dir: do not block the run
          let pid = 0;
          try {
            pid = Number(fs.readFileSync(lockPath, "utf8").trim());
          } catch {
            /* raced away */
          }
          let alive = false;
          if (pid > 0) {
            try {
              process.kill(pid, 0);
              alive = true;
            } catch (k) {
              alive = (k as NodeJS.ErrnoException).code === "EPERM";
            }
          }
          if (alive) {
            throw new RunFailure(`another ach run (pid ${pid}) is already driving the Kiro IDE on ${endpoint}; wait for it to finish (lock ${lockPath})`);
          }
          try {
            fs.unlinkSync(lockPath);
          } catch {
            /* raced away */
          }
        }
      }
    };
    const releaseLock = (): void => {
      if (!lockHeld) return;
      lockHeld = false;
      try {
        fs.unlinkSync(lockPath);
      } catch {
        /* already gone */
      }
    };
    // Chat targets that existed before a folder switch; their webview is torn down by the switch.
    const staleChatIds = new Set<string>();

    const run = async (): Promise<void> => {
      emit({ type: "session_start", agent: "kiro-ide" });
      acquireLock();

      // ---- 1/2. endpoint + launch
      // Issue #161: whatever answers on the port must be Kiro IDE before anything is spawned,
      // connected to or typed into (an everyday browser often holds 9222). Attach mode with
      // an endpoint that does not answer yet keeps polling in the ready loop below.
      let preexisting = false;
      // "kiro" = verified; "refused" = nothing listening yet; "unverified" = something answers
      // but /json/version timed out or errored, so it cannot be told apart from a browser.
      const probeEndpoint = async (timeoutMs: number): Promise<"kiro" | "refused" | "unverified"> => {
        try {
          const verdict = await checkKiroIdeEndpoint(endpoint, { timeoutMs });
          if (verdict.kind === "other") {
            throw new RunFailure(`${kiroIdeWrongEndpointMessage(endpoint, verdict.product)} (${KIRO_IDE_WRONG_ENDPOINT_HINT})`);
          }
          return "kiro";
        } catch (e) {
          if (e instanceof RunFailure) throw e;
          return isNothingListening(e) ? "refused" : "unverified";
        }
      };
      let endpointState = await probeEndpoint(1500);
      if (!attachMode && endpointState === "unverified") {
        // Launch mode must not spawn against an unidentified listener: one patient retry, then refuse.
        endpointState = await probeEndpoint(5000);
        if (endpointState === "unverified") {
          throw new RunFailure(`port ${endpoint.split(":").pop()} has a listener that does not identify itself, so it cannot be confirmed as Kiro IDE (${KIRO_IDE_WRONG_ENDPOINT_HINT})`);
        }
      }
      const endpointKnown = endpointState === "kiro";
      if (!attachMode) {
        preexisting = endpointKnown === true;
        checkAbort();
        const wsArgs = cwd ? [cwd] : [];
        if (preexisting) {
          // An IDE already owns the profile: point its window at the workspace. If that
          // is a DIFFERENT folder than the open one, the switch recreates the chat
          // webview, so every chat target seen now is stale (live: a run that attached
          // to the pre-switch iframe). Same folder keeps the target, so nothing is stale.
          try {
            const before = await listTargets(endpoint, { timeoutMs: 2000 });
            const pg = before.find((t) => t.type === "page" && t.url.includes(KIRO_IDE_SELECTORS.workbenchUrl));
            if (!pg || !workspaceTitleMatches(pg.title ?? "", cwd)) {
              for (const t of before) if (t.url.includes(KIRO_IDE_SELECTORS.chatTargetUrl)) staleChatIds.add(t.id);
            }
            dbg(`pre-spawn page title=${JSON.stringify(pg?.title)} stale chat ids=[${[...staleChatIds].map((x) => x.slice(0, 8))}]`);
          } catch {
            /* IDE not listing yet */
          }
          spawnChild([`--user-data-dir=${userDataDir}`, "--reuse-window", ...wsArgs]);
        } else {
          freshChild = spawnChild([`--remote-debugging-port=${cfg.port ?? DEFAULT_PORT}`, `--user-data-dir=${userDataDir}`, ...wsArgs]);
          freshChild.on?.("exit", () => {
            freshExited = true;
          });
        }
      }

      // ---- 3. ready: chat target + matching workspace, first-run screens, sign-in
      let recovered = false;
      const readyStart = this.#now();
      let workbench: CdpSession | null = null;
      let workbenchId = "";
      let chatTarget: CdpTarget | null = null;
      let skipAttempts = 0;
      let readyTitle = "";
      for (;;) {
        checkAbort();
        if (launchError) throw new RunFailure(`could not start Kiro IDE '${bin}': ${(launchError as Error).message}`);
        if (timeLeft() <= 0) {
          throw new RunFailure(
            `Kiro IDE not ready after ${this.#readyTimeoutMs}ms on ${endpoint} (${chatTarget ? "chat ready" : "no chat webview target"}; workspace ${cwd ?? "(any)"}). ` +
              (attachMode ? "Is the IDE running with --remote-debugging-port?" : `Profile ${userDataDir}.`),
          );
        }
        // Never connect to or evaluate in a target until the endpoint is verified as Kiro (#161).
        if (endpointState !== "kiro") {
          endpointState = await probeEndpoint(1500);
          if (endpointState !== "kiro") {
            await sleep(Math.min(500, Math.max(50, this.#pollMs)));
            continue;
          }
        }
        let targets: CdpTarget[] = [];
        try {
          targets = await listTargets(endpoint, { timeoutMs: 2000 });
        } catch {
          targets = [];
        }
        const page = targets.find((t) => t.type === "page" && t.url.includes(KIRO_IDE_SELECTORS.workbenchUrl));
        const chat = targets.find((t) => t.url.includes(KIRO_IDE_SELECTORS.chatTargetUrl) && !staleChatIds.has(t.id));
        if (page) {
          if (!workbench || workbenchId !== page.id) {
            workbench?.close();
            try {
              workbench = await CdpSession.connect(page, { timeoutMs: 3000 });
              sessions.push(workbench);
              await workbench.enableRuntime();
              workbenchId = page.id;
            } catch {
              workbench = null;
            }
          }
          if (workbench) {
            try {
              const texts = await workbench.evaluateEach<string>(DEEP_TEXT_JS);
              const deep = texts.map((t) => t.value ?? "").join(" | ");
              if (deep.includes("Sign in") && deep.includes("By signing in")) {
                throw new RunFailure(`Kiro IDE is not signed in for profile ${userDataDir}; launch it once and sign in`);
              }
              if (deep.includes("Skip All") && skipAttempts < 5) {
                skipAttempts++;
                // Only the Electron Isolated Context finds the button; evaluateEach tries every context.
                await workbench.evaluateEach<string>(clickByTextJs("Skip All"));
                progress("kiro-ide: dismissed first-run onboarding (Skip All)");
              }
            } catch (e) {
              if (e instanceof RunFailure) throw e;
              workbench = null; // reconnect next round
            }
          }
        }
        const wsOk = attachMode || !page || workspaceTitleMatches(page.title ?? "", cwd);
        if (page && chat && wsOk) {
          chatTarget = chat;
          readyTitle = page.title ?? "";
          break;
        }
        chatTarget = null;
        // Window-closed / wrong-folder recovery: one re-invocation of the reuse form.
        if (!attachMode && !recovered && this.#now() - readyStart >= this.#recoverMs && (page || preexisting)) {
          recovered = true;
          spawnChild([`--user-data-dir=${userDataDir}`, "--reuse-window", ...(cwd ? [cwd] : [])]);
        }
        await sleep(Math.min(500, Math.max(50, this.#pollMs)));
      }

      // ---- chat session: connect, then require a STABLE chat before touching it.
      // Stable = two consecutive polls with the same target id, the same execution
      // context ids and unchanged pane text (a folder switch tears the webview down
      // and rebuilds it; acting mid-rebuild lost the prompt live).
      const findCtxOn = async (sess: CdpSession): Promise<number | undefined> => {
        for (const r of await sess.evaluateEach<boolean>(HAS_INPUT_JS)) if (r.value === true) return r.contextId;
        return undefined;
      };
      let cur: { id: string; session: CdpSession } | null = null;
      let ctx: number | undefined;
      let prevSig = "";
      let stable = 0;
      // History view (every session tab closed): needs two consecutive polls before acting, and
      // New session is clicked at most once per run.
      let historyPolls = 0;
      let historyClicked = false;
      const settleStart = this.#now();
      for (;;) {
        checkAbort();
        if (timeLeft() <= 0) throw new RunFailure(`Kiro IDE chat did not settle (stable target, contexts and pane) within ${this.#readyTimeoutMs}ms`);
        let targets: CdpTarget[] = [];
        try {
          targets = await listTargets(endpoint, { timeoutMs: 2000 });
        } catch {
          /* retry */
        }
        const pick = targets.find((t) => t.url.includes(KIRO_IDE_SELECTORS.chatTargetUrl) && !staleChatIds.has(t.id));
        if (!pick) {
          stable = 0;
          await sleep(Math.min(300, this.#pollMs));
          continue;
        }
        if (!cur || cur.id !== pick.id) {
          cur?.session.close();
          cur = null;
          try {
            const sess = await CdpSession.connect(pick, { timeoutMs: 5000 });
            sessions.push(sess);
            await sess.enableRuntime();
            cur = { id: pick.id, session: sess };
          } catch {
            stable = 0;
            await sleep(Math.min(300, this.#pollMs));
            continue;
          }
          stable = 0;
          prevSig = "";
          historyPolls = 0;
        }
        try {
          ctx = await findCtxOn(cur.session);
          if (ctx === undefined) {
            stable = 0;
            const inHistory = (await cur.session.evaluateEach<boolean>(HISTORY_VIEW_JS)).some((r) => r.value === true);
            historyPolls = inHistory ? historyPolls + 1 : 0;
            if (historyPolls >= 2) {
              if (cfg.newSession === false) {
                throw new RunFailure(
                  "the Kiro IDE chat has no open session (Session History is showing) and new sessions are disabled; open a session in the chat, or allow ach to open a new one",
                );
              }
              if (!historyClicked) {
                historyClicked = true;
                historyPolls = 0;
                const clicks = await cur.session.evaluateEach<string>(NEW_SESSION_JS);
                dbg(`history-view new-session=${clicks.map((c) => c.value).join(",")}`);
                progress("kiro-ide: the chat shows Session History with no open session; opened a new session");
              }
            }
          } else {
            historyPolls = 0;
            const pane = (await cur.session.evaluate<string>(PANE_TEXT_JS, ctx)) ?? "";
            const sig = JSON.stringify([cur.id, cur.session.contexts().map((c) => c.id).sort((x, y) => x - y), pane]);
            stable = sig === prevSig ? stable + 1 : 1;
            prevSig = sig;
            // A rebuilt webview renders its input before the Autopilot switch (live: "unknown"
            // right after a folder switch); give the switch up to 10 s to appear.
            if ((await cur.session.evaluate<string>(AUTOPILOT_STATE_JS, ctx)) === "unknown" && this.#now() - settleStart < 10_000) stable = 0;
          }
        } catch (e) {
          if (e instanceof RunFailure) throw e;
          stable = 0;
        }
        if (stable >= 2) break;
        await sleep(Math.min(300, this.#pollMs));
      }
      const chat = cur!.session;
      const findCtx = () => findCtxOn(chat);
      dbg(`ready chat target=${cur!.id.slice(0, 8)} page title=${JSON.stringify(readyTitle)} ctx=${ctx}`);

      // ---- 4. Autopilot (a supervised tool call would block until the wall timeout)
      const mode = await chat.evaluate<string>(AUTOPILOT_STATE_JS, ctx);
      const permissionMode = await chat.evaluate<string | null>(READ_PERMISSION_MODE_JS, ctx).catch(() => null);
      dbg(`autopilot=${mode}${permissionMode ? ` permissionMode=${JSON.stringify(permissionMode)}` : ""}`);
      if (mode === "off") {
        throw new RunFailure(
          `Kiro IDE chat is not in Autopilot mode${permissionMode ? ` (permission mode "${permissionMode}")` : ""}: supervised tool calls would block waiting for approval; turn Autopilot on, or pick "Accept file changes" or "Approve for me" as the chat's permission mode, and retry`,
        );
      }
      if (mode === "on" && permissionMode && /^accept file changes$/i.test(permissionMode)) {
        progress(
          'kiro-ide: permission mode "Accept file changes" asks before it runs commands; a command in this run can wait on a person until the timeout',
        );
      }
      if (mode !== "on") {
        progress("kiro-ide: could not read the Autopilot switch or the permission mode (selectors drifted?); proceeding");
      }

      // ---- 5. new session
      const paneNow = (await chat.evaluate<string>(PANE_TEXT_JS, ctx).catch(() => "")) ?? "";
      // A pane that is already an empty chat IS a fresh session; clicking New session on
      // top of a just-rebuilt webview raced its own session restore live (the prompt ran
      // in one tab while a later "New Session" tab took the pane).
      const alreadyFresh = countElapsed(paneNow) === 0 && paneNow.includes("Let's build") && !paneNow.includes("Restore");
      if (cfg.newSession !== false && alreadyFresh) {
        dbg("new-session=skipped (pane is already an empty chat)");
      } else if (cfg.newSession !== false) {
        const r = await chat.evaluate<string>(NEW_SESSION_JS, ctx);
        dbg(`new-session=${r}`);
        if (r !== "clicked") {
          progress("kiro-ide: 'New session' button not found; continuing in the current chat");
        } else {
          const t0 = this.#now();
          for (;;) {
            checkAbort();
            ctx = (await findCtx()) ?? ctx;
            const txt = (await chat.evaluate<string>(PANE_TEXT_JS, ctx)) ?? "";
            if (countElapsed(txt) === 0 || this.#now() - t0 > 4000) break;
            await sleep(200);
          }
        }
      }

      // ---- 5b. model (issue #160): read the picker, or select --model and read it back.
      // After the chat is stable and before any prompt text is typed.
      checkAbort();
      const wantModel = typeof spec.model === "string" && spec.model.trim() !== "" ? spec.model.trim() : undefined;
      let ranModel = KIRO_IDE_MODEL_LABEL;
      {
        const modelPoll = Math.max(20, Math.min(150, this.#pollMs));
        const readPicker = async (): Promise<KiroIdePickerState | null> => {
          ctx = (await findCtx().catch(() => undefined)) ?? ctx;
          const v = await chat.evaluate<KiroIdePickerState | null>(READ_MODEL_JS, ctx).catch(() => null);
          return v && typeof v === "object" ? v : null;
        };
        const closePicker = async (): Promise<void> => {
          await chat.evaluate<string>(CLOSE_MODEL_PICKER_JS, ctx).catch(() => undefined);
        };
        // A rebuilt webview can render the chat input before the model picker (the same lag the
        // Autopilot switch has above), so give the first read a bounded settle window.
        let picker = await readPicker();
        const tFirst = this.#now();
        while (!(picker?.trigger && picker.label)) {
          if (this.#now() - tFirst >= this.#modelSettleMs) break;
          await sleep(modelPoll);
          checkAbort();
          picker = await readPicker();
        }
        const label = picker?.label ?? null;
        if (!picker?.trigger || label === null || label === "") {
          if (wantModel !== undefined) {
            throw new RunFailure(
              `could not select model '${wantModel}': the Kiro IDE chat's model picker was not found (the selectors may no longer match this Kiro IDE version); the prompt was not sent`,
            );
          }
          progress(`kiro-ide: could not read the chat's model picker; recording the model as '${KIRO_IDE_MODEL_LABEL}'`);
        } else if (wantModel === undefined) {
          ranModel = label;
          dbg(`model picker shows ${JSON.stringify(label)}`);
        } else if (normalizeModelName(label) === normalizeModelName(wantModel)) {
          ranModel = label;
          dbg(`model already selected: ${JSON.stringify(label)}`);
        } else {
          try {
            const opened = await chat.evaluate<string>(OPEN_MODEL_PICKER_JS, ctx);
            if (opened !== "ok") throw new RunFailure(`could not open the Kiro IDE model picker to select '${wantModel}'; the prompt was not sent`);
            let options: KiroIdeModelOption[] = [];
            const t0 = this.#now();
            for (;;) {
              checkAbort();
              const listed = await chat.evaluate<KiroIdeModelOption[] | null>(LIST_MODEL_OPTIONS_JS, ctx);
              if (Array.isArray(listed) && listed.length > 0) {
                options = listed;
                break;
              }
              if (this.#now() - t0 > this.#modelSettleMs) break;
              await sleep(modelPoll);
            }
            if (options.length === 0) {
              throw new RunFailure(`the Kiro IDE model picker listed no models, so '${wantModel}' could not be selected; the prompt was not sent`);
            }
            const pick = pickModelOption(options, wantModel);
            const names = options.map((o) => (o.disabled ? `${o.name} (unavailable)` : o.name)).join(", ");
            if (pick.kind === "none") {
              throw new InvalidRequest(`model '${wantModel}' is not in the Kiro IDE model picker; available models: ${names}; the prompt was not sent`);
            }
            if (pick.kind === "disabled") {
              throw new InvalidRequest(`model '${wantModel}' is listed in the Kiro IDE model picker but not selectable (${pick.name} is disabled); available models: ${names}; the prompt was not sent`);
            }
            const clicked = await chat.evaluate<string>(clickModelOptionJs(pick.index), ctx);
            if (clicked !== "clicked") throw new RunFailure(`could not click '${pick.name}' in the Kiro IDE model picker; the prompt was not sent`);
            const t1 = this.#now();
            let now: string | null = null;
            for (;;) {
              checkAbort();
              now = (await readPicker())?.label ?? null;
              if (now !== null && normalizeModelName(now) === normalizeModelName(pick.name)) break;
              if (this.#now() - t1 > this.#modelSettleMs) {
                throw new RunFailure(
                  `selected '${pick.name}' in the Kiro IDE model picker but it still shows '${now ?? "(no label)"}'; the prompt was not sent`,
                );
              }
              await sleep(modelPoll);
            }
            await closePicker();
            ranModel = now!;
            progress(`kiro-ide: selected model '${now}' (was '${label}'); the selection persists in the IDE and is not restored`);
          } catch (e) {
            await closePicker();
            throw e;
          }
        }
      }

      // ---- 6. send
      checkAbort();
      // Pane-local, FULL-prompt proof (first 200 normalized chars). A session tab shows a
      // truncated copy of the prompt, so a short probe or whole-body text is satisfied by
      // the tab label while the pane is idle (live bug).
      const probe = echoProbe(spec.prompt);
      // The prompt can end up running in a session tab that is NOT the one the pane shows
      // (a late "New Session" took the pane, live). Scan tabs newest-first, select each,
      // and stop at the first whose pane echoes the full prompt (ours is the newest tab
      // containing it; older tabs with the same prompt come from earlier runs).
      const recoverPromptTab = async (): Promise<boolean> => {
        const n = Number((await chat.evaluate<number>(TAB_COUNT_JS, ctx).catch(() => 0)) ?? 0);
        for (let i = n - 1; i >= 0; i--) {
          const r = await chat.evaluate<string>(clickTabIndexJs(i), ctx).catch(() => "none");
          if (r !== "clicked") continue;
          // A re-selected session can take well over 250ms to render its conversation:
          // live (Kiro IDE 1.4.86, workspace with a SessionStart and a UserPromptSubmit hook)
          // the pane kept showing the empty "Let's build" view after the click, so a single
          // read missed the echo and every run failed as "not submitted". Poll briefly.
          const until = this.#now() + TAB_RENDER_WAIT_MS;
          for (;;) {
            await sleep(250);
            const pane = (await chat.evaluate<string>(PANE_TEXT_JS, ctx).catch(() => "")) ?? "";
            if (countOccurrences(echoKey(pane), probe) > 0) {
              dbg(`recovered prompt tab index=${i} of ${n}`);
              return true;
            }
            if (this.#now() >= until) break;
          }
        }
        return false;
      };
      const preText = (await chat.evaluate<string>(PANE_TEXT_JS, ctx)) ?? "";
      const echoesBefore = countOccurrences(echoKey(preText), probe);
      const focused = await chat.evaluate<boolean>(FOCUS_INPUT_JS, ctx);
      if (!focused) throw new RunFailure("could not focus the Kiro IDE chat input");
      await chat.insertText(spec.prompt);
      await chat.pressEnter();

      // Prove the prompt was submitted: the input is empty AND the pane shows one
      // more echo of the prompt than before. An empty input alone proves nothing:
      // live, right after a folder switch, the webview swallowed the prompt and
      // left an empty input, and the wait loop below polled an idle chat forever.
      // Kiro reports a refused prompt (usage limit, auth) as an "Error sending prompt"
      // notification in the workbench, not in the chat pane; check both, at most once a second.
      let lastRefusalCheck = 0;
      const refusal = async (paneText: string): Promise<string | null> => {
        const inPane = promptErrorFrom(paneText);
        if (inPane) return inPane;
        if (!workbench || this.#now() - lastRefusalCheck < 1000) return null;
        lastRefusalCheck = this.#now();
        const texts = await workbench.evaluateEach<string>(DEEP_TEXT_JS).catch(() => []);
        return promptErrorFrom(texts.map((t) => t.value ?? "").join(" | "));
      };
      const submitStart = this.#now();
      let resent = false;
      let lastRecover = 0;
      for (;;) {
        await sleep(Math.min(250, this.#pollMs));
        checkAbort();
        const input = ((await chat.evaluate<string | null>(INPUT_TEXT_JS, ctx).catch(() => null)) ?? "").trim();
        const body = (await chat.evaluate<string>(PANE_TEXT_JS, ctx).catch(() => "")) ?? "";
        const echoes = countOccurrences(echoKey(body), probe);
        const refused = await refusal(body);
        if (refused) throw new RunFailure(`Kiro IDE refused the prompt: ${refused}`);
        if (input === "" && echoes > echoesBefore) {
          dbg(`submit-pass input=${JSON.stringify(input)} echoes=${echoes} (before ${echoesBefore}) pane=${JSON.stringify(body.slice(0, 200))}`);
          break;
        }
        if (!resent && echoKey(input).startsWith(probe.slice(0, 40)) && this.#now() - submitStart > 2000) {
          // Text is in the box but Enter did not take: press it once more.
          resent = true;
          await chat.evaluate<boolean>(FOCUS_INPUT_JS, ctx);
          await chat.pressEnter();
          continue;
        }
        if (input === "" && this.#now() - submitStart > 2500 && this.#now() - lastRecover > 2500) {
          lastRecover = this.#now();
          dbg(`submit stalled; pane=${JSON.stringify(body.slice(0, 160))}; scanning session tabs`);
          if (await recoverPromptTab()) {
            progress("kiro-ide: the prompt ran in another session tab; re-selected it");
            continue;
          }
        }
        if (this.#now() - submitStart > this.#submitTimeoutMs) {
          throw new RunFailure(
            `the prompt was not submitted to the Kiro IDE chat within ${this.#submitTimeoutMs}ms (input still holds ${JSON.stringify(input.slice(0, 60))})`,
          );
        }
      }

      // ---- 7. wait for an "Elapsed time:" AFTER the last full-prompt echo in the pane
      let fails = 0;
      let finalText = "";
      let polls = 0;
      let lastTabClick = 0;
      // A pending tool-approval prompt (ach never clicks it): the command and when it was first seen.
      let approvalCmd: string | undefined;
      let approvalSince = 0;
      const turnStart = this.#now();
      for (;;) {
        await sleep(this.#pollMs);
        checkAbort();
        if (this.#now() - turnStart > this.#turnTimeoutMs) {
          throw new RunFailure(`Kiro IDE turn did not finish (no new "Elapsed time:") within ${this.#turnTimeoutMs}ms`);
        }
        try {
          const txt = (await chat.evaluate<string>(PANE_TEXT_JS, ctx)) ?? "";
          fails = 0;
          polls++;
          const refused = await refusal(txt);
          if (refused) throw new RunFailure(`Kiro IDE refused the prompt: ${refused}`);
          const idx = lastEchoEnd(txt, probe);
          if (debug && polls % 5 === 0) {
            const ids = (await listTargets(endpoint, { timeoutMs: 2000 }).catch(() => [] as CdpTarget[]))
              .filter((t) => t.url.includes(KIRO_IDE_SELECTORS.chatTargetUrl))
              .map((t) => t.id.slice(0, 8));
            dbg(`poll ${polls} elapsed=${countElapsed(txt)} echoIdx=${idx} chat ids in /json/list=[${ids}] (using ${cur!.id.slice(0, 8)})`);
          }
          if (idx < 0) {
            // The pane lost our prompt (the webview showed another session): re-select
            // the session tab labelled with the prompt's first characters.
            if (this.#now() - lastTabClick > 2000) {
              lastTabClick = this.#now();
              progress(
                (await recoverPromptTab())
                  ? "kiro-ide: chat pane lost the prompt echo; re-selected the session tab that holds it"
                  : "kiro-ide: chat pane lost the prompt echo and no session tab holds it",
              );
            }
          } else if (countElapsed(txt.slice(idx)) > 0) {
            finalText = txt;
            break;
          } else {
            // Only text AFTER the prompt echo counts, so a prompt that quotes the phrase cannot trip it.
            const pending = /Your approval is required to continue: (.+)\n(?:[^\n]*\n){0,3}?Allow\b/.exec(txt.slice(idx))?.[1]?.trim();
            if (pending === undefined) {
              approvalCmd = undefined;
            } else if (pending !== approvalCmd) {
              approvalCmd = pending;
              approvalSince = this.#now();
              progress(
                `kiro-ide: Kiro is waiting for approval to run \`${pending}\`; the run fails in ${Math.round(this.#approvalTimeoutMs / 1000)}s unless it is approved in the IDE`,
              );
            } else if (this.#now() - approvalSince >= this.#approvalTimeoutMs) {
              // Not an outage: the agent is up and asking. InvalidRequest keeps the exit `error`.
              throw new InvalidRequest(
                `Kiro IDE is waiting for approval to run \`${pending}\` (not approved within ${this.#approvalTimeoutMs}ms); approve it in the IDE, or trust the command in Kiro so it does not ask`,
              );
            }
          }
          if (idx < 0) approvalCmd = undefined;
        } catch (e) {
          if (e instanceof RunFailure) throw e;
          if (++fails >= 5) throw new RunFailure(`lost the Kiro IDE chat while waiting: ${e instanceof Error ? e.message : String(e)}`);
          ctx = (await findCtx().catch(() => undefined)) ?? ctx;
        }
      }

      // ---- 8/9. parse + events
      dbg(`final pane=${JSON.stringify(finalText)}`);
      const turn = parseKiroIdeTurn(finalText, spec.prompt);
      if (!turn.complete) progress("kiro-ide: final chat text lacked credits/elapsed lines");
      emit({ type: "message", source: "assistant", content: turn.reply });
      for (const h of turn.hooks) emit({ type: "tool_call", functionName: `hook:${h}`, title: `Run Command Hook ${h}` });
      for (const t of turn.toolCalls) {
        emit({ type: "tool_call", functionName: t.name, arguments: t.args.join("\n"), title: [t.name, ...t.args].join(" ") });
      }
      const credits = turn.credits ?? 0;
      emit({
        type: "usage",
        usage: {
          model: ranModel,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          extra: {
            credits,
            creditsCumulative: credits,
            source: "native",
            tokensAvailable: false,
            ...(turn.elapsedSeconds !== null ? { turnDurationMs: turn.elapsedSeconds * 1000 } : {}),
          },
        },
      });
      emit({ type: "step", payload: { countsAsTurn: true } });
    };

    const done: Promise<AdapterExit> = run()
      .then<AdapterExit>(() => "success")
      .catch<AdapterExit>((e) => {
        if (e instanceof Aborted || aborted) return "aborted";
        emit({
          type: "error",
          message: e instanceof Error ? e.message : String(e),
          ...(e instanceof InvalidRequest ? { payload: { kind: "invalid_request" } } : {}),
        });
        return "error";
      })
      .then((exit) => {
        emit({ type: "session_end" });
        for (const s of sessions) s.close();
        releaseLock();
        queue.close();
        return exit;
      });

    return {
      sessionId,
      attach: () => queue.iterate(),
      abort(): void {
        if (aborted) return;
        aborted = true;
        wake?.();
        // Only a child THIS run started fresh may be killed; a hand-off child
        // already exited and the pre-existing IDE is never touched. A normal
        // (non-aborted) run leaves the IDE running.
        if (freshChild && !freshExited) {
          try {
            freshChild.kill();
          } catch {
            /* already gone */
          }
        }
      },
      wait: () => done,
    };
  }
}

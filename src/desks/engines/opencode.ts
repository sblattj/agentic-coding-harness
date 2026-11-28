// OpenCodeEngine (#204). Owner: opencode engine seat. Implements the Engine contract in ../types.ts.
//
// One `opencode serve` per desk/lane (guide section 2), started detached in its own process
// group from spec.cwd with a per-desk OPENCODE_CONFIG_CONTENT that force-disables every MCP the
// user's opencode configs define except spec.mcps, and adds the `desks` MCP (`ach mcp`).
// Two opencode API generations (#217), picked from `opencode --version` before the serve starts:
//   v1 (opencode 1.x, verified on 1.19.0): turns via POST /session/<sid>/prompt_async, silent context via
//      noReply messages, events from GET /event, reconciled against GET /session/<sid>/message.
//   v2 (opencode 2.x, verified on 2.2.5 and 2.3.2): JSON API under /api/*, HTTP Basic auth (user "opencode",
//      password from OPENCODE_PASSWORD, set per serve by this engine); every other path serves the web UI.
//      Turns via POST /api/session/<sid>/prompt, silent context via /synthetic {resume:false}, busy/idle from
//      session.execution.* on GET /api/event and GET /api/session/active.
// Every JSON call fails closed: an HTML or non-JSON body is an "unsupported opencode API" error, never data.
import { execFile, spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, appendFileSync, closeSync, constants as fsConstants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { roleNeedsRefresh, roleRefreshNote, writeRoleSent } from "../role-sent.ts";
import { deskPaths } from "../roster.ts";
import { desksMcpDef } from "../self.ts";
import type { Engine, EngineEvent, GoalStatus, HostSpec, McpServerDef } from "../types.ts";
import { ENGINE_PORT_OFFSET } from "../types.ts";
import { inputRecipient } from "../boundaries.ts";
import { readOpencodeGoal, setOpencodeGoal } from "./opencode-goals.ts";
import { homeDir } from "../../core/home.ts";

/** What start() needs from a spawned `opencode serve`. The default wraps node:child_process. */
export interface ServeProcess {
  pid: number;
  /** Signal the whole process group (serve + its MCP children). */
  kill(signal: NodeJS.Signals): void;
  /** Resolves with the exit code (or signal name) once the process is gone. */
  exited: Promise<number | string | null>;
}

export type SpawnServe = (o: { bin: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; logFile: string }) => ServeProcess;

export interface OpenCodeGoalsBridge {
  setOpencodeGoal: typeof setOpencodeGoal;
  readOpencodeGoal: typeof readOpencodeGoal;
}

export interface OpenCodeEngineOptions {
  /** Base env for config lookup, desksMcpDef and the serve child. Default process.env. */
  env?: NodeJS.ProcessEnv;
  /** opencode binary. Default $ACH_OPENCODE_BIN, else "opencode". */
  bin?: string;
  spawn?: SpawnServe;
  goals?: OpenCodeGoalsBridge;
  /** Ready wait for `GET /session` 200. Default 30 s. */
  readyTimeoutMs?: number;
  /** Base delay before re-booting a serve that died on "database is locked". Default 400 ms. */
  lockRetryDelayMs?: number;
  /** TERM -> KILL grace in stop(). Default 5 s. */
  stopGraceMs?: number;
  /** Goal confirmation timeout handed to setOpencodeGoal. Default 40 s. */
  goalTimeoutMs?: number;
  /** How long after send() an idle signal counts as the previous turn's (opencode not busy yet). Default 15 s. */
  sendGraceMs?: number;
  /** The opencode version, skipping the `--version` probe (tests). */
  version?: string;
  /** Version probe. Default runs `<bin> --version`. */
  probeVersion?: (bin: string, env: NodeJS.ProcessEnv) => Promise<string>;
  /** v2: how long the MCP list may take to show the desks MCP settled. Default 30 s. */
  mcpSettleMs?: number;
}

/** The opencode HTTP API generation an opencode version speaks. */
export type OpencodeApi = "v1" | "v2";

/** Tested opencode releases (docs/DESKS.md). Other 1.x / 2.x releases run but are untested. */
export const OPENCODE_TESTED = { v1: "1.19.0", v2: "2.2.5 - 2.3.2" } as const;

/** "opencode v2.2.5" | "1.19.0" -> {version:"2.2.5", api:"v2"}. Throws on output without a version or an unsupported major. */
export function opencodeApiFor(versionOutput: string): { version: string; api: OpencodeApi } {
  const m = /(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?/.exec(versionOutput);
  if (!m) throw new Error(`desks: cannot read the opencode version from ${JSON.stringify(versionOutput.trim().slice(0, 200))}; unsupported opencode`);
  const version = m[0];
  const major = Number(m[1]);
  if (major === 1) return { version, api: "v1" };
  if (major === 2) return { version, api: "v2" };
  throw new Error(`desks: opencode ${version} is not supported (ach drives opencode 1.x, tested ${OPENCODE_TESTED.v1}, and 2.x, tested ${OPENCODE_TESTED.v2})`);
}

/** `<bin> --version`, bounded to 15 s. */
export function probeOpencodeVersion(bin: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return new Promise((res, rej) => {
    execFile(bin, ["--version"], { env, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return rej(new Error(`desks: \`${bin} --version\` failed: ${err.message}${stderr ? `: ${String(stderr).slice(0, 300)}` : ""}`));
      res(String(stdout));
    });
  });
}

/** Keys under `mcp` that are config, not server names (opencode config schema). */
/** Re-boots after an opencode serve dies on its shared SQLite lock (see OpenCodeEngine.boot). */
const LOCK_RETRIES = 4;
const MCP_RESERVED = new Set(["timeout", "servers"]);

/** Remove // and /* *\/ comments and trailing commas outside strings (opencode configs are JSONC). */
export function parseJsonc(src: string): unknown {
  let out = "";
  let i = 0;
  let inStr = false;
  while (i < src.length) {
    const c = src[i]!;
    if (inStr) {
      out += c;
      if (c === "\\") {
        out += src[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (c === "}" || c === "]") {
      // A trailing comma: the last non-space character written outside a string. Strings end in '"', so a comma
      // inside one is never the last thing before a closing bracket here.
      const body = out.trimEnd();
      if (body.endsWith(",")) out = body.slice(0, -1) + out.slice(body.length);
    }
    out += c;
    i++;
  }
  return JSON.parse(out);
}

/** opencode 2's managed (system) config directory: core/src/config/discovery.ts (systemDirectory) at v2.2.5. */
export function opencodeSystemConfigDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "darwin") return "/Library/Application Support/opencode";
  if (platform === "win32") return join(env.ProgramData || "C:\\ProgramData", "opencode");
  return "/etc/opencode";
}

/**
 * Every opencode config file that may define MCPs for a serve started in `cwd`: global, $OPENCODE_CONFIG, project (cwd up to /).
 * api "v2" adds $OPENCODE_CONFIG_DIR (which replaces the XDG dir in opencode 2) and the managed system directory.
 */
export function opencodeConfigFiles(cwd: string, env: NodeJS.ProcessEnv = process.env, api: OpencodeApi = "v1"): string[] {
  const home = env.HOME && env.HOME !== "" ? env.HOME : homeDir();
  const cfgHome = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME !== "" ? env.XDG_CONFIG_HOME : join(home, ".config");
  const files = ["config.json", "opencode.json", "opencode.jsonc"].map((f) => join(cfgHome, "opencode", f));
  if (api === "v2") {
    if (env.OPENCODE_CONFIG_DIR && env.OPENCODE_CONFIG_DIR !== "") files.push(...["opencode.json", "opencode.jsonc"].map((f) => join(resolve(env.OPENCODE_CONFIG_DIR!), f)));
    files.push(...["opencode.json", "opencode.jsonc"].map((f) => join(opencodeSystemConfigDir(process.platform, env), f)));
  }
  if (env.OPENCODE_CONFIG && env.OPENCODE_CONFIG !== "") files.push(resolve(env.OPENCODE_CONFIG));
  let dir = resolve(cwd);
  for (;;) {
    for (const f of ["opencode.json", "opencode.jsonc", join(".opencode", "opencode.json"), join(".opencode", "opencode.jsonc")]) {
      files.push(join(dir, f));
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return [...new Set(files)];
}

function mcpNamesOf(cfg: unknown): string[] {
  if (!cfg || typeof cfg !== "object") return [];
  const mcp = (cfg as { mcp?: unknown }).mcp;
  if (!mcp || typeof mcp !== "object") return [];
  const names = Object.keys(mcp).filter((k) => !MCP_RESERVED.has(k));
  const servers = (mcp as { servers?: unknown }).servers;
  if (servers && typeof servers === "object") names.push(...Object.keys(servers));
  return names;
}

/**
 * Where the user's opencode config defines its own `goal` command: `command.goal` in a config file or in an inherited
 * $OPENCODE_CONFIG_CONTENT, or a `goal.md` in a command directory. opencode 2 has no way to remove a command, and a
 * config command replaces the built-in opencode.goal one, so a lane goal sent as `/goal` would run that template instead.
 */
export function configuredGoalCommands(cwd: string, env: NodeJS.ProcessEnv = process.env, api: OpencodeApi = "v2"): string[] {
  const found: string[] = [];
  const hasGoal = (cfg: unknown) => {
    const cmd = cfg && typeof cfg === "object" ? (cfg as { command?: unknown }).command : undefined;
    return !!cmd && typeof cmd === "object" && Object.prototype.hasOwnProperty.call(cmd, "goal");
  };
  const files = opencodeConfigFiles(cwd, env, api);
  for (const f of files) {
    if (!existsSync(f)) continue;
    try {
      if (hasGoal(parseJsonc(readFileSync(f, "utf8")))) found.push(`${f} (command.goal)`);
    } catch {
      // unreadable configs fail the serve itself
    }
  }
  if (env.OPENCODE_CONFIG_CONTENT && env.OPENCODE_CONFIG_CONTENT !== "") {
    try {
      if (hasGoal(parseJsonc(env.OPENCODE_CONFIG_CONTENT))) found.push("$OPENCODE_CONFIG_CONTENT (command.goal)");
    } catch {
      // ditto
    }
  }
  // Command directories sit next to the config files: the global and system opencode dirs, $OPENCODE_CONFIG_DIR, and each .opencode.
  const cfgDir = env.OPENCODE_CONFIG_DIR && env.OPENCODE_CONFIG_DIR !== "" ? resolve(env.OPENCODE_CONFIG_DIR) : "";
  for (const dir of new Set(files.map((f) => dirname(f)))) {
    if (basename(dir) !== "opencode" && basename(dir) !== ".opencode" && dir !== cfgDir) continue;
    for (const sub of ["command", "commands"]) {
      const md = join(dir, sub, "goal.md");
      if (existsSync(md)) found.push(md);
    }
  }
  return [...new Set(found)];
}

/** Names of every MCP server the user's opencode configs define (union over opencodeConfigFiles). Unreadable files are skipped. */
export function configuredMcpNames(cwd: string, env: NodeJS.ProcessEnv = process.env, api: OpencodeApi = "v1"): string[] {
  const names = new Set<string>();
  for (const f of opencodeConfigFiles(cwd, env, api)) {
    if (!existsSync(f)) continue;
    try {
      for (const n of mcpNamesOf(parseJsonc(readFileSync(f, "utf8")))) names.add(n);
    } catch {
      // A config opencode itself cannot parse fails serve; the /mcp check after ready catches leaks.
    }
  }
  return [...names].sort();
}

/**
 * The per-desk OPENCODE_CONFIG_CONTENT object: every configured MCP not in spec.mcps -> {enabled:false};
 * spec.mcps names opencode knows -> {enabled:true}; unknown ones with a spec.mcpServers def -> local MCP;
 * plus `desks` (ach mcp with the desk identity in env). `extraDisabled` force-disables more names.
 */
export function buildOpencodeConfig(
  spec: Pick<HostSpec, "name" | "stack" | "stateDir" | "mcps" | "mcpServers" | "cwd">,
  o: { configured: string[]; env?: NodeJS.ProcessEnv; extraDisabled?: string[]; base?: Record<string, unknown>; api?: OpencodeApi } = { configured: [] },
): Record<string, unknown> {
  if (o.api === "v2") return buildOpencodeConfigV2(spec, o);
  const want = new Set(spec.mcps);
  const configured = new Set(o.configured);
  const mcp: Record<string, unknown> = {};
  const baseMcp = o.base?.mcp;
  if (baseMcp && typeof baseMcp === "object") Object.assign(mcp, baseMcp);
  for (const n of [...o.configured, ...(o.extraDisabled ?? [])]) {
    if (!want.has(n) && n !== "desks") mcp[n] = { enabled: false };
  }
  for (const n of spec.mcps) {
    if (n === "desks") continue;
    const def: McpServerDef | undefined = spec.mcpServers?.[n];
    if (configured.has(n) || !def) mcp[n] = { enabled: true };
    else mcp[n] = localMcp(def);
  }
  mcp.desks = localMcp(desksMcpDef({ name: spec.name, stack: spec.stack, stateDir: spec.stateDir }, o.env ?? process.env));
  return { ...(o.base ?? {}), mcp };
}

/**
 * The opencode 2 form. opencode 2 drops a legacy `mcp.<name>: {enabled:false}` entry that has no `type`
 * (core/src/config/normalize.ts, isEnabledOnlyMcp, v2.2.5) and merges MCP servers by name with the later
 * document replacing the whole entry (core/src/config/plugin/mcp.ts). So every MCP to switch off gets a
 * complete, disabled stand-in under `mcp.servers.<name>`; OPENCODE_CONFIG_CONTENT loads after the global
 * and project configs, so the stand-in wins. A wanted MCP that opencode already knows is left to the user's
 * own definition (an enabled-only override would be dropped the same way).
 */
function buildOpencodeConfigV2(
  spec: Pick<HostSpec, "name" | "stack" | "stateDir" | "mcps" | "mcpServers" | "cwd">,
  o: { configured: string[]; env?: NodeJS.ProcessEnv; extraDisabled?: string[]; base?: Record<string, unknown> },
): Record<string, unknown> {
  const want = new Set(spec.mcps);
  const configured = new Set(o.configured);
  const baseMcp = o.base?.mcp && typeof o.base.mcp === "object" && !Array.isArray(o.base.mcp) ? { ...(o.base.mcp as Record<string, unknown>) } : {};
  const baseServers = baseMcp.servers && typeof baseMcp.servers === "object" ? { ...(baseMcp.servers as Record<string, unknown>) } : {};
  const servers: Record<string, unknown> = { ...baseServers };
  for (const n of [...o.configured, ...(o.extraDisabled ?? [])]) {
    if (!want.has(n) && n !== "desks") servers[n] = { type: "local", command: ["false"], disabled: true };
  }
  for (const n of spec.mcps) {
    if (n === "desks") continue;
    const def: McpServerDef | undefined = spec.mcpServers?.[n];
    if (configured.has(n) || !def) continue;
    servers[n] = localMcpV2(def);
  }
  servers.desks = localMcpV2(desksMcpDef({ name: spec.name, stack: spec.stack, stateDir: spec.stateDir }, o.env ?? process.env));
  // A legacy top-level entry with the same name as a server set here would collide with it.
  for (const n of Object.keys(servers)) delete baseMcp[n];
  return { ...(o.base ?? {}), mcp: { ...baseMcp, servers } };
}

function localMcpV2(def: McpServerDef): Record<string, unknown> {
  const out: Record<string, unknown> = { type: "local", command: [def.command, ...(def.args ?? [])] };
  if (def.env && Object.keys(def.env).length > 0) out.environment = def.env;
  return out;
}

function localMcp(def: McpServerDef): Record<string, unknown> {
  const out: Record<string, unknown> = { type: "local", command: [def.command, ...(def.args ?? [])], enabled: true };
  if (def.env && Object.keys(def.env).length > 0) out.environment = def.env;
  return out;
}

/** "ferry/super-flash" -> {providerID:"ferry", modelID:"super-flash"} (split at the FIRST "/"). */
export function splitModel(model: string | undefined): { providerID: string; modelID: string } | undefined {
  if (!model) return undefined;
  const i = model.indexOf("/");
  if (i <= 0 || i === model.length - 1) throw new Error(`desks: opencode model must be "provider/model", got ${JSON.stringify(model)}`);
  return { providerID: model.slice(0, i), modelID: model.slice(i + 1) };
}

/** Role prompt: the roleFiles' contents joined, $DESK_NAME replaced by the desk name. */
export function rolePrompt(spec: Pick<HostSpec, "roleFiles" | "name">): string {
  return spec.roleFiles
    .map((f) => readFileSync(f, "utf8").trim())
    .filter((s) => s !== "")
    .join("\n\n")
    .replaceAll("$DESK_NAME", spec.name);
}

export function portIsOpen(port: number, host = "127.0.0.1", timeoutMs = 500): Promise<boolean> {
  return new Promise((res) => {
    // Default export on purpose: the --offline guard cannot see a named import under Bun (#273).
    const s = net.connect({ port, host });
    const done = (v: boolean) => {
      s.removeAllListeners();
      s.destroy();
      res(v);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The last `max` chars of `file`, reading only bytes from offset `from` on (a shorter file reads from 0). */
export function tailOf(file: string, max = 2000, from = 0): string {
  try {
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size;
      // `max` chars are at most 4*max bytes of UTF-8; read no more than that (plus slack for a split char).
      const start = Math.max(size >= from ? from : 0, size - (max * 4 + 4));
      const buf = Buffer.alloc(size - start);
      let got = 0;
      while (got < buf.length) {
        const n = readSync(fd, buf, got, buf.length - got, start + got);
        if (n === 0) break;
        got += n;
      }
      const s = buf.subarray(0, got).toString("utf8");
      return s.length > max ? s.slice(-max) : s;
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

const STOPPED_DURING_START = "desks: opencode engine stopped during start";

export const defaultSpawnServe: SpawnServe = ({ bin, args, cwd, env, logFile }) => {
  mkdirSync(dirname(logFile), { recursive: true });
  const fd = openSync(logFile, "a");
  let child;
  try {
    // detached = setsid: serve leads its own process group and outlives the caller's shell.
    child = nodeSpawn(bin, args, { cwd, env, detached: true, stdio: ["ignore", fd, fd] });
  } finally {
    closeSync(fd);
  }
  const exited = new Promise<number | string | null>((res) => {
    child.once("exit", (code, sig) => res(code ?? sig));
    child.once("error", (err) => res(`spawn error: ${err.message}`));
  });
  child.unref();
  return {
    pid: child.pid ?? -1,
    kill(signal) {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // already gone
        }
      }
    },
    exited,
  };
};

interface OcPart {
  id?: string;
  type?: string;
  text?: string;
  tool?: string;
  callID?: string;
  messageID?: string;
  sessionID?: string;
  time?: { start?: number; end?: number };
  state?: { status?: string; input?: unknown; title?: string; error?: string };
  cost?: number;
  tokens?: OcTokens;
}
interface OcTokens {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
}
interface OcInfo {
  id?: string;
  role?: string;
  sessionID?: string;
  modelID?: string;
  providerID?: string;
  time?: { created?: number; completed?: number };
}

function toolSummary(p: OcPart): string {
  if (p.state?.title) return String(p.state.title).slice(0, 200);
  const input = p.state?.input;
  if (input === undefined) return "";
  const s = typeof input === "string" ? input : JSON.stringify(input);
  return s.length > 200 ? `${s.slice(0, 197)}...` : s;
}

/** One opencode 2 session message (schema/src/session-message.ts at v2.2.5), the fields ach reads. */
interface OcV2Message {
  id?: string;
  type?: string;
  model?: { id?: string; providerID?: string };
  content?: Array<{ type?: string; text?: string; id?: string; name?: string; state?: { status?: string; input?: unknown; error?: { message?: string } } }>;
  tokens?: OcTokens;
  cost?: number;
  error?: { type?: string; message?: string };
  time?: { created?: number; completed?: number };
}

/** A stable key for a v2 text block: v2 text content has no id, and the stream's ordinal is not the content index. */
function textKey(messageId: string, text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
  return `${messageId}:text:${text.length}:${h >>> 0}`;
}

/**
 * `bin` as the absolute file the engine's PATH resolves it to; unchanged when it is not on that PATH. A pane runs
 * the attach command in the user's login shell, whose PATH can find a different opencode than the one ach probed
 * and served (a 1.x `opencode` rejects opencode 2's `--server`), so attach names the probed binary by path.
 */
export function resolveBin(bin: string, env: NodeJS.ProcessEnv = process.env): string {
  if (bin.includes("/")) return resolve(bin);
  for (const dir of (env.PATH ?? "").split(":")) {
    if (dir === "") continue;
    const p = join(dir, bin);
    try {
      accessSync(p, fsConstants.X_OK);
      if (statSync(p).isFile()) return p;
    } catch {
      // not here
    }
  }
  return bin;
}

export class OpenCodeEngine implements Engine {
  readonly kind = "opencode" as const;

  private readonly env: NodeJS.ProcessEnv;
  private readonly bin: string;
  /** The probed opencode as an absolute path, for attach commands that run under another PATH. */
  private attachBin = "";
  private readonly spawnServe: SpawnServe;
  private readonly goals: OpenCodeGoalsBridge;
  private readonly readyTimeoutMs: number;
  private readonly lockRetryDelayMs: number;
  private readonly stopGraceMs: number;
  private readonly goalTimeoutMs: number;
  private readonly sendGraceMs: number;
  private readonly fixedVersion?: string;
  private readonly probeVersion: (bin: string, env: NodeJS.ProcessEnv) => Promise<string>;
  private readonly mcpSettleMs: number;

  private spec?: HostSpec;
  /** API generation of the opencode binary, from its version (set at start). */
  private api: OpencodeApi = "v1";
  /** opencode version string, from `--version` (set at start). */
  private version = "";
  /** v2: per-serve Basic auth password (OPENCODE_PASSWORD) and the 0600 file attachCommand() reads it from. */
  private password = "";
  private passwordFile = "";
  private port = 0;
  private baseUrl = "";
  private sessionId = "";
  private proc?: ServeProcess;
  private logFile = "";
  private listeners: Array<(e: EngineEvent) => void> = [];
  private sse?: AbortController;
  private stopping = false;
  private stopped?: Promise<void>;
  /** The in-flight start(), so stop() can wait until it has torn down whatever it spawned. */
  private starting?: Promise<unknown>;
  /** start() returned: from now on a serve exit is fatal for the desk. */
  private started = false;
  /** Set when the serve exits after ready but before start() finished; checkStop() then fails start(). */
  private serveExitedDuringStart?: string;
  /** Fires at the end of send()'s grace so a turn that never showed busy is still ended. */
  private graceTimer?: ReturnType<typeof setTimeout>;
  private objective = "";

  // event state
  private busy = false;
  /** Set by send() until the stream (or status poll) has shown busy for this turn. */
  private pendingTurn = false;
  private pendingSince = 0;
  private roles = new Map<string, string>();
  private emittedText = new Set<string>();
  private emittedTool = new Set<string>();
  private emittedUsage = new Set<string>();
  /** Bus events received on the GET /event stream (diagnostics: proves the stream, not polling, delivered). */
  streamEventCount = 0;

  constructor(o: OpenCodeEngineOptions = {}) {
    this.env = o.env ?? process.env;
    this.bin = o.bin ?? (this.env.ACH_OPENCODE_BIN && this.env.ACH_OPENCODE_BIN !== "" ? this.env.ACH_OPENCODE_BIN : "opencode");
    this.spawnServe = o.spawn ?? defaultSpawnServe;
    this.goals = o.goals ?? { setOpencodeGoal, readOpencodeGoal };
    this.readyTimeoutMs = o.readyTimeoutMs ?? 30_000;
    this.lockRetryDelayMs = o.lockRetryDelayMs ?? 400;
    this.stopGraceMs = o.stopGraceMs ?? 5_000;
    this.goalTimeoutMs = o.goalTimeoutMs ?? 40_000;
    this.sendGraceMs = o.sendGraceMs ?? 15_000;
    this.fixedVersion = o.version;
    this.probeVersion = o.probeVersion ?? probeOpencodeVersion;
    this.mcpSettleMs = o.mcpSettleMs ?? 30_000;
  }

  /** The API generation and version this engine drives ("" before start()). */
  get apiInfo(): { api: OpencodeApi; version: string } {
    return { api: this.api, version: this.version };
  }

  /** The serve log path (`<stateDir>/desks/<stack>/logs/<name>.opencode.log`); "" before start(). */
  get serveLog(): string {
    return this.logFile;
  }

  async start(spec: HostSpec): Promise<{ sessionId?: string; engineUrl?: string; childPid?: number }> {
    if (this.proc || this.starting || this.started) throw new Error("desks: OpenCodeEngine already started");
    if (this.stopping) throw new Error(STOPPED_DURING_START);
    const p = this.doStart(spec);
    this.starting = p;
    try {
      return await p;
    } finally {
      this.starting = undefined;
    }
  }

  /** Throws once stop() was called: every spawn window in start() checks this, so stop() during start leaves no serve. */
  private checkStop(): void {
    if (this.stopping) throw new Error(STOPPED_DURING_START);
    if (this.serveExitedDuringStart) throw new Error(this.serveExitedDuringStart);
  }

  private async doStart(spec: HostSpec): Promise<{ sessionId?: string; engineUrl?: string; childPid?: number }> {
    this.spec = spec;
    this.serveExitedDuringStart = undefined;
    this.port = spec.enginePort ?? spec.port + ENGINE_PORT_OFFSET;
    this.baseUrl = `http://127.0.0.1:${this.port}`;
    const paths = deskPaths(spec.stateDir, spec.stack);
    this.logFile = join(paths.logs, `${spec.name}.opencode.log`);

    // Which HTTP API to speak: opencode 2 moved everything under /api/* behind auth (#217).
    const picked = opencodeApiFor(this.fixedVersion ?? (await this.probeVersion(this.bin, this.env)));
    this.attachBin = resolveBin(this.bin, this.env);
    this.api = picked.api;
    this.version = picked.version;
    this.checkStop();
    if (this.api === "v2") {
      this.password = randomBytes(24).toString("base64url");
      this.passwordFile = join(paths.root, "secrets", `${spec.name}.opencode-password`);
      mkdirSync(dirname(this.passwordFile), { recursive: true, mode: 0o700 });
      writeFileSync(this.passwordFile, this.password, { mode: 0o600 });
    }

    const configured = configuredMcpNames(spec.cwd, this.env, this.api);
    let base: Record<string, unknown> | undefined;
    const inherited = this.env.OPENCODE_CONFIG_CONTENT;
    if (inherited && inherited !== "") {
      try {
        const p = JSON.parse(inherited) as unknown;
        if (p && typeof p === "object" && !Array.isArray(p)) base = p as Record<string, unknown>;
      } catch {
        // ignore an unparsable inherited value; ours replaces it
      }
    }
    const allowed = new Set([...spec.mcps, "desks"]);

    try {
      // Up to two boots: the second force-disables any MCP the first boot's GET /mcp showed leaking
      // (a config file we could not see or parse).
      let extraDisabled: string[] = [];
      for (let attempt = 1; ; attempt++) {
        const config = buildOpencodeConfig(spec, { configured, env: this.env, extraDisabled, base, api: this.api });
        await this.boot(spec, config);
        this.checkStop();
        const status = this.api === "v2" ? await this.settledMcpStatusV2() : await this.mcpStatus();
        const leaked = Object.entries(status)
          .filter(([n, s]) => !allowed.has(n) && s !== "disabled")
          .map(([n]) => n);
        this.checkStop();
        if (leaked.length === 0) break;
        try {
          appendFileSync(this.logFile, `\n[ach] boot ${attempt}: MCPs outside ${JSON.stringify([...allowed])} not disabled: ${leaked.map((n) => `${n}=${status[n]}`).join(", ")}; ${attempt >= 2 ? "giving up" : "re-booting with them disabled"}\n`);
        } catch {
          // diagnostics only
        }
        await this.killServe();
        this.checkStop();
        if (attempt >= 2) throw new Error(`desks: opencode serve still enables MCPs outside ${JSON.stringify([...allowed])}: ${leaked.join(", ")}`);
        extraDisabled = [...extraDisabled, ...leaked];
      }

      const resumed = spec.resumeSessionId ? await this.adoptSession(spec.resumeSessionId) : false;
      this.checkStop();
      if (!resumed) {
        this.sessionId = this.api === "v2" ? await this.createSessionV2(spec) : await this.createSessionV1(spec);
        this.checkStop();
      }
      // The first connect must be a real event stream: a wrong content type fails start() here.
      await this.openEventStream();
      this.checkStop();
      // A new session gets the role prompt as its first note. A resumed one already holds the prompt
      // it was given; it gets the current text again only when the role files changed since
      // (role-sent.ts), so an edited role or an upgraded ach's built-in roles reach a reloaded desk.
      const prompt = rolePrompt(spec);
      const sid = this.sessionId;
      // A removed role (empty prompt) is a refresh too, when this session was given one: it is told the old one no longer applies.
      if (resumed ? roleNeedsRefresh(spec, sid, prompt) : prompt !== "") {
        await this.note(resumed ? roleRefreshNote(prompt) : prompt);
        writeRoleSent(spec, sid, prompt);
      }
      this.checkStop();
    } catch (err) {
      // Tear down whatever this start spawned; a stop() that landed meanwhile wins over the original error.
      this.sse?.abort();
      this.sse = undefined;
      await this.killServe().catch(() => undefined);
      this.removePasswordFile();
      if (this.stopping) throw new Error(STOPPED_DURING_START);
      throw err;
    }
    this.started = true;
    const proc = this.proc as ServeProcess | undefined;
    return { sessionId: this.sessionId, engineUrl: this.baseUrl, childPid: proc?.pid };
  }

  private async createSessionV1(spec: HostSpec): Promise<string> {
    const created = (await this.http("POST", `/session?directory=${encodeURIComponent(spec.cwd)}`, { title: spec.name })) as { id?: string } | null;
    if (!created || typeof created.id !== "string") throw new Error(`desks: opencode POST /session returned no id: ${JSON.stringify(created)}`);
    return created.id;
  }

  private async createSessionV2(spec: HostSpec): Promise<string> {
    const m = splitModel(spec.model);
    const body: Record<string, unknown> = { title: spec.name, location: { directory: spec.cwd } };
    if (m) body.model = { providerID: m.providerID, id: m.modelID };
    const created = (await this.http("POST", "/api/session", body)) as { data?: { id?: unknown } } | null;
    const id = created?.data?.id;
    if (typeof id !== "string" || id === "") throw new Error(`desks: opencode ${this.version} POST /api/session returned no data.id: ${JSON.stringify(created).slice(0, 300)}`);
    return id;
  }

  /**
   * v2: GET /api/mcp answers [] until the instance has loaded its MCPs, and an entry starts "pending".
   * An empty or unsettled list proves nothing, so wait until the desks MCP (always configured) is listed
   * and no entry is pending; fail closed if that never happens.
   */
  private async settledMcpStatusV2(): Promise<Record<string, string>> {
    const deadline = Date.now() + this.mcpSettleMs;
    let last: Record<string, string> = {};
    for (;;) {
      last = await this.mcpStatus();
      if (last.desks !== undefined && !Object.values(last).includes("pending")) return last;
      this.checkStop();
      if (Date.now() > deadline) {
        throw new Error(`desks: opencode ${this.version} GET /api/mcp did not list a settled "desks" MCP within ${this.mcpSettleMs} ms (got ${JSON.stringify(last)}); refusing to start without a verified MCP set`);
      }
      await sleep(250);
    }
  }

  private removePasswordFile(): void {
    if (!this.passwordFile) return;
    try {
      rmSync(this.passwordFile, { force: true });
    } catch {
      // best effort
    }
  }

  /**
   * `desk reload`: continue session `id` on this serve (every serve shares one opencode database).
   * True only when the session answers with its messages; those are marked as already emitted, so
   * the first idle reconcile neither repeats their text nor meters their usage a second time.
   * False (start a new session) when the session is unknown, empty or unreadable.
   */
  private async adoptSession(id: string): Promise<boolean> {
    if (this.api === "v2") return this.adoptSessionV2(id);
    let msgs: unknown;
    try {
      msgs = await this.http("GET", `/session/${encodeURIComponent(id)}/message`, undefined, 10_000);
    } catch {
      return false;
    }
    if (!Array.isArray(msgs) || msgs.length === 0) return false;
    for (const m of msgs as Array<{ info?: OcInfo; parts?: OcPart[] }>) {
      if (m.info?.id && m.info.role) this.roles.set(m.info.id, m.info.role);
      for (const p of m.parts ?? []) {
        const key = p.id ?? `${p.messageID ?? m.info?.id}:${p.type}:${p.callID ?? ""}`;
        if (p.type === "text") this.emittedText.add(key);
        else if (p.type === "tool") this.emittedTool.add(key);
        else if (p.type === "step-finish") this.emittedUsage.add(key);
      }
    }
    this.sessionId = id;
    return true;
  }

  /**
   * v2 `desk reload`: same contract as adoptSession, over GET /api/session/<id>/message (paged,
   * oldest first). Keys match handleMessageV2 / emitTextV2 / emitUsageV2 so nothing re-emits.
   */
  private async adoptSessionV2(id: string): Promise<boolean> {
    const sid = encodeURIComponent(id);
    let path = `/api/session/${sid}/message?order=asc&limit=200`;
    let seen = 0;
    for (let page = 0; page < 1000; page++) {
      let r: { data?: unknown; cursor?: { next?: unknown } } | null;
      try {
        r = (await this.http("GET", path, undefined, 10_000)) as { data?: unknown; cursor?: { next?: unknown } } | null;
      } catch {
        return false;
      }
      if (!r || typeof r !== "object" || !Array.isArray(r.data)) return false;
      for (const m of r.data as OcV2Message[]) {
        seen++;
        if (m.type !== "assistant" || !m.id) continue;
        for (const c of m.content ?? []) {
          if (c.type === "text" && c.text) this.emittedText.add(textKey(m.id, c.text));
          else if (c.type === "tool") this.emittedTool.add(c.id ?? `${m.id}:tool:${c.name ?? "?"}`);
        }
        this.emittedUsage.add(m.id);
      }
      const next = r.cursor?.next;
      if (typeof next !== "string" || next === "" || r.data.length === 0) break;
      path = `/api/session/${sid}/message?limit=200&cursor=${encodeURIComponent(next)}`;
    }
    if (seen === 0) return false;
    this.sessionId = id;
    return true;
  }

  /**
   * Boot, retrying a serve that exits with "database is locked": every opencode serve shares one
   * SQLite database, and two serves started in the same instant (desk up starts desks in parallel)
   * can collide on it. Up to LOCK_RETRIES re-boots with a growing, jittered delay.
   */
  private async boot(spec: HostSpec, config: Record<string, unknown>): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.bootOnce(spec, config);
      } catch (err) {
        if (this.stopping) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt >= LOCK_RETRIES || !/exited .* before ready/.test(msg) || !/database is locked/i.test(msg)) throw err;
        await sleep(this.lockRetryDelayMs * (attempt + 1) + Math.floor(Math.random() * this.lockRetryDelayMs));
        this.checkStop();
      }
    }
  }

  private async bootOnce(spec: HostSpec, config: Record<string, unknown>): Promise<void> {
    if (await portIsOpen(this.port)) {
      throw new Error(`desks: opencode engine port ${this.port} is already in use (a stale serve?)`);
    }
    // No await between this check and the spawn: a stop() either lands before it or sees this.proc.
    this.checkStop();
    const env: NodeJS.ProcessEnv = {
      ...this.env,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      DESK_NAME: spec.name,
      DESK_ROLE: spec.role,
      ACH_DESK_NAME: spec.name,
      ACH_DESK_STACK: spec.stack,
    };
    if (this.api === "v2") {
      // opencode 2 serves its API only with Basic auth; the password comes from env (cli/src/env.ts).
      env.OPENCODE_PASSWORD = this.password;
      delete env.OPENCODE_SERVER_PASSWORD;
    }
    // The serve log is opened for append: only bytes this boot writes say why THIS boot failed.
    const logStart = sizeOf(this.logFile);
    const proc = this.spawnServe({
      bin: this.bin,
      args: ["serve", "--hostname", "127.0.0.1", "--port", String(this.port)],
      cwd: spec.cwd,
      env,
      logFile: this.logFile,
    });
    this.proc = proc;
    let exitedWith: number | string | null | undefined;
    let exited = false;
    // An exit before ready is reported by the throw below (and may be retried), not as an engine error event.
    let booting = true;
    void proc.exited.then((c) => {
      exited = true;
      exitedWith = c;
      if (this.proc !== proc || this.stopping || booting) return;
      if (this.started) this.onServeDied(c);
      else {
        // Exit after ready but before start() finished: start() must fail (checkStop), not return a dead engine.
        this.serveExitedDuringStart = `desks: opencode serve exited (${String(c)}) during start on port ${this.port}; log ${this.logFile}`;
        this.proc = undefined;
      }
    });
    const deadline = Date.now() + this.readyTimeoutMs;
    for (;;) {
      if (exited) {
        this.proc = undefined;
        throw new Error(`desks: opencode serve exited (${String(exitedWith)}) before ready on port ${this.port}. Log tail:\n${tailOf(this.logFile, 2000, logStart)}`);
      }
      let ready: boolean;
      try {
        ready = await this.readyProbe();
      } catch (err) {
        // Up, but not an API this engine speaks: fail closed now instead of waiting out the timeout.
        await this.killServe();
        throw err;
      }
      if (ready) {
        booting = false;
        return;
      }
      if (this.stopping) throw new Error(STOPPED_DURING_START);
      if (Date.now() > deadline) {
        await this.killServe();
        throw new Error(`desks: opencode serve not ready on port ${this.port} after ${this.readyTimeoutMs} ms. Log tail:\n${tailOf(this.logFile, 2000, logStart)}`);
      }
      await sleep(250);
    }
  }

  /**
   * One readiness probe: false while the serve is not up (connection refused, timeout, non-200), true on a
   * 200 JSON answer, throws on a 200 that is not JSON (an HTML web UI is not an API: #217).
   */
  private async readyProbe(): Promise<boolean> {
    const path = this.api === "v2" ? "/api/info" : "/session";
    let r: Response;
    try {
      r = await fetch(`${this.baseUrl}${path}`, { headers: this.authHeaders(), signal: AbortSignal.timeout(2000) });
    } catch {
      return false;
    }
    if (r.status !== 200) {
      await r.body?.cancel().catch(() => undefined);
      return false;
    }
    let text: string;
    try {
      text = await r.text();
    } catch {
      return false;
    }
    const body = this.parseJson("GET", path, r.headers.get("content-type"), text);
    if (this.api === "v2") {
      const v = (body as { version?: unknown } | null)?.version;
      if (typeof v !== "string") throw new Error(`desks: opencode ${this.version} GET /api/info returned no version; unsupported opencode API`);
      if (opencodeApiFor(v).api !== "v2") throw new Error(`desks: opencode serve reports ${v} on GET /api/info but \`${this.bin} --version\` said ${this.version}`);
    }
    return true;
  }

  private authHeaders(): Record<string, string> {
    if (this.api !== "v2") return {};
    const h: Record<string, string> = { authorization: `Basic ${Buffer.from(`opencode:${this.password}`).toString("base64")}` };
    if (this.spec) h["x-opencode-directory"] = encodeURIComponent(this.spec.cwd);
    return h;
  }

  private requireSession(fn: string): void {
    if (!this.sessionId) throw new Error(`desks: OpenCodeEngine.${fn} before start()`);
  }

  private modelBody(): Record<string, unknown> {
    const m = splitModel(this.spec?.model);
    return m ? { model: m } : {};
  }

  async send(text: string): Promise<void> {
    this.requireSession("send");
    // Latch busy before the call: prompt_async returns before /session/status flips.
    this.pendingTurn = true;
    this.pendingSince = Date.now();
    this.markBusy();
    try {
      if (this.api === "v2") await this.http("POST", `/api/session/${this.sessionId}/prompt`, { text });
      else await this.http("POST", `/session/${this.sessionId}/prompt_async`, { ...this.modelBody(), parts: [{ type: "text", text }] });
    } catch (err) {
      this.pendingTurn = false;
      // During an in-flight idle transition, markBusy() only queued a turn_start: drop it and let
      // that transition emit the turn_end. Otherwise end the turn markBusy() started.
      if (this.idleInFlight) this.busyAfterIdle = false;
      else this.setBusy(false);
      throw err;
    }
    this.armGrace();
  }

  /**
   * A turn that fails before opencode ever reports busy only sends idle signals inside the grace,
   * which streamIdle() ignores as stale. Re-check status once the grace is over so it still ends.
   */
  private armGrace(): void {
    if (this.graceTimer) clearTimeout(this.graceTimer);
    const since = this.pendingSince;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined;
      if (this.stopping || !this.pendingTurn || this.pendingSince !== since) return;
      void this.state().catch(() => undefined);
    }, this.sendGraceMs + 50);
    this.graceTimer.unref?.();
  }

  async note(text: string): Promise<void> {
    this.requireSession("note");
    // v2: a synthetic message with resume:false is context for the next turn and starts none.
    if (this.api === "v2") await this.http("POST", `/api/session/${this.sessionId}/synthetic`, { text, resume: false });
    else await this.http("POST", `/session/${this.sessionId}/message`, { noReply: true, ...this.modelBody(), parts: [{ type: "text", text }] });
  }

  async state(): Promise<"busy" | "idle"> {
    this.requireSession("state");
    const engineBusy = await this.engineBusy();
    if (engineBusy) {
      this.pendingTurn = false;
      this.markBusy();
      return "busy";
    }
    // Grace: a just-accepted prompt_async that has not flipped status yet still counts as busy (<= sendGraceMs, default 15 s).
    if (this.pendingTurn && Date.now() - this.pendingSince < this.sendGraceMs) return "busy";
    if (this.pendingTurn || this.busy) {
      this.pendingTurn = false;
      this.onIdle();
    }
    return "idle";
  }

  /** The serve's own view: is this session running? v1 GET /session/status, v2 GET /api/session/active. */
  private async engineBusy(timeoutMs = 15_000): Promise<boolean> {
    if (this.api === "v2") {
      const st = (await this.http("GET", "/api/session/active", undefined, timeoutMs)) as { data?: Record<string, { type?: string }> } | null;
      if (!st || typeof st !== "object" || !st.data || typeof st.data !== "object") throw new Error(`desks: opencode ${this.version} GET /api/session/active returned no data; unsupported opencode API`);
      const mine = st.data[this.sessionId];
      return mine !== undefined && mine.type !== "idle";
    }
    const st = (await this.http("GET", "/session/status", undefined, timeoutMs)) as Record<string, { type?: string }> | null;
    const mine = st?.[this.sessionId];
    return mine !== undefined && mine.type !== "idle";
  }

  async setGoal(objective: string): Promise<void> {
    this.requireSession("setGoal");
    this.objective = objective;
    if (this.api === "v2") return this.setGoalV2(objective);
    await this.goals.setOpencodeGoal({
      baseUrl: this.baseUrl,
      sessionId: this.sessionId,
      objective,
      model: this.spec?.model,
      timeoutMs: this.goalTimeoutMs,
    });
  }

  async goalStatus(): Promise<GoalStatus> {
    this.requireSession("goalStatus");
    if (this.api === "v2") return this.goalStatusV2();
    return this.goals.readOpencodeGoal({ dir: this.spec!.cwd, sessionId: this.sessionId, objective: this.objective || undefined });
  }

  /**
   * v2: opencode 2 ships the goal loop as a built-in plugin (core/src/plugin/goal.ts, id "opencode.goal"):
   * `/goal <objective>` arms it through POST /api/session/<id>/command, and the plugin RPC
   * POST /api/rpc/opencode.goal/get returns the session's Goal.State. setGoal is confirmed only by a
   * State that is active, carries this objective and was written after the command was sent.
   */
  private async setGoalV2(objective: string): Promise<void> {
    const text = objective.trim();
    const shadows = configuredGoalCommands(this.spec!.cwd, this.env, "v2");
    if (shadows.length > 0) {
      throw new Error(
        `desks: opencode ${this.version}: a "goal" command in ${shadows.join(", ")} replaces opencode's built-in goal plugin, so /goal would run that command instead of arming a goal; rename or remove it to use lane goals`,
      );
    }
    const sent = Date.now();
    await this.http("POST", `/api/session/${this.sessionId}/command`, { name: "goal", text }, this.goalTimeoutMs);
    // The built-in plugin writes the goal before the command returns; allow a short settle, not the whole timeout.
    const deadline = Date.now() + Math.min(this.goalTimeoutMs, 5000);
    for (;;) {
      const g = await this.goalStateV2();
      if (g && g.status === "active" && g.objective === text && (g.updatedAt ?? 0) >= sent - 2000) return;
      if (Date.now() > deadline) {
        // Not armed: a plugin's own `goal` command (the config scan above cannot see plugins) may have run the objective
        // as a prompt. Stop that turn, then quote the command opencode lists so the cause is visible.
        try {
          await this.http("POST", `/api/session/${this.sessionId}/interrupt`, undefined, 3000);
        } catch {
          // best effort
        }
        let who = "";
        try {
          const cmds = (await this.http("GET", `/api/command?location[directory]=${encodeURIComponent(this.spec!.cwd)}`)) as { data?: Array<{ name?: string; description?: string }> } | null;
          const goalCmd = cmds?.data?.find((c) => c.name === "goal");
          who = goalCmd
            ? `; the session's /goal command is described as ${JSON.stringify(goalCmd.description ?? "")}: if that is not opencode's built-in goal command, a plugin's "goal" command replaces it`
            : `; the session lists no /goal command`;
        } catch {
          // diagnostics only
        }
        throw new Error(`desks: opencode ${this.version} did not confirm the goal (opencode.goal state: ${JSON.stringify(g).slice(0, 300)})${who}`);
      }
      await sleep(250);
    }
  }

  private async goalStateV2(): Promise<{ objective?: string; status?: string; reason?: string; updatedAt?: number } | null> {
    const loc = `?location[directory]=${encodeURIComponent(this.spec!.cwd)}`;
    const r = (await this.http("POST", `/api/rpc/opencode.goal/get${loc}`, { input: { sessionID: this.sessionId } })) as { output?: unknown } | null;
    if (!r || typeof r !== "object" || !("output" in r)) throw new Error(`desks: opencode ${this.version} goal RPC returned no output; unsupported opencode API`);
    const g = r.output;
    if (g === null || g === undefined) return null;
    if (typeof g !== "object") throw new Error(`desks: opencode ${this.version} goal RPC returned ${JSON.stringify(g).slice(0, 200)}`);
    return g as { objective?: string; status?: string; reason?: string; updatedAt?: number };
  }

  /** Goal.State -> GoalStatus: active -> active, complete -> achieved, paused -> stopped (with the plugin's reason). */
  private async goalStatusV2(): Promise<GoalStatus> {
    const g = await this.goalStateV2();
    if (!g) return { state: "none", objective: this.objective, source: "opencode-plugin", updatedAt: Date.now() };
    const state: GoalStatus["state"] = g.status === "active" ? "active" : g.status === "complete" ? "achieved" : "stopped";
    const out: GoalStatus = { objective: g.objective ?? this.objective, state, source: "opencode-plugin", updatedAt: typeof g.updatedAt === "number" ? g.updatedAt : Date.now() };
    if (g.reason) {
      if (state === "achieved") out.evidence = g.reason;
      else out.reason = g.reason;
    }
    return out;
  }

  async mcpStatus(): Promise<Record<string, string>> {
    if (this.api === "v2") {
      const dir = this.spec ? `?location[directory]=${encodeURIComponent(this.spec.cwd)}` : "";
      const raw = (await this.http("GET", `/api/mcp${dir}`)) as { data?: unknown } | null;
      if (!raw || typeof raw !== "object" || !Array.isArray(raw.data)) throw new Error(`desks: opencode ${this.version} GET /api/mcp returned no data[]; unsupported opencode API`);
      const out: Record<string, string> = {};
      for (const e of raw.data as Array<{ name?: unknown; status?: unknown }>) {
        if (!e || typeof e.name !== "string") throw new Error(`desks: opencode ${this.version} GET /api/mcp entry without a name: ${JSON.stringify(e).slice(0, 200)}`);
        const st = e.status;
        out[e.name] = typeof st === "string" ? st : st && typeof st === "object" && typeof (st as { status?: unknown }).status === "string" ? (st as { status: string }).status : JSON.stringify(st);
      }
      return out;
    }
    const raw = (await this.http("GET", "/mcp")) as Record<string, unknown> | null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw ?? {})) {
      out[k] = typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { status?: unknown }).status === "string" ? (v as { status: string }).status : JSON.stringify(v);
    }
    return out;
  }

  attachCommand(): string[] {
    this.requireSession("attachCommand");
    if (this.api === "v2") {
      // opencode 2 has no `attach`: the TUI connects with --server/--session and reads the password from
      // OPENCODE_PASSWORD (cli/src/services/server-connection.ts). The password stays in a 0600 file, not argv.
      return ["/bin/sh", "-c", 'OPENCODE_PASSWORD="$(cat "$1")" exec "$0" --server "$2" --session "$3"', this.attachBin, this.passwordFile, this.baseUrl, this.sessionId];
    }
    return [this.attachBin, "attach", this.baseUrl, "--session", this.sessionId];
  }

  onEvent(cb: (e: EngineEvent) => void): void {
    this.listeners.push(cb);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.stopped ??= this.doStop();
    await this.stopped;
    // A start() in flight sees the flag at its next check and kills what it spawned: wait for it,
    // then kill anything still left so no serve outlives stop().
    if (this.starting) await this.starting.catch(() => undefined);
    if (this.proc) await this.killServe();
  }

  private doStop(): Promise<void> {
    return (async () => {
      if (this.graceTimer) clearTimeout(this.graceTimer);
      this.graceTimer = undefined;
      if (this.sessionId && this.proc) {
        try {
          if (await this.engineBusy(2000)) {
            await this.http("POST", this.api === "v2" ? `/api/session/${this.sessionId}/interrupt` : `/session/${this.sessionId}/abort`, undefined, 3000);
          }
        } catch {
          // serve unresponsive: the signals below handle it
        }
      }
      this.sse?.abort();
      this.sse = undefined;
      await this.killServe();
      this.removePasswordFile();
      if (this.busy) this.setBusy(false);
    })();
  }

  /**
   * The serve exited on its own after start() returned. Fatal for the desk: the error event carries
   * fatal:true (the host stops with status error), then a busy turn ends with an error marker so
   * nothing waits on a turn that can never finish. Emitted in that order so the host is already
   * stopping when turn_end arrives and does not drain its queue into a dead serve.
   */
  private onServeDied(code: number | string | null): void {
    const error = `opencode serve exited (${String(code)}); log ${this.logFile}`;
    this.proc = undefined;
    this.removePasswordFile();
    this.sse?.abort();
    this.sse = undefined;
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
    this.pendingTurn = false;
    this.busyAfterIdle = false;
    this.emit({ type: "error", data: { error, fatal: true } });
    if (this.busy) {
      this.busy = false;
      this.emit({ type: "turn_end", data: { sessionId: this.sessionId, error } });
    }
  }

  /** TERM the serve group, KILL after the grace, then wait until the port is free (<= 5 s more). */
  private async killServe(): Promise<void> {
    const proc = this.proc;
    this.proc = undefined;
    if (!proc) return;
    proc.kill("SIGTERM");
    const gone = await Promise.race([proc.exited.then(() => true), sleep(this.stopGraceMs).then(() => false)]);
    if (!gone) {
      proc.kill("SIGKILL");
      await Promise.race([proc.exited, sleep(2000)]);
    }
    const deadline = Date.now() + 5000;
    while (this.port && (await portIsOpen(this.port))) {
      if (Date.now() > deadline) throw new Error(`desks: opencode engine port ${this.port} still listening after stop`);
      await sleep(100);
    }
  }

  // ------------------------------------------------------------------ events

  private emit(e: EngineEvent): void {
    for (const cb of this.listeners) {
      try {
        cb(e);
      } catch {
        // a listener's failure must not break the stream
      }
    }
  }

  private setBusy(b: boolean): void {
    if (b === this.busy) return;
    this.busy = b;
    this.emit({ type: b ? "turn_start" : "turn_end", data: { sessionId: this.sessionId } });
  }

  /** A busy signal (send(), stream, status poll). During an in-flight idle transition it becomes turn_end + turn_start. */
  private markBusy(): void {
    if (this.idleInFlight) {
      this.busyAfterIdle = true;
      return;
    }
    this.setBusy(true);
  }

  /**
   * busy -> idle: reconcile against the message list first (missed text/tool/usage), then turn_end.
   * At most ONE transition is in flight: opencode sends several idle signals per turn, and a queued
   * leftover must never end the NEXT turn.
   */
  private onIdle(): void {
    if (!this.busy || this.idleInFlight) return;
    this.busyAfterIdle = false;
    this.idleInFlight = this.reconcile()
      .catch(() => undefined)
      .then(() => {
        this.idleInFlight = undefined;
        this.setBusy(false);
        if (this.busyAfterIdle) {
          this.busyAfterIdle = false;
          this.setBusy(true);
        }
      });
  }
  private idleInFlight?: Promise<void>;
  private busyAfterIdle = false;

  private async reconcile(): Promise<void> {
    if (!this.sessionId || !this.proc) return;
    if (this.api === "v2") return this.reconcileV2();
    const msgs = (await this.http("GET", `/session/${this.sessionId}/message`, undefined, 5000)) as Array<{ info?: OcInfo; parts?: OcPart[] }> | null;
    for (const m of msgs ?? []) {
      if (m.info?.id && m.info.role) this.roles.set(m.info.id, m.info.role);
      const done = m.info?.time?.completed !== undefined;
      for (const p of m.parts ?? []) this.handlePart({ ...p, messageID: p.messageID ?? m.info?.id }, m.info, done);
    }
  }

  /** v2: GET /api/session/<sid>/message oldest first, following cursor.next (pages of <= 200). */
  private async reconcileV2(): Promise<void> {
    let path = `/api/session/${this.sessionId}/message?order=asc&limit=200`;
    for (let page = 0; page < 1000; page++) {
      const r = (await this.http("GET", path, undefined, 5000)) as { data?: unknown; cursor?: { next?: unknown } } | null;
      if (!r || typeof r !== "object" || !Array.isArray(r.data)) throw new Error(`desks: opencode ${this.version} GET /api/session/<id>/message returned no data[]; unsupported opencode API`);
      for (const m of r.data as OcV2Message[]) this.handleMessageV2(m);
      const next = r.cursor?.next;
      if (typeof next !== "string" || next === "" || r.data.length === 0) return;
      path = `/api/session/${this.sessionId}/message?limit=200&cursor=${encodeURIComponent(next)}`;
    }
  }

  private handleMessageV2(m: OcV2Message): void {
    if (m.type !== "assistant" || !m.id) return;
    const id = m.id;
    for (const c of m.content ?? []) {
      if (c.type === "text") this.emitTextV2(id, c.text);
      else if (c.type === "tool") {
        const status = c.state?.status;
        if (status !== "completed" && status !== "error") continue;
        const key = c.id ?? `${id}:tool:${c.name ?? "?"}`;
        if (this.emittedTool.has(key)) continue;
        this.emittedTool.add(key);
        const input = c.state?.input;
        const raw = input === undefined ? "" : typeof input === "string" ? input : JSON.stringify(input);
        const to = inputRecipient(input);
        this.emit({ type: "tool", data: { tool: c.name ?? "?", summary: raw.length > 200 ? `${raw.slice(0, 197)}...` : raw, status, callId: c.id, ...(to !== undefined ? { to } : {}) } });
      }
    }
    if (m.tokens && m.time?.completed !== undefined) this.emitUsageV2(id, m.tokens, m.cost, m.model?.providerID, m.model?.id);
  }

  private emitTextV2(messageId: string, text: string | undefined): void {
    if (!text) return;
    const key = textKey(messageId, text);
    if (this.emittedText.has(key)) return;
    this.emittedText.add(key);
    this.emit({ type: "text", data: { text, messageId } });
  }

  /** One usage event per assistant message (= one v2 step), from session.step.ended or the reconciled message. */
  private emitUsageV2(messageId: string, t: OcTokens, cost: number | undefined, providerID: string | undefined, modelID: string | undefined): void {
    if (this.emittedUsage.has(messageId)) return;
    this.emittedUsage.add(messageId);
    const p = providerID ?? this.modelProvider();
    const mid = modelID ?? this.modelId();
    this.emit({
      type: "usage",
      data: {
        inputTokens: t.input ?? 0,
        outputTokens: t.output ?? 0,
        reasoningTokens: t.reasoning ?? 0,
        cacheReadTokens: t.cache?.read ?? 0,
        cacheWriteTokens: t.cache?.write ?? 0,
        costUsd: typeof cost === "number" && cost > 0 ? cost : null,
        providerID: p,
        modelID: mid,
        messageId,
        ...(p && mid ? { model: `${p}/${mid}` } : {}),
      },
    });
  }

  /**
   * Handle one opencode 2 bus event ({id, type, data}) from GET /api/event. Busy/idle comes from
   * session.execution.* (v2 publishes no session.status); text and usage stream from text.ended and
   * step.ended; tools arrive through the reconcile at idle. Exposed for tests.
   */
  handleEventV2(ev: { type?: string; data?: Record<string, unknown> }): void {
    const d = ev.data ?? {};
    if (d.sessionID !== this.sessionId) return;
    switch (ev.type) {
      case "session.execution.started":
        this.pendingTurn = false;
        this.markBusy();
        break;
      case "session.execution.succeeded":
      case "session.execution.interrupted":
        this.streamIdle();
        break;
      case "session.execution.failed": {
        const err = d.error as { type?: string; message?: string } | undefined;
        this.emit({ type: "error", data: { error: err?.message ?? err?.type ?? "opencode session error", name: err?.type } });
        this.streamIdle();
        break;
      }
      case "session.text.ended":
        if (typeof d.assistantMessageID === "string") this.emitTextV2(d.assistantMessageID, typeof d.text === "string" ? d.text : undefined);
        break;
      case "session.step.ended": {
        const t = d.tokens as OcTokens | undefined;
        if (typeof d.assistantMessageID === "string" && t) this.emitUsageV2(d.assistantMessageID, t, typeof d.cost === "number" ? d.cost : undefined, undefined, undefined);
        break;
      }
      default:
        break;
    }
  }

  private handlePart(p: OcPart, info: OcInfo | undefined, final: boolean): void {
    const role = (p.messageID && this.roles.get(p.messageID)) ?? info?.role;
    if (role !== "assistant") return;
    const key = p.id ?? `${p.messageID}:${p.type}:${p.callID ?? ""}`;
    if (p.type === "text") {
      if (this.emittedText.has(key) || !p.text) return;
      if (!final && !p.time?.end) return;
      this.emittedText.add(key);
      this.emit({ type: "text", data: { text: p.text, messageId: p.messageID } });
    } else if (p.type === "tool") {
      const status = p.state?.status;
      if (status !== "completed" && status !== "error") return;
      if (this.emittedTool.has(key)) return;
      this.emittedTool.add(key);
      const to = inputRecipient(p.state?.input);
      this.emit({ type: "tool", data: { tool: p.tool ?? "?", summary: toolSummary(p), status, callId: p.callID, ...(to !== undefined ? { to } : {}) } });
    } else if (p.type === "step-finish") {
      if (this.emittedUsage.has(key) || !p.tokens) return;
      this.emittedUsage.add(key);
      const t = p.tokens;
      const cost = typeof p.cost === "number" && p.cost > 0 ? p.cost : null;
      const msgInfo = info;
      this.emit({
        type: "usage",
        data: {
          inputTokens: t.input ?? 0,
          outputTokens: t.output ?? 0,
          reasoningTokens: t.reasoning ?? 0,
          cacheReadTokens: t.cache?.read ?? 0,
          cacheWriteTokens: t.cache?.write ?? 0,
          // ferry (and other unpriced providers) report cost 0: null lets the metering seat price it.
          costUsd: cost,
          providerID: msgInfo?.providerID ?? this.modelProvider(),
          modelID: msgInfo?.modelID ?? this.modelId(),
          // One usage event per STEP (a per-step delta). The host meter treats a repeated
          // messageId as a cumulative re-report, so the id must be unique per step: the part id.
          messageId: key,
          ...(msgInfo?.providerID && msgInfo.modelID ? { model: `${msgInfo.providerID}/${msgInfo.modelID}` } : {}),
        },
      });
    }
  }

  private messageInfo = new Map<string, OcInfo>();

  private modelProvider(): string | undefined {
    return splitModel(this.spec?.model)?.providerID;
  }
  private modelId(): string | undefined {
    return splitModel(this.spec?.model)?.modelID;
  }

  /** Handle one opencode bus event ({type, properties}) from GET /event. Exposed for tests. */
  handleEvent(ev: { type?: string; properties?: Record<string, unknown> }): void {
    const props = ev.properties ?? {};
    const sid = (props.sessionID as string | undefined) ?? (props.info as OcInfo | undefined)?.sessionID ?? (props.part as OcPart | undefined)?.sessionID;
    if (sid !== this.sessionId) return;
    switch (ev.type) {
      case "session.status": {
        const t = (props.status as { type?: string } | undefined)?.type;
        if (t === "idle") this.streamIdle();
        else if (t) {
          // The turn send() started is now visible on the engine: drop the latch.
          this.pendingTurn = false;
          this.markBusy();
        }
        break;
      }
      case "session.idle":
        this.streamIdle();
        break;
      case "session.error": {
        const err = props.error as { name?: string; data?: { message?: string } } | undefined;
        // stop() aborts a running turn on purpose: that abort is not an error.
        if (this.stopping && err?.name === "MessageAbortedError") break;
        this.emit({ type: "error", data: { error: err?.data?.message ?? err?.name ?? "opencode session error", name: err?.name } });
        break;
      }
      case "message.updated": {
        const info = props.info as OcInfo | undefined;
        if (info?.id) {
          if (info.role) this.roles.set(info.id, info.role);
          this.messageInfo.set(info.id, info);
        }
        break;
      }
      case "message.part.updated": {
        const part = props.part as OcPart | undefined;
        if (part) this.handlePart(part, part.messageID ? this.messageInfo.get(part.messageID) : undefined, false);
        break;
      }
      default:
        break;
    }
  }
  /** An idle event while send()'s latch is up (and busy not yet seen) is the PREVIOUS turn's: ignore it within the grace (armGrace re-checks after). */
  private streamIdle(): void {
    if (this.pendingTurn && Date.now() - this.pendingSince < this.sendGraceMs) return;
    this.pendingTurn = false;
    this.onIdle();
  }

  /**
   * Open the bus stream (v1 GET /event, v2 GET /api/event) and keep it open, reconnecting after a drop.
   * Resolves once the first connection is a real event stream. Fails closed on a content type other than
   * text/event-stream: the first time it rejects (start() fails); later it emits a fatal error, no retry.
   */
  private openEventStream(): Promise<void> {
    const ctl = new AbortController();
    this.sse = ctl;
    const v2 = this.api === "v2";
    const path = v2 ? "/api/event" : "/event";
    const url = `${this.baseUrl}${path}${v2 ? `?location[directory]=${encodeURIComponent(this.spec!.cwd)}` : `?directory=${encodeURIComponent(this.spec!.cwd)}`}`;
    let first = true;
    return new Promise<void>((resolveFirst, rejectFirst) => {
      const run = async () => {
        while (!ctl.signal.aborted) {
          try {
            const r = await fetch(url, { headers: { accept: "text/event-stream", ...this.authHeaders() }, signal: ctl.signal });
            const ctype = r.headers.get("content-type") ?? "";
            if (r.ok && !/^text\/event-stream\b/i.test(ctype)) {
              await r.body?.cancel().catch(() => undefined);
              const msg = `desks: opencode ${this.version} returned ${ctype || "no content type"} for GET ${path}, not text/event-stream; unsupported opencode API`;
              if (first) {
                first = false;
                rejectFirst(new Error(msg));
              } else this.emit({ type: "error", data: { error: msg, fatal: true } });
              return;
            }
            if (!r.ok || !r.body) throw new Error(`GET ${path} -> ${r.status}`);
            if (first) {
              first = false;
              resolveFirst();
            }
            // Reconnected: catch up on anything missed while the stream was down.
            void this.state().catch(() => undefined);
            const reader = r.body.getReader();
            const dec = new TextDecoder();
            let buf = "";
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              let nl: number;
              while ((nl = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, nl).replace(/\r$/, "");
                buf = buf.slice(nl + 1);
                if (!line.startsWith("data:")) continue;
                let ev: Record<string, unknown>;
                try {
                  ev = JSON.parse(line.slice(5)) as Record<string, unknown>;
                } catch {
                  continue; // malformed line: skip
                }
                this.streamEventCount++;
                if (v2) this.handleEventV2(ev as { type?: string; data?: Record<string, unknown> });
                else this.handleEvent(ev as { type?: string; properties?: Record<string, unknown> });
              }
            }
          } catch (err) {
            // dropped or aborted: retry below unless stopping. A first connect that fails at all fails start().
            if (first) {
              first = false;
              rejectFirst(err instanceof Error ? new Error(`desks: opencode ${this.version} GET ${path} failed: ${err.message}`) : new Error(String(err)));
              return;
            }
          }
          if (first) {
            first = false;
            rejectFirst(new Error(`desks: opencode ${this.version} GET ${path} closed before it opened`));
            return;
          }
          if (ctl.signal.aborted || this.stopping) return;
          await sleep(1000);
        }
        if (first) {
          first = false;
          rejectFirst(new Error(STOPPED_DURING_START));
        }
      };
      void run();
    });
  }

  // ------------------------------------------------------------------ http

  private async http(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 15_000): Promise<unknown> {
    if (!this.baseUrl) throw new Error("desks: OpenCodeEngine used before start()");
    const headers: Record<string, string> = { ...this.authHeaders() };
    if (body !== undefined) headers["content-type"] = "application/json";
    const r = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`desks: opencode ${method} ${path.split("?")[0]} -> HTTP ${r.status}: ${text.slice(0, 300)}`);
    if (text === "") return null;
    return this.parseJson(method, path, r.headers.get("content-type"), text);
  }

  /** A JSON body, or an "unsupported opencode API" error: an HTML page or any non-JSON text is never data (#217). */
  private parseJson(method: string, path: string, contentType: string | null, text: string): unknown {
    const p = path.split("?")[0];
    const who = `opencode ${this.version || "(unknown version)"}`;
    if (/^\s*text\/html\b/i.test(contentType ?? "") || /^\s*<(?:!doctype|html)\b/i.test(text)) {
      throw new Error(`desks: ${who} returned HTML for ${method} ${p}; unsupported opencode API`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(`desks: ${who} returned non-JSON (${contentType ?? "no content type"}) for ${method} ${p}: ${JSON.stringify(text.slice(0, 120))}; unsupported opencode API`);
    }
  }
}

// `ach bakeoff` cell sandbox (#296). Every process a cell controls (base.setup,
// method.init, the builder CLI and everything it spawns, the harness's own git
// calls in the cell repo, and the scoring commands) runs confined to the cell:
//
//   - its own HOME / XDG_* / TMPDIR / CODEX_HOME under <cell>/home, package
//     caches under <outDir>/cache (never the real ~/.cache, ~/.npm, ~/.bun);
//   - on macOS, a Seatbelt write policy: deny every file write except under the
//     cell dir, the shared cache and a few /dev nodes. The cell's own sandbox
//     dir (profile, shims, launch log) is write-denied too, so a builder cannot
//     loosen the policy for its retry. Seatbelt checks the resolved path, so a
//     symlink out of the cell, an absolute /Users/<name> path, a HOME looked up
//     through getpwuid, or a hard link to an outside file all hit the deny;
//   - connects to host control sockets are denied: anything below the real
//     HOME (OrbStack/Docker, gpg and ssh agents), tmux, Claude Code's session
//     sockets, /var/run/docker.sock;
//   - logins are seeded by READ: claude gets the current OAuth access token in
//     CLAUDE_CODE_OAUTH_TOKEN (claude never refreshes an env token, so the real
//     login is never rotated); codex gets a copy of auth.json with the refresh
//     token blanked; agy reads the login keychain through a link whose writes
//     the policy denies. That deny is quiet (no-log, #303): the keychain
//     library writes a login.keychain-db.sb-* shadow file whenever agy touches
//     its stored login, and reporting each one buried real escapes;
//   - agy's self-update is off in every cell (#303): the shim exports
//     AGY_CLI_DISABLE_AUTO_UPDATE=true, so agy never probes or rewrites its
//     install dir (~/.local/bin) from inside a cell.
//
// Each deny rule carries a per-cell tag, so `log stream` can collect the
// kernel's denial reports into the cell record. Those reports are best effort
// (the kernel did not report denials of some non-Apple binaries in testing), so
// the cell record also lists what the cell home caught: the global agent dirs
// an installer filled inside the cell instead of the real HOME.
//
// Prior art (see docs/BAKEOFF.md, "Cell sandbox"): anthropics/sandbox-runtime
// (tagged deny messages, log-stream capture, .git/hooks deny), openai/codex's
// Seatbelt policies, eugene1g/agent-safehouse and nolabs-ai/nono.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** How a cell is confined. auto = seatbelt on macOS, home elsewhere. */
export type SandboxSetting = "auto" | "seatbelt" | "home" | "off";
export type SandboxMode = "seatbelt" | "home" | "off";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** ach agent id -> the CLI its adapter starts (src/core/driver.ts defaultAdapters, each adapter's `command ??` default). */
export const AGENT_COMMANDS: Readonly<Record<string, string>> = {
  claude: "claude",
  codex: "codex",
  agy: "agy",
  gemini: "gemini",
  opencode: "opencode",
  kiro: "kiro-cli",
  prime: "prime-agent",
  copilot: "copilot",
  cursor: "cursor-agent",
};

/** The CLI a builder agent starts. */
export function agentCommand(agent: string): string {
  return AGENT_COMMANDS[agent] ?? agent;
}

/** Agent CLIs a cell shims (when found on PATH): the builder must start through one. */
export const SHIMMED_COMMANDS = [...new Set(Object.values(AGENT_COMMANDS))];

/** Where the login keychains live, relative to a HOME: seedAuth links it into the cell, renderProfile denies writes to it quietly. */
export const KEYCHAINS_REL = path.join("Library", "Keychains");

/**
 * Env every cell shim exports. agy checks AGY_CLI_DISABLE_AUTO_UPDATE for the literal "true" (agy 1.5.21:
 * "1" and "TRUE" still run the updater's ~/.local/bin/.update_test* probe), and the shim's value wins over the host's.
 */
export const SHIM_EXPORTS: Readonly<Record<string, string>> = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" };

/** A fresh per-cell tag: every deny message of the cell's policy ends with it. */
export function newSandboxTag(): string {
  return `ACHBK_${randomBytes(6).toString("hex")}`;
}

/** Host env that must not reach a cell: parent agent-session handles, tmux, agent sockets. */
const SCRUB_EXACT = ["CLAUDECODE", "CLAUDE_CONFIG_DIR", "CLAUDE_PID", "CLAUDE_EFFORT", "TMUX", "TMUX_PANE", "SSH_AUTH_SOCK", "GPG_AGENT_INFO", "DOCKER_HOST", "ANTHROPIC_API_KEY"];
const SCRUB_PATTERN = /^(CLAUDE_CODE_(SESSION_ID|SESSION_ATTENDED|MESSAGING_\w+|CHILD_\w+|ENTRYPOINT|EXECPATH|SSE_PORT)|FLEET_\w+|ACH_BAKEOFF_SANDBOX)$/;

export function scrubNames(env: NodeJS.ProcessEnv = process.env): string[] {
  const names = new Set(SCRUB_EXACT);
  for (const k of Object.keys(env)) if (SCRUB_PATTERN.test(k)) names.add(k);
  return [...names].sort();
}

export function resolveSandboxMode(setting: SandboxSetting | undefined, platform: NodeJS.Platform = process.platform): SandboxMode {
  const s = setting ?? "auto";
  if (s === "auto") return platform === "darwin" && fs.existsSync(SANDBOX_EXEC) ? "seatbelt" : "home";
  return s;
}

/** SBPL string literal. */
function q(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export interface ProfileInput {
  /** The cell dir (realpath taken here). Writes allowed below it. */
  cellDir: string;
  /** Shared package cache dir (realpath taken here). Writes allowed below it. */
  cacheDir: string;
  /** The real HOME: unix-socket connects below it are denied. */
  realHome: string;
  /** Unique per cell; ends every deny message so `log stream` can match it. */
  tag: string;
  /** More dirs (outside the cell) whose subtree is writable: a judge's work dir (#298). */
  writeDirs?: readonly string[];
  /** Paths inside the cell that stay write-denied: a judge's seeded login copy (#298). */
  readOnly?: readonly string[];
}

/** realpath of an existing path, else of its nearest existing parent plus the rest. */
function realish(p: string): string {
  const abs = path.resolve(p);
  if (fs.existsSync(abs)) return real(abs);
  const parent = path.dirname(abs);
  return parent === abs ? abs : path.join(realish(parent), path.basename(abs));
}

/**
 * The Seatbelt profile. The last matching rule wins: allow everything, deny
 * every write, re-allow the cell, re-deny the cell's sandbox dir and git hooks,
 * then deny the real login keychains again without a report (#303): the cell
 * HOME links them for reading, and the expected write attempts through that
 * link are not violations worth a warning.
 */
export function renderProfile(i: ProfileInput): string {
  const cell = real(i.cellDir);
  const cache = real(i.cacheDir);
  const home = real(i.realHome);
  const msg = `(with message ${q(i.tag)})`;
  return [
    "(version 1)",
    ";; ach bakeoff cell sandbox (#296). Generated; do not edit.",
    "(allow default)",
    `(deny file-write* ${msg})`,
    "(allow file-write*",
    `  (subpath ${q(cell)})`,
    `  (subpath ${q(cache)})`,
    ...(i.writeDirs ?? []).map((d) => `  (subpath ${q(real(d))})`),
    '  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (literal "/dev/tty") (literal "/dev/ptmx")',
    '  (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/fd/"))',
    "(deny file-write*",
    `  (subpath ${q(path.join(cell, "sandbox"))})`,
    `  (subpath ${q(path.join(cell, "repo", ".git", "hooks"))})`,
    ...(i.readOnly ?? []).map((f) => `  (literal ${q(realish(f))})`),
    `  ${msg})`,
    "(deny network-outbound",
    `  (remote unix-socket (subpath ${q(home)}))`,
    '  (remote unix-socket (subpath "/private/tmp/cc-socks"))',
    '  (remote unix-socket (regex #"^/private/tmp/tmux-[0-9]+/"))',
    '  (remote unix-socket (literal "/private/var/run/docker.sock"))',
    `  ${msg})`,
    // The cell can be below the real HOME (a plan dir under ~): its own sockets stay usable.
    `(allow network-outbound (remote unix-socket (subpath ${q(cell)})))`,
    `(deny file-write* (with no-log) (subpath ${q(realish(path.join(home, KEYCHAINS_REL)))}))`,
    "",
  ].join("\n");
}

export interface CellSandbox {
  mode: SandboxMode;
  tag: string;
  /** <cell>/sandbox: profile, shims, launch log. Write-denied inside the sandbox. */
  dir: string;
  profile?: string;
  /** <cell>/sandbox/bin: the shims, first on the builder's PATH. */
  binDir: string;
  launchLog: string;
  /** Command name -> the real binary the shim runs. */
  shims: Record<string, string>;
  cacheDir: string;
  /** Command prefix for a confined exec (empty when mode is not seatbelt). */
  prefix: string[];
  /**
   * seatbelt only: the realpaths the profile lets the cell write below (cell dir, cache, writeDirs).
   * A write anywhere else is denied, so a change landing elsewhere came from another process (#304).
   */
  writeRoots?: string[];
}

function which(cmd: string, pathVar: string, skip: string[]): string | undefined {
  for (const d of pathVar.split(path.delimiter)) {
    if (d === "" || skip.some((s) => d === s || d.startsWith(s + path.sep))) continue;
    const f = path.join(d, cmd);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      // The PATH entry itself, as an unshimmed launch would run it (multi-call binaries read argv[0]).
      if (fs.statSync(f).isFile()) return f;
    } catch {
      /* not here */
    }
  }
  return undefined;
}

function sh(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function shimText(name: string, realBin: string, sb: { tag: string; launchLog: string; profile?: string }, unset: string[]): string {
  const run = sb.profile !== undefined ? `exec ${SANDBOX_EXEC} -f ${sh(sb.profile)} ${sh(realBin)} "$@"` : `exec ${sh(realBin)} "$@"`;
  return [
    "#!/bin/sh",
    `# ach bakeoff cell shim (#296): runs ${name} confined to its cell.`,
    `if [ "\${ACH_BAKEOFF_SANDBOX:-}" = ${sh(sb.tag)} ]; then exec ${sh(realBin)} "$@"; fi`,
    `printf '%s %s\\n' "$$" ${sh(name)} >> ${sh(sb.launchLog)} || exit 126`,
    ...(unset.length > 0 ? [`unset ${unset.join(" ")}`] : []),
    `export ACH_BAKEOFF_SANDBOX=${sh(sb.tag)}`,
    ...Object.entries(SHIM_EXPORTS).map(([k, v]) => `export ${k}=${sh(v)}`),
    run,
    "",
  ].join("\n");
}

/**
 * Create <cell>/sandbox (profile, shims, launch log). Called once per attempt,
 * after the cell's home and bin are recreated. Returns the sandbox handle.
 */
export function prepareCellSandbox(
  mode: SandboxMode,
  p: { dir: string; bin: string },
  cacheDir: string,
  opts: { tag?: string; pathVar?: string; realHome?: string; env?: NodeJS.ProcessEnv; writeDirs?: readonly string[]; readOnly?: readonly string[] } = {},
): CellSandbox {
  const dir = path.join(p.dir, "sandbox");
  fs.rmSync(dir, { recursive: true, force: true });
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  for (const c of ["uv", "npm", "bun"]) fs.mkdirSync(path.join(cacheDir, c), { recursive: true });
  const tag = opts.tag ?? newSandboxTag();
  const launchLog = path.join(dir, "launches.log");
  fs.writeFileSync(launchLog, "");
  let profile: string | undefined;
  if (mode === "seatbelt") {
    profile = path.join(real(dir), "profile.sb");
    fs.writeFileSync(
      profile,
      renderProfile({
        cellDir: p.dir,
        cacheDir,
        realHome: opts.realHome ?? os.homedir(),
        tag,
        ...(opts.writeDirs !== undefined ? { writeDirs: opts.writeDirs } : {}),
        ...(opts.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
      }),
    );
  }
  const shims: Record<string, string> = {};
  if (mode !== "off") {
    const skip = [real(dir), real(p.bin), dir, p.bin];
    const pathVar = opts.pathVar ?? process.env.PATH ?? "";
    const unset = scrubNames(opts.env ?? process.env);
    for (const name of SHIMMED_COMMANDS) {
      const r = which(name, pathVar, skip);
      if (r === undefined) continue;
      shims[name] = r;
      const f = path.join(binDir, name);
      fs.writeFileSync(f, shimText(name, r, { tag, launchLog, ...(profile !== undefined ? { profile } : {}) }, unset));
      fs.chmodSync(f, 0o755);
    }
  }
  const writeRoots = profile !== undefined ? [real(p.dir), real(cacheDir), ...(opts.writeDirs ?? []).map(real)] : undefined;
  return { mode, tag, dir, ...(profile !== undefined ? { profile } : {}), binDir, launchLog, shims, cacheDir, prefix: profile !== undefined ? [SANDBOX_EXEC, "-f", profile] : [], ...(writeRoots !== undefined ? { writeRoots } : {}) };
}

/**
 * Could a process confined by `sb` have written `abs`? true when the cell is not confined by a write
 * policy (home / off mode: no proof either way) or the path's realpath (deepest existing ancestor, so a
 * removed entry or a symlinked watch dir resolves too) is below one of the profile's write roots (#304).
 */
export function cellCanWrite(sb: Pick<CellSandbox, "writeRoots"> | undefined, abs: string): boolean {
  const roots = sb?.writeRoots;
  if (roots === undefined) return true;
  const r = realish(abs);
  return roots.some((root) => r === root || r.startsWith(root + path.sep));
}

/** [cmd, args] for a confined exec. */
export function wrap(sb: CellSandbox | undefined, cmd: string, args: string[]): [string, string[]] {
  if (sb === undefined || sb.prefix.length === 0) return [cmd, args];
  return [sb.prefix[0]!, [...sb.prefix.slice(1), cmd, ...args]];
}

/** Launch-log line count: a builder launch must add at least one. */
export function launchCount(sb: CellSandbox): number {
  try {
    return fs.readFileSync(sb.launchLog, "utf8").split("\n").filter((l) => l.trim() !== "").length;
  } catch {
    return 0;
  }
}

/** HOME / XDG / TMPDIR / caches / agent config dirs for a cell. */
export function cellHomeEnv(home: string, tmp: string, cacheDir: string | undefined): Record<string, string> {
  return {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    TMPDIR: tmp,
    TMPPREFIX: path.join(tmp, "zsh"),
    CLAUDE_CODE_TMPDIR: tmp,
    CODEX_HOME: path.join(home, ".codex"),
    ...(cacheDir !== undefined
      ? { UV_CACHE_DIR: path.join(cacheDir, "uv"), npm_config_cache: path.join(cacheDir, "npm"), BUN_INSTALL_CACHE_DIR: path.join(cacheDir, "bun") }
      : {}),
  };
}

/** A full process env for a confined exec: the parent env minus scrubbed names, plus `over`. */
export function confinedEnv(over: Record<string, string>, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  for (const n of scrubNames(base)) delete out[n];
  delete out.CLAUDE_CONFIG_DIR;
  return { ...out, ...over };
}

// ------------------------------------------------------------------ credentials

export interface SeededAuth {
  /** Extra builder env (the claude token): never written to disk by the harness. */
  env: Record<string, string>;
  notes: string[];
}

interface ClaudeOauth { accessToken?: string; expiresAt?: number }

function claudeOauth(realHome: string): ClaudeOauth | undefined {
  if (process.platform === "darwin") {
    try {
      const raw = execFileSync("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] });
      const o = (JSON.parse(raw) as { claudeAiOauth?: ClaudeOauth }).claudeAiOauth;
      if (o?.accessToken !== undefined) return o;
    } catch {
      /* fall through to the file */
    }
  }
  try {
    const raw = fs.readFileSync(path.join(realHome, ".claude", ".credentials.json"), "utf8");
    return (JSON.parse(raw) as { claudeAiOauth?: ClaudeOauth }).claudeAiOauth;
  } catch {
    return undefined;
  }
}

/**
 * Seed the logins a builder agent needs into its cell home, reading the real
 * ones and never writing them. `wallMs` is the build's wall bound: a token that
 * expires sooner gets a note.
 */
export function seedAuth(agent: string, mode: SandboxMode, home: string, o: { realHome?: string; env?: NodeJS.ProcessEnv; wallMs?: number; now?: number } = {}): SeededAuth {
  const realHome = o.realHome ?? os.homedir();
  const env = o.env ?? process.env;
  const now = o.now ?? Date.now();
  const out: SeededAuth = { env: {}, notes: [] };
  if (mode === "off") return out;
  if (process.platform === "darwin" && (mode === "seatbelt" || agent === "agy")) {
    // Keychain search follows HOME: link the login keychains read-only (the policy denies writes through it).
    const lib = path.join(home, "Library");
    fs.mkdirSync(lib, { recursive: true });
    const src = path.join(realHome, KEYCHAINS_REL);
    if (fs.existsSync(src) && !fs.existsSync(path.join(lib, "Keychains"))) fs.symlinkSync(src, path.join(lib, "Keychains"));
  }
  if (agent === "claude") {
    if (env.CLAUDE_CODE_OAUTH_TOKEN !== undefined && env.CLAUDE_CODE_OAUTH_TOKEN !== "") {
      out.notes.push("claude: CLAUDE_CODE_OAUTH_TOKEN from the environment");
    } else {
      const oauth = claudeOauth(realHome);
      if (oauth?.accessToken === undefined) out.notes.push("claude: no login found (keychain 'Claude Code-credentials' or ~/.claude/.credentials.json); the builder will not be signed in");
      else {
        out.env.CLAUDE_CODE_OAUTH_TOKEN = oauth.accessToken;
        const left = oauth.expiresAt !== undefined ? oauth.expiresAt - now : undefined;
        if (left !== undefined && left <= 0) out.notes.push("claude: the stored access token has expired; run claude once to refresh it");
        else if (left !== undefined && o.wallMs !== undefined && left < o.wallMs) out.notes.push(`claude: the access token expires in ${Math.round(left / 60_000)} min, before the ${Math.round(o.wallMs / 60_000)} min wall`);
      }
    }
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  }
  if (agent === "codex") {
    const codexHome = path.join(home, ".codex");
    fs.mkdirSync(codexHome, { recursive: true });
    const src = path.join(env.CODEX_HOME ?? path.join(realHome, ".codex"), "auth.json");
    try {
      const auth = JSON.parse(fs.readFileSync(src, "utf8")) as { tokens?: { refresh_token?: string } };
      // A blank refresh token: a refresh inside the cell can never rotate the real login.
      if (auth.tokens !== undefined && typeof auth.tokens === "object") auth.tokens.refresh_token = "";
      const dst = path.join(codexHome, "auth.json");
      fs.writeFileSync(dst, JSON.stringify(auth), { mode: 0o600 });
    } catch {
      out.notes.push(`codex: no readable auth.json at ${src}; the builder will not be signed in`);
    }
  }
  return out;
}

/** Remove the seeded login copies from a cell HOME once the builder is done (the claude token never touched disk). */
export function unseedAuth(home: string): void {
  fs.rmSync(path.join(home, ".codex", "auth.json"), { force: true });
}

// ------------------------------------------------------------------ violations

export interface Violation {
  process: string;
  operation: string;
  target: string;
  count: number;
}

const DENY_RE = /^(?:(\d+) duplicate reports? for )?Sandbox: (.+?)\((\d+)\) deny\(\d+\) (\S+) (.*)$/;

/** Parse `log stream --style ndjson` output into denials carrying `tag`. */
export function parseViolations(ndjson: string, tag: string): Violation[] {
  const by = new Map<string, Violation>();
  for (const line of ndjson.split("\n")) {
    if (!line.startsWith("{")) continue;
    let msg: string;
    try {
      msg = String((JSON.parse(line) as { eventMessage?: unknown }).eventMessage ?? "");
    } catch {
      continue;
    }
    const [first, ...rest] = msg.split("\n");
    if (!rest.join("\n").trim().endsWith(tag) && !msg.endsWith(tag)) continue;
    const m = DENY_RE.exec((first ?? "").trim());
    if (m === null) continue;
    const proc = m[2]!;
    const key = `${proc}\u0000${m[4]}\u0000${m[5]}`;
    const n = m[1] !== undefined ? Number(m[1]) : 1;
    const v = by.get(key);
    if (v !== undefined) v.count += n;
    else by.set(key, { process: proc, operation: m[4]!, target: m[5]!.trim(), count: n });
  }
  return [...by.values()];
}

export interface ViolationWatch {
  stop(): Promise<Violation[]>;
}

/**
 * Stream the kernel's sandbox denials for one tag into `file`. Best effort:
 * resolves with no watch when `log` is unavailable.
 */
export async function watchViolations(tag: string, file: string, o: { readyMs?: number } = {}): Promise<ViolationWatch | undefined> {
  if (process.platform !== "darwin" || !fs.existsSync("/usr/bin/log")) return undefined;
  fs.writeFileSync(file, "");
  const out = fs.openSync(file, "a");
  let child: ChildProcess;
  try {
    child = spawn("/usr/bin/log", ["stream", "--style", "ndjson", "--predicate", `eventMessage ENDSWITH "${tag}"`], { stdio: ["ignore", out, "ignore"] });
  } catch {
    fs.closeSync(out);
    return undefined;
  }
  // Ready once `log` printed its "Filtering the log data" header.
  const deadline = Date.now() + (o.readyMs ?? 5000);
  while (Date.now() < deadline && fs.statSync(file).size === 0 && child.exitCode === null) await new Promise((r) => setTimeout(r, 50));
  return {
    async stop(): Promise<Violation[]> {
      // Kernel reports reach the log a moment after the denial.
      await new Promise((r) => setTimeout(r, 1500));
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((r) => {
          const t = setTimeout(r, 2000);
          child.once("exit", () => {
            clearTimeout(t);
            r();
          });
        });
      }
      fs.closeSync(out);
      return parseViolations(fs.readFileSync(file, "utf8"), tag);
    },
  };
}

/**
 * What the cell home caught: global agent dirs (relative to HOME) that an
 * installer filled inside the cell. Each one is a write that, without the cell
 * HOME, would have landed in the real HOME.
 */
export function homeCatches(home: string, watch: readonly string[], top?: { before: readonly string[] }): string[] {
  const out: string[] = [];
  for (const w of watch) {
    if (!w.startsWith("~/")) continue;
    const d = path.join(home, w.slice(2));
    let n: number;
    try {
      n = fs.readdirSync(d).length;
    } catch {
      continue;
    }
    if (n > 0) out.push(`${w} (${n})`);
  }
  if (top !== undefined) {
    // A write to ~ itself (a dotfile, a new dir) is in no watch dir: list each new top-level entry.
    const had = new Set(top.before);
    let now: string[] = [];
    try {
      now = fs.readdirSync(home);
    } catch {
      /* no home */
    }
    for (const name of now.sort()) if (!had.has(name)) out.push(`~/${name}`);
  }
  return out;
}

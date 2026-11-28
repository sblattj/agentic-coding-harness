/**
 * `ach doctor` (issue #35): diagnose every adapter's environment WITHOUT
 * spending a token. Generalizes `ach preflight --agent kiro`
 * (src/adapters/kiro-preflight.ts) to all six agents plus the harness's own
 * config.
 *
 * Per agent: binary on PATH (+ `--version`), auth material, the requested
 * model, and MCP config. Kiro reuses the real ACP preflight handshake
 * (initialize -> session/new [-> session/set_model], never session/prompt), so
 * its checks are DEEP. The other four CLIs have no prompt-free handshake the
 * harness can drive, so their checks are SHALLOW: the binary ran, credential
 * material is present and well-formed, config files parse, MCP stdio commands
 * resolve on PATH. A shallow `verified` never claims the vendor accepted the
 * credential or that an MCP server starts — the detail text says which.
 *
 * HONESTY. Every check is `verified` / `failed` / `unproven` (the preflight
 * vocabulary). What the doctor cannot see offline (a macOS keychain login, an
 * unpriced model's cost) is `unproven`, never guessed. Secrets are never
 * printed: credential checks name the variable or file, never its value.
 */

import { constants as fsConstants, accessSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import { kiroPreflight, maskIdentity, type PreflightReceipt } from "../adapters/kiro-preflight.ts";
import { defaultSpawnFn, type SpawnFn } from "../adapters/shared.ts";
import {
  CdpSession,
  DEEP_TEXT_JS,
  KIRO_IDE_SELECTORS,
  KIRO_IDE_WRONG_ENDPOINT_HINT,
  READ_MODEL_JS,
  HISTORY_VIEW_JS,
  checkKiroIdeEndpoint,
  kiroIdeWrongEndpointMessage,
  endpointFrom,
  isLoopbackHost,
  listTargets,
  type CdpTarget,
  type KiroIdePickerState,
} from "../adapters/kiro-ide-cdp.ts";
import { createPricer, resolveAlias } from "../core/pricing.ts";
import { stateDir as defaultStateDir } from "../core/store.ts";
import { descriptorDirs, loadAgentDescriptors } from "../core/agent-descriptors.ts";
import { splitTemplate } from "../adapters/custom.ts";
import { AGENTS, HarnessError, isKnownAgent, type AgentName, type CanonicalTokenRecord } from "../core/types.ts";
import { homeDir } from "../core/home.ts";

/**
 * `skipped` (issue #216): the agent is not installed / not running and doctor
 * was asked about all agents, so there is nothing to check. Never fails the run.
 */
export type DoctorStatus = "verified" | "failed" | "unproven" | "skipped";
/** deep = observed over a real protocol exchange (kiro ACP); shallow = local evidence only. */
export type DoctorDepth = "deep" | "shallow";

export interface DoctorCheck {
  /** Agent name, or 'harness' for the harness's own config checks. */
  agent: string;
  name: string;
  status: DoctorStatus;
  depth: DoctorDepth;
  detail: string;
  /** Fix hint; present on every failed check. */
  hint?: string;
  ms: number;
  /** Present (and always "agents.d") when the check came from a #38 drop-in descriptor rather than a built-in AGENT. */
  source?: "agents.d";
}

export interface DoctorReport {
  /** False when any check failed (unproven does not fail). */
  ok: boolean;
  /** Always 0: the doctor never sends a prompt. Present so scripts can assert it. */
  promptsSent: 0;
  checks: DoctorCheck[];
  /** Agents with a binary that is present (not skipped), in report order. Additive (#216). */
  installed: string[];
  /** Agents reported `skipped` (not installed / not running). Additive (#216). */
  skipped: string[];
  /** Agents with at least one failed check, with the names of the failed checks ('harness' included). Additive (#216). */
  failing: Array<{ agent: string; checks: string[] }>;
}

export interface DoctorOptions {
  agents: readonly AgentName[];
  /** The environment to diagnose (PATH, HOME, credentials). Default process.env. */
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Harness state dir to probe. Default: env AGENTIC_CODING_HARNESS_STATE_DIR or ~/.agentic-coding-harness. */
  stateDir?: string;
  /** Model to validate for every requested agent. */
  model?: string;
  /** Per-spawn timeout for `<bin> --version`. */
  versionTimeoutMs?: number;
  /** Test seam for the kiro handshake. */
  kiroPreflightFn?: typeof kiroPreflight;
  /** kiro-ide: CDP host[:port] (--kiro-ide-cdp). Wins over kiroIdePort. */
  kiroIdeCdp?: string;
  /** kiro-ide: loopback CDP port (--kiro-ide-port). Default 9222. */
  kiroIdePort?: number;
  /** kiro-ide: Kiro executable (--kiro-ide-bin). */
  kiroIdeBin?: string;
  /**
   * All-agents mode (`ach doctor` with no --agent, #216): an agent whose binary is
   * not installed (kiro-ide: not running) is `skipped`, not `failed`, and the claude
   * auth row notes a default-config login instead of failing. Default false: an
   * explicitly requested agent that is missing still fails.
   */
  skipNotInstalled?: boolean;
}

export const INSTALL_HINT: Record<AgentName, string> = {
  claude: "install Claude Code (npm i -g @anthropic-ai/claude-code) or put `claude` on PATH",
  codex: "install the Codex CLI (npm i -g @openai/codex) or put `codex` on PATH",
  gemini: "install the Gemini CLI (npm i -g @google/gemini-cli) or put `gemini` on PATH",
  agy: "install the Antigravity CLI (its installer puts `agy` in ~/.local/bin) or put `agy` on PATH",
  opencode: "install opencode (npm i -g opencode-ai) or put `opencode` on PATH",
  null: "built-in offline adapter; no installation needed",
  kiro: "install kiro-cli or point KIRO_CLI_BIN at it",
  "kiro-ide": "install Kiro IDE (macOS: `brew install --cask kiro`) or pass --kiro-ide-bin",
  copilot: "install GitHub Copilot CLI (npm i -g @github/copilot) or point COPILOT_CLI_BIN at it",
  cursor: "install the Cursor CLI (brew install --cask cursor-cli) or point CURSOR_AGENT_BIN at cursor-agent",
  prime: "install Prime Agent (curl -fsSL https://app.primeintellect.ai/prime-agent/install.sh | sh; releases: https://github.com/PrimeIntellect-ai/prime-agent/releases/latest) or put `prime-agent` on PATH",
};

/** The binary each agent's adapter spawns, when it differs from the agent name. */
export const AGENT_BINARY: Partial<Record<AgentName, string>> = {
  prime: "prime-agent",
  cursor: "cursor-agent",
};

/** Credential env vars each adapter's CLI reads (mirrors PROVIDER_CREDENTIAL_ENV_VARS in adapters/shared.ts). */
const AUTH_ENV: Record<AgentName, string[]> = {
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["OPENAI_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  // The agy binary reads both (it warns "Both GOOGLE_API_KEY and GEMINI_API_KEY are set").
  agy: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  opencode: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY"],
  kiro: ["KIRO_API_KEY"],
  "kiro-ide": [],
  prime: ["PRIME_API_KEY"],
  copilot: ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
  cursor: ["CURSOR_API_KEY"],
  null: [],
};

/** Claude Code's own model aliases, resolved by the CLI at run time. */
const CLAUDE_CLI_ALIASES = new Set(["opus", "sonnet", "haiku", "opusplan", "default"]);

const MODEL_FAMILY: Partial<Record<AgentName, { re: RegExp; label: string }>> = {
  claude: { re: /^claude-/, label: "claude-*" },
  codex: { re: /^(gpt-|o\d|codex-)/, label: "gpt-* / o* / codex-*" },
  gemini: { re: /^gemini-/, label: "gemini-*" },
  agy: { re: /^gemini-/, label: "gemini-* (see `agy models`)" },
};

// ------------------------------------------------------------------ helpers

function homeOf(env: NodeJS.ProcessEnv): string {
  return env.HOME && env.HOME !== "" ? env.HOME : homeDir();
}

function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** `which`: the absolute path `cmd` resolves to on `pathVar`, or undefined. */
export function resolveOnPath(cmd: string, pathVar: string | undefined): string | undefined {
  if (cmd.includes("/")) return isExecutableFile(cmd) ? path.resolve(cmd) : undefined;
  for (const dir of (pathVar ?? "").split(path.delimiter)) {
    if (dir === "") continue;
    const p = path.join(dir, cmd);
    if (isExecutableFile(p)) return p;
  }
  return undefined;
}

function envSpawnFn(env: NodeJS.ProcessEnv): SpawnFn {
  return (command, args, opts) => defaultSpawnFn(command, args, { ...opts, env });
}

interface Captured {
  code: number | null;
  stdout: string;
  stderr: string;
}

function captureVersion(spawnFn: SpawnFn, command: string, cwd: string, timeoutMs: number): Promise<Captured> {
  return new Promise<Captured>((resolve) => {
    let child;
    try {
      child = spawnFn(command, ["--version"], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: null, stdout: "", stderr: err instanceof Error ? err.message : String(err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (c: string) => {
      stdout += c;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (c: string) => {
      stderr += c;
    });
    let settled = false;
    const done = (r: Captured): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try {
        child?.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      done({ code: null, stdout, stderr: `${stderr}\ntimed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();
    child.once("error", (err: Error) => done({ code: null, stdout, stderr: `${stderr}${err.message}` }));
    child.once("close", (code: number | null) => done({ code, stdout, stderr }));
  });
}

export function parseVersion(text: string): string | undefined {
  return /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(text)?.[1];
}

/** Why a credential env var is unusable, or undefined when it looks well-formed. Never echoes the value. */
function envVarProblem(value: string): string | undefined {
  if (value === "") return "is set but empty";
  if (/\s/.test(value)) return "contains whitespace (a stray newline or space from a paste?)";
  if (/^["'].*["']$/.test(value)) return "is wrapped in quotes";
  return undefined;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readJson(p: string): Promise<{ ok: true; value: unknown } | { ok: false; error: string } | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(p, "utf8");
  } catch {
    return undefined;
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    try {
      return { ok: true, value: JSON.parse(stripJsonComments(raw)) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

/** Remove // and /* *\/ comments outside strings (opencode.json allows JSONC). */
export function stripJsonComments(src: string): string {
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
    out += c;
    i++;
  }
  return out;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// ------------------------------------------------------------------ binary

const SKIP_NOT_INSTALLED = "skipped: agent not installed";

/** The rows after `binary`/`version` for an agent that is skipped as not installed. */
function skippedDependents(agent: string, depth: DoctorDepth, names: string[]): DoctorCheck[] {
  return names.map((name) => ({ agent, name, status: "skipped" as const, depth, detail: SKIP_NOT_INSTALLED, ms: 0 }));
}

async function checkBinary(
  agent: AgentName,
  command: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  timeoutMs: number,
  skipMissing = false,
): Promise<{ checks: DoctorCheck[]; resolved?: string }> {
  const t0 = Date.now();
  const resolved = resolveOnPath(command, env.PATH);
  if (!resolved && skipMissing) {
    return {
      checks: [
        { agent, name: "binary", status: "skipped", depth: "shallow", detail: `skipped (not installed): '${command}' not found on PATH`, hint: INSTALL_HINT[agent], ms: Date.now() - t0 },
        { agent, name: "version", status: "skipped", depth: "shallow", detail: SKIP_NOT_INSTALLED, ms: 0 },
      ],
    };
  }
  if (!resolved) {
    return {
      checks: [
        {
          agent,
          name: "binary",
          status: "failed",
          depth: "shallow",
          detail: `'${command}' not found on PATH`,
          hint: INSTALL_HINT[agent],
          ms: Date.now() - t0,
        },
        { agent, name: "version", status: "unproven", depth: "shallow", detail: "not attempted: no binary", ms: 0 },
      ],
    };
  }
  const r = await captureVersion(envSpawnFn(env), resolved, cwd, timeoutMs);
  const ms = Date.now() - t0;
  if (r.code !== 0) {
    const tail = maskIdentity((r.stderr.trim().split("\n").slice(-1)[0] ?? "").slice(0, 200));
    return {
      checks: [
        {
          agent,
          name: "binary",
          status: "failed",
          depth: "shallow",
          detail: `'${resolved} --version' exited ${r.code ?? "null"}${tail ? `: ${tail}` : ""}`,
          hint: `reinstall or repair the ${agent} CLI; ${INSTALL_HINT[agent]}`,
          ms,
        },
        { agent, name: "version", status: "unproven", depth: "shallow", detail: "not attempted: the binary did not run", ms: 0 },
      ],
      resolved,
    };
  }
  const v = parseVersion(r.stdout) ?? parseVersion(r.stderr);
  return {
    checks: [
      { agent, name: "binary", status: "verified", depth: "shallow", detail: `${resolved} (--version exited 0)`, ms },
      v
        ? { agent, name: "version", status: "verified", depth: "shallow", detail: v, ms: 0 }
        : {
            agent,
            name: "version",
            status: "unproven",
            depth: "shallow",
            detail: `could not parse a version out of '${maskIdentity(r.stdout.trim().slice(0, 80))}'`,
            ms: 0,
          },
    ],
    resolved,
  };
}

// ------------------------------------------------------------------ auth

/**
 * Evidence of a USABLE /login in the default Claude config (#216 review), or undefined.
 * `~/.claude/.credentials.json` must parse and hold claudeAiOauth.accessToken as a
 * non-empty string, and when `expiresAt` (epoch ms) is past it must also hold a non-empty refreshToken.
 * Otherwise `~/.claude.json` must hold oauthAccount with a non-empty string
 * accountUuid or emailAddress. An empty, malformed, expired or wrong-shape file is not a login.
 * Never returns a token value.
 */
export async function defaultClaudeLogin(home: string, now: number = Date.now()): Promise<string | undefined> {
  const credsPath = path.join(home, ".claude", ".credentials.json");
  const creds = await readJson(credsPath);
  if (creds?.ok && isObj(creds.value) && isObj(creds.value.claudeAiOauth)) {
    const o = creds.value.claudeAiOauth;
    const tokenOk = typeof o.accessToken === "string" && o.accessToken.trim() !== "";
    const exp = o.expiresAt;
    const expired = typeof exp === "number" && Number.isFinite(exp) && exp <= now;
    // Access tokens last hours and the CLI refreshes them, so an expired one with a refresh token is still a login.
    const refreshOk = typeof o.refreshToken === "string" && o.refreshToken.trim() !== "";
    if (tokenOk && !expired) return `${credsPath} holds an unexpired OAuth token`;
    if (tokenOk && refreshOk) return `${credsPath} holds an expired OAuth token with a refresh token (the CLI refreshes it)`;
  }
  const cfg = await readJson(path.join(home, ".claude.json"));
  if (cfg?.ok && isObj(cfg.value) && isObj(cfg.value.oauthAccount)) {
    const a = cfg.value.oauthAccount;
    const has = (k: string): boolean => typeof a[k] === "string" && (a[k] as string).trim() !== "";
    if (has("accountUuid") || has("emailAddress")) return "~/.claude.json records an OAuth account (token in the OS keychain, not checkable offline)";
  }
  return undefined;
}

async function checkAuth(agent: AgentName, env: NodeJS.ProcessEnv, allAgents = false): Promise<DoctorCheck> {
  const t0 = Date.now();
  const mk = (status: DoctorStatus, detail: string, hint?: string): DoctorCheck => ({
    agent,
    name: "auth",
    status,
    depth: "shallow",
    detail,
    ...(hint !== undefined ? { hint } : {}),
    ms: Date.now() - t0,
  });
  if (agent === "null") return mk("verified", "built-in offline adapter; no credentials required");
  const names = AUTH_ENV[agent];
  const broken: string[] = [];
  const good: string[] = [];
  for (const n of names) {
    const v = env[n];
    if (v === undefined) continue;
    const problem = envVarProblem(v);
    if (problem) broken.push(`${n} ${problem}`);
    else good.push(n);
  }
  if (broken.length > 0) {
    return mk("failed", broken.join("; "), `fix or unset ${broken.map((b) => b.split(" ")[0]).join(", ")}; the CLI would send the malformed value`);
  }
  const offline = "value not printed; acceptance by the vendor is not provable offline";
  if (good.length > 0) return mk("verified", `${good.join(", ")} present (${offline})`);

  const home = homeOf(env);
  switch (agent) {
    case "claude": {
      const defaultConfig = env.AGENTIC_CODING_HARNESS_DEFAULT_CLAUDE_CONFIG === "1";
      if (!defaultConfig) {
        // All-agents mode (#216): runs would still fail without the flag, but a working
        // /login in the default config means this is a flag choice, not a broken machine.
        // Warn (unproven, exit unaffected) and name the flag; no login anywhere still fails.
        if (allAgents) {
          const login = await defaultClaudeLogin(home);
          if (login !== undefined) {
            return mk(
              "unproven",
              `no ${names.join(" / ")} in env; the default Claude config has a usable login (${login}), but runs use a fresh per-run CLAUDE_CONFIG_DIR that cannot see it, so \`ach run\` is unauthenticated without --claude-default-config`,
              "pass --claude-default-config (env AGENTIC_CODING_HARNESS_DEFAULT_CLAUDE_CONFIG=1) to use that login, or set CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) / ANTHROPIC_API_KEY",
            );
          }
        }
        return mk(
          "failed",
          `no ${names.join(" / ")} in env, and runs use a fresh per-run CLAUDE_CONFIG_DIR that cannot see a /login session`,
          "set CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) or ANTHROPIC_API_KEY, or run with --claude-default-config (env AGENTIC_CODING_HARNESS_DEFAULT_CLAUDE_CONFIG=1)",
        );
      }
      const creds = path.join(home, ".claude", ".credentials.json");
      if (await exists(creds)) return mk("verified", `${creds} present (${offline})`);
      const cfg = await readJson(path.join(home, ".claude.json"));
      if (cfg?.ok && isObj(cfg.value) && cfg.value.oauthAccount !== undefined) {
        return mk("unproven", `~/.claude.json records an OAuth account; the token itself is in the OS keychain, which is not checkable offline`);
      }
      return mk(
        "unproven",
        "no env credential and no ~/.claude/.credentials.json; a macOS keychain login is not checkable offline",
        "if runs report 'Not logged in', run `claude` and /login, or set ANTHROPIC_API_KEY",
      );
    }
    case "codex": {
      const codexHome = env.CODEX_HOME && env.CODEX_HOME !== "" ? env.CODEX_HOME : path.join(home, ".codex");
      const p = path.join(codexHome, "auth.json");
      const r = await readJson(p);
      if (r === undefined) return mk("failed", `no OPENAI_API_KEY in env and no ${p}`, "run `codex login`, or set OPENAI_API_KEY");
      if (!r.ok) return mk("failed", `${p} does not parse: ${r.error}`, "re-run `codex login` to rewrite it");
      return mk("verified", `${p} present and parses (${offline})`);
    }
    case "gemini": {
      const gac = env.GOOGLE_APPLICATION_CREDENTIALS;
      if (gac !== undefined && gac !== "") {
        if (await exists(gac)) return mk("verified", `GOOGLE_APPLICATION_CREDENTIALS file present (${offline})`);
        return mk("failed", `GOOGLE_APPLICATION_CREDENTIALS points at a missing file`, "fix the path or unset GOOGLE_APPLICATION_CREDENTIALS");
      }
      const oauth = path.join(home, ".gemini", "oauth_creds.json");
      if (await exists(oauth)) return mk("verified", `${oauth} present (${offline})`);
      const adc = path.join(home, ".config", "gcloud", "application_default_credentials.json");
      if (await exists(adc)) return mk("verified", `gcloud application-default credentials present (${offline})`);
      return mk("failed", `no ${names.join(" / ")} in env, no GOOGLE_APPLICATION_CREDENTIALS, no ${oauth}`, "run `gemini` once and sign in, or set GEMINI_API_KEY");
    }
    case "agy": {
      // agy 1.5.x keeps its Google sign-in in the OS keychain (a generic
      // password item with account "antigravity" on macOS), not in a file
      // under ~/.gemini/antigravity-cli, so it is not checkable offline.
      return mk(
        "unproven",
        `no ${names.join(" / ")} in env; agy keeps its Google sign-in in the OS keychain, which is not checkable offline`,
        "if runs fail to authenticate, run `agy` once and sign in, or set GEMINI_API_KEY",
      );
    }
    case "opencode": {
      const dataHome = env.XDG_DATA_HOME && env.XDG_DATA_HOME !== "" ? env.XDG_DATA_HOME : path.join(home, ".local", "share");
      const p = path.join(dataHome, "opencode", "auth.json");
      const r = await readJson(p);
      if (r === undefined) {
        return mk("unproven", `no provider key in env and no ${p}; opencode may still use a keyless/local provider`, "run `opencode auth login` if runs fail to authenticate");
      }
      if (!r.ok) return mk("failed", `${p} does not parse: ${r.error}`, "re-run `opencode auth login`");
      const providers = isObj(r.value) ? Object.keys(r.value) : [];
      if (providers.length === 0) return mk("unproven", `${p} lists no providers`, "run `opencode auth login`");
      return mk("verified", `${p} lists provider(s) ${providers.join(", ")} (${offline})`);
    }
    case "prime": {
      // prime-agent authenticates via PRIME_API_KEY (handled above), a
      // `/login` record (interactive prime-agent) in ~/.prime/agent/auth.json, or a custom
      // provider with its own apiKey in ~/.prime/agent/models.json (e.g. a
      // local gateway). Values are never printed — only names.
      const dir = path.join(home, ".prime", "agent");
      const authFile = path.join(dir, "auth.json");
      const auth = await readJson(authFile);
      if (auth !== undefined && !auth.ok) return mk("failed", `${authFile} does not parse: ${auth.error}`, "run `prime-agent` and /login again to rewrite it");
      if (auth?.ok && isObj(auth.value) && Object.keys(auth.value).length > 0) {
        return mk("verified", `${authFile} holds credential(s) for ${Object.keys(auth.value).join(", ")} (${offline})`);
      }
      const modelsFile = path.join(dir, "models.json");
      const models = await readJson(modelsFile);
      if (models !== undefined && !models.ok) return mk("failed", `${modelsFile} does not parse: ${models.error}`, "fix the JSON in models.json");
      const providers = models?.ok && isObj(models.value) && isObj(models.value.providers) ? models.value.providers : {};
      const keyed = Object.entries(providers)
        .filter(([, v]) => isObj(v) && typeof v.apiKey === "string" && v.apiKey !== "")
        .map(([name]) => name);
      if (keyed.length > 0) return mk("verified", `${modelsFile} defines provider(s) with an apiKey: ${keyed.join(", ")} (${offline})`);
      return mk(
        "failed",
        `no PRIME_API_KEY in env, no credentials in ${authFile}, no provider apiKey in ${modelsFile}`,
        "run `prime-agent` and use /login, set PRIME_API_KEY, or add a provider with an apiKey to ~/.prime/agent/models.json",
      );
    }
    case "copilot": {
      // No token env var (handled above). Copilot CLI then falls back to a
      // stored `/login`, or to the gh CLI's login (observed, 1.0.93: with no
      // env token it authenticated as gh's active account). Neither is
      // checkable offline, and a login can still lack Copilot entitlement
      // ("Access denied by policy settings", observed), so nothing here is
      // `verified`.
      const byok = env.COPILOT_PROVIDER_BASE_URL;
      if (byok !== undefined && byok !== "") {
        return mk(
          "verified",
          "COPILOT_PROVIDER_BASE_URL set: bring-your-own-key provider, no GitHub login needed (Copilot AIU telemetry is absent under BYOK: run cost is n/a)",
        );
      }
      const ghDir = env.GH_CONFIG_DIR && env.GH_CONFIG_DIR !== "" ? env.GH_CONFIG_DIR : path.join(home, ".config", "gh");
      if (await exists(path.join(ghDir, "hosts.yml"))) {
        return mk(
          "unproven",
          `no token env var; ${path.join(ghDir, "hosts.yml")} shows a gh CLI login, which copilot falls back to (whether that account has Copilot access is not checkable offline)`,
          "if runs report 'Access denied by policy settings', the account has no Copilot access: see https://github.com/settings/copilot",
        );
      }
      return mk(
        "unproven",
        `no ${names.join(" / ")} in env and no gh CLI login found; a copilot /login stored in the OS keychain is not checkable offline`,
        "run `copilot login`, set COPILOT_GITHUB_TOKEN, or run `gh auth login`",
      );
    }
    case "cursor":
      // No CURSOR_API_KEY (handled above). A `cursor-agent login` is stored by
      // the CLI; `cursor-agent status` prints "Not logged in" with exit 0
      // (observed, 2026.10.01), but doctor sends nothing and spawns nothing
      // for auth, so a stored login is not checkable here.
      return mk(
        "unproven",
        `no ${names.join(" / ")} in env; a stored \`cursor-agent login\` is not checkable offline (\`cursor-agent status\` says "Not logged in" when there is none)`,
        "run `cursor-agent login` or set CURSOR_API_KEY; `ach run --agent cursor` runs the same status check and fails fast with a specific error",
      );
    case "kiro":
      // Kiro's real auth check is the preflight's `kiro-cli whoami`; this path
      // only runs when the binary is missing.
      return mk("unproven", "not attempted: `kiro-cli whoami` needs the binary");
    case "kiro-ide":
      // The IDE holds its own signed-in session; checkKiroIde reports it. This
      // path is never reached from runDoctor (it dispatches to checkKiroIde).
      return mk("unproven", "not attempted: Kiro IDE sign-in is observed over CDP (see the `chat` row)");
  }
}

// ------------------------------------------------------------------ model

function isPriced(model: string): boolean {
  const pricer = createPricer();
  const rec: CanonicalTokenRecord = { model, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const usd = pricer.price(rec);
  pricer.drainWarnings();
  return Number.isFinite(usd);
}

function checkModel(agent: AgentName, model: string | undefined): DoctorCheck {
  const base = { agent, name: "model", depth: "shallow" as const, ms: 0 };
  if (model === undefined) {
    return { ...base, status: "unproven", detail: "no --model given; the CLI's own default model is used (not checkable offline)" };
  }
  if (agent === "claude" && CLAUDE_CLI_ALIASES.has(model.toLowerCase())) {
    return { ...base, status: "verified", detail: `'${model}' is a Claude Code alias, resolved by the CLI; cost is priced from the transcript's concrete model id` };
  }
  if (agent === "opencode" && !model.includes("/")) {
    return { ...base, status: "failed", detail: `'${model}' is not provider/model`, hint: "opencode models are 'provider/model', e.g. anthropic/claude-sonnet-4" };
  }
  if (agent === "copilot") {
    // The Copilot service resolves the model; cost is the CLI's AIU telemetry,
    // never the pricing table, so "not in the table" says nothing here.
    return { ...base, status: "unproven", detail: `'${model}' is resolved by the Copilot service (not checkable offline); cost comes from AIU telemetry, not the pricing table` };
  }
  if (agent === "cursor") {
    // Cursor resolves the model server-side (`cursor-agent models`); a cost is the
    // CLI's stated figure, else computed only when the model is in the pricing table.
    return { ...base, status: "unproven", detail: `'${model}' is resolved by Cursor (not checkable offline); cost is the CLI's stated figure, else computed from tokens only if the model is in the pricing table` };
  }
  const alias = resolveAlias(model);
  const family = MODEL_FAMILY[agent];
  if (family && !family.re.test(alias)) {
    return { ...base, status: "failed", detail: `'${model}' is not a ${agent} model (expected ${family.label})`, hint: `pass a ${family.label} model, or use the adapter that serves '${model}'` };
  }
  if (isPriced(model)) return { ...base, status: "verified", detail: `'${model}' (alias '${alias}') is in the pricing table` };
  return {
    ...base,
    status: "unproven",
    detail: `'${model}' (alias '${alias}') is not in the pricing table: the CLI may accept it, but run cost would be n/a`,
    hint: "add the model to src/core/pricing-data.json, or check the spelling",
  };
}

// ------------------------------------------------------------------ mcp

export interface McpServerDecl {
  name: string;
  command?: string;
  remote?: boolean;
}

export interface McpScan {
  files: string[];
  problems: string[];
  servers: Array<McpServerDecl & { file: string }>;
}

function serversFromJsonMap(map: unknown): McpServerDecl[] {
  if (!isObj(map)) return [];
  return Object.entries(map).map(([name, v]) => {
    if (!isObj(v)) return { name };
    if (typeof v.command === "string") return { name, command: v.command };
    if (Array.isArray(v.command) && typeof v.command[0] === "string") return { name, command: v.command[0] };
    // agy's ~/.gemini/config/mcp_config.json names a remote server `serverUrl` (observed, agy 1.5.13).
    if (typeof v.url === "string" || typeof v.httpUrl === "string" || typeof v.serverUrl === "string" || v.type === "remote") {
      return { name, remote: true };
    }
    return { name };
  });
}

/** Minimal `[mcp_servers.<name>]` / `command = "..."` scan of codex config.toml — not a TOML parser. */
export function scanCodexToml(src: string): McpServerDecl[] {
  const out: McpServerDecl[] = [];
  let current: McpServerDecl | undefined;
  for (const line of src.split("\n")) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      const m = /^mcp_servers\.("?)([^".]+)\1$/.exec(header[1]!.trim());
      current = m ? { name: m[2]! } : undefined;
      if (current) out.push(current);
      continue;
    }
    if (!current) continue;
    const cmd = /^\s*command\s*=\s*"([^"]*)"/.exec(line) ?? /^\s*command\s*=\s*'([^']*)'/.exec(line);
    if (cmd) current.command = cmd[1];
    if (/^\s*url\s*=/.test(line)) current.remote = true;
  }
  return out;
}

/** Exported for the desks Web API (GET /api/desks/mcps, #205): MCP server names the agent's own config declares. */
export async function scanMcp(agent: AgentName, env: NodeJS.ProcessEnv, cwd: string): Promise<McpScan> {
  const home = homeOf(env);
  const scan: McpScan = { files: [], problems: [], servers: [] };
  const jsonSource = async (file: string, key: string): Promise<void> => {
    const r = await readJson(file);
    if (r === undefined) return;
    scan.files.push(file);
    if (!r.ok) {
      scan.problems.push(`${file} does not parse: ${r.error}`);
      return;
    }
    const map = isObj(r.value) ? r.value[key] : undefined;
    for (const s of serversFromJsonMap(map)) scan.servers.push({ ...s, file });
  };
  switch (agent) {
    case "claude":
      await jsonSource(path.join(cwd, ".mcp.json"), "mcpServers");
      // User-scope servers are only visible to runs that use the default config.
      if (env.AGENTIC_CODING_HARNESS_DEFAULT_CLAUDE_CONFIG === "1") await jsonSource(path.join(home, ".claude.json"), "mcpServers");
      break;
    case "gemini":
      await jsonSource(path.join(home, ".gemini", "settings.json"), "mcpServers");
      await jsonSource(path.join(cwd, ".gemini", "settings.json"), "mcpServers");
      break;
    case "agy":
      // Antigravity's MCP servers (`agy mcp add`) live in ~/.gemini/config/mcp_config.json.
      await jsonSource(path.join(home, ".gemini", "config", "mcp_config.json"), "mcpServers");
      break;
    case "copilot": {
      // `copilot mcp` servers live in <COPILOT_HOME>/mcp-config.json
      // (copilot --help: "config from ~/.copilot/mcp-config.json"); the
      // mcpServers key is UNVERIFIED against a populated file.
      const ch = env.COPILOT_HOME && env.COPILOT_HOME !== "" ? env.COPILOT_HOME : path.join(home, ".copilot");
      await jsonSource(path.join(ch, "mcp-config.json"), "mcpServers");
      break;
    }
    case "cursor":
      // Cursor CLI MCP servers: ~/.cursor/mcp.json (mcpServers key) is Cursor's
      // documented user config; UNVERIFIED against a populated file.
      await jsonSource(path.join(home, ".cursor", "mcp.json"), "mcpServers");
      await jsonSource(path.join(cwd, ".cursor", "mcp.json"), "mcpServers");
      break;
    case "prime":
      // `prime-agent mcp add` writes user servers to settings.json mcpServers
      // (observed, prime-agent 0.9.8).
      await jsonSource(path.join(home, ".prime", "agent", "settings.json"), "mcpServers");
      break;
    case "opencode": {
      const cfgHome = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME !== "" ? env.XDG_CONFIG_HOME : path.join(home, ".config");
      for (const f of [
        path.join(cfgHome, "opencode", "opencode.json"),
        path.join(cfgHome, "opencode", "opencode.jsonc"),
        path.join(cwd, "opencode.json"),
        path.join(cwd, "opencode.jsonc"),
      ]) {
        await jsonSource(f, "mcp");
      }
      break;
    }
    case "codex": {
      const codexHome = env.CODEX_HOME && env.CODEX_HOME !== "" ? env.CODEX_HOME : path.join(home, ".codex");
      const file = path.join(codexHome, "config.toml");
      let raw: string | undefined;
      try {
        raw = await fs.readFile(file, "utf8");
      } catch {
        raw = undefined;
      }
      if (raw !== undefined) {
        scan.files.push(file);
        for (const s of scanCodexToml(raw)) scan.servers.push({ ...s, file });
      }
      break;
    }
    case "kiro":
    case "kiro-ide":
      break;
  }
  for (const s of scan.servers) {
    if (s.remote) continue;
    if (s.command === undefined) {
      scan.problems.push(`server '${s.name}' in ${s.file} has no command or url`);
      continue;
    }
    if (!resolveOnPath(s.command, env.PATH)) {
      scan.problems.push(`server '${s.name}' in ${s.file}: command '${s.command}' not found on PATH`);
    }
  }
  return scan;
}

async function checkMcp(agent: AgentName, env: NodeJS.ProcessEnv, cwd: string): Promise<DoctorCheck> {
  const t0 = Date.now();
  const scan = await scanMcp(agent, env, cwd);
  const base = { agent, name: "mcp", depth: "shallow" as const };
  if (scan.problems.length > 0) {
    return {
      ...base,
      status: "failed",
      detail: scan.problems.join("; "),
      hint: "fix the config file, or install the MCP server command / put it on PATH",
      ms: Date.now() - t0,
    };
  }
  if (scan.servers.length === 0) {
    const where = scan.files.length > 0 ? scan.files.join(", ") : "no MCP config file found";
    return { ...base, status: "verified", detail: `no MCP servers configured (${where})`, ms: Date.now() - t0 };
  }
  const remote = scan.servers.filter((s) => s.remote).length;
  return {
    ...base,
    status: "verified",
    detail:
      `${scan.servers.length} server(s) in ${[...new Set(scan.servers.map((s) => s.file))].join(", ")}: config parses, ` +
      `stdio commands resolve on PATH${remote > 0 ? `, ${remote} remote url(s) not contacted` : ""}; startup not proven (no handshake)`,
    ms: Date.now() - t0,
  };
}

// ------------------------------------------------------------------ kiro

const KIRO_HINTS: Record<string, string> = {
  auth: "run `kiro-cli login`, or set KIRO_API_KEY",
  agent: "pass a --kiro-agent that exists (see availableModes)",
  model: "pass a --model from the handshake's availableModels",
  modelAck: "the CLI did not acknowledge session/set_model; pick an offered model",
  mcp: "an MCP server failed to start; check its command and env",
  extraArgs: "remove the extra args that are not on the gateway allowlist",
};

async function checkKiro(opts: Required<Pick<DoctorOptions, "env" | "cwd" | "versionTimeoutMs">> & DoctorOptions): Promise<DoctorCheck[]> {
  const env = opts.env;
  const command = env.KIRO_CLI_BIN && env.KIRO_CLI_BIN !== "" ? env.KIRO_CLI_BIN : "kiro-cli";
  const t0 = Date.now();
  const resolved = resolveOnPath(command, env.PATH);
  if (!resolved && opts.skipNotInstalled) {
    return [
      { agent: "kiro", name: "binary", status: "skipped", depth: "shallow", detail: `skipped (not installed): '${command}' not found on PATH`, hint: INSTALL_HINT.kiro, ms: Date.now() - t0 },
      { agent: "kiro", name: "version", status: "skipped", depth: "shallow", detail: SKIP_NOT_INSTALLED, ms: 0 },
      ...skippedDependents("kiro", "shallow", ["auth", "model", "mcp"]),
    ];
  }
  if (!resolved) {
    const out: DoctorCheck[] = [
      { agent: "kiro", name: "binary", status: "failed", depth: "shallow", detail: `'${command}' not found on PATH`, hint: INSTALL_HINT.kiro, ms: Date.now() - t0 },
      { agent: "kiro", name: "version", status: "unproven", depth: "shallow", detail: "not attempted: no binary", ms: 0 },
    ];
    const envAuth = await checkAuth("kiro", env);
    out.push(envAuth);
    const m = checkModel("kiro", opts.model);
    out.push(opts.model === undefined ? m : { ...m, status: "unproven", detail: "not attempted: kiro models are proven by the ACP handshake, which needs the binary", ms: 0 });
    out.push({ agent: "kiro", name: "mcp", status: "unproven", depth: "shallow", detail: "not attempted: MCP startup is observed over the ACP handshake", ms: 0 });
    return out;
  }
  const preflight = opts.kiroPreflightFn ?? kiroPreflight;
  const receipt: PreflightReceipt = await preflight({
    command: resolved,
    spawnFn: envSpawnFn(env),
    cwd: opts.cwd,
    kiro: { transport: "acp" },
    ...(opts.model !== undefined ? { model: opts.model } : {}),
  });
  const out: DoctorCheck[] = [];
  for (const c of receipt.checks) {
    if (c.name === "extraArgs") continue; // doctor forwards none
    const name = c.name === "executable" ? "binary" : c.name;
    const check: DoctorCheck = { agent: "kiro", name, status: c.status, depth: "deep", detail: c.detail, ms: c.ms };
    if (c.status === "failed") check.hint = name === "binary" ? INSTALL_HINT.kiro : (KIRO_HINTS[name] ?? "see `ach preflight --agent kiro`");
    out.push(check);
  }
  // A malformed KIRO_API_KEY is worth flagging even if whoami passed via another profile.
  const envAuth = await checkAuth("kiro", env);
  if (envAuth.status === "failed") out.push({ ...envAuth, name: "authEnv" });
  return out;
}

// ------------------------------------------------------------------ kiro-ide (#110)

export interface KiroIdeDoctorOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** host:port of the CDP endpoint; default 127.0.0.1:9222. */
  endpoint?: string;
  /** Kiro IDE executable; default per platform. */
  bin?: string;
  platform?: NodeJS.Platform;
  fetchTimeoutMs?: number;
  /** All-agents mode (#216): Kiro IDE not installed / not running (CDP port free or owned by another app) is `skipped`, not `failed`. */
  skipNotRunning?: boolean;
}

const KIRO_IDE_LAUNCH_HINT =
  "launch Kiro with --remote-debugging-port=9222 --user-data-dir=~/.local/state/ach-kiro-ide/profile, or run `ach run --agent kiro-ide` which launches it";

export function kiroIdeDefaultBin(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | undefined {
  if (platform === "darwin") return "/Applications/Kiro.app/Contents/MacOS/Kiro";
  if (platform === "win32") return path.join(env.LOCALAPPDATA ?? "", "Programs", "Kiro", "Kiro.exe"); // UNVERIFIED path
  return resolveOnPath("kiro", env.PATH); // UNVERIFIED on linux
}

async function plistVersion(bin: string): Promise<string | undefined> {
  const plistPath = path.join(path.dirname(bin), "..", "Info.plist");
  try {
    // Kiro ships a binary plist; plutil reads both binary and XML.
    const { stdout } = await promisify(execFile)("plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plistPath], { timeout: 2000 });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Evaluates `expr` in every execution context of `target`; returns the non-error values. */
async function kiroIdeEvalTarget<T>(target: CdpTarget, expr: string, timeoutMs: number): Promise<Array<T | undefined>> {
  const session = await CdpSession.connect(target, { timeoutMs });
  try {
    await session.enableRuntime();
    await session.settleContexts();
    return (await session.evaluateEach<T>(expr)).filter((r) => r.error === undefined).map((r) => r.value);
  } finally {
    session.close();
  }
}

/** Like kiroIdeEvalTarget, but keeps the per-context errors so a caller can tell "not found" from "could not look". */
async function kiroIdeEvalTargetAll<T>(target: CdpTarget, expr: string, timeoutMs: number): Promise<Array<{ value?: T; error?: string }>> {
  const session = await CdpSession.connect(target, { timeoutMs });
  try {
    await session.enableRuntime();
    await session.settleContexts();
    return (await session.evaluateEach<T>(expr)).map((r) => ({ value: r.value, error: r.error }));
  } finally {
    session.close();
  }
}

/** True when any chat target shows the history view (no input, "Session History", New session button). Never clicks. */
async function chatShowsHistoryView(targets: CdpTarget[], timeoutMs: number): Promise<boolean> {
  for (const t of targets) {
    try {
      if ((await kiroIdeEvalTarget<boolean>(t, HISTORY_VIEW_JS, timeoutMs)).some((v) => v === true)) return true;
    } catch {
      /* unreadable target: not the history view */
    }
  }
  return false;
}

/** True when the chat pane is an empty chat ("Let's build"). Unreadable counts as not empty. */
async function paneIsEmptyChat(target: CdpTarget, timeoutMs: number): Promise<boolean> {
  try {
    const texts = await kiroIdeEvalTarget<string>(target, "document.body.innerText", timeoutMs);
    return texts.some((v) => typeof v === "string" && v.includes("Let's build"));
  } catch {
    return false;
  }
}

/**
 * Doctor rows for the `kiro-ide` agent (drives the Kiro IDE desktop app over CDP).
 * Read-only: evaluates text/selector probes only, never sends input.
 * `DoctorCheck.agent` is a plain string, so rows carry `agent: "kiro-ide"` with
 * no cast. `runDoctor` dispatches here for `--agent kiro-ide`.
 */
export async function checkKiroIde(opts: KiroIdeDoctorOptions): Promise<DoctorCheck[]> {
  const env = opts.env;
  const platform = opts.platform ?? process.platform;
  const endpoint = opts.endpoint ?? endpointFrom(undefined, 9222);
  const timeoutMs = opts.fetchTimeoutMs ?? 3000;
  const host = endpoint.replace(/:\d+$/, "");
  const loopback = isLoopbackHost(host);
  const mk = (name: string, status: DoctorStatus, detail: string, t0: number, hint?: string): DoctorCheck => ({
    agent: "kiro-ide",
    name,
    status,
    depth: "deep",
    detail,
    ...(hint !== undefined ? { hint } : {}),
    ms: Date.now() - t0,
  });
  const out: DoctorCheck[] = [];

  // binary
  let t0 = Date.now();
  const bin = opts.bin ?? env.KIRO_IDE_BIN ?? kiroIdeDefaultBin(platform, env);
  const binOk = bin !== undefined && bin !== "" && isExecutableFile(bin);
  if (!binOk && loopback && opts.skipNotRunning) {
    return [
      mk("binary", "skipped", `skipped (not installed): Kiro IDE not found at ${bin ?? "(no default for this platform)"}`, t0, "install Kiro IDE (macOS: `brew install --cask kiro`) or pass --kiro-ide-bin"),
      ...["cdp", "signed-in", "chat", "model"].map((n) => mk(n, "skipped", SKIP_NOT_INSTALLED, Date.now())),
    ];
  }
  let version: string | undefined;
  if (binOk && platform === "darwin") version = await plistVersion(bin);
  if (binOk) {
    out.push(mk("binary", "verified", `${bin}${version ? ` (Kiro ${version})` : ""}`, t0));
  } else {
    const detail = `Kiro IDE not found at ${bin ?? "(no default for this platform)"}`;
    out.push(
      loopback
        ? mk("binary", "failed", detail, t0, "install Kiro IDE (macOS: `brew install --cask kiro`) or pass --kiro-ide-bin")
        : mk("binary", "unproven", `${detail}; attach mode, the IDE runs elsewhere`, t0),
    );
  }
  const binaryIndex = 0;

  // cdp
  t0 = Date.now();
  let cdpOk = false;
  let wrongEndpoint = false;
  try {
    const verdict = await checkKiroIdeEndpoint(endpoint, { timeoutMs });
    if (verdict.kind === "other") {
      wrongEndpoint = true;
      out.push(
        mk(
          "cdp",
          opts.skipNotRunning ? "skipped" : "failed",
          opts.skipNotRunning ? `skipped (not running): ${kiroIdeWrongEndpointMessage(endpoint, verdict.product)}` : kiroIdeWrongEndpointMessage(endpoint, verdict.product),
          t0,
          KIRO_IDE_WRONG_ENDPOINT_HINT,
        ),
      );
    } else {
      const ideVersion = verdict.kiroVersion;
      cdpOk = true;
      out.push(mk("cdp", "verified", `${endpoint} reachable${ideVersion ? ` (Kiro/${ideVersion})` : ""}`, t0));
      // Version fallback: no plist version (non-darwin or unreadable) -> report the running IDE's version on the binary row.
      if (ideVersion && !version) out[binaryIndex] = { ...out[binaryIndex]!, detail: `${out[binaryIndex]!.detail} (running IDE: Kiro ${ideVersion})` };
    }
  } catch (e) {
    const why = `${endpoint} unreachable: ${e instanceof Error ? e.message : String(e)}`;
    out.push(opts.skipNotRunning ? mk("cdp", "skipped", `skipped (not running): ${why}`, t0, KIRO_IDE_LAUNCH_HINT) : mk("cdp", "failed", why, t0, KIRO_IDE_LAUNCH_HINT));
  }
  if (!loopback) {
    out.push(
      mk(
        "cdp-exposure",
        "unproven",
        `CDP endpoint host '${host}' is not loopback: CDP is remote code execution on the IDE host`,
        Date.now(),
        "tunnel it (ssh -L / port-forward) and never expose the debugging port beyond loopback",
      ),
    );
  }
  if (!cdpOk) {
    const why = wrongEndpoint ? "endpoint is not Kiro IDE" : "CDP unreachable";
    const st: DoctorStatus = opts.skipNotRunning ? "skipped" : "unproven";
    out.push(mk("signed-in", st, `not attempted: ${why}`, Date.now()));
    out.push(mk("chat", st, `not attempted: ${why}`, Date.now()));
    out.push(mk("model", st, `not attempted: ${why}`, Date.now()));
    return out;
  }

  // targets
  let targets: CdpTarget[] = [];
  let listErr: string | undefined;
  try {
    targets = await listTargets(endpoint, { timeoutMs });
  } catch (e) {
    listErr = e instanceof Error ? e.message : String(e);
  }
  const chatTargets = targets.filter((t) => t.url.includes(KIRO_IDE_SELECTORS.chatTargetUrl));
  const page = targets.find((t) => t.type === "page" && t.url.includes(KIRO_IDE_SELECTORS.workbenchUrl));

  // signed-in
  t0 = Date.now();
  let signedOut = false;
  if (listErr !== undefined) {
    out.push(mk("signed-in", "unproven", `could not list targets: ${listErr}`, t0));
  } else if (!page) {
    out.push(
      chatTargets.length > 0
        ? mk("signed-in", "verified", "chat target present (no workbench page to read)", t0)
        : mk("signed-in", "unproven", "no Kiro workbench window (window closed?); ach reopens one at run time", t0),
    );
  } else {
    try {
      const text = (await kiroIdeEvalTarget<string>(page, DEEP_TEXT_JS, timeoutMs)).filter((v): v is string => typeof v === "string").join(" | ");
      if (text.includes("By signing in")) {
        signedOut = true;
        out.push(mk("signed-in", "failed", "Kiro shows the sign-in screen", t0, "sign in once for this profile: open Kiro with the same --user-data-dir and complete sign-in"));
      } else if (/Kiro (Free|Pro|Power)/.test(text) || chatTargets.length > 0) {
        out.push(mk("signed-in", "verified", /Kiro (Free|Pro|Power)[^|]*/.exec(text)?.[0]?.trim() ?? "chat target present", t0));
      } else {
        out.push(mk("signed-in", "unproven", "no sign-in screen and no plan status text seen", t0));
      }
      if (text.includes("Skip All")) {
        out.push(mk("onboarding", "unproven", "onboarding screen is showing; ach dismisses it at run time", Date.now()));
      }
    } catch (e) {
      out.push(mk("signed-in", "unproven", `could not read the workbench: ${e instanceof Error ? e.message : String(e)}`, t0));
    }
  }

  // chat
  t0 = Date.now();
  if (chatTargets.length === 0) {
    out.push(mk("chat", "failed", `no chat target (url containing '${KIRO_IDE_SELECTORS.chatTargetUrl}') among ${targets.length} targets`, t0, "open a workspace folder in Kiro and wait for the chat panel to load"));
    out.push(mk("model", "unproven", "not attempted: no chat target", Date.now()));
  } else {
    const probe = `!!document.querySelector(${JSON.stringify(KIRO_IDE_SELECTORS.chatInput)})`;
    let found = false;
    let historyView = false;
    let foundTarget: CdpTarget | undefined;
    let lastErr: string | undefined;
    for (const t of chatTargets) {
      try {
        if ((await kiroIdeEvalTarget<boolean>(t, probe, timeoutMs)).some((v) => v === true)) {
          found = true;
          foundTarget = t;
          break;
        }
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      }
    }
    if (found) out.push(mk("chat", "verified", `chat input '${KIRO_IDE_SELECTORS.chatInput}' present`, t0));
    else if (lastErr !== undefined) out.push(mk("chat", "unproven", `could not probe the chat target: ${lastErr}`, t0));
    // The sign-in screen can replace the chat UI, so a missing input there is not selector drift.
    else if (signedOut) out.push(mk("chat", "unproven", "not attempted: Kiro is signed out", t0));
    else if (await chatShowsHistoryView(chatTargets, timeoutMs)) {
      // Every session tab is closed: the history view has no input by design. Read-only: doctor clicks nothing.
      historyView = true;
      out.push(mk("chat", "unproven", `Session History is showing with no open session, so the chat input is absent; \`ach run\` opens a new session`, t0));
    } else out.push(mk("chat", "failed", `chat target present but '${KIRO_IDE_SELECTORS.chatInput}' not found: selectors no longer match this Kiro IDE version`, t0, "Kiro's UI changed; update KIRO_IDE_SELECTORS in src/adapters/kiro-ide-cdp.ts"));
    // model (issue #160): reads the picker's label only. It never opens the popup, since
    // doctor sends nothing and changes nothing.
    t0 = Date.now();
    if (signedOut) {
      out.push(mk("model", "unproven", "not attempted: Kiro is signed out", t0));
    } else if (foundTarget === undefined) {
      out.push(
        mk(
          "model",
          "unproven",
          historyView
            ? "not attempted: Session History is showing with no open session (no chat input or model picker); `ach run` opens one"
            : found
              ? "not attempted: no chat target"
              : "not attempted: the chat input was not found",
          t0,
        ),
      );
    } else {
      try {
        const results = await kiroIdeEvalTargetAll<KiroIdePickerState | null>(foundTarget, READ_MODEL_JS, timeoutMs);
        const label = results.map((r) => r.value).find((v) => v && typeof v === "object" && v.trigger && typeof v.label === "string" && v.label !== "")?.label;
        const evalError = results.find((r) => r.error !== undefined)?.error;
        if (label) out.push(mk("model", "verified", `picker shows '${label}'`, t0));
        else if (evalError !== undefined) out.push(mk("model", "unproven", `could not read the model picker: ${evalError}`, t0));
        else if (await paneIsEmptyChat(foundTarget, timeoutMs)) {
          // Seen live once right after sign-in: an empty chat with no picker for 30+ s; cause unknown, did not recur.
          out.push(mk("model", "unproven", "the model picker is not shown on this empty chat yet; re-run doctor, or re-check after a prompt if it persists", t0));
        } else {
          out.push(
            mk(
              "model",
              "failed",
              `chat input present but the model picker ('${KIRO_IDE_SELECTORS.modelTrigger}' / '${KIRO_IDE_SELECTORS.modelLabel}') not found: selectors no longer match this Kiro IDE version`,
              t0,
              "Kiro's UI changed; update KIRO_IDE_SELECTORS in src/adapters/kiro-ide-cdp.ts",
            ),
          );
        }
      } catch (e) {
        out.push(mk("model", "unproven", `could not probe the chat target: ${e instanceof Error ? e.message : String(e)}`, t0));
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ harness

async function checkStateDir(dir: string): Promise<DoctorCheck> {
  const t0 = Date.now();
  const probe = path.join(dir, `.doctor-probe-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(probe, "ok");
    await fs.unlink(probe);
    return { agent: "harness", name: "stateDir", status: "verified", depth: "shallow", detail: `${dir} is writable`, ms: Date.now() - t0 };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));
    return {
      agent: "harness",
      name: "stateDir",
      status: "failed",
      depth: "shallow",
      detail: `${dir} is not writable (${code})`,
      hint: "fix its permissions, or set AGENTIC_CODING_HARNESS_STATE_DIR to a writable directory",
      ms: Date.now() - t0,
    };
  }
}

function checkPricing(): DoctorCheck {
  const t0 = Date.now();
  const base = { agent: "harness" as const, name: "pricing", depth: "shallow" as const };
  try {
    const flagships = ["claude-sonnet-4", "gpt-5", "gemini-2.5-pro"];
    const missing = flagships.filter((m) => !isPriced(m));
    if (missing.length > 0) {
      return { ...base, status: "failed", detail: `pricing table cannot price ${missing.join(", ")}`, hint: "the embedded price table is damaged; reinstall the harness", ms: Date.now() - t0 };
    }
    // claude-3-haiku prices ONLY via the bundled LiteLLM extract
    // (src/core/pricing-data.json), so it tells extract from fallback.
    if (!isPriced("claude-3-haiku")) {
      return { ...base, status: "failed", detail: "bundled LiteLLM extract is unavailable", hint: "reinstall the harness", ms: Date.now() - t0 };
    }
    return {
      ...base,
      status: "verified",
      detail: "pricing table loads (embedded fallback + bundled LiteLLM extract)",
      ms: Date.now() - t0,
    };
  } catch (err) {
    return { ...base, status: "failed", detail: `pricing table failed to load: ${err instanceof Error ? err.message : String(err)}`, hint: "reinstall the harness", ms: Date.now() - t0 };
  }
}

type EnvRule = "num" | "int" | "posint" | "flag" | "string" | "secret" | readonly string[];
const HARNESS_ENV: Record<string, EnvRule> = {
  COST_MODE: ["auto", "calculate", "display"],
  PRICING_STALE_DAYS: "int",
  TZ: "string",
  PROJECT_ALIASES: "string",
  BUDGET_ALERTS: "string",
  WARN_THRESHOLDS: "string",
  WARN_COOLDOWN_H: "num",
  PLAN: ["pro", "max5", "max20", "custom"],
  PLAN_WINDOW_TOKENS: "num",
  PLAN_WINDOW_USD: "num",
  PLAN_WINDOW_MESSAGES: "num",
  QUOTA_CLAUDE_FILE: "string",
  QUOTA_CODEX_DIR: "string",
  NULL_EXIT: ["error", "timeout", "budget_exceeded"],
  NULL_TURNS: "posint",
  STATE_DIR: "string",
  HTTP_TOKEN: "secret",
  BUDGET_USD: "num",
  MAX_TURNS: "int",
  WALL_MS: "num",
  IDLE_MS: "num",
  DEFAULT_CLAUDE_CONFIG: "flag",
  GATEWAY: "flag",
  ROOT: "string",
  MAX_JOBS: "posint",
  MAX_OUTPUT_BYTES: "posint",
  ALLOW_EXTRA_ARGS: "string",
  SOURCE: "string",
  SOURCE_TOKEN: "secret",
  SOURCE_MODE: ["poll", "sse", "ws"],
  SOURCE_POLL_MS: "posint",
  SOURCE_MERGE: ["state", "only"],
};
const PREFIX = "AGENTIC_CODING_HARNESS_";

export function checkHarnessEnv(env: NodeJS.ProcessEnv): DoctorCheck[] {
  const base = { agent: "harness" as const, name: "env", depth: "shallow" as const, ms: 0 };
  const out: DoctorCheck[] = [];
  const ok: string[] = [];
  for (const key of Object.keys(env).filter((k) => k.startsWith(PREFIX)).sort()) {
    const short = key.slice(PREFIX.length);
    const value = env[key] ?? "";
    const rule = HARNESS_ENV[short];
    if (rule === undefined) {
      out.push({ ...base, status: "unproven", detail: `${key} is not a variable the harness reads (typo?)`, hint: `known: ${Object.keys(HARNESS_ENV).map((k) => PREFIX + k).join(", ")}` });
      continue;
    }
    const n = Number(value);
    let problem: string | undefined;
    if (rule === "num" && !(value.trim() !== "" && Number.isFinite(n) && n >= 0)) problem = `expects a non-negative number, got '${value}'`;
    else if (rule === "int" && !(value.trim() !== "" && Number.isInteger(n) && n >= 0)) problem = `expects a non-negative integer, got '${value}'`;
    else if (rule === "posint" && !(Number.isInteger(n) && n > 0)) problem = `expects a positive integer, got '${value}'`;
    else if (Array.isArray(rule) && !rule.includes(value)) problem = `expects one of ${rule.join("|")}, got '${value}'`;
    else if ((rule === "string" || rule === "secret") && value.trim() === "") problem = "is set but empty";
    if (problem) {
      out.push({ ...base, status: "failed", detail: `${key} ${problem}`, hint: `fix or unset ${key}` });
    } else if (rule === "flag" && value !== "1") {
      out.push({ ...base, status: "unproven", detail: `${key} is '${value}'; only '1' turns it on, so it is OFF` });
    } else {
      ok.push(key);
    }
  }
  if (ok.length > 0 || out.length === 0) {
    out.unshift({ ...base, status: "verified", detail: ok.length > 0 ? `well-formed: ${ok.join(", ")}` : `no ${PREFIX}* overrides set` });
  }
  return out;
}

// ------------------------------------------------------------------ entry

export async function runDoctor(options: DoctorOptions): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const versionTimeoutMs = options.versionTimeoutMs ?? 10_000;
  const state =
    options.stateDir ??
    (env.AGENTIC_CODING_HARNESS_STATE_DIR && env.AGENTIC_CODING_HARNESS_STATE_DIR !== ""
      ? env.AGENTIC_CODING_HARNESS_STATE_DIR
      : path.join(homeOf(env), ".agentic-coding-harness"));

  const checks: DoctorCheck[] = [await checkStateDir(state), checkPricing(), ...checkHarnessEnv(env)];

  // Agents run concurrently; the report keeps the requested order.
  const perAgent = await Promise.all(
    options.agents.map(async (agent): Promise<DoctorCheck[]> => {
      if (agent === "null") return [{ agent, name: "runtime", status: "verified", depth: "shallow", detail: "built-in offline adapter; no binary, auth or MCP required", ms: 0 }];
      if (agent === "kiro-ide") {
        return checkKiroIde({
          env,
          cwd,
          endpoint: endpointFrom(options.kiroIdeCdp, options.kiroIdePort ?? 9222),
          ...(options.kiroIdeBin !== undefined ? { bin: options.kiroIdeBin } : {}),
          ...(options.skipNotInstalled ? { skipNotRunning: true } : {}),
        });
      }
      if (agent === "kiro") return checkKiro({ ...options, env, cwd, versionTimeoutMs });
      const bin = await checkBinary(agent, agent === "copilot" && env.COPILOT_CLI_BIN ? env.COPILOT_CLI_BIN : agent === "cursor" && env.CURSOR_AGENT_BIN ? env.CURSOR_AGENT_BIN : (AGENT_BINARY[agent] ?? agent), env, cwd, versionTimeoutMs, options.skipNotInstalled === true);
      if (bin.checks[0]?.status === "skipped") return [...bin.checks, ...skippedDependents(agent, "shallow", ["auth", "model", "mcp"])];
      return [...bin.checks, await checkAuth(agent, env, options.skipNotInstalled === true), checkModel(agent, options.model), await checkMcp(agent, env, cwd)];
    }),
  );
  for (const list of perAgent) checks.push(...list);
  return { ok: checks.every((c) => c.status !== "failed"), promptsSent: 0, checks, ...summarizeChecks(checks) };
}

/**
 * Who is installed, who was skipped, who fails (#216). An agent is skipped when its
 * `binary` row (kiro-ide: or `cdp` row) is `skipped`; `harness` rows are not agents.
 */
export function summarizeChecks(checks: readonly DoctorCheck[]): Pick<DoctorReport, "installed" | "skipped" | "failing"> {
  const order: string[] = [];
  for (const c of checks) if (!order.includes(c.agent)) order.push(c.agent);
  const installed: string[] = [];
  const skipped: string[] = [];
  const failing: Array<{ agent: string; checks: string[] }> = [];
  for (const agent of order) {
    const rows = checks.filter((c) => c.agent === agent);
    const failed = rows.filter((c) => c.status === "failed").map((c) => c.name);
    if (failed.length > 0) failing.push({ agent, checks: failed });
    if (agent === "harness") continue;
    if (rows.some((c) => (c.name === "binary" || c.name === "cdp") && c.status === "skipped")) skipped.push(agent);
    else installed.push(agent);
  }
  return { installed, skipped, failing };
}

/** `installed: a, b · skipped: x, y · failing: opencode (mcp)`; empty groups are omitted-as-`none`. */
export function formatSummaryLine(r: Pick<DoctorReport, "installed" | "skipped" | "failing">): string {
  const list = (xs: string[]): string => (xs.length > 0 ? xs.join(", ") : "none");
  const failing = r.failing.length > 0 ? r.failing.map((f) => `${f.agent} (${f.checks.join(", ")})`).join(", ") : "none";
  return `installed: ${list(r.installed)} · skipped: ${list(r.skipped)} · failing: ${failing}`;
}

export function formatDoctorTable(report: DoctorReport): string {
  const rows = report.checks;
  const w = {
    agent: Math.max(5, ...rows.map((r) => r.agent.length)) + 2,
    name: Math.max(5, ...rows.map((r) => r.name.length)) + 2,
    status: 10,
    depth: 9,
  };
  const indent = " ".repeat(w.agent + w.name + w.status + w.depth);
  const lines = [`${"AGENT".padEnd(w.agent)}${"CHECK".padEnd(w.name)}${"STATUS".padEnd(w.status)}${"DEPTH".padEnd(w.depth)}DETAIL`];
  for (const r of rows) {
    lines.push(`${r.agent.padEnd(w.agent)}${r.name.padEnd(w.name)}${r.status.padEnd(w.status)}${r.depth.padEnd(w.depth)}${r.detail}`);
    if (r.hint) lines.push(`${indent}hint: ${r.hint}`);
  }
  const failed = rows.filter((r) => r.status === "failed").length;
  const unproven = rows.filter((r) => r.status === "unproven").length;
  const skippedRows = rows.filter((r) => r.status === "skipped").length;
  lines.push("");
  lines.push(`ok ${String(report.ok)} · ${failed} failed · ${unproven} unproven${skippedRows > 0 ? ` · ${skippedRows} skipped` : ""} · prompts sent: ${report.promptsSent}`);
  if (report.installed !== undefined) lines.push(formatSummaryLine(report));
  lines.push("depth: deep = observed over a real handshake (kiro ACP); shallow = local evidence only (binary ran, credential present, config parses)");
  return lines.join("\n");
}

/** `ach doctor [--agent A] [--model M] [--cwd DIR] [--claude-default-config] [--json]`. Exit 0 iff no check failed (`skipped` rows never fail). */
export async function cmdDoctor(rest: string[]): Promise<number> {
  const args = parseArgs({
    args: rest,
    options: {
      agent: { type: "string" },
      model: { type: "string" },
      cwd: { type: "string" },
      "claude-default-config": { type: "boolean", default: false },
      "kiro-ide-cdp": { type: "string" },
      "kiro-ide-port": { type: "string" },
      "kiro-ide-bin": { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  const agent = args.values.agent;
  const catalog = loadAgentDescriptors({ dirs: descriptorDirs({ cwd: args.values.cwd ?? process.cwd(), stateDir: defaultStateDir() }) });
  if (agent !== undefined && !isKnownAgent(agent) && !catalog.descriptors.some((d) => d.descriptor.name === agent)) {
    throw new HarnessError(`unknown agent '${agent}' (expected one of: ${[...AGENTS, ...catalog.descriptors.map((d) => d.descriptor.name)].join(", ")})`, "UNKNOWN_AGENT");
  }
  if (args.values.model !== undefined && agent === undefined) {
    throw new HarnessError("doctor --model needs --agent (a model belongs to one adapter)", "USAGE");
  }
  let kiroIdePort: number | undefined;
  if (args.values["kiro-ide-port"] !== undefined) {
    const n = Number(args.values["kiro-ide-port"]);
    if (!Number.isInteger(n) || n <= 0 || n > 65535) throw new HarnessError(`--kiro-ide-port must be a port number (1-65535), got '${args.values["kiro-ide-port"]}'`, "USAGE");
    kiroIdePort = n;
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (args.values["claude-default-config"]) env.AGENTIC_CODING_HARNESS_DEFAULT_CLAUDE_CONFIG = "1";
  const report = await runDoctor({
    agents: agent !== undefined ? (isKnownAgent(agent) ? [agent] : []) : AGENTS.filter((a) => a !== "null"),
    skipNotInstalled: agent === undefined,
    env,
    cwd: args.values.cwd ?? process.cwd(),
    stateDir: defaultStateDir(),
    ...(args.values.model !== undefined ? { model: args.values.model } : {}),
    ...(args.values["kiro-ide-cdp"] !== undefined ? { kiroIdeCdp: args.values["kiro-ide-cdp"] } : {}),
    ...(kiroIdePort !== undefined ? { kiroIdePort } : {}),
    ...(args.values["kiro-ide-bin"] !== undefined ? { kiroIdeBin: args.values["kiro-ide-bin"] } : {}),
  });
  for (const { descriptor: d, file } of catalog.descriptors) {
    if (agent !== undefined && agent !== d.name) continue;
    report.checks.push({ agent: d.name, name: "descriptor", status: "verified", depth: "shallow", detail: `${file}: validated descriptor`, ms: 0, source: "agents.d" });
    if (d.launch) {
      let command: string | undefined;
      try { command = d.launch.shell ? "/bin/sh" : splitTemplate(d.launch.template)[0]; } catch { /* reported below */ }
      const resolved = command ? resolveOnPath(command, env.PATH) : undefined;
      report.checks.push({ agent: d.name, name: "binary", status: resolved ? "verified" : "failed", depth: "shallow", detail: resolved ? `${resolved}: executable present; not launched` : `template command '${command ?? "unknown"}' is not executable`, ...(resolved ? {} : { hint: "install the descriptor command or correct launch.template" }), ms: 0, source: "agents.d" });
      report.checks.push({ agent: d.name, name: "auth", status: "unproven", depth: "shallow", detail: "descriptor supplies no offline authentication probe", ms: 0, source: "agents.d" });
    }
    if (d.usageTap) {
      const tapPath = d.usageTap.path.replace(/^~(?=\/|$)/, homeOf(env));
      const present = await exists(tapPath);
      report.checks.push({ agent: d.name, name: "usageTap", status: present ? "verified" : "unproven", depth: "shallow", detail: present ? `${tapPath}: usage source present` : `${tapPath}: usage source not present yet`, ms: 0, source: "agents.d" });
    }
  }
  for (const issue of catalog.errors) report.checks.push({ agent: "harness", name: "descriptor", status: "failed", depth: "shallow", detail: JSON.stringify(issue), hint: "correct the invalid agents.d descriptor", ms: 0, source: "agents.d" });
  report.ok = report.checks.every((c) => c.status !== "failed");
  Object.assign(report, summarizeChecks(report.checks));
  process.stdout.write((args.values.json ? JSON.stringify(report, null, 2) : formatDoctorTable(report)) + "\n");
  return report.ok ? 0 : 1;
}

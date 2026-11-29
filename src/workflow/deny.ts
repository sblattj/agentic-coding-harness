import { COPILOT_BUILTIN_TOOLS } from "../adapters/copilot.ts";
import type { SandboxPolicy } from "../core/types.ts";
import type { Member } from "./config.ts";

export const PROBE_TOOL = "mcp__ach_workflow_probe__ping";
const exactTool = /^[A-Za-z][A-Za-z0-9_-]*$/;
const mcpEntry = /^(?:mcp__[A-Za-z0-9_*-]+(?:__[A-Za-z0-9_*-]+)?|mcp:[A-Za-z0-9_*-]+)$/;
const geminiTools = new Set([
  "run_shell_command", "read_file", "write_file", "replace", "list_directory", "glob",
  "grep_search", "web_fetch", "google_web_search", "save_memory", "write_todos",
]);

export type DenyPlan = {
  args: string[];
  sandbox?: SandboxPolicy;
  isolatedConfig?: "agy" | "gemini" | "copilot";
  geminiExcluded?: string[];
  /** The host was configured to expose no MCP tools. */
  noMcp?: boolean;
} | { blocked: string };

export function isMcpEntry(entry: string): boolean {
  return mcpEntry.test(entry) || /^[\w-]+\/\*$/.test(entry);
}

/** Claude's native name for an MCP deny entry; a glob has no exact name, so it relies on the empty MCP set. */
function claudeMcpName(entry: string): string[] {
  const whole = entry.replace(/__\*$/, "").replace(/\/\*$/, "");
  if (whole.includes("*")) return [];
  if (whole.startsWith("mcp__")) return [whole];
  return [`mcp__${whole.startsWith("mcp:") ? whole.slice(4) : whole}`];
}

const codexServerHeader = /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_-]+))/gm;
const codexServerDotted = /^[ \t]*mcp_servers[ \t]*\.[ \t]*(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_-]+))[ \t]*\./gm;
const codexServerName = /^[A-Za-z0-9_-]+$/;

/**
 * Codex merges `-c` overrides into its config, so `-c mcp_servers={}` leaves
 * the user's servers in place (measured live with codex-cli 0.166.0). Each
 * configured server is switched off by name instead. A config whose server
 * table cannot be read this way is reported as unenforceable.
 */
export function codexMcpOverrides(configToml: string | undefined): string[] | { blocked: string } {
  if (configToml === undefined) return [];
  const names = new Set<string>();
  for (const pattern of [codexServerHeader, codexServerDotted]) {
    for (const match of configToml.matchAll(pattern)) names.add(match[1] ?? match[2] ?? match[3]!);
  }
  if (names.size === 0 && /^[ \t]*mcp_servers\b/m.test(configToml)) {
    return { blocked: "codex cannot enforce MCP deny entries: config.toml defines mcp_servers in a form ach cannot read" };
  }
  const odd = [...names].find((name) => !codexServerName.test(name));
  if (odd !== undefined) return { blocked: `codex cannot enforce MCP deny entries: server name '${odd}' cannot be overridden with -c` };
  return [...names].sort().flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]);
}

export interface DenyContext {
  /** Text of the codex config.toml the child will read, if any. */
  codexConfig?: string;
}

export function planDeny(host: Member["host"], deny: string[], context: DenyContext = {}): DenyPlan {
  if (deny.length === 0) return { args: [] };
  const tools = deny.filter((entry) => !isMcpEntry(entry));
  const mcp = tools.length !== deny.length;
  const blocked = (entry: string): DenyPlan => ({ blocked: `${host} cannot enforce deny entry '${entry}'` });
  const malformed = tools.find((tool) => !exactTool.test(tool));
  if (malformed !== undefined) return blocked(malformed);

  switch (host) {
    case "claude":
      // The signed-in default config stays in use. An MCP entry drops every
      // MCP server (--strict-mcp-config with an empty set) and also lands in
      // Claude's own --disallowedTools list, so a server that slips back in
      // is still denied by name.
      return {
        args: [
          ...(mcp ? ["--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'] : []),
          "--permission-mode", "dontAsk",
        ],
        noMcp: mcp,
        sandbox: { disallowedTools: [...tools, ...deny.filter(isMcpEntry).flatMap(claudeMcpName)] },
      };
    case "codex": {
      if (tools.length) return blocked(tools[0]!);
      // Only MCP servers are switched off. Shell, web search and the
      // adapter's normal sandbox stay as they are. The adapter starts this
      // command in an empty workspace, so it has no project overrides.
      const overrides = codexMcpOverrides(context.codexConfig);
      if (!Array.isArray(overrides)) return overrides;
      return { args: ["--skip-git-repo-check", ...overrides], noMcp: true };
    }
    case "agy":
      if (tools.length) return blocked(tools[0]!);
      return {
        args: ["--disable-slash-commands", "--settings", JSON.stringify({
          permissions: { deny: ["mcp(*/*)", "command(*)", "read_url(*)", "execute_url(*)"] },
        })],
        noMcp: true,
        isolatedConfig: "agy",
        sandbox: { permissionMode: "plan" },
      };
    case "gemini": {
      const unsupported = tools.find((tool) => !geminiTools.has(tool));
      if (unsupported !== undefined) return blocked(unsupported);
      // Current Gemini CLI uses tools.exclude in settings, and the native MCP
      // allowlist flag. Its old --blocked-tools flag isn't universally present.
      return {
        args: ["--allowed-mcp-server-names=ach-workflow-no-server"],
        sandbox: { permissionMode: "plan" },
        noMcp: true,
        isolatedConfig: "gemini",
        geminiExcluded: tools,
      };
    }
    case "copilot": {
      const unsupported = tools.find((tool) => !COPILOT_BUILTIN_TOOLS.has(tool));
      if (unsupported !== undefined) return blocked(unsupported);
      return {
        args: ["--disable-builtin-mcps"],
        sandbox: { disallowedTools: tools, permissionMode: "plan" },
        isolatedConfig: "copilot",
        noMcp: true,
      };
    }
  }
}

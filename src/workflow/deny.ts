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

export function planDeny(host: Member["host"], deny: string[]): DenyPlan {
  if (deny.length === 0) return { args: [] };
  const tools = deny.filter((entry) => !isMcpEntry(entry));
  const mcp = tools.length !== deny.length;
  const blocked = (entry: string): DenyPlan => ({ blocked: `${host} cannot enforce deny entry '${entry}'` });
  const malformed = tools.find((tool) => !exactTool.test(tool));
  if (malformed !== undefined) return blocked(malformed);

  switch (host) {
    case "claude":
      return {
        args: [
          ...(mcp ? ["--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'] : []),
          "--permission-mode", "dontAsk",
        ],
        noMcp: mcp,
        sandbox: { disallowedTools: tools },
      };
    case "codex":
      if (tools.length) return blocked(tools[0]!);
      // Ignore provider-local MCP and plugin configuration. The adapter starts
      // this command in an empty workspace, so it has no project overrides.
      return {
        args: ["--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--sandbox", "read-only",
          "-c", "mcp_servers={}", "-c", "web_search=\"disabled\"", "--disable", "shell_tool"],
        noMcp: true,
      };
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

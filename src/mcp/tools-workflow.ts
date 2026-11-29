import { z } from "zod";
import type { McpServer } from "./contract.ts";
import { cancelWorkflow, startWorkflow } from "../cli/workflow.ts";
import { resolveWorkflowConfig, workflowConfigSchema } from "../workflow/config.ts";
import { readRun } from "../workflow/run.ts";

const runInput = workflowConfigSchema.pick({ runDir: true, mock: true, fixture: true, effort: true, wallMinutes: true }).extend({
  script: z.string().min(1).optional(),
  config: z.string().min(1).optional(),
  smokeDeny: z.boolean().optional(),
  strictDeny: z.boolean().optional(),
  smokeTool: z.string().min(1).optional(),
});
const lookupInput = z.strictObject({
  id: z.string(),
  config: z.string().min(1).optional(),
  runDir: z.string().min(1).optional(),
});

export function registerWorkflowTools(server: McpServer, explicitConfig?: string, entrypoint?: string): void {
  server.registerTool({
    name: "harness_workflow_run",
    description: "Start a trusted local JS or TS workflow in the background and return its ID and artifact directory.",
    inputSchema: z.toJSONSchema(runInput),
    async handler(args) {
      const { script, config, smokeDeny, strictDeny, smokeTool, ...flags } = runInput.parse(args);
      const run = await startWorkflow({ script, smokeDeny, strictDeny, ...(smokeTool ? { smokeTool } : {}) }, config ?? explicitConfig, flags, true, entrypoint);
      return { id: run.id, runDir: run.runDir };
    },
  });
  server.registerTool({
    name: "harness_workflow_status",
    description: "Read the run snapshot with phase, member states, timings, and exit code.",
    inputSchema: z.toJSONSchema(lookupInput),
    async handler(args) {
      const { id, config, runDir } = lookupInput.parse(args);
      return readRun(resolveWorkflowConfig(config ?? explicitConfig, runDir === undefined ? {} : { runDir }).runDir, id);
    },
  });
  server.registerTool({
    name: "harness_workflow_cancel",
    description: "Cancel a workflow and wait for it to stop its active adapters.",
    inputSchema: z.toJSONSchema(lookupInput),
    async handler(args) {
      const { id, config, runDir } = lookupInput.parse(args);
      return cancelWorkflow(resolveWorkflowConfig(config ?? explicitConfig, runDir === undefined ? {} : { runDir }).runDir, id);
    },
  });
}

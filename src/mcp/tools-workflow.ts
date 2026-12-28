import { z } from "zod";
import type { McpServer } from "./contract.ts";
import { cancelWorkflow, dryRun, planWorkflow, startWorkflow } from "../cli/workflow.ts";
import { resolveWorkflowConfig, workflowConfigSchema } from "../workflow/config.ts";
import { withLife } from "../workflow/live.ts";
import { readRunWithLife } from "../workflow/run.ts";

const runInput = workflowConfigSchema.pick({
  runDir: true, mock: true, fixture: true, effort: true, wallMinutes: true,
  modelSet: true, files: true, attach: true, access: true, check: true, apiKeys: true,
}).extend({
  prompt: z.string().min(1).optional().describe("send this text unchanged to every model, with no script"),
  models: z.array(z.string().min(1)).min(1).optional().describe("host:model[@effort][@<n>m], or a name that fits exactly one model"),
  judge: z.string().min(1).optional().describe("the judge model, or off"),
  dryRun: z.boolean().optional().describe("return the models and every setting with its source; ask no model"),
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
    description: "Send one prompt to several models, or start a trusted local JS or TS workflow, in the background. Returns its ID and artifact directory.",
    inputSchema: z.toJSONSchema(runInput),
    async handler(args) {
      const { script, prompt, models, judge, dryRun: onlyPlan, config, smokeDeny, strictDeny, smokeTool, ...flags } = runInput.parse(args);
      const options = { script, smokeDeny, strictDeny, ...(prompt === undefined ? {} : { prompt }), ...(smokeTool ? { smokeTool } : {}) };
      const request = { ...(models ? { models } : {}), ...(judge ? { judge } : {}) };
      if (onlyPlan) {
        const { settings, lookups } = await planWorkflow(options, config ?? explicitConfig, flags, request);
        return { ...dryRun(settings), lookups };
      }
      const run = await startWorkflow(options, config ?? explicitConfig, flags, true, entrypoint, request);
      return { id: run.id, runDir: run.runDir, ...(run.warnings ? { warnings: run.warnings } : {}) };
    },
  });
  server.registerTool({
    name: "harness_workflow_status",
    description: "Read the run snapshot with phase, member states, timings, and exit code. Until it ends, `live` says whether the worker is alive and when each member last printed something.",
    inputSchema: z.toJSONSchema(lookupInput),
    async handler(args) {
      const { id, config, runDir } = lookupInput.parse(args);
      const { run, life } = readRunWithLife(resolveWorkflowConfig(config ?? explicitConfig, runDir === undefined ? {} : { runDir }).runDir, id);
      return withLife(run, life);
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

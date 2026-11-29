import type { WorkflowApi } from "../src/workflow/run.ts";

export default async function smoke({ phase, agent }: WorkflowApi) {
  phase("Vote");
  await agent("Reply with exactly one word: yes or no. Is 2+2=4?", {
    schema: { vote: ["yes", "no"] },
    deny: ["mcp:ach_workflow_probe"],
  });
}

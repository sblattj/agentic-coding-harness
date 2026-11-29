import type { WorkflowApi } from "../src/workflow/run.ts";

const question = "Should a small team review its shared project checklist weekly or monthly?";
const recommendation = { enum: ["weekly", "monthly"] };
const proposalSchema = {
  type: "object",
  properties: { recommendation, rationale: { type: "string", minLength: 1 } },
  required: ["recommendation", "rationale"],
  additionalProperties: false,
};
const objectionSchema = {
  type: "object",
  properties: { objection: { type: "string", minLength: 1 } },
  required: ["objection"],
  additionalProperties: false,
};

export default async function reviewChecklist({ phase, agent, judge }: WorkflowApi) {
  phase("Propose");
  const proposed = await agent(`${question}\nReturn JSON with recommendation ("weekly" or "monthly") and rationale.`, { schema: proposalSchema });
  const leading = proposed.tally.fields.recommendation?.[0]?.value;
  if (typeof leading !== "string") throw new Error("There is no valid proposal to attack");

  phase("Attack");
  const objections = await agent(
    `Question: ${question}\nLeading proposal: ${leading}\nFind a flaw in it. Return JSON with one nonempty objection field.`,
    { schema: objectionSchema },
  );
  const validAnswers = (step: typeof proposed) => Object.fromEntries(
    Object.entries(step.members).filter(([, member]) => member.state === "done")
      .map(([id, member]) => [id, member.value]),
  );

  phase("Judge");
  await judge([
    question,
    "Assess the leading recommendation and the objections. Give a final recommendation and describe the disagreements, naming members.",
    JSON.stringify({
      proposals: validAnswers(proposed),
      tally: proposed.tally,
      chosenAnswer: leading,
      objections: validAnswers(objections),
    }),
  ].join("\n\n"));
}

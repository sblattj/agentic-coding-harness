import { readFileSync } from "node:fs";
import { join } from "node:path";
import { answerFile } from "./config.ts";
import type { Tally } from "./answers.ts";
import type { MemberResult, WorkflowRun, WorkflowStep } from "./run.ts";

function escape(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]!);
}
const ms = (value: number | undefined): string => value === undefined ? "—" : (value / 1000).toFixed(3) + " s";
const count = (value: number | undefined): string => value === undefined ? "—" : String(value);

export function smokeTable(step: WorkflowStep): string {
  return [
    "Deny smoke",
    "Member\tVerdict\tEvidence",
    ...Object.entries(step.members).map(([id, member]) =>
      [id, member.smoke ?? member.state, member.smokeEvidence ?? member.reason ?? ""].join("\t")),
  ].join("\n");
}

function text(path: string): string {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "";
  }
}

function usageRow(label: string, result: MemberResult): string {
  const tokens = result.tokens;
  return `<tr><th scope="row">${escape(label)}</th><td>${escape(result.smoke ?? result.state)}</td>
    <td>${count(tokens.input)}</td><td>${count(tokens.output)}</td><td>${count(tokens.cacheRead)}</td>
    <td>${count(tokens.cacheWrite)}</td><td>${count(tokens.reasoning)}</td><td>${ms(result.elapsedMs)}</td></tr>`;
}

function renderStep(run: WorkflowRun, step: WorkflowStep): string {
  const directory = join(run.runDir, `step-${step.number}`);
  const serialized = text(join(directory, "tally.json"));
  const tally = serialized ? JSON.parse(serialized) as Tally : undefined;
  const answers = Object.entries(step.members);
  const choices = Object.entries(tally?.fields ?? {}).map(([field, groups]) =>
    `<h3>${escape(field)}</h3><ul>${groups.map(({ value, count, members }) =>
      `<li><code>${escape(JSON.stringify(value))}</code> · ${count} · ${escape(members.join(", "))}</li>`).join("")}</ul>`).join("");
  return `<section>
    <h2>Step ${step.number}${step.phase ? ` · ${escape(step.phase)}` : ""}${step.kind === "smoke" ? " · Deny smoke" : ""}</h2>
    ${step.error ? `<p class="error">${escape(step.error)}</p>` : ""}
    <details><summary>Panel prompt</summary><pre>${escape(text(join(directory, "prompt.txt")))}</pre></details>
    <div class="scroll"><table><thead><tr>
      <th>Member</th><th>State</th><th>Input</th><th>Output</th><th>Cache read</th><th>Cache write</th><th>Reasoning</th><th>Wall time</th>
    </tr></thead><tbody>${answers.map(([id, result]) => usageRow(id, result)).join("")}
    ${step.judge ? usageRow(`Judge · ${step.judge.member.host}:${step.judge.member.model}`, step.judge) : ""}</tbody></table></div>
    ${step.kind === "smoke" ? `<pre>${escape(smokeTable(step))}</pre>` : `<h3>Agreement and disagreement</h3>
    ${choices || "<p>No valid answers were tallied.</p>"}
    <p>Invalid · ${escape(tally?.invalid.join(", ") || "none")}<br>Timed out · ${escape(tally?.timedOut.join(", ") || "none")}</p>`}
    ${answers.map(([id, result]) => `<details><summary>${escape(id)} raw answer</summary>
      ${result.reason ? `<p>${escape(result.reason)}</p>` : ""}
      <pre>${escape(text(join(directory, "answers", answerFile(result.member) + ".md")))}</pre></details>`).join("")}
    ${step.judge ? `<h3>Judge</h3><pre>${escape(text(join(directory, "judge.md")))}</pre>` : ""}
  </section>`;
}

export function reportHtml(run: WorkflowRun): string {
  const phases = run.steps.map((step) => renderStep(run, step)).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Workflow comparison</title>
<style>
:root{color-scheme:light dark;font-family:system-ui,sans-serif;line-height:1.55;--paper:#fbfcfd;--ink:#192836;--muted:#526479;--line:#d7e0e9;--panel:#fff}
@media(prefers-color-scheme:dark){:root{--paper:#14202c;--ink:#e9f0f7;--muted:#b2c1d0;--line:#435467;--panel:#1b2a38}}
body{margin:0;background:var(--paper);color:var(--ink)}main{max-width:68rem;margin:auto;padding:clamp(1rem,4vw,3rem)}
h1,h2,h3{line-height:1.2}h1{font-size:clamp(2rem,5vw,3.5rem);margin:.2em 0}h3{font-size:1rem}
header p,section p{color:var(--muted)}section{border:1px solid var(--line);border-radius:.7rem;padding:clamp(1rem,3vw,1.6rem);margin:1.1rem 0;background:var(--panel)}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums;margin:.75rem 0}
th,td{text-align:left;white-space:nowrap;border-bottom:1px solid var(--line);padding:.52rem}thead{color:var(--muted)}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--paper);padding:.8rem;border-radius:.4rem}details{margin:.45rem 0}summary{cursor:pointer}
</style></head><body><main>
<header><h1>Workflow comparison</h1><p>${escape(run.script ?? "Deny smoke")} · ${escape(run.state)} · ${ms(run.finishedAt === undefined ? undefined : run.finishedAt - run.createdAt)}</p></header>
${run.error ? `<pre>${escape(run.error)}</pre>` : ""}${phases}
</main></body></html>\n`;
}

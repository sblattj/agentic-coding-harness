import { readFileSync } from "node:fs";
import { join } from "node:path";
import { answerFile, memberId } from "./config.ts";
import type { Tally } from "./answers.ts";
import { savedFolder } from "./live.ts";
import { filesCount, filesNote } from "./saved-files.ts";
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

/** "gpt-6.2-sol, medium (host record)": what the host's own data says answered. */
export function observedText(result: MemberResult): string {
  const seen = result.observed;
  if (seen === undefined) return "-";
  if (seen.models.length === 0) return seen.source;
  const others = seen.others?.map(({ model, webSearches: n }) => `${model}${n ? ` (${n} web search${n === 1 ? "" : "es"})` : ""}`) ?? [];
  const answering = seen.models.filter((model) => !seen.others?.some((other) => other.model === model));
  const effort = seen.efforts?.length ? `, ${seen.efforts.join(", ")}` : seen.effortSource === "not reported" ? ", effort not reported" : "";
  const models = answering.length ? answering : ["model not reported"];
  return `${models.join(", ")}${effort} (${seen.source}${seen.effortSource === "host record" && seen.source !== "host record" ? "; effort from the host record" : ""})${others.length ? `, also ${others.join(", ")}` : ""}${seen.mismatch ? " · not the model asked for" : ""}`;
}

/** Paths under the run folder, each part escaped for a relative link. */
const link = (...parts: string[]): string => parts.flatMap((part) => part.split("/")).map(encodeURIComponent).join("/");
const size = (bytes: number): string => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function collectedFiles(step: WorkflowStep, result: MemberResult): string {
  const { collected } = result;
  if (collected === undefined) return "";
  const url = (path: string) => escape(link(`step-${step.number}`, "files", answerFile(result.member), path));
  const bytesOf = new Map(collected.files.map(({ path, bytes }) => [path, bytes]));
  const list = (paths: readonly string[]) => paths.length ? `<ul>${paths.map((path) =>
    `<li><a href="${url(path)}">${escape(path)}</a> · ${size(bytesOf.get(path) ?? 0)}</li>`).join("")}</ul>` : "";
  return `<h4>${escape(memberId(result.member))} · ${collected.files.length} file${collected.files.length === 1 ? "" : "s"}</h4>
    ${collected.main ? `<p>Main result</p>${list(collected.main)}${collected.extras?.length
      ? `<details><summary>Extras · ${filesCount(collected.extras.length)}</summary>${list(collected.extras)}</details>` : ""}`
      : `${collected.mainFrom === "unknown" ? "<p>Main result: not clear, so this is every file.</p>" : ""}${list(collected.files.map(({ path }) => path))}`}
    <div class="pictures">${collected.files.filter(({ picture }) => picture).map(({ path }) =>
      `<a href="${url(path)}"><img loading="lazy" src="${url(path)}" alt="${escape(path)}"></a>`).join("")}</div>
    ${collected.skipped.length ? `<p>Left out · ${collected.skipped.map(({ path, reason }) => `${escape(path)} (${escape(reason)})`).join(", ")}</p>` : ""}`;
}

function checksTable(step: WorkflowStep): string {
  const checked = Object.entries(step.members).filter(([, { check }]) => check !== undefined);
  if (checked.length === 0) return "";
  return `<details><summary>First check · ${checked.filter(([, { check }]) => check!.passed).length} of ${checked.length} passed</summary>
    <div class="scroll"><table><thead><tr><th>Member</th><th>Result</th><th>Kind</th><th>Input</th><th>Output</th><th>Wall time</th></tr></thead><tbody>${checked.map(([id, { check }]) =>
      `<tr><th scope="row">${escape(id)}</th><td class="wrap">${check!.passed ? "passed" : escape(`failed: ${check!.reason}`)}</td><td>${check!.picture ? "read a code from a picture" : "send back a code"}</td><td>${count(check!.tokens.input)}</td><td>${count(check!.tokens.output)}</td><td>${ms(check!.elapsedMs)}</td></tr>`).join("")}</tbody></table></div>
    <p>These tokens are not in the table above.</p></details>`;
}

function usageRow(label: string, result: MemberResult): string {
  const tokens = result.tokens;
  return `<tr><th scope="row">${escape(label)}</th><td>${escape(result.smoke ?? result.state)}</td>
    <td>${escape(result.member.effort)}, ${result.member.wallMinutes} min</td><td class="wrap">${escape(observedText(result))}</td>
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
  const exact = ({ answerFiles }: MemberResult): string => answerFiles ? `<p><a href="${escape(link(answerFiles.raw))}">The model's exact answer</a></p>` : "";
  /** Without the list of files below it: the report has its own. */
  const answerOf = (result: MemberResult): string => {
    const answer = text(join(directory, "answers", answerFile(result.member) + ".md"));
    const note = result.answerFiles && result.collected ? filesNote(result.collected, savedFolder(run, step, result)) : "";
    return note !== "" && answer.endsWith(note) ? answer.slice(0, -note.length) : answer;
  };
  return `<section>
    <h2>Step ${step.number}${step.phase ? ` · ${escape(step.phase)}` : ""}${step.kind === "smoke" ? " · Deny smoke" : ""}</h2>
    ${step.error ? `<p class="error">${escape(step.error)}</p>` : ""}
    <details><summary>Panel prompt</summary><pre>${escape(text(join(directory, "prompt.txt")))}</pre></details>
    <div class="scroll"><table><thead><tr>
      <th>Member asked</th><th>State</th><th>Effort, limit</th><th>Observed</th><th>Input</th><th>Output</th><th>Cache read</th><th>Cache write</th><th>Reasoning</th><th>Wall time</th>
    </tr></thead><tbody>${answers.map(([id, result]) => usageRow(id, result)).join("")}
    ${step.judge ? usageRow(`Judge · ${step.judge.member.host}:${step.judge.member.model}`, step.judge) : ""}</tbody></table></div>
    ${checksTable(step)}
    ${step.kind === "smoke" ? `<pre>${escape(smokeTable(step))}</pre>` : `<h3>Agreement and disagreement</h3>
    ${choices || "<p>No valid answers were tallied.</p>"}
    <p>Invalid · ${escape(tally?.invalid.join(", ") || "none")}<br>Timed out · ${escape(tally?.timedOut.join(", ") || "none")}</p>`}
    ${answers.some(([, { collected }]) => collected) ? `<h3>Files</h3>${answers.map(([, result]) => collectedFiles(step, result)).join("")}` : ""}
    ${answers.map(([id, result]) => `<details><summary>${escape(id)} ${result.answerFiles ? "answer" : "raw answer"}</summary>
      ${result.reason ? `<p>${escape(result.reason)}</p>` : ""}
      <pre>${escape(answerOf(result))}</pre>${exact(result)}</details>`).join("")}
    ${step.judge ? `<h3>Judge</h3><pre>${escape(text(join(directory, "judge.md")))}</pre>${exact(step.judge)}` : ""}
  </section>`;
}

export function reportHtml(run: WorkflowRun): string {
  const attached = run.prompt?.attachments ?? [];
  const input = run.prompt === undefined ? "" : `<p>Prompt SHA-256 · <code>${escape(run.prompt.sha256)}</code>${attached.length ? `<br>Attached · ${attached.map(({ name, bytes }) =>
    `<a href="${escape(link("attachments", name))}">${escape(name)}</a> (${size(bytes)})`).join(", ")}` : ""}</p>`;
  const phases = run.steps.map((step) => renderStep(run, step)).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' file:">
<title>Workflow comparison</title>
<style>
:root{color-scheme:light dark;font-family:system-ui,sans-serif;line-height:1.55;--paper:#fbfcfd;--ink:#192836;--muted:#526479;--line:#d7e0e9;--panel:#fff}
@media(prefers-color-scheme:dark){:root{--paper:#14202c;--ink:#e9f0f7;--muted:#b2c1d0;--line:#435467;--panel:#1b2a38}}
body{margin:0;background:var(--paper);color:var(--ink)}main{max-width:80rem;margin:auto;padding:clamp(1rem,4vw,3rem)}
h1,h2,h3{line-height:1.2}h1{font-size:clamp(2rem,5vw,3.5rem);margin:.2em 0}h3{font-size:1rem}
header p,section p{color:var(--muted)}section{border:1px solid var(--line);border-radius:.7rem;padding:clamp(1rem,3vw,1.6rem);margin:1.1rem 0;background:var(--panel)}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums;margin:.75rem 0;font-size:.85rem}
th,td{text-align:left;white-space:nowrap;border-bottom:1px solid var(--line);padding:.5rem .4rem}thead{color:var(--muted)}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--paper);padding:.8rem;border-radius:.4rem}td.wrap{white-space:normal;min-width:10rem}a{color:inherit}h4{margin:1rem 0 .3rem}.pictures{display:flex;flex-wrap:wrap;gap:.6rem}.pictures img{max-width:20rem;max-height:14rem;border:1px solid var(--line);border-radius:.4rem}
details{margin:.45rem 0}summary{cursor:pointer}
</style></head><body><main>
<header><h1>Workflow comparison</h1><p>${escape(run.script ?? (run.prompt ? "One prompt" : "Deny smoke"))} · ${escape(run.state)} · ${ms(run.finishedAt === undefined ? undefined : run.finishedAt - run.createdAt)}</p>${input}</header>
${run.error ? `<pre>${escape(run.error)}</pre>` : ""}${phases}
</main></body></html>\n`;
}

// `ach bakeoff` (#281): the comparison page. Pure render of a hand-built fixture.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { renderPage } from "../src/bakeoff/page.ts";
import type { BakeoffResults } from "../src/bakeoff/types.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const results = JSON.parse(fs.readFileSync(path.join(here, "fixtures/bakeoff/page/results.json"), "utf8")) as BakeoffResults;
const html = renderPage(results);

describe("bakeoff page", () => {
  it("shows every cell id, the issue number and each tool version", () => {
    assert.equal(results.cells.length, 12);
    for (const c of results.cells) assert.ok(html.includes(c.cellId), c.cellId);
    assert.ok(html.includes("#281"));
    for (const v of Object.values(results.toolVersions)) assert.ok(html.includes(v), v);
  });

  it("grid spread matches the computed min-max for bare x claude", () => {
    const ps = results.cells
      .filter((c) => c.method === "bare" && c.builder === "claude")
      .map((c) => c.acceptance!.passed);
    const mean = Math.round((ps.reduce((a, b) => a + b, 0) / ps.length) * 10) / 10;
    const want = `${mean}/30</b> (${Math.min(...ps)}–${Math.max(...ps)})`;
    assert.equal(want, "21.3/30</b> (19–24)");
    assert.ok(html.includes(want));
  });

  it("is self-contained", () => {
    assert.ok(!/https?:\/\//i.test(html));
    assert.ok(!/<script/i.test(html.replace(/&lt;script/g, "")));
    assert.ok(!/<link/i.test(html));
  });

  it("tokens only, no currency or cost words", () => {
    assert.ok(!/[$€£]|usd|cost/i.test(html));
    // the fixture has no dollar sign, so the escaper must not have fired anywhere
    assert.ok(!html.includes("&#36;"));
    const withDollar = renderPage({ ...results, experiment: "a$b" });
    assert.ok(withDollar.includes("a&#36;b") && !withDollar.includes("a$b"));
  });

  it("shows n/a for the cell with no acceptance result", () => {
    const row = html.split("<tr>").find((r) => r.includes("bare:codex:run3"))!;
    assert.ok(row.includes("n/a"));
    assert.ok(!/<td>0\/0<\/td>/.test(row));
  });

  it("escapes user text", () => {
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(!html.includes("<script>alert"));
    assert.ok(html.includes("runner&lt;/b&gt;"));
  });

  it("marks timeout retries, contamination and effort warnings", () => {
    assert.ok(html.includes("1 retry"));
    assert.ok(html.includes("1 timeout"));
    assert.ok(html.includes("1 contaminated"));
    assert.ok(html.includes("effort check"));
    assert.ok(html.includes("by mean acceptance"));
    assert.ok(html.includes("~/.claude/skills/speckit-plan"));
  });

  it("groups the checks matrix by id prefix with pass rates and per-check counts", () => {
    // the contaminated cell is scored but not counted in the matrix
    const ran = results.cells.filter((c) => c.acceptance?.status === "ran" && c.outcome !== "contaminated");
    assert.equal(ran.length, 10);
    const prefix = (id: string): string => /^[^-\d]*/.exec(id)![0] || "other";
    const rate = (g: string): string => {
      let p = 0;
      let t = 0;
      for (const c of ran) for (const k of c.acceptance!.checks) if (prefix(k.id) === g) { t++; if (k.ok) p++; }
      return `${p}/${t}`;
    };
    const rows = html.split("<tr");
    const grp = (g: string): string => rows.find((r) => r.startsWith(' class="grp"') && r.includes(`<th colspan="`) && r.includes(`>${g} <span`))!;
    for (const g of ["FR", "NFR", "y"]) assert.ok(grp(g)?.includes(rate(g)), `${g} ${rate(g)}`);
    assert.ok(grp("FR") && html.indexOf(grp("FR")) < html.indexOf(grp("NFR")));
    // y01-kept-ff sits under y, not under a "y01" group
    assert.ok(!html.includes(">y01 <span"));
    const rowOf = (id: string): string => rows.find((r) => r.startsWith(`><td>${id}</td>`))!;
    const count = (id: string): string => {
      const vs = ran.map((c) => c.acceptance!.checks.find((k) => k.id === id)!.ok);
      return `${vs.filter(Boolean).length}/${vs.length}`;
    };
    for (const id of ["FR-01", "FR-12", "NFR-03", "y01-kept-ff"]) assert.ok(rowOf(id).includes(`<td>${count(id)}`), id);
    assert.ok(rowOf("FR-99-always").includes("10/10 <span class=\"grey\">does not discriminate"));
    assert.ok(rowOf("NFR-99-never").includes("0/10 <span class=\"grey\">does not discriminate"));
    assert.ok(!rowOf("FR-01").includes("does not discriminate"));
  });

  it("splits verified and unverified findings", () => {
    assert.ok(html.includes("2 unverified findings"));
    assert.ok(html.includes("+1 unverified"));
  });

  it("shows a cell's warnings as a muted line in its per-run row, and none for cells without", () => {
    const [first, second] = results.cells;
    const warned = { ...first!, warnings: ["work left on branch side", "scored partial work (the build timed out)"] };
    const page = renderPage({ ...results, cells: [warned, ...results.cells.slice(1)] });
    assert.ok(!html.includes('class="sub grey warning"'), "the fixture has no warnings");
    const row = page.split("<tr>").find((r) => r.startsWith(`<td>${first!.cellId}<div`))!;
    assert.ok(row, "warned row found");
    assert.ok(row.includes('<div class="sub grey warning">work left on branch side</div>'));
    assert.ok(row.includes('<div class="sub grey warning">scored partial work (the build timed out)</div>'));
    const other = page.split("<tr>").find((r) => r.startsWith(`<td>${second!.cellId}</td>`));
    assert.ok(other, "an unwarned row has no warning line");
  });

  it("an incomplete review letter shows 'review incomplete' instead of 0 findings", () => {
    const target = results.cells.find((c) => !results.findings.some((f) => f.cellId === c.cellId))!;
    const page = renderPage({ ...results, blindKey: { Q: target.cellId }, reviewIncomplete: ["Q"] });
    const row = page.split("<tr>").find((r) => r.startsWith(`<td>${target.cellId}</td>`))!;
    assert.ok(row.includes("review incomplete: letter Q"));
    assert.ok(!row.includes("0/0/0"));
    assert.ok(page.includes("its judge did not finish"));
    assert.ok(!html.includes("review incomplete"));
    // grid: the defects line of that method x builder is marked, not a bare H0 M0 L0
    const gridRow = page.split("<tr>").find((r) => r.startsWith("<th><b>") && r.includes("review incomplete"))!;
    assert.ok(gridRow, "grid row marked");
    assert.match(gridRow, /defects <span class="no">review incomplete: letter Q<\/span>/);
    // ranking: the entry carries the mark
    assert.match(page.split("<h2>Ranking</h2>")[1]!.split("<h2>")[0]!, /review incomplete/);
  });

  it("a contaminated cell is scored in the per-run table but kept out of the grid and ranking", () => {
    const r = structuredClone(results);
    // opsx x claude: give the contaminated run a score that would move the grid mean if it were counted
    const bad = r.cells.find((c) => c.cellId === "opsx:claude:run3")!;
    bad.acceptance = { ...bad.acceptance!, passed: 30, total: 30 };
    const counted = r.cells.filter((c) => c.method === "opsx" && c.builder === "claude" && c.outcome !== "contaminated").map((c) => c.acceptance!.passed);
    const mean = Math.round((counted.reduce((a, b) => a + b, 0) / counted.length) * 10) / 10;
    const page = renderPage(r);
    const grid = page.split("<h2>Ranking</h2>")[0]!;
    assert.ok(grid.includes(`${mean}/30</b> (${Math.min(...counted)}–${Math.max(...counted)})`), `grid mean ${mean} over the 2 clean runs`);
    const row = page.split("<tr").find((x) => x.includes("opsx:claude:run3") && x.includes("<td"))!;
    assert.match(row, /30\/30/, "its score still shows per run");
  });

  it("lists unrelated global changes under a muted 'outside the methods (not counted)' subhead", () => {
    const r = structuredClone(results);
    const c = r.cells.find((x) => x.cellId === "bare:claude:run1")!;
    c.contamination = { ok: true, globalNew: [], foreign: [], unrelated: ["+ ~/.claude/skills/other-session-skill"] };
    const page = renderPage(r);
    const sec = page.split('<h3 class="grey">outside the methods (not counted)</h3>')[1];
    assert.ok(sec !== undefined, "subhead present");
    assert.ok(sec.split("</table>")[0]!.includes("~/.claude/skills/other-session-skill"));
    assert.ok(sec.split("</table>")[0]!.includes("bare:claude:run1"));
    assert.ok(!html.includes("outside the methods (not counted)"), "no subhead when nothing is unrelated");
  });

  it("#304: changes by other processes get one collapsed run-level line, not a per-cell row", () => {
    const r = structuredClone(results);
    const c = r.cells.find((x) => x.cellId === "bare:claude:run1")!;
    c.contamination = { ok: true, globalNew: [], foreign: [], unrelated: [], outsideCell: ["+ ~/.claude/skills/other-session-skill"] };
    const page = renderPage(r);
    assert.ok(!page.includes("outside the methods (not counted)"), "no per-cell subhead for lines the cell could not have written");
    assert.match(page, /<details class="grey"><summary>1 global change by other processes during the run \(outside every cell; not counted\)<\/summary>/);
    assert.ok(page.split("by other processes during the run")[1]!.split("</details>")[0]!.includes("~/.claude/skills/other-session-skill"));
    assert.ok(!html.includes("by other processes during the run"), "no line when nothing is outside the cells");
  });

  it("side-branch work: the per-run row and the grid defects line say 'work on side branch X not on HEAD'", () => {
    const r = structuredClone(results);
    r.cells.find((x) => x.cellId === "bare:codex:run2")!.warnings = ["work left on branch feat-x"];
    const page = renderPage(r);
    const note = "work on side branch feat-x not on HEAD";
    const row = page.split("<tr").find((x) => x.includes("bare:codex:run2") && x.includes("<td"))!;
    assert.ok(row.includes(note), "per-run row");
    const grid = page.split("<h2>Ranking</h2>")[0]!;
    const defects = grid.split("\n").filter((l) => l.includes("defects"));
    assert.equal(defects.filter((l) => l.includes(note)).length, 1, "exactly the bare x codex grid cell");
    assert.ok(!html.includes("work on side branch"), "absent without the warning");
  });

  it("advisor tokens: per-run columns, grid means and the header confound line", () => {
    const r = structuredClone(results);
    for (const c of r.cells.filter((x) => x.builder === "claude")) {
      for (const a of c.attempts) if (a.tokens) Object.assign(a.tokens, { advisor: 4_200_000, excludingAdvisor: a.tokens.total - 4_200_000, advisorModels: ["claude-fable-5-2"] });
    }
    const page = renderPage(r);
    assert.ok(page.includes("<th>advisor tokens</th>") && page.includes("<th>tokens minus advisor</th>"));
    assert.ok(page.includes("Claude builders ran with the user's advisor model (claude-fable-5-2); advisor tokens are shown separately; codex has no equivalent."));
    const grid = page.split("<h2>Ranking</h2>")[0]!;
    assert.match(grid, /mean advisor [^,<]+, mean minus advisor/);
    const row = page.split("<tr").find((x) => x.includes("bare:claude:run1") && x.includes("<td"))!;
    // bare:claude:run1 has one attempt of 10,123,456 tokens: 4.2M advisor, 5.9M without
    assert.equal(r.cells.find((x) => x.cellId === "bare:claude:run1")!.attempts.length, 1);
    assert.match(row, /<td>10\.1M<\/td><td>4\.2M<\/td><td>5\.9M<\/td>/);
    assert.ok(!html.includes("advisor model"), "no confound line when no advisor iteration was recorded");
  });

  it("#313: a builder with no token data shows 'n/a (no token data)' with its credits; a partial sum is marked", () => {
    const r = structuredClone(results);
    const c = r.cells.find((x) => x.cellId === "bare:claude:run1")!;
    const [a0] = c.attempts;
    delete a0!.tokens;
    a0!.tokensUnavailable = { reason: "kiro reports no token counts", credits: 0.75 };
    let row = renderPage(r).split("<tr").find((x) => x.includes("bare:claude:run1") && x.includes("<td"))!;
    assert.match(row, /n\/a \(no token data, 0\.75 credits\)/);
    assert.ok(!/<td>0<\/td>/.test(row.split("</td>")[6] ?? ""), "never a confident 0");
    c.attempts.push({ ...structuredClone(a0!), attempt: 2, tokens: { ...structuredClone(results.cells.find((x) => x.cellId === "bare:claude:run1")!.attempts[0]!.tokens!) } });
    delete c.attempts[1]!.tokensUnavailable;
    row = renderPage(r).split("<tr").find((x) => x.includes("bare:claude:run1") && x.includes("<td"))!;
    assert.match(row, /partial: 1 of 2 attempts unmeasured/);
  });

  it("token cap: the header shows spent vs cap and a budget stop", () => {
    assert.ok(!html.includes("token cap"));
    const page = renderPage({ ...results, tokensSpent: 1200, maxTokens: 1000, budgetStopped: true });
    assert.match(page, /<dt>token cap<\/dt><dd>[^<]+ spent of [^<]+ <span class="no">budget stop: launches refused at 1200 &gt;= 1000<\/span>/);
  });
});

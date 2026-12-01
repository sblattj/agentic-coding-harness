// `ach bakeoff` (#281): one self-contained HTML comparison page from BakeoffResults.
// Inline CSS and SVG only, no scripts, no external references, tokens never money.
import type { BakeoffResults, BlindFinding, CellResult } from "./types.ts";

const NA = "n/a";

/** HTML-escape; also encodes the dollar sign so no currency symbol can reach the page. */
function esc(v: unknown): string {
  return String(v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/[$]/g, "&#36;");
}

function mean(xs: number[]): number | undefined {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined;
}
function median(xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}
const fmt1 = (n: number): string => (Math.round(n * 10) / 10).toString();

function fmtTok(n: number): string {
  if (n >= 1e6) return `${fmt1(n / 1e6)}M`;
  if (n >= 1e3) return `${fmt1(n / 1e3)}k`;
  return String(Math.round(n));
}
const fmtMin = (ms: number): string => fmt1(ms / 60000);
const fmtTime = (t?: number): string => (t === undefined ? NA : new Date(t).toISOString().replace(".000Z", "Z"));

function medRange(xs: number[], f: (n: number) => string): string {
  if (!xs.length) return NA;
  return `${f(median(xs) as number)} (${f(Math.min(...xs))}–${f(Math.max(...xs))})`;
}

// ---- per-cell derived values ----
function accScore(c: CellResult): { passed: number; total: number } | undefined {
  const a = c.acceptance;
  return a && a.status === "ran" ? { passed: a.passed, total: a.total } : undefined;
}
function smokeScore(c: CellResult): { passed: number; total: number } | undefined {
  const a = c.smoke;
  return a && a.status === "ran" ? { passed: a.passed, total: a.total } : undefined;
}
function cellTokens(c: CellResult): number | undefined {
  const t = c.attempts.filter((a) => a.tokens).map((a) => (a.tokens as NonNullable<typeof a.tokens>).total);
  return t.length ? t.reduce((a, b) => a + b, 0) : undefined;
}
/** The tokens cell: a builder with no token data says so (with its credits), and a sum over only some attempts is marked partial. */
function cellTokensText(c: CellResult, fmt: (n: number) => string): string {
  const total = cellTokens(c);
  const unavail = c.attempts.filter((a) => !a.tokens && a.tokensUnavailable).map((a) => a.tokensUnavailable as NonNullable<typeof a.tokensUnavailable>);
  const missing = c.attempts.filter((a) => !a.tokens).length;
  if (total === undefined) {
    if (unavail.length === 0) return NA;
    const credits = unavail.reduce((n, u) => n + (u.credits ?? 0), 0);
    const cr = unavail.some((u) => u.credits !== undefined) ? `, ${Math.round(credits * 1000) / 1000} credits` : "";
    return `<span title="${esc(unavail[0]?.reason ?? "")}">n/a (no token data${cr})</span>`;
  }
  const notes = [...new Set(c.attempts.flatMap((a) => [...(a.tokens?.source === "ach-raw" ? ["from ach's raw log (same numbers as the run record)"] : []), ...(a.tokens?.notes ?? [])]))];
  const shown = notes.length > 0 ? `<span title="${esc(notes.join("; "))}">${fmt(total)}</span>` : fmt(total);
  return missing > 0 ? `${shown} <span class="grey">(partial: ${missing} of ${c.attempts.length} attempts unmeasured)</span>` : shown;
}
function cellAdvisor(c: CellResult): number | undefined {
  const t = c.attempts.filter((a) => a.tokens).map((a) => (a.tokens as NonNullable<typeof a.tokens>).advisor ?? 0);
  return t.length ? t.reduce((a, b) => a + b, 0) : undefined;
}
function cellExclAdvisor(c: CellResult): number | undefined {
  const t = c.attempts.filter((a) => a.tokens).map((a) => {
    const m = a.tokens as NonNullable<typeof a.tokens>;
    return m.excludingAdvisor ?? m.total - (m.advisor ?? 0);
  });
  return t.length ? t.reduce((a, b) => a + b, 0) : undefined;
}
/** Branches named by the engine's "work left on branch X" warning. */
function sideBranches(c: CellResult): string[] {
  return (c.warnings ?? []).map((w) => /^work left on branch (.+)$/.exec(w)?.[1]).filter((x): x is string => x !== undefined);
}
const sideText = (b: string): string => `<span class="no">work on side branch ${esc(b)} not on HEAD</span>`;

function cellTokenPart(c: CellResult, k: "input" | "output" | "cacheRead" | "cacheWrite"): number | undefined {
  const t = c.attempts.filter((a) => a.tokens).map((a) => (a.tokens as NonNullable<typeof a.tokens>).tokens[k]);
  return t.length ? t.reduce((a, b) => a + b, 0) : undefined;
}
function cellSubagents(c: CellResult): number | undefined {
  const t = c.attempts.filter((a) => a.tokens).map((a) => (a.tokens as NonNullable<typeof a.tokens>).subagents);
  return t.length ? t.reduce((a, b) => a + b, 0) : undefined;
}
function cellWallMs(c: CellResult): number | undefined {
  return c.attempts.length ? c.attempts.reduce((s, a) => s + a.wallMs, 0) : undefined;
}
function cellEffortBad(c: CellResult): boolean {
  // A builder with no token data has no effort record either: n/a, not a failed check.
  return c.attempts.some((a) => (!a.tokens && !a.tokensUnavailable) || a.tokens?.effortOk === false);
}
function cellEffortSeen(c: CellResult): string {
  const m: Record<string, number> = {};
  for (const a of c.attempts) for (const [k, v] of Object.entries(a.tokens?.effortSeen ?? {})) m[k] = (m[k] ?? 0) + v;
  const e = Object.entries(m);
  return e.length ? e.map(([k, v]) => `${k}:${v}`).join(" ") : NA;
}

interface Sev { high: number; medium: number; low: number }
function sevCounts(fs: BlindFinding[]): Sev {
  const s: Sev = { high: 0, medium: 0, low: 0 };
  for (const f of fs) s[f.severity]++;
  return s;
}
const isVerified = (f: BlindFinding): boolean => f.verified === true;

function dotStrip(cells: CellResult[]): string {
  const pts = cells.map((c) => accScore(c)).filter((x): x is { passed: number; total: number } => !!x);
  if (!pts.length) return "";
  const max = Math.max(...pts.map((p) => p.total), 1);
  const w = pts.length * 12 + 6;
  const dots = pts
    .map((p, i) => `<circle cx="${6 + i * 12}" cy="${(14 - (p.passed / max) * 12).toFixed(1)}" r="3"><title>${esc(p.passed)}/${esc(p.total)}</title></circle>`)
    .join("");
  return `<svg class="dots" width="${w}" height="18" viewBox="0 0 ${w} 18" role="img" aria-label="per-run acceptance">${dots}</svg>`;
}

function badge(text: string, cls: string): string {
  return `<span class="badge ${cls}">${esc(text)}</span>`;
}

/** cellId -> letter, for the letters whose judge did not finish (their findings are incomplete, not zero). */
function incompleteByCell(r: BakeoffResults): Map<string, string> {
  const m = new Map<string, string>();
  for (const letter of r.reviewIncomplete ?? []) {
    const id = r.blindKey?.[letter];
    if (id !== undefined) m.set(id, letter);
  }
  return m;
}
const incompleteText = (letters: string[]): string => `<span class="no">review incomplete: letter ${letters.map(esc).join(", ")}</span>`;

/** A contaminated cell is scored (per-run table) but never counted in the grid, ranking or matrix. */
const counted = (c: CellResult): boolean => c.outcome !== "contaminated";

function gridCell(cells: CellResult[], findings: BlindFinding[], incomplete: Map<string, string>): string {
  if (!cells.length) return `<td class="na">${NA}</td>`;
  const lines: string[] = [];
  const scored = cells.filter(counted);
  // acceptance
  const accs = scored.map(accScore).filter((x): x is { passed: number; total: number } => !!x);
  if (accs.length) {
    const ps = accs.map((a) => a.passed);
    const tot = Math.round(mean(accs.map((a) => a.total)) as number);
    lines.push(`<div class="acc"><b>${fmt1(mean(ps) as number)}/${tot}</b> (${Math.min(...ps)}–${Math.max(...ps)}) ${dotStrip(scored)}</div>`);
  } else lines.push(`<div class="acc"><b>${NA}</b></div>`);
  // smoke
  const sm = scored.map(smokeScore).filter((x): x is { passed: number; total: number } => !!x);
  if (sm.length) {
    const full = sm.filter((s) => s.total > 0 && s.passed === s.total).length;
    lines.push(`<div class="sub">smoke ${full}/${sm.length} runs clean, mean ${fmt1(mean(sm.map((s) => s.passed)) as number)} checks</div>`);
  } else lines.push(`<div class="sub">smoke ${NA}</div>`);
  // defects
  const ids = new Set(cells.map((c) => c.cellId));
  const mine = findings.filter((f) => f.cellId && ids.has(f.cellId));
  const v = sevCounts(mine.filter(isVerified));
  const u = mine.filter((f) => !isVerified(f)).length;
  const missing = cells.map((c) => incomplete.get(c.cellId)).filter((x): x is string => x !== undefined);
  const counts = `<span class="sev-h">H${v.high}</span> <span class="sev-m">M${v.medium}</span> <span class="sev-l">L${v.low}</span>${u ? ` <span class="grey">+${u} unverified</span>` : ""}`;
  lines.push(
    missing.length
      ? `<div class="sub">defects ${incompleteText(missing)}${missing.length < cells.length ? ` <span class="grey">(other runs: ${counts})</span>` : ""}</div>`
      : `<div class="sub">defects ${counts}</div>`,
  );
  const sides = [...new Set(cells.flatMap(sideBranches))];
  if (sides.length) lines[lines.length - 1] = lines[lines.length - 1]!.replace(/<\/div>$/, ` ${sides.map(sideText).join(" ")}</div>`);
  // tokens, wall
  const toks = cells.map(cellTokens).filter((x): x is number => x !== undefined);
  const adv = cells.map(cellAdvisor).filter((x): x is number => x !== undefined);
  const excl = cells.map(cellExclAdvisor).filter((x): x is number => x !== undefined);
  lines.push(`<div class="sub">tokens ${medRange(toks, fmtTok)}${adv.length ? `, mean advisor ${fmtTok(mean(adv) as number)}, mean minus advisor ${fmtTok(mean(excl) as number)}` : ""}</div>`);
  const walls = cells.map(cellWallMs).filter((x): x is number => x !== undefined);
  lines.push(`<div class="sub">wall ${walls.length ? medRange(walls, fmtMin) + " min" : NA}</div>`);
  // badges
  const b: string[] = [];
  const retries = cells.reduce((s, c) => s + Math.max(0, c.attempts.length - 1), 0);
  if (retries) b.push(badge(`${retries} retr${retries === 1 ? "y" : "ies"}`, "warn"));
  for (const o of ["timeout", "error", "contaminated", "provider-limit"] as const) {
    const n = cells.filter((c) => c.outcome === o).length;
    if (n) b.push(badge(`${n} ${o}`, "bad"));
  }
  if (cells.some(cellEffortBad)) b.push(badge("effort check", "bad"));
  if (b.length) lines.push(`<div class="badges">${b.join(" ")}</div>`);
  return `<td>${lines.join("")}</td>`;
}

function rankingLines(r: BakeoffResults, incomplete: Map<string, string>): string {
  const rows = r.builders.map((b) => {
    const entries = r.methods.map((m) => {
      const cs = r.cells.filter((c) => c.method === m.id && c.builder === b.id);
      const ps = cs.filter(counted).map(accScore).filter((x): x is { passed: number; total: number } => !!x).map((x) => x.passed);
      const ids = new Set(cs.map((c) => c.cellId));
      const high = r.findings.filter((f) => isVerified(f) && f.severity === "high" && f.cellId && ids.has(f.cellId)).length;
      return { m, mean: mean(ps), high, partial: cs.some((c) => incomplete.has(c.cellId)) };
    });
    entries.sort((a, b2) => {
      if (a.mean === undefined && b2.mean === undefined) return a.high - b2.high;
      if (a.mean === undefined) return 1;
      if (b2.mean === undefined) return -1;
      return b2.mean - a.mean || a.high - b2.high;
    });
    const txt = entries
      .map((e, i) => `${i + 1}. ${esc(e.m.label ?? e.m.id)} (${e.mean === undefined ? NA : fmt1(e.mean)}, H${e.high}${e.partial ? `, <span class="no">review incomplete</span>` : ""})`)
      .join(" &gt; ");
    return `<li><b>${esc(b.id)}</b> <span class="grey">by mean acceptance</span>: ${txt}</li>`;
  });
  return `<ul class="rank">${rows.join("")}</ul>`;
}

const CSS = `
*{box-sizing:border-box}
body{margin:0;padding:24px;background:#0b1020;color:#e2e8f0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-size:14px;line-height:1.45;max-width:100%;overflow-x:hidden}
h1{font-size:24px;margin:0 0 4px;color:#5eead4}
h2{font-size:17px;margin:30px 0 10px;color:#5eead4;border-bottom:1px solid #1e293b;padding-bottom:4px}
a{color:#5eead4}
table{border-collapse:collapse;font-size:13px}
th,td{border:1px solid #1e293b;padding:5px 8px;text-align:left;vertical-align:top;overflow-wrap:anywhere}
th{background:#111a33;color:#99f6e4;font-weight:600}
.wrap{overflow-x:auto;max-width:100%}
.meta{display:grid;grid-template-columns:max-content 1fr;gap:3px 14px;margin:10px 0}
.meta dt{color:#94a3b8}.meta dd{margin:0;overflow-wrap:anywhere}
.grey{color:#64748b}
.na{color:#64748b}
.sub{color:#94a3b8;font-size:12px}
.acc b{color:#5eead4;font-size:15px}
.badge{display:inline-block;padding:0 6px;border-radius:9px;font-size:11px;border:1px solid}
.badge.warn{color:#fbbf24;border-color:#fbbf24}
.badge.bad{color:#f87171;border-color:#f87171}
.sev-h{color:#f87171}.sev-m{color:#fbbf24}.sev-l{color:#94a3b8}
.dots{vertical-align:middle;fill:#5eead4}
.ok{color:#5eead4}.no{color:#f87171}
code{background:#111a33;padding:1px 4px;border-radius:3px;overflow-wrap:anywhere;white-space:pre-wrap}
.finding{margin:6px 0;padding:6px 10px;border-left:3px solid #5eead4;background:#0f172a;overflow-wrap:anywhere}
details{margin:8px 0}summary{cursor:pointer;color:#99f6e4}
ul.rank{padding-left:18px}
tr.grp th{background:#16213f}
`;

function table(head: string[], rows: string[][], cls = ""): string {
  const th = head.map((h) => `<th>${h}</th>`).join("");
  const tr = rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("");
  return `<div class="wrap"><table${cls ? ` class="${cls}"` : ""}><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></div>`;
}

function findingHtml(f: BlindFinding): string {
  return `<div class="finding"><span class="sev-${f.severity[0]}">${esc(f.severity)}</span> ${esc(f.file)}:${esc(f.line)}<br><code>${esc(f.quote)}</code><br>${esc(f.why)}</div>`;
}

export function renderPage(r: BakeoffResults): string {
  const out: string[] = [];
  const cells = [...r.cells];
  const incomplete = incompleteByCell(r);

  // 1. header
  const tv = Object.entries(r.toolVersions);
  out.push(`<h1>${esc(r.experiment)}</h1>`);
  out.push(`<dl class="meta">
<dt>task</dt><dd>${r.issue === undefined ? NA : `#${esc(r.issue)}`}</dd>
<dt>contract</dt><dd>${esc(r.contractTitle)}</dd>
<dt>base SHA</dt><dd><code title="${esc(r.baseSha)}">${esc(r.baseSha.slice(0, 9))}</code> <span class="grey">${esc(r.baseSha)}</span></dd>
<dt>started</dt><dd>${esc(fmtTime(r.startedAt))}</dd>
<dt>ended</dt><dd>${esc(fmtTime(r.endedAt))}</dd>
<dt>judge</dt><dd>${esc(r.judge.agent)} / ${esc(r.judge.model ?? NA)}${r.judge.effort ? ` / ${esc(r.judge.effort)}` : ""}</dd>
<dt>builders</dt><dd>${r.builders.map((b) => `${esc(b.id)}: ${esc(b.agent)} / ${esc(b.model ?? NA)} / ${esc(b.effort ?? NA)}`).join("<br>")}</dd>
<dt>runs per cell</dt><dd>${esc(r.runs)}</dd>
<dt>wall bound</dt><dd>${esc(r.wallMinutes)} min</dd>${
    r.maxTokens !== undefined
      ? `\n<dt>token cap</dt><dd>${fmtTok(r.tokensSpent ?? 0)} spent of ${fmtTok(r.maxTokens)}${r.budgetStopped === true ? ` <span class="no">budget stop: launches refused at ${esc(r.tokensSpent ?? 0)} &gt;= ${esc(r.maxTokens)}</span>` : ""}</dd>`
      : ""
  }
</dl>`);
  {
    // Only when the transcripts show advisor iterations: a claude builder alone does not prove an advisor ran.
    const claudeIds = new Set(r.builders.filter((b) => b.agent === "claude").map((b) => b.id));
    const models = [...new Set(cells.filter((c) => claudeIds.has(c.builder)).flatMap((c) => c.attempts.flatMap((a) => a.tokens?.advisorModels ?? [])))].sort();
    if (models.length) out.push(`<p class="grey confound">Claude builders ran with the user's advisor model (${models.map(esc).join(", ")}); advisor tokens are shown separately; codex has no equivalent.</p>`);
  }
  out.push(`<h2>Tool versions</h2>`);
  out.push(
    tv.length
      ? table(["method", "resolved version"], tv.map(([k, v]) => [esc(k), esc(v)]))
      : `<p class="na">${NA}</p>`,
  );

  // 2. grid
  out.push(`<h2>Grid</h2>`);
  const head = ["method \\ builder", ...r.builders.map((b) => esc(b.id))];
  const gridRows = r.methods.map((m) => [
    `<b>${esc(m.label ?? m.id)}</b>`,
    ...r.builders.map(() => ""),
  ]);
  // grid cells carry their own <td>, so build rows by hand
  const gh = head.map((h) => `<th>${h}</th>`).join("");
  const gb = r.methods
    .map((m, i) => {
      const tds = r.builders
        .map((b) => gridCell(cells.filter((c) => c.method === m.id && c.builder === b.id), r.findings, incomplete))
        .join("");
      return `<tr><th>${gridRows[i]?.[0] ?? ""}</th>${tds}</tr>`;
    })
    .join("");
  out.push(`<div class="wrap"><table><thead><tr>${gh}</tr></thead><tbody>${gb}</tbody></table></div>`);

  // 3. ranking
  out.push(`<h2>Ranking</h2>`);
  out.push(rankingLines(r, incomplete));

  // 4. per-run
  out.push(`<h2>Per-run results</h2>`);
  const frac = (s?: { passed: number; total: number }): string => (s ? `${s.passed}/${s.total}` : NA);
  const runRows = cells.map((c) => {
    const mine = r.findings.filter((f) => f.cellId === c.cellId && isVerified(f));
    const s = sevCounts(mine);
    const num = (n: number | undefined): string => (n === undefined ? NA : fmtTok(n));
    const letter = incomplete.get(c.cellId);
    const warn =
      (c.warnings ?? []).map((w) => `<div class="sub grey warning">${esc(w)}</div>`).join("") +
      sideBranches(c).map((b) => `<div class="sub">${sideText(b)}</div>`).join("");
    return [
      `${esc(c.cellId)}${warn}`,
      esc(c.outcome),
      esc(c.attempts.length),
      frac(accScore(c)),
      frac(smokeScore(c)),
      letter !== undefined ? incompleteText([letter]) : `${s.high}/${s.medium}/${s.low}`,
      cellTokensText(c, fmtTok),
      num(cellAdvisor(c)),
      num(cellExclAdvisor(c)),
      num(cellTokenPart(c, "input")),
      num(cellTokenPart(c, "output")),
      num(cellTokenPart(c, "cacheRead")),
      num(cellTokenPart(c, "cacheWrite")),
      esc(cellSubagents(c) ?? NA),
      esc(cellEffortSeen(c)),
      cellWallMs(c) === undefined ? NA : fmtMin(cellWallMs(c) as number),
      c.diffStats ? `${c.diffStats.files} / +${c.diffStats.added} / -${c.diffStats.removed}` : NA,
    ];
  });
  out.push(
    table(
      ["cell", "outcome", "attempts", "acceptance", "smoke", "verified H/M/L", "tokens", "advisor tokens", "tokens minus advisor", "input", "output", "cache read", "cache write", "subagents", "effort seen", "wall min", "diff files/+/-"],
      runRows,
    ),
  );

  // 5. defects
  out.push(`<h2>Defects</h2>`);
  for (const letter of r.reviewIncomplete ?? []) {
    const id = r.blindKey?.[letter];
    out.push(`<p>${incompleteText([letter])}${id !== undefined ? ` <span class="grey">(${esc(id)}): its judge did not finish, so 0 findings here does not mean a clean diff</span>` : ""}</p>`);
  }
  const ver = r.findings.filter(isVerified);
  const unver = r.findings.filter((f) => !isVerified(f));
  const group = (fs: BlindFinding[]): string => {
    if (!fs.length) return `<p class="na">none</p>`;
    const keys = [...new Set(fs.map((f) => f.cellId ?? `letter ${f.letter}`))];
    return keys
      .map((k) => `<h3>${esc(k)}</h3>${fs.filter((f) => (f.cellId ?? `letter ${f.letter}`) === k).map(findingHtml).join("")}`)
      .join("");
  };
  out.push(group(ver));
  out.push(`<details><summary>${unver.length} unverified findings</summary>${group(unver)}</details>`);

  // 6. acceptance matrix
  out.push(`<h2>Acceptance checks matrix</h2>`);
  const ids: string[] = [];
  for (const c of cells) for (const k of c.acceptance?.checks ?? []) if (!ids.includes(k.id)) ids.push(k.id);
  let matrix: string;
  if (!ids.length) matrix = `<p class="na">${NA}</p>`;
  else {
    const prefixOf = (id: string): string => (/^[^-\d]*/.exec(id)?.[0] ?? "") || "other";
    const groups = new Map<string, string[]>();
    for (const id of ids) {
      const g = prefixOf(id);
      groups.set(g, [...(groups.get(g) ?? []), id]);
    }
    const ncol = cells.length + 2;
    const mark = (ok: boolean | undefined): string =>
      ok === undefined ? `<span class="na">${NA}</span>` : ok ? `<span class="ok">\u2713</span>` : `<span class="no">\u2717</span>`;
    const verdictOf = (c: CellResult, id: string): boolean | undefined =>
      !counted(c) || !c.acceptance || c.acceptance.status !== "ran" ? undefined : c.acceptance.checks.find((x) => x.id === id)?.ok;
    const body: string[] = [];
    for (const [g, gids] of groups) {
      let gp = 0;
      let gt = 0;
      const rows: string[] = [];
      for (const id of gids) {
        const vs = cells.map((c) => verdictOf(c, id));
        const pass = vs.filter((v) => v === true).length;
        const seen = vs.filter((v) => v !== undefined).length;
        gp += pass;
        gt += seen;
        const flat = seen > 0 && (pass === 0 || pass === seen);
        rows.push(
          `<tr><td>${esc(id)}</td>${vs.map((v) => `<td>${mark(v)}</td>`).join("")}<td>${pass}/${seen}${flat ? ` <span class="grey">does not discriminate</span>` : ""}</td></tr>`,
        );
      }
      body.push(`<tr class="grp"><th colspan="${ncol}">${esc(g)} <span class="grey">${gt ? `${gp}/${gt} (${fmt1((gp / gt) * 100)}%)` : NA}</span></th></tr>${rows.join("")}`);
    }
    matrix = `<div class="wrap"><table><thead><tr><th>check</th>${cells.map((c) => `<th>${esc(c.cellId)}</th>`).join("")}<th>passed</th></tr></thead><tbody>${body.join("")}</tbody></table></div>`;
  }
  out.push(cells.length > 12 || ids.length > 40 ? `<details><summary>${cells.length} cells x ${ids.length} checks, expand matrix</summary>${matrix}</details>` : matrix);

  // 7. method notes
  out.push(`<h2>Method notes: contamination</h2>`);
  out.push(
    table(
      ["cell", "status", "globalNew", "foreign"],
      cells.map((c) => {
        const k = c.contamination;
        if (!k) return [esc(c.cellId), NA, NA, NA];
        return [
          esc(c.cellId),
          k.ok ? `<span class="ok">ok</span>` : `<span class="no">contaminated</span>`,
          k.globalNew.length ? k.globalNew.map(esc).join("<br>") : "none",
          k.foreign.length ? k.foreign.map(esc).join("<br>") : "none",
        ];
      }),
    ),
  );
  const outside = cells.filter((c) => (c.contamination?.unrelated ?? []).length > 0);
  if (outside.length) {
    out.push(`<h3 class="grey">outside the methods (not counted)</h3>`);
    out.push(
      table(
        ["cell", "global changes outside the methods"],
        outside.map((c) => [esc(c.cellId), `<span class="grey">${c.contamination!.unrelated!.map(esc).join("<br>")}</span>`]),
        "muted",
      ),
    );
  }
  // #304: changes another process made while a confined cell ran (its write policy denies those paths).
  const byOthers = [...new Set(cells.flatMap((c) => c.contamination?.outsideCell ?? []))].sort();
  if (byOthers.length) {
    out.push(
      `<details class="grey"><summary>${byOthers.length} global change${byOthers.length === 1 ? "" : "s"} by other processes during the run (outside every cell; not counted)</summary><p class="grey">${byOthers.map(esc).join("<br>")}</p></details>`,
    );
  }

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(r.experiment)} bakeoff</title>
<style>${CSS}</style></head>
<body>
${out.join("\n")}
</body></html>
`;
}

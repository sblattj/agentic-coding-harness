// `ach bakeoff` (#281): blind review support. Strips method traces from each
// cell's diff, letter-codes the diffs in a random order, builds the per-letter
// judge prompt, parses and verifies findings, then unblinds them.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { BlindFinding, CellId, CellResult, MethodSpec } from "./types.ts";

const LOCK_FILES = new Set(["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"]);
const REDACTED = "[redacted]";

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------- glob matching (own tiny matcher: package.json has no glob dependency) ----------

/**
 * Match a repo-relative posix path against a trace glob.
 *  - trailing "/" ("`.specify/`") or a plain name ("openspec"): directory prefix, at the root or any depth
 *  - no "/" with wildcards ("*.lock"): matched against the basename and the full path
 *  - otherwise `**` = any depth, `*` = within a segment, `?` = one non-slash char
 */
export function globMatches(glob: string, filePath: string): boolean {
  const p = filePath.replace(/^\.\//, "");
  let g = glob.replace(/^\.\//, "");
  if (!g) return false;
  const hasWild = /[*?]/.test(g);
  if (!hasWild) {
    const dir = g.replace(/\/+$/, "");
    if (!dir) return false;
    if (g.endsWith("/")) return p === dir || p.startsWith(`${dir}/`) || p.includes(`/${dir}/`);
    return p === dir || p.startsWith(`${dir}/`);
  }
  if (g.endsWith("/")) g += "**";
  const re = globToRegExp(g);
  if (re.test(p)) return true;
  if (!g.includes("/")) return re.test(p.slice(p.lastIndexOf("/") + 1));
  return false;
}

function globToRegExp(g: string): RegExp {
  let out = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "*") {
      if (g[i + 1] === "*") {
        if (g[i + 2] === "/") { out += "(?:.*/)?"; i += 2; } else { out += ".*"; i += 1; }
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += escapeRe(c);
  }
  return new RegExp(`^${out}$`);
}

// ---------- stripping ----------

function toRegex(sources: string[], flags: string): RegExp | null {
  const parts = sources.filter(Boolean);
  if (!parts.length) return null;
  return new RegExp(parts.map((s) => `(?:${s})`).join("|"), flags);
}

function traceSources(methods: MethodSpec[]): string[] {
  const out: string[] = [];
  for (const m of methods) {
    for (const w of m.traceWords ?? []) {
      try { new RegExp(w); out.push(w); } catch { out.push(escapeRe(w)); }
    }
    for (const k of m.markers ?? []) out.push(escapeRe(k));
  }
  return out;
}

/** Count case-insensitive matches of any traceWord / marker in text. */
export function countLeaks(text: string, methods: MethodSpec[]): number {
  const re = toRegex(traceSources(methods), "gi");
  if (!re) return 0;
  return (text.match(re) ?? []).length;
}

function sectionPaths(header: string): string[] {
  const m = /^diff --git a\/(.+) b\/(.+)$/.exec(header);
  return m ? [m[1]!, m[2]!] : [];
}

/** Drop whole `diff --git` sections whose path matches a trace glob (union over all methods) or is a lock file. */
export function dropTraceSections(diff: string, methods: MethodSpec[]): string {
  const globs = methods.flatMap((m) => m.traceGlobs ?? []);
  const lines = diff.split("\n");
  const out: string[] = [];
  let keep = true;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const paths = sectionPaths(line);
      keep = !paths.some((p) => {
        const base = p.slice(p.lastIndexOf("/") + 1);
        return LOCK_FILES.has(base) || globs.some((g) => globMatches(g, p));
      });
    }
    if (keep) out.push(line);
  }
  return out.join("\n");
}

/** Redact traceWords + markers, plus cell / method / builder ids (as whole tokens), to `[redacted]`. */
export function redactText(text: string, methods: MethodSpec[], cells: CellResult[]): string {
  let out = text;
  const words = toRegex(traceSources(methods), "gi");
  if (words) out = out.replace(words, REDACTED);
  const ids = new Set<string>();
  for (const c of cells) { ids.add(c.cellId); ids.add(c.method); ids.add(c.builder); }
  for (const m of methods) ids.add(m.id);
  const idSources = [...ids].filter((s) => s.length > 0).sort((a, b) => b.length - a.length)
    .map((s) => `(?<![A-Za-z0-9])${escapeRe(s)}(?![A-Za-z0-9])`);
  const idRe = toRegex(idSources, "gi");
  if (idRe) out = out.replace(idRe, REDACTED);
  return out;
}

export function stripDiff(diff: string, methods: MethodSpec[], cells: CellResult[]): { text: string; leaks: number } {
  const text = redactText(dropTraceSections(diff, methods), methods, cells);
  return { text, leaks: countLeaks(text, methods) };
}

// ---------- letters + shuffle ----------

/** 0 -> A, 25 -> Z, 26 -> AA, 27 -> AB ... */
export function letterFor(n: number): string {
  let s = "";
  let i = n;
  do {
    s = String.fromCharCode(65 + (i % 26)) + s;
    i = Math.floor(i / 26) - 1;
  } while (i >= 0);
  return s;
}

function defaultRng(): number {
  return crypto.randomInt(0, 2 ** 47) / 2 ** 47;
}

export function buildBlindSet(o: {
  cells: CellResult[];
  methods: MethodSpec[];
  dir: string;
  rng?: () => number;
}): { key: Record<string, CellId>; files: Record<string, string>; leaks: Record<string, number> } {
  const rng = o.rng ?? defaultRng;
  const withDiff = o.cells.filter((c) => c.diffPath);
  const order = [...withDiff];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.floor(rng() * (i + 1)));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  fs.mkdirSync(o.dir, { recursive: true });
  const key: Record<string, CellId> = {};
  const files: Record<string, string> = {};
  const leaks: Record<string, number> = {};
  order.forEach((cell, idx) => {
    const letter = letterFor(idx);
    const raw = fs.readFileSync(cell.diffPath!, "utf8");
    const { text, leaks: n } = stripDiff(raw, o.methods, o.cells);
    const file = path.join(o.dir, `${letter}.diff`);
    fs.writeFileSync(file, text);
    key[letter] = cell.cellId;
    files[letter] = file;
    leaks[letter] = n;
  });
  const keyFile = path.join(o.dir, ".key.json");
  fs.writeFileSync(keyFile, `${JSON.stringify(key, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
  return { key, files, leaks };
}

// ---------- judge prompt ----------

export function judgePrompt(o: { letter: string; diffFile: string; contractFile: string; outFile: string }): string {
  return `You are a code reviewer. One implementation of a feature is given as a unified diff against a base commit, labelled ${o.letter}. Review it against the acceptance criteria and return defects.

Inputs (the ONLY files you may read): ${o.diffFile} (the diff) and ${o.contractFile} (the contract, which holds the acceptance criteria). Do not read any other path, do not run git, do not look for the author. Lock files were removed from the diff; some names read \`${REDACTED}\`, which is an artifact of anonymising, not a defect.

Method:
- Read ${o.contractFile} first. Then read ${o.diffFile} in chunks (Read with offset/limit, ~400 lines at a time). Cover all source files and all test files at the same depth.
- Look for: acceptance items not met, or met only in tests and not in the real code path; correctness bugs (races, wrong exit codes, timeouts that do not stop child processes, unbounded waits, data loss); path traversal or shell injection; tests that cannot fail (they assert the mock rather than the code); docs that contradict the code.
- Deliberately out of scope (do not grade as defects): CHANGELOG or version bumps, lock files.
- Cite each defect at the post-image location: \`path:LINE\`, where LINE is the line number in the NEW file (compute it from the hunk header \`+start\` plus the offset), and quote the offending line.
- Severity: high = an acceptance item fails, or a real-run bug that loses data, runs unrestricted, or hangs; medium = item partly met, or a real bug with a workaround; low = quality, docs, test weakness.
- Write findings as you go, one JSON object per line, to ${o.outFile} with fields {"letter": "${o.letter}", "severity", "item" (acceptance item number or null), "file", "line", "quote", "why"}. Append, never rewrite.

Final message: the counts of high, medium and low findings in ${o.outFile}, computed with code (for example jq or a short script), not by hand.
`;
}

// ---------- findings ----------

export function parseFindings(file: string, letter: string): BlindFinding[] {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch { return []; }
  const out: BlindFinding[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    let r: unknown;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== "object" || Array.isArray(r)) continue;
    const o = r as Record<string, unknown>;
    const f = typeof o.file === "string" ? o.file.trim() : "";
    const quote = typeof o.quote === "string" ? o.quote : "";
    if (!f || !quote.trim()) continue;
    const n = Number(o.line);
    const sev = String(o.severity ?? "").toLowerCase();
    out.push({
      letter,
      severity: sev === "high" || sev === "medium" || sev === "low" ? sev : "low",
      item: o.item === undefined || o.item === null ? null : String(o.item),
      file: f,
      line: Number.isFinite(n) ? n : 0,
      quote,
      why: typeof o.why === "string" ? o.why : "",
    });
  }
  return out;
}

/** True when the trimmed quote (`[redacted]` = wildcard) occurs within +-3 lines of file:line in repoDir. */
export function verifyFinding(f: BlindFinding, repoDir: string): boolean {
  const rel = f.file;
  if (!rel || path.isAbsolute(rel) || rel.includes("\0")) return false;
  if (rel.split(/[\\/]/).includes("..")) return false;
  const root = path.resolve(repoDir);
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) return false;
  let text: string;
  try {
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(abs);
    if (!real.startsWith(realRoot + path.sep)) return false;
    text = fs.readFileSync(real, "utf8");
  } catch { return false; }
  const quote = f.quote.trim();
  const parts = quote.split(REDACTED);
  if (!quote || parts.every((p) => !p.trim())) return false;
  const re = new RegExp(parts.map((p) => escapeRe(p.trim())).join(".*"));
  const n = Math.trunc(f.line);
  if (!Number.isFinite(n)) return false;
  const lines = text.split("\n");
  const from = Math.max(0, n - 1 - 3);
  const to = Math.min(lines.length, n + 3);
  if (from >= to) return false;
  return re.test(lines.slice(from, to).join("\n"));
}

export function unblind(findings: BlindFinding[], key: Record<string, CellId>): BlindFinding[] {
  return findings.map((f) => ({ ...f, cellId: key[f.letter] }));
}

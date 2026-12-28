// What a prompt run's reader gets to see of a model's files. The model worked
// in a folder that is gone by then, so its paths are pointed at the saved
// copies, and the main result is told apart from what was left beside it.
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { CollectedFiles } from "./workspace.ts";

/** One work folder that no longer exists, and where its files are now. */
export interface Place {
  folder: string;
  /** The saved copy of the whole folder, when there is one. */
  saved?: string;
  /** Path in the work folder, with forward slashes, to the full path of the saved copy. */
  files: ReadonlyMap<string, string>;
}

const encoded = (path: string): string => path.split("/").map(encodeURIComponent).join("/")
  .replace(/[()']/g, (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase());
const unique = (values: string[]): string[] => [...new Set(values)];
/** The ways one path gets written: as it is, or escaped for a link. Longest first. */
const spellings = (path: string): string[] => unique([path, path.normalize("NFC"), path.normalize("NFD")]
  .flatMap((one) => [one, encodeURI(one), encoded(one)])).sort((a, b) => b.length - a.length);

/** macOS keeps /var and /tmp under /private, and either name reaches the folder. */
function names(folder: string): string[] {
  const short = folder.startsWith("/private/") ? [folder.slice("/private".length)] : [];
  return unique([folder, ...short, join(tmpdir(), basename(folder))].flatMap(spellings)).sort((a, b) => b.length - a.length);
}

/** Whether a name that stops at `at` is whole there: `page.html` is not in `page.html.bak`. */
function endsAt(text: string, at: number): boolean {
  const next = text[at];
  if (next === undefined) return true;
  if (next === ".") return !/[\w.-]/.test(text[at + 1] ?? "");
  return !/[\w/\\%+~@=$-]/.test(next);
}

interface Target { spellings: string[]; saved: string }

function targets({ files, saved }: Place): Target[] {
  const all = new Map(files);
  // A folder that holds a saved file was saved with it.
  if (saved !== undefined) for (const path of files.keys()) {
    const parts = path.split("/");
    for (let end = 1; end < parts.length; end++) {
      const inside = parts.slice(0, end).join("/"), copy = files.get(path)!;
      all.set(inside, copy.slice(0, copy.length - parts.slice(end).join("/").length - 1));
    }
  }
  return [...all].map(([path, copy]) => ({ spellings: spellings(path), saved: copy }));
}

/** The longest known path written at `at`. A trailing slash belongs to it. */
function known(text: string, at: number, candidates: readonly Target[]): { end: number; saved: string } | undefined {
  let best: { end: number; saved: string } | undefined;
  for (const { spellings: written, saved } of candidates) for (const one of written) {
    if (!text.startsWith(one, at)) continue;
    const end = at + one.length, slash = text[end] === "/" && endsAt(text, end + 1);
    if ((slash || endsAt(text, end)) && end > (best?.end ?? -1)) best = { end, saved };
  }
  return best;
}

const NOT_SAVED = " (not saved)";

/**
 * Where a path that was not saved stops, and where the mark goes without breaking a link or code span.
 * `bare` is the end of the folder's own name, which can have spaces in it.
 */
function unsaved(text: string, from: number, at: number, link: boolean, bare = at): { end: number; mark: number } {
  const lineEnd = ((next) => next === -1 ? text.length : next)(text.indexOf("\n", at));
  const before = text[from - 1];
  if (link) {
    let depth = 0, end = at;
    for (; end < lineEnd; end++) {
      if (text[end] === "(") depth++;
      if (text[end] === ")" && depth-- === 0) return { end, mark: end + 1 };
    }
  }
  const close = before === undefined ? undefined : ({ "`": "`", "<": ">", '"': '"', "'": "'" } as Record<string, string>)[before];
  if (close !== undefined) {
    const end = text.indexOf(close, at);
    // In quotes the mark stays inside, so quoted data keeps its shape.
    if (end !== -1 && end < lineEnd) return { end, mark: close === "`" || close === ">" ? end + 1 : end };
  }
  const end = bare + /^[^\s`"'<>)\]|*,;]*/.exec(text.slice(bare, lineEnd))![0].replace(/[.:!?]+$/, "").length;
  return { end, mark: end };
}

/**
 * The answer with every path into a work folder pointed at its saved copy. A
 * path to something that was not saved stays as the model wrote it, marked.
 * `places[0]` is the answering model's own folder: relative links start there.
 */
export function withSavedPaths(text: string, places: readonly Place[]): string {
  const own = places[0] === undefined ? [] : targets(places[0]);
  const roots = places.flatMap((place) => {
    const files = targets(place);
    return names(place.folder).map((name) => ({ place, name, files }));
  });
  let out = "", at = 0;
  while (at < text.length) {
    const link = /^\]\(<?/.exec(text.slice(at, at + 3))?.[0];
    if (link !== undefined) {
      out += link;
      at += link.length;
      const dot = text.startsWith("./", at) ? 2 : 0;
      const found = known(text, at + dot, own);
      if (found !== undefined) {
        out += encoded(found.saved);
        at = found.end;
      } else if (dot) {
        const { mark } = unsaved(text, at, at, true);
        out += text.slice(at, mark) + NOT_SAVED;
        at = mark;
      }
      continue;
    }
    const hit = roots.find(({ name }) => text.startsWith(name, at) && (text[at + name.length] === "/" || endsAt(text, at + name.length)));
    if (hit === undefined) {
      out += text[at++];
      continue;
    }
    const scheme = /file:\/\/(?:localhost)?$/.exec(text.slice(Math.max(0, at - 16), at))?.[0] ?? "";
    const from = at - scheme.length;
    const inLink = /\]\(<?$/.test(text.slice(Math.max(0, from - 3), from));
    const write = (path: string): string => inLink || scheme !== "" ? encoded(path) : path;
    const rest = at + hit.name.length;
    const whole = text[rest] !== "/" || endsAt(text, rest + 1);
    const found = !whole ? known(text, rest + 1, hit.files)
      : hit.place.saved !== undefined && hit.place.files.size > 0 ? { end: rest, saved: hit.place.saved } : undefined;
    if (found !== undefined) {
      out += write(found.saved);
      at = found.end;
      continue;
    }
    const { mark } = unsaved(text, from, at, inLink, rest);
    out += text.slice(at, mark) + NOT_SAVED;
    at = mark;
  }
  return out;
}

/** The collected files that `text` names in full: by path, or by a file name that only one of them has. */
function named(text: string, paths: readonly string[], folder: string): string[] {
  for (const name of names(folder)) text = text.replaceAll(name + "/", "./");
  const byName = new Map<string, string | undefined>();
  for (const path of paths) byName.set(basename(path), byName.has(basename(path)) ? undefined : path);
  for (const path of paths) byName.set(path, path);
  const candidates = new Map<string, { written: string; path: string | undefined }[]>();
  for (const [name, path] of byName) for (const written of spellings(name)) {
    candidates.set(written[0]!, [...(candidates.get(written[0]!) ?? []), { written, path }]);
  }
  for (const list of candidates.values()) list.sort((a, b) => b.written.length - a.written.length);
  const found = new Set<string>();
  for (let at = 0; at < text.length; at++) {
    const start = text.startsWith("./", at) ? at + 2 : at;
    if (/[\w./\\%~-]/.test(text[at - 1] ?? "")) continue;
    const hit = candidates.get(text[start] ?? "")?.find(({ written }) => text.startsWith(written, start) && endsAt(text, start + written.length)
      // `notes` or `Makefile` is also a plain word, so it counts only when it is set apart.
      && (/[./]/.test(written) || start !== at || /[`"'(<]/.test(text[at - 1] ?? "")));
    if (hit === undefined) continue;
    if (hit.path !== undefined) found.add(hit.path);
    at = start + hit.written.length - 1;
  }
  return paths.filter((path) => found.has(path));
}

/** The rule for the main result; docs/WORKFLOW.md says it in one sentence. */
export function tellMainApart(collected: CollectedFiles, prompt: string, answer: string, folder: string): CollectedFiles {
  const paths = collected.files.map(({ path }) => path);
  if (paths.length === 0) return collected;
  const inPrompt = named(prompt, paths, folder), inAnswer = named(answer, paths, folder);
  const [main, mainFrom] = inPrompt.length ? [inPrompt, "prompt"] as const
    : inAnswer.length ? [inAnswer, "answer"] as const
    : paths.length === 1 ? [paths, "only file"] as const : [undefined, "unknown"] as const;
  return main === undefined ? { ...collected, mainFrom }
    : { ...collected, main, extras: paths.filter((path) => !main.includes(path)), mainFrom };
}

export const filesCount = (count: number): string => `${count} file${count === 1 ? "" : "s"}`;

/** One member's files for the terminal: the main result, then where the rest is. */
export function fileLines(collected: CollectedFiles, saved: string): string[] {
  const { files, main, extras = [], mainFrom } = collected;
  if (files.length === 0) return [];
  if (mainFrom === undefined) return [`files: ${files.length} in ${saved}`];
  if (main === undefined) return [`main result: not clear, ${filesCount(files.length)} in ${saved}`, ...files.map(({ path }) => `  ${path}`)];
  return [
    ...main.map((path) => `main result: ${join(saved, path)}`),
    ...(extras.length ? [`extras: ${filesCount(extras.length)} in ${saved}`] : []),
  ];
}

/** The list added below an answer, so a file the model only named can be opened too. */
export function filesNote(collected: CollectedFiles, saved: string): string {
  const { files, main, extras = [] } = collected;
  if (files.length === 0) return "";
  const link = (path: string) => `[${path.replace(/[[\]\\]/g, "\\$&")}](${encoded(join(saved, path))})`;
  const list = (paths: readonly string[]) => paths.map((path) => `- ${link(path)}`).join("\n");
  const body = main === undefined ? `Main result: not clear, so this is every file.\n\n${list(files.map(({ path }) => path))}`
    : `Main result: ${main.map(link).join(", ")}${extras.length ? `\n\nExtras: ${filesCount(extras.length)}\n\n${list(extras)}` : ""}`;
  return `\n\n---\n\nSaved files (this list is from ach, not from the model)\n\n${body}\n`;
}

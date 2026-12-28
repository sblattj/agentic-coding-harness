// What a prompt run's reader gets to see of a model's files. The model worked
// in a folder that is gone by then, so its paths are pointed at the saved
// copies, and the main result is told apart from what was left beside it.
import { tmpdir } from "node:os";
import { basename, extname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import type { CollectedFiles } from "./workspace.ts";

/** One work folder that no longer exists, and where its files are now. */
export interface Place {
  folder: string;
  /** The saved copy of the whole folder, when there is one. */
  saved?: string;
  /** Path in the work folder, with forward slashes, to the full path of the saved copy. */
  files: ReadonlyMap<string, string>;
  /** Paths in the work folder that were left out. */
  skipped?: readonly string[];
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
function endsAt(text: string, at: number, name: string): boolean {
  if (/^\\["'`nrt]/.test(text.slice(at, at + 2))) return true;
  // The end of `_path_` or `~~path~~`.
  if (/^(?:_{1,3}|~~)(?![\p{L}\p{N}_~/\\-]|\.[\p{L}\p{N}])/u.test(text.slice(at, at + 8))) return true;
  const rest = /^\.*/.exec(text.slice(at, at + 8))![0].length;
  const next = String.fromCodePoint(text.codePointAt(at + rest) ?? 32);
  if (rest > 0) return !/[\p{L}\p{N}_-]/u.test(next);
  // Prose without spaces can follow a file name directly, but then the name has an extension.
  return !(/\.\w+$/.test(name) ? /[\w/\\%+~@=$-]/ : /[\p{L}\p{N}_/\\%+~@=$-]/u).test(next);
}
/**
 * Whether nothing more of a path follows a slash that ends at `at`. A symbol that can start a name,
 * such as an opening bracket, `~` or `-`, goes on with the path. `{a,b}` and `*` stand for several files.
 */
const slashEndsAt = (text: string, at: number): boolean => at >= text.length
  || /^(?:\s|(?![[({<_\-.#@%&/\\!]|\p{Ps}|\p{Pi}|\p{Pd})\p{P}|(?!-)[!\p{Pd}](?![\p{L}\p{N}])|(?![-([{])[\p{Ps}\p{Pi}\p{Pd}](?![^\s/]*[./][\p{L}\p{N}])|~~(?![\p{L}\p{N}])|[`<>|]|\{[^{}\s/]*,[^{}\s]*\}|\\["'`nrt]|\.+(?![\p{L}\p{N}_/.-]))/u.test(text.slice(at, at + 200));

/** The spellings of one path. `saved` is undefined for a file that was left out. */
interface Target { path: string; spellings: string[]; saved: string | undefined }

function targets({ files, skipped = [] }: Place): Target[] {
  const all = new Map<string, string | undefined>(files);
  // A folder that holds a saved file was saved with it.
  for (const [path, copy] of files) {
    const parts = path.split("/");
    for (let end = 1; end < parts.length; end++) {
      const rest = "/" + parts.slice(end).join("/");
      if (copy.replaceAll("\\", "/").endsWith(rest)) all.set(parts.slice(0, end).join("/"), copy.slice(0, -rest.length));
    }
  }
  for (const path of skipped) if (!all.has(path)) all.set(path, undefined);
  return [...all].map(([path, copy]) => ({ path, spellings: spellings(path), saved: copy }));
}

/** The longest known path written at `at`. A trailing slash belongs to it. `saved` is undefined for a file that was left out. */
function known(text: string, at: number, candidates: readonly Target[]): { end: number; saved: string | undefined } | undefined {
  let best: { end: number; saved: string | undefined } | undefined;
  for (const { spellings: written, saved } of candidates) for (const one of written) {
    if (!text.startsWith(one, at)) continue;
    const end = at + one.length, slash = text[end] === "/" && slashEndsAt(text, end + 1);
    // `Final plan.html` is another file than the folder `Final`. In `out and index.html` or `out in 2.5 s` the folder is meant.
    if (!slash && !/\.\w+$/.test(one) && /^ (?:[\p{L}\p{N}_-]+|\(\d+\))\.[A-Za-z]\w/u.test(text.slice(end, end + 100))) continue;
    if ((slash || endsAt(text, end, one)) && end > (best?.end ?? -1)) best = { end, saved };
  }
  return best;
}

const NOT_SAVED = " (not saved)";
/** No path is longer, so nothing looks further ahead for the end of one. */
const LONGEST = 4096;

/**
 * Where a path that was not saved stops, and where the mark goes without breaking a link or code span.
 * `bare` is the end of the folder's own name, which can have spaces in it.
 */
function unsaved(text: string, from: number, at: number, link: boolean, bare = at): { end: number; mark: number } {
  const ahead = text.slice(at, bare + LONGEST), line = ahead.indexOf("\n");
  const lineEnd = line === -1 ? at + ahead.length : at + line;
  if (link) {
    let depth = 0;
    for (let end = at; end < lineEnd; end++) {
      if (text[end] === "(") depth++;
      if (text[end] === ")" && depth-- === 0) return { end, mark: end + 1 };
    }
  }
  const close = ({ "`": "`", "<": ">", '"': '"', "'": "'" } as Record<string, string>)[text[from - 1] ?? ""];
  const closeAt = close === undefined ? -1 : text.slice(at, lineEnd).indexOf(close);
  if (closeAt !== -1) {
    let end = at + closeAt;
    // In quotes the mark stays inside, so quoted data keeps its shape. An escaped quote is two characters.
    while (text[end - 1] === "\\") end--;
    return { end, mark: close === "`" || close === ">" ? end + 1 : end };
  }
  const end = bare + /^(?:\\ |\[[^\s\]]*\]|[^\s`"'<>)\]|*,;])*/.exec(text.slice(bare, lineEnd))![0].replace(/[.:!?\\]+$/, "").length;
  return { end, mark: end };
}

/** For each character, whether it is in a Markdown code block or code span, where `](` is not a link. */
function codeMap(text: string): (at: number) => boolean {
  const code = new Uint8Array(text.length);
  let fence: string | undefined, at = 0;
  for (const line of text.split("\n")) {
    // A fence can open in a list item. A list line inside the block is code, so it can't close it.
    const mark = (fence === undefined ? /^(?:[ \t>]|[-*+] |\d+[.)] )*(`{3,}(?=[^`]*$)|~{3,})(.*)$/ : /^[ \t>]*(`{3,}|~{3,})(.*)$/).exec(line);
    if (fence !== undefined || mark) code.fill(1, at, at + line.length);
    if (fence === undefined && mark) fence = mark[1];
    else if (fence !== undefined && mark && mark[1]![0] === fence[0] && mark[1]!.length >= fence.length && mark[2]!.trim() === "") fence = undefined;
    at += line.length + 1;
  }
  const runs = [...text.matchAll(/`+/g)].filter(({ index }) => !code[index]);
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i]!;
    for (let j = i + 1; j < runs.length && runs[j]!.index - open.index < LONGEST; j++) {
      if (runs[j]![0].length !== open[0].length) continue;
      if (!text.slice(open.index, runs[j]!.index).includes("\n\n")) {
        code.fill(1, open.index, runs[j]!.index);
        i = j;
      }
      break;
    }
  }
  return (index) => code[index] === 1;
}

/** A link to a saved file. */
const linkTo = (path: string): string => process.platform === "win32" ? pathToFileURL(path).href : encoded(path);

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
  const inCode = codeMap(text);
  let out = "", at = 0;
  while (at < text.length) {
    const link = text[at] === "]" && !inCode(at) ? /^\]\(<?/.exec(text.slice(at, at + 3))?.[0] : undefined;
    if (link !== undefined) {
      out += link;
      at += link.length;
      const dot = text.startsWith("./", at) ? 2 : 0;
      const found = known(text, at + dot, own);
      if (found?.saved !== undefined) {
        out += linkTo(found.saved);
        at = found.end;
      } else if (dot || found !== undefined) {
        const { mark } = unsaved(text, at, at, true);
        out += text.slice(at, mark) + NOT_SAVED;
        at = mark;
      }
      continue;
    }
    const hit = roots.find(({ name }) => text.startsWith(name, at) && (text[at + name.length] === "/" || endsAt(text, at + name.length, name)));
    if (hit === undefined) {
      out += text[at++];
      continue;
    }
    const scheme = /file:\/\/(?:localhost)?$/.exec(text.slice(Math.max(0, at - 16), at))?.[0] ?? "";
    const from = at - scheme.length;
    const inLink = !inCode(from) && /\]\(<?$/.test(text.slice(Math.max(0, from - 3), from));
    const write = (path: string): string => inLink || scheme !== "" ? encoded(path) : path;
    const rest = at + hit.name.length;
    const file = text[rest] === "/" ? known(text, rest + 1, hit.files) : undefined;
    const whole = file === undefined && (text[rest] !== "/" || slashEndsAt(text, rest + 1));
    const found = file ?? (whole && hit.place.saved !== undefined ? { end: rest, saved: hit.place.saved } : undefined);
    if (found?.saved !== undefined) {
      out += write(found.saved);
      at = found.end;
      continue;
    }
    // The whole name of a file that was left out is known, spaces too.
    const { end, mark } = unsaved(text, from, at, inLink, found?.end ?? rest);
    // `a//b`, `a/../b` and `my\ page.html` are other ways to write a saved path.
    const written = text.slice(rest + 1, end), escaped = written.includes("\\ ");
    const lookUp = (path: string): string | undefined => {
      if (whole) return undefined;
      const plain = posix.normalize(path.replaceAll("\\ ", " ").replace(/^\/+/, ""));
      const folder = plain.endsWith("/") ? hit.files.find((one) => one.path === plain.slice(0, -1))?.saved : undefined;
      return folder === undefined ? hit.place.files.get(plain) : folder + "/";
    };
    // `#` and `?` can be part of the name, so the whole text goes first.
    const [, path = "", after = ""] = /^(.*?)((?::\d+)*|[#?].*)$/s.exec(written) ?? [];
    const full = lookUp(written), copy = full ?? lookUp(path), position = full === undefined ? after : "";
    if (copy !== undefined) {
      out += (escaped ? copy.replaceAll(" ", "\\ ") : write(copy)) + position;
      at = end;
      continue;
    }
    out += text.slice(at, mark) + NOT_SAVED;
    at = mark;
  }
  return out;
}

/** The paths that `text` names in full, in the order it names them: by path, or by a file name that only one of them has. */
function named(text: string, paths: readonly string[], folder: string): string[] {
  for (const name of names(folder)) text = text.replaceAll(name + "/", "./");
  const byName = new Map<string, string | undefined>();
  for (const path of paths) byName.set(basename(path), byName.has(basename(path)) ? undefined : path);
  for (const path of paths) byName.set(path, path);
  const candidates = new Map([...byName].flatMap(([name, path]) => spellings(name).map((written) => [written, path] as const)));
  const lengths = [...new Set([...candidates.keys()].map(({ length }) => length))].sort((a, b) => b - a);
  const found = new Set<string>();
  for (let at = 0; at < text.length; at++) {
    if (/[\w./\\%~-]/.test(text[at - 1] ?? "")) continue;
    const start = text.startsWith("./", at) ? at + 2 : at;
    for (const length of lengths) {
      const written = text.slice(start, start + length);
      if (!candidates.has(written) || !endsAt(text, start + length, written)) continue;
      // `notes` is also a plain word, so it counts only when it is set apart. `Makefile` is not.
      if (!/[./\p{Lu}]/u.test(written) && start === at && !/[`"'(<[*]/.test(text[at - 1] ?? "")) continue;
      const path = candidates.get(written);
      if (path !== undefined) found.add(path);
      at = start + length - 1;
      break;
    }
  }
  return [...found];
}

/** Folders that tools make. Leaving out something in them says nothing about the result. */
const TOOL_FOLDERS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".cache"]);
const typeOf = (path: string): string => extname(path).toLowerCase();

/** The rule for the main result; docs/WORKFLOW.md says it in one sentence. */
export function tellMainApart(collected: CollectedFiles, prompt: string, answer: string, folder: string): CollectedFiles {
  const paths = collected.files.map(({ path }) => path);
  if (paths.length === 0) return { ...collected, mainFrom: "none" };
  // A link without an extension, such as `python`, is a tool's too.
  const skipped = collected.skipped.filter(({ path, reason }) => !path.split("/").some((part) => TOOL_FOLDERS.has(part))
    && (reason !== "symbolic link" || extname(path) !== ""));
  const leftOut = skipped.map(({ path }) => path);
  const all = [...paths, ...leftOut];
  const inPrompt = named(prompt, all, folder), inAnswer = named(answer, all, folder);
  const [main, mainFrom] = inPrompt.length ? [inPrompt, "prompt"] as const
    // An answer also names its notes, so only files like the first one count.
    : inAnswer.length ? [inAnswer.filter((path) => typeOf(path) === typeOf(inAnswer[0]!)), "answer"] as const
    : paths.length === 1 && skipped.every(({ reason }) => reason === "symbolic link") ? [paths, "only file"] as const : [undefined, "unknown"] as const;
  // What was asked for is not here in full, so nothing else is called the result.
  if (main === undefined || main.some((path) => leftOut.includes(path))) return { ...collected, mainFrom: "unknown" };
  return { ...collected, main: paths.filter((path) => main.includes(path)), extras: paths.filter((path) => !main.includes(path)), mainFrom };
}

export const filesCount = (count: number): string => `${count} file${count === 1 ? "" : "s"}`;
const NO_FILES = "none, the model left no files in its work folder";
/** The first ones, so a run with hundreds of files can't flood the log. */
const first = (lines: string[]): string[] => lines.length <= 10 ? lines : [...lines.slice(0, 10), `and ${lines.length - 10} more`];

/** One member's files for the terminal: the main result, then where the rest is. */
export function fileLines(collected: CollectedFiles, saved: string): string[] {
  const { files, skipped, main, extras = [], mainFrom } = collected;
  if (mainFrom === undefined) return files.length ? [`files: ${files.length} in ${saved}`] : [];
  return [
    ...(files.length === 0 ? [skipped.length ? "saved files: none" : `saved files: ${NO_FILES}`]
      : main === undefined ? [`main result: not clear, ${filesCount(files.length)} in ${saved}`, ...first(files.map(({ path }) => path)).map((line) => `  ${line}`)]
      : first(main.map((path) => `main result: ${join(saved, path)}`))),
    ...(extras.length ? [`extras: ${filesCount(extras.length)} in ${saved}`] : []),
    ...first(skipped.map(({ path, reason }) => `not saved: ${path} (${reason})`)),
  ];
}

/** The list added below an answer, so a file the model only named can be opened too. */
export function filesNote(collected: CollectedFiles, saved: string): string {
  const { files, skipped, main, extras = [] } = collected;
  const name = (path: string) => path.replace(/[[\]\\]/g, "\\$&");
  const link = (path: string) => `[${name(path)}](${linkTo(join(saved, path))})`;
  const list = (paths: readonly string[]) => paths.map((path) => `- ${link(path)}`).join("\n");
  const body = files.length === 0 ? (skipped.length ? "None." : `${NO_FILES[0]!.toUpperCase()}${NO_FILES.slice(1)}. A file it names somewhere else is not part of this run.`)
    : main === undefined ? `Main result: not clear, so this is every file.\n\n${list(files.map(({ path }) => path))}`
    : `Main result: ${main.map(link).join(", ")}${extras.length ? `\n\nExtras: ${filesCount(extras.length)}\n\n${list(extras)}` : ""}`;
  const leftOut = skipped.length ? `\n\nNot saved:\n\n${skipped.map(({ path, reason }) => `- ${name(path)} (${reason})`).join("\n")}` : "";
  return `\n\n---\n\nSaved files (this list is from ach, not from the model)\n\n${body}${leftOut}\n`;
}

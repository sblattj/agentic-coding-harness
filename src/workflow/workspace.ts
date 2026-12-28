// The folders of a prompt run: one empty work folder per model, outside any
// project, and the copies of what each model left in it.
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { HarnessError } from "../core/types.ts";

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 1000;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git"]);
const PICTURES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

export interface Attachment { name: string; bytes: number; sha256: string; picture: boolean }
export interface CollectedFiles {
  /** Paths with forward slashes, relative to the model's collected folder. */
  files: { path: string; bytes: number; sha256: string; picture: boolean }[];
  skipped: { path: string; reason: string }[];
  /** Paths from `files`: what was asked for, and the rest. Both are absent when nothing tells them apart. */
  main?: string[];
  extras?: string[];
  /** What told them apart. Absent in runs saved before 0.54.0. */
  mainFrom?: "prompt" | "answer" | "only file" | "unknown" | "none";
}

export const isPicture = (path: string): boolean => PICTURES.has(extname(path).toLowerCase());
const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
const usage = (message: string): HarnessError => new HarnessError(message, "USAGE", 2);

/** Refuse a bad attachment before the run exists. */
export function checkAttachments(paths: readonly string[]): void {
  const names = new Map<string, string>();
  for (const path of paths) {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat === undefined) throw usage(`attach: no file at ${path}`);
    if (!stat.isFile()) throw usage(`attach: ${path} is not a file`);
    if (basename(path).includes(",")) throw usage(`attach: rename ${path}: codex splits picture names at a comma`);
    // Same name in another case is one file on macOS and Windows.
    const name = basename(path).toLowerCase();
    const earlier = names.get(name);
    if (earlier !== undefined) throw usage(`attach: ${earlier} and ${path} have the same file name`);
    names.set(name, path);
  }
}

export function saveAttachments(paths: readonly string[], target: string): Attachment[] {
  if (paths.length > 0) mkdirSync(target, { recursive: true, mode: 0o700 });
  return paths.map((path) => {
    const name = basename(path);
    const data = readFileSync(path);
    writeFileSync(join(target, name), data, { mode: 0o600, flag: "wx" });
    return { name, bytes: data.length, sha256: sha256(data), picture: isPicture(name) };
  });
}

/** An empty folder with a path free of symlinks, so hosts and sandboxes agree on it. */
export function makeWorkFolder(files: Record<string, string | Buffer> = {}): string {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), "ach-prompt-"));
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), data, { mode: 0o600 });
  }
  return folder;
}

/** A model can leave folders that nobody may write to or open. Links are not followed. */
function unlock(folder: string): void {
  if (!lstatSync(folder).isDirectory()) return;
  chmodSync(folder, 0o700);
  for (const entry of readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) unlock(join(folder, entry.name));
}

/** Returns why the folder is still there. A leftover folder is never worth a lost answer. */
export function removeWorkFolder(folder: string): string | undefined {
  const remove = () => rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  try {
    try { remove(); } catch { unlock(folder); remove(); }
    return undefined;
  } catch (error) {
    return `Could not remove ${folder}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Copy what a model made. Attachments it did not change are not its work. */
export function collectFiles(folder: string, attachments: readonly Attachment[], target: string): CollectedFiles {
  const result: CollectedFiles = { files: [], skipped: [] };
  const given = new Map(attachments.map(({ name, sha256 }) => [name, sha256]));
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const source = join(directory, entry.name);
      const path = relative(folder, source).split(sep).join("/");
      const skip = (reason: string) => { result.skipped.push({ path, reason }); };
      try {
        if (entry.isDirectory()) {
          if (SKIPPED_FOLDERS.has(entry.name)) skip("folder left out");
          else visit(source);
          continue;
        }
        if (entry.isSymbolicLink()) { skip("symbolic link"); continue; }
        if (!entry.isFile()) { skip("not a regular file"); continue; }
        const { size } = lstatSync(source);
        if (size > MAX_FILE_BYTES) { skip("over 20 MB"); continue; }
        const hash = sha256(readFileSync(source));
        if (given.get(path) === hash) continue;
        if (result.files.length >= MAX_FILES) { skip(`more than ${MAX_FILES} files`); continue; }
        mkdirSync(dirname(join(target, path)), { recursive: true, mode: 0o700 });
        copyFileSync(source, join(target, path));
        result.files.push({ path, bytes: size, sha256: hash, picture: isPicture(path) });
      } catch (error) {
        skip(error instanceof Error ? error.message : String(error));
      }
    }
  };
  // The model may have removed its folder, or put a link to some other place there.
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    return { files: [], skipped: [{ path: ".", reason: "the model removed or replaced its folder" }] };
  }
  try {
    visit(folder);
  } catch (error) {
    result.skipped.push({ path: ".", reason: error instanceof Error ? error.message : String(error) });
  }
  return result;
}

/** The one line added to a prompt that has attachments. The rest is sent as written. */
export function attachmentNote(names: readonly string[]): string {
  return names.length === 0 ? "" : `\n\nAttached in the current folder: ${names.join(", ")}`;
}

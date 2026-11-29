// Argv prefix that makes `process.execPath <file.ts>` run TypeScript in a child:
// tsx's loader under Node, nothing under Bun (it runs .ts natively). Bun 1.3
// (the release-binary pin before #275) cannot load tsx at all ("Cannot find module
// './cjs/index.cjs'"), so a child spawned with `--import tsx` dies there (#272).
// Resolved to an absolute URL so a child with another cwd still finds it.
export const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
export const TSX_LOADER: string[] = isBun ? [] : ["--import", import.meta.resolve("tsx")];

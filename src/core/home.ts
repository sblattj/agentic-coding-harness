import os from "node:os";

/**
 * The user's home directory, honoring a runtime change to $HOME.
 *
 * Node's os.homedir() re-reads $HOME on every call (POSIX) but Bun's returns
 * the value captured at process start, so a test or wrapper that sets
 * process.env.HOME in-process would silently get the real home under Bun.
 * This mirrors Node's own rule: a non-empty $HOME wins on POSIX; on win32
 * (where Node reads USERPROFILE) and otherwise, defer to os.homedir().
 */
export function homeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fallback: () => string = os.homedir,
): string {
  const home = env.HOME;
  if (platform !== "win32" && home !== undefined && home !== "") return home;
  return fallback();
}

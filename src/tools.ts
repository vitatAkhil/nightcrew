/**
 * Tool path resolution — finds absolute paths of programs in fixed folders.
 * Never uses PATH (fixes S4036). Used by preflight and every spawn.
 */
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";

const searchDirs = [
  dirname(process.execPath), // node/npm live here
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  join(process.env.HOME || "", ".local", "bin"),
];

/** Return the absolute path of `prog` in fixed directories, or undefined. */
export function findTool(prog: string): string | undefined {
  for (const dir of searchDirs) {
    const candidate = join(dir, prog);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** Find the tirion binary: TIRION_BIN first, then search fixed dirs. */
export function findTirion(): string | undefined {
  if (process.env.TIRION_BIN) {
    return process.env.TIRION_BIN;
  }
  return findTool("tirion");
}

/** Find the git binary. */
export function findGit(): string | undefined {
  return findTool("git");
}

/** Find the npm binary: NPM_BIN first, then search fixed dirs. */
export function findNpm(): string | undefined {
  if (process.env.NPM_BIN) {
    return process.env.NPM_BIN;
  }
  return findTool("npm");
}

/** Find the gh binary: GH_BIN first, then search fixed dirs. */
export function findGh(): string | undefined {
  if (process.env.GH_BIN) {
    return process.env.GH_BIN;
  }
  return findTool("gh");
}

/** Check whether a remote URL points to a fork (vitatAkhil/*). */
export const ALLOWED_FORKS = ["vitatAkhil/node-schedule", "vitatAkhil/express"];

export function isForkRemote(url: string): boolean {
  for (const fork of ALLOWED_FORKS) {
    if (url === fork ||
        url === fork + ".git" ||
        url === "git@github.com:" + fork ||
        url === "git@github.com:" + fork + ".git" ||
        url === "https://github.com/" + fork ||
        url === "https://github.com/" + fork + ".git") {
      return true;
    }
  }
  return false;
}

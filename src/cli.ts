#!/usr/bin/env node
/**
 * CLI entry point for NightTrace.
 * Reads config from .env, runs preflight checks, then executes the night shift.
 */
import { findTirion, findGit, findNpm, findGh, isForkRemote } from "./tools.js";
import { runCommand } from "./run.js";

const nightName = process.env.NIGHT_NAME ?? new Date().toISOString().slice(0, 10);
const runsDir = process.env.NIGHTTRACE_RUNS_DIR ?? "runs";

// ─── Parse --until override ─────────────────────────────────────────
function parseUntil(): string | undefined {
  const raw = process.argv.find((v, i, a) => a[i - 1] === "--until");
  if (!raw) return undefined;
  // Accept HH:MM or +<n>s / +<n>m (relative)
  if (!raw.match(/^\d{1,2}:\d{2}$/) && !raw.match(/^\+\d+(s|m)$/)) {
    console.error(`--until must be HH:MM or +N<s|m> (relative), got: ${raw}`);
    process.exit(1);
  }
  return raw;
}

// ─── Preflight ───────────────────────────────────────────────────────
async function preflight(target: string): Promise<void> {
  const errors: string[] = [];

  // tirion
  const tirionPath = findTirion();
  if (!tirionPath) {
    errors.push("tirion not found (set TIRION_BIN or install tirion)");
  }

  // git
  const gitPath = findGit();
  if (!gitPath) {
    errors.push("git not found");
  }

  // npm
  const npmPath = findNpm();
  if (!npmPath) {
    errors.push("npm not found");
  }

  // gh
  const ghPath = findGh();
  if (!ghPath) {
    errors.push("gh not found (install GitHub CLI)");
  }

  if (errors.length > 0) {
    console.error("preflight failed:");
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }

  // remote check – TARGET_REPO must be fork
  const targetRepo = process.env.TARGET_REPO;
  if (!targetRepo) {
    errors.push("TARGET_REPO not set in .env");
  } else if (!isForkRemote(targetRepo)) {
    errors.push(`TARGET_REPO must be a fork remote, got: ${targetRepo}`);
  }

  // remote check – read target folder's real origin remote and verify
  if (gitPath && target) {
    try {
      const result = await runCommand(gitPath, ["remote", "get-url", "origin"], { cwd: target, timeout: 10_000 });
      const remoteUrl = result.stdout.trim();
      if (remoteUrl && !isForkRemote(remoteUrl)) {
        errors.push(`target origin remote must be a fork, got: ${remoteUrl}`);
      }
    } catch {
      // if target doesn't have a remote yet, skip
    }
  }

  // time config – refuse bad NIGHT_STOP / NIGHT_LAST_JOB before any work
  try {
    const { validateTimeValues } = await import("./night.js");
    validateTimeValues();
  } catch (err: any) {
    errors.push(`bad time config: ${err.message}`);
  }

  if (errors.length > 0) {
    console.error("preflight failed:");
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
}

// ─── Main ────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  // Skip preflight if requested (tests, etc.)
  if (process.env.NIGHTTRACE_SKIP_PREFLIGHT) {
    await runNight();
    return;
  }

  const target = process.argv.find((v, i, a) => a[i - 1] === "--target") ?? process.env.TARGET;
  if (!target) {
    console.error("--target required");
    process.exit(1);
  }

  await preflight(target);
  await runNight();
}

async function runNight(): Promise<void> {
  const { runNight: executeNight } = await import("./night.js");
  const target = process.argv.find((v, i, a) => a[i - 1] === "--target") ?? process.env.TARGET;
  if (!target) {
    console.error("--target required");
    process.exit(1);
  }
  const until = parseUntil();
  await executeNight(`${runsDir}/${nightName}`, target, until);
}

main().catch((e) => {
  console.error("nightcrew fatal:", e);
  process.exit(1);
});

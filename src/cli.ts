#!/usr/bin/env node
/**
 * CLI entry point for NightTrace.
 * Reads config from .env, runs preflight checks, then executes the night shift.
 */
import { findTirion, findGit, findNpm, findGh } from "./tools.js";

const nightName = process.env.NIGHT_NAME ?? new Date().toISOString().slice(0, 10);
const runsDir = process.env.NIGHTTRACE_RUNS_DIR ?? "runs";

// ─── Preflight ───────────────────────────────────────────────────────
async function preflight(): Promise<void> {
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

  // remote check – accept both https and git@ SSH URLs
  const targetRepo = process.env.TARGET_REPO;
  if (!targetRepo) {
    errors.push("TARGET_REPO not set in .env");
  } else {
    const remoteOk = targetRepo === "vitatAkhil/node-schedule" ||
      targetRepo === "vitatAkhil/node-schedule.git" ||
      targetRepo === "git@github.com:vitatAkhil/node-schedule" ||
      targetRepo === "git@github.com:vitatAkhil/node-schedule.git";
    if (!remoteOk) {
      errors.push(`TARGET_REPO must be vitatAkhil/node-schedule, got: ${targetRepo}`);
    }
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

  await preflight();
  await runNight();
}

async function runNight(): Promise<void> {
  const { runNight: executeNight } = await import("./night.js");
  const target = process.argv.find((v, i, a) => a[i - 1] === "--target") ?? process.env.TARGET;
  if (!target) {
    console.error("--target required");
    process.exit(1);
  }
  await executeNight(`${runsDir}/${nightName}`, target);
}

main().catch((e) => {
  console.error("nightcrew fatal:", e);
  process.exit(1);
});

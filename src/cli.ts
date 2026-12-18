#!/usr/bin/env node

/**
 * NightTrace CLI — entry point.
 *
 * Usage: npm run night -- --target <path>
 * The night's name is today's date in NIGHT_TZ, or NIGHT_NAME env override.
 */
import { mkdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { runNight } from "./night.js";
import { appendLog } from "./log.js";
import { writeState, readState } from "./state.js";

/**
 * Bug B: Preflight check — verify tirion, git, npm, gh are available
 * and that the target's origin remote is the expected fork.
 */
async function preflightCheck(target: string): Promise<void> {
	// Allow tests to skip preflight (they use fake targets)
	if (process.env.NIGHTTRACE_SKIP_PREFLIGHT) return;

	// Resolve tirion binary: TIRION_BIN, else "tirion" on PATH, else ~/.local/bin/tirion
	const tirionBin = process.env.TIRION_BIN
		|| "tirion"
		|| (existsSync(`${process.env.HOME}/.local/bin/tirion`) ? `${process.env.HOME}/.local/bin/tirion` : "tirion");

	const tools = [
		{ name: "tirion", bin: tirionBin },
		{ name: "git", bin: "git" },
		{ name: "npm", bin: "npm" },
		{ name: "gh", bin: "gh" },
	];

	for (const t of tools) {
		const result = spawnSync(t.bin, ["--version"], { timeout: 5000, encoding: "utf8" });
		if (result.status !== 0) {
			throw new Error(`Preflight failed: ${t.name} is not available (${result.stderr?.trim() || "not found"})`);
		}
	}

	// Check that the target's origin remote points to the expected fork
	const remoteResult = spawnSync("git", ["remote", "get-url", "origin"], { cwd: target, encoding: "utf8" });
	const remoteUrl = remoteResult.stdout?.trim() || "";
	// Accept both SSH (git@github.com:) and HTTPS (https://github.com/) formats
	if (!remoteUrl.includes("github.com/vitatAkhil/node-schedule")) {
		throw new Error(`Preflight failed: target origin is ${remoteUrl}, expected github.com/vitatAkhil/node-schedule`);
	}

	console.log("Preflight OK: tirion, git, npm, gh available; origin is vitatAkhil/node-schedule");
}

function parseArgs(): { target: string; onlyJobId?: string } {
	const args = process.argv.slice(2);
	let target = process.cwd();
	let onlyJobId: string | undefined;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--target" && args[i + 1]) {
			target = args[i + 1];
			i++;
		} else if (args[i] === "--only" && args[i + 1]) {
			onlyJobId = args[i + 1];
			i++;
		}
	}
	return { target, onlyJobId };
}

function getRunsDir(): string {
	return process.env.NIGHTTRACE_RUNS_DIR ?? "runs";
}

function getNightName(): string {
	// Allow NIGHT_NAME env override (used by tests)
	if (process.env.NIGHT_NAME) {
		return process.env.NIGHT_NAME;
	}
	const tz = process.env.NIGHT_TZ || "Asia/Kolkata";
	const now = new Date();
	const date = new Date(now.toLocaleString("en-US", { timeZone: tz }));
	return date.toISOString().slice(0, 10);
}

async function main() {
	const { target, onlyJobId } = parseArgs();
	const nightName = getNightName();
	const runsDir = getRunsDir();
	const nightDir = `${runsDir}/${nightName}`;

	process.env.NIGHT_NAME = nightName;

	mkdirSync(nightDir, { recursive: true });

	// Store target path in state so all agents can read it
	// Only write if state doesn't already exist (preserve job state on resume)
	const existing = readState<{ step: string; target: string; onlyJobId?: string }>(`${nightDir}/state.json`);
	if (!existing) {
		await writeState(`${nightDir}/state.json`, { step: "init", target, onlyJobId });
	} else if (onlyJobId) {
		// Update onlyJobId if provided on resume
		existing.onlyJobId = onlyJobId;
		await writeState(`${nightDir}/state.json`, existing);
	}

	await appendLog("NightTrace", `Starting night ${nightName} for ${target}`);

	// Bug B: Preflight before starting the night
	await preflightCheck(target);

	const result = await runNight(nightDir, target);

	await appendLog("NightTrace", `Night ${nightName} finished: ${result.status}`);
	console.log(`NightTrace ${nightName} finished: ${result.status}`);
}

main().catch((err: unknown) => {
	console.error("NightTrace failed:", err);
	process.exit(1);
});

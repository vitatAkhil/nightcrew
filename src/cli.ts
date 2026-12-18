#!/usr/bin/env node

/**
 * NightCrew CLI — entry point.
 *
 * Usage: npm run night -- --target <path>
 * The night's name is today's date in NIGHT_TZ, or NIGHT_NAME env override.
 */
import { mkdirSync } from "node:fs";
import { runNight } from "./night.js";
import { appendLog } from "./log.js";
import { writeState, readState } from "./state.js";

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
	return process.env.NIGHTCREW_RUNS_DIR ?? "runs";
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

	await appendLog("NightCrew", `Starting night ${nightName} for ${target}`);

	const result = await runNight(nightDir, target);

	await appendLog("NightCrew", `Night ${nightName} finished: ${result.status}`);
	console.log(`NightCrew ${nightName} finished: ${result.status}`);
}

main().catch((err: unknown) => {
	console.error("NightCrew failed:", err);
	process.exit(1);
});

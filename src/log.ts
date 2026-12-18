/**
 * Logging — appends "time, agent, what happened" to runs/night-shift.log.
 * Times are ISO 8601 with NIGHT_TZ offset, e.g. 2026-12-18T02:27:32+05:30.
 * Uses NIGHTTRACE_RUNS_DIR for the runs directory (default: "runs").
 */
import { appendFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";

function getRunsDir(): string {
	return process.env.NIGHTTRACE_RUNS_DIR ?? "runs";
}

function getRunsDirSync(): string {
	return getRunsDir();
}

/** Format Date as ISO 8601 with the NIGHT_TZ offset, e.g. 2026-12-18T02:27:32+05:30. */
export function toIsoWithTz(d: Date): string {
	const tz = process.env.NIGHT_TZ ?? "Asia/Kolkata";
	// Get the offset in minutes for the target timezone
	const tzStr = d.toLocaleString("en-US", { timeZone: tz });
	const tzDate = new Date(tzStr);
	const utcOffset = -(d.getTimezoneOffset() * 60000 - (tzDate.getTime() - d.getTime()));
	const offsetHours = Math.trunc(utcOffset / 3600000);
	const offsetMins = Math.abs(Math.round(utcOffset / 60000) % 60);
	const sign = offsetHours >= 0 ? "+" : "-";
	const hh = String(Math.abs(offsetHours)).padStart(2, "0");
	const mm = String(offsetMins).padStart(2, "0");

	// Build the date-time part in the target timezone
	const year = tzDate.getUTCFullYear();
	const month = String(tzDate.getUTCMonth() + 1).padStart(2, "0");
	const day = String(tzDate.getUTCDate()).padStart(2, "0");
	const hour = String(tzDate.getUTCHours()).padStart(2, "0");
	const min = String(tzDate.getUTCMinutes()).padStart(2, "0");
	const sec = String(tzDate.getUTCSeconds()).padStart(2, "0");

	return `${year}-${month}-${day}T${hour}:${min}:${sec}${sign}${hh}:${mm}`;
}

export async function appendLog(agent: string, message: string): Promise<void> {
	const runsDir = getRunsDirSync();
	const logPath = `${runsDir}/night-shift.log`;
	mkdirSync(runsDir, { recursive: true });
	const time = toIsoWithTz(new Date());
	const line = `${time}, ${agent}, ${message}`;
	await appendFile(logPath, line + "\n");
}

/** Synchronous getter so other modules can resolve the runs dir without await. */
export function getRunsDirForAgent(): string {
	return getRunsDirSync();
}

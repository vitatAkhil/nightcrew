/**
 * Logging — appends "time, agent, what happened" to runs/night-shift.log.
 */
import { appendFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";

const LOG_PATH = "runs/night-shift.log";

export async function appendLog(agent: string, message: string): Promise<void> {
	mkdirSync("runs", { recursive: true });
	const tz = process.env.NIGHT_TZ || "Asia/Kolkata";
	const night = process.env.NIGHT_NAME || "unknown";
	const time = new Date().toLocaleString("en-US", { timeZone: tz, timeZoneName: undefined })
		.replace(",", "");
	const line = `${time}, ${night}, ${agent}, ${message}`;
	await appendFile(LOG_PATH, line + "\n");
}

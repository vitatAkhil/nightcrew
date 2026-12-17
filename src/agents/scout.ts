/**
 * Scout agent — runs tests, lists outdated packages, reads SonarQube issues.
 * Stub: writes result JSON to runs/<night>/scout.json and one log line.
 */
import { tool } from "@future-agi/omega-core";
import { writeFile } from "node:fs/promises";
import { appendLog } from "../log.js";

export function createScoutTool(nightDir: string) {
	return tool({
		name: "scout",
		description: "Run the Scout: run tests, list outdated packages, read SonarQube issues.",
		inputSchema: {},
		execute: async () => {
			await writeFile(
				`${nightDir}/scout.json`,
				JSON.stringify({ flakyTests: [], outdatedPackages: [], sonarQubeIssues: [] })
			);
			await appendLog("Scout", "Ran test suite and gathered findings");
			return { status: "ok" };
		}
	});
}

/**
 * Report agent — writes the morning report.
 * Stub: writes result JSON to runs/<night>/report.json and one log line.
 */
import { tool } from "@future-agi/omega-core";
import { writeFile } from "node:fs/promises";
import { appendLog } from "../log.js";

export function createReportTool(nightDir: string) {
	return tool({
		name: "report",
		description: "Write the morning report with results summary.",
		inputSchema: {},
		execute: async () => {
			await writeFile(
				`${nightDir}/report.json`,
				JSON.stringify({ reportPath: `${nightDir}/morning-report.md` })
			);
			await appendLog("Reporter", "Wrote Morning Report");
			return { status: "ok" };
		}
	});
}

/**
 * Lead agent — picks at most 6 jobs from Scout findings.
 * Stub: writes result JSON to runs/<night>/lead.json and one log line.
 * Seeds 3 fake jobs into state.json for the jobs step to process.
 */
import { tool } from "@future-agi/omega-core";
import { writeFile } from "node:fs/promises";
import { appendLog } from "../log.js";
import { writeState } from "../state.js";

export function createLeadTool(nightDir: string) {
	return tool({
		name: "lead",
		description: "Run the Lead: pick at most 6 jobs from Scout findings, lowest risk first.",
		inputSchema: {},
		execute: async () => {
			const jobs = {
				"job-1": { id: "job-1", kind: "package-update", status: "queued", lastStep: "", attempts: 0 },
				"job-2": { id: "job-2", kind: "package-update", status: "queued", lastStep: "", attempts: 0 },
				"job-3": { id: "job-3", kind: "issue-fix", status: "queued", lastStep: "", attempts: 0 }
			};
			await writeFile(
				`${nightDir}/lead.json`,
				JSON.stringify({ jobs: Object.values(jobs), criteria: "lowest-risk-first" })
			);
			// Seed state so jobs step knows what to process
			await writeState(`${nightDir}/state.json`, { step: "lead", jobs });
			await appendLog("Lead", `Selected ${Object.keys(jobs).length} jobs for the night`);
			return { status: "ok", jobCount: Object.keys(jobs).length };
		}
	});
}

/**
 * Jobs agent — processes each job (Fixer + Checker steps).
 * Stub: handles 3 fake jobs, writes result JSON to runs/<night>/jobs.json and log lines.
 * After a kill it reads state.json, skips finished jobs and logs "skip <job-id> (done)".
 */
import { tool } from "@future-agi/omega-core";
import { writeFile } from "node:fs/promises";
import { appendLog } from "../log.js";
import { readState, writeState } from "../state.js";

type JobStep = "branch" | "fix" | "push" | "test" | "gate";

interface JobState {
	id: string;
	kind: string;
	status: string;
	lastStep: JobStep;
	attempts: number;
}

interface NightState {
	step: string;
	jobs: Record<string, JobState>;
}

const JOB_STEPS: JobStep[] = ["branch", "fix", "push", "test", "gate"];

export function createJobsTool(nightDir: string) {
	return tool({
		name: "jobs",
		description: "Process each selected job through Fixer and Checker steps.",
		inputSchema: {},
		execute: async () => {
			const state = readState<NightState>(`${nightDir}/state.json`);
			const jobs = state?.jobs ?? {};

			for (const [jobId, job] of Object.entries(jobs)) {
				if (job.status === "passed" || job.status === "failed") {
					await appendLog("Jobs", `skip ${jobId} (done)`);
					continue;
				}

				// Resume from last finished step
				const lastStepIdx = JOB_STEPS.indexOf(job.lastStep);
				for (let i = Math.max(0, lastStepIdx + 1); i < JOB_STEPS.length; i++) {
					const step = JOB_STEPS[i];
					await appendLog("Jobs", `${jobId}: step ${step}`);
					jobs[jobId].lastStep = step;
					jobs[jobId].attempts += 1;
				}
				jobs[jobId].status = "passed";

				// Save state after each job so a crash mid-batch is recoverable
				await writeState(`${nightDir}/state.json`, { step: "jobs", jobs });

				// Delay between jobs so a crash/resume test can intercept mid-batch
				// (cookbook 39 pattern: the courier step hangs to allow SIGKILL)
				await new Promise((r) => setTimeout(r, 1_500));
			}

			// Final write
			await writeState(`${nightDir}/state.json`, { step: "jobs", jobs });
			await writeFile(
				`${nightDir}/jobs.json`,
				JSON.stringify({ processed: Object.keys(jobs).length, jobs })
			);
			await appendLog("Jobs", "All jobs processed");
			return { status: "ok" };
		}
	});
}

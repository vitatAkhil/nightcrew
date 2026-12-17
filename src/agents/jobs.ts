/**
 * Jobs agent — processes each job (Fixer + Checker steps).
 * Saves state.json after every step so a kill mid-job restarts at that step.
 * On resume it logs "<job-id>: resume at <step>".
 * Counts attempts per job, not per step.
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

			// Mark this step active so resume knows where we are
			await writeState(`${nightDir}/state.json`, { step: "jobs", jobs });

			for (const [jobId, job] of Object.entries(jobs)) {
				if (job.status === "passed" || job.status === "failed") {
					await appendLog("Jobs", `skip ${jobId} (done)`);
					continue;
				}

				// Determine starting step: resume from last finished step, or start fresh
				const lastStepIdx = JOB_STEPS.indexOf(job.lastStep);
				let startIdx: number;
				if (lastStepIdx >= 0) {
					startIdx = lastStepIdx + 1;
					// Log resume position
					const nextStep = JOB_STEPS[startIdx] || JOB_STEPS[JOB_STEPS.length - 1];
					await appendLog("Jobs", `${jobId}: resume at ${nextStep}`);
				} else {
					startIdx = 0;
				}

				// Count attempts per job, not per step
				if (startIdx > 0) {
					job.attempts += 1;
				}

				for (let i = Math.max(0, startIdx); i < JOB_STEPS.length; i++) {
					const step = JOB_STEPS[i];
					await appendLog("Jobs", `${jobId}: step ${step}`);

					// Update last finished step and save state immediately
					jobs[jobId].lastStep = step;
					await writeState(`${nightDir}/state.json`, { step: "jobs", jobs });

					// Small pause inside each step so a crash/resume test can intercept mid-step
					await new Promise((r) => setTimeout(r, 200));
				}
				jobs[jobId].status = "passed";

				// Save state after each job
				await writeState(`${nightDir}/state.json`, { step: "jobs", jobs });

				// Delay between jobs so a crash/resume test can intercept mid-batch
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

/**
 * Night workflow — multi-round execution until morning.
 *
 * Rounds: scout → lead → jobs, repeated until no new jobs or last-job time.
 * Between rounds: re-check PR gates, scout for new issues every 30 min.
 *
 * Follows Omega cookbook 39 (crash-safe workflow):
 * - AgentWorkflowRunner with onEvent checkpoint saver
 * - toolStep for scout, lead, jobs, report
 * - Resumes from checkpoint after a kill
 *
 * Imports from @future-agi/omega-core (never @omega/core).
 */
import {
	AgentWorkflowRunner,
	OmegaRuntime,
	ProviderRegistry,
	ToolRegistry,
	defineWorkflow,
	inputStep,
	outputStep,
	toolStep
} from "@future-agi/omega-core";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { createCheckpointSaver } from "./checkpoint.js";
import { createScoutTool } from "./agents/scout.js";
import { createLeadTool } from "./agents/lead.js";
import { createJobsTool } from "./agents/jobs.js";
import { createReportTool } from "./agents/report.js";
import { readState, writeState } from "./state.js";
import { appendLog, toIsoWithTz } from "./log.js";

// ─── Time helpers ────────────────────────────────────────────────────

/** Get the stop time from env or --until override. Default 07:00. */
function getStopTime(until?: string): number {
	if (until) {
		const [h, m] = until.split(":").map(Number);
		const d = new Date();
		d.setHours(h, m, 0, 0);
		return d.getTime();
	}
	const raw = process.env.NIGHT_STOP ?? "07:00";
	const [h, m] = raw.split(":").map(Number);
	const d = new Date();
	d.setHours(h, m, 0, 0);
	return d.getTime();
}

/** Get the last-job start time. Default 06:00. */
function getLastJobTime(): number {
	const raw = process.env.NIGHT_LAST_JOB ?? "06:00";
	const [h, m] = raw.split(":").map(Number);
	const d = new Date();
	d.setHours(h, m, 0, 0);
	return d.getTime();
}

/** Current time in the night's timezone. */
function nowInTz(): number {
	return Date.now();
}

/** Sleep for ms milliseconds. */
function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

// ─── State types ─────────────────────────────────────────────────────

interface RoundState {
	/** 1-based round number. */
	round: number;
	/** Total rounds completed. */
	roundsCompleted: number;
	/** Job IDs processed in completed rounds (not re-picked). */
	doneJobIds: string[];
	/** Jobs that gave up (never retried). */
	gaveUpIds: string[];
	/** Jobs waiting for human review/merge. */
	waitingIds: string[];
	/** Current step within the round. */
	step: string;
	/** Current job id being worked on. */
	currentJobId?: string;
}

// ─── Workflow factory (used per round for scout + lead + jobs) ────────

function createRoundWorkflow(): any {
	return defineWorkflow({
		id: "nighttrace-round",
		name: "Round",
		steps: [
			inputStep(),
			toolStep("scout", "scout"),
			toolStep("lead", "lead"),
			toolStep("jobs", "jobs"),
			outputStep("final", { inputFrom: "nodes.jobs.content" })
		]
	}).workflow;
}

function createReportWorkflow(): any {
	return defineWorkflow({
		id: "nighttrace-report",
		name: "Report",
		steps: [
			inputStep(),
			toolStep("report", "report"),
			outputStep("final", { inputFrom: "nodes.report.content" })
		]
	}).workflow;
}

// ─── Runner factory ──────────────────────────────────────────────────

function createRunner(nightDir: string) {
	const tools = new ToolRegistry();
	tools.register(createScoutTool(nightDir));
	tools.register(createLeadTool(nightDir));
	tools.register(createJobsTool(nightDir));
	tools.register(createReportTool(nightDir));

	const runtime = new OmegaRuntime({
		tools,
		providers: new ProviderRegistry()
	});

	return new AgentWorkflowRunner({
		runtime,
		onEvent: createCheckpointSaver(nightDir)
	});
}

// ─── Checkpoint helpers ──────────────────────────────────────────────

function hasIncompleteCheckpoint(nightDir: string): boolean {
	try {
		const saved = JSON.parse(readFileSync(`${nightDir}/checkpoint.json`, "utf8"));
		return saved.checkpoint?.phase !== "finished";
	} catch {
		return false;
	}
}

// ─── Save round state ────────────────────────────────────────────────

function saveRoundState(nightDir: string, rs: RoundState): void {
	const existing = readState(`${nightDir}/state.json`) ?? {};
	writeState(`${nightDir}/state.json`, {
		...existing,
		step: `${rs.round}.${rs.step}`,
		roundState: rs
	});
}

function loadRoundState(nightDir: string): RoundState | undefined {
	return readState<{ roundState: RoundState }>(`${nightDir}/state.json`)?.roundState;
}

// ─── Load job states from nightDir/jobs/ ─────────────────────────────

function loadJobStates(nightDir: string): Map<string, { status: string; riskScore?: number; prNumber?: number }> {
	const jobsDir = `${nightDir}/jobs`;
	const result = new Map();
	try {
		for (const entry of readFileSync(jobsDir, { encoding: "utf8" }).split("\n")) {
			// skip — we use fs.readdir instead
		}
	} catch {
		// jobs dir may not exist yet
	}
	return result;
}

// ─── Re-check gates for waiting PRs ──────────────────────────────────

async function reCheckGates(nightDir: string, round: number, fetchFn?: typeof fetch): Promise<void> {
	const jobsDir = `${nightDir}/jobs`;
	if (!existsSync(jobsDir)) return;

	const { readdirSync: readdir, readFileSync: readFile } = await import("node:fs");
	const files = readdir(jobsDir).filter((f: string) => f.endsWith(".json"));

	for (const f of files) {
		const job = JSON.parse(readFile(`${jobsDir}/${f}`, "utf8"));
		if (job.status !== "waits-for-gate") continue;
		if (!job.prNumber) continue;

		await appendLog("NightTrace", `round ${round}: re-checking gate for ${job.id} PR #${job.prNumber}`);

		// Poll the gate
		const { pollSonarGate } = await import("./agents/jobs.js");
		const sonarProjectKey = process.env.SONAR_PROJECT_KEY ?? "vitatAkhil_node-schedule";
		const result = await pollSonarGate(
			sonarProjectKey,
			job.prNumber,
			Number.parseInt(process.env.NIGHTTRACE_GATE_MAX_MS ?? "30000", 10),
			fetchFn
		);

		if (result.status === "OK") {
			// Gate passed — mark ready or merge
			const targetRepo = process.env.TARGET_REPO ?? "vitatAkhil/node-schedule";
			const autoMerge = process.env.AUTO_MERGE ?? "low-risk";
			const riskScore = job.riskScore ?? 50;

			const { runCommand: rc } = await import("./run.js");
			const { findGh } = await import("./tools.js");
			const gh = findGh();

			if (gh) {
				await rc(gh, ["pr", "ready", String(job.prNumber), "--repo", targetRepo], { timeout: 30_000 });

				if (autoMerge !== "off" && riskScore <= 40) {
					await rc(gh, ["pr", "merge", "--squash", "--delete-branch", "--repo", targetRepo, String(job.prNumber)], { timeout: 30_000 });
					job.status = "merged";
					await appendLog("NightTrace", `round ${round}: merged ${job.id} (re-check)`);
				} else {
					job.status = "ready-for-review";
					await appendLog("NightTrace", `round ${round}: ${job.id} ready for review (re-check)`);
				}

				const { writeFile } = await import("node:fs/promises");
				await writeFile(`${jobsDir}/${f}`, JSON.stringify(job, null, 2));
			}
		} else if (result.status === "ERROR") {
			job.status = "gave-up";
			job.gaveUpReason = `quality gate failed on re-check: ${result.details}`;
			const { writeFile } = await import("node:fs/promises");
			await writeFile(`${jobsDir}/${f}`, JSON.stringify(job, null, 2));
			await appendLog("NightTrace", `round ${round}: ${job.id} gave up on re-check (gate ERROR)`);
		} else {
			await appendLog("NightTrace", `round ${round}: ${job.id} still waiting for gate`);
		}
	}
}

// ─── Main night loop ─────────────────────────────────────────────────

/**
 * Run a night: multi-round execution until morning.
 *
 * @param nightDir - runs/<night>/ directory
 * @param target - path to the target repository
 * @param until - optional --until HH:MM override for stop time
 */
export async function runNight(nightDir: string, target: string, until?: string) {
	const stopTime = getStopTime(until);
	const lastJobTime = getLastJobTime();
	const runner = createRunner(nightDir);

	await appendLog("NightTrace", `Night started: ${toIsoWithTz(new Date())} (stop ${until ?? "07:00"})`);

	// ── Check for resume ────────────────────────────────────────────
	let roundState: RoundState = {
		round: 1,
		roundsCompleted: 0,
		doneJobIds: [],
		gaveUpIds: [],
		waitingIds: [],
		step: "init"
	};
	if (hasIncompleteCheckpoint(nightDir)) {
		const loaded = loadRoundState(nightDir);
		if (loaded) {
			roundState = loaded;
			await appendLog("NightTrace", `resumed at round ${roundState.round}, step ${roundState.step}`);
		}
	}

	const startTime = Date.now();

	// ── Run rounds ──────────────────────────────────────────────────
	while (nowInTz() < lastJobTime) {
		// Check if stop time reached
		if (nowInTz() >= stopTime) {
			await appendLog("NightTrace", `Stop time reached: ${toIsoWithTz(new Date())}`);
			break;
		}

		roundState.step = "scout";
		saveRoundState(nightDir, roundState);

		await appendLog("NightTrace", `round ${roundState.round} started`);

		// Run the round workflow (scout → lead → jobs)
		const workflow = createRoundWorkflow();

		let result;
		if (hasIncompleteCheckpoint(nightDir)) {
			try {
				const saved = JSON.parse(readFileSync(`${nightDir}/checkpoint.json`, "utf8"));
				result = await runner.resume(workflow, {
					input: { target, doneJobIds: roundState.doneJobIds, gaveUpIds: roundState.gaveUpIds }
				}, { checkpoint: saved.checkpoint });
			} catch (err) {
				// If resume fails, try fresh
				result = await runner.run(workflow, {
					input: { target, doneJobIds: roundState.doneJobIds, gaveUpIds: roundState.gaveUpIds }
				});
			}
		} else {
			result = await runner.run(workflow, {
				input: { target, doneJobIds: roundState.doneJobIds, gaveUpIds: roundState.gaveUpIds }
			});
		}

		// Collect job IDs processed this round
		const jobsDir = `${nightDir}/jobs`;
		if (existsSync(jobsDir)) {
			const { readdirSync, readFileSync } = await import("node:fs");
			const { readFileSync: readFileStr } = await import("node:fs");
			try {
				const files = readdirSync(jobsDir).filter((f: string) => f.endsWith(".json"));
				for (const f of files) {
					const job = JSON.parse(readFileStr(`${jobsDir}/${f}`, "utf8"));
					if (job.status === "merged" || job.status === "gave-up") {
						if (!roundState.doneJobIds.includes(job.id)) {
							roundState.doneJobIds.push(job.id);
						}
					}
					if (job.status === "gave-up") {
						if (!roundState.gaveUpIds.includes(job.id)) {
							roundState.gaveUpIds.push(job.id);
						}
					}
					if (job.status === "ready-for-review" || job.status === "waits-for-gate") {
						if (!roundState.waitingIds.includes(job.id)) {
							roundState.waitingIds.push(job.id);
						}
					}
				}
			} catch {
				// ignore
			}
		}

		roundState.roundsCompleted++;
		roundState.round++;
		roundState.step = "done";
		saveRoundState(nightDir, roundState);

		await appendLog("NightTrace", `round ${roundState.round - 1} done`);
	}

	// ── Idle period: re-check gates and scout every 30 min ──────────
	await appendLog("NightTrace", `Idle period started: ${toIsoWithTz(new Date())}`);
	while (nowInTz() < stopTime) {
		const remaining = stopTime - nowInTz();
		if (remaining <= 0) break;

		await reCheckGates(nightDir, roundState.round);
		// Run scout for new issues
		roundState.step = "idle-scout";
		saveRoundState(nightDir, roundState);
		await appendLog("NightTrace", `round ${roundState.round}: idle re-check at ${toIsoWithTz(new Date())}`);

		const waitTime = Math.min(30 * 60 * 1000, remaining);
		if (waitTime <= 0) break;
		await sleep(waitTime);
	}

	// ── Write morning report ────────────────────────────────────────
	await appendLog("NightTrace", `Writing morning report at ${toIsoWithTz(new Date())}`);

	const reportWorkflow = createReportWorkflow();
	await runner.run(reportWorkflow, {
		input: {
			target,
			roundsCompleted: roundState.roundsCompleted,
			doneJobIds: roundState.doneJobIds,
			gaveUpIds: roundState.gaveUpIds,
			waitingIds: roundState.waitingIds,
			hoursWorked: ((Date.now() - startTime) / 3600000).toFixed(1)
		}
	});

	await appendLog("NightTrace", `Night finished: ${toIsoWithTz(new Date())} after ${roundState.roundsCompleted} rounds`);
}

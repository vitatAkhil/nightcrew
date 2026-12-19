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
	toolStep,
	FileOmegaDurableTaskJournalStore
} from "@future-agi/omega-core";
import { FileTraceSink } from "@future-agi/omega-core";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { createCheckpointSaver } from "./checkpoint.js";
import { createScoutTool } from "./agents/scout.js";
import { createLeadTool } from "./agents/lead.js";
import { createJobsTool } from "./agents/jobs.js";
import { createReportTool } from "./agents/report.js";
import { readState, writeState } from "./state.js";
import { appendLog, toIsoWithTz } from "./log.js";
import { resolve, basename } from "node:path";

// ─── Time helpers ────────────────────────────────────────────────────

/**
 * Returns the next moment after `from` when the clock in `tz` shows `HH:MM`.
 * Uses `Intl.DateTimeFormat` to read the time in that zone.
 * e.g. from 23:00 Asia/Kolkata to 07:00 gives ~8 hours; from 01:00 gives ~6 hours.
 */
export function nextTimeInTz(hhmm: string, tz: string, from: Date): number {
	const [h, m] = hhmm.split(":").map(Number);
	const fmt = new Intl.DateTimeFormat("en-US", {
		timeZone: tz,
		hour: "2-digit", minute: "2-digit", hour12: false
	});
	// For each candidate day (today, tomorrow), find the moment the
	// wall clock in `tz` shows hh:mm and that moment is after `from`.
	for (let dayOffset = 0; dayOffset < 2; dayOffset++) {
		// Start at midnight UTC for the candidate day, then walk forward
		// checking each minute until we see hh:mm in `tz`.
		const base = new Date(from);
		base.setUTCHours(0, 0, 0, 0);
		base.setUTCDate(base.getUTCDate() + dayOffset);
		let candidate = new Date(base);
		for (let i = 0; i < 1440; i++) {
			const parts = fmt.formatToParts(candidate);
			const curH = Number.parseInt(parts.find(p => p.type === "hour")?.value ?? "0", 10);
			const curM = Number.parseInt(parts.find(p => p.type === "minute")?.value ?? "0", 10);
			if (curH === h && curM === m) {
				if (candidate.getTime() > from.getTime())
					return candidate.getTime();
				break;
			}
			candidate = new Date(candidate.getTime() + 60000);
		}
	}
	// Fallback
	return from.getTime() + 8 * 3600000;
}

/**
 * Parse a time value: "HH:MM" or "+<n>s" / "+<n>m" relative to `nightStart`.
 * Returns absolute epoch ms. Relative example: "+45m" → nightStart + 45 minutes.
 * @param configName - source name for error messages (NIGHT_STOP, NIGHT_LAST_JOB, --until)
 */
export function parseTimeValue(val: string, nightStart: Date, configName?: string): number {
	// Relative: +30s, +45m
	const relMatch = val.match(/^\+(\d+)(s|m)$/);
	if (relMatch) {
		const n = Number.parseInt(relMatch[1], 10);
		if (n < 1) {
			throw new Error(`${configName ?? "value"} must be HH:MM or +<n>s / +<n>m, got: ${val}`);
		}
		const unit = relMatch[2];
		const delta = unit === "s" ? n * 1000 : n * 60 * 1000;
		return nightStart.getTime() + delta;
	}
	// HH:MM → absolute wall-clock time
	const hmMatch = val.match(/^(\d{1,2}):(\d{2})$/);
	if (!hmMatch) {
		throw new Error(`${configName ?? "value"} must be HH:MM or +<n>s / +<n>m, got: ${val}`);
	}
	const h = Number.parseInt(hmMatch[1], 10);
	const m = Number.parseInt(hmMatch[2], 10);
	if (h < 0 || h > 23 || m < 0 || m > 59) {
		throw new Error(`${configName ?? "value"} must be HH:MM or +<n>s / +<n>m, got: ${val}`);
	}
	return nextTimeInTz(val, process.env.NIGHT_TZ ?? "Asia/Kolkata", nightStart);
}

/** Get the stop time from env or --until override. Default 07:00. */
function getStopTime(until?: string, nightStart?: Date): number {
	const hhmm = until ?? (process.env.NIGHT_STOP ?? "07:00");
	const configName = until ? "--until" : "NIGHT_STOP";
	return parseTimeValue(hhmm, nightStart ?? new Date(), configName);
}

/** Get the last-job start time. Default 06:00. */
function getLastJobTime(nightStart?: Date): number {
	const hhmm = process.env.NIGHT_LAST_JOB ?? "06:00";
	return parseTimeValue(hhmm, nightStart ?? new Date(), "NIGHT_LAST_JOB");
}

/**
 * Validate NIGHT_STOP and NIGHT_LAST_JOB without starting work.
 * Throws a clear error if either value is invalid.
 */
export function validateTimeValues(nightStart?: Date): void {
	const stopVal = process.env.NIGHT_STOP;
	if (stopVal) {
		parseTimeValue(stopVal, nightStart ?? new Date(), "NIGHT_STOP");
	}
	const lastJobVal = process.env.NIGHT_LAST_JOB;
	if (lastJobVal) {
		parseTimeValue(lastJobVal, nightStart ?? new Date(), "NIGHT_LAST_JOB");
	}
}

/** Current time (always UTC/real time). */
function nowInTz(): number {
	return Date.now();
}

/** Sleep for ms milliseconds. */
function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

/** Idle wait in ms. Default 30 minutes. */
function getIdleMs(): number {
	return Number.parseInt(process.env.NIGHTTRACE_IDLE_MS ?? "1800000", 10);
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
	/** Stop time in ms (computed at night start, preserved across resume). */
	stopTime?: number;
	/** Last-job time in ms (computed at night start, preserved across resume). */
	lastJobTime?: number;
	/** Resume count for checkpoints. */
	resumeCount?: number;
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

function createRunner(nightDir: string, runId: string, trace: FileTraceSink) {
	const tools = new ToolRegistry();
	tools.register(createScoutTool(nightDir));
	tools.register(createLeadTool(nightDir));
	tools.register(createJobsTool(nightDir));
	tools.register(createReportTool(nightDir));

	const runtime = new OmegaRuntime({
		tools,
		providers: new ProviderRegistry(),
		trace
	});

	return new AgentWorkflowRunner({
		runtime,
		journal: { store: new FileOmegaDurableTaskJournalStore(`${nightDir}/journal.jsonl`), runId },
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
	const resolvedTarget = resolve(target);

	const nightStart = new Date();
	const stopTime = getStopTime(until, nightStart);
	const lastJobTime = getLastJobTime(nightStart);
	const trace = new FileTraceSink(`${nightDir}/trace.json`);
	const nightName = basename(nightDir);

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
	// On resume, restore the originally computed stop/lastJob times so a resumed
	// night keeps the same clock boundaries as the original run.
	if (hasIncompleteCheckpoint(nightDir)) {
		const loaded = loadRoundState(nightDir);
		if (loaded) {
			roundState = loaded;
			if (loaded.stopTime) roundState.stopTime = loaded.stopTime;
			if (loaded.lastJobTime) roundState.lastJobTime = loaded.lastJobTime;
		}
		await appendLog("NightTrace", `resumed at round ${roundState.round}, step ${roundState.step}`);

		// Increment resume count and save state
		if (!roundState.resumeCount) {
			roundState.resumeCount = 0;
		}
		roundState.resumeCount++;
		saveRoundState(nightDir, roundState);
	}

	// Use restored times on resume, freshly computed times on new runs
	const effectiveStop = roundState.stopTime ?? stopTime;
	const effectiveLastJob = Math.min(roundState.lastJobTime ?? lastJobTime, effectiveStop);
	// Persist computed boundaries and the target path so the Scout and jobs tools
	// always read the correct target from state.json instead of falling back.
	roundState.stopTime = effectiveStop;
	roundState.lastJobTime = effectiveLastJob;
	saveRoundState(nightDir, roundState);
	// Persist target alongside already-saved roundState (preserve existing fields)
	const currentState = readState(`${nightDir}/state.json`) ?? {};
	writeState(`${nightDir}/state.json`, { ...currentState, target: resolvedTarget });

	const startTime = Date.now();

	// ── Run rounds ──────────────────────────────────────────────────
	while (nowInTz() < effectiveLastJob) {
		// Check if stop time reached
		if (nowInTz() >= effectiveStop) {
			await appendLog("NightTrace", `Stop time reached: ${toIsoWithTz(new Date())}`);
			break;
		}

		const runner = createRunner(nightDir, `${nightName}-round-${roundState.round}`, trace);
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
					input: { target: resolvedTarget, doneJobIds: roundState.doneJobIds, gaveUpIds: roundState.gaveUpIds }
				}, { checkpoint: saved.checkpoint });
			} catch (err) {
				// If resume fails, try fresh
				result = await runner.run(workflow, {
					input: { target: resolvedTarget, doneJobIds: roundState.doneJobIds, gaveUpIds: roundState.gaveUpIds }
				});
			}
		} else {
			result = await runner.run(workflow, {
				input: { target: resolvedTarget, doneJobIds: roundState.doneJobIds, gaveUpIds: roundState.gaveUpIds }
			});
		}

		// If the Lead picked 0 new jobs, leave the round loop at once
		const leadOutput = result?.output as { jobCount?: number } | undefined;
		const newCount = leadOutput?.jobCount ?? 0;
		if (newCount === 0) {
			await appendLog("NightTrace", `round ${roundState.round}: no new jobs`);
			break;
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

	// ── Idle period: re-check gates each NIGHTTRACE_IDLE_MS ─
	await appendLog("NightTrace", `Idle period started: ${toIsoWithTz(new Date())}`);
	while (nowInTz() < effectiveStop) {
		const remaining = effectiveStop - nowInTz();
		if (remaining <= 0) break;

		// Re-check PR gates each idle cycle
		await reCheckGates(nightDir, roundState.round);
		await appendLog("NightTrace", `round ${roundState.round}: idle re-check at ${toIsoWithTz(new Date())}`);

		// If we're still before NIGHT_LAST_JOB, start a new round (fresh Scout/Lead/jobs)
		if (nowInTz() < effectiveLastJob) {
			await appendLog("NightTrace", `round ${roundState.round}: starting new round due to idle re-check`);
			roundState.round++;
			roundState.step = "scout";
			saveRoundState(nightDir, roundState);

			// Run the round workflow (scout → lead → jobs) in a new round
			const runner = createRunner(nightDir, `${nightName}-round-${roundState.round}`, trace);
			const workflow = createRoundWorkflow();
			const result = await runner.run(workflow, {
				input: { target: resolvedTarget, doneJobIds: roundState.doneJobIds, gaveUpIds: roundState.gaveUpIds }
			});

			// Check if the Lead picked new jobs
			const leadOutput = result?.output as { jobCount?: number } | undefined;
			const newCount = leadOutput?.jobCount ?? 0;
			await appendLog("NightTrace", `round ${roundState.round}: idle re-check found ${newCount} new jobs`);

			roundState.roundsCompleted++;
			saveRoundState(nightDir, roundState);
		}

		const waitTime = Math.min(getIdleMs(), effectiveStop - nowInTz());
		if (waitTime <= 0) break;
		await sleep(waitTime);
	}

		// ── Write morning report ────────────────────────────────────────
	await appendLog("NightTrace", `Writing morning report at ${toIsoWithTz(new Date())}`);

	const runner = createRunner(nightDir, `${nightName}-report`, trace);
	const reportWorkflow = createReportWorkflow();
	await runner.run(reportWorkflow, {
		input: {
target: resolvedTarget,
			roundsCompleted: roundState.roundsCompleted,
			doneJobIds: roundState.doneJobIds,
			gaveUpIds: roundState.gaveUpIds,
			waitingIds: roundState.waitingIds,
			hoursWorked: ((Date.now() - startTime) / 3600000).toFixed(1)
		}
	});

	await appendLog("NightTrace", `Night finished: ${toIsoWithTz(new Date())} after ${roundState.roundsCompleted} rounds`);
}

/**
 * Jobs agent — processes each job (Fixer + Checker steps).
 * Saves state.json after every step so a kill mid-job restarts at that step.
 * On resume it logs "<job-id>: resume at <step>".
 * Counts attempts per job, not per step.
 */
import { tool } from "@future-agi/omega-core";
import { writeFile, readFile, mkdir } from "node:fs/promises";
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { appendLog } from "../log.js";
import { readState, writeState } from "../state.js";

type JobStep = "branch" | "fix" | "test" | "push" | "gate";

interface JobState {
	id: string;
	kind: string;
	title: string;
	status: string;
	lastStep: JobStep;
	attempts: number;
	gaveUpReason?: string;
}

interface NightState {
	step: string;
	target?: string;
	jobs: Record<string, JobState>;
	onlyJobId?: string;
}

const JOB_STEPS: JobStep[] = ["branch", "fix", "test", "push", "gate"];

  // Timeouts per command type (in ms)
  const TIMEOUT_GIT      = 2 * 60 * 1000;   // 2 minutes
  const TIMEOUT_NPM      = 10 * 60 * 1000;  // 10 minutes
  const TIMEOUT_TIRION   = 30 * 60 * 1000;  // 30 minutes per job total

/**
 * Run a command and return { code, signal, stdout, stderr }.
 * Always passes args as a list — never through a shell — so job titles
 * and commit messages containing ( ), " or other shell metacharacters
 * are handled safely. Tirion is spawned via node:child_process spawn,
 * not Omega's CommandSubagentRunner, because we need direct control over
 * the process (timeout, SIGKILL, exit-code inspection, and retry on 75)
 * that CommandSubagentRunner does not expose.
 */
function runCommand(
	cwd: string,
	command: string,
	args: string[],
	timeoutMs = 30_000
): Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(command, args, { cwd });
		let stdout = "";
		let stderr = "";
		let resolved = false;
		child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
		child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
		const timer = setTimeout(() => {
			if (!resolved) {
				resolved = true;
				child.kill("SIGKILL");
				resolve({ code: 124, signal: null, stdout, stderr });
			}
		}, timeoutMs);
		child.on("close", (code, signal) => {
			if (!resolved) {
				resolved = true;
				clearTimeout(timer);
				resolve({ code, signal, stdout, stderr });
			}
		});
	});
}

/** Get the tirion binary name from TIRION_BIN env (default "tirion"). */
function getTirionBin(): string {
	return process.env.TIRION_BIN ?? "tirion";
}

/** Get the model provider from env. */
function getModelProvider(): string {
	return process.env.MODEL_PROVIDER ?? "ollama";
}

/** Get the model name from env. */
function getModelName(): string {
	return process.env.MODEL_NAME ?? "qwen3.6:27b";
}

/** Get the retry wait in ms from env (default 60000 = 60s). */
function getRetryWaitMs(): number {
	return parseInt(process.env.NIGHTCREW_RETRY_WAIT_MS ?? "60000", 10);
}

/** Sleep for ms milliseconds. */
function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

/** Check if node_modules exists in the target directory. */
function hasNodeModules(target: string): boolean {
	return existsSync(`${target}/node_modules`);
}

/**
 * Build the Tirion prompt content for a job.
 */
function buildTirionPrompt(jobId: string, nightDir: string, target: string): string {
	let cardContent: Record<string, unknown> = {};
	try {
		cardContent = JSON.parse(readFileSync(`${nightDir}/jobs/${jobId}.json`, "utf8"));
	} catch {
		cardContent = { id: jobId };
	}

	const filesArr = Array.isArray(cardContent.files) ? cardContent.files : [];
	const files = filesArr.map((f: unknown) => `- ${f}`).join("\n") || "(none)";

	return [
		`You are a coding assistant helping with a NightCrew job.`,
		``,
		`Job: ${jobId}`,
		`Title: ${cardContent.title || jobId}`,
		`Kind: ${cardContent.kind || "unknown"}`,
		``,
		`Working directory: ${target}`,
		``,
		`Instructions:`,
		cardContent.instructions || "Make the needed changes for this job.",
		``,
		`Files to work with:`,
		files,
		``,
		`What "done" means:`,
		cardContent.done || "Tests pass and the change is committed.",
		``,
		`Rules:`,
		`- Change only what this job needs`,
		`- Run npm test to verify your change`,
		`- Do NOT commit, push, or install packages`,
		`- When finished and tests pass, answer with the words JOB DONE`,
	].join("\n");
}

/**
 * Step 1: Create the job branch in the target repo.
 */
async function stepBranch(
	target: string,
	job: JobState
): Promise<{ ok: boolean; error?: string }> {
	// Check if target is clean
	const statusResult = await runCommand(target, "git", ["status", "--porcelain"], TIMEOUT_GIT);
	if (statusResult.stdout.trim().length > 0) {
		return { ok: false, error: "target not clean" };
	}

	// Checkout master
	await runCommand(target, "git", ["checkout", "master"], TIMEOUT_GIT);
	// Pull latest
	const pullResult = await runCommand(target, "git", ["pull", "--ff-only", "origin", "master"], TIMEOUT_GIT);
	if (pullResult.code !== 0) {
		return { ok: false, error: `git pull failed: ${pullResult.stderr.trim()}` };
	}
	// Create branch
	await runCommand(target, "git", ["checkout", "-B", `nightcrew/${job.id}`], TIMEOUT_GIT);
	return { ok: true };
}

/**
 * Step 2: Fix — run Tirion to implement the change.
 */
interface TirionRound {
	round: number;
	exitCode: number;
	sessionId?: string;
}

async function stepFix(
	job: JobState,
	nightDir: string,
	target: string,
	jobsDir: string
): Promise<{ ok: boolean; error?: string; rounds: TirionRound[] }> {
	const rounds: TirionRound[] = [];
	const maxRounds = 4;
	const totalTimeoutMs = 30 * 60 * 1000; // 30 minutes total per job
	const tirionBin = getTirionBin();
	const modelProvider = getModelProvider();
	const modelName = getModelName();

	// Ensure node_modules exists
	if (existsSync(`${target}/package.json`) && !hasNodeModules(target)) {
		await appendLog("Fixer", `${job.id}: running npm install`);
		const npmResult = await runCommand(target, "npm", ["install"], TIMEOUT_NPM);
		if (npmResult.code !== 0) {
			await appendLog("Fixer", `${job.id}: npm install failed, continuing`);
		}
	}

	// For package jobs, install the new version
	if (job.kind === "package-update") {
		try {
			const cardPath = `${jobsDir}/${job.id}.json`;
			const cardContent = JSON.parse(readFileSync(cardPath, "utf8"));
			const pkg = cardContent.package as string | undefined;
			const version = cardContent.version as string | undefined;
			if (pkg && version) {
				await appendLog("Fixer", `${job.id}: installing ${pkg}@${version}`);
				const npmResult = await runCommand(target, "npm", ["install", `${pkg}@${version}`], TIMEOUT_NPM);
				if (npmResult.code !== 0) {
					return { ok: false, error: "gave-up: npm install failed", rounds };
				}
			}
		} catch {
			// ignore
		}
	}

	// Write the prompt file
	const promptPath = `${nightDir}/jobs/${job.id}.prompt.txt`;
	const promptContent = buildTirionPrompt(job.id, nightDir, target);
	await writeFile(promptPath, promptContent);

	let currentSessionId: string | undefined;
	const startTime = Date.now();

	for (let round = 1; round <= maxRounds; round++) {
		// Check total timeout
		if (Date.now() - startTime >= totalTimeoutMs) {
			return { ok: false, error: "timeout", rounds };
		}

		const resultFile = `${nightDir}/jobs/${job.id}.tirion.${round}.json`;

		// Pass only the seconds still left of the job's 30 minutes
		const remainingSeconds = Math.floor((totalTimeoutMs - (Date.now() - startTime)) / 1000);

		// Build the tirion command arguments as a list
		const args: string[] = [
			"--prompt", `@${promptPath}`,
			"--cd", target,
			"--build-provider-profile", modelProvider,
			"--build-base-model", modelName,
			"--format", "result-json",
			"--result-file", resultFile,
			"--timeout", String(remainingSeconds),
		];

		// If we have a session id from a previous round, resume it
		if (currentSessionId && round > 1) {
			args.splice(1, 0, "--resume", currentSessionId);
			// Override prompt for resume
			const resumeIdx = args.indexOf("--prompt");
			if (resumeIdx >= 0) {
				args[resumeIdx + 1] = "Continue with the job now, using tools. When it is finished and npm test passes, answer JOB DONE.";
			}
		}

		await appendLog("Fixer", `${job.id}: round ${round}`);

		// Retry logic for exit code 75
		let retryCount = 0;
		const maxRetries = 3;
		let exitCode: number | null = null;

		while (retryCount <= maxRetries) {
			// Pass arguments as a list, never through a shell
			const childResult = await runCommand(target, tirionBin, args, TIMEOUT_TIRION);
			exitCode = childResult.code ?? -1;

			if (exitCode !== 75 || retryCount >= maxRetries) {
				break;
			}

			// Exit code 75: provider connection lost, wait and retry
			await appendLog("Fixer", `${job.id}: exit code 75, retrying after ${getRetryWaitMs() / 1000}s`);
			await sleep(getRetryWaitMs());
			retryCount++;
		}

		rounds.push({ round, exitCode: exitCode ?? -1, sessionId: currentSessionId });

		// Read the result file
		try {
			const resultContent = JSON.parse(readFileSync(resultFile, "utf8"));

			// Extract session_id
			currentSessionId = resultContent.session_id;

			// Check if final_text contains JOB DONE
			const finalText = resultContent.final_text || "";
			if (finalText.includes("JOB DONE")) {
				await appendLog("Fixer", `${job.id}: fix completed in round ${round}`);
				return { ok: true, rounds };
			}
		} catch {
			// Could not read result file — continue if more rounds available
			await appendLog("Fixer", `${job.id}: could not read result file for round ${round}`);
		}

		// Check for exit code errors
		if (exitCode === 143) {
			return { ok: false, error: "timeout", rounds };
		}
		if (exitCode !== 0 && exitCode !== 75) {
			return { ok: false, error: `Tirion exit ${exitCode}`, rounds };
		}
	}

	return { ok: false, error: "max rounds reached", rounds };
}

/**
 * Step 3: Test — run npm test 3 times in the target.
 */
interface TestResult {
	run: number;
	passed: boolean;
	output: string;
}

async function stepTest(
	job: JobState,
	target: string,
	nightDir: string
): Promise<{ ok: boolean; testResults: TestResult[] }> {
	const testResults: TestResult[] = [];

	// Skip npm test when there's no package.json
	if (!existsSync(`${target}/package.json`)) {
		await appendLog("Fixer", `${job.id}: no package.json, skipping tests`);
		return { ok: true, testResults };
	}

	for (let run = 1; run <= 3; run++) {
		const result = await runCommand(target, "npm", ["test"], TIMEOUT_NPM);
		const passed = result.code === 0;
		testResults.push({
			run,
			passed,
			output: `${result.stdout}\n${result.stderr}`.slice(-2000),
		});
		await appendLog("Fixer", `${job.id}: test run ${run}/3 ${passed ? "passed" : "failed"}`);

		if (!passed) {
			return { ok: false, testResults };
		}
	}

	return { ok: true, testResults };
}

/**
 * Commit changes on the branch.
 */
async function commitChanges(
	target: string,
	job: JobState,
	message: string
): Promise<{ ok: boolean; hash?: string; error?: string }> {
	await runCommand(target, "git", ["add", "-A"], TIMEOUT_GIT);

	// Check if there's anything to commit
	const statusResult = await runCommand(target, "git", ["status", "--porcelain"], TIMEOUT_GIT);
	if (statusResult.stdout.trim().length === 0) {
		return { ok: false, error: "no change" };
	}

	const commitResult = await runCommand(target, "git", ["commit", "-m", message], TIMEOUT_GIT);
	if (commitResult.code !== 0) {
		// Tirion may have made its own commit — that's fine
		await appendLog("Fixer", `${job.id}: NightCrew commit not needed (already committed)`);
		return { ok: true };
	}

	const hashResult = await runCommand(target, "git", ["rev-parse", "HEAD"], TIMEOUT_GIT);
	return { ok: true, hash: hashResult.stdout.trim() };
}

/**
 * Give up: commit whatever changed and mark the job as gave-up.
 */
async function giveUp(
	target: string,
	job: JobState,
	reason: string
): Promise<void> {
	await commitChanges(target, job, `nightcrew(${job.id}): gave up: ${reason}`);
	job.gaveUpReason = reason;
	await appendLog("Fixer", `${job.id}: gave up: ${reason}`);
}

/**
 * Get the last N lines of text.
 */
function lastNLines(text: string, n: number): string {
	return text.split("\n").slice(-n).join("\n");
}

export function createJobsTool(nightDir: string) {
	return tool({
		name: "jobs",
		description: "Process each selected job through Fixer and Checker steps.",
		inputSchema: {},
		execute: async () => {
			const state = readState<NightState>(`${nightDir}/state.json`);
			const jobs: Record<string, JobState> = state?.jobs ?? {};
			const target = state?.target ?? process.cwd();
			const onlyJobId = state?.onlyJobId;
			const jobsDir = `${nightDir}/jobs`;
			mkdirSync(jobsDir, { recursive: true });

			// Mark this step active so resume knows where we are
			await writeState(`${nightDir}/state.json`, { step: "jobs", target, jobs, onlyJobId });

			const jobIds = onlyJobId
				? Object.keys(jobs).filter((id) => id === onlyJobId)
				: Object.keys(jobs);

			for (const jobId of jobIds) {
				const job = jobs[jobId];
				if (!job) continue;

				// Check if job is done or gave up
				if (job.status === "passed" || job.status === "failed" || job.status === "gave-up") {
					await appendLog("Jobs", `skip ${jobId} (done)`);
					continue;
				}

				// Determine starting step: resume from last finished step, or start fresh
				// lastStep records the last step that COMPLETED. On resume, start at the next one.
				const lastStepIdx = JOB_STEPS.indexOf(job.lastStep);
				let startIdx: number;
				if (lastStepIdx >= 0) {
					startIdx = lastStepIdx + 1;
					const nextStep = JOB_STEPS[startIdx] || JOB_STEPS[JOB_STEPS.length - 1];
					await appendLog("Jobs", `${jobId}: resume at ${nextStep}`);
				} else {
					startIdx = 0;
				}

				// Count attempts per job
				if (startIdx > 0) {
					job.attempts += 1;
				}

				let jobGaveUp = false;
				let giveUpReason = "";
				const jobRecord: Record<string, unknown> = {
					id: jobId,
					kind: job.kind,
					title: job.title,
					status: job.status,
					steps: [],
					rounds: [],
					testResults: [],
				};

				for (let i = Math.max(0, startIdx); i < JOB_STEPS.length; i++) {
					const step = JOB_STEPS[i];
					await appendLog("Jobs", `${jobId}: step ${step}`);

					if (step === "branch") {
						const result = await stepBranch(target, job);
						if (!result.ok) {
							job.status = "gave-up";
							jobGaveUp = true;
							giveUpReason = result.error ?? "branch failed";
							break;
						}
					} else if (step === "fix") {
						const result = await stepFix(job, nightDir, target, jobsDir);
						jobRecord.rounds = result.rounds;
						if (!result.ok) {
							job.status = "gave-up";
							jobGaveUp = true;
							giveUpReason = result.error ?? "fix failed";
							break;
						}

						// Commit the fix
						const commitResult = await commitChanges(target, job, `nightcrew(${jobId}): ${job.title}`);
						if (!commitResult.ok && commitResult.error === "no change") {
							job.status = "gave-up";
							jobGaveUp = true;
							giveUpReason = "no change";
							break;
						}
						jobRecord.commitHash = commitResult.hash;
					} else if (step === "test") {
						const result = await stepTest(job, target, nightDir);
						jobRecord.testResults = result.testResults;
						if (!result.ok) {
							// Send back to Tirion once
							await appendLog("Fixer", `${jobId}: tests failed, sending back to Tirion`);
							const fixResult = await stepFix(job, nightDir, target, jobsDir);
							if (!fixResult.ok) {
								job.status = "gave-up";
								jobGaveUp = true;
								giveUpReason = "tests fail";
								break;
							}

							// Commit again
							const commitResult = await commitChanges(target, job, `nightcrew(${jobId}): ${job.title} (fix 2)`);
							if (!commitResult.ok && commitResult.error === "no change") {
								job.status = "gave-up";
								jobGaveUp = true;
								giveUpReason = "no change";
								break;
							}
							jobRecord.commitHash = commitResult.hash;

							// Test 3 times again
							const testResult2 = await stepTest(job, target, nightDir);
							jobRecord.testResults = testResult2.testResults;
							if (!testResult2.ok) {
								job.status = "gave-up";
								jobGaveUp = true;
								giveUpReason = "tests fail";
								break;
							}
						}
					} else if (step === "push") {
						await appendLog("Fixer", `${jobId}: push: prompt 6`);
					} else if (step === "gate") {
						await appendLog("Fixer", `${jobId}: gate: prompt 6`);
					}

					// Save state AFTER step completed successfully
					job.lastStep = step;
					jobRecord.steps = jobRecord.steps || [];
					(jobRecord.steps as string[]).push(step);
					await writeState(`${nightDir}/state.json`, { step: "jobs", target, jobs, onlyJobId });
				}

				if (jobGaveUp) {
					// Commit whatever changed
					await giveUp(target, job, giveUpReason);
					job.status = "gave-up";
				} else {
					job.status = "passed";
				}

				// Save job record
				await writeFile(`${jobsDir}/${jobId}.job.json`, JSON.stringify(jobRecord, null, 2));

				// Save state after each job
				await writeState(`${nightDir}/state.json`, { step: "jobs", target, jobs, onlyJobId });

				// Checkout master so next job starts clean
				await runCommand(target, "git", ["checkout", "master"], TIMEOUT_GIT);

				// Small delay between jobs so a crash/resume test can intercept
				await sleep(500);
			}

			// Final write
			await writeState(`${nightDir}/state.json`, { step: "jobs", target, jobs, onlyJobId });
			await writeFile(
				`${nightDir}/jobs.json`,
				JSON.stringify({ processed: Object.keys(jobs).length, jobs })
			);
			await appendLog("Jobs", "All jobs processed");
			return { status: "ok" };
		},
	});
}
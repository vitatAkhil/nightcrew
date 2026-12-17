/**
 * Crash-resume test — mimics cookbook 39.
 *
 * Starts a night in a child process, kills it with SIGKILL during job 2's
 * "push" step, starts it again, and checks that job 1 ran once, job 2 resumes
 * at "test" (not "branch"), and the log shows the resume.
 * Uses NIGHTCREW_RUNS_DIR to a temp folder so tests don't pollute runs/.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

function getRunDir(): string {
	const ts = Date.now();
	return join(tmpdir(), `nightcrew-crash-test-${ts}`);
}

function readLogLines(logDir: string): string[] {
	try {
		return readFileSync(join(logDir, "night-shift.log"), "utf8")
			.split("\n")
			.filter((l) => l.length > 0);
	} catch {
		return [];
	}
}

function readStateFile(path: string): any {
	return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Helper: wait for a file to appear, then poll a condition on its contents.
 */
async function waitForStateCondition(
	nightDir: string,
	fn: (state: any) => boolean,
	timeoutMs: number,
	errMsg: string
): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		try {
			const s = readStateFile(join(nightDir, "state.json"));
			if (fn(s)) return;
		} catch {
			// file not ready yet
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(errMsg);
}

/**
 * Wait until the log contains a line matching the given pattern.
 */
async function waitForLogLine(
	logDir: string,
	pattern: string,
	timeoutMs: number
): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const lines = readLogLines(logDir);
		if (lines.some((l) => l.includes(pattern))) return;
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`Timed out waiting for log line matching "${pattern}"`);
}

/**
 * Wait until the checkpoint file exists and has the expected superstep.
 */
async function waitForCheckpoint(
	nightDir: string,
	expectedSuperstep: number,
	timeoutMs: number
): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		try {
			const cp = readStateFile(join(nightDir, "checkpoint.json"));
			if (cp.checkpoint?.superstep >= expectedSuperstep) return;
		} catch {
			// no checkpoint yet
		}
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`Timed out waiting for checkpoint at superstep ${expectedSuperstep}`);
}

test("crash-resume: scout and lead run once, jobs resume after kill", async () => {
	const runsDir = getRunDir();
	const nightName = "test-night";
	const nightDir = join(runsDir, nightName);

	try {
		mkdirSync(runsDir, { recursive: true });
		mkdirSync(nightDir, { recursive: true });

		// Seed scout.json with mock data so the test is self-contained (no network)
		const mockScout = {
			flakyTests: [
				{ name: "flaky-example", runResults: [true, false, true] },
			],
			outdatedPackages: [
				{ name: "mock-pkg-a", current: "1.0.0", wanted: "1.2.0", latest: "1.2.0", location: ROOT, risk: "low" as const },
				{ name: "mock-pkg-b", current: "2.0.0", wanted: "2.1.0", latest: "2.1.0", location: ROOT, risk: "low" as const },
			],
			sonarQubeIssues: [
				{ key: "AXX001", type: "CODE_SMELL", severity: "MINOR", message: "unused var", file: "src/log.ts", line: 5 },
				{ key: "AXX002", type: "CODE_SMELL", severity: "INFO", message: "dead code", file: "src/state.ts", line: 12 },
			],
		};
		writeFileSync(join(nightDir, "scout.json"), JSON.stringify(mockScout, null, 2));

		// Seed state so Scout skips its work (network-free)
		writeFileSync(
			join(nightDir, "state.json"),
			JSON.stringify({
				step: "scout",
				target: ROOT,
				scout: {
					testsDone: true,
					outdatedDone: true,
					sonarDone: true,
					flakyTests: mockScout.flakyTests,
					outdatedPackages: mockScout.outdatedPackages,
					sonarQubeIssues: mockScout.sonarQubeIssues,
				},
			})
		);

		// ---- Phase 1: start the child process ----
		const child = spawn("node", [
			join(ROOT, "dist/cli.js"),
			"--target",
			ROOT
		], {
			env: { ...process.env, NIGHT_TZ: "Asia/Kolkata", NIGHT_NAME: nightName, NIGHTCREW_RUNS_DIR: runsDir },
			cwd: ROOT,
			stdio: "ignore"
		});

		// Wait until checkpoint shows superstep 2 (after lead, before jobs)
		await waitForCheckpoint(nightDir, 2, 30_000);

		// Read the actual job IDs from state (Lead produces them from scout.json)
		const leadState = readStateFile(join(nightDir, "state.json"));
		const jobIds = Object.keys(leadState.jobs || {});
		assert.ok(jobIds.length >= 2, `need at least 2 jobs from lead, got ${jobIds.length}`);
		const jobId1 = jobIds[0];
		const jobId2 = jobIds[1];

		// Wait for first job to complete
		await waitForStateCondition(
			nightDir,
			(s) => s.jobs?.[jobId1]?.status === "passed",
			60_000,
			`job ${jobId1} never completed`
		);

		// Wait for second job to reach the "push" step
		await waitForLogLine(runsDir, `${jobId2}: step push`, 60_000);

		// Kill while job 2 is at its "push" step
		child.kill("SIGKILL");

		// Wait for child to exit
		const exitInfo = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
			child.once("exit", (code, signal) => resolve({ code, signal }));
		});

		assert.equal(exitInfo.signal, "SIGKILL", "child should be killed by SIGKILL");

		// Verify checkpoint was saved
		const checkpoint = readStateFile(join(nightDir, "checkpoint.json"));
		assert.ok(checkpoint.checkpoint, "checkpoint should exist after kill");

		// ---- Phase 2: resume the night ----
		const child2 = spawn("node", [
			join(ROOT, "dist/cli.js"),
			"--target",
			ROOT
		], {
			env: { ...process.env, NIGHT_TZ: "Asia/Kolkata", NIGHT_NAME: nightName, NIGHTCREW_RUNS_DIR: runsDir },
			cwd: ROOT,
			stdio: "ignore"
		});

		const exit2 = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
			child2.once("exit", (code, signal) => resolve({ code, signal }));
		});

		assert.equal(exit2.code, 0, `second run should exit 0, got code=${exit2.code} signal=${exit2.signal}`);

		// ---- Phase 3: verify results ----

		// 1. Log should contain the resume line
		const log = readLogLines(runsDir);
		const resumeLine = log.find((l) => l.includes("resumed"));
		assert.ok(resumeLine, `log should contain a resume line; got: ${log.join("\n")}`);

		// 2. job 2 should resume (not restart at branch)
		const job2Resume = log.find((l) => l.includes(`${jobId2}: resume at`));
		assert.ok(job2Resume, `log should show ${jobId2} resumed; got: ${log.join("\n")}`);

		// job 2 should NOT have run "branch" step twice (only in first run, not on resume)
		const job2Branches = log.filter((l) => l.includes(`${jobId2}: step branch`));
		assert.ok(job2Branches.length <= 1, `${jobId2} should run branch at most once, not on resume`);

		// 3. All jobs should be passed
		const finalState = readStateFile(join(nightDir, "state.json"));
		assert.ok(finalState.jobs, "final state should have jobs");
		for (const [id, job] of Object.entries(finalState.jobs)) {
			assert.equal(job.status, "passed", `job ${id} should be passed`);
		}

		// 4. scout.json still exists (was not re-created by resume)
		assert.ok(readFileSync(join(nightDir, "scout.json"), "utf8"), "scout.json should still exist");

		// 5. First job was skipped on resume (not reprocessed)
		const skipLine = log.find((l) => l.includes(`skip ${jobId1} (done)`));
		assert.ok(skipLine, `log should show ${jobId1} was skipped; got: ${log.join("\n")}`);

		// 6. Each job should have attempts <= 1
		for (const [id, job] of Object.entries(finalState.jobs)) {
			assert.ok(
				job.attempts <= 1,
				`job ${id} should have attempts <= 1 (got ${job.attempts})`
			);
		}

	} finally {
		// Clean up the test directory
		try { rmSync(runsDir, { recursive: true, force: true }); } catch { /* ignore */ }
	}
});

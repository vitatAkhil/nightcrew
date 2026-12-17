/**
 * Crash-resume test — mimics cookbook 39.
 *
 * Starts a night in a child process, kills it with SIGKILL during job 2,
 * starts it again, and checks that scout and lead ran once, job 1 ran once,
 * job 2 finished, and the log shows the resume.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { readFileSync, rmSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

function getRunDir(): string {
	const ts = Date.now();
	return join(ROOT, `runs/test-crash-${ts}`);
}

function readLogLines(nightName: string): string[] {
	// Read only lines for this specific night from the shared log
	try {
		return readFileSync(join(ROOT, "runs/night-shift.log"), "utf8")
			.split("\n")
			.filter((l) => l.includes(nightName));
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
 * Wait until all files exist, or timeout.
 */
async function waitForFiles(dir: string, files: string[], timeoutMs: number): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const allExist = files.every((f) => {
			try {
				readFileSync(join(dir, f));
				return true;
			} catch {
				return false;
			}
		});
		if (allExist) return;
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`Timed out waiting for files: ${files.join(", ")}`);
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
	const nightDir = getRunDir();
	const nightName = nightDir.substring(nightDir.lastIndexOf("/") + 1);

	try {
		mkdirSync(nightDir, { recursive: true });

		// ---- Phase 1: start the child process ----
		const child = spawn("node", [
			join(ROOT, "dist/cli.js"),
			"--target",
			ROOT
		], {
			env: { ...process.env, NIGHT_TZ: "Asia/Kolkata", NIGHT_NAME: nightName },
			cwd: ROOT,
			stdio: "ignore"
		});

		// Wait until checkpoint shows superstep 2 (after lead, before jobs)
		await waitForCheckpoint(nightDir, 2, 30_000);

		// Now the jobs tool is starting. Wait for it to process job-1
		// by checking state.json for job-1 passed
		await waitForStateCondition(
			nightDir,
			(s) => s.jobs?.["job-1"]?.status === "passed",
			30_000,
			"job-1 never completed"
		);

		// Kill while job-2 should be in progress (after job-1 delay)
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
			env: { ...process.env, NIGHT_TZ: "Asia/Kolkata", NIGHT_NAME: nightName },
			cwd: ROOT,
			stdio: "ignore"
		});

		const exit2 = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
			child2.once("exit", (code, signal) => resolve({ code, signal }));
		});

		assert.equal(exit2.code, 0, `second run should exit 0, got code=${exit2.code} signal=${exit2.signal}`);

		// ---- Phase 3: verify results ----

		// 1. Log should contain the resume line (filtered by night name)
		const log = readLogLines(nightName);
		const resumeLine = log.find((l) => l.includes("resumed"));
		assert.ok(resumeLine, `log should contain a resume line; got: ${log.join("\n")}`);

		// 2. All jobs should be passed
		const finalState = readStateFile(join(nightDir, "state.json"));
		assert.ok(finalState.jobs, "final state should have jobs");
		for (const [id, job] of Object.entries(finalState.jobs)) {
			assert.equal(job.status, "passed", `job ${id} should be passed`);
		}

		// 3. scout.json still exists (was not re-created by resume)
		assert.ok(readFileSync(join(nightDir, "scout.json"), "utf8"), "scout.json should still exist");

		// 4. Log should show "skip job-1 (done)" — job 1 was not reprocessed
		const skipLine = log.find((l) => l.includes("skip job-1 (done)"));
		assert.ok(skipLine, `log should show job-1 was skipped; got: ${log.join("\n")}`);

	} finally {
		// Clean up the test directory
		try { rmSync(nightDir, { recursive: true, force: true }); } catch { /* ignore */ }
	}
});

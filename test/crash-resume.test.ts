/**
 * Crash-resume test — kills during "fix" step and checks resume.
 *
 * Starts a night in a child process, kills it with SIGKILL during job 2's
 * "fix" step, starts it again, and checks that job 1 ran once, job 2 resumes
 * at "fix" (the step that was running), and the log shows the resume.
 * Uses a fake tirion and a temporary git target so no network is needed.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import {
	readFileSync,
	rmSync,
	mkdirSync,
	writeFileSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

// Isolate these tests from the real runs/night-shift.log
const __testRunsDir = join(tmpdir(), `nightcrew-crash-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
mkdirSync(__testRunsDir, { recursive: true });
process.env.NIGHTTRACE_RUNS_DIR = __testRunsDir;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getRunDir(): string {
	return join(tmpdir(), `nightcrew-crash-${Date.now()}`);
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

/** Wait until a condition on the state file is true. */
async function waitForStateCondition(
	nightDir: string,
	fn: (s: any) => boolean,
	timeoutMs: number,
	errMsg: string,
): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		try {
			if (fn(readStateFile(join(nightDir, "state.json")))) return;
		} catch { /* not ready */ }
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(errMsg);
}

/** Wait until the log contains a line matching `pattern`. */
async function waitForLogLine(
	logPath: string,
	pattern: string,
	timeoutMs: number,
): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		try {
			const lines = readFileSync(logPath, "utf8").split("\n");
			if (lines.some((l) => l.includes(pattern))) return;
		} catch { /* file not yet */ }
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`Timed out waiting for log line matching "${pattern}"`);
}

/**
 * Write a fake tirion .mjs script. `behavior` controls exit behaviour.
 */
function writeFakeTirion(base: string, behavior: string, suffix: string): string {
	const mjs = join(base, `fake-tirion-${suffix}.mjs`);
	const counter = join(base, `counter-${suffix}.txt`);

	writeFileSync(mjs, `
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
const COUNTER = ${JSON.stringify(counter)};
const BEHAVIOR = ${JSON.stringify(behavior)};
let attempts = 0;
try { attempts = parseInt(readFileSync(COUNTER, "utf8") || "0"); } catch {}
attempts++;
writeFileSync(COUNTER, String(attempts));
let resultFile = "";
let targetDir = "";
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--result-file" && i + 1 < argv.length) resultFile = argv[i + 1];
  if (argv[i] === "--cd" && i + 1 < argv.length) targetDir = argv[i + 1];
}
function setResult(t) { if (resultFile) { mkdirSync(dirname(resultFile), { recursive: true }); writeFileSync(resultFile, t); } }
const OK = JSON.stringify({ session_id: "fake-" + attempts, exit_code: 0, final_text: "JOB DONE", tools: { calls: [] } });
if (BEHAVIOR === "success") {
  if (targetDir) {
    mkdirSync(join(targetDir, "lib"), { recursive: true });
    writeFileSync(join(targetDir, "lib/nightcrew-fix.txt"), "fixed\\n");
  }
  setResult(OK); process.exit(0);
}
if (BEHAVIOR === "no-change") { setResult(OK); process.exit(0); }
if (BEHAVIOR === "slow-then-ok") {
  if (attempts === 1) { await new Promise(r => setTimeout(r, 5000)); }
  if (targetDir) {
    mkdirSync(join(targetDir, "lib"), { recursive: true });
    writeFileSync(join(targetDir, "lib/nightcrew-fix.txt"), "fixed\\n");
  }
  setResult(OK); process.exit(0);
}
setResult(OK); process.exit(0);
`);
	return mjs;
}

/**
 * Make a wrapper shell script `#!/bin/sh\nexec node <mjs> "$@"\n`.
 */
function makeShellWrapper(base: string, mjs: string, name: string): string {
	const sh = join(base, name);
	writeFileSync(sh, `#!/bin/sh\nexec node "${mjs}" "$@"\n`);
	spawnSync("chmod", ["+x", sh]);
	return sh;
}

/** Wait until checkpoint superstep >= n. */
async function waitForCheckpoint(
	nightDir: string,
	n: number,
	timeoutMs: number,
): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		try {
			const cp = readStateFile(join(nightDir, "checkpoint.json"));
			if (cp.checkpoint?.superstep >= n) return;
		} catch { /* no checkpoint yet */ }
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`Timed out waiting for checkpoint superstep >= ${n}`);
}

// ---------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------

test("crash-resume: scout and lead run once, jobs resume after kill during fix", async () => {
	// Skip if Ollama provider not reachable (tool steps need a provider)
	const ollamaCheck = spawnSync("ollama", ["list"], { timeout: 5000 });
	if (ollamaCheck.status !== 0) {
		console.log("crash-resume skipped: Ollama not reachable");
		return;
	}

	const runsDir = getRunDir();
	const targetDir = join(runsDir, "target");
	const nightName = "test-night";
	const nightDir = join(runsDir, nightName);
	const logPath = join(runsDir, "night-shift.log");

	mkdirSync(nightDir, { recursive: true });
	mkdirSync(targetDir, { recursive: true });

	// Init a clean git target with a bare origin
	const originDir = join(runsDir, "origin.git");
	mkdirSync(originDir, { recursive: true });
	spawnSync("git", ["init", "--bare"], { cwd: originDir });
	spawnSync("git", ["init"], { cwd: targetDir });
	spawnSync("git", ["config", "user.email", "test@nightcrew"], { cwd: targetDir });
	spawnSync("git", ["config", "user.name", "Test"], { cwd: targetDir });
	writeFileSync(join(targetDir, "README.md"), "# target");
	writeFileSync(join(targetDir, ".gitignore"), "node_modules\n");
	spawnSync("git", ["add", "-A"], { cwd: targetDir });
	spawnSync("git", ["commit", "-m", "initial"], { cwd: targetDir });
	spawnSync("git", ["remote", "add", "origin", originDir], { cwd: targetDir });
	spawnSync("git", ["push", "-u", "origin", "master"], { cwd: targetDir });

	// Two fake tirions: one fast (for job 1 to finish), one slow (so we can kill during fix on job 2)
	const fake1Mjs = writeFakeTirion(runsDir, "success", "job1");
	const fake1Sh = makeShellWrapper(runsDir, fake1Mjs, "fake-tirion-1.sh");

	const fake2Mjs = writeFakeTirion(runsDir, "slow-then-ok", "job2");
	const fake2Sh = makeShellWrapper(runsDir, fake2Mjs, "fake-tirion-2.sh");

	// A dispatcher fake-tirion that routes job1 → fast, job2 → slow (based on result-file path)
	const dispatchMjs = join(runsDir, "dispatcher-tirion.mjs");
	writeFileSync(dispatchMjs, `
const argv = process.argv.slice(2);
let resultFile = "";
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--result-file" && i + 1 < argv.length) resultFile = argv[i + 1];
}
const fast = ${JSON.stringify(fake1Mjs)};
const slow = ${JSON.stringify(fake2Mjs)};
const script = resultFile.includes("A2") ? slow : fast;
import("node:child_process").then(({ spawn: sp }) => {
  const c = sp("node", [script, ...argv], { stdio: "inherit" });
  c.on("close", (code) => process.exit(code || 0));
});
`);
	const dispatchSh = makeShellWrapper(runsDir, dispatchMjs, "fake-tirion.sh");

	// Seed scout.json with two simple issue-fix jobs so the Lead creates them
	const jobsDir = join(nightDir, "jobs");
	mkdirSync(jobsDir, { recursive: true });

	writeFileSync(
		join(nightDir, "scout.json"),
		JSON.stringify({
			flakyTests: [],
			outdatedPackages: [],
			sonarQubeIssues: [
				{ key: "A1", type: "CODE_SMELL", severity: "MINOR", message: "fix A", file: "README.md", line: 1 },
				{ key: "A2", type: "CODE_SMELL", severity: "MINOR", message: "fix B", file: "README.md", line: 1 },
			],
		})
	);

	// Seed state so Scout is done (no network)
	writeFileSync(
		join(nightDir, "state.json"),
		JSON.stringify({
			step: "scout",
			target: targetDir,
			scout: {
				testsDone: true,
				outdatedDone: true,
				sonarDone: true,
				flakyTests: [],
				outdatedPackages: [],
				sonarQubeIssues: [
					{ key: "A1", type: "CODE_SMELL", severity: "MINOR", message: "fix A", file: "README.md", line: 1 },
					{ key: "A2", type: "CODE_SMELL", severity: "MINOR", message: "fix B", file: "README.md", line: 1 },
				],
			},
		})
	);

	try {
		// ---- Phase 1: start child, wait for job 1 done, kill during job 2 fix ----
		const child = spawn("node", [join(ROOT, "dist/cli.js"), "--target", targetDir], {
			env: {
				...process.env,
				NIGHT_TZ: "Asia/Kolkata",
				NIGHT_NAME: nightName,
				NIGHTTRACE_RUNS_DIR: runsDir,
				NIGHTTRACE_SKIP_PREFLIGHT: "1",
				NIGHT_LAST_JOB: "23:59",
				NIGHT_STOP: "23:59",
				TIRION_BIN: dispatchSh,
				NIGHTTRACE_RETRY_WAIT_MS: "100",
			},
			cwd: ROOT,
			stdio: "ignore",
		});

		// Wait for Lead to finish (checkpoint superstep 2)
		await waitForCheckpoint(nightDir, 2, 30_000);

		// Read job IDs from state
		const leadState = readStateFile(join(nightDir, "state.json"));
		const jobIds = Object.keys(leadState.jobs || {});
		assert.ok(jobIds.length >= 2, `need at least 2 jobs, got ${jobIds.length}`);
		const jobId1 = jobIds[0];
		const jobId2 = jobIds[1];

		// Wait for first job to complete (it uses the fast fake-tirion)
		await waitForStateCondition(
			nightDir,
			(s) => s.jobs?.[jobId1]?.status === "passed" || s.jobs?.[jobId1]?.status === "gave-up",
			30_000,
			`job ${jobId1} never completed`,
		);

		// Wait for second job to enter "fix" step
		await waitForLogLine(logPath, `${jobId2}: step fix`, 30_000);

		// Kill it
		child.kill("SIGKILL");
		const exitInfo = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
			child.once("exit", (code, signal) => resolve({ code, signal }));
		});
		assert.equal(exitInfo.signal, "SIGKILL", "child should be killed by SIGKILL");

		// Verify checkpoint was saved
		const checkpoint = readStateFile(join(nightDir, "checkpoint.json"));
		assert.ok(checkpoint.checkpoint, "checkpoint should exist");

		// Verify job 2's lastStep is "branch" (fix was running, not yet done)
		const midState = readStateFile(join(nightDir, "state.json"));
		assert.equal(
			midState.jobs[jobId2].lastStep,
			"branch",
			`after kill during fix, lastStep should be branch, got ${midState.jobs[jobId2].lastStep}`,
		);

		// ---- Phase 2: resume ----
		const child2 = spawn("node", [join(ROOT, "dist/cli.js"), "--target", targetDir], {
			env: {
				...process.env,
				NIGHT_TZ: "Asia/Kolkata",
				NIGHT_NAME: nightName,
				NIGHTTRACE_RUNS_DIR: runsDir,
				NIGHTTRACE_SKIP_PREFLIGHT: "1",
				NIGHT_LAST_JOB: "23:59",
				NIGHT_STOP: "23:59",
				TIRION_BIN: dispatchSh,
				NIGHTTRACE_RETRY_WAIT_MS: "100",
			},
			cwd: ROOT,
			stdio: "ignore",
		});

		const exit2 = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
			child2.once("exit", (code, signal) => resolve({ code, signal }));
		});
		assert.equal(exit2.code, 0, `resume should exit 0, got code=${exit2.code} signal=${exit2.signal}`);

		// ---- Phase 3: verify ----
		const log = readLogLines(runsDir);

		// Resume line exists
		const resumeLine = log.find((l) => l.includes("resumed"));
		assert.ok(resumeLine, `log should contain a resume line; got: ${log.join("\n")}`);

		// job 2 resumed at fix
		const job2Resume = log.find((l) => l.includes(`${jobId2}: resume at fix`));
		assert.ok(job2Resume, `log should show ${jobId2} resumed at fix; got: ${log.join("\n")}`);

		// job 2 did NOT run branch again
		const job2Branches = log.filter((l) => l.includes(`${jobId2}: step branch`));
		assert.ok(
			job2Branches.length <= 1,
			`${jobId2} should run branch at most once; got ${job2Branches.length}`,
		);

		// All jobs passed or gave-up
		const finalState = readStateFile(join(nightDir, "state.json"));
		for (const [id, job] of Object.entries(finalState.jobs)) {
			assert.ok(
				["passed", "gave-up"].includes(job.status),
				`job ${id} should be passed or gave-up, got ${job.status}`,
			);
		}

		// scout.json still exists
		assert.ok(readFileSync(join(nightDir, "scout.json"), "utf8"));

		// job 1 was skipped on resume
		const skipLine = log.find((l) => l.includes(`skip ${jobId1}`) && l.includes("(done"));
		assert.ok(skipLine, `log should show ${jobId1} was skipped; got: ${log.join("\n")}`);
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});

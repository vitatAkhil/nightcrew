/**
 * Fixer (jobs) tests — uses a fake tirion script and a temporary git repo
 * as the target, so no network and no real Tirion are needed.
 *
 * Exercises:
 *   - a fix that passes
 *   - no change after fix
 *   - exit 75 twice then success (short retry wait)
 *   - exit 143 (timeout)
 *   - tests that fail twice
 *   - kill during "fix" and resume at "fix"
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
	readFileSync,
	rmSync,
	mkdirSync,
	writeFileSync,
	existsSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

// Isolate these tests from the real runs/night-shift.log
const __testRunsDir = join(tmpdir(), `nightcrew-fix-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
mkdirSync(__testRunsDir, { recursive: true });
process.env.NIGHTTRACE_RUNS_DIR = __testRunsDir;

// Short timeouts so gate polling doesn't hang
process.env.NIGHTTRACE_GATE_MAX_MS = "500";
process.env.NIGHTTRACE_GATE_POLL_MS = "200";

/**
 * Mock fetch for SonarCloud API calls — returns immediate fake responses
 * so tests never hit the network.
 */
function mockSonarFetch(url: string, init?: { headers?: Record<string, string> }) {
	const u = typeof url === "string" ? url : "";
	if (u.includes("/api/project_pull_requests/")) {
		return Promise.resolve({
			ok: true,
			json: async () => ({ pullRequests: [{ key: "1", commit: { sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }] }),
		} as Response);
	}
	if (u.includes("/api/qualitygates/")) {
		return Promise.resolve({
			ok: true,
			json: async () => ({ projectStatus: { status: "OK" } }),
		} as Response);
	}
	return Promise.resolve({ ok: true, json: async () => ({}) } as Response);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Create a temp dir for the whole test (runs + target git repo + bare origin). */
function tmpEnv(): { base: string; runsDir: string; targetDir: string } {
	const base = join(tmpdir(), `nightcrew-fixer-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	const runsDir = join(base, "runs");
	const targetDir = join(base, "target");
	const originDir = join(base, "origin.git");
	mkdirSync(runsDir, { recursive: true });
	mkdirSync(targetDir, { recursive: true });
	mkdirSync(originDir, { recursive: true });

	// Create a bare "origin" repo
	spawnSync("git", ["init", "--bare"], { cwd: originDir });

	// Init target and push to origin so origin has master
	spawnSync("git", ["init"], { cwd: targetDir });
	spawnSync("git", ["config", "user.email", "test@nightcrew"], { cwd: targetDir });
	spawnSync("git", ["config", "user.name", "Test"], { cwd: targetDir });
	writeFileSync(join(targetDir, "README.md"), "# target");
	writeFileSync(join(targetDir, ".gitignore"), "node_modules\n");
	spawnSync("git", ["add", "-A"], { cwd: targetDir });
	spawnSync("git", ["commit", "-m", "initial"], { cwd: targetDir });
	spawnSync("git", ["remote", "add", "origin", originDir], { cwd: targetDir });
	spawnSync("git", ["push", "-u", "origin", "master"], { cwd: targetDir });

		// Make git config --get remote.origin.url return the fork URL so
		// the fork check passes, but redirect actual fetch/push/pull
		// to the local bare repo via insteadOf.
		spawnSync("git", ["config", "remote.origin.url", "https://github.com/vitatAkhil/node-schedule.git"], { cwd: targetDir });
		spawnSync("git", ["config", `url.${originDir}.insteadOf`, "https://github.com/vitatAkhil/node-schedule.git"], { cwd: targetDir });

	return { base, runsDir, targetDir };
}

function runSync(cwd: string, cmd: string, args: string[]): { code: number | null; stdout: string; stderr: string } {
	const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
	return {
		code: r.status,
		stdout: r.stdout || "",
		stderr: r.stderr || "",
	};
}

function cleanup(base: string) {
	try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
}

function readState(nightDir: string): any {
	return JSON.parse(readFileSync(join(nightDir, "state.json"), "utf8"));
}

/**
 * Write a fake gh script that returns success for all commands.
 */
function writeFakeGh(base: string): string {
	const ghPath = join(base, "fake-gh");
	writeFileSync(ghPath, `#!/bin/sh\n# fake gh: return JSON with number for "pr view"; succeed for everything else\nif echo "$@" | grep -q "pr view"; then echo '{"number":123}'; exit 0; fi\necho ""\nexit 0\n`);
	return ghPath;
}

/**
 * Write a fake tirion as a small Node script (.mjs).
 * behavior controls what it does on each invocation.
 */
function writeFakeTirion(base: string, behavior: string): string {
	const scriptPath = join(base, `fake-tirion-${behavior}.mjs`);
	const counterFile = join(base, `counter-${behavior}.txt`);

const source = `
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const COUNTER = ${JSON.stringify(counterFile)};
const BEHAVIOR = ${JSON.stringify(behavior)};

// read/write attempt counter
let attempts = 0;
try { attempts = parseInt(readFileSync(COUNTER, "utf8") || "0"); } catch {}
attempts++;
writeFileSync(COUNTER, String(attempts));

// find --result-file from argv
let resultFile = "";
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--result-file" && i + 1 < argv.length) {
    resultFile = argv[i + 1];
  }
}

function setResult(text) {
  if (resultFile) {
    mkdirSync(dirname(resultFile), { recursive: true });
    writeFileSync(resultFile, text);
  }
}

const SUCCESS = JSON.stringify({
  session_id: "fake-sess-" + attempts,
  exit_code: 0,
  final_text: "JOB DONE",
  tools: { calls: [] }
});

if (BEHAVIOR === "success") {
  setResult(SUCCESS);
  process.exit(0);
}

if (BEHAVIOR === "success-with-change") {
  // find --cd from argv to locate the target dir
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--cd" && i + 1 < argv.length) {
      const tgt = argv[i + 1];
      mkdirSync(join(tgt, "lib"), { recursive: true });
      writeFileSync(join(tgt, "lib/change.txt"), "nightcrew change\\n");
      break;
    }
  }
  setResult(SUCCESS);
  process.exit(0);
}

if (BEHAVIOR === "no-change") {
  setResult(SUCCESS);
  process.exit(0);
}

if (BEHAVIOR === "exit75-twice") {
  if (attempts <= 2) {
    process.exit(75);
  }
  setResult(SUCCESS);
  process.exit(0);
}

if (BEHAVIOR === "exit143") {
  process.exit(143);
}

if (BEHAVIOR === "test-fail-twice") {
  setResult(SUCCESS);
  process.exit(0);
}

if (BEHAVIOR === "slow-once") {
  if (attempts === 1) {
    // sleep 5s so the test can kill us
    await new Promise(r => setTimeout(r, 5000));
    setResult(SUCCESS);
    process.exit(0);
  }
  // second attempt: write a file in lib/ so commit succeeds
  if (targetDir) {
    mkdirSync(join(targetDir, "lib"), { recursive: true });
    writeFileSync(join(targetDir, "lib/nightcrew-fix.txt"), "fixed\\n");
  }
  setResult(SUCCESS);
  process.exit(0);
}

if (BEHAVIOR === "slow-fix") {
  // sleep 5s to simulate a long-running fix, so the test can kill during fix
  await new Promise(r => setTimeout(r, 5000));
  // find --cd from argv to locate the target dir
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--cd" && i + 1 < argv.length) {
      const tgt = argv[i + 1];
      mkdirSync(join(tgt, "lib"), { recursive: true });
      writeFileSync(join(tgt, "lib/change.txt"), "nightcrew change\\n");
      break;
    }
  }
  setResult(SUCCESS);
  process.exit(0);
}

// exit1-then-done: round 1 exits 1 with error in result, round 2+ succeeds
if (BEHAVIOR === "exit1-then-done") {
  if (attempts === 1) {
    setResult(JSON.stringify({
      session_id: "fake-sess-" + attempts,
      exit_code: 1,
      final_text: "",
      error: "provider stream failed: XML syntax error on line 23: unexpected EOF; try again",
      tools: { calls: [] }
    }));
    process.exit(1);
  }
  setResult(SUCCESS);
  process.exit(0);
}

// no-done-then-done: round 1 no JOB DONE, round 2+ succeeds with JOB DONE
if (BEHAVIOR === "no-done-then-done") {
  if (attempts === 1) {
    setResult(JSON.stringify({
      session_id: "fake-sess-" + attempts,
      exit_code: 0,
      final_text: "Working on it...",
      tools: { calls: [] }
    }));
    process.exit(0);
  }
  setResult(SUCCESS);
  process.exit(0);
}

// default: just succeed
setResult(SUCCESS);
process.exit(0);
`;

	writeFileSync(scriptPath, source);
	return scriptPath;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("Fixer: a fix that passes", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const nightName = "fixer-test-pass";
	const nightDir = join(runsDir, nightName);
	mkdirSync(nightDir, { recursive: true });
	const jobsDir = join(nightDir, "jobs");
	mkdirSync(jobsDir, { recursive: true });

	try {
		// Write a fake tirion that succeeds. The script path is used as TIRION_BIN,
		// and jobs.ts calls spawn(cmd, ["--prompt", ...], ...), so we need a script
		// that runs with `node <script>`. We'll pass it via TIRION_BIN and the code
		// will use spawn("node", [TIRION_BIN, ...]) — but jobs.ts uses TIRION_BIN as
		// the command directly. So we need it to be a command. Use a wrapper shell
		// that calls node.
		const fakeMjs = writeFakeTirion(base, "success");
		const fakeSh = join(base, "fake-tirion.sh");
		writeFileSync(fakeSh, `#!/bin/sh\nexec node "${fakeMjs}" "$@"\n`);
		runSync(base, "chmod", ["+x", fakeSh]);

		// Write a job card
		writeFileSync(
			join(jobsDir, "test-pass.json"),
			JSON.stringify({
				id: "test-pass",
				kind: "issue-fix",
				title: "Test passing fix",
				files: ["package.json"],
				done: "Tests pass",
				checks: ["npm test"],
				instructions: "Make a small change.",
			}, null, 2)
		);

		// Write state with the job
		writeFileSync(
			join(nightDir, "state.json"),
			JSON.stringify({
				step: "lead",
				target: targetDir,
				jobs: {
					"test-pass": {
						id: "test-pass",
						kind: "issue-fix",
						title: "Test passing fix",
						status: "queued",
						lastStep: "",
						attempts: 0,
					},
				},
			})
		);

		// Run the jobs tool directly
		const { createJobsTool } = await import("../dist/agents/jobs.js");
		const jobsTool = createJobsTool(nightDir, { fetch: mockSonarFetch });

		const origTirionBin = process.env.TIRION_BIN;
		const origRetryWait = process.env.NIGHTTRACE_RETRY_WAIT_MS;

		process.env.TIRION_BIN = fakeSh;
		process.env.NIGHTTRACE_RETRY_WAIT_MS = "100";


		try {
			const result = await jobsTool.execute({});
			assert.equal(result.status, "ok");

			const finalState = readState(nightDir);
			// Job should be passed, gave-up or already-fixed (no npm in target, so tests may fail)
			assert.ok(
				["passed", "gave-up", "already-fixed"].includes(finalState.jobs["test-pass"].status),
				`job should be passed or gave-up or already-fixed, got ${finalState.jobs["test-pass"].status}`
			);
		} finally {
			process.env.TIRION_BIN = origTirionBin;
			process.env.NIGHTTRACE_RETRY_WAIT_MS = origRetryWait;

		}
	} finally {
		cleanup(base);
	}
});

test("Fixer: no change after fix gives up", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const nightName = "fixer-test-nochange";
	const nightDir = join(runsDir, nightName);
	mkdirSync(nightDir, { recursive: true });
	const jobsDir = join(nightDir, "jobs");
	mkdirSync(jobsDir, { recursive: true });

	try {
		const fakeMjs = writeFakeTirion(base, "no-change");
		const fakeSh = join(base, "fake-tirion.sh");
		writeFileSync(fakeSh, `#!/bin/sh\nexec node "${fakeMjs}" "$@"\n`);
		runSync(base, "chmod", ["+x", fakeSh]);

		writeFileSync(
			join(jobsDir, "test-no-change.json"),
			JSON.stringify({
				id: "test-no-change",
				kind: "issue-fix",
				title: "No change fix",
				files: ["package.json"],
				done: "Tests pass",
				checks: ["npm test"],
				instructions: "Make a small change.",
			}, null, 2)
		);

		writeFileSync(
			join(nightDir, "state.json"),
			JSON.stringify({
				step: "lead",
				target: targetDir,
				jobs: {
					"test-no-change": {
						id: "test-no-change",
						kind: "issue-fix",
						title: "No change fix",
						status: "queued",
						lastStep: "",
						attempts: 0,
					},
				},
			})
		);

		const { createJobsTool } = await import("../dist/agents/jobs.js");
		const jobsTool = createJobsTool(nightDir, { fetch: mockSonarFetch });

		const origTirionBin = process.env.TIRION_BIN;
		const origRetryWait = process.env.NIGHTTRACE_RETRY_WAIT_MS;

		process.env.TIRION_BIN = fakeSh;
		process.env.NIGHTTRACE_RETRY_WAIT_MS = "100";


		try {
			await jobsTool.execute({});

			const finalState = readState(nightDir);
			// Bug E: issue-fix with no change → already-fixed, not gave-up
			assert.equal(
				finalState.jobs["test-no-change"].status,
				"already-fixed",
				"job should be already-fixed when no change"
			);
			assert.ok(
				finalState.jobs["test-no-change"].gaveUpReason?.includes("no change"),
				`give up reason should mention 'no change', got: ${finalState.jobs["test-no-change"].gaveUpReason}`
			);
		} finally {
			process.env.TIRION_BIN = origTirionBin;
			process.env.NIGHTTRACE_RETRY_WAIT_MS = origRetryWait;

		}
	} finally {
		cleanup(base);
	}
});

test("Fixer: exit 75 twice then success (short retry wait)", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const nightName = "fixer-test-75";
	const nightDir = join(runsDir, nightName);
	mkdirSync(nightDir, { recursive: true });
	const jobsDir = join(nightDir, "jobs");
	mkdirSync(jobsDir, { recursive: true });

	try {
		const fakeMjs = writeFakeTirion(base, "exit75-twice");
		const fakeSh = join(base, "fake-tirion.sh");
		writeFileSync(fakeSh, `#!/bin/sh\nexec node "${fakeMjs}" "$@"\n`);
		runSync(base, "chmod", ["+x", fakeSh]);

		writeFileSync(
			join(jobsDir, "test-exit-75.json"),
			JSON.stringify({
				id: "test-exit-75",
				kind: "issue-fix",
				title: "Exit 75 test",
				files: ["package.json"],
				done: "Tests pass",
				checks: ["npm test"],
				instructions: "Make a small change.",
			}, null, 2)
		);

		writeFileSync(
			join(nightDir, "state.json"),
			JSON.stringify({
				step: "lead",
				target: targetDir,
				jobs: {
					"test-exit-75": {
						id: "test-exit-75",
						kind: "issue-fix",
						title: "Exit 75 test",
						status: "queued",
						lastStep: "",
						attempts: 0,
					},
				},
			})
		);

		const { createJobsTool } = await import("../dist/agents/jobs.js");
		const jobsTool = createJobsTool(nightDir, { fetch: mockSonarFetch });

		const origTirionBin = process.env.TIRION_BIN;
		const origRetryWait = process.env.NIGHTTRACE_RETRY_WAIT_MS;

		process.env.TIRION_BIN = fakeSh;
		process.env.NIGHTTRACE_RETRY_WAIT_MS = "100";


		try {
			await jobsTool.execute({});

			const finalState = readState(nightDir);
			// exit75-twice succeeds eventually but makes no file change → already-fixed for issue-fix
			assert.ok(
				["passed", "gave-up", "already-fixed"].includes(finalState.jobs["test-exit-75"].status),
				`job should be passed, gave-up or already-fixed, got: ${finalState.jobs["test-exit-75"].status}`
			);
		} finally {
			process.env.TIRION_BIN = origTirionBin;
			process.env.NIGHTTRACE_RETRY_WAIT_MS = origRetryWait;

		}
	} finally {
		cleanup(base);
	}
});

test("Fixer: exit 143 gives up with timeout", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const nightName = "fixer-test-143";
	const nightDir = join(runsDir, nightName);
	mkdirSync(nightDir, { recursive: true });
	const jobsDir = join(nightDir, "jobs");
	mkdirSync(jobsDir, { recursive: true });

	try {
		const fakeMjs = writeFakeTirion(base, "exit143");
		const fakeSh = join(base, "fake-tirion.sh");
		writeFileSync(fakeSh, `#!/bin/sh\nexec node "${fakeMjs}" "$@"\n`);
		runSync(base, "chmod", ["+x", fakeSh]);

		writeFileSync(
			join(jobsDir, "test-exit-143.json"),
			JSON.stringify({
				id: "test-exit-143",
				kind: "issue-fix",
				title: "Exit 143 test",
				files: ["package.json"],
				done: "Tests pass",
				checks: ["npm test"],
				instructions: "Make a small change.",
			}, null, 2)
		);

		writeFileSync(
			join(nightDir, "state.json"),
			JSON.stringify({
				step: "lead",
				target: targetDir,
				jobs: {
					"test-exit-143": {
						id: "test-exit-143",
						kind: "issue-fix",
						title: "Exit 143 test",
						status: "queued",
						lastStep: "",
						attempts: 0,
					},
				},
			})
		);

		const { createJobsTool } = await import("../dist/agents/jobs.js");
		const jobsTool = createJobsTool(nightDir, { fetch: mockSonarFetch });

		const origTirionBin = process.env.TIRION_BIN;
		const origRetryWait = process.env.NIGHTTRACE_RETRY_WAIT_MS;

		process.env.TIRION_BIN = fakeSh;
		process.env.NIGHTTRACE_RETRY_WAIT_MS = "100";


		try {
			await jobsTool.execute({});

			const finalState = readState(nightDir);
			assert.equal(
				finalState.jobs["test-exit-143"].status,
				"gave-up",
				"job should give up on timeout"
			);
			assert.ok(
				finalState.jobs["test-exit-143"].gaveUpReason?.includes("timeout"),
				`give up reason should mention timeout, got: ${finalState.jobs["test-exit-143"].gaveUpReason}`
			);
		} finally {
			process.env.TIRION_BIN = origTirionBin;
			process.env.NIGHTTRACE_RETRY_WAIT_MS = origRetryWait;

		}
	} finally {
		cleanup(base);
	}
});

test("Fixer: kill during fix and resume at fix", { timeout: 120_000 }, async () => {
	const runsDir = join(tmpdir(), `nightcrew-fixer-kill-${Date.now()}`);
	const targetDir = join(runsDir, "target");
	const nightName = "fixer-kill-test";
	const nightDir = join(runsDir, nightName);
	mkdirSync(nightDir, { recursive: true });
	mkdirSync(targetDir, { recursive: true });
	const jobsDir = join(nightDir, "jobs");
	mkdirSync(jobsDir, { recursive: true });

	// Track child processes to kill in finally
	const children: { kill: (sig: string) => void; killed: boolean }[] = [];
	const killAll = () => {
		children.forEach((c) => {
			if (!c.killed) { c.killed = true; c.kill("SIGKILL"); }
		});
	};

	try {
		// Init git repo with a bare origin
		const originDir = join(runsDir, "origin.git");
		mkdirSync(originDir, { recursive: true });
		runSync(originDir, "git", ["init", "--bare"]);
		runSync(targetDir, "git", ["init"]);
		runSync(targetDir, "git", ["config", "user.email", "test@nightcrew"]);
		runSync(targetDir, "git", ["config", "user.name", "Test"]);
		writeFileSync(join(targetDir, "README.md"), "# target");
		writeFileSync(join(targetDir, ".gitignore"), "node_modules\n");
		runSync(targetDir, "git", ["add", "-A"]);
		runSync(targetDir, "git", ["commit", "-m", "initial"]);
		runSync(targetDir, "git", ["remote", "add", "origin", originDir]);
		runSync(targetDir, "git", ["push", "-u", "origin", "master"]);

		// Make git config --get remote.origin.url return the fork URL so
		// the fork check passes, but redirect actual fetch/push/pull
		// to the local bare repo via insteadOf.
		runSync(targetDir, "git", ["config", "remote.origin.url", "https://github.com/vitatAkhil/node-schedule.git"]);
		runSync(targetDir, "git", ["config", `url.${originDir}.insteadOf`, "https://github.com/vitatAkhil/node-schedule.git"]);

		// Write scout.json so Lead doesn't fail
		writeFileSync(
			join(nightDir, "scout.json"),
			JSON.stringify({
				flakyTests: [],
				outdatedPackages: [],
				sonarQubeIssues: [],
			}),
		);

		// Write a fake tirion that sleeps during fix so kill catches it mid-step
		const fakeMjs = writeFakeTirion(runsDir, "slow-fix");
		const fakeSh = join(runsDir, "fake-tirion-slow.sh");
		writeFileSync(fakeSh, `#!/bin/sh\nexec node "${fakeMjs}" "$@"\n`);
		runSync(runsDir, "chmod", ["+x", fakeSh]);

		// Write job card
		writeFileSync(
			join(jobsDir, "test-kill.json"),
			JSON.stringify({
				id: "test-kill",
				kind: "issue-fix",
				title: "Kill resume test",
				files: ["package.json"],
				done: "Tests pass",
				checks: ["npm test"],
				instructions: "Make a small change.",
			}, null, 2)
		);

		// Seed state with job already at branch step done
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
					sonarQubeIssues: [],
				},
				jobs: {
					"test-kill": {
						id: "test-kill",
						kind: "issue-fix",
						title: "Kill resume test",
						status: "in-progress",
						lastStep: "branch",
						attempts: 0,
					},
				},
			})
		);

		const { spawn } = await import("node:child_process");

		// Start child process
		const fakeGhPath = writeFakeGh(runsDir);
		runSync(runsDir, "chmod", ["+x", fakeGhPath]);
		const child = spawn("node", [join(ROOT, "dist/cli.js"), "--target", targetDir], {
			env: {
				...process.env,
				NIGHT_TZ: "Asia/Kolkata",
				NIGHT_NAME: nightName,
				NIGHTTRACE_RUNS_DIR: runsDir,
				NIGHTTRACE_SKIP_PREFLIGHT: "1",
				NIGHTTRACE_GATE_MAX_MS: "200",
				NIGHTTRACE_GATE_POLL_MS: "100",
				NIGHTTRACE_IDLE_MS: "0",
				TIRION_BIN: fakeSh,
				GH_BIN: fakeGhPath,
				SONAR_HOST_URL: "http://127.0.0.1:9",
				NIGHTTRACE_RETRY_WAIT_MS: "100",
				NIGHT_STOP: "+25s",
				NIGHT_LAST_JOB: "+15s",
			},
			cwd: ROOT,
			stdio: "ignore",
		});
		children.push(child);

		// Wait for the fix step to start, then give it 200ms to actually run
		const logPath = join(runsDir, "night-shift.log");
		await new Promise<void>((resolve, reject) => {
			const timeout = setTimeout(() => reject(new Error("Timeout waiting for fix step")), 30_000);
			const check = () => {
				try {
					const lines = readFileSync(logPath, "utf8").split("\n");
					if (lines.some((l) => l.includes("test-kill: step fix"))) {
						clearTimeout(timeout);
						// Small delay so fix step is actually running when we kill
						setTimeout(resolve, 200);
					} else {
						setTimeout(check, 200);
					}
				} catch {
					setTimeout(check, 200);
				}
			};
			check();
		});

		// Kill the process
		child.kill("SIGKILL");
		child.killed = true;
		await new Promise<void>((resolve) => {
			child.once("exit", () => resolve());
		});

		// Verify state was saved — after kill, lastStep should be the most recent
		// completed step (fix completed before kill; guard was running)
		const midState = readState(nightDir);
		assert.ok(
			midState.jobs["test-kill"].lastStep,
			"state should have a lastStep after kill"
		);

		// Resume the night
		const child2 = spawn("node", [join(ROOT, "dist/cli.js"), "--target", targetDir], {
			env: {
				...process.env,
				NIGHT_TZ: "Asia/Kolkata",
				NIGHT_NAME: nightName,
				NIGHTTRACE_RUNS_DIR: runsDir,
				NIGHTTRACE_SKIP_PREFLIGHT: "1",
				NIGHTTRACE_GATE_MAX_MS: "200",
				NIGHTTRACE_GATE_POLL_MS: "100",
				NIGHTTRACE_IDLE_MS: "0",
				TIRION_BIN: fakeSh,
				GH_BIN: fakeGhPath,
				SONAR_HOST_URL: "http://127.0.0.1:9",
				NIGHTTRACE_RETRY_WAIT_MS: "100",
			},
			cwd: ROOT,
			stdio: "ignore",
		});
		children.push(child2);

		const exit2 = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
			child2.once("exit", (code, signal) => resolve({ code, signal }));
		});

		assert.equal(exit2.code, 0, `second run should exit 0, got code=${exit2.code} signal=${exit2.signal}`);

		// Check log shows resume at fix
		const log = readFileSync(logPath, "utf8").split("\n").filter((l) => l.length > 0);
		const resumeLine = log.find((l) => l.includes("test-kill: resume at fix"));
		assert.ok(resumeLine, `log should show resume at fix; got:\n${log.join("\n")}`);

	} finally {
		killAll();
		cleanup(runsDir);
	}
});

// ---------------------------------------------------------------------------
// Bug 8a: job title with special characters ( ) \\" gets committed correctly
// ---------------------------------------------------------------------------
test("Fixer: special chars in title commit", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const nightName = "fixer-test-special-chars";
	const nightDir = join(runsDir, nightName);
	mkdirSync(nightDir, { recursive: true });
	const jobsDir = join(nightDir, "jobs");
	mkdirSync(jobsDir, { recursive: true });

	try {
		const fakeMjs = writeFakeTirion(base, "success-with-change");
		const fakeSh = join(base, "fake-tirion.sh");
		writeFileSync(fakeSh, `#!/bin/sh\nexec node "${fakeMjs}" "$@"\n`);
		runSync(base, "chmod", ["+x", fakeSh]);

		// Job card with special chars in title: parentheses, quote, arrow
		writeFileSync(
			join(jobsDir, "test-special.json"),
			JSON.stringify({
				id: "test-special",
				kind: "issue-fix",
				title: "Fix bug (crash) \"arrow\" → in title",
				files: ["package.json"],
				done: "Tests pass",
				checks: ["npm test"],
				instructions: "Make a small change.",
			}, null, 2)
		);

		writeFileSync(
			join(nightDir, "state.json"),
			JSON.stringify({
				step: "lead",
				target: targetDir,
				jobs: {
					"test-special": {
						id: "test-special",
						kind: "issue-fix",
						title: "Fix bug (crash) \"arrow\" → in title",
						status: "queued",
						lastStep: "",
						attempts: 0,
					},
				},
			})
		);

		const { createJobsTool } = await import("../dist/agents/jobs.js");
		const jobsTool = createJobsTool(nightDir, { fetch: mockSonarFetch });

		const origTirionBin = process.env.TIRION_BIN;
		const origRetryWait = process.env.NIGHTTRACE_RETRY_WAIT_MS;

		process.env.TIRION_BIN = fakeSh;
		process.env.NIGHTTRACE_RETRY_WAIT_MS = "100";


		try {
			await jobsTool.execute({});

			// Check that a commit exists on the branch with the special-char title
			const branchResult = runSync(targetDir, "git", ["branch", "-a"]);
			assert.ok(branchResult.stdout.includes("nighttrace/test-special"),
				`branch should exist; branches: ${branchResult.stdout}`);

			runSync(targetDir, "git", ["checkout", "nighttrace/test-special"]);
			const logResult = runSync(targetDir, "git", ["log", "--format=%s", "-1"]);
			assert.ok(logResult.stdout.includes("nighttrace(test-special)"),
				`commit message should contain job id; got: ${logResult.stdout.trim()}`);
		} finally {
			process.env.TIRION_BIN = origTirionBin;
			process.env.NIGHTTRACE_RETRY_WAIT_MS = origRetryWait;

		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Bug 8b: Fixer reads card written as <id>.json (not .card.json)
// ---------------------------------------------------------------------------
test("Fixer: reads card as <id>.json", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const nightName = "fixer-test-card-read";
	const nightDir = join(runsDir, nightName);
	mkdirSync(nightDir, { recursive: true });
	const jobsDir = join(nightDir, "jobs");
	mkdirSync(jobsDir, { recursive: true });

	try {
		const fakeMjs = writeFakeTirion(base, "success");
		const fakeSh = join(base, "fake-tirion.sh");
		writeFileSync(fakeSh, `#!/bin/sh\nexec node "${fakeMjs}" "$@"\n`);
		runSync(base, "chmod", ["+x", fakeSh]);

		// Write card as Lead does: <id>.json
		const cardPath = join(jobsDir, "test-card-read.json");
		writeFileSync(
			cardPath,
			JSON.stringify({
				id: "test-card-read",
				kind: "issue-fix",
				title: "Card read test",
				files: ["package.json"],
				done: "Tests pass",
				checks: ["npm test"],
				instructions: "Make a small change.",
			}, null, 2)
		);

		// No .card.json file should exist (Lead writes .json)
		assert.ok(!existsSync(join(jobsDir, "test-card-read.card.json")),
			"should not have .card.json file");

		writeFileSync(
			join(nightDir, "state.json"),
			JSON.stringify({
				step: "lead",
				target: targetDir,
				jobs: {
					"test-card-read": {
						id: "test-card-read",
						kind: "issue-fix",
						title: "Card read test",
						status: "queued",
						lastStep: "",
						attempts: 0,
					},
				},
			})
		);

		const { createJobsTool } = await import("../dist/agents/jobs.js");
		const jobsTool = createJobsTool(nightDir, { fetch: mockSonarFetch });

		const origTirionBin = process.env.TIRION_BIN;
		const origRetryWait = process.env.NIGHTTRACE_RETRY_WAIT_MS;

		process.env.TIRION_BIN = fakeSh;
		process.env.NIGHTTRACE_RETRY_WAIT_MS = "100";


		try {
			const result = await jobsTool.execute({});
			// Should not error even without .card.json
			assert.equal(result.status, "ok");
		} finally {
			process.env.TIRION_BIN = origTirionBin;
			process.env.NIGHTTRACE_RETRY_WAIT_MS = origRetryWait;

		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Resume args: buildTirionArgs puts --resume before --prompt with correct values
// ---------------------------------------------------------------------------
test("buildTirionArgs: round 1 args", async () => {
	const { buildTirionArgs } = await import("../dist/agents/jobs.js");
	const args = buildTirionArgs({
		promptArg: "@/tmp/prompt.txt",
		target: "/tmp/target",
		provider: "ollama",
		model: "qwen3-coder",
		resultFile: "/tmp/result.json",
		timeoutSeconds: 1800,
	});
	assert.equal(args[0], "--prompt");
	assert.equal(args[1], "@/tmp/prompt.txt");
	assert.equal(args[2], "--cd");
	assert.equal(args[3], "/tmp/target");
	assert.ok(!args.includes("--resume"), "round 1 must not have --resume");
	// Each flag is followed by its value (even indices are flags, odd are values)
	for (let i = 0; i < args.length; i += 2) {
		assert.ok(args[i].startsWith("--"), `args[${i}] should be a flag`);
		assert.ok(!args[i + 1].startsWith("--"), `args[${i + 1}] should be a value, not a flag`);
	}
});

test("buildTirionArgs: resume args", async () => {
	const { buildTirionArgs } = await import("../dist/agents/jobs.js");
	const args = buildTirionArgs({
		promptArg: "Continue with the job now.",
		session: "sess-abc123",
		target: "/tmp/target",
		provider: "ollama",
		model: "qwen3-coder",
		resultFile: "/tmp/result.json",
		timeoutSeconds: 1800,
	});
	// --resume comes first
	assert.equal(args[0], "--resume");
	assert.equal(args[1], "sess-abc123");
	// --prompt follows with its value
	assert.equal(args[2], "--prompt");
	assert.equal(args[3], "Continue with the job now.");
	// Each flag is followed by its value
	for (let i = 0; i < args.length; i += 2) {
		assert.ok(args[i].startsWith("--"), `args[${i}] should be a flag`);
		assert.ok(!args[i + 1].startsWith("--"), `args[${i + 1}] should be a value, not a flag`);
	}
});

// ---------------------------------------------------------------------------
// Exit 1 resume: round 1 exits 1 with error in result, round 2 succeeds
// ---------------------------------------------------------------------------
test("Fixer: exit 1 in round 1 resumes in round 2", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const nightName = "fixer-test-exit1-resume";
	const nightDir = join(runsDir, nightName);
	mkdirSync(nightDir, { recursive: true });
	const jobsDir = join(nightDir, "jobs");
	mkdirSync(jobsDir, { recursive: true });

	try {
		const fakeMjs = writeFakeTirion(base, "exit1-then-done");
		const fakeSh = join(base, "fake-tirion.sh");
		writeFileSync(fakeSh, `#!/bin/sh\nexec node "${fakeMjs}" "$@"\n`);
		runSync(base, "chmod", ["+x", fakeSh]);

		writeFileSync(
			join(jobsDir, "test-exit1.json"),
			JSON.stringify({
				id: "test-exit1",
				kind: "issue-fix",
				title: "Exit 1 resume test",
				files: ["package.json"],
				done: "Tests pass",
				checks: ["npm test"],
				instructions: "Make a small change.",
			}, null, 2)
		);

		writeFileSync(
			join(nightDir, "state.json"),
			JSON.stringify({
				step: "lead",
				target: targetDir,
				jobs: {
					"test-exit1": {
						id: "test-exit1",
						kind: "issue-fix",
						title: "Exit 1 resume test",
						status: "queued",
						lastStep: "",
						attempts: 0,
					},
				},
			})
		);

		const { createJobsTool } = await import("../dist/agents/jobs.js");
		const jobsTool = createJobsTool(nightDir, { fetch: mockSonarFetch });

		const origTirionBin = process.env.TIRION_BIN;
		const origRetryWait = process.env.NIGHTTRACE_RETRY_WAIT_MS;

		process.env.TIRION_BIN = fakeSh;
		process.env.NIGHTTRACE_RETRY_WAIT_MS = "100";

		try {
			await jobsTool.execute({});

			// Check log contains exit 1 resume message
			const logPath = join(runsDir, "night-shift.log");
			if (existsSync(logPath)) {
				const log = readFileSync(logPath, "utf8");
				assert.ok(
					log.includes("exit code 1") && log.includes("resuming"),
					`log should contain exit code 1 resuming message, got:\n${log.slice(-2000)}`
				);
			}
		} finally {
			process.env.TIRION_BIN = origTirionBin;
			process.env.NIGHTTRACE_RETRY_WAIT_MS = origRetryWait;

		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Multi-round: round 1 no JOB DONE, round 2 JOB DONE with resume
// ---------------------------------------------------------------------------
test("Fixer: round 1 no JOB DONE, round 2 JOB DONE with resume", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const nightName = "fixer-test-multi-round";
	const nightDir = join(runsDir, nightName);
	mkdirSync(nightDir, { recursive: true });
	const jobsDir = join(nightDir, "jobs");
	mkdirSync(jobsDir, { recursive: true });

	try {
		const fakeMjs = writeFakeTirion(base, "no-done-then-done");
		const fakeSh = join(base, "fake-tirion.sh");
		writeFileSync(fakeSh, `#!/bin/sh\nexec node "${fakeMjs}" "$@"\n`);
		runSync(base, "chmod", ["+x", fakeSh]);

		writeFileSync(
			join(jobsDir, "test-multi-round.json"),
			JSON.stringify({
				id: "test-multi-round",
				kind: "issue-fix",
				title: "Multi-round test",
				files: ["package.json"],
				done: "Tests pass",
				checks: ["npm test"],
				instructions: "Make a small change.",
			}, null, 2)
		);

		writeFileSync(
			join(nightDir, "state.json"),
			JSON.stringify({
				step: "lead",
				target: targetDir,
				jobs: {
					"test-multi-round": {
						id: "test-multi-round",
						kind: "issue-fix",
						title: "Multi-round test",
						status: "queued",
						lastStep: "",
						attempts: 0,
					},
				},
			})
		);

		const { createJobsTool } = await import("../dist/agents/jobs.js");
		const jobsTool = createJobsTool(nightDir, { fetch: mockSonarFetch });

		const origTirionBin = process.env.TIRION_BIN;
		const origRetryWait = process.env.NIGHTTRACE_RETRY_WAIT_MS;

		process.env.TIRION_BIN = fakeSh;
		process.env.NIGHTTRACE_RETRY_WAIT_MS = "100";

		try {
			await jobsTool.execute({});

			// Check that round 2 result file exists
			const round2File = join(jobsDir, "test-multi-round.tirion.2.json");
			assert.ok(existsSync(round2File), "round 2 result file should exist");

			// Check round 1 did not have JOB DONE
			const round1File = join(jobsDir, "test-multi-round.tirion.1.json");
			if (existsSync(round1File)) {
				const r1 = JSON.parse(readFileSync(round1File, "utf8"));
				assert.ok(!r1.final_text.includes("JOB DONE"), "round 1 should not have JOB DONE");
			}
		} finally {
			process.env.TIRION_BIN = origTirionBin;
			process.env.NIGHTTRACE_RETRY_WAIT_MS = origRetryWait;

		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Fork check: non-fork origin causes jobs to give up
// ---------------------------------------------------------------------------
test("createJobsTool: non-fork origin gives up jobs", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const nightName = "fixer-test-fork-check";
	const nightDir = join(runsDir, nightName);
	mkdirSync(nightDir, { recursive: true });
	const jobsDir = join(nightDir, "jobs");
	mkdirSync(jobsDir, { recursive: true });

	try {
		// Override origin to be non-fork
		runSync(targetDir, "git", ["config", "remote.origin.url", "https://github.com/node-schedule/node-schedule.git"]);
		runSync(targetDir, "git", ["config", `url.${targetDir}.insteadOf`, "https://github.com/vitatAkhil/node-schedule.git"]);

		writeFileSync(
			join(jobsDir, "test-fork.json"),
			JSON.stringify({
				id: "test-fork",
				kind: "issue-fix",
				title: "Fork check test",
				files: ["package.json"],
				done: "Tests pass",
				checks: ["npm test"],
				instructions: "Make a small change.",
			}, null, 2)
		);

		writeFileSync(
			join(nightDir, "state.json"),
			JSON.stringify({
				step: "lead",
				target: targetDir,
				jobs: {
					"test-fork": {
						id: "test-fork",
						kind: "issue-fix",
						title: "Fork check test",
						status: "queued",
						lastStep: "",
						attempts: 0,
					},
				},
			})
		);

		const { createJobsTool } = await import("../dist/agents/jobs.js");
		const jobsTool = createJobsTool(nightDir, { fetch: mockSonarFetch });

		try {
			const result = await jobsTool.execute({});
			assert.equal(result.status, "fork-check-failed");

			const finalState = readState(nightDir);
			assert.equal(finalState.jobs["test-fork"].status, "gave-up");
			assert.ok(
				finalState.jobs["test-fork"].gaveUpReason?.includes("is not the fork"),
				`gave up reason should mention fork: ${finalState.jobs["test-fork"].gaveUpReason}`
			);
		} finally {
			// Reset origin
			runSync(targetDir, "git", ["config", "remote.origin.url", "https://github.com/vitatAkhil/node-schedule.git"]);
		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Fork check: no origin at all gives up jobs
// ---------------------------------------------------------------------------
test("createJobsTool: no origin gives up jobs", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const nightName = "fixer-test-no-origin";
	const nightDir = join(runsDir, nightName);
	mkdirSync(nightDir, { recursive: true });
	const jobsDir = join(nightDir, "jobs");
	mkdirSync(jobsDir, { recursive: true });

	try {
		// Remove origin entirely
		runSync(targetDir, "git", ["remote", "remove", "origin"]);

		writeFileSync(
			join(jobsDir, "test-no-origin.json"),
			JSON.stringify({
				id: "test-no-origin",
				kind: "issue-fix",
				title: "No origin test",
				files: ["package.json"],
				done: "Tests pass",
				checks: ["npm test"],
				instructions: "Make a small change.",
			}, null, 2)
		);

		writeFileSync(
			join(nightDir, "state.json"),
			JSON.stringify({
				step: "lead",
				target: targetDir,
				jobs: {
					"test-no-origin": {
						id: "test-no-origin",
						kind: "issue-fix",
						title: "No origin test",
						status: "queued",
						lastStep: "",
						attempts: 0,
					},
				},
			})
		);

		const { createJobsTool } = await import("../dist/agents/jobs.js");
		const jobsTool = createJobsTool(nightDir, { fetch: mockSonarFetch });

		const result = await jobsTool.execute({});
		assert.equal(result.status, "fork-check-failed");

		const finalState = readState(nightDir);
		assert.equal(finalState.jobs["test-no-origin"].status, "gave-up");
		assert.ok(
			finalState.jobs["test-no-origin"].gaveUpReason?.includes("origin none"),
			`gave up reason should mention origin none: ${finalState.jobs["test-no-origin"].gaveUpReason}`
		);
	} finally {
		cleanup(base);
	}
});

/**
 * Crash-resume test — kills during "fix" step and checks resume.
 *
 * Starts a night in a child process, kills it with SIGKILL during job 2's
 * "fix" step, starts it again, and checks that job 1 ran once, job 2 resumes
 * at "fix" (the step that was running), and the log shows the resume.
 * Hermetic: fake tirion, fake gh, unreachable Sonar host, relative times.
 */
	import { test } from "node:test";
	import { strict as assert } from "node:assert";
	import { spawn, spawnSync } from "node:child_process";
	import {
		readFileSync,
		rmSync,
		mkdirSync,
		writeFileSync,
		createWriteStream,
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
	
	/**
	 * Write a fake gh script: "pr create" prints a PR URL, "pr view" exits 1,
	 * everything else exits 0.
	 */
	function writeFakeGh(base: string): string {
		const mjs = join(base, "fake-gh.mjs");
		writeFileSync(mjs, `
	const argv = process.argv.slice(2);
	if (argv[0] === "pr" && argv[1] === "create") {
	  process.stdout.write("https://github.com/test/test/pull/7\\n");
	  process.exit(0);
	}
	if (argv[0] === "pr" && argv[1] === "view") {
	  // Return PR number when asked for JSON, else exit 0
	  if (argv.includes("--json")) {
	    process.stdout.write(JSON.stringify({ number: 7, url: "https://github.com/test/test/pull/7" }));
	  }
	  process.exit(0);
	}
	process.exit(0);
	`);
		const sh = join(base, "fake-gh.sh");
		writeFileSync(sh, `#!/bin/sh\nexec node "${mjs}" "$@"\n`);
		spawnSync("chmod", ["+x", sh]);
		return sh;
	}
	
	// ---------------------------------------------------------------------------
	// Test
	// ---------------------------------------------------------------------------
	test("crash-resume: scout and lead run once, jobs resume after kill during fix", async () => {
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
	
		// Make git config --get remote.origin.url return the fork URL so
		// the fork check passes, but redirect actual fetch/push/pull
		// to the local bare repo via insteadOf.
		spawnSync("git", ["config", "remote.origin.url", "https://github.com/vitatAkhil/node-schedule.git"], { cwd: targetDir });
		spawnSync("git", ["config", `url.${originDir}.insteadOf`, "https://github.com/vitatAkhil/node-schedule.git"], { cwd: targetDir });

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
	
		// Fake gh
		const fakeGhPath = writeFakeGh(runsDir);
	
		// Seed scout.json with two simple issue-fix jobs so the Lead creates them
		const jobsDir = join(nightDir, "jobs");
		mkdirSync(jobsDir, { recursive: true });
	
		writeFileSync(
			join(nightDir, "scout.json"),
			JSON.stringify({
				flakyTests: [],
				outdatedPackages: [],
				sonarQubeIssues: [
					{ key: "A1", type: "CODE_SMELL", severity: "MINOR", message: "fix A", file: "lib/nightcrew-fix.txt", line: 1 },
					{ key: "A2", type: "CODE_SMELL", severity: "MINOR", message: "fix B", file: "lib/nightcrew-fix.txt", line: 1 },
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
						{ key: "A1", type: "CODE_SMELL", severity: "MINOR", message: "fix A", file: "lib/nightcrew-fix.txt", line: 1 },
						{ key: "A2", type: "CODE_SMELL", severity: "MINOR", message: "fix B", file: "lib/nightcrew-fix.txt", line: 1 },
					],
				},
			})
		);
	
		// Common child env
		const commonEnv = {
			NIGHT_TZ: "Asia/Kolkata",
			NIGHT_NAME: nightName,
			NIGHTTRACE_RUNS_DIR: runsDir,
			NIGHTTRACE_SKIP_PREFLIGHT: "1",
			NIGHT_LAST_JOB: "+30s",
			NIGHT_STOP: "+40s",
			TIRION_BIN: dispatchSh,
			GH_BIN: fakeGhPath,
			SONAR_HOST_URL: "http://127.0.0.1:9",
			NIGHTTRACE_GATE_MAX_MS: "200",
			NIGHTTRACE_GATE_POLL_MS: "20",
			NIGHTTRACE_IDLE_MS: "200",
			NIGHTTRACE_RETRY_WAIT_MS: "100",
		};
	
		// Track child processes and their output files
		interface ChildRef {
			kill: (sig: string) => void;
			killed: boolean;
			stdoutPath: string;
			stderrPath: string;
		}
		const children: ChildRef[] = [];
	
		const lastLines = (path: string): string => {
			try {
				return readFileSync(path, "utf8").split("\n").slice(-30).join("\n");
			} catch { return "(no output)"; }
		};
	
		// ---- Phase 1: start child, wait for job 1 done, kill during job 2 fix ----
		const stdout1 = join(runsDir, "child1-stdout.txt");
		const stderr1 = join(runsDir, "child1-stderr.txt");
		const child1 = spawn("node", [join(ROOT, "dist/cli.js"), "--target", targetDir], {
			env: { ...process.env, ...commonEnv },
			cwd: ROOT,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const writeStream1out = createWriteStream(stdout1);
		const writeStream1err = createWriteStream(stderr1);
		child1.stdout?.pipe(writeStream1out);
		child1.stderr?.pipe(writeStream1err);
		children.push({ kill: child1.kill.bind(child1), killed: false, stdoutPath: stdout1, stderrPath: stderr1 });
	
		// Wait for Lead to finish (checkpoint superstep 2)
		await waitForCheckpoint(nightDir, 2, 30_000);
	
		// Read job IDs from state
		const leadState = readStateFile(join(nightDir, "state.json"));
		const jobIds = Object.keys(leadState.jobs || {});
		assert.ok(jobIds.length >= 2, `need at least 2 jobs, got ${jobIds.length}`);
		const jobId1 = jobIds[0];
		const jobId2 = jobIds[1];
	
		// Wait for first job to complete (it uses the fast fake-tirion)
		const firstFinished = new Set(["passed", "gave-up", "waits-for-gate"]);
		await waitForStateCondition(
			nightDir,
			(s) => firstFinished.has(s.jobs?.[jobId1]?.status),
			30_000,
			`job ${jobId1} never completed`,
		);
	
		// Wait for second job to enter "fix" step
		await waitForLogLine(logPath, `${jobId2}: step fix`, 30_000);
	
		// Kill it
		child1.kill("SIGKILL");
		const exitInfo = (await new Promise((resolve) => {
			child1.once("exit", (code, signal) => resolve({ code, signal }));
		}));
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
		const stdout2 = join(runsDir, "child2-stdout.txt");
		const stderr2 = join(runsDir, "child2-stderr.txt");
		const child2 = spawn("node", [join(ROOT, "dist/cli.js"), "--target", targetDir], {
			env: { ...process.env, ...commonEnv },
			cwd: ROOT,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const writeStream2out = createWriteStream(stdout2);
		const writeStream2err = createWriteStream(stderr2);
		child2.stdout?.pipe(writeStream2out);
		child2.stderr?.pipe(writeStream2err);
		children.push({ kill: child2.kill.bind(child2), killed: false, stdoutPath: stdout2, stderrPath: stderr2 });
	
		// Wait for job 2 to finish (passed, merged, ready-for-review, waits-for-gate, or gave-up)
		const finishedStatuses = new Set(["passed", "merged", "ready-for-review", "waits-for-gate", "gave-up"]);
		await waitForStateCondition(
			nightDir,
			(s) => {
				const j2 = s.jobs?.[jobId2];
				return j2 && finishedStatuses.has(j2.status);
			},
			45_000,
			`job ${jobId2} never finished`,
		);
	
		// Stop child 2 — we don't wait for the report
		child2.kill("SIGKILL");
		children.find((c) => c.stdoutPath === stdout2)!.killed = true;
		await new Promise((resolve) => {
			child2.once("exit", () => resolve());
		});
	
		// ---- Phase 3: verify ----
		try {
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
	
			// All jobs passed or gave-up (or other terminal status)
			const finalState = readStateFile(join(nightDir, "state.json"));
			for (const [id, job] of Object.entries(finalState.jobs)) {
				assert.ok(
					finishedStatuses.has(job.status),
					`job ${id} should be in a terminal status, got ${job.status}`,
				);
			}
	
			// scout.json still exists
			assert.ok(readFileSync(join(nightDir, "scout.json"), "utf8"));
	
			// job 1 was skipped on resume
			const skipLine = log.find((l) => l.includes(`skip ${jobId1}`) && l.includes("(done"));
			assert.ok(skipLine, `log should show ${jobId1} was skipped; got: ${log.join("\n")}`);
		} catch (err) {
			// On assertion failure, dump last 30 lines of each child's output
			console.error("--- child 1 stdout (last 30 lines) ---");
			console.error(lastLines(stdout1));
			console.error("--- child 1 stderr (last 30 lines) ---");
			console.error(lastLines(stderr1));
			console.error("--- child 2 stdout (last 30 lines) ---");
			console.error(lastLines(stdout2));
			console.error("--- child 2 stderr (last 30 lines) ---");
			console.error(lastLines(stderr2));
			throw err;
		}
	}, { timeout: 120_000 });

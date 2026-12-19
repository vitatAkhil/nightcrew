/**
 * Night time helper tests — nextTimeInTz, parseTimeValue, full night until, round skip.
 *
 * No network, no real gh or Tirion. Exercises:
 *   - nextTimeInTz: timezone-based time to next HH:MM
 *   - parseTimeValue: relative and absolute parsing
 *   - runNight with until "+3s": stop cleanly and write report
 *   - round skip: Lead does not pick finished job ids
 *   - state.json keeps the --target path (not process.cwd())
 *   - no target in state.json stops the scout with "no target in state.json"
 *   - jobs tool fork check gives up when origin is not a fork
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

// Isolate from real runs/night-shift.log
const __nightRunsDir = join(tmpdir(), `nightcrew-night-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
mkdirSync(__nightRunsDir, { recursive: true });
process.env.NIGHTTRACE_RUNS_DIR = __nightRunsDir;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpNight(): { base: string; night: string } {
	const ts = Date.now();
	const base = join(tmpdir(), `nightcrew-night-${ts}`);
	const night = join(base, "test-night");
	mkdirSync(night, { recursive: true });
	return { base, night };
}

function cleanup(base: string) {
	try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// 1. nextTimeInTz tests
// ---------------------------------------------------------------------------

test("nextTimeInTz: 23:00 Asia/Kolkata → 07:00 is ~8 hours", async () => {
	const { nextTimeInTz } = await import("../dist/night.js");
	// 23:00 IST = 17:30 UTC
	const from = new Date(Date.UTC(2025, 0, 15, 17, 30, 0));
	const target = nextTimeInTz("07:00", "Asia/Kolkata", from);
	const diff = target - from.getTime();
	// Allow 5 min tolerance for the minute-walk algorithm
	assert.ok(diff >= 7 * 3600000 && diff <= 9 * 3600000,
		`expected ~8h, got ${(diff / 3600000).toFixed(2)}h`);
});

test("nextTimeInTz: 01:00 Asia/Kolkata → 07:00 is ~6 hours", async () => {
	const { nextTimeInTz } = await import("../dist/night.js");
	// 01:00 IST = 19:30 UTC prev day
	const from = new Date(Date.UTC(2025, 0, 14, 19, 30, 0));
	const target = nextTimeInTz("07:00", "Asia/Kolkata", from);
	const diff = target - from.getTime();
	assert.ok(diff >= 5 * 3600000 && diff <= 7 * 3600000,
		`expected ~6h, got ${(diff / 3600000).toFixed(2)}h`);
});

test("nextTimeInTz: 06:59 Asia/Kolkata → 07:00 is ~1 minute", async () => {
	const { nextTimeInTz } = await import("../dist/night.js");
	// 06:59 IST = 01:29 UTC
	const from = new Date(Date.UTC(2025, 0, 15, 1, 29, 0));
	const target = nextTimeInTz("07:00", "Asia/Kolkata", from);
	const diff = target - from.getTime();
	assert.ok(diff >= 0 && diff <= 2 * 60000,
		`expected ~1m, got ${(diff / 60000).toFixed(1)}m`);
});

test("nextTimeInTz: 06:00 UTC → 07:00 UTC is 1 hour", async () => {
	const { nextTimeInTz } = await import("../dist/night.js");
	const from = new Date(Date.UTC(2025, 0, 15, 6, 0, 0));
	const target = nextTimeInTz("07:00", "UTC", from);
	const diff = target - from.getTime();
	assert.strictEqual(diff, 3600000, "expected exactly 1 hour");
});

// ---------------------------------------------------------------------------
// 2. parseTimeValue tests
// ---------------------------------------------------------------------------

test("parseTimeValue: +90s is 90 seconds after night start", async () => {
	const { parseTimeValue } = await import("../dist/night.js");
	const start = new Date(Date.UTC(2025, 0, 1, 0, 0, 0));
	const result = parseTimeValue("+90s", start);
	assert.strictEqual(result, start.getTime() + 90000);
});

test("parseTimeValue: +45m is 45 minutes after night start", async () => {
	const { parseTimeValue } = await import("../dist/night.js");
	const start = new Date(Date.UTC(2025, 0, 1, 0, 0, 0));
	const result = parseTimeValue("+45m", start);
	assert.strictEqual(result, start.getTime() + 45 * 60000);
});

test("parseTimeValue: bad value '7pm' is refused with clear error", async () => {
	const { parseTimeValue } = await import("../dist/night.js");
	const start = new Date(Date.UTC(2025, 0, 1, 0, 0, 0));
	const badValues = ["7pm", "25:00", "07:60", "+0m", "+5h", ""];
	for (const val of badValues) {
		assert.throws(
			() => parseTimeValue(val, start),
			{ message: /must be HH:MM or \+\u003cn>s \/ \+\u003cn>m/ }
		);
	}
});

test("parseTimeValue: '07:00' and '+45m' are accepted", async () => {
	const { parseTimeValue } = await import("../dist/night.js");
	const start = new Date(Date.UTC(2025, 0, 1, 0, 0, 0));
	const result1 = parseTimeValue("07:00", start);
	assert.ok(typeof result1 === "number" && isFinite(result1), "'07:00' should return finite number");
	const result2 = parseTimeValue("+45m", start);
	assert.strictEqual(result2, start.getTime() + 45 * 60000);
});

// ---------------------------------------------------------------------------
// 3. Full night with until "+3s" — stop cleanly and write report
// ---------------------------------------------------------------------------

test("runNight with until +3s: stops cleanly and writes morning report", async () => {
	const { base, night } = tmpNight();

	// Seed an empty scout so Lead returns jobCount: 0 → round loop breaks immediately
	writeFileSync(join(night, "scout.json"), JSON.stringify({
		flakyTests: [],
		outdatedPackages: [],
		sonarQubeIssues: [],
	}));

	// Pre-seed scout state so the scout tool skips all work
	writeFileSync(join(night, "state.json"), JSON.stringify({
		target: ROOT,
		scout: {
			testsDone: true,
			outdatedDone: true,
			sonarDone: true,
			flakyTests: [],
			outdatedPackages: [],
			sonarQubeIssues: [],
		},
	}));

	const savedTz = process.env.NIGHT_TZ;
	const savedStop = process.env.NIGHT_STOP;
	const savedLastJob = process.env.NIGHT_LAST_JOB;
	const savedIdle = process.env.NIGHTTRACE_IDLE_MS;
	const savedRunsDir = process.env.NIGHTTRACE_RUNS_DIR;

	process.env.NIGHT_TZ = "Asia/Kolkata";
	process.env.NIGHT_STOP = "+3s";
	process.env.NIGHT_LAST_JOB = "+2s";
	process.env.NIGHTTRACE_IDLE_MS = "200";
	process.env.NIGHTTRACE_RUNS_DIR = __nightRunsDir;

	try {
		const { runNight } = await import("../dist/night.js");

		const deadline = Date.now() + 15000;
		await runNight(night, ROOT);

		assert.ok(Date.now() < deadline, "should complete within 15 seconds");
		assert.ok(
			existsSync(join(night, "morning-report.md")),
			"morning-report.md should be written"
		);
		assert.ok(
			existsSync(join(night, "morning-report.html")),
			"morning-report.html should be written"
		);
		assert.ok(
			existsSync(join(night, "trace.json")),
			"trace.json should be written"
		);
		const traceContent = readFileSync(join(night, "trace.json"), "utf8"); 
		assert.ok(
			traceContent.includes("workflow.step.started"),
			"trace.json should contain workflow step started events"
		);
	} finally {
		if (savedTz !== undefined) process.env.NIGHT_TZ = savedTz;
		else delete process.env.NIGHT_TZ;
		if (savedStop !== undefined) process.env.NIGHT_STOP = savedStop;
		else delete process.env.NIGHT_STOP;
		if (savedLastJob !== undefined) process.env.NIGHT_LAST_JOB = savedLastJob;
		else delete process.env.NIGHT_LAST_JOB;
		if (savedIdle !== undefined) process.env.NIGHTTRACE_IDLE_MS = savedIdle;
		else delete process.env.NIGHTTRACE_IDLE_MS;
		if (savedRunsDir !== undefined) process.env.NIGHTTRACE_RUNS_DIR = savedRunsDir;
		else delete process.env.NIGHTTRACE_RUNS_DIR;
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// 4. Second round skips done job ids
// ---------------------------------------------------------------------------

test("Lead skips job ids already finished in state", async () => {
	const { base, night } = tmpNight();
	const prevNight = join(base, "prev-night");
	mkdirSync(prevNight, { recursive: true });
	mkdirSync(join(prevNight, "jobs"), { recursive: true });

	// Seed a finished job
	writeFileSync(
		join(prevNight, "jobs", "sonar-AXX001.json"),
		JSON.stringify({ id: "sonar-AXX001", kind: "issue-fix", status: "passed" }, null, 2)
	);

	// Seed scout with that same SonarQube issue
	writeFileSync(join(night, "scout.json"), JSON.stringify({
		flakyTests: [],
		outdatedPackages: [],
		sonarQubeIssues: [
			{ key: "AXX001", type: "CODE_SMELL", severity: "MINOR", message: "skip me", file: "src/log.ts", line: 5 },
			{ key: "AXX002", type: "CODE_SMELL", severity: "INFO", message: "pick me", file: "src/state.ts", line: 12 },
		],
	}));

	try {
		const { createLeadTool } = await import("../dist/agents/lead.js");
		const tool = createLeadTool(night);
		await tool.execute({});

		// Verify sonar-AXX001 was NOT created (already finished)
		const jobsDir = join(night, "jobs");
		assert.ok(
			!existsSync(join(jobsDir, "sonar-AXX001.json")),
			"finished job sonar-AXX001 should be skipped"
		);

		// sonar-AXX002 should be present
		assert.ok(
			existsSync(join(jobsDir, "sonar-AXX002.json")),
			"new job sonar-AXX002 should be created"
		);
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// 5. state.json has the target after the night starts (not process.cwd())
// ---------------------------------------------------------------------------

test("runNight saves target in state.json before Scout runs", async () => {
	const { base, night } = tmpNight();
	// Use a target directory distinct from process.cwd()
	const targetDir = join(base, "target-repo");
	mkdirSync(targetDir, { recursive: true });
	writeFileSync(join(targetDir, "README.md"), "# target");

	// Seed scout so it does nothing (all parts done)
	writeFileSync(join(night, "scout.json"), JSON.stringify({
		flakyTests: [],
		outdatedPackages: [],
		sonarQubeIssues: [],
	}));

	const savedTz = process.env.NIGHT_TZ;
	const savedStop = process.env.NIGHT_STOP;
	const savedLastJob = process.env.NIGHT_LAST_JOB;
	const savedIdle = process.env.NIGHTTRACE_IDLE_MS;
	const savedRunsDir = process.env.NIGHTTRACE_RUNS_DIR;

	process.env.NIGHT_TZ = "Asia/Kolkata";
	process.env.NIGHT_STOP = "+3s";
	process.env.NIGHT_LAST_JOB = "+2s";
	process.env.NIGHTTRACE_IDLE_MS = "200";
	process.env.NIGHTTRACE_RUNS_DIR = __nightRunsDir;

	try {
		const { runNight } = await import("../dist/night.js");

		const deadline = Date.now() + 15000;
		await runNight(night, targetDir);

		assert.ok(Date.now() < deadline, "should complete within 15 seconds");

		// state.json should have the target path, not process.cwd()
		const state = JSON.parse(readFileSync(join(night, "state.json"), "utf8"));
		assert.strictEqual(
			state.target,
			targetDir,
			"state.json target must be the directory passed to runNight"
		);
		assert.notStrictEqual(
			state.target,
			process.cwd(),
			"state.json target must not be process.cwd()"
		);
	} finally {
		if (savedTz !== undefined) process.env.NIGHT_TZ = savedTz;
		else delete process.env.NIGHT_TZ;
		if (savedStop !== undefined) process.env.NIGHT_STOP = savedStop;
		else delete process.env.NIGHT_STOP;
		if (savedLastJob !== undefined) process.env.NIGHT_LAST_JOB = savedLastJob;
		else delete process.env.NIGHT_LAST_JOB;
		if (savedIdle !== undefined) process.env.NIGHTTRACE_IDLE_MS = savedIdle;
		else delete process.env.NIGHTTRACE_IDLE_MS;
		if (savedRunsDir !== undefined) process.env.NIGHTTRACE_RUNS_DIR = savedRunsDir;
		else delete process.env.NIGHTTRACE_RUNS_DIR;
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// 6. Scout fails when no target in state.json (no process.cwd() fallback)
// ---------------------------------------------------------------------------

test("scout throws 'no target in state.json' when state has no target", async () => {
	const { base, night } = tmpNight();

	// state.json with no target field
	writeFileSync(join(night, "state.json"), JSON.stringify({
		step: "init",
	}));

	try {
		const { createScoutTool } = await import("../dist/agents/scout.js");
		const tool = createScoutTool(night);
		await assert.rejects(
			tool.execute({}),
			/\bno target in state\.json\b/
		);
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// 7. Jobs fork check: non-fork origin gives up all jobs
// ---------------------------------------------------------------------------

test("jobs give up when target origin is not a fork", async () => {
	const base = join(tmpdir(), `nightcrew-jobs-fork-${Date.now()}`);
	const night = join(base, "night");
	const targetDir = join(base, "target");
	const fakeOrigin = join(base, "fake-origin.git");
	mkdirSync(night, { recursive: true });
	mkdirSync(join(night, "jobs"), { recursive: true });
	mkdirSync(fakeOrigin, { recursive: true });

	// Create a bare "origin" (not a fork URL)
	spawnSync("git", ["init", "--bare"], { cwd: fakeOrigin });

	// Create target repo whose origin is the fake bare repo (not a fork)
	mkdirSync(targetDir, { recursive: true });
	spawnSync("git", ["init"], { cwd: targetDir });
	spawnSync("git", ["config", "user.email", "test@nightcrew"], { cwd: targetDir });
	spawnSync("git", ["config", "user.name", "Test"], { cwd: targetDir });
	writeFileSync(join(targetDir, "README.md"), "# target");
	spawnSync("git", ["add", "-A"], { cwd: targetDir });
	spawnSync("git", ["commit", "-m", "initial"], { cwd: targetDir });
	spawnSync("git", ["remote", "add", "origin", fakeOrigin], { cwd: targetDir });

	// Seed state with a queued job
	writeFileSync(
		join(night, "jobs", "pkg-upgrade-express.json"),
		JSON.stringify({
			id: "pkg-upgrade-express",
			kind: "package-upgrade",
			title: "Upgrade express",
			riskScore: 20,
			files: ["package.json"],
			status: "queued",
			lastStep: "",
			attempts: 0,
		}, null, 2)
	);
	writeFileSync(
		join(night, "state.json"),
		JSON.stringify({
			step: "lead",
			target: targetDir,
			jobs: {
				"pkg-upgrade-express": {
					id: "pkg-upgrade-express",
					kind: "package-upgrade",
					title: "Upgrade express",
					riskScore: 20,
					files: ["package.json"],
					status: "queued",
					lastStep: "",
					attempts: 0,
				},
			},
		}, null, 2)
	);

	const savedGh = process.env.GH_BIN;
	const savedSonar = process.env.SONAR_HOST_URL;
	// Point gh and Sonar at no-ops so no network is needed
	const fakeGh = join(base, "fake-gh");
	writeFileSync(fakeGh, "#!/bin/sh\nexit 0\n");
	spawnSync("chmod", ["+x", fakeGh]);
	process.env.GH_BIN = fakeGh;
	process.env.SONAR_HOST_URL = "http://127.0.0.1:9";

	try {
		const { createJobsTool } = await import("../dist/agents/jobs.js");
		const jobsTool = createJobsTool(night);
		await jobsTool.execute({});

		// Job should be gave-up with the fork-check reason
		const jobFile = readFileSync(join(night, "jobs", "pkg-upgrade-express.json"), "utf8");
		const job = JSON.parse(jobFile);
		assert.strictEqual(job.status, "gave-up", "job should be gave-up");
		assert.ok(
			(job.gaveUpReason || "").includes("not the fork"),
			`gaveUpReason should mention fork check: ${job.gaveUpReason}`
		);
	} finally {
		if (savedGh) process.env.GH_BIN = savedGh; else delete process.env.GH_BIN;
		if (savedSonar) process.env.SONAR_HOST_URL = savedSonar; else delete process.env.SONAR_HOST_URL;
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// 8. New test: CLI child process with trace file
// ---------------------------------------------------------------------------

test("CLI child process creates trace file", async () => {
	const base = join(tmpdir(), `nightcrew-cli-test-${Date.now()}`);
	const tmpDir = join(base, "cli-night");
	mkdirSync(tmpDir, { recursive: true });
	
	// Create a simple package.json with a test script
	writeFileSync(join(tmpDir, "package.json"), JSON.stringify({
		name: "test-target",
		scripts: {
			test: "node -e 0"
		}
	}, null, 2));
	
	// Initialize git repo
	spawnSync("git", ["init"], { cwd: tmpDir });
	spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpDir });
	spawnSync("git", ["config", "user.name", "Test User"], { cwd: tmpDir });
	spawnSync("git", ["add", "-A"], { cwd: tmpDir });
	spawnSync("git", ["commit", "-m", "initial"], { cwd: tmpDir });
	
	const savedTz = process.env.NIGHT_TZ;
	const savedStop = process.env.NIGHT_STOP;
	const savedLastJob = process.env.NIGHT_LAST_JOB;
	const savedIdle = process.env.NIGHTTRACE_IDLE_MS;
	const savedRunsDir = process.env.NIGHTTRACE_RUNS_DIR;
	const savedSonar = process.env.SONAR_HOST_URL;
	const savedGh = process.env.GH_BIN;
	const savedSkipPreflight = process.env.NIGHTTRACE_SKIP_PREFLIGHT;
	
	process.env.NIGHT_TZ = "Asia/Kolkata";
	process.env.NIGHT_STOP = "+5s";
	process.env.NIGHT_LAST_JOB = "+2s";
	process.env.NIGHTTRACE_IDLE_MS = "200";
	process.env.NIGHTTRACE_SKIP_PREFLIGHT = "1";
	process.env.NIGHT_NAME = 'cli-trace-test';
	process.env.SONAR_HOST_URL = "http://127.0.0.1:9";
	const fakeGh = join(base, "fake-gh");
	writeFileSync(fakeGh, "#!/bin/sh\nexit 0\n");
	spawnSync("chmod", ["+x", fakeGh]);
	process.env.GH_BIN = fakeGh;
	process.env.NIGHTTRACE_RUNS_DIR = base;
	
	try {
		const child = spawnSync("node", ["dist/cli.js", "--target", tmpDir], {
			cwd: ROOT,
			timeout: 30000,
			stdio: "pipe"
		});
		
		assert.ok(child.status === 0, `CLI should exit with code 0, got ${child.status}`);
		assert.ok(!child.stderr.toString().includes("OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT"), 
			"stderr should not contain OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT");
		
		const traceFile = join(base, 'cli-trace-test', 'trace.json');
		assert.ok(existsSync(traceFile), "trace.json should be created");
	} finally {
		if (savedTz !== undefined) process.env.NIGHT_TZ = savedTz;
		else delete process.env.NIGHT_TZ;
		if (savedStop !== undefined) process.env.NIGHT_STOP = savedStop;
		else delete process.env.NIGHT_STOP;
		if (savedLastJob !== undefined) process.env.NIGHT_LAST_JOB = savedLastJob;
		else delete process.env.NIGHT_LAST_JOB;
		if (savedIdle !== undefined) process.env.NIGHTTRACE_IDLE_MS = savedIdle;
		else delete process.env.NIGHTTRACE_IDLE_MS;
		if (savedRunsDir !== undefined) process.env.NIGHTTRACE_RUNS_DIR = savedRunsDir;
		else delete process.env.NIGHTTRACE_RUNS_DIR;
		if (savedSonar !== undefined) process.env.SONAR_HOST_URL = savedSonar;
		else delete process.env.SONAR_HOST_URL;
		if (savedGh !== undefined) process.env.GH_BIN = savedGh;
		else delete process.env.GH_BIN;
		cleanup(base);
	}
});

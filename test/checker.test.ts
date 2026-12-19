/**
 * Checker (guard, push, gate, merge rule) tests — fake tirion, fake gh,
 * and environment overrides so no network is needed.
 *
 * Exercises:
 *   - guard: refuses a deleted test, a .skip, and a file outside scope
 *   - gate OK + risk 30: auto-merges
 *   - gate OK + risk 60: ready for review only
 *   - gate ERROR: sends back to Tirion once, then gives up on second ERROR
 *   - gate NOT_READY after timeout: "waits for you"
 *   - PR number and URL saved in job record after push
 *   - job record has final status written (Bug D)
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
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

// Isolate these tests from the real runs/
const __testRunsDir = join(tmpdir(), `nightcrew-checker-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
mkdirSync(__testRunsDir, { recursive: true });
process.env.NIGHTTRACE_RUNS_DIR = __testRunsDir;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpEnv(): { base: string; runsDir: string; targetDir: string } {
	const base = join(tmpdir(), `nightcrew-checker-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	const runsDir = join(base, "runs");
	const targetDir = join(base, "target");
	const originDir = join(base, "origin.git");
	mkdirSync(runsDir, { recursive: true });
	mkdirSync(targetDir, { recursive: true });
	mkdirSync(originDir, { recursive: true });

	spawnSync("git", ["init", "--bare"], { cwd: originDir });
	spawnSync("git", ["init"], { cwd: targetDir });
	spawnSync("git", ["config", "user.email", "test@nightcrew"], { cwd: targetDir });
	spawnSync("git", ["config", "user.name", "Test"], { cwd: targetDir });
	writeFileSync(join(targetDir, "README.md"), "# target\n");
	writeFileSync(join(targetDir, ".gitignore"), "node_modules\npackage-lock.json\n");
	mkdirSync(join(targetDir, "lib"), { recursive: true });
	writeFileSync(join(targetDir, "lib/utils.js"), "export const ok = true;\n");
	mkdirSync(join(targetDir, "test"), { recursive: true });
	writeFileSync(join(targetDir, "test/basic.test.js"),
		'import { test } from "node:test";\nimport { strict as assert } from "node:assert";\n' +
		'test("passing", () => { assert.ok(true); });\n');
	writeFileSync(join(targetDir, "package.json"),
		JSON.stringify({ name: "nightcrew-target", version: "1.0.0", type: "module", scripts: { test: "node test/basic.test.js" } }));
	spawnSync("git", ["add", "-A"], { cwd: targetDir });
	spawnSync("git", ["commit", "-m", "initial"], { cwd: targetDir });
	spawnSync("git", ["remote", "add", "origin", originDir], { cwd: targetDir });
	spawnSync("git", ["push", "-u", "origin", "master"], { cwd: targetDir });

		// Make git config --get remote.origin.url return the fork URL
		// so the fork check passes, but redirect actual fetch/push/pull
		// to the local bare repo via insteadOf.
		spawnSync("git", ["config", "remote.origin.url", "https://github.com/vitatAkhil/node-schedule.git"], { cwd: targetDir });
		spawnSync("git", ["config", `url.${originDir}.insteadOf`, "https://github.com/vitatAkhil/node-schedule.git"], { cwd: targetDir });

	return { base, runsDir, targetDir };
}

function runSync(cwd: string, cmd: string, args: string[]) {
	const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
	return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

function cleanup(base: string) {
	try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
}

/** Fake tirion that writes a change to lib/ and returns JOB DONE. */
function writeFakeTirion(base: string, suffix: string): string {
	const mjs = join(base, `fake-tirion-${suffix}.mjs`);
	writeFileSync(mjs, `
	import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
	import { dirname, join } from "node:path";
	let resultFile = "", targetDir = "";
	const argv = process.argv.slice(2);
	for (let i = 0; i < argv.length; i++) {
	  if (argv[i] === "--result-file" && i + 1 < argv.length) resultFile = argv[i + 1];
	  if (argv[i] === "--cd" && i + 1 < argv.length) targetDir = argv[i + 1];
	}
	function setResult(t) { if (resultFile) { mkdirSync(dirname(resultFile), { recursive: true }); writeFileSync(resultFile, t); } }
	const OK = JSON.stringify({ session_id: "fake-sess", exit_code: 0, final_text: "JOB DONE", tools: { calls: [] } });
	if (targetDir) {
	  mkdirSync(join(targetDir, "lib"), { recursive: true });
	  writeFileSync(join(targetDir, "lib/change.txt"), "nighttrace change\\n");
	}
	setResult(OK);
	process.exit(0);
	`);
	return mjs;
}

/** Fake gh script: all commands succeed, PR #42. */
function writeFakeGh(base: string, suffix: string): string {
	const mjs = join(base, `fake-gh-${suffix}.mjs`);
	writeFileSync(mjs, `
	const args = process.argv.slice(2);
	if (args.includes("--json")) {
	  console.log(JSON.stringify({ number: 42, url: "https://github.com/vitatAkhil/node-schedule/pull/42" }));
	} else {
	  console.log("https://github.com/vitatAkhil/node-schedule/pull/42");
	}
	process.exit(0);
	`);
	return mjs;
}

function makeShellWrapper(base: string, mjs: string, name: string): string {
	const sh = join(base, name);
	writeFileSync(sh, `#!/bin/sh\nexec node "${mjs}" "$@"\n`);
	spawnSync("chmod", ["+x", sh], { cwd: base });
	return sh;
}

/** Fake fetch factory: returns a fetch function that responds to both
 *  /api/qualitygates/, /api/issues/ and /api/project_pull_requests/list URLs.
 *  The project_pull_requests/list handler always reads the current HEAD sha
 *  so it stays in sync when the code re-pushes after a send-back.
 */
function makeFakeFetchForSha(
	targetDir: string,
	gateBody: any,
	sonarIssuesResp: string
) {
	let prListIdx = 0;
	const prList: Array<any> = [];
	return async (url: string | URL) => {
		const u = String(url);
		if (u.includes("/api/issues/")) {
			return { json: async () => ({ issues: parseSonarIssues(sonarIssuesResp) }) };
		}
		if (u.includes("/api/project_pull_requests/list")) {
			// Always read the current HEAD sha so re-pushes are detected
			const currentSha = runSync(targetDir, "git", ["rev-parse", "HEAD"]).stdout.trim();
			const resp = prList[prListIdx] ?? { pullRequests: [{ key: "42", commit: { sha: currentSha } }] };
			prListIdx++;
			return { json: async () => resp };
		}
		return { json: async () => gateBody };
	};
}

/** Restore env vars after a test. */
function restoreEnv(envs: Record<string, string | undefined>) {
	for (const [k, v] of Object.entries(envs)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
}

/** Parse gateResponse JSON into the shape pollSonarGate expects (projectStatus.status). */
function buildGateBody(raw: string): { projectStatus?: { status?: string; failedCriteria?: any[] } } {
	try {
		const obj = JSON.parse(raw);
		if (obj.projectStatus) return obj;
		if (obj.status) return { projectStatus: { status: obj.status, failedCriteria: obj.details ? [{ parameter: "details", op: ":", threshold: obj.details }] : [] } };
		return obj;
	} catch {
		return {};
	}
}

/** Parse SONAR_ISSUES_RESPONSE text into array of issue objects. */
function parseSonarIssues(raw: string): any[] {
	try { return JSON.parse(raw); } catch { return []; }
}

/** Setup: create fake binaries and state for a single-job test.
 *  Does NOT create fakeFetch — callers create it after their git commits
 *  so the PR-list responses carry the correct HEAD sha.
 */
function setupJob(base: string, runsDir: string, targetDir: string, nightName: string, jobId: string,
	card: Record<string, unknown>, lastStep: string, riskScore: number, gateResponse: string) {
	const nightDir = join(runsDir, nightName);
	const jobsDir = join(nightDir, "jobs");
	mkdirSync(jobsDir, { recursive: true });

	writeFileSync(join(jobsDir, `${jobId}.json`), JSON.stringify(card, null, 2));

	writeFileSync(join(nightDir, "state.json"), JSON.stringify({
		step: "lead",
		target: targetDir,
		jobs: {
			[jobId]: {
				id: jobId,
				kind: card.kind ?? "issue-fix",
				title: card.title ?? jobId,
				riskScore,
				files: card.files ?? [],
				status: "in-progress",
				lastStep,
				attempts: 1,
			},
		},
	}));

	const fakeTirionMjs = writeFakeTirion(base, jobId);
	const fakeTirionSh = makeShellWrapper(base, fakeTirionMjs, "fake-tirion.sh");
	const fakeGhMjs = writeFakeGh(base, jobId);
	const fakeGhSh = makeShellWrapper(base, fakeGhMjs, "fake-gh.sh");

	const fakeNpmMjs = join(base, `fake-npm-${jobId}.mjs`);
	writeFileSync(fakeNpmMjs, `process.exit(0);`);
	const fakeNpmSh = makeShellWrapper(base, fakeNpmMjs, "fake-npm.sh");

	const saved: Record<string, string | undefined> = {
		TIRION_BIN: process.env.TIRION_BIN,
		GH_BIN: process.env.GH_BIN,
		NPM_BIN: process.env.NPM_BIN,
		AUTO_MERGE: process.env.AUTO_MERGE,
		NIGHTTRACE_RETRY_WAIT_MS: process.env.NIGHTTRACE_RETRY_WAIT_MS,
		NIGHTTRACE_GATE_MAX_MS: process.env.NIGHTTRACE_GATE_MAX_MS,
		NIGHTTRACE_GATE_POLL_MS: process.env.NIGHTTRACE_GATE_POLL_MS,
		SONAR_ISSUES_RESPONSE: process.env.SONAR_ISSUES_RESPONSE,
	};
	process.env.TIRION_BIN = fakeTirionSh;
	process.env.GH_BIN = fakeGhSh;
	process.env.NPM_BIN = fakeNpmSh;
	process.env.NIGHTTRACE_RETRY_WAIT_MS = "10";
	process.env.NIGHTTRACE_GATE_MAX_MS = "300";
	process.env.NIGHTTRACE_GATE_POLL_MS = "20";

	return { nightDir, saved, gateResponse };
}

// ---------------------------------------------------------------------------
// Test: guard refuses a deleted test file
// ---------------------------------------------------------------------------
test("guard: refuses a deleted test file", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const jobId = "guard-del";

	try {
		const { nightDir, fakeFetch, saved } = setupJob(base, runsDir, targetDir, "checker-guard-del", jobId,
			{ id: jobId, kind: "issue-fix", title: "Guard delete test", files: ["lib/utils.js"] },
			"test", 10, JSON.stringify({ status: "OK" }));

		runSync(targetDir, "git", ["checkout", "-B", `nighttrace/${jobId}`]);
		writeFileSync(join(targetDir, "lib/utils.js"), "export const ok = true; // modified\n");
		runSync(targetDir, "git", ["add", "-A"]);
		runSync(targetDir, "git", ["commit", "-m", "fix"]);
		rmSync(join(targetDir, "test/basic.test.js"));
		runSync(targetDir, "git", ["add", "-A"]);
		runSync(targetDir, "git", ["commit", "-m", "delete test"]);

		try {
			const { createJobsTool } = await import("../dist/agents/jobs.js");
			await createJobsTool(nightDir, { fetch: fakeFetch }).execute({});

			const finalState = JSON.parse(readFileSync(join(nightDir, "state.json"), "utf8"));
			assert.equal(finalState.jobs[jobId].status, "gave-up");
			assert.ok(finalState.jobs[jobId].gaveUpReason?.includes("test file deleted"),
				`expected gaveUpReason about deleted test, got: ${finalState.jobs[jobId].gaveUpReason}`);
		} finally {
			restoreEnv(saved);
		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Test: guard refuses .skip( added in test file
// ---------------------------------------------------------------------------
test("guard: refuses .skip( in test file", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const jobId = "guard-skip";

	try {
		const { nightDir, fakeFetch, saved } = setupJob(base, runsDir, targetDir, "checker-guard-skip", jobId,
			{ id: jobId, kind: "issue-fix", title: "Guard skip test", files: ["test/basic.test.js", "lib/utils.js"] },
			"test", 10, JSON.stringify({ status: "OK" }));

		runSync(targetDir, "git", ["checkout", "-B", `nighttrace/${jobId}`]);
		writeFileSync(join(targetDir, "lib/utils.js"), "export const ok = true; // modified\n");
		writeFileSync(join(targetDir, "test/basic.test.js"),
			'import { test } from "node:test";\ntest.skip("passing", () => {});\n');
		runSync(targetDir, "git", ["add", "-A"]);
		runSync(targetDir, "git", ["commit", "-m", "skip"]);

		try {
			const { createJobsTool } = await import("../dist/agents/jobs.js");
			await createJobsTool(nightDir, { fetch: fakeFetch }).execute({});

			const finalState = JSON.parse(readFileSync(join(nightDir, "state.json"), "utf8"));
			assert.equal(finalState.jobs[jobId].status, "gave-up");
			assert.ok(finalState.jobs[jobId].gaveUpReason?.includes(".skip"),
				`expected gaveUpReason about .skip, got: ${finalState.jobs[jobId].gaveUpReason}`);
		} finally {
			restoreEnv(saved);
		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Test: guard refuses a file outside scope
// ---------------------------------------------------------------------------
test("guard: refuses out-of-scope file", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const jobId = "guard-ooo";

	try {
		const { nightDir, fakeFetch, saved } = setupJob(base, runsDir, targetDir, "checker-guard-ooo", jobId,
			{ id: jobId, kind: "issue-fix", title: "Guard out-of-scope", files: ["lib/utils.js"] },
			"test", 10, JSON.stringify({ status: "OK" }));

		runSync(targetDir, "git", ["checkout", "-B", `nighttrace/${jobId}`]);
		writeFileSync(join(targetDir, "lib/utils.js"), "export const ok = true; // modified\n");
		mkdirSync(join(targetDir, "docs"), { recursive: true });
		writeFileSync(join(targetDir, "docs/readme.md"), "docs\n");
		runSync(targetDir, "git", ["add", "-A"]);
		runSync(targetDir, "git", ["commit", "-m", "docs"]);

		try {
			const { createJobsTool } = await import("../dist/agents/jobs.js");
			await createJobsTool(nightDir, { fetch: fakeFetch }).execute({});

			const finalState = JSON.parse(readFileSync(join(nightDir, "state.json"), "utf8"));
			assert.equal(finalState.jobs[jobId].status, "gave-up");
			assert.ok(finalState.jobs[jobId].gaveUpReason?.includes("out-of-scope"),
				`expected gaveUpReason about out-of-scope, got: ${finalState.jobs[jobId].gaveUpReason}`);
		} finally {
			restoreEnv(saved);
		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Test: gate OK + risk 30 → auto-merges
// ---------------------------------------------------------------------------
test("gate OK + risk 30: auto-merges", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const jobId = "gate-merge-low";

	try {
		const { nightDir, saved, gateResponse } = setupJob(base, runsDir, targetDir, "checker-gate-low", jobId,
			{ id: jobId, kind: "issue-fix", title: "Low risk merge", files: ["lib/utils.js"] },
			"test", 30, JSON.stringify({ status: "OK" }));

		runSync(targetDir, "git", ["checkout", "-B", `nighttrace/${jobId}`]);
		writeFileSync(join(targetDir, "lib/utils.js"), "export const ok = true; // modified\n");
		runSync(targetDir, "git", ["add", "-A"]);
		runSync(targetDir, "git", ["commit", "-m", "fix"]);

		const fakeFetch = makeFakeFetchForSha(
			targetDir,
			buildGateBody(gateResponse),
			"[]"
		);

		try {
			const { createJobsTool } = await import("../dist/agents/jobs.js");
			await createJobsTool(nightDir, { fetch: fakeFetch }).execute({});

			const finalState = JSON.parse(readFileSync(join(nightDir, "state.json"), "utf8"));
			assert.equal(finalState.jobs[jobId].status, "merged",
				`expected merged, got ${finalState.jobs[jobId].status}`);
		} finally {
			restoreEnv(saved);
		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Test: gate OK + risk 60 → ready for review only (no merge)
// ---------------------------------------------------------------------------
test("gate OK + risk 60: ready for review only", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const jobId = "gate-rev-high";

	try {
		const { nightDir, saved, gateResponse } = setupJob(base, runsDir, targetDir, "checker-gate-high", jobId,
			{ id: jobId, kind: "issue-fix", title: "High risk review", files: ["lib/utils.js"] },
			"test", 60, JSON.stringify({ status: "OK" }));

		runSync(targetDir, "git", ["checkout", "-B", `nighttrace/${jobId}`]);
		writeFileSync(join(targetDir, "lib/utils.js"), "export const ok = true; // modified\n");
		runSync(targetDir, "git", ["add", "-A"]);
		runSync(targetDir, "git", ["commit", "-m", "fix"]);

		const fakeFetch = makeFakeFetchForSha(
			targetDir,
			buildGateBody(gateResponse),
			"[]"
		);

		try {
			const { createJobsTool } = await import("../dist/agents/jobs.js");
			await createJobsTool(nightDir, { fetch: fakeFetch }).execute({});

			const finalState = JSON.parse(readFileSync(join(nightDir, "state.json"), "utf8"));
			assert.equal(finalState.jobs[jobId].status, "ready-for-review",
				`expected ready-for-review, got ${finalState.jobs[jobId].status}`);
		} finally {
			restoreEnv(saved);
		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Test: gate ERROR: gives up after one send-back
// ---------------------------------------------------------------------------
test("gate ERROR: gives up after send-back", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const jobId = "gate-error";

	try {
		const { nightDir, saved, gateResponse } = setupJob(base, runsDir, targetDir, "checker-gate-err", jobId,
			{ id: jobId, kind: "issue-fix", title: "Gate error", files: ["lib/utils.js"] },
			"test", 30, JSON.stringify({ status: "ERROR", details: "bug: 3" }));

		runSync(targetDir, "git", ["checkout", "-B", `nighttrace/${jobId}`]);
		writeFileSync(join(targetDir, "lib/utils.js"), "export const ok = true; // modified\n");
		runSync(targetDir, "git", ["add", "-A"]);
		runSync(targetDir, "git", ["commit", "-m", "fix"]);

		const fakeFetch = makeFakeFetchForSha(
			targetDir,
			buildGateBody(gateResponse),
			JSON.stringify({ issues: [{ message: "Fix this", rule: "javascript:fix-this" }] })
		);

		try {
			const { createJobsTool } = await import("../dist/agents/jobs.js");
			await createJobsTool(nightDir, { fetch: fakeFetch }).execute({});

			const finalState = JSON.parse(readFileSync(join(nightDir, "state.json"), "utf8"));
			assert.equal(finalState.jobs[jobId].status, "gave-up",
				`expected gave-up after two ERRORs, got ${finalState.jobs[jobId].status}`);
		} finally {
			restoreEnv(saved);
		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Test: gate NOT_READY → waits for you
// ---------------------------------------------------------------------------
test("gate NOT_READY: waits for you", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const jobId = "gate-not-ready";

	try {
		const { nightDir, saved, gateResponse } = setupJob(base, runsDir, targetDir, "checker-gate-notready", jobId,
			{ id: jobId, kind: "issue-fix", title: "Gate not ready", files: ["lib/utils.js"] },
			"test", 30, JSON.stringify({ status: "NOT_READY" }));

		runSync(targetDir, "git", ["checkout", "-B", `nighttrace/${jobId}`]);
		writeFileSync(join(targetDir, "lib/utils.js"), "export const ok = true; // modified\n");
		runSync(targetDir, "git", ["add", "-A"]);
		runSync(targetDir, "git", ["commit", "-m", "fix"]);

		const fakeFetch = makeFakeFetchForSha(
			targetDir,
			buildGateBody(gateResponse),
			"[]"
		);

		try {
			const { createJobsTool } = await import("../dist/agents/jobs.js");
			await createJobsTool(nightDir, { fetch: fakeFetch }).execute({});

			const finalState = JSON.parse(readFileSync(join(nightDir, "state.json"), "utf8"));
			assert.equal(finalState.jobs[jobId].status, "waits-for-gate",
				`expected waits-for-gate, got ${finalState.jobs[jobId].status}`);
		} finally {
			restoreEnv(saved);
		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Test: PR number and URL are saved in job record after push
// ---------------------------------------------------------------------------
test("push: PR number and URL saved in job record", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const jobId = "push-pr-save";

	try {
		const { nightDir, saved, gateResponse } = setupJob(base, runsDir, targetDir, "checker-push", jobId,
			{ id: jobId, kind: "issue-fix", title: "Push test", files: ["lib/utils.js"] },
			"test", 30, JSON.stringify({ status: "OK" }));

		runSync(targetDir, "git", ["checkout", "-B", `nighttrace/${jobId}`]);
		writeFileSync(join(targetDir, "lib/utils.js"), "export const ok = true; // modified\n");
		runSync(targetDir, "git", ["add", "-A"]);
		runSync(targetDir, "git", ["commit", "-m", "fix"]);

		const fakeFetch = makeFakeFetchForSha(
			targetDir,
			buildGateBody(gateResponse),
			"[]"
		);

		try {
			const { createJobsTool } = await import("../dist/agents/jobs.js");
			await createJobsTool(nightDir, { fetch: fakeFetch }).execute({});

			const jobRecord = JSON.parse(readFileSync(join(nightDir, "jobs", `${jobId}.job.json`), "utf8"));
			assert.equal(jobRecord.prNumber, 42, `expected PR #42, got ${jobRecord.prNumber}`);
			assert.ok(jobRecord.prUrl?.includes("pull/42"),
				`expected PR URL, got: ${jobRecord.prUrl}`);
		} finally {
			restoreEnv(saved);
		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Test: job record has final status written (Bug D)
// ---------------------------------------------------------------------------
test("job record has final status (Bug D)", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const jobId = "bug-d";

	try {
		const { nightDir, saved, gateResponse } = setupJob(base, runsDir, targetDir, "checker-bug-d", jobId,
			{ id: jobId, kind: "issue-fix", title: "Bug D test", files: ["lib/utils.js"] },
			"test", 30, JSON.stringify({ status: "OK" }));

		runSync(targetDir, "git", ["checkout", "-B", `nighttrace/${jobId}`]);
		writeFileSync(join(targetDir, "lib/utils.js"), "export const ok = true; // modified\n");
		runSync(targetDir, "git", ["add", "-A"]);
		runSync(targetDir, "git", ["commit", "-m", "fix"]);

		const fakeFetch = makeFakeFetchForSha(
			targetDir,
			buildGateBody(gateResponse),
			"[]"
		);

		try {
			const { createJobsTool } = await import("../dist/agents/jobs.js");
			await createJobsTool(nightDir, { fetch: fakeFetch }).execute({});

			const jobRecord = JSON.parse(readFileSync(join(nightDir, "jobs", `${jobId}.job.json`), "utf8"));
			assert.notEqual(jobRecord.status, "queued",
				`job record status should not still be queued, got: ${jobRecord.status}`);
			assert.ok(jobRecord.status === "merged" || jobRecord.status === "already-fixed" || jobRecord.status === "gave-up" || jobRecord.status === "ready-for-review",
				`expected terminal status, got: ${jobRecord.status}`);
		} finally {
			restoreEnv(saved);
		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Test: new commit sha appears → gate OK → merged (risk 30)
// ---------------------------------------------------------------------------
test("gate: waits for new sha then merges (risk 30)", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const jobId = "gate-wait-sha";
	
	try {
		const nightDir = join(runsDir, "checker-gait-wait-sha");
		const jobsDir = join(nightDir, "jobs");
		mkdirSync(jobsDir, { recursive: true });
		
		writeFileSync(join(jobsDir, `${jobId}.json`), JSON.stringify({
			id: jobId, kind: "issue-fix", title: "Wait sha test", files: ["lib/utils.js"]
		}, null, 2));
		
		writeFileSync(join(nightDir, "state.json"), JSON.stringify({
			step: "lead", target: targetDir,
			jobs: { [jobId]: { id: jobId, kind: "issue-fix", title: "Wait sha test", riskScore: 30,
				files: ["lib/utils.js"], status: "in-progress", lastStep: "test", attempts: 1 } }
		}));
		
		const fakeTirionMjs = writeFakeTirion(base, jobId);
		const fakeTirionSh = makeShellWrapper(base, fakeTirionMjs, "fake-tirion.sh");
		const fakeGhMjs = writeFakeGh(base, jobId);
		const fakeGhSh = makeShellWrapper(base, fakeGhMjs, "fake-gh.sh");
		const fakeNpmMjs = join(base, `fake-npm-${jobId}.mjs`);
		writeFileSync(fakeNpmMjs, "process.exit(0);");
		const fakeNpmSh = makeShellWrapper(base, fakeNpmMjs, "fake-npm.sh");
		
		const saved: Record<string, string | undefined> = {
			TIRION_BIN: process.env.TIRION_BIN,
			GH_BIN: process.env.GH_BIN,
			NPM_BIN: process.env.NPM_BIN,
			AUTO_MERGE: process.env.AUTO_MERGE,
			NIGHTTRACE_RETRY_WAIT_MS: process.env.NIGHTTRACE_RETRY_WAIT_MS,
			NIGHTTRACE_GATE_MAX_MS: process.env.NIGHTTRACE_GATE_MAX_MS,
			NIGHTTRACE_GATE_POLL_MS: process.env.NIGHTTRACE_GATE_POLL_MS,
		};
		process.env.TIRION_BIN = fakeTirionSh;
		process.env.GH_BIN = fakeGhSh;
		process.env.NPM_BIN = fakeNpmSh;
		process.env.NIGHTTRACE_RETRY_WAIT_MS = "10";
		process.env.NIGHTTRACE_GATE_MAX_MS = "300";
		process.env.NIGHTTRACE_GATE_POLL_MS = "20";
		
		runSync(targetDir, "git", ["checkout", "-B", `nighttrace/${jobId}`]);
		writeFileSync(join(targetDir, "lib/utils.js"), "export const ok = true; // modified\n");
		runSync(targetDir, "git", ["add", "-A"]);
		runSync(targetDir, "git", ["commit", "-m", "fix"]);
		const headSha = runSync(targetDir, "git", ["rev-parse", "HEAD"]).stdout.trim();
		const oldSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		let prListIdx = 0;
		const prList = [
			{ pullRequests: [{ key: "42", commit: { sha: oldSha } }] },
			{ pullRequests: [{ key: "42", commit: { sha: oldSha } }] },
			{ pullRequests: [{ key: "42", commit: { sha: headSha } }] },
		];
		const fakeFetch = async (url: string | URL) => {
			const u = String(url);
			if (u.includes("/api/issues/")) return { json: async () => ({ issues: [] }) };
			if (u.includes("/api/project_pull_requests/list")) {
				const resp = prList[prListIdx] ?? prList[prList.length - 1];
				prListIdx++;
				return { json: async () => resp };
			}
			return { json: async () => buildGateBody(JSON.stringify({ status: "OK" })) };
		};
		
		try {
			const { createJobsTool } = await import("../dist/agents/jobs.js");
			await createJobsTool(nightDir, { fetch: fakeFetch }).execute({});
			
			const finalState = JSON.parse(readFileSync(join(nightDir, "state.json"), "utf8"));
			assert.equal(finalState.jobs[jobId].status, "merged",
				`expected merged after sha appears, got ${finalState.jobs[jobId].status}`);
		} finally {
			restoreEnv(saved);
		}
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// Test: new commit sha never appears → waits-for-gate
// ---------------------------------------------------------------------------
test("gate: sha never appears → waits-for-gate", async () => {
	const { base, runsDir, targetDir } = tmpEnv();
	const jobId = "gate-never-sha";
	
	try {
		const nightDir = join(runsDir, "checker-gate-never-sha");
		const jobsDir = join(nightDir, "jobs");
		mkdirSync(jobsDir, { recursive: true });
		
		writeFileSync(join(jobsDir, `${jobId}.json`), JSON.stringify({
			id: jobId, kind: "issue-fix", title: "Never sha test", files: ["lib/utils.js"]
		}, null, 2));
		
		writeFileSync(join(nightDir, "state.json"), JSON.stringify({
			step: "lead", target: targetDir,
			jobs: { [jobId]: { id: jobId, kind: "issue-fix", title: "Never sha test", riskScore: 30,
				files: ["lib/utils.js"], status: "in-progress", lastStep: "test", attempts: 1 } }
		}));
		
		const fakeTirionMjs = writeFakeTirion(base, jobId);
		const fakeTirionSh = makeShellWrapper(base, fakeTirionMjs, "fake-tirion.sh");
		const fakeGhMjs = writeFakeGh(base, jobId);
		const fakeGhSh = makeShellWrapper(base, fakeGhMjs, "fake-gh.sh");
		const fakeNpmMjs = join(base, `fake-npm-${jobId}.mjs`);
		writeFileSync(fakeNpmMjs, "process.exit(0);");
		const fakeNpmSh = makeShellWrapper(base, fakeNpmMjs, "fake-npm.sh");
		
		const saved: Record<string, string | undefined> = {
			TIRION_BIN: process.env.TIRION_BIN,
			GH_BIN: process.env.GH_BIN,
			NPM_BIN: process.env.NPM_BIN,
			AUTO_MERGE: process.env.AUTO_MERGE,
			NIGHTTRACE_RETRY_WAIT_MS: process.env.NIGHTTRACE_RETRY_WAIT_MS,
			NIGHTTRACE_GATE_MAX_MS: process.env.NIGHTTRACE_GATE_MAX_MS,
			NIGHTTRACE_GATE_POLL_MS: process.env.NIGHTTRACE_GATE_POLL_MS,
		};
		process.env.TIRION_BIN = fakeTirionSh;
		process.env.GH_BIN = fakeGhSh;
		process.env.NPM_BIN = fakeNpmSh;
		process.env.NIGHTTRACE_RETRY_WAIT_MS = "10";
		process.env.NIGHTTRACE_GATE_MAX_MS = "300";
		process.env.NIGHTTRACE_GATE_POLL_MS = "20";
		
		runSync(targetDir, "git", ["checkout", "-B", `nighttrace/${jobId}`]);
		writeFileSync(join(targetDir, "lib/utils.js"), "export const ok = true; // modified\n");
		runSync(targetDir, "git", ["add", "-A"]);
		runSync(targetDir, "git", ["commit", "-m", "fix"]);
		
		const oldSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		const fakeFetch = async (url: string | URL) => {
			const u = String(url);
			if (u.includes("/api/issues/")) return { json: async () => ({ issues: [] }) };
			if (u.includes("/api/project_pull_requests/list"))
				return { json: async () => ({ pullRequests: [{ key: "42", commit: { sha: oldSha } }] }) };
			return { json: async () => buildGateBody(JSON.stringify({ status: "OK" })) };
		};
		
		try {
			const { createJobsTool } = await import("../dist/agents/jobs.js");
			await createJobsTool(nightDir, { fetch: fakeFetch }).execute({});
			
			const finalState = JSON.parse(readFileSync(join(nightDir, "state.json"), "utf8"));
			assert.equal(finalState.jobs[jobId].status, "waits-for-gate",
				`expected waits-for-gate when sha never appears, got ${finalState.jobs[jobId].status}`);
		} finally {
			restoreEnv(saved);
		}
	} finally {
		cleanup(base);
	}
});

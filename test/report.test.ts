/**
 * Report agent tests — morning report content from seeded job state.
 *
 * No network, no real gh or Tirion. Exercises:
 *   - Report header line counts: merged, waits, gave up
 *   - "What went wrong" lists gave-up reasons and never-analysed PRs
 *   - Both Markdown and HTML contain the counts
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Isolate from real runs/night-shift.log
const __reportRunsDir = join(tmpdir(), `nightcrew-report-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
mkdirSync(__reportRunsDir, { recursive: true });
process.env.NIGHTTRACE_RUNS_DIR = __reportRunsDir;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpNight(): { base: string; night: string } {
	const ts = Date.now();
	const base = join(tmpdir(), `nightcrew-report-${ts}`);
	const night = join(base, "test-night");
	mkdirSync(night, { recursive: true });
	mkdirSync(join(night, "jobs"), { recursive: true });
	return { base, night };
}

function cleanup(base: string) {
	try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// 5. Report counts tests
// ---------------------------------------------------------------------------

test("report: header says '1 merged, 2 wait for you, 1 gave up'", async () => {
	const { base, night } = tmpNight();

	// Seed job cards
	writeFileSync(
		join(night, "jobs", "pkg-mock-a.json"),
		JSON.stringify({
			id: "pkg-mock-a", kind: "package-update",
			title: "Update mock-a", status: "merged",
			prNumber: 1, riskScore: 10
		}, null, 2)
	);

	writeFileSync(
		join(night, "jobs", "sonar-AXX001.json"),
		JSON.stringify({
			id: "sonar-AXX001", kind: "issue-fix",
			title: "Fix AXX001", status: "waits-for-gate",
			prNumber: 2, riskScore: 30
		}, null, 2)
	);

	// This waits-for-gate job has the "SonarQube never analysed" reason
	writeFileSync(
		join(night, "jobs", "sonar-AXX002.json"),
		JSON.stringify({
			id: "sonar-AXX002", kind: "issue-fix",
			title: "Fix AXX002", status: "waits-for-gate",
			gaveUpReason: "SonarQube never analysed this PR",
			prNumber: 3, riskScore: 25
		}, null, 2)
	);

	writeFileSync(
		join(night, "jobs", "flaky-test-suite.json"),
		JSON.stringify({
			id: "flaky-test-suite", kind: "flaky-test",
			title: "Fix flaky test", status: "gave-up",
			gaveUpReason: "Tirion failed 3 times",
			riskScore: 5
		}, null, 2)
	);

	// Write an empty log so readLog doesn't fail
	writeFileSync(join(night, "..", "night-shift.log"), "");

	try {
		const { createReportTool } = await import("../dist/agents/report.js");
		const tool = createReportTool(night);

		await tool.execute({
			target: ".",
			roundsCompleted: 1,
			hoursWorked: "1.5"
		});

		// Read the Markdown report
		const md = readFileSync(join(night, "morning-report.md"), "utf8");
		assert.ok(
			md.includes("1 merged, 2 wait for you, 1 gave up"),
			`expected count line in MD. Got:\n${md.slice(0, 300)}`
		);

		// Read the HTML report
		const html = readFileSync(join(night, "morning-report.html"), "utf8");
		assert.ok(
			html.includes("1 merged, 2 wait for you, 1 gave up"),
			`expected count line in HTML. Got:\n${html.slice(0, 300)}`
		);
	} finally {
		cleanup(base);
	}
});

test("report: 'What went wrong' lists gave-up reason", async () => {
	const { base, night } = tmpNight();

	writeFileSync(
		join(night, "jobs", "flaky-test-x.json"),
		JSON.stringify({
			id: "flaky-test-x", kind: "flaky-test",
			title: "Flaky test X", status: "gave-up",
			gaveUpReason: "Tirion provider lost connection 3 times"
		}, null, 2)
	);

	writeFileSync(join(night, "..", "night-shift.log"), "");

	try {
		const { createReportTool } = await import("../dist/agents/report.js");
		const tool = createReportTool(night);

		await tool.execute({
			target: ".",
			roundsCompleted: 1,
			hoursWorked: "0.5"
		});

		const md = readFileSync(join(night, "morning-report.md"), "utf8");
		assert.ok(
			md.includes("What went wrong"),
			"should have 'What went wrong' section"
		);
		assert.ok(
			md.includes("gave-up") || md.includes("Tirion provider"),
			`should list gave-up reason. Got:\n${md}`
		);
	} finally {
		cleanup(base);
	}
});

test("report: 'What went wrong' lists never-analysed pull requests", async () => {
	const { base, night } = tmpNight();

	writeFileSync(
		join(night, "jobs", "sonar-AXX003.json"),
		JSON.stringify({
			id: "sonar-AXX003", kind: "issue-fix",
			title: "Fix AXX003", status: "waits-for-gate",
			gaveUpReason: "SonarQube never analysed this PR",
			prNumber: 5
		}, null, 2)
	);

	writeFileSync(join(night, "..", "night-shift.log"), "");

	try {
		const { createReportTool } = await import("../dist/agents/report.js");
		const tool = createReportTool(night);

		await tool.execute({
			target: ".",
			roundsCompleted: 1,
			hoursWorked: "0.5"
		});

		const md = readFileSync(join(night, "morning-report.md"), "utf8");
		assert.ok(
			md.includes("SonarQube never analysed") || md.includes("PR #5"),
			`should list never-analysed PR. Got:\n${md}`
		);
	} finally {
		cleanup(base);
	}
});

test("report: both Markdown and HTML contain report content", async () => {
	const { base, night } = tmpNight();

	writeFileSync(
		join(night, "jobs", "pkg-mock-b.json"),
		JSON.stringify({
			id: "pkg-mock-b", kind: "package-update",
			title: "Update mock-b", status: "merged",
			prNumber: 10, riskScore: 15
		}, null, 2)
	);

	writeFileSync(join(night, "..", "night-shift.log"), "");

	try {
		const { createReportTool } = await import("../dist/agents/report.js");
		const tool = createReportTool(night);

		await tool.execute({
			target: ".",
			roundsCompleted: 2,
			hoursWorked: "3.0"
		});

		const md = readFileSync(join(night, "morning-report.md"), "utf8");
		const html = readFileSync(join(night, "morning-report.html"), "utf8");

		// Both should mention the merged job
		assert.ok(md.includes("pkg-mock-b") || md.includes("PR #10"), "MD should contain job info");
		assert.ok(html.includes("pkg-mock-b") || html.includes("PR #10"), "HTML should contain job info");

		// HTML should be valid
		assert.ok(html.includes("<!DOCTYPE html"), "HTML should start with DOCTYPE");
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// 6. isForkRemote tests
// ---------------------------------------------------------------------------

test("isForkRemote: accepts vitatAkhil/node-schedule URLs", async () => {
	const { isForkRemote } = await import("../dist/tools.js");

	assert.ok(
		isForkRemote("https://github.com/vitatAkhil/node-schedule.git"),
		"should accept HTTPS fork URL with .git"
	);
	assert.ok(
		isForkRemote("git@github.com:vitatAkhil/node-schedule.git"),
		"should accept SSH fork URL with .git"
	);
	assert.ok(
		isForkRemote("https://github.com/vitatAkhil/node-schedule"),
		"should accept HTTPS fork URL without .git"
	);
	assert.ok(
		isForkRemote("git@github.com:vitatAkhil/node-schedule"),
		"should accept SSH fork URL without .git"
	);
});

test("isForkRemote: refuses vitatAkhil/nighttrace (wrong repo)", async () => {
	const { isForkRemote } = await import("../dist/tools.js");

	assert.equal(
		isForkRemote("https://github.com/vitatAkhil/nighttrace.git"),
		false,
		"should refuse vitatAkhil/nighttrace"
	);
});

test("isForkRemote: refuses node-schedule/node-schedule (upstream)", async () => {
	const { isForkRemote } = await import("../dist/tools.js");

	assert.equal(
		isForkRemote("https://github.com/node-schedule/node-schedule.git"),
		false,
		"should refuse upstream repo"
	);
});

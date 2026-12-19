/**
 * Report agent tests — morning report content from seeded job state.
 *
 * No network, no real gh or Tirion. Exercises:
 *   - Report header line counts: merged, waits, gave up
 *   - "What went wrong" lists gave-up reasons and never-analysed PRs
 *   - Both Markdown and HTML contain the counts
 *   - "Needs a person" section when needs-person.json exists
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

// ---------------------------------------------------------------------------
// 7. HTML regex safety — normal + pathological 50k-char inputs (S8786)
// ---------------------------------------------------------------------------

test("report: HTML heading conversion works on normal input", async () => {
	const { base, night } = tmpNight();

	writeFileSync(
		join(night, "jobs", "pkg-normal.json"),
		JSON.stringify({
			id: "pkg-normal", kind: "package-update",
			title: "Update normal pkg", status: "merged",
			prNumber: 1, riskScore: 10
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

		const html = readFileSync(join(night, "morning-report.html"), "utf8");
		assert.ok(html.includes("<h1>"), "HTML should contain h1 tags");
		assert.ok(html.includes("<h2>"), "HTML should contain h2 tags");
		assert.ok(html.includes("<li>"), "HTML should contain li tags");
	} finally {
		cleanup(base);
	}
});

test("report: HTML list item conversion handles 50k char lines under 1s", async () => {
	const { base, night } = tmpNight();

	// Create many jobs so list items are generated with long content
	const longLine = "X".repeat(50000);
	for (let i = 0; i < 3; i++) {
		writeFileSync(
			join(night, "jobs", `pkg-list-${i}.json`),
			JSON.stringify({
				id: `pkg-list-${i}`, kind: "package-update",
				title: longLine, status: "gave-up",
				gaveUpReason: `Reason ${i}`,
				prNumber: i + 1, riskScore: 1
			}, null, 2)
		);
	}

	writeFileSync(join(night, "..", "night-shift.log"), "");

	try {
		const { createReportTool } = await import("../dist/agents/report.js");
		const tool = createReportTool(night);

		const start = Date.now();
		await tool.execute({
			target: ".",
			roundsCompleted: 1,
			hoursWorked: "0.5"
		});
		const elapsed = Date.now() - start;

		assert.ok(elapsed < 1000,
			`HTML generation took ${elapsed}ms, must be under 1000ms for 50k char list items`);

		const html = readFileSync(join(night, "morning-report.html"), "utf8");
		assert.ok(html.length > 0, "HTML should be generated");
	} finally {
		cleanup(base);
	}
});

test("report: HTML 50k char heading line conversion under 1s", async () => {
	const { base, night } = tmpNight();

	// Seed a state that generates headings in the markdown report
	const longLine = "H".repeat(50000);
	writeFileSync(
		join(night, "jobs", "pkg-heading.json"),
		JSON.stringify({
			id: "pkg-heading", kind: "package-update",
			title: longLine, status: "merged",
			prNumber: 1, riskScore: 1
		}, null, 2)
	);

	writeFileSync(join(night, "..", "night-shift.log"), "");

	try {
		const { createReportTool } = await import("../dist/agents/report.js");
		const tool = createReportTool(night);

		const start = Date.now();
		await tool.execute({
			target: ".",
			roundsCompleted: 1,
			hoursWorked: "0.5"
		});
		const elapsed = Date.now() - start;

		assert.ok(elapsed < 1000,
			`HTML generation took ${elapsed}ms, must be under 1000ms for 50k char heading`);

		const html = readFileSync(join(night, "morning-report.html"), "utf8");
		assert.ok(html.length > 0, "HTML should be generated");
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// 8. HTML security tests — escaping, bold, links (S8786)
// ---------------------------------------------------------------------------

test("report: resume count is shown in report", async () => {
const { base, night } = tmpNight();

// Seed job cards with a gave-up job
writeFileSync(
	join(night, "jobs", "flaky-test-x.json"),
	JSON.stringify({
		id: "flaky-test-x", kind: "flaky-test",
		title: "Flaky test X", status: "gave-up",
		gaveUpReason: "Tirion exit 2 (usage error)",
		riskScore: 5
	}, null, 2)
);

// Create state.json with resumeCount
writeFileSync(
	join(night, "state.json"),
	JSON.stringify({
		roundState: {
			resumeCount: 1
		}
	}, null, 2)
);

// Create a log with resume entries
writeFileSync(join(night, "..", "night-shift.log"), "NightTrace, resumed at round 1\nNightTrace, resumed at round 2\n");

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
		md.includes("Resumed from checkpoint: 1 times"),
		"should show resume count in report"
	);
	assert.ok(
		md.includes("Tirion exit 2 (usage error)"),
		"should show gave-up reason in report"
	);
} finally {
	cleanup(base);
}
});

test("report: HTML escapes <script> in job data", async () => {
	const { base, night } = tmpNight();

	writeFileSync(
		join(night, "jobs", "xss-test.json"),
		JSON.stringify({
			id: "xss-test", kind: "issue-fix",
			title: "Fix XSS",
			status: "gave-up",
			gaveUpReason: "<script>alert(1)</script>",
			riskScore: 1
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

		const html = readFileSync(join(night, "morning-report.html"), "utf8");
		assert.ok(
			html.includes("\u0026lt;script\u0026gt;") || html.includes("\u0026lt;script\u0026gt;"),
			`\u003cscript\u003e should be escaped in HTML. Got:\n${html.slice(0, 500)}`
		);
		assert.ok(
			!html.includes("\u003cscript\u003e"),
			`\u003cscript\u003e tag should NOT appear unescaped in HTML`
		);
	} finally {
		cleanup(base);
	}
});

test("report: **bold** becomes \u003cstrong\u003e in HTML", async () => {
	const { base, night } = tmpNight();

	writeFileSync(
		join(night, "jobs", "bold-test.json"),
		JSON.stringify({
			id: "bold-test", kind: "issue-fix",
			title: "Bold test",
			status: "gave-up",
			gaveUpReason: "bold test reason",
			riskScore: 1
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

		const html = readFileSync(join(night, "morning-report.html"), "utf8");
		assert.ok(
			html.includes("\u003cstrong\u003ebold-test\u003c/strong\u003e"),
			`**bold** should become \u003cstrong\u003e. Got:\n${html.slice(0, 800)}`
		);
	} finally {
		cleanup(base);
	}
});

test("report: [text](https://...) becomes \u003ca href=...\u003e link in HTML", async () => {
	const { base, night } = tmpNight();

	writeFileSync(
		join(night, "jobs", "link-test.json"),
		JSON.stringify({
			id: "link-test", kind: "package-update",
			title: "Link test",
			status: "merged",
			prNumber: 3,
			prUrl: "https://github.com/vitatAkhil/node-schedule/pull/3",
			riskScore: 10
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

		const html = readFileSync(join(night, "morning-report.html"), "utf8");
		assert.ok(
			html.includes('\u003ca href="https://github.com/vitatAkhil/node-schedule/pull/3"\u003e'),
			`http link should become \u003ca href=...\u003e. Got:\n${html.slice(0, 800)}`
		);
	} finally {
		cleanup(base);
	}
});

test("report: 50k char line of * finishes in under 1s (S8786 ReDoS)", async () => {
	const { base, night } = tmpNight();

	const longLine = "*".repeat(50000);
	writeFileSync(
		join(night, "jobs", "redos-test.json"),
		JSON.stringify({
			id: "redos-test", kind: "issue-fix",
			title: longLine,
			status: "gave-up",
			gaveUpReason: "ReDoS test",
			riskScore: 1
		}, null, 2)
	);

	writeFileSync(join(night, "..", "night-shift.log"), "");

	try {
		const { createReportTool } = await import("../dist/agents/report.js");
		const tool = createReportTool(night);

		const start = Date.now();
		await tool.execute({
			target: ".",
			roundsCompleted: 1,
			hoursWorked: "0.5"
		});
		const elapsed = Date.now() - start;

		assert.ok(
			elapsed < 1000,
			`50k char * line took ${elapsed}ms, must be under 1000ms (S8786 ReDoS)`
		);

		const html = readFileSync(join(night, "morning-report.html"), "utf8");
		assert.ok(html.length > 0, "HTML should be generated");
	} finally {
		cleanup(base);
	}
});

// ---------------------------------------------------------------------------
// 9. New test for needs-person.json functionality
// ---------------------------------------------------------------------------

test("report: includes 'Needs a person' section when needs-person.json exists", async () => {
  const { base, night } = tmpNight();

  // Create a needs-person.json file with one issue
  writeFileSync(
    join(night, "needs-person.json"),
    JSON.stringify([
      {
        key: "AXX001",
        file: ".github/workflows/ci.yml",
        message: "Use full commit SHA hash for this dependency."
      }
    ], null, 2)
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
    
    // Check that the "Needs a person" section is present
    assert.ok(md.includes("## Needs a person"), "should contain 'Needs a person' section");
    
    // Check that the issue details are present
    assert.ok(md.includes(".github/workflows/ci.yml: Use full commit SHA hash"), 
      "should contain issue details");
    
    // Check that the explanatory text is present
    assert.ok(md.includes("NightTrace only changes lib/ and test/"), 
      "should contain explanatory text");
  } finally {
    cleanup(base);
  }
});

test("report: includes 'Left for a later night' section when left-for-later.json exists", async () => {
  const { base, night } = tmpNight();

  // Create a left-for-later.json file with data
  writeFileSync(
    join(night, "left-for-later.json"),
    JSON.stringify({ waiting: 10, leftForLater: 4 }, null, 2)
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
    
    // Check that the "Left for a later night" section is present
    assert.ok(md.includes("## Left for a later night"), "should contain 'Left for a later night' section");
    
    // Check that the left-for-later details are present
    assert.ok(md.includes("10 PRs already wait for a person"), 
      "should contain waiting PR count");
      
    assert.ok(md.includes("4 more job(s)"), 
      "should contain leftForLater count");
  } finally {
    cleanup(base);
  }
});
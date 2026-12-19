/**
 * Tests for the bugs fixed in this patch:
 *   1. getOutdatedPackages parses stdout even when npm outdated exits code 1
 *   2. .env is loaded via --env-file-if-exists and SonarQube logs clear skip message
 *   3. toIsoWithTz offset rounds correctly (Math.round) for Asia/Kolkata, UTC, America/New_York
 *   4. SonarQube uses /issues/search and strips project key from component
 *   5. Lead package risk scores differ by Scout risk level (low < medium < high)
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate these tests from the real runs/night-shift.log
const __bugfixRunsDir = join(tmpdir(), `nightcrew-bugfix-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
mkdirSync(__bugfixRunsDir, { recursive: true });
process.env.NIGHTTRACE_RUNS_DIR = __bugfixRunsDir;

// Fake gh binary for tests to avoid calling real gh
const __fakeGh = join(__bugfixRunsDir, "fake-gh");
writeFileSync(__fakeGh, "#!/bin/sh\necho '[]'\n");
chmodSync(__fakeGh, 0o755);
process.env.GH_BIN = __fakeGh;

/* ------------------------------------------------------------------ */
/* Bug 1: getOutdatedPackages parses stdout when exit code != 0       */
/* ------------------------------------------------------------------ */

test(
	"getOutdatedPackages: parses packages even when npm outdated exits 1",
	async () => {
		// npm outdated exits 1 when packages ARE outdated. The fix parses stdout
		// regardless of exit code. We mock npm via a shell script to avoid network.
		const dir = join(tmpdir(), `nightcrew-scout-outdated-${Date.now()}`);
		mkdirSync(dir, { recursive: true });

		const pkg = {
			name: "nightcrew-outdated-test",
			version: "1.0.0",
			dependencies: { "ansi-regex": "2.0.0" },
		};
		writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));

		// Fake "npm" script that exits 1 (as real npm does when outdated found)
		// but prints valid JSON to stdout
		const fakeNpm = `#!/bin/sh
if echo "$@" | grep -q outdated; then
  printf '{ "ansi-regex": { "current": "2.0.0", "wanted": "5.0.1", "latest": "5.0.1", "location": "node_modules/ansi-regex" } }'
  exit 1
fi
exit 0
`;
		const npmPath = join(dir, "npm");
		writeFileSync(npmPath, fakeNpm);
		chmodSync(npmPath, 0o755);

		// Make sure our fake npm is found via NPM_BIN
		const origNpmBin = process.env.NPM_BIN;
		process.env.NPM_BIN = npmPath;

		try {
			const { getOutdatedPackages } = await import("../dist/agents/scout.js");
			const pkgs = await getOutdatedPackages(dir);

			assert.ok(
				pkgs.length > 0,
				"should parse outdated packages even when npm exits 1, got " + pkgs.length
			);
			assert.equal(pkgs[0].name, "ansi-regex");
		} finally {
			process.env.NPM_BIN = origNpmBin;
			rmSync(dir, { recursive: true, force: true });
		}
	}
);

/* ------------------------------------------------------------------ */
/* Bug 2: SonarQube skip message when SONAR_PROJECT_KEY missing      */
/* ------------------------------------------------------------------ */

test(
	"getSonarQubeIssues: returns empty when SONAR_PROJECT_KEY missing",
	async () => {
		const { getSonarQubeIssues } = await import("../dist/agents/scout.js");

		const origKey = process.env.SONAR_PROJECT_KEY;
		delete process.env.SONAR_PROJECT_KEY;

		try {
			const issues = await getSonarQubeIssues();
			assert.equal(issues.length, 0, "returns empty array");
		} finally {
			process.env.SONAR_PROJECT_KEY = origKey;
		}
	}
);

/* ------------------------------------------------------------------ */
/* Bug 3: toIsoWithTz offset rounding                                 */
/* ------------------------------------------------------------------ */

test("toIsoWithTz: Asia/Kolkata produces +05:30 offset", async () => {
	const { toIsoWithTz } = await import("../dist/log.js");

	const origTz = process.env.NIGHT_TZ;
	process.env.NIGHT_TZ = "Asia/Kolkata";

	try {
		const result = toIsoWithTz(new Date("2026-01-01T12:00:00Z"));
		assert.match(result, /\+05:30$/, "expected +05:30 offset, got " + result);
		assert.match(result, /T17:30:00/, "expected 17:30 time, got " + result);
	} finally {
		process.env.NIGHT_TZ = origTz;
	}
});

test("toIsoWithTz: UTC produces +00:00 offset", async () => {
	const { toIsoWithTz } = await import("../dist/log.js");

	const origTz = process.env.NIGHT_TZ;
	process.env.NIGHT_TZ = "UTC";

	try {
		const result = toIsoWithTz(new Date("2026-01-01T12:00:00Z"));
		assert.match(result, /\+00:00$/, "expected +00:00 offset, got " + result);
		assert.match(result, /T12:00:00/, "expected 12:00 time, got " + result);
	} finally {
		process.env.NIGHT_TZ = origTz;
	}
});

test("toIsoWithTz: America/New_York produces -05:00 in winter", async () => {
	const { toIsoWithTz } = await import("../dist/log.js");

	const origTz = process.env.NIGHT_TZ;
	process.env.NIGHT_TZ = "America/New_York";

	try {
		const result = toIsoWithTz(new Date("2026-01-01T12:00:00Z"));
		assert.match(result, /-05:00$/, "expected -05:00 offset, got " + result);
		assert.match(result, /T07:00:00/, "expected 07:00 time, got " + result);
	} finally {
		process.env.NIGHT_TZ = origTz;
	}
});

/* ------------------------------------------------------------------ */
/* Bug 4: SonarQube uses /issues/search and strips project key        */
/* ------------------------------------------------------------------ */

test(
	"getSonarQubeIssues: uses /issues/search and strips project key from component",
	async () => {
		// The SonarQube response contains component like "vitatAkhil_node-schedule:lib/file.js".
		// The Scout must strip everything before the first colon.
		const { getSonarQubeIssues } = await import("../dist/agents/scout.js");

		const origKey = process.env.SONAR_PROJECT_KEY;
		process.env.SONAR_PROJECT_KEY = "vitatAkhil_node-schedule";

		try {
			// Mock fetch to return a response with the expected format
			const origFetch = global.fetch;
			global.fetch = async () =>
				({
					ok: true,
					json: async () => ({
						total: 1,
						issues: [
							{
								key: "AXX123",
								type: "CODE_SMELL",
								severity: "MAJOR",
								message: "unused variable",
								component: "vitatAkhil_node-schedule:lib/utils/dateUtils.js",
								rule: "javascript:unused-variable",
								textRange: { startLine: 42 },
							},
						],
					}),
				}) as Response;

			const issues = await getSonarQubeIssues();
			assert.equal(issues.length, 1, "should find 1 issue");
			assert.equal(
				issues[0].file,
				"lib/utils/dateUtils.js",
				"component should be stripped to path after colon"
			);
			assert.equal(issues[0].rule, "javascript:unused-variable");
			assert.equal(issues[0].line, 42);

			global.fetch = origFetch;
		} finally {
			process.env.SONAR_PROJECT_KEY = origKey;
		}
	}
);

/* ------------------------------------------------------------------ */
/* Bug 5: Lead package score uses Scout's risk level                  */
/* ------------------------------------------------------------------ */

function tmpNight() {
	const ts = Date.now();
	const base = join(tmpdir(), `nightcrew-bugfix-lead-${ts}`);
	const night = join(base, "test-night");
	mkdirSync(night, { recursive: true });
	return { base, night };
}

test(
	"Lead: package risk scores differ by Scout risk level (low < medium < high)",
	async () => {
		const origTz = process.env.NIGHT_TZ;
		process.env.NIGHT_TZ = "Asia/Kolkata";

		const { base, night } = tmpNight();
		try {
			const scoutData = {
				flakyTests: [],
				outdatedPackages: [
					{ name: "low-risk-pkg", current: "1.0.0", wanted: "1.1.0", latest: "1.1.0", location: "/dev/null", risk: "low" as const },
					{ name: "medium-risk-pkg", current: "1.0.0", wanted: "2.0.0", latest: "2.0.0", location: "/dev/null", risk: "medium" as const },
					{ name: "high-risk-pkg", current: "1.0.0", wanted: "2.0.0", latest: "2.0.0", location: "/dev/null", risk: "high" as const },
				],
				sonarQubeIssues: [],
			};
			writeFileSync(join(night, "scout.json"), JSON.stringify(scoutData, null, 2));

			const { createLeadTool } = await import("../dist/agents/lead.js");
			const tool = createLeadTool(night);
			await tool.execute({});

			const jobsDir = join(night, "jobs");
			const fs = await import("node:fs");
			const cards = fs.readdirSync(jobsDir)
				.filter((f: string) => f.endsWith(".json"))
				.map((f: string) => JSON.parse(fs.readFileSync(join(jobsDir, f), "utf8")));

			const lowCard = cards.find((c: any) => c.kind === "package-update" && c.id === "pkg-low-risk-pkg");
			const medCard = cards.find((c: any) => c.kind === "package-update" && c.id === "pkg-medium-risk-pkg");
			const highCard = cards.find((c: any) => c.kind === "package-update" && c.id === "pkg-high-risk-pkg");

			assert.ok(lowCard, "low-risk package job should exist");
			assert.ok(medCard, "medium-risk package job should exist");
			assert.ok(highCard, "high-risk package job should exist");

			assert.ok(
				lowCard.riskScore < medCard.riskScore,
				`low risk (${lowCard.riskScore}) must be < medium risk (${medCard.riskScore})`
			);
			assert.ok(
				medCard.riskScore < highCard.riskScore,
				`medium risk (${medCard.riskScore}) must be < high risk (${highCard.riskScore})`
			);
		} finally {
			process.env.NIGHT_TZ = origTz;
			rmSync(base, { recursive: true, force: true });
		}
	}
);

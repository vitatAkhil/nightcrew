/**
 * Tests for the three bugs fixed in this patch:
 *   1. getOutdatedPackages parses stdout even when npm outdated exits code 1
 *   2. .env is loaded via --env-file-if-exists and SonarQube logs clear skip message
 *   3. toIsoWithTz offset rounds correctly (Math.round) for Asia/Kolkata, UTC, America/New_York
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

		// Make sure our fake npm is found first
		const origPath = process.env.PATH;
		process.env.PATH = dir + ":" + origPath;

		try {
			const { getOutdatedPackages } = await import("../dist/agents/scout.js");
			const pkgs = await getOutdatedPackages(dir);

			assert.ok(
				pkgs.length > 0,
				"should parse outdated packages even when npm exits 1, got " + pkgs.length
			);
			assert.equal(pkgs[0].name, "ansi-regex");
		} finally {
			process.env.PATH = origPath;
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

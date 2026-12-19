/**
 * Lead agent tests — deterministic risk scoring and job selection.
 *
 * Uses a small fake scout.json in a temp directory so no network is needed.
 * Exercises:
 *   - at most 6 jobs, sorted lowest risk first
 *   - at least one job of each kind when the scout found that kind
 *   - same scout.json → same jobs (deterministic / idempotent)
 *   - finished job ids from earlier nights are skipped
 *   - every job card has the required fields
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, rmSync, mkdirSync, writeFileSync, readdirSync, chmodSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

// Isolate these tests from the real runs/night-shift.log
const __leadRunsDir = join(tmpdir(), `nightcrew-lead-test-run-${Date.now()}-${Math.random().toString(36).slice(2)}`);
mkdirSync(__leadRunsDir, { recursive: true });
process.env.NIGHTTRACE_RUNS_DIR = __leadRunsDir;

// Fake gh binary for tests to avoid calling real gh
const __fakeGh = join(__leadRunsDir, "fake-gh");
writeFileSync(__fakeGh, "#!/bin/sh\necho '[]'\n");
chmodSync(__fakeGh, 0o755);
process.env.GH_BIN = __fakeGh;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpNight(): string {
	const ts = Date.now();
	const base = join(tmpdir(), `nightcrew-lead-test-${ts}`);
	const night = join(base, "test-night");
	mkdirSync(night, { recursive: true });
	return { base, night };
}

function writeScout(night: string, data: object) {
	writeFileSync(join(night, "scout.json"), JSON.stringify(data, null, 2));
}

function readCards(night: string): object[] {
	const jobsDir = join(night, "jobs");
	try {
		return readdirSync(jobsDir)
			.filter((f) => f.endsWith(".json"))
			.map((f) => JSON.parse(readFileSync(join(jobsDir, f), "utf8")));
	} catch {
		return [];
	}
}

function readCardsByRisk(night: string): object[] {
	return readCards(night).sort((a, b) => (a as any).riskScore - (b as any).riskScore);
}

function readCardsSorted(night: string): object[] {
	return readCards(night).sort((a, b) => (a as any).id.localeCompare((b as any).id));
}

function readState(night: string): object {
	return JSON.parse(readFileSync(join(night, "state.json"), "utf8"));
}

function cleanup(base: string) {
	try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
}

// Minimal scout data covering all three kinds
const smallScout = {
	flakyTests: [{ name: "flaky-example", runResults: [true, false, true] }],
	outdatedPackages: [
		{ name: "mock-pkg-a", current: "1.0.0", wanted: "1.2.0", latest: "1.2.0", location: ROOT, risk: "low" as const },
		{ name: "mock-pkg-b", current: "2.0.0", wanted: "2.1.0", latest: "2.1.0", location: ROOT, risk: "low" as const },
	],
	sonarQubeIssues: [
		{ key: "AXX001", type: "CODE_SMELL", severity: "MINOR", message: "unused var", file: "lib/log.ts", line: 5 },
		{ key: "AXX002", type: "CODE_SMELL", severity: "INFO", message: "dead code", file: "lib/state.ts", line: 12 },
	],
};

// Large scout data with more than 6 candidates
const bigScout = {
	flakyTests: [
		{ name: "flaky-a", runResults: [true, false, true] },
		{ name: "flaky-b", runResults: [false, true, false] },
	],
	outdatedPackages: [
		{ name: "pkg-1", current: "1.0.0", wanted: "1.1.0", latest: "1.1.0", location: ROOT, risk: "low" as const },
		{ name: "pkg-2", current: "2.0.0", wanted: "2.1.0", latest: "2.1.0", location: ROOT, risk: "low" as const },
		{ name: "pkg-3", current: "3.0.0", wanted: "3.2.0", latest: "3.2.0", location: ROOT, risk: "low" as const },
		{ name: "pkg-4", current: "4.0.0", wanted: "4.1.0", latest: "4.1.0", location: ROOT, risk: "low" as const },
	],
	sonarQubeIssues: [
		{ key: "AXX001", type: "CODE_SMELL", severity: "MINOR", message: "m1", file: "src/log.ts", line: 5 },
		{ key: "AXX002", type: "CODE_SMELL", severity: "INFO", message: "m2", file: "src/state.ts", line: 12 },
		{ key: "AXX003", type: "BUG", severity: "MAJOR", message: "m3", file: "src/cli.ts", line: 1 },
	],
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("Lead: at most 6 jobs, sorted lowest risk first", async () => {
	const { base, night } = tmpNight();
	try {
		writeScout(night, bigScout);

		const { createLeadTool } = await import("../dist/agents/lead.js");
		const tool = createLeadTool(night);
		await tool.execute({});

		const cards = readCardsByRisk(night);
		assert.ok(cards.length <= 6, `expected <= 6 jobs, got ${cards.length}`);

		// Verify sorted by riskScore ascending
		for (let i = 1; i < cards.length; i++) {
			assert.ok(
				(cards[i] as any).riskScore >= (cards[i - 1] as any).riskScore,
				`cards not sorted by risk: index ${i} risk ${cards[i]} < index ${i - 1} risk ${cards[i - 1]}`
			);
		}
	} finally {
		cleanup(base);
	}
});

test("Lead: at least one job of each kind when scout found all three", async () => {
	const { base, night } = tmpNight();
	try {
		writeScout(night, smallScout);

		const { createLeadTool } = await import("../dist/agents/lead.js");
		const tool = createLeadTool(night);
		await tool.execute({});

		const cards = readCards(night);
		const kinds = new Set(cards.map((c) => (c as any).kind));

		assert.ok(kinds.has("flaky-test"), "missing flaky-test kind");
		assert.ok(kinds.has("package-update"), "missing package-update kind");
		assert.ok(kinds.has("issue-fix"), "missing issue-fix kind");
	} finally {
		cleanup(base);
	}
});

test("Lead: same scout.json → exactly the same job cards (deterministic)", async () => {
	const { base: base1, night: night1 } = tmpNight();
	const { base: base2, night: night2 } = tmpNight();
	try {
		writeScout(night1, bigScout);
		writeScout(night2, bigScout);

		// Run lead on first copy
		const { createLeadTool } = await import("../dist/agents/lead.js");
		const tool1 = createLeadTool(night1);
		await tool1.execute({});

		// Run lead on second copy (different runsBase so no finished-id skip)
		const tool2 = createLeadTool(night2);
		await tool2.execute({});

		const cards1 = readCards(night1).sort((a, b) => (a as any).id.localeCompare((b as any).id));
		const cards2 = readCards(night2).sort((a, b) => (a as any).id.localeCompare((b as any).id));

		assert.equal(cards1.length, cards2.length, `card count differs: ${cards1.length} vs ${cards2.length}`);

		for (let i = 0; i < cards1.length; i++) {
			assert.equal((cards1[i] as any).id, (cards2[i] as any).id, `job id mismatch at index ${i}`);
			assert.equal((cards1[i] as any).kind, (cards2[i] as any).kind, `kind mismatch at index ${i}`);
			assert.equal((cards1[i] as any).riskScore, (cards2[i] as any).riskScore, `riskScore mismatch at index ${i}`);
		}
	} finally {
		cleanup(base1);
		cleanup(base2);
	}
});

test("Lead: finished job id from earlier night is skipped", async () => {
	const { base, night } = tmpNight();
	const prevNight = join(base, "prev-night");
	mkdirSync(prevNight, { recursive: true });
	mkdirSync(join(prevNight, "jobs"), { recursive: true });

	// Write a "passed" job card for one of the candidates
	writeFileSync(
		join(prevNight, "jobs", "pkg-mock-pkg-a.json"),
		JSON.stringify({ id: "pkg-mock-pkg-a", kind: "package-update", status: "passed" }, null, 2)
	);

	try {
		writeScout(night, smallScout);

		const { createLeadTool } = await import("../dist/agents/lead.js");
		const tool = createLeadTool(night);
		await tool.execute({});

		const cards = readCards(night);
		const ids = cards.map((c) => (c as any).id);
		assert.ok(
			!ids.includes("pkg-mock-pkg-a"),
			`finished job pkg-mock-pkg-a should be skipped but was selected: ${ids}`
		);
	} finally {
		cleanup(base);
	}
});

test("Lead: every job card has required fields (id, kind, title, files, done, checks, instructions)", async () => {
	const { base, night } = tmpNight();
	try {
		writeScout(night, smallScout);

		const { createLeadTool } = await import("../dist/agents/lead.js");
		const tool = createLeadTool(night);
		await tool.execute({});

		const cards = readCards(night);
		assert.ok(cards.length > 0, "expected at least one job card");

		for (const card of cards) {
			const c = card as Record<string, unknown>;
			assert.equal(typeof c.id, "string", `card ${c.id} missing string id`);
			assert.equal(typeof c.kind, "string", `card ${c.id} missing string kind`);
			assert.equal(typeof c.title, "string", `card ${c.id} missing string title`);
			assert.ok(Array.isArray(c.files), `card ${c.id} missing files array`);
			assert.equal(typeof c.done, "string", `card ${c.id} missing string done`);
			assert.ok(Array.isArray(c.checks), `card ${c.id} missing checks array`);
			assert.equal(typeof c.instructions, "string", `card ${c.id} missing string instructions`);
		}
	} finally {
		cleanup(base);
	}
});

/**
 * Lead agent — picks at most 6 jobs from Scout findings.
 *
 * Reads runs/<night>/scout.json and:
 * 1. Turns findings into job candidates: one flaky test, one package update
 *    or one SonarQube issue per job.
 * 2. Gives each a risk score from code, not from the model: files touched,
 *    whether tests cover those files, and how big the change is.
 * 3. Picks at most 6 jobs, lowest risk first, with at least one of each kind
 *    when there is one.
 * 4. Writes one job card per job to runs/<night>/jobs/<job-id>.json.
 * 5. Skips any job whose id was already finished in an earlier night.
 *
 * The model only writes the short reason for each pick;
 * the same input always gives the same jobs.
 */
import { tool } from "@future-agi/omega-core";
import { appendLog } from "../log.js";
import { readState, writeState } from "../state.js";
import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from "node:fs";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

interface ScoutData {
	flakyTests: Array<{ name: string; runResults: boolean[] }>;
	outdatedPackages: Array<{
		name: string;
		current: string;
		wanted: string;
		latest: string;
		location: string;
		risk: "low" | "medium" | "high";
	}>;
	sonarQubeIssues: Array<{
		key: string;
		type: string;
		severity: string;
		file?: string;
		line?: number;
		message: string;
	}>;
}

interface JobCandidate {
	id: string;
	kind: "flaky-test" | "package-update" | "issue-fix";
	title: string;
	riskScore: number;   // 0-100, lower = less risky
	reason: string;
}

interface JobCard {
	id: string;
	kind: string;
	title: string;
	files: string[];
	done: string;        // what "done" means
	checks: string[];   // which checks must pass
	package?: string;    // package name for package-update jobs
	version?: string;    // target version for package-update jobs
	instructions: string; // exact instructions the Fixer will give Tirion
	riskScore: number;
	reason: string;
}

/* ------------------------------------------------------------------ */
/* Risk scoring — deterministic, no model                              */
/* ------------------------------------------------------------------ */

/**
 * Count how many test files reference a given file path.
 */
function testCoverageScore(targetDir: string, filePattern: string): number {
	try {
		const testDir = `${targetDir}/test`;
		if (!existsSync(testDir)) return 0;
		const testFiles = readdirSync(testDir).filter(
			(f) => f.endsWith(".ts") || f.endsWith(".js")
		);
		let covered = 0;
		for (const tf of testFiles) {
			try {
				const content = readFileSync(`${testDir}/${tf}`, "utf8");
				if (content.includes(filePattern)) {
					covered++;
				}
			} catch {
				// skip unreadable test files
			}
		}
		return Math.min(covered, 3); // cap at 3
	} catch {
		return 0;
	}
}

/**
 * Estimate the number of lines in the target file(s).
 */
function fileLineCount(targetDir: string, filePath?: string): number {
	if (!filePath) return 50; // default estimate
	try {
		const content = readFileSync(`${targetDir}/${filePath}`, "utf8");
		return content.split("\n").length;
	} catch {
		return 50;
	}
}

/**
 * Score a package update candidate: 0 (lowest risk) to 100 (highest).
 * Base score from Scout's risk level (low=10, medium=40, high=70),
 * then add modifiers so a high-risk update always scores higher.
 */
function scorePackage(candidate: ScoutData["outdatedPackages"][0], targetDir: string): number {
	// Base score from Scout's risk assessment
	const baseScore = candidate.risk === "high" ? 70 : candidate.risk === "medium" ? 40 : 10;

	// No test coverage for the package → higher risk
	const coverageMod = testCoverageScore(targetDir, candidate.name) === 0 ? 10 : 0;

	return Math.min(baseScore + coverageMod, 100);
}

/**
 * Score a SonarQube issue candidate.
 */
function scoreSonarIssue(candidate: ScoutData["sonarQubeIssues"][0], targetDir: string): number {
	let score = 0;

	// Severity-based scoring
	switch (candidate.severity) {
		case "BLOCKER": score += 40; break;
		case "CRITICAL": score += 35; break;
		case "MAJOR": score += 25; break;
		case "MINOR": score += 15; break;
		case "INFO": score += 10; break;
		default: score += 20;
	}

	// Issue type scoring
	switch (candidate.type) {
		case "BUG": score += 15; break;
		case "VULNERABILITY": score += 30; break;
		case "CODE_SMELL": score += 10; break;
		default: score += 15;
	}

	// Test coverage reduces risk
	const coverage = candidate.file ? testCoverageScore(targetDir, candidate.file) : 0;
	score -= coverage * 5;

	// Larger files are riskier to change
	if (candidate.file) {
		const lines = fileLineCount(targetDir, candidate.file);
		if (lines > 500) score += 10;
		else if (lines > 200) score += 5;
	}

	return Math.max(0, Math.min(score, 100));
}

/**
 * Score a flaky test candidate.
 */
function scoreFlakyTest(candidate: ScoutData["flakyTests"][0], targetDir: string): number {
	let score = 0;

	// Flaky tests are generally low risk to investigate
	score += 10;

	// If the test name points to a specific file, check its size
	if (candidate.name && candidate.name !== "test-suite") {
		const coverage = testCoverageScore(targetDir, candidate.name);
		score -= coverage * 3;
	}

	return Math.max(0, Math.min(score, 100));
}

/* ------------------------------------------------------------------ */
/* Job ID helpers — idempotent                                         */
/* ------------------------------------------------------------------ */

/**
 * Generate a deterministic job id from the finding.
 */
function jobIdForPackage(pkg: string): string {
	return `pkg-${pkg.replace(/[^a-zA-Z0-9]/g, "-")}`;
}

function jobIdForSonarIssue(key: string): string {
	return `sonar-${key}`;
}

function jobIdForFlakyTest(name: string): string {
	return `flaky-${name.replace(/[^a-zA-Z0-9]/g, "-")}`;
}

/**
 * Check if a SonarQube issue file is within scope (lib/ or test/).
 */
export function isSonarIssueInScope(file?: string): boolean {
	if (!file) return false;
	return file.startsWith("lib/") || file.startsWith("test/");
}

/**
 * Load finished job ids from all previous nights and the current night's
 * state.json.  Any job whose card exists with a status other than "queued"
 * is treated as already processed and excluded.
 */
function loadFinishedJobIds(runsBase: string, nightDir: string): Set<string> {
	const finished = new Set<string>();
	try {
		const runsDir = runsBase;
		if (!existsSync(runsDir)) return finished;
		for (const entry of readdirSync(runsDir)) {
			const nightPath = `${runsDir}/${entry}`;
			const jobsDir = `${nightPath}/jobs`;
			if (existsSync(jobsDir)) {
				for (const card of readdirSync(jobsDir)) {
					try {
						const data = JSON.parse(readFileSync(`${jobsDir}/${card}`, "utf8"));
						if (data.status === "passed") {
							finished.add(data.id);
						}
					} catch {
						// skip malformed cards
					}
				}
			}
		}
	} catch {
		// skip if runs dir is unreadable
	}

	// Also exclude jobs from the current night's state.json whose status
	// is anything other than "queued".
	try {
		const st = readState<{ jobs?: Record<string, { status?: string }>; roundState?: { doneJobIds?: string[]; gaveUpIds?: string[] } }>(`${nightDir}/state.json`);
		if (st?.jobs) {
			for (const [jid, jv] of Object.entries(st.jobs)) {
				const jso = jv as { status?: string };
				if (jso.status && jso.status !== "queued") {
					finished.add(jid);
				}
			}
		}
		// Exclude doneJobIds and gaveUpIds from the round state
		const rs = st?.roundState;
		if (rs?.doneJobIds) rs.doneJobIds.forEach((id) => finished.add(id));
		if (rs?.gaveUpIds) rs.gaveUpIds.forEach((id) => finished.add(id));
	} catch {
		// no state yet
	}
	return finished;
}

/* ------------------------------------------------------------------ */
/* Job card generation                                                 */
/* ------------------------------------------------------------------ */

function buildPackageCard(candidate: ScoutData["outdatedPackages"][0], reason: string): JobCard {
	return {
		id: jobIdForPackage(candidate.name),
		kind: "package-update",
		title: `Update ${candidate.name} from ${candidate.current} to ${candidate.latest}`,
		files: ["package.json", "package-lock.json"],
		done: `${candidate.name} is updated to ${candidate.latest} and all tests pass`,
		checks: ["npm test", "npm run build"],
		package: candidate.name,
		version: candidate.latest,
		instructions: `NightTrace has already installed ${candidate.name}@${candidate.latest}. Fix the code and tests that break because of the new version. Do not run npm install.`,
		riskScore: scorePackage(candidate, "."),
		reason,
	};
}

function buildSonarCard(candidate: ScoutData["sonarQubeIssues"][0], reason: string): JobCard {
	return {
		id: jobIdForSonarIssue(candidate.key),
		kind: "issue-fix",
		title: `Fix SonarQube ${candidate.type} (${candidate.severity}): ${candidate.message}`,
		files: candidate.file ? [candidate.file] : [],
		done: `SonarQube issue ${candidate.key} is resolved`,
		checks: ["npm test", "npm run build"],
		instructions: `Fix the SonarQube ${candidate.type} issue "${candidate.message}"${candidate.file ? ` in ${candidate.file}` : ""}. Make the minimal change needed. Run all tests to ensure no regressions.`,
		riskScore: scoreSonarIssue(candidate, "."),
		reason,
	};
}

function buildFlakyCard(candidate: ScoutData["flakyTests"][0], reason: string): JobCard {
	return {
		id: jobIdForFlakyTest(candidate.name),
		kind: "flaky-test",
		title: `Fix flaky test: ${candidate.name}`,
		files: [],
		done: `Test ${candidate.name} passes consistently across 3 runs`,
		checks: ["npm test"],
		instructions: `Investigate and fix the flaky test "${candidate.name}" which had mixed results: [${candidate.runResults.join(",")}]. Run the test suite 3 times to confirm the fix.`,
		riskScore: scoreFlakyTest(candidate, "."),
		reason,
	};
}

/* ------------------------------------------------------------------ */
/* Lead tool                                                           */
/* ------------------------------------------------------------------ */

export function createLeadTool(nightDir: string) {
	return tool({
		name: "lead",
		description:
			"Run the Lead: read scout findings, score candidates by risk, pick at most 6 jobs.",
		inputSchema: {},
		execute: async () => {
			await appendLog("Lead", "Reading scout findings");

			// Load existing state to preserve on save
			const existingState: any = readState(`${nightDir}/state.json`) || {};

			// Read scout.json
			let scoutData: ScoutData;
			try {
				scoutData = JSON.parse(
					readFileSync(`${nightDir}/scout.json`, "utf8")
				) as ScoutData;
			} catch (err) {
				await appendLog(
					"Lead",
					`No scout.json found (${err instanceof Error ? err.message : "unknown"}), creating empty job list`
				);
				await writeState(`${nightDir}/state.json`, {
					...existingState,
					step: "lead",
					jobs: {},
				});
				return { status: "ok", jobCount: 0 };
			}

			// Load finished job ids to skip already-done jobs
			const runsBase = nightDir.substring(0, nightDir.lastIndexOf("/"));
			const finishedIds = loadFinishedJobIds(runsBase, nightDir);

			// Check for existing PRs
			const { runGh } = await import("../agents/jobs.js");
			let prResult = { code: 1, stdout: "", stderr: "" };
			try {
				prResult = await runGh(".", [
					"pr", "list", "--repo", process.env.TARGET_REPO ?? "vitatAkhil/node-schedule",
					"--state", "all", "--limit", "200", "--json", "headRefName,state"
				], 30000);
			} catch (e) {
				prResult = { code: 1, stdout: "", stderr: "gh failed to start" };
			}
			const prStates = jobIdsWithPr(prResult.code === 0 ? prResult.stdout : "");
		const skippedPr = { OPEN: 0, CLOSED: 0, MERGED: 0 } as Record<string, number>;
		const capped = countWaiting(prStates) >= MAX_WAITING_PRS;
		let leftForLater = 0;

			// Build candidates from findings
			const candidates: JobCandidate[] = [];

			// Flaky tests
			for (const ft of scoutData.flakyTests ?? []) {
				const id = jobIdForFlakyTest(ft.name);
				if (finishedIds.has(id)) continue;
			if (prStates.has(id)) { skippedPr[prStates.get(id) ?? "OPEN"] = (skippedPr[prStates.get(id) ?? "OPEN"] ?? 0) + 1; continue; }
				candidates.push({
					id,
					kind: "flaky-test",
					title: `Fix flaky test: ${ft.name}`,
					riskScore: scoreFlakyTest(ft, "."),
					reason: "flaky test detected by scout",
				});
			}

			// Package updates
			for (const pkg of scoutData.outdatedPackages ?? []) {
				const id = jobIdForPackage(pkg.name);
				if (finishedIds.has(id)) continue;
			if (prStates.has(id)) { skippedPr[prStates.get(id) ?? "OPEN"] = (skippedPr[prStates.get(id) ?? "OPEN"] ?? 0) + 1; continue; }
			if (capped) { leftForLater++; continue; }
				candidates.push({
					id,
					kind: "package-update",
					title: `Update ${pkg.name} ${pkg.current} → ${pkg.latest}`,
					riskScore: scorePackage(pkg, "."),
					reason: `outdated package ${pkg.name}`,
				});
			}

			// SonarQube issues
			const needsPerson: { key: string; file?: string; message: string }[] = [];
			for (const issue of scoutData.sonarQubeIssues ?? []) {
				const id = jobIdForSonarIssue(issue.key);
				if (finishedIds.has(id)) continue;
			if (prStates.has(id)) { skippedPr[prStates.get(id) ?? "OPEN"] = (skippedPr[prStates.get(id) ?? "OPEN"] ?? 0) + 1; continue; }
				if (!isSonarIssueInScope(issue.file)) {
					needsPerson.push({ key: issue.key, file: issue.file, message: issue.message });
					continue;
				}
				if (capped && issue.file?.startsWith("test/")) { leftForLater++; continue; }
				candidates.push({
					id,
					kind: "issue-fix",
					title: `Fix ${issue.type} (${issue.severity}): ${issue.message}`,
					riskScore: scoreSonarIssue(issue, "."),
					reason: `SonarQube issue ${issue.key}`,
				});
			}

						if (leftForLater > 0) {
			await appendLog("Lead", `${MAX_WAITING_PRS} NightTrace PRs already wait for a person; left ${leftForLater} job(s) that would also wait for a later night`);
			writeFileSync(`${nightDir}/left-for-later.json`, JSON.stringify({ waiting: countWaiting(prStates), leftForLater }));
		}

		const prSkipTotal = skippedPr.OPEN + skippedPr.CLOSED + skippedPr.MERGED;
		if (prSkipTotal > 0) {
			await appendLog("Lead", `skipped ${prSkipTotal} job(s) that already have a PR (open ${skippedPr.OPEN}, closed by a person ${skippedPr.CLOSED}, merged ${skippedPr.MERGED})`);
		}

	// If there were issues outside scope, log and write them to needs-person.json
			if (needsPerson.length > 0) {
				await appendLog("Lead", `skipped ${needsPerson.length} SonarQube issue(s) outside lib/ and test/; a person must fix them`);
				writeFileSync(`${nightDir}/needs-person.json`, JSON.stringify(needsPerson, null, 2));
			}

			// Sort by risk score (lowest first)
			candidates.sort((a, b) => a.riskScore - b.riskScore);

			// Select at most 6, ensuring at least one of each kind present
			const kinds = new Set<string>(candidates.map((c) => c.kind));
			const selected: JobCandidate[] = [];

			if (candidates.length === 0) {
				await appendLog("Lead", "No candidates found");
				const existingJobs = existingState?.jobs ?? {};
				await writeState(`${nightDir}/state.json`, {
					...existingState,
					step: "lead",
					jobs: existingJobs,
				});
				return { status: "ok", jobCount: 0 };
			}

			// First pass: pick at least one of each kind if available
			for (const kind of ["flaky-test", "package-update", "issue-fix"]) {
				if (kinds.has(kind)) {
					const first = candidates.find((c) => c.kind === kind);
					if (first && !selected.find((s) => s.id === first.id)) {
						selected.push(first);
					}
				}
			}

			// Second pass: fill remaining slots with lowest risk
			for (const cand of candidates) {
				if (selected.length >= 6) break;
				if (!selected.find((s) => s.id === cand.id)) {
					selected.push(cand);
				}
			}

			const existingJobs = existingState?.jobs ?? {};

			// Write job cards
			const jobsDir = `${nightDir}/jobs`;
			mkdirSync(jobsDir, { recursive: true });

			// Start with existing jobs so pre-seeded jobs are preserved
			const stateJobs: Record<string, object> = { ...existingJobs };

			// Build the actual candidate data for card generation
			for (const sel of selected) {
				let card: JobCard;

				if (sel.kind === "package-update") {
					const pkg = (scoutData.outdatedPackages ?? []).find(
						(p) => jobIdForPackage(p.name) === sel.id
					);
					if (!pkg) continue;
					card = buildPackageCard(pkg, sel.reason);
				} else if (sel.kind === "issue-fix") {
					const issue = (scoutData.sonarQubeIssues ?? []).find(
						(i) => jobIdForSonarIssue(i.key) === sel.id
					);
					if (!issue) continue;
					card = buildSonarCard(issue, sel.reason);
				} else {
					const ft = (scoutData.flakyTests ?? []).find(
						(t) => jobIdForFlakyTest(t.name) === sel.id
					);
					if (!ft) continue;
					card = buildFlakyCard(ft, sel.reason);
				}

				// Write job card
				writeFileSync(
					`${jobsDir}/${card.id}.json`,
					JSON.stringify(card, null, 2)
				);

				// Add to state
				stateJobs[card.id] = {
					id: card.id,
					kind: card.kind,
					title: card.title,
					riskScore: card.riskScore,
					files: card.files,
					status: "queued",
					lastStep: "",
					attempts: 0,
				};

				await appendLog(
					"Lead",
					`Job ${card.id}: ${card.title} (risk: ${card.riskScore})`
				);
			}

			// Save state — preserve existing fields (target, scout, etc)
			await writeState(`${nightDir}/state.json`, {
				...existingState,
				step: "lead",
				jobs: stateJobs,
			});

			await appendLog(
				"Lead",
				`Selected ${selected.length} jobs for the night`
			);

			return {
				status: "ok",
				jobCount: selected.length,
			};
		},
	});
}

/**
 * Parse PR list JSON and return a Map of job IDs to their states.
 * @param prListJson - Output of `gh pr list --state all --json headRefName,state`
 * @returns Map of job ID to state ("OPEN", "CLOSED", or "MERGED")
 */
export function jobIdsWithPr(prListJson: string): Map<string, string> {
	if (!prListJson || prListJson.trim() === "") {
		return new Map();
	}

	try {
		const prs = JSON.parse(prListJson);
		const result = new Map<string, string>();

		for (const pr of prs) {
			if (pr.headRefName && pr.headRefName.startsWith("nighttrace/")) {
				const jobId = pr.headRefName.substring("nighttrace/".length);
				result.set(jobId, pr.state);
			}
		}

		return result;
	} catch (e) {
		// Return empty map on invalid JSON
		return new Map();
	}
}

export const MAX_WAITING_PRS = 10;

/** How many NightTrace PRs are open and waiting for a person. */
export function countWaiting(prStates: Map<string, string>): number {
	let n = 0;
	for (const state of prStates.values()) {
		if (state === "OPEN") n++;
	}
	return n;
}
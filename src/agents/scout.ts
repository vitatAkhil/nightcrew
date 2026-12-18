/**
 * Scout agent — runs tests, lists outdated packages, reads SonarQube issues.
 *
 * Gets the target repo path from the night's settings (saved in state.json).
 * Saves progress after each of the 3 parts so a restart skips the parts already done.
 * Writes findings to runs/<night>/scout.json.
 */
import { tool } from "@future-agi/omega-core";
import { spawn } from "node:child_process";
import { appendLog } from "../log.js";
import { readState, writeState } from "../state.js";

interface ScoutState {
	step: string;
	target?: string;
	scout?: {
		testsDone: boolean;
		outdatedDone: boolean;
		sonarDone: boolean;
		flakyTests: FlakyTest[];
		outdatedPackages: OutdatedPackage[];
		sonarQubeIssues: SonarIssue[];
	};
}

interface FlakyTest {
	name: string;
	runResults: boolean[]; // true = passed, false = failed
}

interface OutdatedPackage {
	name: string;
	current: string;
	wanted: string;
	latest: string;
	location: string;
	risk: "low" | "medium" | "high";
}

interface SonarIssue {
	key: string;
	type: string;
	severity: string;
	rule?: string;
	file?: string;
	line?: number;
	message: string;
}

/**
 * Run a command with an optional timeout and return { stdout, stderr, code, signal }.
 * If `timeoutMs` elapses the child is killed and `{ code: 124, signal: null }` is returned.
 */
function runCommand(
	cwd: string,
	command: string,
	args: string[],
	timeoutMs = 15_000
): Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(command, args, { cwd });
		let stdout = "";
		let stderr = "";
		let resolved = false;

		child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
		child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));

		// Handle spawn errors (e.g. ENOENT when program is missing)
		child.on("error", (err) => {
			if (!resolved) {
				resolved = true;
				clearTimeout(timer);
				resolve({ code: 127, signal: null, stdout, stderr: err.message });
			}
		});

		const timer = setTimeout(() => {
			if (!resolved) {
				resolved = true;
				child.kill("SIGKILL");
				resolve({ code: 124, signal: null, stdout, stderr });
			}
		}, timeoutMs);

		child.on("close", (code, signal) => {
			if (!resolved) {
				resolved = true;
				clearTimeout(timer);
				resolve({ code, signal, stdout, stderr });
			}
		});
	});
}

/**
 * Detect the test command in the target repo:
 * - npm test (preferred)
 * - yarn test (fallback)
 */
async function detectTestCommand(target: string): Promise<string[]> {
	const result = await runCommand(target, "npm", ["run", "--json"]);
	try {
		const scripts = JSON.parse(result.stdout).scripts;
		if (scripts?.test) {
			return ["npm", "test"];
		}
	} catch {
		// fallback
	}
	return ["npm", "test"];
}

/**
 * Run the test command 3 times and identify flaky tests.
 * A test is flaky if it passed in one run and failed in another.
 */
export async function runTestsThreeTimes(
	target: string,
	testCmd: string[]
): Promise<FlakyTest[]> {	const flakyTests: FlakyTest[] = [];
	const runResults: boolean[][] = [];

	for (let run = 1; run <= 3; run++) {
		const result = await runCommand(target, testCmd[0], testCmd.slice(1));
		const passed = result.code === 0;
		runResults.push([passed]);
		await appendLog("Scout", `Test run ${run}/3: ${passed ? "passed" : "failed"}`);

		// Try to parse tap-like or passing test names from output
		// For now, record overall pass/fail per run
	}

	// A test that passed in one run and failed in another is flaky
	const hasMixed = runResults.some((r) => r[0]) && runResults.some((r) => !r[0]);
	if (hasMixed) {
		flakyTests.push({
			name: "test-suite",
			runResults: runResults.map((r) => r[0]),
		});
	}

	return flakyTests;
}

/**
 * Run `npm outdated --json` and classify each package by risk.
 * Patch or minor → low risk.
 * Major update of a devDependency → medium risk.
 * Major update of a dependency → high risk.
 */
export async function getOutdatedPackages(target: string): Promise<OutdatedPackage[]> {
	const outdatedResult = await runCommand(target, "npm", [
		"outdated",
		"--json",
		"--long",
	]);

	if (outdatedResult.code !== 0) {
		// npm outdated exits 1 when packages ARE outdated — parse stdout anyway
		const trimmed = outdatedResult.stdout.trim();
		if (!trimmed || trimmed === "{}") {
			return [];
		}
	}

	const packages: OutdatedPackage[] = [];

	try {
		const data = JSON.parse(outdatedResult.stdout);

		// Also get package.json to distinguish dependencies vs devDependencies
		const pkgResult = await runCommand(target, "cat", ["package.json"]);
		let depTypes: Record<string, string> = {};
		try {
			const pkg = JSON.parse(pkgResult.stdout);
			for (const name of Object.keys(pkg.dependencies || {})) {
				depTypes[name] = "dependencies";
			}
			for (const name of Object.keys(pkg.devDependencies || {})) {
				depTypes[name] = "devDependencies";
			}
		} catch {
			// No package.json available
		}

		for (const [name, info] of Object.entries(data as Record<string, any>)) {
			const current = info.current || "";
			const wanted = info.wanted || "";
			const latest = info.latest || "";
			const location = info.location || target;

			// Determine risk by comparing major versions
			const currentMajor = Number.parseInt(current.split(".")[0], 10) || 0;
			const latestMajor = Number.parseInt(latest.split(".")[0], 10) || 0;
			const isMajorUpdate = currentMajor !== latestMajor;

			let risk: "low" | "medium" | "high" = "low";
			if (isMajorUpdate) {
				const depType = depTypes[name] || "dependencies";
				risk = depType === "devDependencies" ? "medium" : "high";
			}

			packages.push({
				name,
				current,
				wanted,
				latest,
				location,
				risk,
			});
		}
	} catch {
		// JSON parse failed — no outdated packages
	}

	return packages;
}

interface SonarQubeResponse {
issues?: Array<{
	key: string;
	type?: string;
	severity?: string;
	message?: string;
	component?: string;
	rule?: string;
	textRange?: { startLine?: number };
}>;
total?: number;
}

/**
 * Fetch open SonarQube issues via the SonarQube Cloud Web API.
 * Reads SONAR_TOKEN and SONAR_PROJECT_KEY from environment.
 * When SONAR_TOKEN is empty (public fork), calls without Authorization header.
 */
export async function getSonarQubeIssues(): Promise<SonarIssue[]> {
	const token = process.env.SONAR_TOKEN;
	const projectKey = process.env.SONAR_PROJECT_KEY;

	if (!projectKey) {
		await appendLog("Scout", "SonarQube skipped: SONAR_PROJECT_KEY is not set");
		return [];
	}

	const issues: SonarIssue[] = [];
	const baseUrl = "https://sonarcloud.io/api";
	const params = new URLSearchParams({
		componentKeys: projectKey,
		resolved: "false",
		p: "1",
		ps: "500",
	});

	try {
		const url = `${baseUrl}/issues/search?${params}`;
		const headers: Record<string, string> = {};
		if (token) {
			headers["Authorization"] = `Bearer ${token}`;
		}
		const response = await fetch(url, {
			headers,
		});

		if (!response.ok) {
			await appendLog(
				"Scout",
				`SonarQube: API returned ${response.status} for issues/search, skipping`
			);
			return [];
		}

		const data: SonarQubeResponse = (await response.json()) as SonarQubeResponse;

		for (const issue of data.issues || []) {
			const sonarIssue: SonarIssue = {
				key: issue.key,
				type: issue.type || "UNKNOWN",
				severity: issue.severity || "UNKNOWN",
				message: issue.message || "",
			};

			// Extract file from component — "vitatAkhil_node-schedule:lib/utils/dateUtils.js"
			if (issue.component) {
				sonarIssue.file = issue.component.split(":", 2)[1];
			}
			if (issue.rule) {
				sonarIssue.rule = issue.rule;
			}
			if (issue.textRange?.startLine) {
				sonarIssue.line = issue.textRange.startLine;
			}

			issues.push(sonarIssue);
		}

		// Handle pagination
		const totalPages = Math.ceil((data.total || 0) / 500);
		for (let p = 2; p <= totalPages; p++) {
			params.set("p", String(p));
			const paginatedUrl = `${baseUrl}/issues/search?${params}`;
			const pageHeaders: Record<string, string> = {};
			if (token) {
				pageHeaders["Authorization"] = `Bearer ${token}`;
			}
			const pageResponse = await fetch(paginatedUrl, {
				headers: pageHeaders,
			});

			if (!pageResponse.ok) break;

			const pageData: SonarQubeResponse = (await pageResponse.json()) as SonarQubeResponse;
			for (const issue of pageData.issues || []) {
				const sonarIssue: SonarIssue = {
					key: issue.key,
					type: issue.type || "UNKNOWN",
					severity: issue.severity || "UNKNOWN",
					message: issue.message || "",
				};

				if (issue.component) {
					sonarIssue.file = issue.component.split(":", 2)[1];
				}
				if (issue.rule) {
					sonarIssue.rule = issue.rule;
				}
				if (issue.textRange?.startLine) {
					sonarIssue.line = issue.textRange.startLine;
				}

				issues.push(sonarIssue);
			}
		}
	} catch (err) {
		await appendLog(
			"Scout",
			`SonarQube: API request failed (${err instanceof Error ? err.message : "unknown error"}), skipping`
		);
	}

	return issues;
}

export function createScoutTool(nightDir: string) {
	return tool({
		name: "scout",
		description:
			"Run the Scout: run tests, list outdated packages, read SonarQube issues.",
		inputSchema: {},
		execute: async () => {
			// Read target from state (set by CLI) and any prior scout progress
			const state = readState<ScoutState>(`${nightDir}/state.json`);
			const target = state?.target ?? process.cwd();

			const scout: NonNullable<ScoutState["scout"]> = {
				testsDone: state?.scout?.testsDone ?? false,
				outdatedDone: state?.scout?.outdatedDone ?? false,
				sonarDone: state?.scout?.sonarDone ?? false,
				flakyTests: state?.scout?.flakyTests ?? [],
				outdatedPackages: state?.scout?.outdatedPackages ?? [],
				sonarQubeIssues: state?.scout?.sonarQubeIssues ?? [],
			};

			// Helper: write state preserving all existing fields (jobs, etc)
			const writeScoutState = async () => {
				await writeState(`${nightDir}/state.json`, {
					...(state ?? {}),
					step: "scout",
					target,
					scout,
				});
			};

			// Part 1: Run tests 3 times (skip if already done)
			if (!scout.testsDone) {
				try {
					await appendLog("Scout", "Running test suite 3 times");
					const testCmd = await detectTestCommand(target);
					scout.flakyTests = await runTestsThreeTimes(target, testCmd);
					await appendLog(
						"Scout",
						`Found ${scout.flakyTests.length} flaky test(s)`
					);
				} catch (err) {
					await appendLog(
						"Scout",
						`Test runs failed (${err instanceof Error ? err.message : "unknown"}), skipping`
					);
				}
				scout.testsDone = true;
				await writeScoutState();
			}

			// Part 2: npm outdated (skip if already done)
			if (!scout.outdatedDone) {
				try {
					await appendLog("Scout", "Checking for outdated packages");
					scout.outdatedPackages = await getOutdatedPackages(target);
					await appendLog(
						"Scout",
						`Found ${scout.outdatedPackages.length} outdated package(s)`
					);
				} catch (err) {
					await appendLog(
						"Scout",
						`Outdated check failed (${err instanceof Error ? err.message : "unknown"}), skipping`
					);
				}
				scout.outdatedDone = true;
				await writeScoutState();
			}

			// Part 3: SonarQube issues (skip if already done)
			if (!scout.sonarDone) {
				await appendLog("Scout", "Reading SonarQube issues");
				scout.sonarQubeIssues = await getSonarQubeIssues();
				scout.sonarDone = true;
				// Save progress after part 3
				await writeScoutState();
				await appendLog(
					"Scout",
					`Found ${scout.sonarQubeIssues.length} open SonarQube issue(s)`
				);
			}

			// Write scout.json
			const scoutData = {
				flakyTests: scout.flakyTests,
				outdatedPackages: scout.outdatedPackages,
				sonarQubeIssues: scout.sonarQubeIssues,
			};
			const scoutJson = JSON.stringify(scoutData, null, 2);
			const fs = await import("node:fs/promises");
			await fs.writeFile(`${nightDir}/scout.json`, scoutJson);

			await appendLog(
				"Scout",
				`Scout complete: ${scout.flakyTests.length} flaky tests, ${scout.outdatedPackages.length} outdated packages, ${scout.sonarQubeIssues.length} SonarQube issues`
			);

			return {
				status: "ok",
				flakyTestCount: scout.flakyTests.length,
				outdatedPackageCount: scout.outdatedPackages.length,
				sonarIssueCount: scout.sonarQubeIssues.length,
			};
		},
	});
}

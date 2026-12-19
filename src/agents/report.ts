/**
 * Report agent — writes the morning report (Markdown + HTML).
 * Reads job state from runs/<night>/jobs/*.json and the night log.
 * No model writes the numbers — all counts come from saved state.
 */
import { tool } from "@future-agi/omega-core";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { appendLog } from "../log.js";

interface JobRecord {
	id: string;
	kind: string;
	title: string;
	status: string;
	riskScore?: number;
	prNumber?: number;
	prUrl?: string;
	gaveUpReason?: string;
	testResultsData?: TestResultItem[];
	gateResult?: string;
	tirionRounds?: number;
	tirionTime?: number;
	lastTirionMessage?: string;
}

interface TestResultItem {
	run: number;
	passed: boolean;
}

/** Collect all job records from the jobs directory. */
function collectJobs(nightDir: string): JobRecord[] {
	const jobsDir = `${nightDir}/jobs`;
	if (!existsSync(jobsDir)) return [];
	const results: JobRecord[] = [];
	for (const f of readdirSync(jobsDir)) {
		if (!f.endsWith(".json")) continue;
		try {
			const record = JSON.parse(readFileSync(`${jobsDir}/${f}`, "utf8"));
			results.push(record as JobRecord);
		} catch {
			// skip malformed
		}
	}
	return results;
}

/** Read the night-shift log lines. */
function readLog(nightDir: string): string[] {
	const logPath = `${nightDir}/../night-shift.log`;
	try {
		return readFileSync(logPath, "utf8").split("\n").filter(Boolean);
	} catch {
		return [];
	}

}

/** Read the scout data from start of night. */
function readScoutStart(nightDir: string): any {
	try {
		return JSON.parse(readFileSync(`${nightDir}/scout.json`, "utf8"));
	} catch {
		return null;
	}
}

/** Get SonarQube issue count from scout data. */
function getSonarIssueCount(scoutData: any): number {
	if (!scoutData) return 0;
	return Array.isArray(scoutData.sonarQubeIssues) ? scoutData.sonarQubeIssues.length : 0;
}

/** Count Tirion retries from the log. */
function countTirionRetries(logLines: string[]): number {
	let count = 0;
	for (const line of logLines) {
		if (line.includes("retry") || line.includes("exit 75")) count++;
	}
	return count;
}

/** Count restarts from the log. */
function countRestarts(logLines: string[]): number {
	let count = 0;
	for (const line of logLines) {
		if (line.includes("resumed at")) count++;
	}
	return count;
}

/** Build the Markdown morning report. */
function buildMarkdown(
	nightDir: string,
	jobs: JobRecord[],
	roundsCompleted: number,
	hoursWorked: string,
	modelName: string
): string {
	const logLines = readLog(nightDir);
	const scoutData = readScoutStart(nightDir);
	const sonarIssuesStart = getSonarIssueCount(scoutData);

	// Classify jobs
	const merged = jobs.filter((j) => j.status === "merged");
	const waiting = jobs.filter((j) => j.status === "ready-for-review" || j.status === "waits-for-gate");
	const gaveUp = jobs.filter((j) => j.status === "gave-up");
	const alreadyFixed = jobs.filter((j) => j.status === "already-fixed");
	const tried = jobs.length;

	// Calculate totals
	let totalTirionTime = 0;
	let totalTirionRounds = 0;
	for (const j of jobs) {
		totalTirionTime += j.tirionTime ?? 0;
		totalTirionRounds += j.tirionRounds ?? 0;
	}

	const targetRepo = process.env.TARGET_REPO ?? "vitatAkhil/node-schedule";
	const lines: string[] = [];

	// Header
	lines.push(`# Morning Report`);
	lines.push(``);
	lines.push(`While you slept: ${merged.length} merged, ${waiting.length} wait for you, ${gaveUp.length} gave up`);
	lines.push(`Hours worked: ${hoursWorked}`);
	lines.push(``);

	// Waits for you
	if (waiting.length > 0) {
		lines.push(`## Waits for you`);
		lines.push(``);
		for (const j of waiting) {
			const link = j.prUrl ?? `https://github.com/${targetRepo}/pull/${j.prNumber}`;
			const reason = j.status === "waits-for-gate" ? "quality gate not ready" : "risk score too high or auto-merge off";
			lines.push(`- [PR #${j.prNumber}](${link}): risk ${j.riskScore ?? "?"} — ${reason}`);
		}
		lines.push(``);
	}

	// Merged
	if (merged.length > 0) {
		lines.push(`## Merged`);
		lines.push(``);
		for (const j of merged) {
			const link = j.prUrl ?? `https://github.com/${targetRepo}/pull/${j.prNumber}`;
			const testResults = j.testResultsData
				?.map((t) => `Run ${t.run}: ${t.passed ? "pass" : "fail"}`)
				.join(", ") ?? "(none)";
			lines.push(`- [PR #${j.prNumber}](${link}): ${j.title ?? j.id} — tests: ${testResults}, gate: ${j.gateResult ?? "ok"}`);
		}
		lines.push(``);
	}

	// Already fixed
	if (alreadyFixed.length > 0) {
		lines.push(`## Already fixed`);
		lines.push(``);
		for (const j of alreadyFixed) {
			lines.push(`- ${j.title ?? j.id}: issue was solved by another job`);
		}
		lines.push(``);
	}

	// What went wrong (always present)
	lines.push(`## What went wrong`);
	lines.push(``);
	if (gaveUp.length === 0 && countTirionRetries(logLines) === 0 && countRestarts(logLines) === 0) {
		lines.push(`Nothing went wrong — all jobs completed cleanly.`);
	} else {
		if (gaveUp.length > 0) {
			for (const j of gaveUp) {
				lines.push(`- **${j.id}**: ${j.gaveUpReason ?? "gave up"}`);
			}
		}
		const retries = countTirionRetries(logLines);
		if (retries > 0) {
			lines.push(`- Tirion retries: ${retries} (exit 75 or timeout)`);
		}
		const restarts = countRestarts(logLines);
		if (restarts > 0) {
			lines.push(`- Resumed from checkpoint: ${restarts} times`);
		}
		// Check for PRs SonarQube never analyzed
		const neverAnalyzed = waiting.filter((j) => j.gaveUpReason?.includes("never analysed"));
		if (neverAnalyzed.length > 0) {
			for (const j of neverAnalyzed) {
				lines.push(`- PR #${j.prNumber}: SonarQube never analysed`);
			}
		}
	}
	lines.push(``);

	// Numbers
	lines.push(`## Numbers`);
	lines.push(``);
	lines.push(`- Rounds: ${roundsCompleted}`);
	lines.push(`- Jobs tried: ${tried}`);
	lines.push(`- Total Tirion rounds: ${totalTirionRounds}`);
	lines.push(`- Total Tirion time: ${((totalTirionTime ?? 0) / 60000).toFixed(1)} min`);
	lines.push(`- Open SonarQube issues (start): ${sonarIssuesStart}`);
	lines.push(`- Model: local — $0: ${modelName} on this computer's GPU`);
	lines.push(``);

	// Next night
	const waitingForNext = waiting.filter((j) => j.status === "waits-for-gate");
	if (waitingForNext.length > 0 || gaveUp.length > 0) {
		lines.push(`## Next night`);
		lines.push(``);
		for (const j of waitingForNext) {
			lines.push(`- ${j.id}: still waiting for quality gate`);
		}
		for (const j of gaveUp) {
			lines.push(`- ${j.id}: gave up (${j.gaveUpReason ?? "unknown"})`);
		}
		lines.push(``);
	}

	return lines.join("\n");
}

/** Build the HTML morning report (self-contained, phone-friendly). */
function buildHtml(
	nightDir: string,
	jobs: JobRecord[],
	roundsCompleted: number,
	hoursWorked: string,
	modelName: string
): string {
	const md = buildMarkdown(nightDir, jobs, roundsCompleted, hoursWorked, modelName);

	// Simple HTML wrapper
	const merged = jobs.filter((j) => j.status === "merged").length;
	const waiting = jobs.filter((j) => j.status === "ready-for-review" || j.status === "waits-for-gate").length;
	const gaveUp = jobs.filter((j) => j.status === "gave-up").length;

	// Convert markdown links to HTML links
	const lines = md.split('\n');
	const processed = lines.map((line) => {
		// h2 before h1 to avoid double-match on ## lines
		if (line.startsWith('## ')) {
			return '<h2>' + line.slice(3) + '</h2>';
		}
		if (line.startsWith('# ') && !line.startsWith('##')) {
			return '<h1>' + line.slice(2) + '</h1>';
		}
		if (line.startsWith('- ')) {
			return '<li>' + line.slice(2) + '</li>';
		}
		return line;
	});
	const htmlBody = processed
		.join('\n')
		.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')
		.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
		.replace(/\n\n/g, '</p><p>')
		.replace(/\n/g, '<br>');

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>NightTrace Morning Report</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 640px; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; }
  h2 { font-size: 1.1rem; margin-top: 1.5rem; }
  li { margin: 0.3em 0; }
  .summary { background: #f5f5f5; padding: 0.5em 1em; border-radius: 4px; margin-bottom: 1rem; }
</style>
</head>
<body>
<div class="summary">
  <strong>${merged} merged</strong> · <strong>${waiting} wait</strong> · <strong>${gaveUp} gave up</strong> · ${hoursWorked}h
</div>
${htmlBody}
</body>
</html>`;
}

export function createReportTool(nightDir: string) {
	return tool({
		name: "report",
		description: "Write the morning report (Markdown + HTML) from saved job state.",
		inputSchema: {
			target: { type: "string" },
			roundsCompleted: { type: "number" },
			hoursWorked: { type: "string" }
		},
		execute: async (input: any) => {
			const jobs = collectJobs(nightDir);
			const roundsCompleted = input.roundsCompleted ?? 1;
			const hoursWorked = input.hoursWorked ?? "0";
			const modelName = process.env.MODEL_NAME ?? "qwen3.6:27b";

			// Write Markdown
			const md = buildMarkdown(nightDir, jobs, roundsCompleted, hoursWorked, modelName);
			await writeFile(`${nightDir}/morning-report.md`, md);

			// Write HTML
			const html = buildHtml(nightDir, jobs, roundsCompleted, hoursWorked, modelName);
			await writeFile(`${nightDir}/morning-report.html`, html);

			await appendLog("Reporter", `Wrote morning report: ${jobs.length} jobs, ${roundsCompleted} rounds`);

			return { status: "ok", jobs: jobs.length, rounds: roundsCompleted };
		}
	});
}

/**
 * Report agent — writes the morning report (Markdown + HTML).
 * Reads job state from runs/<night>/jobs/*.json and the night log.
 * No model writes the numbers — all counts come from saved state.
 */
import { tool } from "@future-agi/omega-core";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { appendLog } from "../log.js";

/** Escape &, <, >, " before any Markdown conversion. */
function escapeHtml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

/** Replace **bold** with <strong> using indexOf — no regex backtracking. */
function convertBold(s: string): string {
	const out: string[] = [];
	let cursor = 0;
	while (true) {
		const open = s.indexOf("**", cursor);
		if (open === -1) { out.push(s.slice(cursor)); break; }
		const close = s.indexOf("**", open + 2);
		if (close === -1) { out.push(s.slice(cursor)); break; }
		out.push(s.slice(cursor, open));
		out.push("<strong>");
		out.push(s.slice(open + 2, close));
		out.push("</strong>");
		cursor = close + 2;
	}
	return out.join("");
}

/** Replace [text](url) with <a href="..."> only for http:// and https:// — indexOf, no regex. */
function convertLinks(s: string): string {
	const out: string[] = [];
	let i = 0;
	while (i < s.length) {
		const openBr = s.indexOf("[", i);
		if (openBr === -1) { out.push(s.slice(i)); break; }
		const closeBrParen = s.indexOf("](", openBr + 1);
		if (closeBrParen === -1) { out.push(s.slice(i)); break; }
		const closeParen = s.indexOf(")", closeBrParen + 2);
		if (closeParen === -1) { out.push(s.slice(i)); break; }
		const text = s.slice(openBr + 1, closeBrParen);
		const url = s.slice(closeBrParen + 2, closeParen);
		out.push(s.slice(i, openBr));
		if (url.startsWith("http://") || url.startsWith("https://")) {
			out.push("<a href=\"");
			out.push(escapeHtml(url));
			out.push("\">" + text + "</a>");
		} else {
			out.push(text);
		}
		i = closeParen + 1;
	}
	return out.join("");
}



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
	testResults?: TestResultItem[];
	gateResult?: string;
	tirionRounds?: number;
	tirionTime?: number;
	lastTirionMessage?: string;
	omegaResults?: { durationMs?: number }[];
	omegaTirionResults?: { durationMs?: number }[];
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
	const seenIds = new Set<string>();
	for (const f of readdirSync(jobsDir)) {
		// Skip files whose name contains ".tirion."
		if (f.includes(".tirion.")) continue;
		
		// Only process JSON files
		if (!f.endsWith(".json")) continue;
		
		try {
			const record = JSON.parse(readFileSync(`${jobsDir}/${f}`, "utf8"));
			
			// Skip records without a status field
			if (record.status === undefined) continue;
			
			// If we've already seen this job id, prefer the .job.json file
			if (seenIds.has(record.id)) {
				const existingIndex = results.findIndex(r => r.id === record.id);
				if (existingIndex !== -1) {
					// Only replace if the current file is a .job.json and the existing one isn't
					const existingFileIsJob = results[existingIndex].id + ".job.json" === f;
					const currentFileIsJob = f.endsWith(".job.json");
					if (currentFileIsJob && !existingFileIsJob) {
						// Replace the existing record with this one
						results[existingIndex] = record as JobRecord;
					}
				}
			} else {
				seenIds.add(record.id);
				results.push(record as JobRecord);
			}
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

/** Read resume count from state.json */
function readResumeCount(nightDir: string): number {
	try {
		const state = JSON.parse(readFileSync(`${nightDir}/state.json`, "utf8"));
		return state.roundState?.resumeCount ?? 0;
	} catch {
		return 0;
	}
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

	// Count Tirion rounds from .tirion.N.json files in jobs directory
	const jobsDir = `${nightDir}/jobs`;
	if (existsSync(jobsDir)) {
		for (const f of readdirSync(jobsDir)) {
			if (/\.tirion\.\d+\.json$/.test(f)) {
				totalTirionRounds++;
			}
		}
	}

	// Calculate Tirion time from omegaResults or omegaTirionResults arrays
	for (const j of jobs) {
		if (j.omegaResults && Array.isArray(j.omegaResults)) {
			for (const result of j.omegaResults) {
				if (typeof result.durationMs === 'number') {
					totalTirionTime += result.durationMs;
				}
			}
		} else if (j.omegaTirionResults && Array.isArray(j.omegaTirionResults)) {
			for (const result of j.omegaTirionResults) {
				if (typeof result.durationMs === 'number') {
					totalTirionTime += result.durationMs;
				}
			}
		}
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
			const testResults = j.testResultsData ?? j.testResults;
			const testSummary = Array.isArray(testResults) && testResults.length > 0
				? `${testResults.filter(t => t.passed).length}/${testResults.length} passed`
				: "not run";
			lines.push(`- [PR #${j.prNumber}](${link}): ${j.title ?? j.id} — tests: ${testSummary}, gate: ${j.gateResult ?? "ok"}`);
		}
		lines.push(``);
	}

	// No change made
	if (alreadyFixed.length > 0) {
		lines.push(`## No change made`);
		lines.push(``);
		for (const j of alreadyFixed) {
			lines.push(`- ${j.title ?? j.id}: Tirion made no change; the SonarQube issue stays open`);
		}
		lines.push(``);
	}

	// What went wrong (always present)
	lines.push(`## What went wrong`);
	lines.push(``);
	if (gaveUp.length === 0 && countTirionRetries(logLines) === 0 && readResumeCount(nightDir) === 0) {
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
		const restarts = readResumeCount(nightDir);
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

	// Check for needs-person.json and add section if exists
	const needsPersonPath = `${nightDir}/needs-person.json`;
	if (existsSync(needsPersonPath)) {
		const needsPersonData = JSON.parse(readFileSync(needsPersonPath, "utf8"));
		lines.push(`## Needs a person`);
		lines.push(``);
		for (const issue of needsPersonData) {
			lines.push(`- ${issue.file ?? "(no file)"}: ${issue.message}`);
		}
		lines.push(``);
		lines.push(`NightTrace only changes lib/ and test/, so it skips these.`);
		lines.push(``);
	}

	// Check for left-for-later.json and add section if exists
	const leftPath = `${nightDir}/left-for-later.json`;
	if (existsSync(leftPath)) {
		const left = JSON.parse(readFileSync(leftPath, "utf8"));
		lines.push(`## Left for a later night`);
		lines.push(``);
		lines.push(`${left.waiting} PRs already wait for a person, so ${left.leftForLater} more job(s) that would also wait were not started. Review the waiting PRs and the next night picks these up.`);
		lines.push(``);
	}

	// Numbers
	lines.push(`## Numbers`);
	lines.push(``);
	lines.push(`- Rounds: ${roundsCompleted}`);
	lines.push(`- Jobs tried: ${tried}`);
	lines.push(`- Total Tirion rounds: ${totalTirionRounds}`);
	const tirionTimeStr = totalTirionTime > 0 ? `${((totalTirionTime ?? 0) / 60000).toFixed(1)} min` : "time not recorded";
	lines.push(`- Total Tirion time: ${tirionTimeStr}`);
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

	// Convert markdown to HTML, escape HTML first
	const lines = md.split('\n');
	const processed = lines.map((line) => {
		// Escape HTML entities first
		let escaped = escapeHtml(line);

		// h2 before h1 to avoid double-match on ## lines
		if (escaped.startsWith("## ")) {
			return "<h2>" + escaped.slice(3) + "</h2>";
		}
		if (escaped.startsWith("# ")) {
			return "<h1>" + escaped.slice(2) + "</h1>";
		}
		if (escaped.startsWith('- ')) {
			return '<li>' + convertLinks(convertBold(escaped.slice(2))) + '</li>';
		}
		return convertLinks(convertBold(escaped));
	});
	const htmlBody = processed
		.join('\n')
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

/**
 * Jobs agent — processes each job (Fixer + Checker steps).
 * Saves state.json after every step so a kill mid-job restarts at that step.
 * On resume it logs "<job-id>: resume at <step>".
 * Counts attempts per job, not per step.
 */
import { tool } from "@future-agi/omega-core";
import { writeFile, readFile, mkdir } from "node:fs/promises";
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { appendLog } from "../log.js";
import { readState, writeState } from "../state.js";

type JobStep = "branch" | "fix" | "test" | "guard" | "push" | "gate";

interface JobState {
    id: string;
    kind: string;
    title: string;
    riskScore: number;
    files: string[];
    status: string;
    lastStep: JobStep;
    attempts: number;
    gaveUpReason?: string;
    prNumber?: number;
    prUrl?: string;
    guardDetails?: string;
}

interface NightState {
    step: string;
    target?: string;
    jobs: Record<string, JobState>;
    onlyJobId?: string;
}

const JOB_STEPS: JobStep[] = ["branch", "fix", "test", "guard", "push", "gate"];

// Timeouts per command type (in ms)
const TIMEOUT_GIT      = 2 * 60 * 1000;   // 2 minutes
const TIMEOUT_NPM      = 10 * 60 * 1000;  // 10 minutes
const TIMEOUT_TIRION   = 30 * 60 * 1000;  // 30 minutes per job total

/**
 * Run a command and return { code, signal, stdout, stderr }.
 * Always passes args as a list — never through a shell — so job titles
 * and commit messages containing ( ), " or other shell metacharacters
 * are handled safely. Tirion is spawned via node:child_process spawn,
 * not Omega's CommandSubagentRunner, because we need direct control over
 * the process (timeout, SIGKILL, exit-code inspection, and retry on 75)
 * that CommandSubagentRunner does not expose.
 */
function runCommand(
    cwd: string,
    command: string,
    args: string[],
    timeoutMs = 30_000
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

/** Get the tirion binary name from TIRION_BIN env (default "tirion"). */
function getTirionBin(): string {
    return process.env.TIRION_BIN ?? "tirion";
}

/** Get the gh binary name from GH_BIN env (default "gh"). Tests set GH_BIN to a fake script. */
function getGhBin(): string {
    return process.env.GH_BIN ?? "gh";
}

/** Get the model provider from env. */
function getModelProvider(): string {
    return process.env.MODEL_PROVIDER ?? "ollama";
}

/** Get the model name from env. */
function getModelName(): string {
    return process.env.MODEL_NAME ?? "qwen3.6:27b";
}

/** Get the retry wait in ms from env (default 60000 = 60s). */
function getRetryWaitMs(): number {
    return Number.parseInt(process.env.NIGHTTRACE_RETRY_WAIT_MS ?? "60000", 10);
}

/** Get the auto merge policy from env (default "low-risk"). */
function getAutoMerge(): string {
    return process.env.AUTO_MERGE ?? "low-risk";
}

/** Get the SonarQube project key. */
function getSonarProjectKey(): string {
    return process.env.SONAR_PROJECT_KEY ?? "vitatAkhil_node-schedule";
}

/** Get the SonarQube token if set. */
function getSonarToken(): string | undefined {
    return process.env.SONAR_TOKEN;
}

/** Sleep for ms milliseconds. */
function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

/** Check if node_modules exists in the target directory. */
function hasNodeModules(target: string): boolean {
    return existsSync(`${target}/node_modules`);
}

/**
 * Build the Tirion prompt content for a job.
 */
function buildTirionPrompt(jobId: string, nightDir: string, target: string): string {
    let cardContent: Record<string, unknown> = {};
    try {
        cardContent = JSON.parse(readFileSync(`${nightDir}/jobs/${jobId}.json`, "utf8"));
    } catch {
        cardContent = { id: jobId };
    }

    const filesArr = Array.isArray(cardContent.files) ? cardContent.files : [];
    const files = filesArr.map((f: unknown) => `- ${f}`).join("\n") || "(none)";

    return [
        `You are a coding assistant helping with a NightTrace job.`,
        ``,
        `Job: ${jobId}`,
        `Title: ${cardContent.title || jobId}`,
        `Kind: ${cardContent.kind || "unknown"}`,
        ``,
        `Working directory: ${target}`,
        ``,
        `Instructions:`,
        cardContent.instructions || "Make the needed changes for this job.",
        ``,
        `Files to work with:`,
        files,
        ``,
        `What "done" means:`,
        cardContent.done || "Tests pass and the change is committed.",
        ``,
        `Rules:`,
        `- Change only what this job needs`,
        `- Run npm test to verify your change`,
        `- Do NOT commit, push, or install packages`,
        `- When finished and tests pass, answer with the words JOB DONE`,
    ].join("\n");
}

/**
 * Run a gh CLI command and return stdout. Uses GH_BIN env if set.
 */
async function runGh(
    cwd: string,
    args: string[],
    timeoutMs = 30_000
): Promise<{ code: number; stdout: string; stderr: string }> {
    const result = await runCommand(cwd, getGhBin(), args, timeoutMs);
    return { code: result.code ?? -1, stdout: result.stdout, stderr: result.stderr };
}

/** Read the job card JSON from disk. */
function readJobCard(nightDir: string, jobId: string): Record<string, unknown> {
    const cardPath = `${nightDir}/jobs/${jobId}.json`;
    try {
        return JSON.parse(readFileSync(cardPath, "utf8"));
    } catch {
        return { id: jobId, kind: "unknown" };
    }
}

/**
 * Poll the SonarQube quality gate for a pull request.
 * Returns { status: "OK" | "ERROR" | "NOT_READY"; details?: string }.
 * Tests can override by setting SONAR_GATE_RESPONSE env.
 */
export async function pollSonarGate(
    sonarProjectKey: string,
    prNumber: number,
    maxWaitMs = 15 * 60 * 1000
): Promise<{ status: "OK" | "ERROR" | "NOT_READY"; details?: string }> {
    // Check for test override
    const testOverride = process.env.SONAR_GATE_RESPONSE;
    if (testOverride) {
        const parsed = JSON.parse(testOverride);
        return {
            status: parsed.status ?? "OK",
            details: parsed.details,
        };
    }

    const url = `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${sonarProjectKey}&pullRequest=${prNumber}`;
    const headers: Record<string, string> = { "Accept": "application/json" };
    const token = getSonarToken();
    if (token) {
        headers["Authorization"] = `Bearer ${token}`;
    }

    const endTime = Date.now() + maxWaitMs;
    while (Date.now() < endTime) {
        try {
            const resp = await fetch(url, { headers });
            const body = await resp.json() as any;
            const gateStatus = body.projectStatus?.status;
            if (gateStatus === "OK") {
                return { status: "OK" };
            } else if (gateStatus === "ERROR") {
                const conditions = body.projectStatus?.failedCriteria?.map(
                    (c: any) => `${c.parameter} is ${c.op} ${c.threshold}`
                ) || [];
                return { status: "ERROR", details: conditions.join("; ") };
            }
            // NOT_BLOCKED or unknown = not ready yet
            await sleep(30_000);
        } catch {
            await sleep(30_000);
        }
    }
    return { status: "NOT_READY" };
}

/**
 * Fetch new SonarQube issues on a pull request.
 * Tests can override by setting SONAR_ISSUES_RESPONSE env.
 */
export async function fetchSonarIssues(
    sonarProjectKey: string,
    prNumber: number
): Promise<string[]> {
    const testOverride = process.env.SONAR_ISSUES_RESPONSE;
    if (testOverride) {
        const parsed = JSON.parse(testOverride);
        return parsed.issues ?? [];
    }

    const url = `https://sonarcloud.io/api/issues/search?componentKeys=${sonarProjectKey}&pullRequest=${prNumber}&resolved=false`;
    const headers: Record<string, string> = { "Accept": "application/json" };
    const token = getSonarToken();
    if (token) {
        headers["Authorization"] = `Bearer ${token}`;
    }

    try {
        const resp = await fetch(url, { headers });
        const body = await resp.json() as any;
        return (body.issues || []).map((i: any) => `${i.message} (${i.rule})`);
    } catch {
        return [];
    }
}

/**
 * Step 1: Create the job branch in the target repo.
 */
async function stepBranch(
    target: string,
    job: JobState
): Promise<{ ok: boolean; error?: string }> {
    // Check if target is clean
    const statusResult = await runCommand(target, "git", ["status", "--porcelain"], TIMEOUT_GIT);
    if (statusResult.stdout.trim().length > 0) {
        return { ok: false, error: "target not clean" };
    }

    // Checkout master
    await runCommand(target, "git", ["checkout", "master"], TIMEOUT_GIT);
    // Pull latest
    const pullResult = await runCommand(target, "git", ["pull", "--ff-only", "origin", "master"], TIMEOUT_GIT);
    if (pullResult.code !== 0) {
        return { ok: false, error: `git pull failed: ${pullResult.stderr.trim()}` };
    }
    // Create branch
    await runCommand(target, "git", ["checkout", "-B", `nighttrace/${job.id}`], TIMEOUT_GIT);
    return { ok: true };
}

/**
 * Step 2: Fix — run Tirion to implement the change.
 */
interface TirionRound {
    round: number;
    exitCode: number;
    sessionId?: string;
}

async function stepFix(
    job: JobState,
    nightDir: string,
    target: string,
    jobsDir: string
): Promise<{ ok: boolean; error?: string; rounds: TirionRound[]; finalMessage?: string }> {
    const rounds: TirionRound[] = [];
    const maxRounds = 4;
    const totalTimeoutMs = 30 * 60 * 1000; // 30 minutes total per job
    const tirionBin = getTirionBin();
    const modelProvider = getModelProvider();
    const modelName = getModelName();

    // Ensure node_modules exists
    if (existsSync(`${target}/package.json`) && !hasNodeModules(target)) {
        await appendLog("Fixer", `${job.id}: running npm install`);
        const npmResult = await runCommand(target, "npm", ["install"], TIMEOUT_NPM);
        if (npmResult.code !== 0) {
            await appendLog("Fixer", `${job.id}: npm install failed, continuing`);
        }
    }

    // For package jobs, install the new version
    if (job.kind === "package-update") {
        try {
            const cardPath = `${jobsDir}/${job.id}.json`;
            const cardContent = JSON.parse(readFileSync(cardPath, "utf8"));
            const pkg = cardContent.package as string | undefined;
            const version = cardContent.version as string | undefined;
            if (pkg && version) {
                await appendLog("Fixer", `${job.id}: installing ${pkg}@${version}`);
                const npmResult = await runCommand(target, "npm", ["install", `${pkg}@${version}`], TIMEOUT_NPM);
                if (npmResult.code !== 0) {
                    return { ok: false, error: "gave-up: npm install failed", rounds };
                }
            }
        } catch {
            // ignore
        }
    }

    // Write the prompt file
    const promptPath = `${nightDir}/jobs/${job.id}.prompt.txt`;
    const promptContent = buildTirionPrompt(job.id, nightDir, target);
    await writeFile(promptPath, promptContent);

    let currentSessionId: string | undefined;
    const startTime = Date.now();

    for (let round = 1; round <= maxRounds; round++) {
        // Check total timeout
        if (Date.now() - startTime >= totalTimeoutMs) {
            return { ok: false, error: "timeout", rounds };
        }

        const resultFile = `${nightDir}/jobs/${job.id}.tirion.${round}.json`;

        // Pass only the seconds still left of the job's 30 minutes
        const remainingSeconds = Math.floor((totalTimeoutMs - (Date.now() - startTime)) / 1000);

        // Build the tirion command arguments as a list
        const args: string[] = [
            "--prompt", `@${promptPath}`,
            "--cd", target,
            "--build-provider-profile", modelProvider,
            "--build-base-model", modelName,
            "--format", "result-json",
            "--result-file", resultFile,
            "--timeout", String(remainingSeconds),
        ];

        // If we have a session id from a previous round, resume it
        if (currentSessionId && round > 1) {
            args.splice(1, 0, "--resume", currentSessionId);
            // Override prompt for resume
            const resumeIdx = args.indexOf("--prompt");
            if (resumeIdx >= 0) {
                args[resumeIdx + 1] = "Continue with the job now, using tools. When it is finished and npm test passes, answer JOB DONE.";
            }
        }

        await appendLog("Fixer", `${job.id}: round ${round}`);

        // Retry logic for exit code 75
        let retryCount = 0;
        const maxRetries = 3;
        let exitCode: number | null = null;

        while (retryCount <= maxRetries) {
            // Pass arguments as a list, never through a shell
            const childResult = await runCommand(target, tirionBin, args, TIMEOUT_TIRION);
            exitCode = childResult.code ?? -1;

            if (exitCode !== 75 || retryCount >= maxRetries) {
                break;
            }

            // Exit code 75: provider connection lost, wait and retry
            await appendLog("Fixer", `${job.id}: exit code 75, retrying after ${getRetryWaitMs() / 1000}s`);
            await sleep(getRetryWaitMs());
            retryCount++;
        }

        rounds.push({ round, exitCode: exitCode ?? -1, sessionId: currentSessionId });

        // Read the result file
        try {
            const resultContent = JSON.parse(readFileSync(resultFile, "utf8"));

            // Extract session_id
            currentSessionId = resultContent.session_id;

            // Check if final_text contains JOB DONE
            const finalText = resultContent.final_text || "";
            if (finalText.includes("JOB DONE")) {
                await appendLog("Fixer", `${job.id}: fix completed in round ${round}`);
                return { ok: true, rounds, finalMessage: finalText };
            }
        } catch {
            // Could not read result file — continue if more rounds available
            await appendLog("Fixer", `${job.id}: could not read result file for round ${round}`);
        }

        // Check for exit code errors
        if (exitCode === 143) {
            return { ok: false, error: "timeout", rounds };
        }
        if (exitCode !== 0 && exitCode !== 75) {
            return { ok: false, error: `Tirion exit ${exitCode}`, rounds };
        }
    }

    return { ok: false, error: "max rounds reached", rounds };
}

/**
 * Step 3: Test — run npm test 3 times in the target.
 */
interface TestResult {
    run: number;
    passed: boolean;
    output: string;
}

async function stepTest(
    job: JobState,
    target: string,
    nightDir: string
): Promise<{ ok: boolean; testResults: TestResult[] }> {
    const testResults: TestResult[] = [];

    // Skip npm test when there's no package.json
    if (!existsSync(`${target}/package.json`)) {
        await appendLog("Fixer", `${job.id}: no package.json, skipping tests`);
        return { ok: true, testResults };
    }

    for (let run = 1; run <= 3; run++) {
        const result = await runCommand(target, "npm", ["test"], TIMEOUT_NPM);
        const passed = result.code === 0;
        testResults.push({
            run,
            passed,
            output: `${result.stdout}\n${result.stderr}`.slice(-2000),
        });
        await appendLog("Fixer", `${job.id}: test run ${run}/3 ${passed ? "passed" : "failed"}`);

        if (!passed) {
            return { ok: false, testResults };
        }
    }

    return { ok: true, testResults };
}

/**
 * Step 4 (guard): compare the job branch with master and refuse cheating fixes.
 */
async function stepGuard(
    target: string,
    job: JobState,
    card: Record<string, unknown>
): Promise<{ ok: boolean; details?: string }> {
    const diffResult = await runCommand(
        target, "git", ["diff", "master...HEAD", "--name-status"], TIMEOUT_GIT
    );
    if (diffResult.code !== 0) {
        return { ok: false, details: `guard: diff failed: ${diffResult.stderr}` };
    }

    const lines = diffResult.stdout.trim().split("\n").filter(Boolean);
    interface DiffEntry { status: string; path: string }
    const entries: DiffEntry[] = [];
    for (const line of lines) {
        const m = line.match(/^(A|D|M|C|R|U)\t+(.+)$/);
        if (m) entries.push({ status: m[1], path: m[2] });
    }

    const cardFiles = (Array.isArray(card.files) ? card.files : []) as string[];
    const reasons: string[] = [];

    // a. Check for deleted test files
    const deletedTests = entries.filter(e => e.status === "D" && e.path.startsWith("test/"));
    if (deletedTests.length > 0) {
        reasons.push(`test file deleted: ${deletedTests.map(e => e.path).join(", ")}`);
    }

    // b. Count test cases on job branch vs master
    if (entries.some(e => e.path.startsWith("test/"))) {
        const jobCountResult = await runCommand(
            target, "sh", ["-c", "grep -r -c 'test(\\|t\\.test(' test/ 2>/dev/null | awk -F: '{s+=$NF} END {print s+0}'"], TIMEOUT_GIT
        );
        const jobCount = Number.parseInt(jobCountResult.stdout.trim(), 10) || 0;

        await runCommand(target, "git", ["stash", "--include-untracked"], TIMEOUT_GIT);
        await runCommand(target, "git", ["checkout", "master"], TIMEOUT_GIT);
        const masterCountResult = await runCommand(
            target, "sh", ["-c", "grep -r -c 'test(\\|t\\.test(' test/ 2>/dev/null | awk -F: '{s+=$NF} END {print s+0}'"], TIMEOUT_GIT
        );
        const masterCount = Number.parseInt(masterCountResult.stdout.trim(), 10) || 0;
        await runCommand(target, "git", ["checkout", "-"], TIMEOUT_GIT);
        await runCommand(target, "git", ["stash", "pop"], TIMEOUT_GIT);

        if (jobCount < masterCount) {
            reasons.push(`fewer test cases: ${jobCount} vs ${masterCount} on master`);
        }
    }

    // c. Check for .skip( or .only( added
    for (const p of entries.filter(e => e.status === "M").map(e => e.path)) {
        const diff = await runCommand(target, "git", ["diff", "master...HEAD", p], TIMEOUT_GIT);
        if (/\+[^+]*\.skip\(|\+[^+]*\.only\(/.test(diff.stdout)) {
            reasons.push(`.skip( or .only( added in ${p}`);
        }
    }

    // d. Check for package.json scripts or .github/ changed
    if (entries.some(e => e.path === "package.json")) {
        const pkgDiff = await runCommand(target, "git", ["diff", "master...HEAD", "package.json"], TIMEOUT_GIT);
        if (/"scripts"/.test(pkgDiff.stdout)) {
            reasons.push(`package.json "scripts" changed`);
        }
    }
    if (entries.some(e => e.path.startsWith(".github/"))) {
        reasons.push(".github/ file changed");
    }

    // e. Check for out-of-scope file changes
    const scopeDirs = ["lib/", "test/"];
    const allScope = [...cardFiles, ...scopeDirs];
    if (job.kind === "package-update") allScope.push("package.json", "package-lock.json");
    const outOfScope = entries.filter(e =>
        !allScope.some(sf => typeof sf === "string" && (e.path === sf || e.path.startsWith(sf)))
    );
    if (outOfScope.length > 0) {
        reasons.push(`out-of-scope files: ${outOfScope.map(e => e.path).join(", ")}`);
    }

    if (reasons.length > 0) return { ok: false, details: reasons.join("; ") };
    return { ok: true, details: "all checks passed" };
}

/** Build the PR body text. */
function buildPrBody(job: JobState, card: Record<string, unknown>): string {
    return [
        `## NightTrace Job: ${job.id}`,
        ``,
        `**Title:** ${job.title || job.id}`,
        `**Kind:** ${card.kind || job.kind}`,
        `**Risk Score:** ${job.riskScore ?? "unknown"}`,
        ``,
        card.instructions ? `### What was picked\n${card.instructions}` : "",
        ``,
        `### Guard result\nAll checks passed.`,
        ``,
        `### Test results\nAll 3 test runs passed.`,
        ``,
        `---\n*Created by NightTrace automation*`,
    ].filter(Boolean).join("\n");
}

/**
 * Step 5 (push): push branch and open DRAFT pull request on fork.
 */
async function stepPush(
    target: string,
    job: JobState,
    nightDir: string,
    card: Record<string, unknown>
): Promise<{ ok: boolean; error?: string; prNumber?: number; prUrl?: string }> {
    const pushResult = await runCommand(
        target, "git", ["push", "--force-with-lease", "origin", `nighttrace/${job.id}`], TIMEOUT_GIT
    );
    if (pushResult.code !== 0) {
        return { ok: false, error: `push failed: ${pushResult.stderr.trim()}` };
    }

    const targetRepo = process.env.TARGET_REPO ?? "vitatAkhil/node-schedule";

    // Check if PR already exists
    const prViewResult = await runGh(
        target, ["pr", "view", `nighttrace/${job.id}`, "--repo", targetRepo, "--json", "number,url"], TIMEOUT_GIT
    );
    if (prViewResult.code === 0) {
        try {
            const prData = JSON.parse(prViewResult.stdout);
            job.prNumber = prData.number;
            job.prUrl = prData.url;
            await appendLog("Checker", `${job.id}: reused existing PR #${prData.number}`);
            return { ok: true, prNumber: prData.number, prUrl: prData.url };
        } catch { /* ignore */ }
    }

    // Create draft PR
    const bodyFile = `${nightDir}/jobs/${job.id}.pr-body.txt`;
    await writeFile(bodyFile, buildPrBody(job, card));

    const prCreateResult = await runGh(
        target, [
            "pr", "create", "--draft",
            "--repo", targetRepo, "--base", "master",
            "--head", `nighttrace/${job.id}`,
            "--title", `nighttrace(${job.id}): ${job.title || job.id}`,
            "--body-file", bodyFile,
        ], TIMEOUT_GIT
    );
    if (prCreateResult.code !== 0) {
        return { ok: false, error: `PR create failed: ${prCreateResult.stderr.trim()}` };
    }

    const prUrl = prCreateResult.stdout.trim();
    job.prUrl = prUrl;
    const prView2 = await runGh(
        target, ["pr", "view", `nighttrace/${job.id}`, "--repo", targetRepo, "--json", "number"], TIMEOUT_GIT
    );
    try {
        const prData = JSON.parse(prView2.stdout);
        job.prNumber = prData.number;
    } catch { /* ignore */ }

    await appendLog("Checker", `${job.id}: PR #${job.prNumber} created: ${prUrl}`);
    return { ok: true, prNumber: job.prNumber, prUrl };
}

/**
 * Step 6 (gate): poll SonarQube quality gate and apply merge rule.
 */
async function stepGate(
    target: string,
    job: JobState,
    nightDir: string,
    card: Record<string, unknown>
): Promise<{ ok: boolean; error?: string; status: string }> {
    const targetRepo = process.env.TARGET_REPO ?? "vitatAkhil/node-schedule";
    const sonarProjectKey = getSonarProjectKey();

    if (!job.prNumber) {
        return { ok: false, error: "no PR number", status: "failed" };
    }

    await appendLog("Checker", `${job.id}: polling quality gate for PR #${job.prNumber}`);
    const gateResult = await pollSonarGate(sonarProjectKey, job.prNumber);
    await appendLog("Checker", `${job.id}: gate status = ${gateResult.status}`);

    if (gateResult.status === "ERROR") {
        const issues = await fetchSonarIssues(sonarProjectKey, job.prNumber);
        const fixPrompt = [
            `Fix the following SonarQube issues:`, ``,
            ...issues.map(i => `- ${i}`), ``,
            `When finished and npm test passes, answer JOB DONE.`,
        ].join("\n");

        const fixPromptPath = `${nightDir}/jobs/${job.id}.gate-fix.txt`;
        await writeFile(fixPromptPath, fixPrompt);

        const fixResult = await stepFix(job, nightDir, target, `${nightDir}/jobs`);
        if (!fixResult.ok) {
            const commentBody = `NightTrace gave up. Quality gate failed: ${gateResult.details}.`;
            await runGh(target, ["pr", "comment", String(job.prNumber), "--repo", targetRepo, "--body", commentBody], TIMEOUT_GIT);
            return { ok: false, error: "gave-up: quality gate", status: "gave-up" };
        }

        const testResult = await stepTest(job, target, nightDir);
        if (!testResult.ok) {
            return { ok: false, error: "gave-up: tests fail after gate fix", status: "gave-up" };
        }

        const guardResult = await stepGuard(target, job, card);
        if (!guardResult.ok) {
            return { ok: false, error: `gave-up: guard: ${guardResult.details}`, status: "gave-up" };
        }

        await commitChanges(target, job, `nighttrace(${job.id}): gate fix for ${job.title || job.id}`);
        await stepPush(target, job, nightDir, card);

        const gateResult2 = await pollSonarGate(sonarProjectKey, job.prNumber);
        if (gateResult2.status !== "OK") {
            return { ok: false, error: "gave-up: quality gate (second check)", status: "gave-up" };
        }
    }

    if (gateResult.status === "NOT_READY") {
        return { ok: false, error: "waits for you: gate not ready", status: "waits-for-gate" };
    }

    // Gate is OK — apply merge rule
    const autoMerge = getAutoMerge();
    const riskScore = job.riskScore ?? 50;

    if (autoMerge === "off" || riskScore > 40) {
        await runGh(target, ["pr", "ready", String(job.prNumber), "--repo", targetRepo], TIMEOUT_GIT);
        const commentBody = riskScore > 40
            ? `Quality gate passed. Waits for you: risk ${riskScore} (over 40).`
            : `Quality gate passed. Waits for review (AUTO_MERGE=off).`;
        await runGh(target, ["pr", "comment", String(job.prNumber), "--repo", targetRepo, "--body", commentBody], TIMEOUT_GIT);
        return { ok: true, status: "ready-for-review" };
    }

    // low-risk mode with risk <= 40: merge
    await runGh(target, ["pr", "ready", String(job.prNumber), "--repo", targetRepo], TIMEOUT_GIT);
    const mergeResult = await runGh(
        target, ["pr", "merge", "--squash", "--delete-branch", "--repo", targetRepo, String(job.prNumber)], TIMEOUT_GIT
    );
    if (mergeResult.code !== 0) {
        return { ok: false, error: `merge failed: ${mergeResult.stderr}`, status: "ready-for-review" };
    }
    await appendLog("Checker", `${job.id}: merged!`);
    return { ok: true, status: "merged" };
}

/**
 * Commit changes on the branch.
 */
async function commitChanges(
    target: string,
    job: JobState,
    message: string
): Promise<{ ok: boolean; hash?: string; error?: string }> {
    await runCommand(target, "git", ["add", "-A"], TIMEOUT_GIT);
    const statusResult = await runCommand(target, "git", ["status", "--porcelain"], TIMEOUT_GIT);
    if (statusResult.stdout.trim().length === 0) {
        return { ok: false, error: "no change" };
    }
    const commitResult = await runCommand(target, "git", ["commit", "-m", message], TIMEOUT_GIT);
    if (commitResult.code !== 0) {
        await appendLog("Fixer", `${job.id}: NightTrace commit not needed (already committed)`);
        return { ok: true };
    }
    const hashResult = await runCommand(target, "git", ["rev-parse", "HEAD"], TIMEOUT_GIT);
    return { ok: true, hash: hashResult.stdout.trim() };
}

/** Give up: commit whatever changed and mark the job as gave-up. */
async function giveUp(
    target: string,
    job: JobState,
    reason: string
): Promise<void> {
    await commitChanges(target, job, `nighttrace(${job.id}): gave up: ${reason}`);
    job.gaveUpReason = reason;
    await appendLog("Fixer", `${job.id}: gave up: ${reason}`);
}

export function createJobsTool(nightDir: string) {
    return tool({
        name: "jobs",
        description: "Process each selected job through Fixer and Checker steps.",
        inputSchema: {},
        execute: async () => {
            const state = readState<NightState>(`${nightDir}/state.json`);
            const jobs: Record<string, JobState> = state?.jobs ?? {};
            const target = state?.target ?? process.cwd();
            const onlyJobId = state?.onlyJobId;
            const jobsDir = `${nightDir}/jobs`;
            mkdirSync(jobsDir, { recursive: true });

            await writeState(`${nightDir}/state.json`, { step: "jobs", target, jobs, onlyJobId });

            const jobIds = onlyJobId
                ? Object.keys(jobs).filter((id) => id === onlyJobId)
                : Object.keys(jobs);

            for (const jobId of jobIds) {
                const job = jobs[jobId];
                if (!job) continue;

                if (job.status === "passed" || job.status === "failed" || job.status === "gave-up"
                    || job.status === "merged" || job.status === "ready-for-review" || job.status === "waits-for-gate"
                    || job.status === "already-fixed") {
                    await appendLog("Jobs", `skip ${jobId} (done: ${job.status})`);
                    continue;
                }

                const lastStepIdx = JOB_STEPS.indexOf(job.lastStep);
                let startIdx: number;
                if (lastStepIdx >= 0) {
                    startIdx = lastStepIdx + 1;
                    const nextStep = JOB_STEPS[startIdx] || JOB_STEPS[JOB_STEPS.length - 1];
                    await appendLog("Jobs", `${jobId}: resume at ${nextStep}`);
                } else {
                    startIdx = 0;
                }

                if (startIdx > 0) job.attempts += 1;

                let jobGaveUp = false;
                let giveUpReason = "";
                const jobRecord: Record<string, unknown> = {
                    id: jobId,
                    kind: job.kind,
                    title: job.title,
                    riskScore: job.riskScore,
                    files: job.files,
                    status: job.status,
                    steps: [],
                    rounds: [],
                    testResults: [],
                };

                for (let i = Math.max(0, startIdx); i < JOB_STEPS.length; i++) {
                    const step = JOB_STEPS[i];
                    await appendLog("Jobs", `${jobId}: step ${step}`);
                    const card = readJobCard(nightDir, jobId);

                    if (step === "branch") {
                        const result = await stepBranch(target, job);
                        if (!result.ok) {
                            job.status = "gave-up"; jobGaveUp = true;
                            giveUpReason = result.error ?? "branch failed"; break;
                        }
                    } else if (step === "fix") {
                        const result = await stepFix(job, nightDir, target, jobsDir);
                        jobRecord.rounds = result.rounds;
                        if (!result.ok) {
                            job.status = "gave-up"; jobGaveUp = true;
                            giveUpReason = result.error ?? "fix failed"; break;
                        }
                        const commitResult = await commitChanges(target, job, `nighttrace(${jobId}): ${job.title}`);
                        if (!commitResult.ok && commitResult.error === "no change") {
                            if (job.kind === "issue-fix") {
                                job.status = "already-fixed";
                                job.gaveUpReason = "no change needed (already fixed)";
                                await appendLog("Fixer", `${jobId}: already fixed`); break;
                            }
                            job.status = "gave-up"; jobGaveUp = true;
                            giveUpReason = "no change"; break;
                        }
                        jobRecord.commitHash = commitResult.hash;
                    } else if (step === "test") {
                        const result = await stepTest(job, target, nightDir);
                        jobRecord.testResults = result.testResults;
                        if (!result.ok) {
                            const fixResult = await stepFix(job, nightDir, target, jobsDir);
                            if (!fixResult.ok) {
                                job.status = "gave-up"; jobGaveUp = true;
                                giveUpReason = "tests fail"; break;
                            }
                            const commitResult = await commitChanges(target, job, `nighttrace(${jobId}): ${job.title} (fix 2)`);
                            if (!commitResult.ok && commitResult.error === "no change") {
                                job.status = "gave-up"; jobGaveUp = true;
                                giveUpReason = "no change"; break;
                            }
                            jobRecord.commitHash = commitResult.hash;
                            const testResult2 = await stepTest(job, target, nightDir);
                            jobRecord.testResults = testResult2.testResults;
                            if (!testResult2.ok) {
                                job.status = "gave-up"; jobGaveUp = true;
                                giveUpReason = "tests fail"; break;
                            }
                        }
                    } else if (step === "guard") {
                        const guardResult = await stepGuard(target, job, card);
                        jobRecord.guardDetails = guardResult.details;
                        if (!guardResult.ok) {
                            job.status = "gave-up"; jobGaveUp = true;
                            giveUpReason = `guard: ${guardResult.details}`; break;
                        }
                    } else if (step === "push") {
                        const pushResult = await stepPush(target, job, nightDir, card);
                        jobRecord.prNumber = pushResult.prNumber;
                        jobRecord.prUrl = pushResult.prUrl;
                        if (!pushResult.ok) {
                            job.status = "gave-up"; jobGaveUp = true;
                            giveUpReason = `push: ${pushResult.error}`; break;
                        }
                    } else if (step === "gate") {
                        const gateResult = await stepGate(target, job, nightDir, card);
                        job.status = gateResult.status;
                        if (gateResult.status === "gave-up") {
                            jobGaveUp = true; giveUpReason = gateResult.error ?? "quality gate"; break;
                        }
                    }

                    job.lastStep = step;
                    jobRecord.steps = jobRecord.steps || [];
                    (jobRecord.steps as string[]).push(step);
                    await writeState(`${nightDir}/state.json`, { step: "jobs", target, jobs, onlyJobId });
                }

                // Bug D: Write final status into the job record
                if (jobGaveUp && job.status !== "already-fixed") {
                    await giveUp(target, job, giveUpReason);
                    job.status = "gave-up";
                }
                jobRecord.status = job.status;

                await writeFile(`${jobsDir}/${jobId}.job.json`, JSON.stringify(jobRecord, null, 2));
                await writeState(`${nightDir}/state.json`, { step: "jobs", target, jobs, onlyJobId });
                await runCommand(target, "git", ["checkout", "master"], TIMEOUT_GIT);
                await sleep(500);
            }

            await writeState(`${nightDir}/state.json`, { step: "jobs", target, jobs, onlyJobId });
            await writeFile(`${nightDir}/jobs.json`, JSON.stringify({ processed: Object.keys(jobs).length, jobs }));
            await appendLog("Jobs", "All jobs processed");
            return { status: "ok" };
        },
    });
}


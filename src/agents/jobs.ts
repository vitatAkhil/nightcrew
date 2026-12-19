/**
 * Jobs agent — processes each job (Fixer + Checker steps).
 * Saves state.json after every step so a kill mid-job restarts at that step.
 * On resume it logs "<job-id>: resume at <step>".
 * Counts attempts per job, not per step.
 */
import { tool } from "@future-agi/omega-core";
import { CommandSubagentRunner, createShellSubagentProfile, InMemoryTraceSink, LocalSandbox, FileTraceSink } from "@future-agi/omega-core";
import { writeFile } from "node:fs/promises";
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { appendLog } from "../log.js";
import { readState, writeState } from "../state.js";
import { runCommand } from "../run.js";
import { findTirion, findGit, findNpm, findGh, isForkRemote } from "../tools.js";

/**
 * Count how many of the given job IDs have a status that is empty, "queued" or "in-progress".
 */
export function countWorkJobs(jobs: Record<string, any>, jobIds: string[]): number {
  return jobIds.filter(jobId => {
    const job = jobs[jobId];
    return !job.status || job.status === "queued" || job.status === "in-progress";
  }).length;
}

/**
 * Determine if a fix should be held before merging based on changes made.
 * @param numstat - Output of `git diff master...HEAD --numstat` (lines "added<TAB>deleted<TAB>path")
 * @param packageJsonDiff - Output of `git diff master...HEAD -- package.json`
 * @returns A reason for holding the merge, or undefined if it's safe to merge
 */
export function mergeHoldReason(numstat: string, packageJsonDiff: string): string | undefined {
  // Rule 1: if any path starts with "test/", return "the fix also changes tests"
  const lines = numstat.trim().split("\n").filter(Boolean);
  if (lines.some(line => line.split("\t")[2]?.startsWith("test/"))) {
    return "the fix also changes tests";
  }

  // Rule 2: add up added + deleted over all paths except package-lock.json
  let total = 0;
  for (const line of lines) {
    const parts = line.split("\t");
    if (parts.length >= 3 && parts[2] !== "package-lock.json") {
      const added = Number.parseInt(parts[0], 10) || 0;
      const deleted = Number.parseInt(parts[1], 10) || 0;
      total += added + deleted;
    }
  }
  
  if (total > 15) {
    return `big change: ${total} lines`;
  }

  // Rule 3: check for major version updates in package.json
  const pkgLines = packageJsonDiff.trim().split("\n").filter(Boolean);
  const removedLines = pkgLines.filter(line => line.startsWith("-")); 
  const addedLines = pkgLines.filter(line => line.startsWith("+"));

  // Find matching packages between removed and added lines
  for (const removed of removedLines) {
    const removedMatch = removed.match(/"([^"]+)"\s*:\s*["']?\^?(\d+)\.\d+\.\d+["']?/);
    if (!removedMatch) continue;
    
    const removedName = removedMatch[1];
    const removedVersion = Number.parseInt(removedMatch[2], 10);

    for (const added of addedLines) {
      const addedMatch = added.match(/"([^"]+)"\s*:\s*["']?\^?(\d+)\.\d+\.\d+["']?/);
      if (!addedMatch || addedMatch[1] !== removedName) continue;
      
      const addedVersion = Number.parseInt(addedMatch[2], 10);
      
      if (removedVersion !== addedVersion) {
        return `major version update: ${removedName} ${removedVersion} to ${addedVersion}`;
      }
    }
  }

  // If no conditions met, it's safe to merge
  return undefined;
}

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
    lastSessionId?: string;
    lastTirionMessage?: string;
    testResultsData?: TestResultData[];
    omegaTirionResults?: OmegaTirionResult[];
    holdReason?: string;
}

interface TestResultData {
    run: number;
    passed: boolean;
    output: string;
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

/** Get gate wait settings from env. */
function getGateMaxMs(): number {
    return Number.parseInt(process.env.NIGHTTRACE_GATE_MAX_MS ?? "900000", 10);
}

function getGatePollMs(): number {
    return Number.parseInt(process.env.NIGHTTRACE_GATE_POLL_MS ?? "30000", 10);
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

/** Get the SonarQube host URL (default: sonarcloud.io). */
function getSonarHost(): string {
    return process.env.SONAR_HOST_URL ?? "https://sonarcloud.io";
}

/** Get the model provider from env. */
function getModelProvider(): string {
    return process.env.MODEL_PROVIDER ?? "ollama";
}

/** Get the model name from env. */
function getModelName(): string {
    return process.env.MODEL_NAME ?? "qwen3.6:27b";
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
export async function runGh(
    cwd: string,
    args: string[],
    timeoutMs = 30_000
): Promise<{ code: number; stdout: string; stderr: string }> {
    const ghPath = findGh();
    if (!ghPath) {
        return { code: 127, stdout: "", stderr: "gh binary not found" };
    }
    const result = await runCommand(ghPath, args, { cwd, timeout: timeoutMs });
    return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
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
 * Returns { status: "OK" | "ERROR" | "NOT_READY"; details?: string; notFound?: boolean }.
 * Accepts a fetchFn parameter for testability (default: global fetch).
 */
export async function pollSonarGate(
    sonarProjectKey: string,
    prNumber: number,
    maxWaitMs?: number,
    fetchFn?: typeof fetch
): Promise<{ status: "OK" | "ERROR" | "NOT_READY"; details?: string; notFound?: boolean }> {
    const f = fetchFn ?? fetch;
    const host = getSonarHost();
    const url = `${host}/api/qualitygates/project_status?projectKey=${sonarProjectKey}&pullRequest=${prNumber}`;
    const headers: Record<string, string> = { "Accept": "application/json" };
    const token = getSonarToken();
    if (token) {
        headers["Authorization"] = `Bearer ${token}`;
    }

    const effectiveMax = maxWaitMs ?? getGateMaxMs();
    const pollInterval = getGatePollMs();
    const endTime = Date.now() + effectiveMax;
    let notFoundCount = 0;

    while (Date.now() < endTime) {
        try {
            // Bound per-fetch timeout to remaining poll budget so unreachable
            // hosts don't burn the whole gate window on a single request.
            const remaining = endTime - Date.now();
            const fetchTimeout = Math.min(10_000, Math.max(0, remaining));
            const resp = await f(url, { headers, signal: AbortSignal.timeout(fetchTimeout) });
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
            // If no projectStatus at all, PR may not be analysed
            if (!body.projectStatus) {
                notFoundCount++;
            }
            await sleep(pollInterval);
        } catch {
            notFoundCount++;
            await sleep(pollInterval);
        }
    }

    if (notFoundCount > 0) {
        return { status: "NOT_READY", notFound: true };
    }
    return { status: "NOT_READY" };
}

/**
 * Fetch new SonarQube issues on a pull request.
 * Accepts a fetchFn parameter for testability (default: global fetch).
 */
export async function fetchSonarIssues(
    sonarProjectKey: string,
    prNumber: number,
    fetchFn?: typeof fetch
): Promise<string[]> {
    const f = fetchFn ?? fetch;
    const host = getSonarHost();
    const url = `${host}/api/issues/search?componentKeys=${sonarProjectKey}&pullRequest=${prNumber}&resolved=false`;
    const headers: Record<string, string> = { "Accept": "application/json" };
    const token = getSonarToken();
    if (token) {
        headers["Authorization"] = `Bearer ${token}`;
    }

    try {
        const resp = await f(url, { headers, signal: AbortSignal.timeout(5_000) });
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
    const gitPath = findGit();
    if (!gitPath) return { ok: false, error: "git binary not found" };

    // Check if target is clean
    const statusResult = await runCommand(gitPath, ["status", "--porcelain"], { cwd: target, timeout: TIMEOUT_GIT });
    if (statusResult.stdout.trim().length > 0) {
        return { ok: false, error: "target not clean" };
    }

    // Checkout master
    await runCommand(gitPath, ["checkout", "master"], { cwd: target, timeout: TIMEOUT_GIT });
    // Pull latest
    const pullResult = await runCommand(gitPath, ["pull", "--ff-only", "origin", "master"], { cwd: target, timeout: TIMEOUT_GIT });
    if (pullResult.exitCode !== 0) {
        return { ok: false, error: `git pull failed: ${pullResult.stderr.trim()}` };
    }
    // Create branch
    await runCommand(gitPath, ["checkout", "-B", `nighttrace/${job.id}`], { cwd: target, timeout: TIMEOUT_GIT });
    return { ok: true };
}

/**
 * Build the tirion command arguments for one round.
 * Round 1: ["--prompt", "@<prompt file>", "--cd", target, ...].
 * Later rounds: ["--resume", sessionId, "--prompt", <message>, "--cd", target, ...].
 */
export function buildTirionArgs(opts: {
    promptArg: string;
    session?: string;
    target: string;
    provider: string;
    model: string;
    resultFile: string;
    timeoutSeconds: number;
}): string[] {
    const args: string[] = [];
    if (opts.session) {
        args.push("--resume", opts.session);
    }
    args.push(
        "--prompt", opts.promptArg,
        "--cd", opts.target,
        "--build-provider-profile", opts.provider,
        "--build-base-model", opts.model,
        "--format", "result-json",
        "--result-file", opts.resultFile,
        "--timeout", String(opts.timeoutSeconds),
    );
    return args;
}

/**
 * Omega result snapshot for a single Tirion round, saved in the job record.
 */
interface OmegaTirionResult {
    status: string;
    exitCode: number;
    durationMs: number;
    summary: string;
}

/**
 * Step 2: Fix — run Tirion to implement the change through Omega's CommandSubagentRunner.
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
    jobsDir: string,
    promptOverride?: string,
    deps?: { trace?: FileTraceSink }
): Promise<{ ok: boolean; error?: string; rounds: TirionRound[]; finalMessage?: string }> {
    const rounds: TirionRound[] = [];
    const omegaResults: OmegaTirionResult[] = [];
    const maxRounds = 4;
    const totalTimeoutMs = 30 * 60 * 1000; // 30 minutes total per job
    const tirionPath = findTirion();
    if (!tirionPath) {
        return { ok: false, error: "tirion binary not found", rounds };
    }
    const modelProvider = getModelProvider();
    const modelName = getModelName();

    // Ensure node_modules exists
    const npmPath = findNpm();
    if (existsSync(`${target}/package.json`) && !hasNodeModules(target) && npmPath) {
        await appendLog("Fixer", `${job.id}: running npm install`);
        const npmResult = await runCommand(npmPath, ["install"], { cwd: target, timeout: TIMEOUT_NPM });
        if (npmResult.exitCode !== 0) {
            await appendLog("Fixer", `${job.id}: npm install failed, continuing`);
        }
    }

    // For package jobs, install the new version
    if (job.kind === "package-update" && npmPath) {
        try {
            const cardPath = `${jobsDir}/${job.id}.json`;
            const cardContent = JSON.parse(readFileSync(cardPath, "utf8"));
            const pkg = cardContent.package as string | undefined;
            const version = cardContent.version as string | undefined;
            if (pkg && version) {
                await appendLog("Fixer", `${job.id}: installing ${pkg}@${version}`);
                const npmResult = await runCommand(npmPath, ["install", `${pkg}@${version}`], { cwd: target, timeout: TIMEOUT_NPM });
                if (npmResult.exitCode !== 0) {
                    return { ok: false, error: "gave-up: npm install failed", rounds };
                }
            }
        } catch {
            // ignore
        }
    }

    // Write the prompt file (or use override)
    const promptPath = `${nightDir}/jobs/${job.id}.prompt.txt`;
    const promptContent = promptOverride ?? buildTirionPrompt(job.id, nightDir, target);
    await writeFile(promptPath, promptContent);

    let currentSessionId: string | undefined = job.lastSessionId;
    const startTime = Date.now();

    // Build Omega sandbox & profile once per round
    const sandbox = new LocalSandbox({ mode: "local", root: target, inheritEnv: true });

    for (let round = 1; round <= maxRounds; round++) {
        // Check total timeout
        if (Date.now() - startTime >= totalTimeoutMs) {
            return { ok: false, error: "timeout", rounds };
        }

        const resultFile = `${nightDir}/jobs/${job.id}.tirion.${round}.json`;

        // Pass only the seconds still left of the job's 30 minutes
        const remainingSeconds = Math.floor((totalTimeoutMs - (Date.now() - startTime)) / 1000);

        // Build the tirion command arguments as a list
        const promptArg = currentSessionId
            ? (promptOverride ?? "Continue with the job now, using tools. When it is finished and npm test passes, answer JOB DONE.")
            : `@${promptPath}`;
        const args = buildTirionArgs({
            promptArg,
            session: currentSessionId,
            target,
            provider: modelProvider,
            model: modelName,
            resultFile,
            timeoutSeconds: remainingSeconds,
        });

        await appendLog("Fixer", `${job.id}: round ${round}`);

        // Build Omega profile for this round
        const tirionProfile = createShellSubagentProfile({
            id: `tirion-${job.id}-round-${round}`,
            name: "Tirion CLI",
            command: tirionPath,
            args,
            timeoutMs: TIMEOUT_TIRION,
        });

        // Retry logic for exit code 75
        let retryCount = 0;
        const maxRetries = 3;
        let exitCode: number | null = null;

        while (retryCount <= maxRetries) {
            const trace = new InMemoryTraceSink();
            const roundStart = Date.now();
            const childResult = await new CommandSubagentRunner().run({
                task: promptContent,
                profile: tirionProfile,
                sandbox,
                trace,
                parent: { agentId: "Fixer" },
            });
            exitCode = childResult.exitCode;

            // Save Omega result
            omegaResults.push({
                status: childResult.status,
                exitCode,
                durationMs: Date.now() - roundStart,
                summary: (childResult.stdout || "").trim().slice(0, 200),
            });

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
        // Exit 2 (usage error) cannot be fixed by retrying
        if (exitCode === 2) {
            return { ok: false, error: `Tirion exit ${exitCode} (usage error)`, rounds };
        }
        // Exit 1 (runtime/stream error): if we got a session id, resume from it
        if (exitCode === 1 && currentSessionId) {
            try {
                const resultContent = JSON.parse(readFileSync(resultFile, "utf8"));
                const errLine = (resultContent.error || "").split("\n")[0];
                await appendLog("Fixer", `${job.id}: exit code 1 (${errLine}), resuming`);
                // continue to next round
            } catch {
                // no result file at all — continue if more rounds
            }
        }
        if (exitCode !== 0 && exitCode !== 75 && exitCode !== 1) {
            return { ok: false, error: `Tirion exit ${exitCode}`, rounds };
        }
    }

    // Save last session id for send-back
    job.lastSessionId = currentSessionId;
    job.omegaTirionResults = omegaResults;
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
    const npmPath = findNpm();

    // Skip npm test when there's no package.json
    if (!existsSync(`${target}/package.json`)) {
        await appendLog("Fixer", `${job.id}: no package.json, skipping tests`);
        return { ok: true, testResults };
    }

    if (!npmPath) {
        return { ok: false, testResults };
    }

    for (let run = 1; run <= 3; run++) {
        const result = await runCommand(npmPath, ["test"], { cwd: target, timeout: TIMEOUT_NPM });
        const passed = result.exitCode === 0;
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
    const gitPath = findGit();
    if (!gitPath) return { ok: false, details: "git binary not found" };

    const diffResult = await runCommand(
        gitPath, ["diff", "master...HEAD", "--name-status"], { cwd: target, timeout: TIMEOUT_GIT }
    );
    if (diffResult.exitCode !== 0) {
        return { ok: false, details: `guard: diff failed: ${diffResult.stderr}` };
    }

    const lines = diffResult.stdout.trim().split("\n").filter(Boolean);
    interface DiffEntry { status: string; path: string }
    const entries: DiffEntry[] = [];
    for (const line of lines) {
        // S8786 fix: split on first tab instead of regex
        const tabIdx = line.indexOf("\t");
        if (tabIdx > 0) {
            entries.push({ status: line.slice(0, tabIdx), path: line.slice(tabIdx + 1) });
        }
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
            "sh", ["-c", "grep -r -c 'test(\\|t\\.test(' test/ 2>/dev/null | awk -F: '{s+=$NF} END {print s+0}'"],
            { cwd: target, timeout: TIMEOUT_GIT }
        );
        const jobCount = Number.parseInt(jobCountResult.stdout.trim(), 10) || 0;

        await runCommand(gitPath, ["stash", "--include-untracked"], { cwd: target, timeout: TIMEOUT_GIT });
        await runCommand(gitPath, ["checkout", "master"], { cwd: target, timeout: TIMEOUT_GIT });
        const masterCountResult = await runCommand(
            "sh", ["-c", "grep -r -c 'test(\\|t\\.test(' test/ 2>/dev/null | awk -F: '{s+=$NF} END {print s+0}'"],
            { cwd: target, timeout: TIMEOUT_GIT }
        );
        const masterCount = Number.parseInt(masterCountResult.stdout.trim(), 10) || 0;
        await runCommand(gitPath, ["checkout", "-"], { cwd: target, timeout: TIMEOUT_GIT });
        await runCommand(gitPath, ["stash", "pop"], { cwd: target, timeout: TIMEOUT_GIT });

        if (jobCount < masterCount) {
            reasons.push(`fewer test cases: ${jobCount} vs ${masterCount} on master`);
        }
    }

    // c. Check for .skip( or .only( added
    for (const p of entries.filter(e => e.status === "M").map(e => e.path)) {
        const diff = await runCommand(gitPath, ["diff", "master...HEAD", p], { cwd: target, timeout: TIMEOUT_GIT });
        if (/\+[^+]*\.skip\(|\+[^+]*\.only\(/.test(diff.stdout)) {
            reasons.push(`.skip( or .only( added in ${p}`);
        }
    }

    // d. Check for package.json scripts or .github/ changed
    if (entries.some(e => e.path === "package.json")) {
        const pkgDiff = await runCommand(gitPath, ["diff", "master...HEAD", "package.json"], { cwd: target, timeout: TIMEOUT_GIT });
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

    // Call mergeHoldReason to check for additional hold conditions
    const numstatResult = await runCommand(
        gitPath, ["diff", "master...HEAD", "--numstat"], { cwd: target, timeout: TIMEOUT_GIT }
    );
    if (numstatResult.exitCode !== 0) {
        return { ok: false, details: `guard: numstat failed: ${numstatResult.stderr}` };
    }
    
    const pkgJsonDiff = await runCommand(
        gitPath, ["diff", "master...HEAD", "--", "package.json"], { cwd: target, timeout: TIMEOUT_GIT }
    );
    if (pkgJsonDiff.exitCode !== 0) {
        return { ok: false, details: `guard: package.json diff failed: ${pkgJsonDiff.stderr}` };
    }

    const holdReason = mergeHoldReason(numstatResult.stdout, pkgJsonDiff.stdout);
    if (holdReason) job.holdReason = holdReason;

    if (reasons.length > 0) return { ok: false, details: reasons.join("; ") };
    return { ok: true, details: "all checks passed" };
}

/** Build the PR body text from real data. */
function buildPrBody(
    job: JobState,
    card: Record<string, unknown>,
    testResults: TestResult[],
    guardDetails: string,
    diffStat: string,
    tirionFinalMessage: string
): string {
    const testSummary = testResults.length > 0
        ? testResults.map(tr => `Run ${tr.run}: ${tr.passed ? "passed" : "failed"}`).join("\n")
        : "(no tests)";

    const tirionTail = tirionFinalMessage.length > 800
        ? "..." + tirionFinalMessage.slice(-800)
        : tirionFinalMessage;

    return [
        `## NightTrace Job: ${job.id}`,
        ``,
        `**Title:** ${job.title || job.id}`,
        `**Kind:** ${card.kind || job.kind}`,
        `**Risk Score:** ${job.riskScore ?? "unknown"}`,
        ``,
        card.instructions ? `### What was picked\n${card.instructions}` : "",
        ``,
        `### Changes`,
        `\`\`\``,
        diffStat || "(no diff stat)",
        `\`\`\``,
        ``,
        `### Guard result`,
        guardDetails || "unknown",
        ``,
        `### Test results`,
        testSummary,
        ``,
        `### Tirion final message`,
        `\`\`\``,
        tirionTail || "(no message)",
        `\`\`\``,
        ``,
        `---\n*Created by NightTrace automation*`,
    ].join("\n");
}

/**
 * Step 5 (push): push branch and open DRAFT pull request on fork.
 */
async function stepPush(
    target: string,
    job: JobState,
    nightDir: string,
    card: Record<string, unknown>,
    testResults: TestResult[],
    guardDetails: string,
    diffStat: string,
    tirionFinalMessage: string
): Promise<{ ok: boolean; error?: string; prNumber?: number; prUrl?: string }> {
    const gitPath = findGit();
    if (!gitPath) return { ok: false, error: "git binary not found" };

    const pushResult = await runCommand(
        gitPath, ["push", "--force-with-lease", "origin", `nighttrace/${job.id}`],
        { cwd: target, timeout: TIMEOUT_GIT }
    );
    if (pushResult.exitCode !== 0) {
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
    await writeFile(bodyFile, buildPrBody(job, card, testResults, guardDetails, diffStat, tirionFinalMessage));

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
 * Wait until the PR in SonarCloud shows the expected commit sha.
 * Polls the project_pull_requests/list API until the PR entry has
 * commit.sha equal to expectedSha, or the max wait expires.
 * Returns true when the sha is found (gate may now be read), false on timeout.
 */
async function waitForNewCommit(
    sonarProjectKey: string,
    prNumber: number,
    expectedSha: string,
    maxWaitMs: number,
    pollMs: number,
    fetchFn: typeof fetch
): Promise<boolean> {
    const host = getSonarHost();
    const url = `${host}/api/project_pull_requests/list?project=${sonarProjectKey}`;
    const headers: Record<string, string> = { "Accept": "application/json" };
    const token = getSonarToken();
    if (token) {
        headers["Authorization"] = `Bearer ${token}`;
    }

    const endTime = Date.now() + maxWaitMs;
    while (Date.now() < endTime) {
        try {
            const resp = await fetchFn(url, { headers });
            const body = await resp.json() as any;
            const prs = body.pullRequests || [];
            for (const pr of prs) {
                if (Number(pr.key) === prNumber && pr.commit?.sha === expectedSha) {
                    return true;
                }
            }
        } catch {
            // network error, keep polling
        }
        await sleep(pollMs);
    }
    return false;
}

/**
 * Step 6 (gate): poll SonarQube quality gate and apply merge rule.
 */
async function stepGate(
    target: string,
    job: JobState,
    nightDir: string,
    card: Record<string, unknown>,
    testResults: TestResult[],
    guardDetails: string,
    diffStat: string,
    tirionFinalMessage: string,
    fetchFn?: typeof fetch,
    trace?: FileTraceSink
): Promise<{ ok: boolean; error?: string; status: string }> {
    const targetRepo = process.env.TARGET_REPO ?? "vitatAkhil/node-schedule";
    const sonarProjectKey = getSonarProjectKey();

    if (!job.prNumber) {
        return { ok: false, error: "no PR number", status: "failed" };
    }

    // Get the pushed commit sha so we wait for the right analysis
    const gitPath = findGit();
    let pushedSha = "";
    if (gitPath) {
        const shaResult = await runCommand(gitPath, ["rev-parse", "HEAD"], { cwd: target, timeout: TIMEOUT_GIT });
        pushedSha = shaResult.stdout.trim();
    }

    // Wait for SonarCloud to analyze the pushed commit
    if (pushedSha) {
        await appendLog("Checker", `${job.id}: waiting for commit ${pushedSha.slice(0, 7)} in SonarCloud`);
        const found = await waitForNewCommit(
            sonarProjectKey, job.prNumber, pushedSha,
            getGateMaxMs(), getGatePollMs(),
            fetchFn ?? fetch
        );
        if (!found) {
            await appendLog("Checker", `${job.id}: commit sha never appeared — waits for you`);
            return { ok: false, error: "waits for you: commit not analysed yet", status: "waits-for-gate" };
        }
    }

    await appendLog("Checker", `${job.id}: polling quality gate for PR #${job.prNumber}`);
    const gateResult = await pollSonarGate(sonarProjectKey, job.prNumber, undefined, fetchFn);
    await appendLog("Checker", `${job.id}: gate status = ${gateResult.status}`);

    if (gateResult.status === "ERROR") {
        const issues = await fetchSonarIssues(sonarProjectKey, job.prNumber, fetchFn);
        const fixPrompt = [
            `Fix the following SonarQube issues:`, ``,
            ...issues.map(i => `- ${i}`), ``,
            `When finished and npm test passes, answer JOB DONE.`,
        ].join("\n");

        const fixPromptPath = `${nightDir}/jobs/${job.id}.gate-fix.txt`;
        await writeFile(fixPromptPath, fixPrompt);

        // Resume the last Tirion session with the gate-fix prompt
        const fixResult = await stepFix(job, nightDir, target, `${nightDir}/jobs`, fixPrompt);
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
        await stepPush(target, job, nightDir, card, testResult.testResults, guardResult.details ?? "", diffStat, fixResult.finalMessage ?? "");

        // After re-push, get the new sha and wait for it
        let newSha = "";
        if (gitPath) {
            const shaResult2 = await runCommand(gitPath, ["rev-parse", "HEAD"], { cwd: target, timeout: TIMEOUT_GIT });
            newSha = shaResult2.stdout.trim();
        }
        if (newSha) {
            const found = await waitForNewCommit(
                sonarProjectKey, job.prNumber, newSha,
                getGateMaxMs(), getGatePollMs(),
                fetchFn ?? fetch
            );
            if (!found) {
                return { ok: false, error: "waits for you: gate not ready (second check)", status: "waits-for-gate" };
            }
        }

        const gateResult2 = await pollSonarGate(sonarProjectKey, job.prNumber, undefined, fetchFn);
        if (gateResult2.status === "OK") {
            // proceed to merge rule below
        } else if (gateResult2.status === "NOT_READY") {
            // second check not ready -> waits for you
            return { ok: false, error: "waits for you: gate not ready (second check)", status: "waits-for-gate" };
        } else {
            return { ok: false, error: "gave-up: quality gate (second check)", status: "gave-up" };
        }
    }

    if (gateResult.status === "NOT_READY") {
        if (gateResult.notFound) {
            const reason = `SonarQube never analysed PR #${job.prNumber}: check that the SonarQube Cloud GitHub app can see vitatAkhil/node-schedule`;
            await appendLog("Checker", `${job.id}: ${reason}`);
            return { ok: false, error: reason, status: "waits-for-gate" };
        }
        return { ok: false, error: "waits for you: gate not ready", status: "waits-for-gate" };
    }

    // Gate is OK — apply merge rule
    const autoMerge = getAutoMerge();
    const riskScore = job.riskScore ?? 50;

    if (autoMerge === "off" || riskScore > 40 || job.holdReason) {
        await runGh(target, ["pr", "ready", String(job.prNumber), "--repo", targetRepo], TIMEOUT_GIT);
        const commentBody = riskScore > 40
            ? `Quality gate passed. Waits for you: risk ${riskScore} (over 40).`
            : job.holdReason
                ? `Quality gate passed. Waits for you: ${job.holdReason}.`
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
    const gitPath = findGit();
    if (!gitPath) return { ok: false, error: "git binary not found" };

    await runCommand(gitPath, ["add", "-A"], { cwd: target, timeout: TIMEOUT_GIT });
    const statusResult = await runCommand(gitPath, ["status", "--porcelain"], { cwd: target, timeout: TIMEOUT_GIT });
    if (statusResult.stdout.trim().length === 0) {
        return { ok: false, error: "no change" };
    }
    const commitResult = await runCommand(gitPath, ["commit", "-m", message], { cwd: target, timeout: TIMEOUT_GIT });
    if (commitResult.exitCode !== 0) {
        await appendLog("Fixer", `${job.id}: NightTrace commit not needed (already committed)`);
        return { ok: true };
    }
    const hashResult = await runCommand(gitPath, ["rev-parse", "HEAD"], { cwd: target, timeout: TIMEOUT_GIT });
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

export function createJobsTool(nightDir: string, deps?: { fetch?: typeof fetch }) {
    return tool({
        name: "jobs",
        description: "Process each selected job through Fixer and Checker steps.",
        inputSchema: {},
        execute: async () => {
            const fetchFn = deps?.fetch;
            const state = readState<NightState>(`${nightDir}/state.json`);
            const jobs: Record<string, JobState> = state?.jobs ?? {};
            if (!state?.target) {
                throw new Error("no target in state.json");
            }
            const target = state.target;
            const onlyJobId = state?.onlyJobId;
            const jobsDir = `${nightDir}/jobs`;
            mkdirSync(jobsDir, { recursive: true });

            await writeState(`${nightDir}/state.json`, { step: "jobs", target, jobs, onlyJobId });

            // Safety check: the target's origin must be a fork.  
            // Fail closed — if git fails, the URL is empty, or isForkRemote
            // refuses it, every queued job gives up.
            let originUrl = "";
            try {
                const gitPath = findGit();
                if (gitPath) {
                    const result = await runCommand(gitPath, ["config", "--get", "remote.origin.url"], { cwd: target, timeout: 10_000 });
                    originUrl = result.stdout.trim();
                }
            } catch {
                // git failed — fail closed below
            }

            if (!originUrl || !isForkRemote(originUrl)) {
                await appendLog("Jobs", `target ${target} is not the fork (origin ${originUrl || "none"})`);
                for (const jobId of Object.keys(jobs)) {
                    const j = jobs[jobId];
                    if (j.status === "queued" || j.status === "in-progress" || !j.status) {
                        j.status = "gave-up";
                        j.gaveUpReason = `target ${target} is not the fork (origin ${originUrl || "none"})`;
                        const jobFile = `${jobsDir}/${jobId}.json`;
                        await writeFile(jobFile, JSON.stringify(j, null, 2));
                    }
                }
                await writeState(`${nightDir}/state.json`, { step: "jobs", target, jobs, onlyJobId });
                return { status: "fork-check-failed", jobCount: 0 };
            }

            const jobIds = onlyJobId
                ? Object.keys(jobs).filter((id) => id === onlyJobId)
                : Object.keys(jobs);

            // Count jobs that are queued or in-progress
            const jobCount = countWorkJobs(jobs, jobIds);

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

                // Track accumulated data for PR body
                let accumulatedTestResults: TestResult[] = [];
                let accumulatedGuardDetails = "";
                let accumulatedTirionMessage = "";
                let accumulatedDiffStat = "";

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
                        jobRecord.omegaResults = job.omegaTirionResults;
                        if (!result.ok) {
                            job.status = "gave-up"; jobGaveUp = true;
                            giveUpReason = result.error ?? "fix failed"; break;
                        }
                        accumulatedTirionMessage = result.finalMessage ?? "";
                        const commitResult = await commitChanges(target, job, `nighttrace(${jobId}): ${job.title}`);
                        if (!commitResult.ok && commitResult.error === "no change") {
                            if (job.kind === "issue-fix") {
                                job.status = "already-fixed";
                                job.gaveUpReason = "Tirion made no change";
                                await appendLog("Fixer", `${jobId}: Tirion made no change; the SonarQube issue stays open`); break;
                            }
                            job.status = "gave-up"; jobGaveUp = true;
                            giveUpReason = "no change"; break;
                        }
                        jobRecord.commitHash = commitResult.hash;
                    } else if (step === "test") {
                        const result = await stepTest(job, target, nightDir);
                        jobRecord.testResults = result.testResults;
                        accumulatedTestResults = result.testResults;
                        if (!result.ok) {
                            // Send back to Tirion with --resume and last 40 lines of test output
                            const lastFail = result.testResults.find(tr => !tr.passed);
                            const testOutputLines = lastFail
                                ? lastFail.output.split("\n").slice(-40).join("\n")
                                : "Tests failed";
                            const sendBackPrompt = `Tests failed. Last output:\n${testOutputLines}\nFix the issue and run npm test. When it passes, answer JOB DONE.`;
                            const fixResult = await stepFix(job, nightDir, target, jobsDir, sendBackPrompt);
                            jobRecord.omegaResults = job.omegaTirionResults;
                            if (!fixResult.ok) {
                                job.status = "gave-up"; jobGaveUp = true;
                                giveUpReason = "tests fail"; break;
                            }
                            accumulatedTirionMessage = fixResult.finalMessage ?? accumulatedTirionMessage;
                            const commitResult = await commitChanges(target, job, `nighttrace(${jobId}): ${job.title} (fix 2)`);
                            if (!commitResult.ok && commitResult.error === "no change") {
                                job.status = "gave-up"; jobGaveUp = true;
                                giveUpReason = "no change"; break;
                            }
                            jobRecord.commitHash = commitResult.hash;
                            const testResult2 = await stepTest(job, target, nightDir);
                            jobRecord.testResults = testResult2.testResults;
                            accumulatedTestResults = testResult2.testResults;
                            if (!testResult2.ok) {
                                job.status = "gave-up"; jobGaveUp = true;
                                giveUpReason = "tests fail"; break;
                            }
                        }
                    } else if (step === "guard") {
                        const guardResult = await stepGuard(target, job, card);
                        jobRecord.guardDetails = guardResult.details;
                        accumulatedGuardDetails = guardResult.details ?? "";
                        if (!guardResult.ok) {
                            job.status = "gave-up"; jobGaveUp = true;
                            giveUpReason = `guard: ${guardResult.details}`; break;
                        }
                    } else if (step === "push") {
                        // Get diff stat before push
                        const gitPath = findGit();
                        if (gitPath) {
                            const diffStatResult = await runCommand(
                                gitPath, ["diff", "master...HEAD", "--stat"],
                                { cwd: target, timeout: TIMEOUT_GIT }
                            );
                            accumulatedDiffStat = diffStatResult.stdout.trim();
                        }
                        const pushResult = await stepPush(target, job, nightDir, card, accumulatedTestResults, accumulatedGuardDetails, accumulatedDiffStat, accumulatedTirionMessage);
                        jobRecord.prNumber = pushResult.prNumber;
                        jobRecord.prUrl = pushResult.prUrl;
                        if (!pushResult.ok) {
                            job.status = "gave-up"; jobGaveUp = true;
                            giveUpReason = `push: ${pushResult.error}`; break;
                        }
                    } else if (step === "gate") {
                        const gateResult = await stepGate(target, job, nightDir, card, accumulatedTestResults, accumulatedGuardDetails, accumulatedDiffStat, accumulatedTirionMessage, fetchFn);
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

                // Fix: Copy the giveUp reason to jobRecord so it shows in morning report
                if (job.gaveUpReason) jobRecord.gaveUpReason = job.gaveUpReason;
                if (job.holdReason) jobRecord.holdReason = job.holdReason;

                await writeFile(`${jobsDir}/${jobId}.job.json`, JSON.stringify(jobRecord, null, 2));
                await writeState(`${nightDir}/state.json`, { step: "jobs", target, jobs, onlyJobId });
                const gitPath = findGit();
                if (gitPath) {
                    await runCommand(gitPath, ["checkout", "master"], { cwd: target, timeout: TIMEOUT_GIT });
                    await sleep(500);
                    
                    // For package jobs, restore the original package versions
                    if (job.kind === "package-update") {
                        const npmPath = findNpm();
                        if (npmPath) {
                            const args = ["install", "--no-audit", "--no-fund"];
                            const result = await runCommand(npmPath, args, { cwd: target, timeout: TIMEOUT_NPM });
                            if (result.exitCode !== 0) {
                                await appendLog("Jobs", `${jobId}: could not put packages back: ${result.stderr.split("\n")[0]}`);
                            } else {
                                await appendLog("Jobs", `${jobId}: put packages back to master's versions`);
                            }
                        }
                    }
                }
            }

            await writeState(`${nightDir}/state.json`, { step: "jobs", target, jobs, onlyJobId });
            await writeFile(`${nightDir}/jobs.json`, JSON.stringify({ processed: Object.keys(jobs).length, jobs }));
            await appendLog("Jobs", "All jobs processed");
            return { status: "ok", jobCount: jobCount || 0 };
        },
    });
}

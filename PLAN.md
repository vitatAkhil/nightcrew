# NightTrace Plan

## Overview
NightTrace is an automated agent team that performs routine developer tasks overnight on a target repository. The crew consists of five agents (Scout, Lead, Fixer, Checker, Reporter) that work sequentially and save progress to disk after each step.

## Target Repository
The target repository is `vitatAkhil/node-schedule`, cloned at `../node-schedule`. Its main branch is `master`.
Settings in `.env`: `TARGET_REPO=vitatAkhil/node-schedule`, `SONAR_PROJECT_KEY` (the target project in SonarQube Cloud), `SONAR_TOKEN`, `NIGHT_TZ=Asia/Kolkata`, and the model settings.
The 06:00 and 07:00 limits use `NIGHT_TZ`. A night starts with: `npm run night -- --target ../node-schedule`

## Folder Structure
```
nighttrace/
├── src/
│   ├── cli.ts
│   ├── agents/<agent>.ts
│   ├── state.ts
│   └── log.ts
├── test/
├── runs/
│   ├── night-shift.log
│   └── <night>/
│       ├── state.json
│       ├── jobs/
│       │   └── <job-id>.json
│       ├── morning-report.md
│       └── morning-report.html
├── package.json
├── tsconfig.json
├── .env.example
├── README.md
└── .devcontainer/
    └── devcontainer.json
```

## Agent Responsibilities

### Scout
- Runs test suite 3 times to identify flaky tests
- Lists outdated npm packages with `npm outdated --json`
- Reads open SonarQube issues for the target project
- Saves findings to disk after each step
- Handles no human interaction during night shift

### Lead
- Reviews Scout's findings and picks at most 6 jobs (lowest risk first)
- Writes one job card per job with:
  - Job ID (used as idempotency key)
  - Task description
  - Risk level
  - Priority
- Saves job cards to disk after each step
- Handles no human interaction during night shift

### Fixer
- For each job, creates a branch `nighttrace/<job-id>` in the target repo
- Starts from the latest master of my fork, in a clean working tree
- Steps per job (in order, saving state after each):
  1. **branch**: check target clean, `git checkout master`, `git pull --ff-only origin master`, `git checkout -B nighttrace/<job-id>`. NightTrace's own code runs these git commands.
  2. **fix**: if `node_modules` missing, NightTrace runs `npm install`. For a package job, NightTrace runs `npm install <package>@<version>`. Write a prompt to `runs/<night>/jobs/<job-id>.prompt.txt` with the card's instructions, files, what "done" means, and rules: change only what this job needs; run `npm test`; do not commit, push or install packages; answer JOB DONE when finished. Run Tirion: `tirion --prompt @<prompt> --cd <target> --build-provider-profile <MODEL_PROVIDER> --build-base-model <MODEL_NAME> --format result-json --result-file runs/<night>/jobs/<job-id>.tirion.<round>.json --timeout 1800`. Pass args as a list (never through a shell). The program name comes from `TIRION_BIN` (default "tirion"). If `final_text` has no JOB DONE, resume the session with `tirion --resume <session_id>`. At most 4 rounds and 30 minutes total. Exit 75: wait 60s and retry (configurable via `NIGHTTRACE_RETRY_WAIT_MS`), up to 3 times. Exit 143: "gave up: timeout". Any other non-zero: "gave up: Tirion exit <code>". Then NightTrace commits: `git add -A` and `git commit -m "nighttrace(<job-id>): <title>"`. If nothing changed: "gave up: no change". Tirion uses default permission mode `allow-and-record` (never asks a person, stays in sandbox, records what was blocked).
  3. **test**: NightTrace runs `npm test` 3 times. If any run fails, send the job back to Tirion once on the same session with the last 60 lines of the failing output, then commit and test 3 times again. A second failure: "gave up: tests fail".
  4. **push**: placeholder, logs "push: prompt 6".
  5. **gate**: placeholder, logs "gate: prompt 6".
- When a job gives up, commit whatever changed with "nighttrace(<job-id>): gave up: <reason>".
- After every job, `git checkout master` so the next job starts clean.
- Saves `runs/<night>/jobs/<job-id>.job.json`: status, steps done, every Tirion round with exit code and tool calls, commit hash, 3 test results, and give-up reason.
- Logs one line per step in `night-shift.log`.
- Add `--only <job-id>` to the night command to run one job only.

### Checker
- Steps per job after the Fixer completes, saving state after each step:
  1. **test** (inherited): runs `npm test` 3 times.
  2. **guard**: compares the job branch with master; refuses cheating fixes — a test file deleted, fewer test cases than on master, `.skip(` or `.only(` added, `package.json` "scripts" changed, `.github/` file changed, or a file outside the card's scope. The job becomes "gave up: guard: <reason>".
  3. **push**: pushes the branch (`git push --force-with-lease origin nighttrace/<job-id>`) and opens a DRAFT pull request on the fork (`gh pr create --draft`). Saves the PR number and URL in the job record.
  4. **gate**: polls SonarQube Cloud's quality gate every 30 seconds, up to 15 minutes. On "OK": applies the merge rule. On "ERROR": sends the job back to Tirion once for a fix, then re-tests, re-guards, and re-polls the gate. A second "ERROR": "gave up: quality gate" with a comment on the PR. Gate not ready after 15 minutes: "waits for you".
- Merge rule (from `AUTO_MERGE` in `.env`, default `low-risk`):
  - `low-risk`: gate OK and risk score ≤ 40 → mark ready and squash-merge into fork's master.
  - gate OK and risk score > 40, or `AUTO_MERGE=off` → mark ready only, leave for review.
- The Checker and Reporter share the jobs step in `src/agents/jobs.ts`.

### Reporter
- Never opens pull requests (the Checker already opened the draft)
- Marks passed ones ready with `gh pr ready`
- Writes Morning Report to `runs/<night>/morning-report.md` and `.html`
- Report includes:
  - What was fixed
  - What waits for approval
  - What failed and why
  - Numbers summary
- Saves progress to disk after each step
- Handles no human interaction during night shift

## Saved Progress Format

### Night Shift Log (`runs/night-shift.log`)
Each line contains: `timestamp, agent, action`
Example:
```
2023-10-15T00:00:00Z, Scout, Started test run
2023-10-15T00:00:05Z, Scout, Found 3 flaky tests
2023-10-15T00:00:10Z, Lead, Selected 6 jobs
```

### State File (`runs/<night>/state.json`)
Always written to a temp file and then renamed, so a kill never leaves half a file.
Holds the night's current step (scout, lead, jobs, report) and, for each job: id, kind, status, last finished step (branch, tirion, push, draft-pr, tests, gate, ready), attempts, branch, pull request number and URL, and the reason when it failed.

### Job Cards (`runs/<night>/jobs/<job-id>.json`)
Each job card contains:
```json
{
  "id": "<job-id>",
  "kind": "<package-update|issue-fix>",
  "status": "<queued|in-progress|passed|failed|gave-up>",
  "lastStep": "<branch|tirion|push|draft-pr|tests|gate|ready>",
  "attempts": 0,
  "branch": "",
  "pullRequest": {
    "number": 0,
    "url": ""
  },
  "reason": ""
}
```

### Morning Report (`runs/<night>/morning-report.md`)
```markdown
# NightTrace Morning Report - <date>

## Summary
- Total jobs: <count>
- Passed: <count>
- Failed: <count>
- Gave up: <count>

## Jobs

### Passed
- Job ID: <job-id>
  - Description: <desc>
  - Branch: <branch>
  - PR: <url>

### Failed
- Job ID: <job-id>
  - Description: <desc>
  - Reason: <reason>

### Gave up
- Job ID: <job-id>
  - Description: <desc>
  - Reason: <reason>

## Statistics
- Test runs: <count>
- Packages updated: <count>
- Issues fixed: <count>
```

## Restart Resumption
- Process checks for existing `runs/<night>` directory
- If exists, loads all job cards and progress status
- Resumes from last completed step
- Job ID serves as idempotency key to prevent reprocessing
- On restart it reads state.json, skips finished jobs with the log line "skip <job-id> (done)", reuses an existing branch or pull request instead of making a new one, and only redoes the step that was running

## Testing Stopping Mid-Job
- The stop-and-restart test: An automated test with fake agents (no network, no model): start a night with 3 fake jobs, kill the process with SIGKILL during the Fixer step of job 2, start it again, and check that job 1 is not done again, job 2 carries on from its saved step, each job has only one pull request, and the log shows the restart

## Hard Rules Implementation
- Install only `@future-agi/omega-core`, `@future-agi/omega-sdk` and `@future-agi/omega-memory` from npm
- Use reference examples from `github.com/future-agi/omega`
- Save progress after every step to disk
- Write timestamped lines to `runs/night-shift.log`
- Never ask for human input during night shift
- Stop no new jobs after 06:00 and stop by 07:00
- Use local Ollama (qwen3-coder) model with provider from `.env`
- Add `.devcontainer` for Codespace compatibility
- TypeScript on Node 22.18+ with tests
- Keep SonarQube checks passing
- README lists all tools used
- Pull requests only on my fork: Every `gh` command passes `--repo vitatAkhil/node-schedule` (from TARGET_REPO). Never open a pull request, issue or comment on the original project `node-schedule/node-schedule`
- Package updates: One package per job. A patch or minor update is low risk. A major update of a devDependency (a test or lint tool) is medium risk. A major update of a package in "dependencies" is high risk and comes last. Every change still ends as a pull request that waits for my approval. Nothing is ever merged.
- Tirion exit code 75 means the provider connection was lost. Run the same command again on the same branch after 60 seconds, up to 3 times. This is not a failure. After 3 tries the job gives up with that reason.

## Omega parts
- The night is one Omega workflow, built with defineWorkflow (inputStep, toolStep, outputStep) and run by AgentWorkflowRunner. Saved progress: the runner's onEvent gets a "workflow.checkpointed" event after every step. We write it to runs/<night>/checkpoint.json through a temp file and a rename, and resume from it after a kill. Seen in 39-crash-safe-workflow/index.mjs.
- The jobs step runs again after a kill, so it reads runs/<night>/state.json and skips finished jobs and finished steps.
- The Fixer runs Tirion as a supervised command-line subagent: CommandSubagentRunner or SubagentSupervisor, with LocalSandbox and FileSubagentSessionStore, so a Tirion run that takes too long is cancelled and secrets stay out. Seen in 52-supervise-cli-subagents/index.mjs.
- The Checker accepts a job only when executed checks pass (tests 3 times, quality gate): runVerifiedTaskTree. Seen in 50-verified-task-tree-with-reviewer/index.mjs.
- Each night is started from cron with omega durable-task due-run and omega worker, and a schedule file. Seen in 41-nightly-scheduled-agent.
- The examples import from "@omega/core". We never install that scope. We import the same names from "@future-agi/omega-core" and "@future-agi/omega-core/testing".

### Export verification
Verified 2026-12-17 against installed `@future-agi/omega-core@1.5.0`:
```
defineWorkflow: function, AgentWorkflowRunner: function, toolStep: function, CommandSubagentRunner: function, runVerifiedTaskTree: function
```
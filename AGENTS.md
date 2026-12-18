# NightTrace Agents

This document outlines the hard rules and guidelines for the NightTrace agents that work on the target repository during the Night Shift hackathon.

## Agent Team Composition

The NightTrace consists of 5 Omega agents working in sequence:
1. Scout - Runs tests and identifies issues
2. Lead - Prioritizes and selects jobs
3. Fixer - Implements fixes
4. Checker - Verifies fixes
5. Reporter - Creates reports and pull requests

## Hard Rules and Guidelines

### Installation and Dependencies
- Install only the following npm packages:
  - `@future-agi/omega-core`
  - `@future-agi/omega-sdk` 
  - `@future-agi/omega-memory`
- Never install anything from the `@omega` scope

### Reference Materials
- Use `github.com/future-agi/omega` as reference, especially:
  - examples/cookbook/39-crash-safe-workflow
  - examples/cookbook/41-nightly-scheduled-agent
  - examples/cookbook/46-planner-solver-verifier-team
  - examples/cookbook/50-verified-task-tree-with-reviewer
  - examples/cookbook/52-supervise-cli-subagents

### Progress and Persistence
- Save progress to disk after every step
- A restarted process carries on from the last saved step
- Never redo a finished job
- The job id is the idempotency key
- Saved progress: `runs/<night>/state.json`, written to a temp file and renamed, after every step. The process can be killed at any moment and never saves on exit.

### Logging and Tracking
- Write one timestamped line per step to `runs/night-shift.log`
  - Format: `time, agent, what happened`
  - Example: `2023-10-15T00:00:00Z, Scout, Started test run`

### Agent Behavior
- The crew never asks a person anything during the night
- Anything that needs human attention goes into the Morning Report
- The crew moves on without human intervention

### Time Constraints
- Start no new job after 06:00
- Stop by 07:00
- The 06:00 and 07:00 limits use `NIGHT_TZ=Asia/Kolkata`

### Environment and Model
- Use local Ollama (qwen3-coder) model
- The provider and model name come from `.env`
- No secrets in the repo
- Every setting is in `.env` and listed in `.env.example`
- SONAR_PROJECT_KEY=vitatAkhil_node-schedule

### Pull requests only on my fork
- Every `gh` command passes `--repo vitatAkhil/node-schedule` (from TARGET_REPO)
- Never open a pull request, issue or comment on the original project `node-schedule/node-schedule`

### Package updates
- One package per job
- A patch or minor update is low risk
- A major update of a devDependency (a test or lint tool) is medium risk
- A major update of a package in "dependencies" is high risk and comes last
- Every change still ends as a pull request that waits for my approval
- Nothing is ever merged

### Tirion exit code 75
- Exit code 75 from Tirion means provider connection lost - safe to retry
- Run the same command again on the same branch after 60 seconds, up to 3 times
- This is not a failure
- After 3 tries the job gives up with that reason

## Task Execution Flow

### Scout Responsibilities
1. Run test suite 3 times to find flaky tests
2. List outdated packages with `npm outdated --json`
3. Read open SonarQube issues for the target project

### Lead Responsibilities
1. Pick at most 6 jobs for the night, lowest risk first
2. Write one job card per job with:
   - Job ID (idempotency key)
   - Task description
   - Risk level
   - Priority

### Fixer Responsibilities
1. Create branch `nighttrace/<job-id>` in target repo
2. Starts from the latest master of my fork, in a clean working tree
3. Run Tirion headless for each job:
   ```
   tirion --prompt @<job card> --cd <target> --format result-json --timeout 1800 --prompt-permission-mode fail-on-ask
   ```
4. Handle exit code 75 (provider connection lost) by retrying the job up to 3 times after 60 seconds each

### Checker Responsibilities
1. Run tests 3 times on the fix branch
2. Pushes the branch and opens a DRAFT pull request into master on my fork
3. Waits up to 15 minutes for that pull request's quality gate (read from SonarQube Cloud Web API)
4. If the quality gate passes, the Reporter marks the pull request ready with `gh pr ready`
5. If the quality gate fails, the job goes back to the Fixer once
6. A second failure means "gave up": the pull request stays a draft, with a comment that says why
7. Only a gate that is not ready after 15 minutes goes under "waits for you"
8. Runs Tirion review in ask mode (`tirion --mode ask --prompt ...`)
9. If anything fails, sends job back to Fixer once with reason
10. Second failure closes job as "gave up" with notes

### Reporter Responsibilities
1. Never opens pull requests (the Checker already opened the draft)
2. Marks passed ones ready with `gh pr ready`
3. Writes Morning Report to `runs/<night>/morning-report.md` and `.html`:
   - What was fixed
   - What waits for approval
   - What failed and why
   - Numbers summary

## Job Processing Rules

### Job Selection
- At most 6 jobs selected per night
- Jobs prioritized by risk level (lowest first)
- Each job must have a unique ID that serves as idempotency key

### Job Status Tracking
- Queued: Job ready for processing
- In-progress: Job being worked on
- Passed: Job completed successfully
- Failed: Job failed once, sent back to Fixer
- Gave up: Job failed twice, closed permanently

### Error Handling
- Exit code 75 from Tirion means provider connection lost - safe to retry
- Any other failures trigger job resubmission or closure

## Omega parts

### Scout
- Not read

### Lead  
- Not read

### Fixer
- Not read

### Checker
- Not read

### Reporter
- Not read

### Saved Progress
- Not read

## Verification Discipline
- Never claim something is done unless you ran the command yourself and saw its output
- Run every command yourself and show its output
- If npm install was supposed to run, check that node_modules exists before claiming it did
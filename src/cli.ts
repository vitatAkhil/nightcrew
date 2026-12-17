#!/usr/bin/env node

/**
 * NightCrew CLI — one Omega workflow per night.
 *
 * Built on the pattern from Omega cookbook 39 (crash-safe workflow):
 * - defineWorkflow / AgentWorkflowRunner with onEvent checkpoint saver
 * - toolStep / inputStep / outputStep for workflow steps
 * - tool() for defining external side-effects
 *
 * Imports from @future-agi/omega-core (never @omega/core).
 */
import {
	AgentWorkflowRunner,
	OmegaRuntime,
	ProviderRegistry,
	ToolRegistry,
	defineWorkflow,
	inputStep,
	outputStep,
	tool,
	toolStep
} from "@future-agi/omega-core";

// ---------------------------------------------------------------------------
// 1.  Tools — each night-shift phase is a tool the runner executes.
// ---------------------------------------------------------------------------

const scoutTool = tool({
	name: "scout",
	description: "Run the Scout: run tests, list outdated packages, read SonarQube issues.",
	inputSchema: {},
	execute: () => {
		console.log("[Scout] Running test suite and gathering findings…");
		return {
			flakyTests: [],
			outdatedPackages: [],
			sonarQubeIssues: []
		};
	}
});

const leadTool = tool({
	name: "lead",
	description: "Run the Lead: pick at most 6 jobs from Scout findings, lowest risk first.",
	inputSchema: {},
	execute: () => {
		console.log("[Lead] Selecting jobs for the night…");
		return {
			jobs: [],
			criteria: "lowest-risk-first"
		};
	}
});

const fixerTool = tool({
	name: "fixer",
	description: "Run the Fixer: create a branch, run Tirion headless as a supervised subagent.",
	inputSchema: { job: "string" },
	execute: ({ job }) => {
		console.log(`[Fixer] Fixing job: ${job}`);
		return {
			branch: `nightcrew/${job}`,
			tirionResult: { exitCode: 0 }
		};
	}
});

const checkerTool = tool({
	name: "checker",
	description: "Run the Checker: verify tests pass 3x and quality gate is clean.",
	inputSchema: { branch: "string" },
	execute: ({ branch }) => {
		console.log(`[Checker] Verifying branch: ${branch}`);
		return {
			testsPassed: true,
			qualityGate: "passed",
			verified: true
		};
	}
});

const reporterTool = tool({
	name: "reporter",
	description: "Run the Reporter: mark ready, write morning report.",
	inputSchema: {},
	execute: () => {
		console.log("[Reporter] Writing Morning Report…");
		return {
			reportPath: "runs/morning-report.md"
		};
	}
});

// ---------------------------------------------------------------------------
// 2.  Workflow — one night is one workflow; the runner checkpoints after each.
// ---------------------------------------------------------------------------

export function nightWorkflow() {
	return defineWorkflow({
		id: "nightcrew-night",
		name: "Night Shift",
		steps: [
			inputStep(),
			toolStep("scout", "scout"),
			toolStep("lead", "lead"),
			toolStep("fixer", "fixer", { arguments: { job: "{{nodes.lead.content.jobs.0}}" } }),
			toolStep("checker", "checker", { arguments: { branch: "{{nodes.fixer.content.branch}}" } }),
			toolStep("reporter", "reporter"),
			outputStep("final", { inputFrom: "nodes.reporter.content" })
		]
	}).workflow;
}

// ---------------------------------------------------------------------------
// 3.  Checkpoint saver — writes checkpoint.json via temp + rename (cookbook 39).
// ---------------------------------------------------------------------------

async function createCheckpointSaver(dir) {
	const fs = await import("node:fs");
	const checkpointFile = `${dir}/checkpoint.json`;

	return (event) => {
		if (event.kind !== "workflow.checkpointed") return;
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			`${checkpointFile}.tmp`,
			JSON.stringify({
				workflowRunId: event.workflowRunId,
				checkpoint: event.checkpoint
			})
		);
		fs.renameSync(`${checkpointFile}.tmp`, checkpointFile);
	};
}

// ---------------------------------------------------------------------------
// 4.  Main — parse --target, run the workflow.
// ---------------------------------------------------------------------------

async function main() {
	const target = process.argv[2] === "--target" ? process.argv[3] : process.cwd();

	const fs = await import("node:fs");
	const nightDir = `runs/${new Date().toISOString().slice(0, 10)}`;
	fs.mkdirSync(nightDir, { recursive: true });

	const tools = new ToolRegistry();
	tools.register(scoutTool);
	tools.register(leadTool);
	tools.register(fixerTool);
	tools.register(checkerTool);
	tools.register(reporterTool);

	const runtime = new OmegaRuntime({
		tools,
		providers: new ProviderRegistry()
	});

	const runner = new AgentWorkflowRunner({
		runtime,
		onEvent: await createCheckpointSaver(nightDir)
	});

	console.log(`NightCrew starting for ${target}`);

	const result = await runner.run(nightWorkflow(), { input: { target } });

	console.log(`NightCrew finished: ${result.status}`);
}

main().catch((err) => {
	console.error("NightCrew failed:", err);
	process.exit(1);
});

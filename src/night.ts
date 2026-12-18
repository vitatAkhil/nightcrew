/**
 * Night workflow — one Omega workflow per night.
 *
 * Steps: input, scout, lead, jobs, report, output.
 *
 * Follows Omega cookbook 39 (crash-safe workflow):
 * - defineWorkflow / AgentWorkflowRunner with onEvent checkpoint saver
 * - toolStep for scout, lead, jobs, report
 * - Resumes from checkpoint after a kill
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
	toolStep
} from "@future-agi/omega-core";
import { readFileSync } from "node:fs";
import { createCheckpointSaver } from "./checkpoint.js";
import { createScoutTool } from "./agents/scout.js";
import { createLeadTool } from "./agents/lead.js";
import { createJobsTool } from "./agents/jobs.js";
import { createReportTool } from "./agents/report.js";
import { readState } from "./state.js";
import { appendLog } from "./log.js";

/**
 * Build the night workflow. Returns the workflow definition.
 */
export function createNightWorkflow() {
	return defineWorkflow({
		id: "nighttrace-night",
		name: "Night Shift",
		steps: [
			inputStep(),
			toolStep("scout", "scout"),
			toolStep("lead", "lead"),
			toolStep("jobs", "jobs"),
			toolStep("report", "report"),
			outputStep("final", { inputFrom: "nodes.report.content" })
		]
	}).workflow;
}

/**
 * Create the runner with all tools registered and a checkpoint saver.
 */
export function createRunner(nightDir: string) {
	const tools = new ToolRegistry();
	tools.register(createScoutTool(nightDir));
	tools.register(createLeadTool(nightDir));
	tools.register(createJobsTool(nightDir));
	tools.register(createReportTool(nightDir));

	const runtime = new OmegaRuntime({
		tools,
		providers: new ProviderRegistry()
	});

	return new AgentWorkflowRunner({
		runtime,
		onEvent: createCheckpointSaver(nightDir)
	});
}

/**
 * Check if a checkpoint file exists and the run did NOT finish (so we can resume).
 * A completed checkpoint means the run already succeeded — no resume needed.
 */
function hasIncompleteCheckpoint(nightDir: string): boolean {
	try {
		const saved = JSON.parse(readFileSync(`${nightDir}/checkpoint.json`, "utf8"));
		// If the checkpoint's phase is "finished" the run already succeeded — don't resume
		return saved.checkpoint?.phase !== "finished";
	} catch {
		return false;
	}
}

/**
 * Run a night: new or resumed.
 */
export async function runNight(nightDir: string, target: string) {
	const runner = createRunner(nightDir);
	const workflow = createNightWorkflow();

	// Check for checkpoint (cookbook 39 pattern)
	if (hasIncompleteCheckpoint(nightDir)) {
		const saved = JSON.parse(readFileSync(`${nightDir}/checkpoint.json`, "utf8"));

		// Also read state.json for the last step name
		const state = readState<{ step: string }>(`${nightDir}/state.json`);
		const stepLabel = state?.step ?? "unknown";
		await appendLog("NightTrace", `resumed at ${stepLabel}`);

		const result = await runner.resume(workflow, { input: saved.checkpoint.state.input }, { checkpoint: saved.checkpoint });
		return result;
	}

	const result = await runner.run(workflow, { input: { target } });
	return result;
}

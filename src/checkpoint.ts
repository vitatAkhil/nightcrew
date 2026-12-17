/**
 * Checkpoint saver — onEvent handler following cookbook 39 pattern.
 * Writes runs/<night>/checkpoint.json via temp file then rename.
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";

export function createCheckpointSaver(nightDir: string) {
	const checkpointPath = `${nightDir}/checkpoint.json`;

	return (event: any) => {
		if (event.kind !== "workflow.checkpointed") return;
		mkdirSync(nightDir, { recursive: true });
		const tmp = `${checkpointPath}.tmp`;
		writeFileSync(tmp, JSON.stringify({
			workflowRunId: event.workflowRunId,
			checkpoint: event.checkpoint
		}));
		renameSync(tmp, checkpointPath);
	};
}

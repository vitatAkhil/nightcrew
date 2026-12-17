/**
 * State management — safe reads/writes of runs/<night>/state.json.
 * Writes via temp file then rename (same atomic pattern as checkpoint).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export function readState<T>(path: string): T | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return undefined;
	}
}

export function writeState(path: string, state: object): void {
	mkdirSync(path.substring(0, path.lastIndexOf("/")), { recursive: true });
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, JSON.stringify(state));
	renameSync(tmp, path);
}

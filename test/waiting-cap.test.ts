import { test } from "node:test";
import { strict as assert } from "node:assert";
import { countWaiting, MAX_WAITING_PRS } from "../dist/agents/lead.js";

test("countWaiting counts only OPEN PRs; the cap is 10", () => {
	const m = new Map([["a", "OPEN"], ["b", "OPEN"], ["c", "OPEN"], ["d", "CLOSED"], ["e", "CLOSED"], ["f", "MERGED"]]);
	assert.equal(countWaiting(m), 3);
	assert.equal(countWaiting(new Map()), 0);
	assert.equal(MAX_WAITING_PRS, 10);
});
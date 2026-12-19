/**
 * Test for existing PR checking functionality.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { jobIdsWithPr } from "../dist/agents/lead.js";

test("jobIdsWithPr parses valid JSON and maps job IDs correctly", () => {
    const json = `[{"headRefName":"nighttrace/pkg-nyc","state":"CLOSED"},{"headRefName":"nighttrace/sonar-A1","state":"OPEN"},{"headRefName":"feature/x","state":"OPEN"}]`;
    const result = jobIdsWithPr(json);
    
    assert.equal(result.size, 2);
    assert.equal(result.get("pkg-nyc"), "CLOSED");
    assert.equal(result.get("sonar-A1"), "OPEN");
});

test("jobIdsWithPr returns empty Map for empty string", () => {
    const result = jobIdsWithPr("");
    assert.equal(result.size, 0);
});

test("jobIdsWithPr returns empty Map for invalid JSON", () => {
    const result = jobIdsWithPr("not json");
    assert.equal(result.size, 0);
});
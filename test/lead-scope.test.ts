/**
 * Test for isSonarIssueInScope function.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { isSonarIssueInScope } from "../dist/agents/lead.js";

test("isSonarIssueInScope: returns true for lib/ files", () => {
    assert.ok(isSonarIssueInScope("lib/Job.js"));
});

test("isSonarIssueInScope: returns true for test/ files", () => {
    assert.ok(isSonarIssueInScope("test/es6/job-test.js"));
});

test("isSonarIssueInScope: returns false for .github/ files", () => {
    assert.equal(isSonarIssueInScope(".github/workflows/ci.yml"), false);
});

test("isSonarIssueInScope: returns false for package.json", () => {
    assert.equal(isSonarIssueInScope("package.json"), false);
});

test("isSonarIssueInScope: returns false for undefined", () => {
    assert.equal(isSonarIssueInScope(undefined), false);
});
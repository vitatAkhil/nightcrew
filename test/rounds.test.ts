/**
 * Unit tests for round-related helper functions.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";

import { countWorkJobs } from "../dist/agents/jobs.js";
import { isNewScoutRound } from "../dist/agents/scout.js";

test("countWorkJobs gives 0 when all jobs are merged, gave-up or already-fixed", () => {
    const jobs = {
        "job1": { status: "merged" },
        "job2": { status: "gave-up" },
        "job3": { status: "already-fixed" },
        "job4": { status: "passed" },
    };
    const jobIds = ["job1", "job2", "job3", "job4"];
    assert.strictEqual(countWorkJobs(jobs, jobIds), 0);
});

test("countWorkJobs gives 2 for 2 queued plus 3 merged", () => {
    const jobs = {
        "job1": { status: "queued" },
        "job2": { status: "in-progress" },
        "job3": { status: "merged" },
        "job4": { status: "gave-up" },
        "job5": { status: "already-fixed" },
        "job6": { status: "passed" },
    };
    const jobIds = ["job1", "job2", "job3", "job4", "job5", "job6"];
    assert.strictEqual(countWorkJobs(jobs, jobIds), 2);
});

test("countWorkJobs counts a job with no status", () => {
    const jobs = {
        "job1": { status: "queued" },
        "job2": { }, // No status
        "job3": { status: "merged" },
    };
    const jobIds = ["job1", "job2", "job3"];
    assert.strictEqual(countWorkJobs(jobs, jobIds), 2);
});

test("isNewScoutRound(1, 2) is true", () => {
    assert.strictEqual(isNewScoutRound(1, 2), true);
});

test("isNewScoutRound(2, 2) is false", () => {
    assert.strictEqual(isNewScoutRound(2, 2), false);
});

test("isNewScoutRound(undefined, 1) is false", () => {
    assert.strictEqual(isNewScoutRound(undefined, 1), false);
});
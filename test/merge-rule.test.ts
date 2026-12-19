import { test } from "node:test";
import assert from "node:assert";
import { mergeHoldReason } from "../dist/agents/jobs.js";

test("mergeHoldReason - test files changed", () => {
  const numstat = "5\t2\tlib/schedule.js\n2\t0\ttest/convenience-method-test.js";
  const result = mergeHoldReason(numstat, "");
  assert.strictEqual(result, "the fix also changes tests");
});

test("mergeHoldReason - big change", () => {
  const numstat = "18\t3\tlib/Job.js";
  const result = mergeHoldReason(numstat, "");
  assert.strictEqual(result, "big change: 21 lines");
});

test("mergeHoldReason - major version update", () => {
  const numstat = "1\t1\tpackage.json";
  const packageJsonDiff = "-    \"airtap\": \"^4.0.4\",\n+    \"airtap\": \"^5.0.0\",";
  const result = mergeHoldReason(numstat, packageJsonDiff);
  assert.strictEqual(result, "major version update: airtap 4 to 5");
});

test("mergeHoldReason - no hold reason", () => {
  const numstat = "2\t1\tlib/Job.js\n1\t1\tpackage.json\n300\t200\tpackage-lock.json";
  const packageJsonDiff = "-    \"some-package\": \"^1.2.0\",\n+    \"some-package\": \"^1.3.0\",";
  const result = mergeHoldReason(numstat, packageJsonDiff);
  assert.strictEqual(result, undefined);
});
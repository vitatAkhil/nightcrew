/**
 * Tests for src/tools.ts — no network, no real binaries.
 *   - findTirion returns TIRION_BIN
 *   - findGh returns GH_BIN
 *   - isForkRemote accepts fork URLs and refuses upstream
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";

const savedTirion = process.env.TIRION_BIN;
const savedGh = process.env.GH_BIN;

function restoreTools() {
	if (savedTirion !== undefined) process.env.TIRION_BIN = savedTirion;
	else delete process.env.TIRION_BIN;
	if (savedGh !== undefined) process.env.GH_BIN = savedGh;
	else delete process.env.GH_BIN;
}

test("findTirion returns TIRION_BIN when set", async () => {
	const path = "/tmp/fake-tirion";
	process.env.TIRION_BIN = path;
	try {
		const { findTirion } = await import("../dist/tools.js");
		assert.equal(findTirion(), path);
	} finally {
		restoreTools();
	}
});

test("findGh returns GH_BIN when set", async () => {
	const path = "/tmp/fake-gh";
	process.env.GH_BIN = path;
	try {
		const { findGh } = await import("../dist/tools.js");
		assert.equal(findGh(), path);
	} finally {
		restoreTools();
	}
});

test("isForkRemote accepts https fork URL", async () => {
	const { isForkRemote } = await import("../dist/tools.js");
	assert.ok(isForkRemote("https://github.com/vitatAkhil/node-schedule.git"));
	assert.ok(isForkRemote("https://github.com/vitatAkhil/node-schedule"));
	assert.ok(isForkRemote("vitatAkhil/node-schedule"));
	assert.ok(isForkRemote("vitatAkhil/node-schedule.git"));
	assert.ok(isForkRemote("git@github.com:vitatAkhil/node-schedule"));
	assert.ok(isForkRemote("git@github.com:vitatAkhil/node-schedule.git"));
});

test("isForkRemote refuses upstream URL", async () => {
	const { isForkRemote } = await import("../dist/tools.js");
	assert.equal(isForkRemote("https://github.com/node-schedule/node-schedule.git"), false);
	assert.equal(isForkRemote("https://github.com/node-schedule/node-schedule"), false);
	assert.equal(isForkRemote("git@github.com:node-schedule/node-schedule.git"), false);
});

test("isForkRemote accepts the express fork and refuses look-alikes", async () => {
	const { isForkRemote } = await import("../dist/tools.js");
	assert.ok(isForkRemote("vitatAkhil/express"));
	assert.ok(isForkRemote("https://github.com/vitatAkhil/express.git"));
	assert.ok(isForkRemote("git@github.com:vitatAkhil/express.git"));
	assert.equal(isForkRemote("expressjs/express"), false);
	assert.equal(isForkRemote("https://github.com/expressjs/express.git"), false);
	assert.equal(isForkRemote("vitatAkhil/expressX"), false);
	assert.equal(isForkRemote("https://github.com/vitatAkhil/node-schedule-evil"), false);
});

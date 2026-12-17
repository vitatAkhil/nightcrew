import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

test('NightCrew dependencies are installed', () => {
  const pkgPath = join(import.meta.dirname, '..', 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  assert.ok(pkg.dependencies['@future-agi/omega-core']);
  assert.ok(pkg.dependencies['@future-agi/omega-sdk']);
  assert.ok(pkg.dependencies['@future-agi/omega-memory']);
});

test('Omega core exports expected symbols', async () => {
  const m = await import('@future-agi/omega-core');
  assert.equal(typeof m.defineWorkflow, 'function');
  assert.equal(typeof m.AgentWorkflowRunner, 'function');
  assert.equal(typeof m.toolStep, 'function');
});

test('config files exist', () => {
  assert.doesNotThrow(() => readFileSync(join(import.meta.dirname, '..', '.env.example')));
  assert.doesNotThrow(() => readFileSync(join(import.meta.dirname, '..', 'tsconfig.json')));
});
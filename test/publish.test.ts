import { test } from 'node:test';
import assert from 'node:assert';

// Import the functions directly for testing
import { findSecrets, findEmails, checkNight } from '../dist/publish.js';

test('findSecrets detects SonarQube token', () => {
  const fakeToken = "squ_" + "a".repeat(40);
  const result = findSecrets(fakeToken);
  assert.ok(result.includes("SonarQube token"));
});

test('findSecrets detects GitHub token', () => {
  const fakeToken = "ghp_" + "b".repeat(36);
  const result = findSecrets(fakeToken);
  assert.ok(result.includes("GitHub token"));
});

test('findSecrets detects Authorization header', () => {
  const fakeAuth = "Authorization: Bearer " + "x".repeat(20);
  const result = findSecrets(fakeAuth);
  assert.ok(result.includes("Authorization header"));
});

test('findSecrets returns empty array for clean text', () => {
  const result = findSecrets("all clean");
  assert.deepStrictEqual(result, []);
});

test('findEmails filters out invalid emails', () => {
  const testText = "Contact someone@example.com or dev@corp.io or 1+bot@users.noreply.github.com";
  const result = findEmails(testText);
  assert.deepStrictEqual(result, ["dev@corp.io"]);
});

test('checkNight refuses a bad night name', () => {
  assert.throws(() => checkNight(".", "../x"), /bad night name/);
});
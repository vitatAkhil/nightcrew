/**
 * Test helpers — shared setup for fixer.test.ts and checker.test.ts.
 * Creates temp target repo, fake tirion, fake gh, and env vars.
 */
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../../src/run.js";

export interface TestEnv {
  target: string;
  nightDir: string;
  jobsDir: string;
  fakeTirion: string;
  fakeGh: string;
  cleanup: () => Promise<void>;
}

/**
 * Set up a minimal target repo with a fake tirion and fake gh script.
 */
export async function setupTestEnv(): Promise<TestEnv> {
  const target = await mkdtemp(join(tmpdir(), "nt-target-"));
  const nightDir = await mkdtemp(join(tmpdir(), "nt-night-"));
  const jobsDir = join(nightDir, "jobs");
  mkdirSync(jobsDir, { recursive: true });

  // Init git repo
  const gitResult = await runCommand("git", ["init"], { cwd: target });
  await runCommand("git", ["config", "user.email", "test@nt.com"], { cwd: target });
  await runCommand("git", ["config", "user.name", "NightTrace"], { cwd: target });
  await runCommand("git", ["remote", "add", "origin", "https://example.com/test/repo.git"], { cwd: target });

  // Fake tirion script
  const fakeTirion = join(nightDir, "fake_tirion");
  await writeFile(fakeTirion, `#!/usr/bin/env bash
echo '{"session_id": "test-session-1", "final_text": "JOB DONE"}' > "${nightDir}/jobs/test.tirion.1.json"
exit 0
`);
  // Make executable via chmod (runCommand doesn't do this, so use shell)
  // We'll handle this in tests

  // Fake gh script
  const fakeGh = join(nightDir, "fake_gh");
  await writeFile(fakeGh, `#!/usr/bin/env bash
echo '{"number": 42, "url": "https://example.com/pr/42"}'
exit 0
`);

  return {
    target,
    nightDir,
    jobsDir,
    fakeTirion,
    fakeGh,
    cleanup: async () => {
      try { await rm(target, { recursive: true, force: true }); } catch { /* ok */ }
      try { await rm(nightDir, { recursive: true, force: true }); } catch { /* ok */ }
    },
  };
}

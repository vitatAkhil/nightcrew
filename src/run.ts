/**
 * Shared subprocess runner — used by both jobs.ts and scout.ts.
 * Fixes SonarQube duplicated-code alert by extracting the common
 * spawn + timeout + capture pattern.
 */
import { spawn } from "node:child_process";

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function runCommand(
  prog: string,
  args: string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number },
): Promise<RunResult> {
  const timeout = opts?.timeout ?? 30_000;
  return new Promise((resolve) => {
    let resolved = false;
    const stdoutParts: string[] = [];
    const stderrParts: string[] = [];
    const child = spawn(prog, args, {
      cwd: opts?.cwd,
      env: opts?.env,
    });

    const tid = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        child.kill("SIGKILL");
        resolve({ exitCode: 143, stdout: stdoutParts.join(""), stderr: stderrParts.join("") });
      }
    }, timeout);

    child.stdout.on("data", (d: Buffer) => stdoutParts.push(d.toString()));
    child.stderr.on("data", (d: Buffer) => stderrParts.push(d.toString()));
    child.on("exit", (code) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(tid);
      resolve({ exitCode: code ?? 1, stdout: stdoutParts.join(""), stderr: stderrParts.join("") });
    });
  });
}

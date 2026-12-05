// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import treeKill from 'tree-kill';
import type { VerifyResult } from '@harnessboard/shared';

const OUTPUT_TAIL_CHARS = 4_000;

/**
 * Runs the task's verify command through the platform shell (`sh` or `cmd.exe`) in `cwd`.
 * The whole process tree is killed on timeout or when `signal` aborts.
 * Never rejects: a command that cannot start comes back as a failed result.
 */
export function runVerify(
  command: string,
  cwd: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<VerifyResult> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    const child = spawn(command, { cwd, shell: true, windowsHide: true });
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-OUTPUT_TAIL_CHARS);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const kill = () => {
      if (child.pid !== undefined && child.exitCode === null) treeKill(child.pid);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal.addEventListener('abort', kill, { once: true });
    const finish = (exitCode: number | null) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      resolve({ command, ok: exitCode === 0 && !timedOut, exitCode, timedOut, output });
    };
    child.once('error', (err) => {
      output += err.message;
      finish(null);
    });
    child.once('close', finish);
  });
}

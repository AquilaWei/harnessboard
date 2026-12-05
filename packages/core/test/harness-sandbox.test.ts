// SPDX-License-Identifier: Apache-2.0
// A worker whose profile runs in the Docker sandbox fails, instead of running unsandboxed,
// when docker is missing. The PATH holds git and node (for the fake PM) but no docker.
import { execFileSync } from 'node:child_process';
import { symlinkSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/config.js';
import { Harness } from '../src/harness.js';
import {
  FAKE_CLAUDE,
  createApprovedTask,
  makeRepo,
  oneTurn,
  pmTool,
  tempDir,
  writeScenario,
} from './helpers.js';

let dir: string;
let repo: string;
let harness: Harness;

beforeEach(() => {
  dir = tempDir('sandbox-task');
  repo = makeRepo();
  process.env.FAKE_CLAUDE_LOG = path.join(dir, 'fake.log');
  // The PM sends the boxed worker, then asks the user once it learns the worker failed.
  const asks = oneTurn('pm-thread', pmTool('ask_user', { message: 'The worker failed. Retry?' }));
  process.env.FAKE_CLAUDE_SCENARIO = writeScenario(dir, [
    oneTurn(
      'pm-thread',
      pmTool('dispatch', {
        agentId: 'boxed',
        goal: 'Implement greeting',
        acceptance: 'Greeting works',
        scope: 'greeting.txt',
        access: 'edit',
      }),
      pmTool('wait'),
    ),
    asks,
    asks,
  ]);
  const config = {
    ...defaultConfig({}),
    dataDir: path.join(dir, 'data'),
    agents: {
      claude: { provider: 'claude-code' as const, command: FAKE_CLAUDE, model: null },
      boxed: {
        provider: 'claude-code' as const,
        command: FAKE_CLAUDE,
        model: null,
        sandbox: 'docker' as const,
        sandboxImage: 'agents:1',
      },
    },
    fallbackContextWindow: 100_000,
  };
  harness = Harness.open(config);
  const bin = tempDir('git-only-path');
  const git = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  symlinkSync(git, path.join(bin, 'git'));
  symlinkSync(process.execPath, path.join(bin, 'node'));
  vi.stubEnv('PATH', bin);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await harness.shutdown();
  harness.store.close();
});

async function runToEnd(): Promise<number> {
  const task = await createApprovedTask(harness, {
    prompt: 'Add a greeting',
    repo,
    pm: {
      agentId: 'claude',
      model: null,
      effort: null,
      workers: [{ agentId: 'boxed', models: [null] }],
    },
    queue: true,
  });
  await harness.waitForIdle();
  return task.id;
}

/** The PM's record of the worker it sent. */
const work = (id: number) =>
  harness.store.lastEvent(id, 'pm_work')!.data as { status: string; summary: string };

// Linux and macOS only: on Windows the sandbox refuses before it looks for docker.
describe.skipIf(process.platform === 'win32')('a sandboxed worker without docker', () => {
  it('fails', async () => {
    const id = await runToEnd();
    expect(work(id).status).toBe('failed');
  });

  it('tells the PM docker was not found', async () => {
    const id = await runToEnd();
    expect(work(id).summary).toBe(
      'the agent runs in a Docker sandbox, but docker was not found on PATH; it was not started',
    );
  });

  it('never runs the worker outside the sandbox', async () => {
    const id = await runToEnd();
    const worker = harness.store.listSessions(id).find((s) => s.role === 'worker')!;
    expect(worker.agentSessionId).toBeNull();
  });
});

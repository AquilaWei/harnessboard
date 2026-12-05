// SPDX-License-Identifier: Apache-2.0
// Worker sessions compacted with /compact at the compact threshold, with the fake agent CLI.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/config.js';
import { Harness } from '../src/harness.js';
import {
  FAKE_CLAUDE,
  assistantText,
  compactBoundary,
  createApprovedTask,
  hang,
  init,
  makeRepo,
  result,
  tempDir,
  toReview,
  writeScenario,
} from './helpers.js';

interface FakeRun {
  args: string[];
  received: string[];
}

let dir: string;
let repo: string;
let harness: Harness;

beforeEach(() => {
  dir = tempDir('compact');
  repo = makeRepo();
  process.env.FAKE_CLAUDE_LOG = path.join(dir, 'fake.log');
  const config = {
    ...defaultConfig({}),
    dataDir: path.join(dir, 'data'),
    agents: { claude: { provider: 'claude-code' as const, command: FAKE_CLAUDE, model: null } },
    fallbackContextWindow: 100_000,
  };
  harness = Harness.open(config);
});

afterEach(async () => {
  await harness.shutdown();
  harness.store.close();
});

function scenario(...sessions: unknown[][][]): void {
  process.env.FAKE_CLAUDE_SCENARIO = writeScenario(dir, sessions);
}

function fakeRuns(): FakeRun[] {
  const file = process.env.FAKE_CLAUDE_LOG!;
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as FakeRun);
}

/**
 * The PM sends one worker whose session plays `turns`, then accepts its work. The worker is
 * the second run of the fake CLI.
 */
function workerScenario(...turns: unknown[][]): void {
  const [dispatch, , secretary, accept] = toReview();
  scenario(dispatch!, turns, secretary!, accept!);
}

/** A worker turn that ends at 35% context, then the compaction the harness asks for. */
const compactedTurns = [
  [init('worker-thread'), assistantText('working', 35_000), result('finished')],
  [compactBoundary(35_000, 4_000), result('')],
];

/** What the worker was sent: its assignment, then anything after it. */
const workerReceived = () => fakeRuns()[1]!.received;
const workerSession = (taskId: number) =>
  harness.store.listSessions(taskId).find((s) => s.role === 'worker')!;

async function create(policy: { softPct?: number; hardPct?: number; compactPct?: number } = {}) {
  const task = await createApprovedTask(harness, {
    prompt: 'Build it',
    repo,
    queue: true,
    ...policy,
  });
  await harness.waitForIdle();
  return task;
}

describe('a worker turn that ends past the compact threshold', () => {
  beforeEach(() => workerScenario(...compactedTurns));

  it('is followed by /compact in the same process', async () => {
    await create();
    expect(workerReceived()).toEqual([expect.any(String), '/compact']);
  });

  it('ends as completed', async () => {
    const task = await create();
    expect(workerSession(task.id).endReason).toBe('completed');
  });

  it("keeps the worker's reply as the session's result", async () => {
    const task = await create();
    expect(harness.store.lastSessionEvent(workerSession(task.id).id, 'result')!.data).toMatchObject(
      { text: 'finished' },
    );
  });

  it('keeps the compacted context size', async () => {
    const task = await create();
    expect(workerSession(task.id).contextTokens).toBe(4_000);
  });
});

describe('a worker turn that crosses the compact threshold mid-work', () => {
  it('is not interrupted: /compact only follows the end of the turn', async () => {
    workerScenario(
      [
        init('worker-thread'),
        assistantText('step 1', 35_000),
        assistantText('step 2', 36_000),
        result('done'),
      ],
      [compactBoundary(36_000, 4_000), result('')],
    );
    await create();
    expect(workerReceived()).toEqual([expect.any(String), '/compact']);
  });
});

describe('a worker turn that crosses the soft and hard thresholds while compaction is on', () => {
  beforeEach(() =>
    workerScenario(
      [
        init('worker-thread'),
        assistantText('step 1', 45_000),
        assistantText('step 2', 70_000),
        result('done'),
      ],
      [compactBoundary(70_000, 4_000), result('')],
    ),
  );

  it('is not asked to wrap up or ended: only /compact follows the end of the turn', async () => {
    await create({ softPct: 30, hardPct: 60 });
    expect(workerReceived()).toEqual([expect.any(String), '/compact']);
  });

  it('ends as completed, not as a handoff or a hard limit', async () => {
    const task = await create({ softPct: 30, hardPct: 60 });
    expect(workerSession(task.id).endReason).toBe('completed');
  });
});

describe('a worker turn that reaches the safety limit while compaction is on', () => {
  it('is ended with context_hard_limit', async () => {
    workerScenario([init('worker-thread'), assistantText('huge', 95_000), hang]);
    const task = await create({ softPct: 30, hardPct: 60 });
    expect(workerSession(task.id).endReason).toBe('context_hard_limit');
  });
});

describe('a worker turn that ends under the compact threshold', () => {
  it('is not compacted', async () => {
    workerScenario([init('worker-thread'), assistantText('working', 20_000), result('done')]);
    await create();
    expect(workerReceived()).toEqual([expect.any(String)]);
  });
});

describe('a worker turn that ends in an error past the compact threshold', () => {
  it('is not compacted', async () => {
    workerScenario([
      init('worker-thread'),
      assistantText('working', 35_000),
      { ...result('boom'), is_error: true },
    ]);
    await create();
    expect(workerReceived()).toEqual([expect.any(String)]);
  });
});

describe('a compaction that does not happen', () => {
  it('still ends the worker session as completed', async () => {
    workerScenario(
      [init('worker-thread'), assistantText('working', 35_000), result('finished')],
      [result('')],
    );
    const task = await create();
    expect(workerSession(task.id).endReason).toBe('completed');
  });
});

describe('a task with compaction turned off', () => {
  it('never compacts its workers', async () => {
    workerScenario([init('worker-thread'), assistantText('working', 35_000), result('done')]);
    await create({ compactPct: 0 });
    expect(workerReceived()).toEqual([expect.any(String)]);
  });
});

describe('a worker turn whose window turns out smaller than the one it started with', () => {
  it('is compacted against the window its result reports', async () => {
    workerScenario(
      [init('worker-thread'), assistantText('working', 35_000), result('finished', 100_000)],
      [compactBoundary(35_000, 4_000), result('')],
    );
    await harness.shutdown();
    harness.store.close();
    harness = Harness.open({ ...harness.config, fallbackContextWindow: 1_000_000 });
    await create();
    expect(workerReceived()).toEqual([expect.any(String), '/compact']);
  });
});

// SPDX-License-Identifier: Apache-2.0
// Tokens and cost recorded per agent run, with the fake agent CLI, measured on the worker.
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/config.js';
import { Harness } from '../src/harness.js';
import {
  FAKE_CLAUDE,
  assistantText,
  compactBoundary,
  createApprovedTask,
  init,
  makeRepo,
  rateLimit,
  result,
  tempDir,
  toReview,
  usageResult,
  writeScenario,
} from './helpers.js';

let dir: string;
let repo: string;
let harness: Harness;

beforeEach(() => {
  dir = tempDir('usage');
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

/** The PM sends one worker whose session plays `turns`, then accepts its work. */
function workerScenario(...turns: unknown[][]): void {
  const [dispatch, , secretary, accept] = toReview();
  scenario(dispatch!, turns, secretary!, accept!);
}

async function create() {
  const task = await createApprovedTask(harness, { prompt: 'Build it', repo, queue: true });
  await harness.waitForIdle();
  return task;
}

const workerSession = (taskId: number) =>
  harness.store.listSessions(taskId).find((s) => s.role === 'worker')!.id;
/** The usage records of the worker's run. */
const workerUsage = (taskId: number) =>
  harness.store
    .eventsOfKind(taskId, 'usage')
    .filter((e) => e.sessionId === workerSession(taskId))
    .map((e) => e.data as Record<string, unknown>);

describe('a finished worker run', () => {
  beforeEach(() =>
    workerScenario([
      init('worker-thread'),
      assistantText('done', 1_000),
      usageResult('done', 10, 40, 0.02),
    ]),
  );

  it("records its role and the conversation's usage", async () => {
    const task = await create();
    expect(workerUsage(task.id)).toMatchObject([
      {
        role: 'worker',
        agentId: 'claude',
        usage: {
          costUsd: 0.02,
          models: { 'test-model': { input: 10, output: 40, costUsd: 0.02 } },
        },
      },
    ]);
  });

  it('records how long it ran', async () => {
    const task = await create();
    expect(workerUsage(task.id)[0]!.durationMs).toEqual(expect.any(Number));
  });
});

describe('a worker run that reports no usage', () => {
  it('is recorded without usage', async () => {
    workerScenario([init('worker-thread'), assistantText('done', 1_000), result('done')]);
    const task = await create();
    expect(workerUsage(task.id)).toMatchObject([{ usage: null }]);
  });
});

describe('a worker run compacted after its turn', () => {
  it('records the totals after the compaction', async () => {
    workerScenario(
      [
        init('worker-thread'),
        assistantText('working', 35_000),
        usageResult('finished', 10, 40, 0.02),
      ],
      [compactBoundary(35_000, 4_000), usageResult('', 15, 90, 0.05)],
    );
    const task = await create();
    expect(workerUsage(task.id)).toMatchObject([{ usage: { costUsd: 0.05 } }]);
  });
});

describe('repeated readings during a worker run', () => {
  const workerContexts = (taskId: number) =>
    harness.store
      .eventsOfKind(taskId, 'context')
      .filter((e) => e.sessionId === workerSession(taskId));

  it('store a context reading once while it does not change', async () => {
    workerScenario([
      init('worker-thread'),
      assistantText('a', 10_000),
      assistantText('b', 10_000),
      result('done'),
    ]);
    const task = await create();
    expect(workerContexts(task.id)).toHaveLength(1);
  });

  it('store a context reading again once it changes', async () => {
    workerScenario([
      init('worker-thread'),
      assistantText('a', 10_000),
      assistantText('b', 12_000),
      result('done'),
    ]);
    const task = await create();
    expect(workerContexts(task.id)).toHaveLength(2);
  });

  it('keep no live usage updates in the task history', async () => {
    const counted = assistantText('a', 10_000);
    workerScenario([
      init('worker-thread'),
      { ...counted, message: { ...counted.message, id: 'msg-1', model: 'test-model' } },
      usageResult('done', 10, 5, 0.01),
    ]);
    const task = await create();
    expect(harness.store.eventsOfKind(task.id, 'usage_update')).toHaveLength(0);
  });

  it('store an unchanged quota reading once', async () => {
    workerScenario([
      init('worker-thread'),
      rateLimit('allowed', 0.2, 2_000_000_000),
      rateLimit('allowed', 0.2, 2_000_000_000),
      result('done'),
    ]);
    const task = await create();
    expect(harness.store.eventsOfKind(task.id, 'quota')).toHaveLength(1);
  });
});

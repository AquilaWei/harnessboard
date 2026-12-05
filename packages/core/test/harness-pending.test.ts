// SPDX-License-Identifier: Apache-2.0
// Planning in Draft, waiting as pending until quota allows, and moving tasks by hand.
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/config.js';
import { Harness } from '../src/harness.js';
import {
  FAKE_CLAUDE,
  assistantText,
  createApprovedTask,
  createDraft,
  init,
  makeRepo,
  pmSpec,
  rateLimit,
  tempDir,
  toReview,
  writeScenario,
} from './helpers.js';

const FUTURE_SEC = 4_000_000_000;

let dir: string;
let repo: string;
let harness: Harness;

beforeEach(() => {
  dir = tempDir('pending');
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

/** The PM's spec turn, also reporting the five-hour quota at `utilization`. */
const proposal = (utilization: number) => pmSpec(rateLimit('allowed', utilization, FUTURE_SEC));
/** The sessions that take an approved task to review without changing anything. */
const worked = toReview(init('worker-thread'), assistantText('done', 10_000), {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'done',
});

const status = (id: number) => harness.store.getTask(id)!.status;

/** The agent's quota reads as used up until `FUTURE_SEC`. */
function useUpQuota(): void {
  (harness as unknown as { quotas: Map<string, unknown> }).quotas.set('claude-code', {
    status: 'rejected',
    fiveHourUtilization: 1,
    sevenDayUtilization: null,
    fiveHourResetsAt: FUTURE_SEC * 1000,
    sevenDayResetsAt: null,
    resetsAt: FUTURE_SEC * 1000,
  });
}

/** Ticks until the task has nothing left to start. */
async function runAll(now = Date.now()): Promise<void> {
  for (let i = 0; i < 3; i++) {
    harness.tick(now);
    await harness.waitForIdle();
  }
}

async function plannedAndApproved() {
  const task = await createDraft(harness, { prompt: 'Add a greeting', repo });
  harness.planTask(task.id);
  await harness.waitForIdle();
  harness.approveCriteria(task.id);
  await harness.waitForIdle();
  return task;
}

/** A task stopped after its criteria were approved, as if stopped while queued. */
async function stoppedTask() {
  return createApprovedTask(harness, { prompt: 'x', repo });
}

describe('planning a draft', () => {
  it('starts the spec discussion even when quota is over the configured pause level', async () => {
    scenario(proposal(0.9));
    harness.config.quotaPauseUtilization = 0.4;
    useUpQuota();
    const task = await createDraft(harness, { prompt: 'Add a greeting', repo });
    harness.planTask(task.id);
    await harness.waitForIdle();
    expect(status(task.id)).toBe('awaiting_approval');
  });

  it('puts the task in pending once its criteria are approved', async () => {
    scenario(proposal(0.9));
    useUpQuota();
    const task = await createDraft(harness, { prompt: 'Add a greeting', repo });
    harness.planTask(task.id);
    await harness.waitForIdle();
    expect(harness.approveCriteria(task.id).status).toBe('pending');
  });

  it('marks the task as planned in Draft while it waits for approval', async () => {
    scenario(proposal(0.1));
    const task = await createDraft(harness, { prompt: 'Add a greeting', repo });
    harness.planTask(task.id);
    await harness.waitForIdle();
    expect(harness.store.getTask(task.id)!.deferred).toBe(true);
  });

  it('is refused for a task that is not a draft', async () => {
    useUpQuota();
    const task = await createApprovedTask(harness, { prompt: 'x', repo, queue: true });
    expect(() => harness.planTask(task.id)).toThrow(/only a draft/);
  });
});

describe('approving a planned draft', () => {
  it('leaves it pending while quota is used up', async () => {
    scenario(proposal(0.97), ...worked);
    const task = await plannedAndApproved();
    expect(status(task.id)).toBe('pending');
  });

  it('starts it once the quota window has reset', async () => {
    // The PM's own quota check reads the clock, so the reset is a real second away.
    const reset = Math.ceil(Date.now() / 1000) + 1;
    scenario(pmSpec(rateLimit('allowed', 0.97, reset)), ...worked);
    const task = await plannedAndApproved();
    await new Promise((resolve) => setTimeout(resolve, reset * 1000 - Date.now() + 50));
    await runAll();
    expect(status(task.id)).toBe('review');
  });

  it('starts it at once when quota is free', async () => {
    scenario(proposal(0.1), ...worked);
    const task = await plannedAndApproved();
    await runAll();
    expect(status(task.id)).toBe('review');
  });

  it('is not planned again after it was picked', async () => {
    scenario(proposal(0.1), ...worked);
    const task = await plannedAndApproved();
    expect(harness.store.getTask(task.id)!.deferred).toBe(false);
  });
});

describe('picking pending tasks', () => {
  /** Two drafts whose criteria were agreed, both pending while quota is used up. */
  async function twoPending() {
    const first = await createApprovedTask(harness, { prompt: 'One', repo, acceptance: '- a' });
    const second = await createApprovedTask(harness, { prompt: 'Two', repo, acceptance: '- b' });
    useUpQuota();
    harness.pendTask(first.id);
    harness.pendTask(second.id);
    return { first, second };
  }

  it('starts one at a time within the concurrency limit', async () => {
    scenario(...worked);
    const { first, second } = await twoPending();
    harness.tick(FUTURE_SEC * 1000 + 1);
    expect([status(first.id), status(second.id)]).toEqual(['queued', 'pending']);
  });

  it('promotes pending tasks in their user-set order', async () => {
    scenario(...worked);
    const { first, second } = await twoPending();
    harness.reorderPending(second.id, first.id);
    harness.tick(FUTURE_SEC * 1000 + 1);
    expect([status(second.id), status(first.id)]).toEqual(['queued', 'pending']);
  });

  it('refuses to reorder a task that is not pending', async () => {
    const task = await createApprovedTask(harness, { prompt: 'One', repo });
    expect(() => harness.reorderPending(task.id, null)).toThrow(/only a pending task/);
  });
});

describe('moving tasks by hand', () => {
  it('refuses to put a draft without approved criteria in pending', async () => {
    const task = await createDraft(harness, { prompt: 'x', repo });
    expect(() => harness.pendTask(task.id)).toThrow(/plan it first/);
  });

  it('takes a stopped task back to draft', async () => {
    const task = await stoppedTask();
    expect(harness.toDraft(task.id).status).toBe('backlog');
  });

  it('marks a stopped task done without merging', async () => {
    const task = await stoppedTask();
    expect(harness.completeTask(task.id).status).toBe('done');
  });

  it('marks a failed task done', async () => {
    const task = await createApprovedTask(harness, { prompt: 'x', repo });
    harness.store.updateTask(task.id, { status: 'failed' });
    expect(harness.completeTask(task.id).status).toBe('done');
  });

  it('refuses to mark a draft done', async () => {
    const task = await createDraft(harness, { prompt: 'x', repo });
    expect(() => harness.completeTask(task.id)).toThrow();
  });

  it('takes a done task back to draft', async () => {
    scenario(...worked);
    const task = await createApprovedTask(harness, { prompt: 'x', repo, queue: true });
    await harness.waitForIdle();
    harness.completeTask(task.id);
    await harness.waitForCleanup();
    expect(harness.toDraft(task.id).status).toBe('backlog');
  });

  it('reopens a done task as pending', async () => {
    scenario(...worked);
    const task = await createApprovedTask(harness, { prompt: 'x', repo, queue: true });
    await harness.waitForIdle();
    harness.completeTask(task.id);
    await harness.waitForCleanup();
    useUpQuota();
    expect(harness.pendTask(task.id).status).toBe('pending');
  });

  it('refuses to move a running task to draft', async () => {
    scenario([[init('pm-thread'), assistantText('working', 1)]]);
    const task = await createApprovedTask(harness, { prompt: 'x', repo, queue: true });
    expect(() => harness.toDraft(task.id)).toThrow(/cannot be moved|running/);
    harness.stopTask(task.id);
  });

  it('stops a pending task', async () => {
    scenario(proposal(0.97), ...worked);
    const task = await plannedAndApproved();
    expect(harness.stopTask(task.id).status).toBe('stopped');
  });
});

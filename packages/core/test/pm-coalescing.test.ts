// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Task } from '@harnessboard/shared';
import { defaultConfig } from '../src/config.js';
import { PmWorkflow, pmWork } from '../src/pm.js';
import type { PmHost } from '../src/pm.js';
import type { SessionPlan } from '../src/session-plan.js';
import type { SessionOutcome } from '../src/runner.js';
import { Store } from '../src/store.js';
import { DISPATCH_PLAN, makeRepo, tempDir } from './helpers.js';

const completed: SessionOutcome = {
  reason: 'completed',
  finalText: 'done',
  quota: null,
  contextWindow: null,
  detail: null,
  usage: null,
};
const input = {
  plan: DISPATCH_PLAN,
  workspace: 'shared',
  agentId: 'claude',
  goal: 'Inspect',
  acceptance: 'Inspected',
  scope: 'repo',
  access: 'readOnly',
};

let store: Store;
let task: Task;
let host: PmHost;
let engine: PmWorkflow;
let controller: AbortController;
let running: Promise<void>;
let ids: string[];
/** Worker turns, with the way to end each. Workers start concurrently, so find by session. */
let turns: { sessionId: string; finish: () => void; fail: () => void }[];
/** Prompt of every PM turn, in order. */
let pmPrompts: string[];
let pmActions: (() => Promise<void>)[];
/** One call per coordination pass that looks for unread worker results; see `pass`. */
let consulted: ReturnType<typeof vi.spyOn>;

function build(): void {
  engine = new PmWorkflow(host, task, controller.signal);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  store = new Store(':memory:');
  controller = new AbortController();
  const repo = makeRepo();
  task = store.createTask({
    title: 'Coalescing',
    prompt: 'Inspect',
    repoPath: repo,
    baseRef: 'main',
    workspace: 'base',
    pm: {
      agentId: 'claude',
      model: null,
      effort: null,
      workers: [{ agentId: 'claude', models: [null] }],
      dispatchPolicy: { strategy: 'costFirst', maxWorkers: 6, maxExtraTokenRatio: 0.2 },
    },
    verifyCommand: null,
    acceptance: '- inspect',
    confirmPlan: true,
    contextPolicy: {},
    permission: { allowedTools: [] },
    agents: { implementer: 'claude' },
  });
  task = store.updateTask(task.id, { worktreePath: repo });
  store.appendEvent(task.id, null, 'criteria_approved', { criteria: task.acceptance });
  ids = [];
  turns = [];
  pmPrompts = [];
  pmActions = [];
  host = {
    store,
    config: {
      ...defaultConfig({}),
      dataDir: tempDir('pm-coalescing'),
      // The watchdog has its own tests; keep its clocks out of these.
      pmWatchdog: { ...defaultConfig({}).pmWatchdog, idleMinutes: 10_000, defaultMinutes: 10_000 },
    },
    run: vi.fn(async (_task, plan: SessionPlan, sessionId, signal) => {
      if (plan.role === 'pm') {
        pmPrompts.push(plan.prompt);
        await pmActions[pmPrompts.length - 1]?.();
        return completed;
      }
      return new Promise<SessionOutcome>((resolve) => {
        turns.push({
          sessionId,
          finish: () => resolve(completed),
          fail: () => resolve({ ...completed, reason: 'error', detail: 'boom' }),
        });
        signal.addEventListener('abort', () => resolve({ ...completed, reason: 'stopped' }), {
          once: true,
        });
      });
    }),
    status: (_id, status) => {
      store.updateTask(task.id, { status });
    },
    blocked: () => false,
    permissions: () => [],
    answer: vi.fn(),
    notice: vi.fn(),
  };
  build();
  consulted = vi.spyOn(
    PmWorkflow.prototype as unknown as { unreadResults: () => unknown },
    'unreadResults',
  );
});

afterEach(async () => {
  consulted.mockRestore();
  controller.abort();
  await running?.catch(() => undefined);
  store.close();
  vi.useRealTimers();
});

async function until(condition: () => boolean): Promise<void> {
  // performance.now is not faked; git runs in real child processes.
  const limit = performance.now() + 8000;
  while (!condition() && performance.now() < limit) await new Promise((r) => setImmediate(r));
  expect(condition()).toBe(true);
}
const updates = () => store.eventsOfKind(task.id, 'pm_worker_update');
/**
 * Runs one more coordination pass and waits for it to look for unread results. Use it before
 * asserting that nothing happened: the pass sees every event stored so far.
 */
async function pass(): Promise<void> {
  engine.notify('state');
  const seen = consulted.mock.calls.length;
  await until(() => consulted.mock.calls.length > seen);
}
async function advanceSeconds(seconds: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(seconds * 1000);
}
/** The first PM turn dispatches `count` read-only workers and waits. */
async function startWorkers(count: number, agentId = 'claude'): Promise<void> {
  pmActions[0] = async () => {
    for (let i = 0; i < count; i++) {
      const work = (await engine.call('dispatch', { ...input, agentId })) as { workId: string };
      ids.push(work.workId);
    }
    await engine.call('wait', {});
  };
  running = engine.run();
  await until(() => turns.length === count);
}
/** Ends a worker and waits until its result event is stored. */
async function deliver(index: number, how: 'finish' | 'fail' = 'finish'): Promise<void> {
  const before = updates().length;
  const sessionId = pmWork(store, task.id).find((w) => w.id === ids[index])!.sessionId;
  turns.find((t) => t.sessionId === sessionId)![how]();
  await until(() => updates().length === before + 1);
}
/** PM turns after the first one, which dispatched the workers. */
const wakes = () => pmPrompts.length - 1;
function stopTask(): Promise<void> {
  controller.abort();
  return running;
}
function restart(): void {
  controller = new AbortController();
  build();
  running = engine.run();
}

it('wakes the PM at once when only one worker runs', async () => {
  await startWorkers(1);
  await deliver(0);
  await until(() => wakes() === 1);
});

it('holds the first delivery while three workers run', async () => {
  await startWorkers(3);
  await deliver(0);
  await pass();
  expect(wakes()).toBe(0);
});

it('wakes the PM once both results reach the number of running workers', async () => {
  await startWorkers(4);
  await deliver(0);
  await deliver(1);
  await until(() => wakes() === 1);
  await pass();
  expect(wakes()).toBe(1);
});

it('wakes the PM when the oldest result has waited 20 seconds', async () => {
  await startWorkers(3);
  await deliver(0);
  await pass();
  await advanceSeconds(19);
  await pass();
  expect(wakes()).toBe(0);
  await advanceSeconds(1);
  await until(() => wakes() === 1);
});

it('measures the 20 seconds from the first held result, not from a later one', async () => {
  await startWorkers(5);
  await deliver(0);
  await advanceSeconds(15);
  await deliver(1);
  await pass();
  expect(wakes()).toBe(0);
  await advanceSeconds(5);
  await until(() => wakes() === 1);
});

it('wakes the PM at once when a worker fails', async () => {
  await startWorkers(3);
  await deliver(0, 'fail');
  await until(() => wakes() === 1);
});

it('shows the PM the result it held back', async () => {
  await startWorkers(3);
  await deliver(0);
  await advanceSeconds(20);
  await until(() => wakes() === 1);
  expect(pmPrompts[1]).toContain(ids[0]);
});

it('wakes the PM for the delivery of the last running worker', async () => {
  await startWorkers(3);
  await deliver(0);
  await deliver(1);
  await until(() => wakes() === 1);
  await deliver(2);
  await until(() => wakes() === 2);
});

it('does not wake the PM again for results a user-message turn already showed', async () => {
  await startWorkers(3);
  await deliver(0);
  await pass();
  engine.notify();
  await until(() => wakes() === 1);
  await advanceSeconds(60);
  await pass();
  expect(wakes()).toBe(1);
});

it('turns grouping off with a delay of 0', async () => {
  host.config = { ...host.config, pmCoalescing: { maxDelaySeconds: 0, thresholdCap: 3 } };
  build();
  await startWorkers(3);
  await deliver(0);
  await until(() => wakes() === 1);
});

it('keeps no timer after the task stops with results held', async () => {
  await startWorkers(3);
  await deliver(0);
  await pass();
  await stopTask();
  expect(vi.getTimerCount()).toBe(0);
});

it('does not wake the PM again for held results the restarted PM turn already showed', async () => {
  await startWorkers(3);
  await deliver(0);
  await pass();
  await stopTask();
  restart();
  await until(() => pmPrompts.length === 2);
  await advanceSeconds(120);
  await pass();
  expect(pmPrompts).toHaveLength(2);
});

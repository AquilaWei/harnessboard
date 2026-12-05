// SPDX-License-Identifier: Apache-2.0
// Integration tests: real git worktrees, the fake agent CLI, and a temporary database.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/config.js';
import { Harness } from '../src/harness.js';
import {
  FAKE_CLAUDE,
  assistantText,
  createApprovedTask,
  errorResult,
  exitWith,
  hang,
  init,
  makeRepo,
  rateLimit,
  result,
  tempDir,
  toReview,
  writeScenario,
} from './helpers.js';

interface FakeRun {
  args: string[];
  cwd: string;
  received: string[];
}

let dir: string;
let repo: string;
let harness: Harness;
const FUTURE_SEC = 4_000_000_000;

beforeEach(() => {
  dir = tempDir('harness');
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

async function waitForStatus(id: number, status: string): Promise<void> {
  while (harness.store.getTask(id)!.status !== status) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A worker that does its work without changing anything, so the PM can accept at once. */
const quietWorker = [init('worker-thread'), assistantText('all done', 20_000), result('all done')];

/** An approved task, queued, named so its branch is `hb/1-fix-the-bug`. */
const runTask = () => createApprovedTask(harness, { prompt: 'Fix the bug', repo, queue: true });

describe('an approved task whose worker delivers', () => {
  beforeEach(() => {
    scenario(...toReview(...quietWorker));
  });

  it('moves to review once the PM accepts', async () => {
    const task = await runTask();
    await harness.waitForIdle();
    expect(harness.store.getTask(task.id)!.status).toBe('review');
  });

  it('runs the worker inside the task worktree', async () => {
    const task = await runTask();
    await harness.waitForIdle();
    expect(fakeRuns()[1]!.cwd).toBe(harness.store.getTask(task.id)!.worktreePath);
  });

  it('puts the worktree on a branch named after the task', async () => {
    const task = await runTask();
    await harness.waitForIdle();
    expect(harness.store.getTask(task.id)!.branch).toBe('hb/1-fix-the-bug');
  });

  it('sends the task prompt to the PM', async () => {
    await runTask();
    await harness.waitForIdle();
    expect(fakeRuns()[0]!.received[0]).toContain('Fix the bug');
  });

  it('records the context window the agent reported', async () => {
    await runTask();
    await harness.waitForIdle();
    expect(harness.store.lastKnownContextWindow('claude')).toBe(100_000);
  });
});

describe('a worker that crosses the soft threshold', () => {
  it('is asked to wrap up mid-session', async () => {
    const [dispatch, , secretary, accept] = toReview();
    scenario(
      dispatch!,
      [
        [init('worker-thread'), assistantText('working', 45_000)],
        [assistantText('Done: parser.', 46_000), result('Done: parser.')],
      ],
      secretary!,
      accept!,
    );
    const task = await createApprovedTask(harness, {
      prompt: 'Build it',
      repo,
      compactPct: 0,
      softPct: 30,
      hardPct: 60,
    });
    harness.queueTask(task.id);
    await harness.waitForIdle();
    expect(fakeRuns()[1]!.received[1]).toContain('Context usage has reached 45%');
  });
});

describe('a worker that crosses the hard threshold', () => {
  it('is killed and ends with context_hard_limit', async () => {
    scenario(...toReview(init('worker-thread'), assistantText('huge', 70_000), hang));
    const task = await createApprovedTask(harness, {
      prompt: 'Build it',
      repo,
      compactPct: 0,
      softPct: 30,
      hardPct: 60,
    });
    harness.queueTask(task.id);
    await harness.waitForIdle();
    expect(harness.store.listSessions(task.id).find((s) => s.role === 'worker')!.endReason).toBe(
      'context_hard_limit',
    );
  });
});

describe('a PM turn that hits the usage limit', () => {
  it('waits for quota', async () => {
    scenario(
      [[init('pm-thread'), rateLimit('rejected', 1, FUTURE_SEC), errorResult(429)]],
      ...toReview(...quietWorker),
    );
    const task = await runTask();
    await harness.waitForIdle();
    expect(harness.store.getTask(task.id)!.status).toBe('waiting_quota');
  });

  it('resumes the PM conversation once the reset time has passed', async () => {
    // The PM's own quota check reads the clock, so the reset is a real second away.
    const reset = Math.ceil(Date.now() / 1000) + 1;
    scenario(
      [[init('pm-thread'), rateLimit('rejected', 1, reset), errorResult(429)]],
      ...toReview(...quietWorker),
    );
    await runTask();
    await harness.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, reset * 1000 - Date.now() + 50));
    harness.tick();
    await harness.waitForIdle();
    expect(fakeRuns()[1]!.args).toContain('--resume');
  });
});

describe('quota utilisation above the pause threshold', () => {
  it('keeps new tasks queued', async () => {
    const [first, ...rest] = toReview(...quietWorker);
    scenario(
      [[init('pm-thread'), rateLimit('allowed', 0.97, FUTURE_SEC), ...first![0]!.slice(1)]],
      ...rest,
    );
    await createApprovedTask(harness, { prompt: 'First', repo, queue: true });
    await harness.waitForIdle();
    const second = await createApprovedTask(harness, { prompt: 'Second', repo, queue: true });
    await harness.waitForIdle();
    expect(harness.store.getTask(second.id)!.status).toBe('queued');
  });
});

describe('restarting the harness', () => {
  it('restores the last reported quota', async () => {
    const [first, ...rest] = toReview(...quietWorker);
    scenario(
      [[init('pm-thread'), rateLimit('allowed', 0.4, FUTURE_SEC), ...first![0]!.slice(1)]],
      ...rest,
    );
    await createApprovedTask(harness, { prompt: 'First', repo, queue: true });
    await harness.waitForIdle();
    const restarted = new Harness(harness.config, harness.store);
    expect(restarted.status().quotas['claude-code']?.fiveHourUtilization).toBe(0.4);
  });
});

describe('stopping a running task', () => {
  it('kills the agent and marks the task stopped', async () => {
    scenario([[init('pm-thread'), hang]]);
    const task = await runTask();
    await waitForStatus(task.id, 'running');
    harness.stopTask(task.id);
    await harness.waitForIdle();
    expect(harness.store.getTask(task.id)!.status).toBe('stopped');
  });
});

describe('setAllowedTools', () => {
  it('replaces the rules of a task that is not running', async () => {
    const task = await createApprovedTask(harness, { prompt: 'x', repo });
    const updated = harness.setAllowedTools(task.id, ['Bash(npm *)', ' WebSearch ', 'Bash(npm *)']);
    expect(updated.permission.allowedTools).toEqual(['Bash(npm *)', 'WebSearch']);
  });

  it('passes the new rules to the next worker', async () => {
    scenario(...toReview(...quietWorker));
    const task = await createApprovedTask(harness, { prompt: 'x', repo });
    harness.setAllowedTools(task.id, ['Bash(./gradlew *)']);
    harness.queueTask(task.id);
    await harness.waitForIdle();
    expect(fakeRuns()[1]!.args).toContain('Bash(./gradlew *)');
  });

  it('rejects a rule that is not a tool rule', async () => {
    const task = await createApprovedTask(harness, { prompt: 'x', repo });
    expect(() => harness.setAllowedTools(task.id, ['please allow npm'])).toThrow(/not a tool rule/);
  });

  it('refuses while the task is running', async () => {
    scenario([[init('pm-thread'), hang]]);
    const task = await runTask();
    await waitForStatus(task.id, 'running');
    expect(() => harness.setAllowedTools(task.id, ['WebSearch'])).toThrow(/stop it before/);
  });
});

describe('commitDiff', () => {
  it('refuses a ref that is not a commit of the task', async () => {
    scenario(...toReview(...quietWorker));
    const task = await runTask();
    await harness.waitForIdle();
    await expect(harness.commitDiff(task.id, '--output=/tmp/x')).rejects.toThrow(
      /is not on task 1's branch/,
    );
  });
});

describe('deleting a task', () => {
  /** A task the PM took to review, so it has sessions, events and a worktree. */
  const reviewed = async () => {
    scenario(...toReview(...quietWorker));
    const task = await runTask();
    await harness.waitForIdle();
    return task;
  };

  it('removes the task with its sessions and events', async () => {
    const task = await reviewed();
    await harness.deleteTask(task.id);
    expect([
      harness.store.getTask(task.id),
      harness.store.listSessions(task.id),
      harness.store.listEvents(task.id),
    ]).toEqual([undefined, [], []]);
  });

  it('removes its worktree directory', async () => {
    const task = await reviewed();
    const worktree = harness.store.getTask(task.id)!.worktreePath!;
    await harness.deleteTask(task.id);
    expect(existsSync(worktree)).toBe(false);
  });

  it('keeps its branch so committed work can still be merged', async () => {
    const task = await reviewed();
    await harness.deleteTask(task.id);
    expect(git(repo, 'branch', '--list', 'hb/1-fix-the-bug')).toContain('hb/1-fix-the-bug');
  });

  it('works when the worktree directory was already deleted by hand', async () => {
    const task = await reviewed();
    rmSync(harness.store.getTask(task.id)!.worktreePath!, { recursive: true });
    await harness.deleteTask(task.id);
    expect(harness.store.getTask(task.id)).toBeUndefined();
  });

  it('refuses while the task is running', async () => {
    scenario([[init('pm-thread'), hang]]);
    const task = await runTask();
    await waitForStatus(task.id, 'running');
    await expect(harness.deleteTask(task.id)).rejects.toThrow(/stop it before deleting/);
  });

  it('tells subscribers the task is gone', async () => {
    const task = await createApprovedTask(harness, { prompt: 'Fix the bug', repo });
    const seen: unknown[] = [];
    harness.subscribe((event) => seen.push(event));
    await harness.deleteTask(task.id);
    expect(seen).toEqual([{ type: 'deleted', taskId: task.id }]);
  });
});

describe('creating a task', () => {
  it('accepts a repository path starting with ~', async () => {
    const home = path.relative(os.homedir(), repo);
    const task = await createApprovedTask(harness, { prompt: 'x', repo: `~/${home}` });
    expect(task.repoPath).toBe(repo);
  });

  it('rejects allowed tools that are not tool rules', async () => {
    await expect(
      createApprovedTask(harness, {
        prompt: 'x',
        repo,
        allowedTools: ['anything is fine locally'],
      }),
    ).rejects.toThrow(/not a tool rule: "anything is fine locally"/);
  });

  it('gives the git preset when no rules are given', async () => {
    const task = await createApprovedTask(harness, { prompt: 'x', repo });
    expect(task.permission.allowedTools).toContain('Bash(git commit *)');
  });

  it('rejects an invalid context policy', async () => {
    await expect(
      createApprovedTask(harness, { prompt: 'x', repo, softPct: 60, hardPct: 50 }),
    ).rejects.toThrow(RangeError);
  });
});

describe('updateSettings', () => {
  it('applies a new concurrency limit', () => {
    harness.updateSettings({ maxConcurrent: 3 });
    expect(harness.status().maxConcurrent).toBe(3);
  });

  it('rejects keys that are not editable', () => {
    expect(() => harness.updateSettings({ port: 1 } as never)).toThrow(/unknown settings: port/);
  });

  it('leaves settings unchanged when a value is invalid', () => {
    expect(() => harness.updateSettings({ maxConcurrent: 3, quotaPauseUtilization: 2 })).toThrow();
    expect(harness.settings().maxConcurrent).toBe(1);
  });

  it('uses the default context policy for new tasks', async () => {
    harness.updateSettings({ defaultContextPolicy: { size: 'large' } });
    const task = await createApprovedTask(harness, { prompt: 'x', repo });
    expect(task.contextPolicy).toEqual({ size: 'large' });
  });
});

describe('a PM that exits before producing a result', () => {
  beforeEach(() => {
    scenario([[exitWith(1, 'No conversation found')]], ...toReview(...quietWorker));
  });

  it('reports its stderr in a notice', async () => {
    const task = await runTask();
    await harness.waitForIdle();
    const notices = harness.store.listEvents(task.id).map((e) => JSON.stringify(e.data));
    expect(notices.some((n) => n.includes('No conversation found'))).toBe(true);
  });

  it('starts a fresh conversation when retried instead of resuming one that does not exist', async () => {
    const task = await runTask();
    await harness.waitForIdle();
    harness.queueTask(task.id);
    await harness.waitForIdle();
    expect(fakeRuns()[1]!.args).not.toContain('--resume');
  });
});

describe('an agent CLI that cannot be found', () => {
  it('fails the task with a hint about HARNESSBOARD_CLAUDE_PATH', async () => {
    const config = {
      ...harness.config,
      agents: {
        claude: {
          provider: 'claude-code' as const,
          command: path.join(dir, 'no-such-claude'),
          model: null,
        },
      },
    };
    const missing = new Harness(config, harness.store);
    const task = await createApprovedTask(missing, { prompt: 'x', repo, queue: true });
    await missing.waitForIdle();
    const notices = missing.store.listEvents(task.id).map((e) => JSON.stringify(e.data));
    expect(notices.some((n) => n.includes('HARNESSBOARD_CLAUDE_PATH'))).toBe(true);
  });
});

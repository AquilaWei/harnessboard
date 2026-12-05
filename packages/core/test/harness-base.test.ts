// SPDX-License-Identifier: Apache-2.0
// Tasks that work directly on the base branch in the repository folder, with real git.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/config.js';
import { Harness } from '../src/harness.js';
import {
  FAKE_CLAUDE,
  assistantText,
  commitAll,
  createApprovedTask,
  init,
  makeRepo,
  oneTurn,
  pmAccept,
  result,
  tempDir,
  toReview,
  writeFile,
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

beforeEach(() => {
  dir = tempDir('base');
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
  return readFileSync(process.env.FAKE_CLAUDE_LOG!, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as FakeRun);
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();

/** Writes and commits a file, as an agent (or the user) would. */
function commitFile(cwd: string, file: string, content: string): void {
  writeFileSync(path.join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', `feat: add ${file}`);
}

/** An approved task working directly on the base branch in the repository folder. */
function createBaseTask(prompt = 'Add a greeting', queue = true) {
  return createApprovedTask(harness, { prompt, repo, workspace: 'base', queue });
}

/** A worker that commits `file` in the folder it works in. */
const adds = (file: string) => [
  init('worker-thread'),
  writeFile(file, 'hi\n'),
  commitAll(`feat: add ${file}`),
  result('done'),
];

/** A worker that talks but changes nothing. */
const TALK = [init('worker-thread'), assistantText('done', 10_000), result('done')];

/** A base task whose worker wrote and committed hello.txt, waiting in review. */
async function reviewedBaseTask() {
  scenario(...toReview(...adds('hello.txt')));
  const task = await createBaseTask();
  await harness.waitForIdle();
  return task;
}

describe('creating a task', () => {
  it('works in a worktree when no workspace is given', async () => {
    const task = await createApprovedTask(harness, { prompt: 'x', repo });
    expect(task.workspace).toBe('worktree');
  });

  it('records the base workspace', async () => {
    const task = await createBaseTask('x', false);
    expect(task.workspace).toBe('base');
  });

  it('refuses an unknown workspace', async () => {
    await expect(
      createApprovedTask(harness, { prompt: 'x', repo, workspace: 'elsewhere' as 'base' }),
    ).rejects.toThrow('unknown workspace elsewhere; use worktree or base');
  });
});

describe('running a base task', () => {
  it('runs the PM and its worker in the repository folder', async () => {
    await reviewedBaseTask();
    expect([fakeRuns()[0]!.cwd, fakeRuns()[1]!.cwd]).toEqual([repo, repo]);
  });

  it('writes its files in the repository folder', async () => {
    await reviewedBaseTask();
    expect(readFileSync(path.join(repo, 'hello.txt'), 'utf8')).toBe('hi\n');
  });

  it('records the repository folder as where it works', async () => {
    const task = await reviewedBaseTask();
    expect(harness.store.getTask(task.id)!.worktreePath).toBe(repo);
  });

  it('creates no worktree', async () => {
    await reviewedBaseTask();
    expect([
      git(repo, 'worktree', 'list').split('\n'),
      existsSync(path.join(dir, 'data', 'wt')),
    ]).toEqual([[expect.stringContaining(repo.replaceAll('\\', '/'))], false]);
  });

  it('creates no branch', async () => {
    const task = await reviewedBaseTask();
    expect([
      git(repo, 'branch', '--format=%(refname:short)'),
      harness.store.getTask(task.id)!.branch,
    ]).toEqual(['main', null]);
  });

  it('commits on the base branch', async () => {
    await reviewedBaseTask();
    expect(git(repo, 'show', 'main:hello.txt')).toBe('hi');
  });

  it('records the commit the base was at when it started', async () => {
    const start = git(repo, 'rev-parse', 'HEAD');
    const task = await reviewedBaseTask();
    expect(harness.store.getTask(task.id)!.startCommit).toBe(start);
  });

  it('fails with a clear notice when the base is not checked out in the folder', async () => {
    git(repo, 'checkout', '-q', '-b', 'other');
    const task = await createApprovedTask(harness, {
      prompt: 'x',
      repo,
      baseRef: 'main',
      workspace: 'base',
      queue: true,
    });
    await harness.waitForIdle();
    const notice = harness.store.lastEvent(task.id, 'notice')!.data as { message: string };
    expect([harness.store.getTask(task.id)!.status, notice.message]).toEqual([
      'failed',
      `task failed: task 1 works directly on main, but ${repo} does not have that branch ` +
        'checked out; check it out there and start the task again',
    ]);
  });
});

describe('reviewing a base task', () => {
  it('shows only the changes made since the task started', async () => {
    commitFile(repo, 'before.txt', 'earlier work\n');
    const task = await reviewedBaseTask();
    const { diff } = await harness.diff(task.id);
    expect([diff.includes('hello.txt'), diff.includes('before.txt')]).toEqual([true, false]);
  });

  it('lists only the commits made since the task started', async () => {
    commitFile(repo, 'before.txt', 'earlier work\n');
    const task = await reviewedBaseTask();
    const commits = await harness.commits(task.id);
    expect(commits.map((c) => c.subject)).toEqual(['feat: add hello.txt']);
  });

  it('goes straight to done when approved, without a merge commit', async () => {
    const task = await reviewedBaseTask();
    const head = git(repo, 'rev-parse', 'HEAD');
    harness.completeTask(task.id);
    expect([harness.store.getTask(task.id)!.status, git(repo, 'rev-parse', 'HEAD')]).toEqual([
      'done',
      head,
    ]);
  });

  it('refuses to merge, since its commits are on the base already', async () => {
    const task = await reviewedBaseTask();
    await expect(harness.mergeTask(task.id)).rejects.toThrow(
      'task 1 works directly on main, so there is nothing to merge; mark it done',
    );
  });
});

describe('a second base task on the same repository', () => {
  it('is refused while the first one waits for review', async () => {
    await reviewedBaseTask();
    const second = await createBaseTask('Another change', false);
    expect(() => harness.queueTask(second.id)).toThrow(
      `task 1 already works directly on main in ${repo} (review); ` +
        'finish or stop it before starting task 2',
    );
  });

  it('can start once the first one is done', async () => {
    const first = await reviewedBaseTask();
    harness.completeTask(first.id);
    const second = await createBaseTask('Another change', false);
    expect(harness.queueTask(second.id).status).toBe('queued');
  });

  it('does not keep a worktree task from starting', async () => {
    await reviewedBaseTask();
    const other = await createApprovedTask(harness, { prompt: 'x', repo });
    expect(harness.queueTask(other.id).status).toBe('queued');
  });
});

describe('a base task after the folder switched to another branch', () => {
  /** A reviewed base task restarted after the folder moved to branch `other`. */
  async function restartedOnOtherBranch() {
    scenario(...toReview(...TALK), oneTurn('pm-thread', pmAccept()));
    const task = await createBaseTask();
    await harness.waitForIdle();
    git(repo, 'checkout', '-q', '-b', 'other');
    harness.queueTask(task.id);
    await harness.waitForIdle();
    return task;
  }

  it('fails to restart without running an agent', async () => {
    const task = await restartedOnOtherBranch();
    expect([harness.store.getTask(task.id)!.status, fakeRuns().length]).toEqual(['failed', 4]);
  });

  it('counts again from where the folder is when restarted on its branch again', async () => {
    const task = await restartedOnOtherBranch();
    git(repo, 'checkout', '-q', 'main');
    commitFile(repo, 'later.txt', 'user work\n');
    const later = git(repo, 'rev-parse', 'HEAD');
    harness.queueTask(task.id);
    await harness.waitForIdle();
    expect([fakeRuns().length, harness.store.getTask(task.id)!.startCommit]).toEqual([5, later]);
  });
});

/** Base task 1 committed hello.txt and is done; base task 2 then committed world.txt. */
async function doneTaskThenAnother() {
  scenario(...toReview(...adds('hello.txt')), ...toReview(...adds('world.txt')));
  const first = await createBaseTask();
  await harness.waitForIdle();
  harness.completeTask(first.id);
  const second = await createBaseTask('Another change');
  await harness.waitForIdle();
  harness.completeTask(second.id);
  return first;
}

describe('a done base task after another base task worked in the folder', () => {
  it('shows only its own changes', async () => {
    const first = await doneTaskThenAnother();
    const { diff } = await harness.diff(first.id);
    expect([diff.includes('hello.txt'), diff.includes('world.txt')]).toEqual([true, false]);
  });

  it('lists only its own commits', async () => {
    const first = await doneTaskThenAnother();
    const commits = await harness.commits(first.id);
    expect(commits.map((c) => c.subject)).toEqual(['feat: add hello.txt']);
  });

  it('does not list uncommitted files left in the folder later', async () => {
    const first = await doneTaskThenAnother();
    writeFileSync(path.join(repo, 'draft.txt'), 'not committed\n');
    expect((await harness.diff(first.id)).untracked).toEqual([]);
  });
});

/** A worktree task that committed feature.txt and waits in review, and a base task not started. */
async function reviewedWorktreeTaskAndBaseTask() {
  scenario(...toReview(...adds('feature.txt')), ...toReview(...TALK));
  const worktree = await createApprovedTask(harness, {
    prompt: 'Add a feature',
    repo,
    queue: true,
  });
  await harness.waitForIdle();
  const base = await createBaseTask('Work on main', false);
  return { worktree, base };
}

describe('merging a worktree task into a branch a base task works on', () => {
  async function refusedMerge() {
    const { worktree, base } = await reviewedWorktreeTaskAndBaseTask();
    harness.queueTask(base.id);
    await harness.waitForIdle();
    const head = git(repo, 'rev-parse', 'HEAD');
    const merge = harness.mergeTask(worktree.id);
    return { merge, head };
  }

  it('is refused', async () => {
    const { merge } = await refusedMerge();
    await expect(merge).rejects.toThrow(
      `task 2 works directly on main in ${repo} (review); finish or stop it before merging task 1`,
    );
  });

  it('leaves the base branch and the folder as they were', async () => {
    const { merge, head } = await refusedMerge();
    await merge.catch(() => {});
    expect([git(repo, 'rev-parse', 'HEAD'), existsSync(path.join(repo, 'feature.txt'))]).toEqual([
      head,
      false,
    ]);
  });
});

describe('a base task while a merge into its branch is in progress', () => {
  it('cannot be queued', async () => {
    const { worktree, base } = await reviewedWorktreeTaskAndBaseTask();
    const merge = harness.mergeTask(worktree.id);
    expect(() => harness.queueTask(base.id)).toThrow(
      `task 1 is being merged into main in ${repo}; start task 2 again once the merge is done`,
    );
    await merge;
  });

  it('can be queued once the merge is done', async () => {
    const { worktree, base } = await reviewedWorktreeTaskAndBaseTask();
    await harness.mergeTask(worktree.id);
    expect(harness.queueTask(base.id).status).toBe('queued');
  });
});

describe('deleting a base task', () => {
  it('keeps the repository folder and its files', async () => {
    const task = await reviewedBaseTask();
    await harness.deleteTask(task.id);
    expect(readFileSync(path.join(repo, 'hello.txt'), 'utf8')).toBe('hi\n');
  });

  it('keeps every branch', async () => {
    const task = await reviewedBaseTask();
    await harness.deleteTask(task.id);
    expect(git(repo, 'branch', '--format=%(refname:short)')).toBe('main');
  });

  it('keeps uncommitted changes in the folder', async () => {
    const task = await reviewedBaseTask();
    writeFileSync(path.join(repo, 'draft.txt'), 'not committed\n');
    await harness.deleteTask(task.id);
    expect(readFileSync(path.join(repo, 'draft.txt'), 'utf8')).toBe('not committed\n');
  });
});

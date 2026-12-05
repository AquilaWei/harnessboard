// SPDX-License-Identifier: Apache-2.0
// Tasks of the retired kanban and Loop workflows: listed, then deleted after a backup.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/config.js';
import { Harness } from '../src/harness.js';
import { Store } from '../src/store.js';
import { FAKE_CLAUDE, tempDir } from './helpers.js';

let dataDir: string;
let harness: Harness;

/** Opens a harness whose database already holds one PM task and one kanban task. */
beforeEach(() => {
  dataDir = path.join(tempDir('legacy'), 'data');
  const config = {
    ...defaultConfig({}),
    dataDir,
    agents: { claude: { provider: 'claude-code' as const, command: FAKE_CLAUDE, model: null } },
  };
  const seed = Harness.open(config);
  const pm = {
    agentId: 'claude',
    model: null,
    effort: null,
    workers: [{ agentId: 'claude', models: [null] }],
  };
  const task = {
    pm,
    prompt: 'p',
    repoPath: '/repo',
    baseRef: 'main',
    workspace: 'base' as const,
    verifyCommand: null,
    acceptance: null,
    confirmPlan: false,
    agents: { implementer: 'claude' },
    contextPolicy: { size: 'small' as const },
    permission: { allowedTools: [] },
  };
  seed.store.createTask({ ...task, title: 'old kanban task' });
  seed.store.createTask({ ...task, title: 'pm task' });
  seed.store.close();
  const db = new DatabaseSync(path.join(dataDir, 'harness.db'));
  db.exec(`UPDATE tasks SET workflow = 'legacy' WHERE id = 1`);
  db.close();
  harness = Harness.open(config);
});

afterEach(async () => {
  await harness.shutdown();
  harness.store.close();
});

describe('legacy tasks', () => {
  it('are listed with their title and repository', () => {
    expect(harness.legacyTasks()).toEqual([
      { id: 1, title: 'old kanban task', status: 'backlog', repoPath: '/repo' },
    ]);
  });

  it('are gone after deleting them', async () => {
    await harness.deleteLegacyTasks();
    expect(harness.legacyTasks()).toEqual([]);
  });

  it('leave PM tasks in place when deleted', async () => {
    await harness.deleteLegacyTasks();
    expect(harness.store.listTasks().map((t) => t.title)).toEqual(['pm task']);
  });

  it('are kept in the backup taken before deleting them', async () => {
    const backup = await harness.deleteLegacyTasks();
    expect(new Store(backup!).legacyTasks().map((t) => t.title)).toEqual(['old kanban task']);
  });

  it('are backed up into the data folder', async () => {
    const backup = await harness.deleteLegacyTasks();
    expect([path.dirname(backup!), existsSync(backup!)]).toEqual([
      path.join(dataDir, 'backups'),
      true,
    ]);
  });
});

describe('deleting legacy tasks when there are none', () => {
  it('writes no backup', async () => {
    await harness.deleteLegacyTasks();
    expect(await harness.deleteLegacyTasks()).toBeNull();
  });
});

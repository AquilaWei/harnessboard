// SPDX-License-Identifier: Apache-2.0
// Events of the retired PM secretary: deleted at startup, after a backup.
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/config.js';
import { Harness } from '../src/harness.js';
import { Store } from '../src/store.js';
import { tempDir } from './helpers.js';

let dataDir: string;
let harness: Harness;
let taskId: number;

const pm = { agentId: 'claude', model: null, effort: null, workers: [] };
const newTask = {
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

beforeEach(() => {
  dataDir = path.join(tempDir('retired'), 'data');
  harness = Harness.open({ ...defaultConfig({}), dataDir });
  taskId = harness.store.createTask({ ...newTask, title: 't' }).id;
});
afterEach(async () => {
  await harness.shutdown();
  harness.store.close();
});

function backups(): string[] {
  const dir = path.join(dataDir, 'backups');
  return existsSync(dir) ? readdirSync(dir) : [];
}

describe('starting with events of the retired secretary', () => {
  beforeEach(() => {
    harness.store.appendEvent(taskId, null, 'pm_secretary_batch', {});
    harness.store.appendEvent(taskId, null, 'pm_turn', {});
  });

  it('deletes them', async () => {
    await harness.start();
    expect(harness.store.hasRetiredEvents()).toBe(false);
  });

  it('keeps the other events', async () => {
    await harness.start();
    expect(harness.store.eventsOfKinds(taskId, ['pm_turn']).map((e) => e.kind)).toEqual([
      'pm_turn',
    ]);
  });

  it('keeps them in a backup in the data folder', async () => {
    await harness.start();
    const [file] = backups();
    const backup = new Store(path.join(dataDir, 'backups', file!));
    const kept = backup.hasRetiredEvents();
    backup.close();
    expect(kept).toBe(true);
  });
});

describe('starting without events of the retired secretary', () => {
  it('writes no backup', async () => {
    await harness.start();
    expect(backups()).toEqual([]);
  });
});

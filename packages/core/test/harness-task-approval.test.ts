// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Harness } from '../src/harness.js';
import { defaultConfig } from '../src/config.js';
import { makeRepo, tempDir } from './helpers.js';

let harness: Harness;
let taskId: number;
let dataDir: string;
const event = {
  kind: 'permission_request' as const,
  requestId: 'rpc-1',
  toolName: 'Bash',
  summary: 'test',
  suggestedRules: [],
  input: { command: 'pnpm test' },
};
beforeEach(async () => {
  dataDir = path.join(tempDir('approval'), 'data');
  harness = Harness.open({ ...defaultConfig({}), dataDir });
  // Security's model never answers here; these tests answer for it.
  vi.spyOn(harness.security, 'review').mockReturnValue(new Promise(() => {}));
  const task = await harness.createTask({
    prompt: 'Verify project',
    repo: makeRepo(),
  });
  taskId = task.id;
  // Creating a task starts its planning run, and the end of that run drops the task's pending
  // requests: stop it now, so it can not end in the middle of a test.
  harness.stopTask(taskId);
  await harness.waitForIdle();
});
afterEach(async () => {
  await harness.shutdown();
  harness.store.close();
});

it('keeps a worker waiting after storage failure and permits a safe retry', async () => {
  const reply = vi.fn();
  void harness['desk'].ask(taskId, 'worker', 'claude-code', event, '/repo').then(reply);
  const requestId = harness.permissionRequests(taskId)[0]!.requestId;
  const save = vi.spyOn(harness.store, 'updateTask').mockImplementationOnce(() => {
    throw new Error('disk full');
  });
  expect(() => harness['desk'].answerBySecurity(taskId, requestId, 'allow', 'Run tests')).toThrow(
    'disk full',
  );
  await Promise.resolve();
  expect(reply).not.toHaveBeenCalled();
  expect(harness.permissionRequests(taskId)).toHaveLength(1);
  save.mockRestore();
  harness['desk'].answerBySecurity(taskId, requestId, 'allow', 'Run tests');
  await Promise.resolve();
  expect(reply).toHaveBeenCalledWith({ behavior: 'allow' });
  expect(harness.store.getTask(taskId)!.permission.approvalRules).toHaveLength(1);
});

it('rechecks queued requests and prevents duplicate approval records', async () => {
  const first = harness['desk'].ask(taskId, 'worker-a', 'claude-code', event, '/repo');
  const second = harness['desk'].ask(taskId, 'worker-b', 'claude-code', event, '/repo');
  expect(harness.permissionRequests(taskId)).toHaveLength(2);
  const requestId = harness.permissionRequests(taskId)[0]!.requestId;
  harness['desk'].answerBySecurity(taskId, requestId, 'allow', 'Run tests');
  await expect(first).resolves.toEqual({ behavior: 'allow' });
  await expect(second).resolves.toEqual({ behavior: 'allow' });
  expect(() => harness['desk'].answerBySecurity(taskId, requestId, 'allow', 'Retry')).toThrow(
    'expired',
  );
  expect(harness.store.getTask(taskId)!.permission.approvalRules).toHaveLength(1);
});

it('revokes a saved rule without deleting the decision evidence', async () => {
  const pending = harness['desk'].ask(taskId, 'worker', 'claude-code', event, '/repo');
  harness['desk'].answerBySecurity(
    taskId,
    harness.permissionRequests(taskId)[0]!.requestId,
    'allow',
    'Run tests',
  );
  await pending;
  const rule = harness.store.getTask(taskId)!.permission.approvalRules![0]!;
  harness.revokeApprovalRule(taskId, rule.id);
  expect(harness.store.getTask(taskId)!.permission.approvalRules![0]!.revokedAt).toEqual(
    expect.any(Number),
  );
  expect(harness.store.eventsOfKind(taskId, 'permission_decision')).toHaveLength(1);
});

it('does not create rules for denials or expired requests', async () => {
  const pending = harness['desk'].ask(taskId, 'worker', 'claude-code', event, '/repo');
  const requestId = harness.permissionRequests(taskId)[0]!.requestId;
  harness['desk'].answerBySecurity(taskId, requestId, 'deny', 'Outside scope');
  await expect(pending).resolves.toEqual({ behavior: 'deny', message: 'Outside scope' });
  expect(() => harness['desk'].answerBySecurity(taskId, requestId, 'allow', 'Late')).toThrow(
    'expired',
  );
  expect(harness.store.getTask(taskId)!.permission.approvalRules).toBeUndefined();
});

it('reuses a persisted task rule after the harness restarts', async () => {
  const pending = harness['desk'].ask(taskId, 'worker', 'claude-code', event, '/repo');
  harness['desk'].answerBySecurity(
    taskId,
    harness.permissionRequests(taskId)[0]!.requestId,
    'allow',
    'Run tests',
  );
  await pending;
  await harness.shutdown();
  harness.store.close();
  harness = Harness.open({ ...defaultConfig({}), dataDir });
  await expect(
    harness['desk'].ask(taskId, 'new-worker', 'claude-code', event, '/repo'),
  ).resolves.toEqual({ behavior: 'allow' });
  expect(harness.permissionRequests(taskId)).toEqual([]);
});

it('allows a routine build in a PM worker worktree without asking', async () => {
  const worker = path.join(dataDir, 'workers', String(taskId), 'work-1');
  await expect(
    harness['desk'].ask(taskId, 'worker', 'claude-code', event, worker),
  ).resolves.toEqual({ behavior: 'allow' });
  expect(harness.permissionRequests(taskId)).toEqual([]);
});

it('records a routine allowance as automatic with its kind', async () => {
  const worker = path.join(dataDir, 'workers', String(taskId), 'work-1');
  await harness['desk'].ask(taskId, 'worker', 'claude-code', event, worker);
  expect(harness.store.eventsOfKind(taskId, 'permission_decision')[0]?.data).toMatchObject({
    behavior: 'allow',
    auto: true,
    routine: 'build',
  });
});

it('still asks about a routine build outside the task directories', () => {
  void harness['desk'].ask(taskId, 'worker', 'claude-code', event, '/elsewhere');
  expect(harness.permissionRequests(taskId)).toHaveLength(1);
});

it("lets a global rule in Claude's colon spelling cover a longer command", async () => {
  harness.updateSettings({ allowedTools: ['Bash(node:*)'] });
  const deploy = {
    ...event,
    suggestedRules: ['Bash(node deploy.js)'],
    input: { command: 'node deploy.js' },
  };
  await expect(
    harness['desk'].ask(taskId, 'worker', 'claude-code', deploy, '/repo'),
  ).resolves.toEqual({ behavior: 'allow' });
});

it('denies a command on the safety floor and tells the agent why', async () => {
  const wipe = { ...event, input: { command: 'rm -rf /' } };
  await expect(
    harness['desk'].ask(taskId, 'worker', 'claude-code', wipe, '/repo'),
  ).resolves.toEqual({
    behavior: 'deny',
    message:
      "Blocked by Harnessboard's safety floor: it deletes the system or your home directory.",
  });
});

it('records a floor denial as decided by Security', async () => {
  const wipe = { ...event, input: { command: 'rm -rf /' } };
  await harness['desk'].ask(taskId, 'worker', 'claude-code', wipe, '/repo');
  expect(harness.store.eventsOfKind(taskId, 'permission_decision')[0]?.data).toMatchObject({
    actor: 'security',
    behavior: 'deny',
    auto: true,
  });
});

it('allows a command the Security list allows without asking its model', async () => {
  mkdirSync(path.join(dataDir, 'security'), { recursive: true });
  writeFileSync(
    path.join(dataDir, 'security', 'list.json'),
    JSON.stringify({
      entries: [{ id: 'a', kind: 'allow', prefix: 'node deploy.js', reason: 'ok', createdAt: 1 }],
    }),
  );
  const worker = path.join(dataDir, 'workers', String(taskId), 'work-1');
  const deploy = { ...event, input: { command: 'node deploy.js --dry-run' } };
  await expect(
    harness['desk'].ask(taskId, 'worker', 'claude-code', deploy, worker),
  ).resolves.toEqual({ behavior: 'allow' });
});

it('hands a request to the user when Security is turned off', async () => {
  vi.mocked(harness.security.review).mockRestore();
  harness.updateSettings({ security: { agentId: null, model: null, effort: null } });
  const deploy = { ...event, input: { command: 'node deploy.js' } };
  void harness['desk'].ask(taskId, 'worker', 'claude-code', deploy, '/repo');
  await vi.waitFor(
    () =>
      expect(harness.permissionRequests(taskId)[0]?.forwardNote).toBe(
        'Security is not available: Security is turned off in the settings.',
      ),
    { timeout: 10_000 },
  );
});

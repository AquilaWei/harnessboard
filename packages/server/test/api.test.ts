// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Harness, defaultConfig } from '@harnessboard/core';
import type { Settings, TaskDetail, Task } from '@harnessboard/shared';
import { CLIENT_HEADER, access } from '../src/access.js';
import { createApi } from '../src/api.js';
import { Sessions } from '../src/session.js';

const PORT = 4999;
let harness: Harness;
let app: Hono;
let repo: string;

beforeEach(() => {
  const dir = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'hb-api-'));
  repo = path.join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', [
    '-C',
    repo,
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@example.com',
    'commit',
    '-qm',
    'init',
  ]);
  const config = {
    ...defaultConfig({}),
    dataDir: path.join(dir, 'data'),
    port: PORT,
    agents: {
      claude: { provider: 'claude-code' as const, command: 'claude-not-used', model: null },
      checker: { provider: 'claude-code' as const, command: 'node', model: 'opus' },
    },
  };
  harness = Harness.open(config);
  // Router contract tests keep scheduling separate from HTTP state transitions.
  vi.spyOn(harness, 'tick').mockImplementation(() => {});
  app = new Hono();
  const sessions = new Sessions();
  app.use('*', access(harness, sessions));
  app.route('/api', createApi(harness, sessions));
});

afterEach(async () => {
  await harness.shutdown();
  harness.store.close();
});

const local = { host: `127.0.0.1:${PORT}` };
const post = (url: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.request(url, {
    method: 'POST',
    headers: { ...local, 'content-type': 'application/json', ...headers },
    body: body === undefined ? null : JSON.stringify(body),
  });

describe('localOnly', () => {
  it('rejects requests whose Host is not loopback', async () => {
    const res = await app.request('/api/tasks', { headers: { host: `evil.example:${PORT}` } });
    expect(res.status).toBe(403);
  });

  it('rejects state-changing requests without the client header', async () => {
    const res = await post('/api/tasks', { prompt: 'x', repo });
    expect(res.status).toBe(403);
  });

  it('allows reads from loopback without the client header', async () => {
    const res = await app.request('/api/tasks', { headers: local });
    expect(res.status).toBe(200);
  });
});

describe('Security API', () => {
  it('lists the built-in rules', async () => {
    const res = await app.request('/api/security', { headers: local });
    expect(((await res.json()) as { floor: string[] }).floor).toContain('Fork bombs');
  });

  it('has no way to change the list', async () => {
    const res = await app.request('/api/security', {
      method: 'PUT',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: '1' },
      body: JSON.stringify({ entries: [] }),
    });
    expect(res.status).toBe(404);
  });
});

describe('settings API', () => {
  it('returns the saved token spike policy', async () => {
    const put = await app.request('/api/settings', {
      method: 'PUT',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: '1' },
      body: JSON.stringify({
        tokenSpike: { enabled: true, windowSeconds: 120, maxTokens: 200_000 },
      }),
    });
    expect(put.status).toBe(200);
    const res = await app.request('/api/settings', { headers: local });
    expect(((await res.json()) as Settings).tokenSpike).toEqual({
      enabled: true,
      windowSeconds: 120,
      maxTokens: 200_000,
    });
  });

  it('rejects an invalid token spike policy without changing the current rule', async () => {
    const put = await app.request('/api/settings', {
      method: 'PUT',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: '1' },
      body: JSON.stringify({ tokenSpike: { enabled: true, windowSeconds: 0, maxTokens: 200_000 } }),
    });
    expect(put.status).toBe(400);
    expect(harness.settings().tokenSpike).toEqual({
      enabled: true,
      windowSeconds: 60,
      maxTokens: 100_000,
    });
  });

  it('writes token spike settings to the user config file', async () => {
    const dir = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'hb-spike-settings-'));
    const settingsFile = path.join(dir, 'config.json');
    const saving = Harness.open({ ...defaultConfig({}), dataDir: dir }, { settingsFile });
    const api = new Hono().route('/api', createApi(saving, new Sessions()));
    await api.request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tokenSpike: { enabled: false, windowSeconds: 60, maxTokens: 50_000 },
      }),
    });
    saving.store.close();
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toEqual({
      tokenSpike: { enabled: false, windowSeconds: 60, maxTokens: 50_000 },
    });
  });

  it('returns the remote hosts that PUT /settings saved', async () => {
    const put = await app.request('/api/settings', {
      method: 'PUT',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: '1' },
      body: JSON.stringify({ remoteHosts: ['box.tail1234.ts.net'] }),
    });
    expect(put.status).toBe(200);
    const res = await app.request('/api/settings', { headers: local });
    expect(((await res.json()) as { remoteHosts: string[] }).remoteHosts).toEqual([
      'box.tail1234.ts.net',
    ]);
  });

  it('writes the remote hosts to the settings file', async () => {
    const dir = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'hb-settings-'));
    const settingsFile = path.join(dir, 'config.json');
    const saving = Harness.open({ ...defaultConfig({}), dataDir: dir }, { settingsFile });
    const api = new Hono().route('/api', createApi(saving, new Sessions()));
    await api.request('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ remoteHosts: ['box.tail1234.ts.net'] }),
    });
    saving.store.close();
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toEqual({
      remoteHosts: ['box.tail1234.ts.net'],
    });
  });
});

describe('settings API for the Android app', () => {
  it('answers 400 to an invalid fingerprint and keeps the saved ones', async () => {
    const put = await app.request('/api/settings', {
      method: 'PUT',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: '1' },
      body: JSON.stringify({ androidAppFingerprints: ['AB:CD'] }),
    });
    expect([put.status, harness.settings().androidAppFingerprints]).toEqual([400, []]);
  });
});

describe('version API', () => {
  it('returns the server version as MAJOR.MINOR.PATCH', async () => {
    const res = await app.request('/api/version', { headers: local });
    expect((await res.json()) as { version: string }).toEqual({
      version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
    });
  });
});

describe('tasks API', () => {
  it('automatically starts spec discussion even when queue is false', async () => {
    const res = await post(
      '/api/tasks',
      { prompt: 'Fix it', repo, queue: false, confirmPlan: false },
      { [CLIENT_HEADER]: 'test' },
    );
    expect([res.status, ((await res.json()) as { status: string }).status]).toEqual([
      201,
      'queued',
    ]);
  });

  it('takes a draft back to draft without changing it', async () => {
    const created = await post('/api/tasks', { prompt: 'x', repo }, { [CLIENT_HEADER]: 'test' });
    const { id } = (await created.json()) as { id: number };
    const res = await post(`/api/tasks/${id}/draft`, {}, { [CLIENT_HEADER]: 'test' });
    expect(((await res.json()) as { status: string }).status).toBe('backlog');
  });

  it('refuses to put a draft without a spec in pending', async () => {
    const created = await post('/api/tasks', { prompt: 'x', repo }, { [CLIENT_HEADER]: 'test' });
    const { id } = (await created.json()) as { id: number };
    const res = await post(`/api/tasks/${id}/pend`, {}, { [CLIENT_HEADER]: 'test' });
    expect(((await res.json()) as { error: string }).error).toMatch(
      /cannot be put in pending|spec approval/,
    );
  });

  it('refuses to put supplied criteria in pending without approval', async () => {
    const created = await post(
      '/api/tasks',
      { prompt: 'x', repo, acceptance: '- ok' },
      { [CLIENT_HEADER]: 'test' },
    );
    const { id } = (await created.json()) as { id: number };
    const res = await post(`/api/tasks/${id}/pend`, {}, { [CLIENT_HEADER]: 'test' });
    expect(res.status).toBe(400);
  });

  it('reorders a pending task before another pending task', async () => {
    const a = await post(
      '/api/tasks',
      { prompt: 'a', repo, acceptance: '- ok' },
      { [CLIENT_HEADER]: 'test' },
    );
    const b = await post(
      '/api/tasks',
      { prompt: 'b', repo, acceptance: '- ok' },
      { [CLIENT_HEADER]: 'test' },
    );
    const first = (await a.json()) as { id: number };
    const second = (await b.json()) as { id: number };
    harness.store.updateTask(first.id, { status: 'backlog' });
    harness.store.updateTask(second.id, { status: 'backlog' });
    harness.store.appendEvent(first.id, null, 'criteria_approved', { criteria: '- ok' });
    harness.store.appendEvent(second.id, null, 'criteria_approved', { criteria: '- ok' });
    await post(`/api/tasks/${first.id}/pend`, {}, { [CLIENT_HEADER]: 'test' });
    await post(`/api/tasks/${second.id}/pend`, {}, { [CLIENT_HEADER]: 'test' });
    const response = await post(
      `/api/tasks/${second.id}/reorder`,
      { beforeId: first.id },
      { [CLIENT_HEADER]: 'test' },
    );
    expect((await response.json()) as { status: string }).toMatchObject({ status: 'pending' });
    expect(harness.store.getTask(second.id)!.queueOrder).toBeLessThan(
      harness.store.getTask(first.id)!.queueOrder!,
    );
  });

  it('returns the error message for an invalid request', async () => {
    const res = await post(
      '/api/tasks',
      { prompt: 'x', repo, softPct: 90, hardPct: 50 },
      { [CLIENT_HEADER]: 'test' },
    );
    expect(((await res.json()) as { error: string }).error).toMatch(/invalid context thresholds/);
  });

  it('replaces the allowed tools of a task', async () => {
    const created = await post('/api/tasks', { prompt: 'x', repo }, { [CLIENT_HEADER]: 'test' });
    const { id } = (await created.json()) as { id: number };
    const res = await app.request(`/api/tasks/${id}/allowed-tools`, {
      method: 'PUT',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: 'test' },
      body: JSON.stringify({ rules: ['WebSearch'] }),
    });
    expect(((await res.json()) as Task).permission.allowedTools).toEqual(['WebSearch']);
  });

  it('rejects allowed tools that are not a list of strings', async () => {
    const created = await post('/api/tasks', { prompt: 'x', repo }, { [CLIENT_HEADER]: 'test' });
    const { id } = (await created.json()) as { id: number };
    const res = await app.request(`/api/tasks/${id}/allowed-tools`, {
      method: 'PUT',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: 'test' },
      body: JSON.stringify({ rules: 'WebSearch' }),
    });
    expect(res.status).toBe(400);
  });

  it('keeps the acceptance criteria a task was created with', async () => {
    const res = await post(
      '/api/tasks',
      { prompt: 'x', repo, acceptance: '- prints hi' },
      { [CLIENT_HEADER]: 'test' },
    );
    expect(((await res.json()) as Task).acceptance).toBe('- prints hi');
  });

  it('rejects acceptance criteria that are not text', async () => {
    const res = await post(
      '/api/tasks',
      { prompt: 'x', repo, acceptance: ['- prints hi'] },
      { [CLIENT_HEADER]: 'test' },
    );
    expect(((await res.json()) as { error: string }).error).toMatch(/acceptance must be text/);
  });

  it('refuses to approve criteria of a task that is not waiting for them', async () => {
    const created = await post('/api/tasks', { prompt: 'x', repo }, { [CLIENT_HEADER]: 'test' });
    const { id } = (await created.json()) as { id: number };
    const res = await post(
      `/api/tasks/${id}/criteria/approve`,
      { criteria: '- prints hi' },
      { [CLIENT_HEADER]: 'test' },
    );
    expect(((await res.json()) as { error: string }).error).toMatch(
      /No PM specification is waiting/,
    );
  });

  it("includes the task's usage", async () => {
    const created = await post('/api/tasks', { prompt: 'x', repo }, { [CLIENT_HEADER]: 'test' });
    const { id } = (await created.json()) as { id: number };
    const res = await app.request(`/api/tasks/${id}`, { headers: local });
    expect(((await res.json()) as { usage: unknown }).usage).toEqual({
      runs: 0,
      agentMs: 0,
      elapsedMs: null,
      tokens: null,
      costUsd: null,
      byModel: {},
    });
  });

  it('lists what was said to and by the PM, in order', async () => {
    const created = await post('/api/tasks', { prompt: 'x', repo }, { [CLIENT_HEADER]: 'test' });
    const { id } = (await created.json()) as { id: number };
    const { store } = harness;
    store.appendEvent(id, 's1', 'text', { kind: 'text', text: 'worker output' });
    store.appendEvent(id, null, 'pm_user', { text: 'Why?' }, 1);
    store.appendEvent(id, 's1', 'pm_reply', { text: 'Because.' }, 2);
    const res = await app.request(`/api/tasks/${id}/chat`, { headers: local });
    expect(await res.json()).toEqual([
      { kind: 'user', ts: 1, text: 'Why?' },
      { kind: 'agent', ts: 2, text: 'Because.' },
      { kind: 'end', ts: 2, reason: 'completed' },
    ]);
  });

  it('refuses to merge a task that is not in review', async () => {
    const created = await post('/api/tasks', { prompt: 'x', repo }, { [CLIENT_HEADER]: 'test' });
    const { id } = (await created.json()) as { id: number };
    const res = await post(`/api/tasks/${id}/merge`, undefined, { [CLIENT_HEADER]: 'test' });
    expect(((await res.json()) as { error: string }).error).toMatch(/must be approved first/);
  });

  it('rejects a permission answer without a valid behavior', async () => {
    const created = await post('/api/tasks', { prompt: 'x', repo }, { [CLIENT_HEADER]: 'test' });
    const { id } = (await created.json()) as { id: number };
    const res = await post(
      `/api/tasks/${id}/permission`,
      { requestId: 'r1', behavior: 'maybe' },
      { [CLIENT_HEADER]: 'test' },
    );
    expect(((await res.json()) as { error: string }).error).toMatch(/"allow" or "deny"/);
  });

  it('rejects a permission answer when nothing is waiting', async () => {
    const created = await post('/api/tasks', { prompt: 'x', repo }, { [CLIENT_HEADER]: 'test' });
    const { id } = (await created.json()) as { id: number };
    const res = await post(
      `/api/tasks/${id}/permission`,
      { requestId: 'r1', behavior: 'allow' },
      { [CLIENT_HEADER]: 'test' },
    );
    expect(((await res.json()) as { error: string }).error).toMatch(
      /no pending permission request/,
    );
  });

  it('deletes a task that is not running', async () => {
    const created = await post('/api/tasks', { prompt: 'x', repo }, { [CLIENT_HEADER]: 'test' });
    const { id } = (await created.json()) as { id: number };
    const res = await app.request(`/api/tasks/${id}`, {
      method: 'DELETE',
      headers: { ...local, [CLIENT_HEADER]: 'test' },
    });
    expect([res.status, await res.json(), harness.store.getTask(id)]).toEqual([
      200,
      { id, branch: null },
      undefined,
    ]);
  });

  it('returns 404 when deleting an unknown task', async () => {
    const res = await app.request('/api/tasks/99', {
      method: 'DELETE',
      headers: { ...local, [CLIENT_HEADER]: 'test' },
    });
    expect(res.status).toBe(404);
  });

  it('returns 404 for an unknown task', async () => {
    const res = await app.request('/api/tasks/99', { headers: local });
    expect(res.status).toBe(404);
  });
});

describe('agents API', () => {
  it('reports which agent CLIs run', async () => {
    const res = await app.request('/api/agents', { headers: local });
    const agents = (await res.json()) as { id: string; ok: boolean }[];
    expect(agents.map((a) => [a.id, a.ok])).toEqual([
      ['claude', false],
      ['checker', true],
    ]);
  });

  it('adds a profile that the agent list then shows', async () => {
    const res = await post(
      '/api/agents',
      { id: 'runner', provider: 'codex', command: 'node', model: null },
      { [CLIENT_HEADER]: 'test' },
    );
    expect(res.status).toBe(201);
    const agents = (await (await app.request('/api/agents', { headers: local })).json()) as {
      id: string;
    }[];
    expect(agents.map((a) => a.id)).toEqual(['claude', 'checker', 'runner']);
  });

  it('rejects a profile whose id is taken', async () => {
    const res = await post(
      '/api/agents',
      { id: 'checker', provider: 'codex', command: 'node', model: null },
      { [CLIENT_HEADER]: 'test' },
    );
    expect(await res.json()).toEqual({ error: 'agent profile "checker" already exists' });
  });

  it("sets a profile's default effort", async () => {
    const res = await app.request('/api/agents/checker/effort', {
      method: 'PUT',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: 'test' },
      body: JSON.stringify({ effort: 'high' }),
    });
    expect(((await res.json()) as { effort?: string }).effort).toBe('high');
  });

  it('rejects an effort that is not one with 400', async () => {
    const res = await app.request('/api/agents/checker/effort', {
      method: 'PUT',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: 'test' },
      body: JSON.stringify({ effort: '-x' }),
    });
    expect(res.status).toBe(400);
  });
});

describe('folders API', () => {
  it('lists subfolders and marks git repositories', async () => {
    const parent = path.dirname(repo);
    const res = await app.request(`/api/folders?path=${encodeURIComponent(parent)}`, {
      headers: local,
    });
    const listing = (await res.json()) as { entries: { name: string; isRepo: boolean }[] };
    expect(listing.entries).toContainEqual(expect.objectContaining({ name: 'repo', isRepo: true }));
  });

  it('reports whether a typed path is a usable repository', async () => {
    const res = await app.request(`/api/folders/inspect?path=${encodeURIComponent(repo)}`, {
      headers: local,
    });
    expect(await res.json()).toEqual({
      path: repo,
      exists: true,
      repoRoot: repo,
      hasCommits: true,
    });
  });
});

describe('plan API', () => {
  it('refuses feedback while the plan is not waiting for approval', async () => {
    const task = await harness.createTask({ prompt: 'Build it', repo });
    const res = await post(
      `/api/tasks/${task.id}/plan/feedback`,
      { message: 'more tests' },
      { [CLIENT_HEADER]: 'test' },
    );
    expect(((await res.json()) as { error: string }).error).toMatch(
      /not waiting for plan approval/,
    );
  });
});

describe('safety pause task API', () => {
  it('exposes pause evidence while a task waits for manual resume', async () => {
    const task = await harness.createTask({ prompt: 'Build it', repo });
    const evidence = {
      triggeredAt: 1,
      observedTokens: 100_001,
      windowSeconds: 60,
      maxTokens: 100_000,
      source: 'codex',
    };
    harness.store.updateTask(task.id, { status: 'paused_safety' });
    harness.store.appendEvent(task.id, null, 'safety_pause', evidence);
    const res = await app.request(`/api/tasks/${task.id}`, { headers: local });
    const view = (await res.json()) as TaskDetail;
    expect([view.status, view.safetyPause]).toEqual(['paused_safety', evidence]);
  });
});

describe('task context updates', () => {
  it('persists a new budget while a task is in progress', async () => {
    const task = await harness.createTask({ prompt: 'x', repo });
    harness.store.updateTask(task.id, { status: 'running' });
    const response = await app.request(`/api/tasks/${task.id}/context`, {
      method: 'PUT',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: 'test' },
      body: JSON.stringify({ size: 'large', softPct: 55, hardPct: 75, compactPct: 35 }),
    });
    expect(response.status).toBe(200);
    expect(harness.store.getTask(task.id)?.contextPolicy).toEqual({
      size: 'large',
      softPct: 55,
      hardPct: 75,
      compactPct: 35,
    });
    expect(harness.store.getTask(task.id)?.status).toBe('running');
  });

  it('rejects an invalid budget without overwriting the old budget', async () => {
    const task = await harness.createTask({ prompt: 'x', repo });
    const previous = task.contextPolicy;
    const response = await app.request(`/api/tasks/${task.id}/context`, {
      method: 'PUT',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: 'test' },
      body: JSON.stringify({ softPct: 80, hardPct: 40 }),
    });
    expect(response.status).toBe(400);
    expect(harness.store.getTask(task.id)?.contextPolicy).toEqual(previous);
  });
});

describe('PM workflow API', () => {
  it('changes an idle draft folder through the repository endpoint and returns its eligibility', async () => {
    const task = await harness.createTask({ prompt: 'Add greeting', repo });
    harness.stopTask(task.id);
    const target = mkdtempSync(path.join(tmpdir(), 'hb-new-project-'));
    const response = await app.request(`/api/tasks/${task.id}/repository`, {
      method: 'PUT',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: 'test' },
      body: JSON.stringify({ repo: target }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      repoPath: target,
      workspace: 'base',
      status: 'backlog',
    });
    const detail = await app.request(`/api/tasks/${task.id}`, { headers: local });
    expect(await detail.json()).toMatchObject({
      operations: { repository: { enabled: true, visible: true } },
    });
  });

  it('rejects repository changes while a discussion is queued', async () => {
    const task = await harness.createTask({ prompt: 'Add greeting', repo });
    const response = await app.request(`/api/tasks/${task.id}/repository`, {
      method: 'PUT',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: 'test' },
      body: JSON.stringify({ repo }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'Stop the task before changing its project folder',
    });
  });

  it('defaults HTTP task creation to a PM with an explicit worker pool', async () => {
    const response = await app.request('/api/tasks', {
      method: 'POST',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: 'test' },
      body: JSON.stringify({ prompt: 'Add greeting', repo }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      pm: { agentId: 'claude', workers: [{ agentId: 'claude', models: [null] }] },
      permission: { allowedTools: expect.any(Array) as unknown[] },
    });
  });

  it('rejects changing PM configuration while the task is queued', async () => {
    const task = await harness.createTask({ prompt: 'Add greeting', repo });
    const response = await app.request(`/api/tasks/${task.id}/pm`, {
      method: 'PUT',
      headers: { ...local, 'content-type': 'application/json', [CLIENT_HEADER]: 'test' },
      body: JSON.stringify(task.pm),
    });
    expect(response.status).toBe(400);
  });
});

describe('task cache cleanup', () => {
  it('exposes preview and execution without accepting deletion paths', async () => {
    const result = { entries: [], estimatedBytes: 0, removedBytes: 0 };
    const cleanup = vi.spyOn(harness, 'cleanupTask').mockResolvedValue(result);
    const preview = await app.request('/api/tasks/1/cleanup', { headers: local });
    expect(preview.status).toBe(200);
    expect(cleanup).toHaveBeenLastCalledWith(1);
    const executed = await post(
      '/api/tasks/1/cleanup',
      { path: '/outside' },
      { [CLIENT_HEADER]: 'test' },
    );
    expect(executed.status).toBe(200);
    expect(cleanup).toHaveBeenLastCalledWith(1, true);
  });

  it('returns cleanup eligibility errors', async () => {
    vi.spyOn(harness, 'cleanupTask').mockRejectedValue(new Error('task is busy'));
    const response = await app.request('/api/tasks/1/cleanup', { headers: local });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'task is busy' });
  });
});

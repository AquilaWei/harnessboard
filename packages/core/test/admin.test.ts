// SPDX-License-Identifier: Apache-2.0
import { beforeEach, expect, it, vi } from 'vitest';
import { Admin, parseCommit, parseName } from '../src/admin.js';
import type { AdminHost } from '../src/admin.js';
import { defaultConfig } from '../src/config.js';
import type { HarnessConfig } from '../src/config.js';
import type { GlobalAgentRun, GlobalAgentRunResult } from '../src/global-agent.js';
import { tempDir } from './helpers.js';

type Call = (name: string, args?: Record<string, unknown>) => Promise<unknown>;

let config: HarnessConfig;
let runs: GlobalAgentRun[];
/** What each Admin turn does with its tool, in order; a missing turn does nothing. */
let turns: ((call: Call) => Promise<void>)[];
let result: Partial<GlobalAgentRunResult>;
let unavailable: string | null;
let admin: Admin;

/** Calls an Admin tool the way the agent CLI would, through the run's MCP bridge. */
function caller(run: GlobalAgentRun): Call {
  const server = run.mcpServers.harnessboard!;
  return async (name, args = {}) => {
    const response = await fetch(server.env.HB_PM_ENDPOINT!, {
      method: 'POST',
      headers: { authorization: `Bearer ${server.env.HB_PM_CAPABILITY}` },
      body: JSON.stringify({ method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = (await response.json()) as { isError?: boolean; content: { text: string }[] };
    if (body.isError) throw new Error(body.content[0]!.text);
    return JSON.parse(body.content[0]!.text);
  };
}

function build(): void {
  const host: AdminHost = {
    config,
    unavailable: () => unavailable,
    run: async (run) => {
      runs.push(run);
      await turns[runs.length - 1]?.(caller(run));
      return {
        completed: true,
        detail: null,
        agentSessionId: run.resume ?? `conversation-${runs.length}`,
        contextTokens: 1_000,
        contextWindow: 200_000,
        usage: null,
        ...result,
      };
    },
  };
  admin = new Admin(host);
}

const rate = { input: 2, cachedInput: 0.2, output: 8 };

beforeEach(() => {
  config = { ...defaultConfig({}), dataDir: tempDir('admin') };
  runs = [];
  turns = [];
  result = {};
  unavailable = null;
  build();
});

it('returns validated prices the Admin submitted', async () => {
  turns = [async (call) => void (await call('submit_prices', { models: { 'gpt-9': rate } }))];
  expect(await admin.prices('codex', 'gpt-9 $2')).toEqual({
    'gpt-9': { ...rate, cacheWrite: 2 },
  });
});

it('sends an invalid price back to the Admin so it can correct it', async () => {
  let rejection = '';
  turns = [
    async (call) => {
      await call('submit_prices', { models: { 'gpt-9': { ...rate, cachedInput: 5 } } }).catch(
        (error: Error) => (rejection = error.message),
      );
      await call('submit_prices', { models: { 'gpt-9': rate } });
    },
  ];
  expect(await admin.prices('codex', 'gpt-9 $2')).not.toBeNull();
  expect(rejection).toContain('cachedInput 5 is above input 2');
});

it('returns null when the turn ends without a valid result', async () => {
  expect(await admin.name('修正登入錯誤')).toBeNull();
  expect(admin.view().recent.at(-1)).toMatchObject({
    kind: 'naming',
    outcome: 'failed',
    detail: 'no valid result was submitted',
  });
});

it('skips jobs without running a turn when the Admin is turned off', async () => {
  config.admin = { agentId: null, model: null, effort: null };
  expect(await admin.commit('Add a greeting', ['greeting.txt'])).toBeNull();
  expect(runs).toHaveLength(0);
  expect(admin.view().recent.at(-1)).toMatchObject({ outcome: 'skipped' });
});

it('skips jobs when the Admin profile is unavailable', async () => {
  unavailable = 'claude is waiting for quota';
  expect(await admin.name('修正登入錯誤')).toBeNull();
  expect(runs).toHaveLength(0);
});

it('compacts after every job', async () => {
  turns = [
    async (call) => void (await call('submit_name', { title: 'Fix login', slug: 'fix-login' })),
  ];
  await admin.name('修正登入錯誤');
  expect(runs[0]!.compactAfter).toBe(true);
});

it('continues the same conversation for the next job', async () => {
  await admin.name('第一個');
  await admin.name('第二個');
  expect(runs[1]!.resume).toBe('conversation-1');
});

it('sends the rules only to a new conversation', async () => {
  await admin.name('第一個');
  await admin.name('第二個');
  expect(runs[0]!.prompt).toContain("You are Harnessboard's Admin agent");
  expect(runs[1]!.prompt).not.toContain("You are Harnessboard's Admin agent");
});

it('starts a new conversation after the settings change', async () => {
  await admin.name('第一個');
  config.admin = { ...config.admin, model: 'claude-sonnet-5-5' };
  await admin.name('第二個');
  expect(runs[1]!.resume).toBeNull();
});

it('runs one job at a time in arrival order', async () => {
  let release = () => {};
  turns = [() => new Promise<void>((resolve) => (release = resolve))];
  const first = admin.name('第一個');
  const second = admin.name('第二個');
  await vi.waitFor(() => expect(runs).toHaveLength(1));
  expect(admin.view().queued).toBe(1);
  release();
  await Promise.all([first, second]);
  expect(runs.map((run) => run.prompt.includes('第二個'))).toEqual([false, true]);
});

it('drops a queued job whose caller stopped waiting', async () => {
  let release = () => {};
  turns = [() => new Promise<void>((resolve) => (release = resolve))];
  const first = admin.name('第一個');
  const controller = new AbortController();
  const second = admin.commit('Add a greeting', ['greeting.txt'], controller.signal);
  await vi.waitFor(() => expect(runs).toHaveLength(1));
  controller.abort();
  expect(await second).toBeNull();
  release();
  await first;
  expect(runs).toHaveLength(1);
});

it('answers a question with the task snapshot in the job message', async () => {
  turns = [async (call) => void (await call('answer', { text: '#3 is running.' }))];
  const tasks = [{ id: 3, title: 'Login', goal: 'Fix it', status: 'running', updatedAt: 1 }];
  expect(await admin.ask('What runs?', tasks, '2026-12-07T00:00:00.000Z')).toBe('#3 is running.');
  expect(runs[0]!.prompt).toContain('"title":"Login"');
});

it('refuses an empty question', async () => {
  await expect(admin.ask('  ', [], '2026-12-07T00:00:00.000Z')).rejects.toThrow(
    /Question must contain/,
  );
});

it('keeps the question and its answer in the chat', async () => {
  turns = [async (call) => void (await call('answer', { text: '#3 is running.' }))];
  await admin.ask('What runs?', [], '2026-12-07T00:00:00.000Z');
  expect(admin.view().chat).toMatchObject([
    { role: 'user', text: 'What runs?' },
    { role: 'admin', text: '#3 is running.', snapshotAt: '2026-12-07T00:00:00.000Z' },
  ]);
});

it('puts why there is no answer in the chat', async () => {
  config.admin = { agentId: null, model: null, effort: null };
  await admin.ask('What runs?', [], '2026-12-07T00:00:00.000Z');
  expect(admin.view().chat.at(-1)).toMatchObject({
    role: 'error',
    text: 'the Admin is turned off in the settings',
  });
});

it('keeps the chat across a restart', async () => {
  turns = [async (call) => void (await call('answer', { text: '#3 is running.' }))];
  await admin.ask('What runs?', [], '2026-12-07T00:00:00.000Z');
  build();
  expect(admin.view().chat).toHaveLength(2);
});

it('counts the tokens of its turns', async () => {
  result = { usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } };
  await admin.name('第一個');
  expect(admin.view().tokens).toEqual({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0 });
});

it('accepts an English title and a lowercase slug', () => {
  expect(parseName({ title: 'Fix login', slug: 'fix-login' })).toEqual({
    englishTitle: 'Fix login',
    branchSlug: 'fix-login',
  });
});

it('rejects a slug with upper-case letters', () => {
  expect(() => parseName({ title: 'Fix login', slug: 'Fix-Login' })).toThrow(/slug/);
});

it('rejects a commit message with an unknown type', () => {
  expect(() => parseCommit({ commit: 'revert: undo', changelog: '- Undone' })).toThrow(
    /commit must be/,
  );
});

it('rejects a changelog line without a bullet', () => {
  expect(() => parseCommit({ commit: 'feat: add greeting', changelog: 'Greeting' })).toThrow(
    /changelog/,
  );
});

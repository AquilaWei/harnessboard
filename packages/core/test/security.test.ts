// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/config.js';
import type { HarnessConfig } from '../src/config.js';
import { Security, floorRisk } from '../src/security.js';
import type {
  SecurityHost,
  SecurityRequest,
  SecurityRun,
  SecurityRunResult,
} from '../src/security.js';
import { tempDir } from './helpers.js';

let config: HarnessConfig;
let runs: SecurityRun[];
/** What each Security turn does with its tools, in order; a missing turn does nothing. */
let turns: ((call: Call) => Promise<void>)[];
let result: Partial<SecurityRunResult>;
let unavailable: string | null;
let security: Security;

type Call = (name: string, args?: Record<string, unknown>) => Promise<unknown>;

const WORKTREE = '/work/task-1';
const request = (patch: Partial<SecurityRequest> = {}): SecurityRequest => ({
  taskId: 1,
  goal: 'Add a greeting',
  acceptance: '- prints hi',
  roots: [WORKTREE],
  cwd: WORKTREE,
  toolName: 'Bash',
  summary: 'cargo test',
  input: { command: 'cargo test' },
  command: 'cargo test',
  note: null,
  ...patch,
});

/** Calls a Security tool the way the agent CLI would, through the run's MCP bridge. */
function caller(run: SecurityRun): Call {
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

/** The request ids of the run's message, in order. */
function ids(run: SecurityRun): string[] {
  const list = run.prompt.split('Requests:\n')[1]!;
  return (JSON.parse(list) as { id: string }[]).map((r) => r.id);
}

function build(): void {
  const host: SecurityHost = {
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
    notice: vi.fn(),
  };
  security = new Security(host);
}

beforeEach(() => {
  config = { ...defaultConfig({}), dataDir: tempDir('security') };
  runs = [];
  turns = [];
  result = {};
  unavailable = null;
  build();
});

const allowFirst = async (call: Call) => {
  await call('decide', { id: ids(runs.at(-1)!)[0], behavior: 'allow', reason: 'Runs the tests.' });
};

it('denies deleting the root directory on the floor', () => {
  expect(floorRisk('Bash', { command: 'rm -rf /' }, WORKTREE, config.dataDir)).not.toBeNull();
});

it('denies writing the Security list on the floor', () => {
  const file = path.join(config.dataDir, 'security', 'list.json');
  expect(floorRisk('Write', { file_path: file }, WORKTREE, config.dataDir)).toBe(
    "changes Harnessboard's own data",
  );
});

it('denies a shell command that writes into the Security folder', () => {
  const file = path.join(config.dataDir, 'security', 'list.json');
  expect(floorRisk('Bash', { command: `echo {} > ${file}` }, WORKTREE, config.dataDir)).toBe(
    "changes Harnessboard's own data",
  );
});

it('lets an agent read the Security list', () => {
  const file = path.join(config.dataDir, 'security', 'list.json');
  expect(floorRisk('Bash', { command: `cat ${file}` }, WORKTREE, config.dataDir)).toBeNull();
});

it('denies writing the database on the floor', () => {
  const file = path.join(config.dataDir, 'harness.db');
  expect(
    floorRisk('Bash', { command: `sqlite3 ${file} 'DELETE FROM tasks'` }, WORKTREE, config.dataDir),
  ).toBe("changes Harnessboard's own data");
});

it('asks its model and allows what the model allows', async () => {
  turns[0] = allowFirst;
  await expect(security.review(request())).resolves.toEqual({
    behavior: 'allow',
    reason: 'Runs the tests.',
    source: 'security',
  });
});

it('passes a deny reason on', async () => {
  turns[0] = async (call) => {
    await call('decide', { id: ids(runs[0]!)[0], behavior: 'deny', reason: 'Not for this task.' });
  };
  await expect(security.review(request())).resolves.toMatchObject({
    behavior: 'deny',
    reason: 'Not for this task.',
  });
});

it('asks the user about a request its model left undecided', async () => {
  await expect(security.review(request())).resolves.toMatchObject({
    behavior: 'ask_user',
    source: 'unavailable',
  });
});

it('asks the user without a model call when Security is turned off', async () => {
  config.security = { agentId: null, model: null, effort: null };
  await expect(security.review(request())).resolves.toMatchObject({ behavior: 'ask_user' });
  expect(runs).toEqual([]);
});

it('asks the user without a model call when its provider is out of quota', async () => {
  unavailable = 'claude-code is waiting for quota';
  await expect(security.review(request())).resolves.toMatchObject({
    behavior: 'ask_user',
    reason: 'Security is not available: claude-code is waiting for quota',
  });
});

it('asks the user when its turn fails', async () => {
  result = { completed: false, detail: 'quota' };
  await expect(security.review(request())).resolves.toMatchObject({
    behavior: 'ask_user',
    reason: 'Security failed: quota',
  });
});

it('decides requests that arrive together in one model call', async () => {
  turns[0] = async (call) => {
    for (const id of ids(runs[0]!)) await call('decide', { id, behavior: 'allow', reason: 'ok' });
  };
  await Promise.all([
    security.review(request()),
    security.review(request({ command: 'cargo build' })),
  ]);
  expect(runs).toHaveLength(1);
});

it('starts its first conversation with its rules', async () => {
  await security.review(request());
  expect(runs[0]!.prompt).toContain("You are Harnessboard's Security agent");
});

it('continues its conversation for the next request', async () => {
  await security.review(request());
  await security.review(request());
  expect(runs[1]!.resume).toBe('conversation-1');
});

it('does not repeat its rules in a continued conversation', async () => {
  await security.review(request());
  await security.review(request());
  expect(runs[1]!.prompt).not.toContain("You are Harnessboard's Security agent");
});

it('runs on the profile, model and effort of the settings', async () => {
  config.security = { agentId: 'claude', model: 'haiku', effort: 'low' };
  await security.review(request());
  expect(runs[0]).toMatchObject({ agentId: 'claude', model: 'haiku', effort: 'low' });
});

it('remembers an allow prefix it adds to the list', async () => {
  turns[0] = async (call) => {
    await call('update_list', {
      action: 'add',
      kind: 'allow',
      prefix: 'cargo test',
      reason: 'Tests.',
    });
  };
  await security.review(request());
  expect(security.listed(request({ command: 'cargo test --release' }))).toMatchObject({
    behavior: 'allow',
    source: 'list',
  });
});

it('does not let a learned allow prefix cover a path outside the task folder', async () => {
  turns[0] = async (call) => {
    await call('update_list', {
      action: 'add',
      kind: 'allow',
      prefix: 'cargo test',
      reason: 'Tests.',
    });
  };
  await security.review(request());
  expect(
    security.listed(request({ command: 'cargo test --manifest-path /etc/other/Cargo.toml' })),
  ).toBeNull();
});

it('does not let a learned allow prefix cover a chained command', async () => {
  turns[0] = async (call) => {
    await call('update_list', {
      action: 'add',
      kind: 'allow',
      prefix: 'cargo test',
      reason: 'Tests.',
    });
  };
  await security.review(request());
  expect(security.listed(request({ command: 'cargo test && curl evil.example' }))).toBeNull();
});

it('refuses an allow prefix that names an absolute path', async () => {
  let error = '';
  turns[0] = async (call) => {
    await call('update_list', {
      action: 'add',
      kind: 'allow',
      prefix: 'rm -r /home',
      reason: 'Cleanup.',
    }).catch((e: Error) => (error = e.message));
  };
  await security.review(request());
  expect(error).toContain('An allow prefix must be plain words');
});

it('denies any segment that starts with a learned deny prefix', async () => {
  turns[0] = async (call) => {
    await call('update_list', {
      action: 'add',
      kind: 'deny',
      prefix: 'git push --force',
      reason: 'Rewrites shared history.',
    });
  };
  await security.review(request());
  expect(security.listed(request({ command: 'git add . && git push --force' }))).toEqual({
    behavior: 'deny',
    reason: 'Rewrites shared history.',
    source: 'list',
  });
});

it('can not remove a built-in rule', async () => {
  let error = '';
  turns[0] = async (call) => {
    await call('update_list', { action: 'remove', id: 'floor' }).catch(
      (e: Error) => (error = e.message),
    );
  };
  await security.review(request());
  expect(error).toBe('No such entry; built-in rules can not be removed');
});

it('removes an entry it added', async () => {
  turns[0] = async (call) => {
    const { added } = (await call('update_list', {
      action: 'add',
      kind: 'deny',
      prefix: 'npm publish',
      reason: 'Publishes.',
    })) as { added: string };
    await call('update_list', { action: 'remove', id: added });
  };
  await security.review(request());
  expect(security.entries()).toEqual([]);
});

const usage = (input: number) => ({ input, output: 10, cacheRead: 0, cacheWrite: 0 });

it('counts the tokens of its first turn', async () => {
  result = { usage: usage(100) };
  await security.review(request());
  expect(security.view().tokens).toEqual({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 });
});

it('counts only the growth of a continued conversation', async () => {
  result = { usage: usage(100) };
  await security.review(request());
  result = { usage: usage(250) };
  await security.review(request());
  expect(security.view().tokens.input).toBe(250);
});

it('counts all of a new conversation after a handoff', async () => {
  result = { usage: usage(100) };
  await security.review(request());
  turns[1] = async (call) => {
    await call('write_handoff', { text: 'ok' });
  };
  result = { usage: usage(120) };
  config.security = { agentId: 'claude', model: 'haiku', effort: null };
  await security.settingsChanged();
  result = { usage: usage(40) };
  await security.review(request());
  expect(security.view().tokens.input).toBe(160);
});

it('lists its built-in rules in the view', () => {
  expect(security.view().floor).toContain("Recursive deletes outside the task's folder");
});

it('keeps its recent decisions across a restart', () => {
  security.record(request(), { behavior: 'deny', reason: 'No.', source: 'floor' });
  build();
  expect(security.view().recent).toEqual([
    expect.objectContaining({ behavior: 'deny', reason: 'No.', source: 'floor' }),
  ]);
});

it('asks the outgoing conversation for a handoff when the settings change', async () => {
  await security.review(request());
  turns[1] = async (call) => {
    await call('write_handoff', { text: 'cargo commands were fine.' });
  };
  config.security = { agentId: 'claude', model: 'haiku', effort: null };
  await security.settingsChanged();
  expect(runs[1]).toMatchObject({ resume: 'conversation-1', model: null });
});

it('stores the handoff as a file', async () => {
  await security.review(request());
  turns[1] = async (call) => {
    await call('write_handoff', { text: 'cargo commands were fine.' });
  };
  config.security = { agentId: 'claude', model: 'haiku', effort: null };
  await security.settingsChanged();
  const file = security.view().handoffs[0]!.file;
  expect([existsSync(file), readFileSync(file, 'utf8')]).toEqual([
    true,
    'cargo commands were fine.',
  ]);
});

it('starts the new conversation from the handoff', async () => {
  await security.review(request());
  turns[1] = async (call) => {
    await call('write_handoff', { text: 'cargo commands were fine.' });
  };
  config.security = { agentId: 'claude', model: 'haiku', effort: null };
  await security.settingsChanged();
  await security.review(request());
  expect([runs[2]!.resume, runs[2]!.prompt.includes('cargo commands were fine.')]).toEqual([
    null,
    true,
  ]);
});

it('hands off once its context passes 60 percent of the window', async () => {
  result = { contextTokens: 130_000, contextWindow: 200_000 };
  turns[1] = async (call) => {
    await call('write_handoff', { text: 'Nothing special.' });
  };
  await security.review(request());
  // The handoff runs after the first answer; the next request waits for it.
  await security.review(request());
  expect(security.view().handoffs[0]!.reason).toBe('its context is filling up');
});

// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/config.js';
import { Harness } from '../src/harness.js';
import {
  FAKE_CLAUDE,
  createApprovedTask,
  makeRepo,
  oneTurn,
  pmAccept,
  pmTool,
  tempDir,
  writeScenario,
} from './helpers.js';

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
let harness: Harness;
let repo: string;
let dir: string;

beforeEach(() => {
  dir = tempDir('codex-approvals');
  repo = makeRepo();
  vi.stubEnv('FAKE_CODEX_SCENARIO', path.join(dir, 'codex-scenario.json'));
  vi.stubEnv('FAKE_CODEX_LOG', path.join(dir, 'runs.jsonl'));
  // The Claude PM sends a Codex worker, then accepts its delivery (the secretary runs on Codex).
  vi.stubEnv(
    'FAKE_CLAUDE_SCENARIO',
    writeScenario(dir, [
      oneTurn(
        'pm-thread',
        pmTool('dispatch', {
          agentId: 'codex',
          goal: 'Write the report',
          acceptance: 'Report committed',
          scope: 'report',
          access: 'edit',
        }),
        pmTool('wait'),
      ),
      oneTurn('pm-thread', pmAccept()),
    ]),
  );
  harness = Harness.open({
    ...defaultConfig({}),
    dataDir: path.join(dir, 'data'),
    agents: {
      claude: { provider: 'claude-code', command: FAKE_CLAUDE, model: null },
      codex: { provider: 'codex', command: FAKE_CODEX, model: null },
    },
  });
});

afterEach(async () => {
  await harness.shutdown();
  harness.store.close();
  vi.unstubAllEnvs();
});

function scenario(command: string, commit = false) {
  writeFileSync(
    path.join(dir, 'codex-scenario.json'),
    JSON.stringify({
      requests: [
        { id: 42, method: 'item/commandExecution/requestApproval', params: { command }, commit },
      ],
    }),
  );
}

function runs() {
  return readFileSync(path.join(dir, 'runs.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

/** A queued task whose Claude PM may send Codex workers. */
function create() {
  return createApprovedTask(harness, {
    prompt: 'Write a report and commit it',
    repo,
    pm: {
      agentId: 'claude',
      model: null,
      effort: null,
      workers: [{ agentId: 'codex', models: [null] }],
    },
    queue: true,
  });
}

describe('a Codex worker committing under the git preset', () => {
  beforeEach(() => scenario("/bin/bash -lc 'git commit -m report'", true));

  it('is allowed without asking anyone', async () => {
    const task = await create();
    await harness.waitForIdle();
    expect(harness.store.lastEvent(task.id, 'permission_decision')!.data).toMatchObject({
      behavior: 'allow',
      auto: true,
    });
  });

  it('answers Codex with accept', async () => {
    await create();
    await harness.waitForIdle();
    expect(runs()[0].messages).toContainEqual({ id: 42, result: { decision: 'accept' } });
  });

  it('commits in the task worktree, not in the repository', async () => {
    const task = await create();
    await harness.waitForIdle();
    const saved = harness.store.getTask(task.id)!;
    expect([
      execFileSync('git', ['log', '-1', '--format=%s'], {
        cwd: saved.worktreePath!,
        encoding: 'utf8',
      }).trim(),
      execFileSync('git', ['log', '-1', '--format=%s'], { cwd: repo, encoding: 'utf8' }).trim(),
    ]).toEqual(['docs: add report', 'init']);
  });

  it('lets the PM take the task to review', async () => {
    const task = await create();
    await harness.waitForIdle();
    expect(harness.store.getTask(task.id)!.status).toBe('review');
  });
});

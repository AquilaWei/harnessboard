// SPDX-License-Identifier: Apache-2.0
// A worker CLI without mid-turn input that assigns its own session ids (like Codex).
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/claude-code.js';
import { CodexAdapter } from '../src/codex.js';
import { defaultConfig } from '../src/config.js';
import { Harness } from '../src/harness.js';
import {
  FAKE_CLAUDE,
  PromptArgAdapter,
  assistantText,
  createApprovedTask,
  init,
  makeRepo,
  oneTurn,
  pmAccept,
  pmTool,
  result,
  secretaryEscalation,
  tempDir,
  writeScenario,
} from './helpers.js';

interface FakeRun {
  args: string[];
  received: string[];
}

let dir: string;
let repo: string;
let harness: Harness;

beforeEach(() => {
  dir = tempDir('caps');
  repo = makeRepo();
  process.env.FAKE_CLAUDE_LOG = path.join(dir, 'fake.log');
  const config = {
    ...defaultConfig({}),
    dataDir: path.join(dir, 'data'),
    agents: {
      claude: { provider: 'claude-code' as const, command: FAKE_CLAUDE, model: null },
      // A worker profile whose CLI takes its prompt as an argument; its model names it.
      argcli: { provider: 'claude-code' as const, command: FAKE_CLAUDE, model: 'argcli' },
    },
    fallbackContextWindow: 100_000,
  };
  harness = Harness.open(config, {
    adapterFactory: (p) =>
      p.model === 'argcli' ? new PromptArgAdapter(p.command) : new ClaudeCodeAdapter(p.command),
  });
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

/**
 * The PM sends the prompt-argument worker, whose runs follow as `workerRuns`; the secretary
 * passes on its delivery and the PM accepts.
 */
function workerScenario(...workerRuns: unknown[][][]): void {
  scenario(
    oneTurn(
      'pm-thread',
      pmTool('dispatch', {
        agentId: 'argcli',
        goal: 'Implement greeting',
        acceptance: 'Greeting works',
        scope: 'greeting.txt',
        access: 'edit',
      }),
      pmTool('wait'),
    ),
    ...workerRuns,
    secretaryEscalation(),
    oneTurn('pm-thread', pmAccept()),
  );
}

const create = (policy: { softPct?: number; hardPct?: number } = {}) =>
  createApprovedTask(harness, {
    prompt: 'Build it',
    repo,
    pm: {
      agentId: 'claude',
      model: null,
      effort: null,
      workers: [{ agentId: 'argcli', models: [null] }],
    },
    queue: true,
    ...policy,
  });

describe('a worker CLI that assigns its own session ids', () => {
  it('records the id it reports', async () => {
    workerScenario([[init('agent-7'), assistantText('done', 5_000), result('done')]]);
    const task = await create();
    await harness.waitForIdle();
    expect(
      harness.store.listSessions(task.id).find((s) => s.role === 'worker')!.agentSessionId,
    ).toBe('agent-7');
  });

  it('passes the prompt as an argument', async () => {
    workerScenario([[init('agent-7'), result('done')]]);
    await create();
    await harness.waitForIdle();
    expect(fakeRuns()[1]!.args).toEqual(['--prompt', expect.any(String)]);
  });
});

describe('a worker CLI without mid-turn input crossing the soft threshold', () => {
  it('asks for the wrap-up by resuming after the turn ends', async () => {
    workerScenario(
      [[init('agent-7'), assistantText('working', 45_000), result('part done')]],
      [[assistantText('STATUS: CONTINUE', 46_000), result('STATUS: CONTINUE\nhalf done')]],
    );
    await create({ softPct: 30, hardPct: 60 });
    await harness.waitForIdle();
    const second = fakeRuns()[2]!;
    expect([second.args.slice(0, 2), second.received[0]]).toEqual([
      ['--resume', 'agent-7'],
      expect.stringContaining('Context usage has reached 45%'),
    ]);
  });
});

describe('the effort capability', () => {
  it('is on for Claude Code, which takes --effort', () => {
    expect(new ClaudeCodeAdapter('claude').capabilities.effort).toBe(true);
  });

  it('is on for Codex, which takes an effort on turn/start', () => {
    expect(new CodexAdapter('codex').capabilities.effort).toBe(true);
  });
});

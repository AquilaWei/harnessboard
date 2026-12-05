// SPDX-License-Identifier: Apache-2.0
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/config.js';
import type { HarnessConfig } from '../src/config.js';
import { Harness } from '../src/harness.js';
import {
  FAKE_CLAUDE,
  assistantText,
  compactBoundary,
  createApprovedTask,
  init,
  makeRepo,
  pmDispatchAndWait,
  result,
  tempDir,
  toReview,
  usageResult,
  writeFile,
  writeScenario,
} from './helpers.js';

let harness: Harness;
let config: HarnessConfig;
let dir: string;
let repo: string;

beforeEach(() => {
  dir = tempDir('token-spike');
  repo = makeRepo();
  vi.stubEnv('FAKE_CLAUDE_LOG', path.join(dir, 'runs.jsonl'));
  config = {
    ...defaultConfig({}),
    dataDir: path.join(dir, 'data'),
    agents: {
      claude: { provider: 'claude-code', command: FAKE_CLAUDE, model: null },
      codex: {
        provider: 'codex',
        command: fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url)),
        model: null,
      },
    },
  };
  harness = Harness.open(config);
});

afterEach(async () => {
  await harness.shutdown();
  harness.store.close();
  vi.unstubAllEnvs();
});

const call = (id: string, tokens: number) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  message: {
    id,
    model: 'test-model',
    content: [{ type: 'text', text: 'Working' }],
    usage: {
      input_tokens: 10,
      output_tokens: 10,
      cache_read_input_tokens: tokens - 20,
      cache_creation_input_tokens: 0,
    },
  },
});

function scenario(...sessions: unknown[][][]) {
  vi.stubEnv('FAKE_CLAUDE_SCENARIO', writeScenario(dir, sessions));
}

/** The PM's first turn spends past the 100k-token window, then hangs until stopped. */
const pmSpike = [[init('pm-thread'), call('one', 100_001), { __hang: true }]];

/** After the PM's dispatch turn, a quiet worker, the secretary and the PM's acceptance. */
const [, quietWorker, secretary, accept] = toReview(
  init('worker-thread'),
  assistantText('done', 1_000),
  result('done'),
);
/** A PM turn whose `lines` come before its dispatch, followed by a run to review. */
const toReviewAfter = (...lines: unknown[]) => [
  [[init('pm-thread'), ...lines, ...pmDispatchAndWait(), result('Step complete')]],
  quietWorker!,
  secretary!,
  accept!,
];

const create = (extra = {}) =>
  createApprovedTask(harness, {
    prompt: 'Build it',
    repo,
    queue: true,
    compactPct: 0,
    softPct: 80,
    hardPct: 90,
    ...extra,
  });

describe('token spike protection', () => {
  it('stops a live agent before its final result', async () => {
    scenario([[init('pm-thread'), call('one', 60_000), call('two', 40_001), { __hang: true }]]);
    const task = await create();
    await harness.waitForIdle();
    expect(harness.store.getTask(task.id)?.status).toBe('paused_safety');
  });

  it('ends the session as a safety pause', async () => {
    scenario([[init('pm-thread'), call('one', 60_000), call('two', 40_001), { __hang: true }]]);
    const task = await create();
    await harness.waitForIdle();
    expect(harness.store.listSessions(task.id)[0]?.endReason).toBe('safety_pause');
  });

  it('persists evidence including cached consumption', async () => {
    scenario(pmSpike);
    const task = await create();
    await harness.waitForIdle();
    expect(harness.store.lastEvent(task.id, 'safety_pause')?.data).toMatchObject({
      observedTokens: 100_001,
      maxTokens: 100_000,
      windowSeconds: 60,
      source: 'claude-code',
    });
  });

  it('retains partial usage when killed before a final result', async () => {
    scenario(pmSpike);
    const task = await create();
    await harness.waitForIdle();
    expect(harness.store.lastEvent(task.id, 'usage')?.data).toMatchObject({
      usage: {
        models: { 'test-model': { input: 10, output: 10, cacheRead: 99_981, cacheWrite: 0 } },
      },
    });
  });

  it('does not count repeated assistant messages twice', async () => {
    scenario(...toReviewAfter(call('one', 60_000), call('one', 60_000)));
    const task = await create();
    await harness.waitForIdle();
    expect(harness.store.getTask(task.id)?.status).toBe('review');
  });

  it('preserves work already written by a worker', async () => {
    const [dispatch] = toReview();
    scenario(dispatch!, [
      [
        init('worker-thread'),
        writeFile('progress.txt', 'Keep this'),
        call('one', 100_001),
        { __hang: true },
      ],
    ]);
    const task = await create();
    await harness.waitForIdle();
    const current = harness.store.getTask(task.id)!;
    expect(readFileSync(path.join(current.worktreePath!, 'progress.txt'), 'utf8')).toBe(
      'Keep this',
    );
  });

  it('starts no further session when only a final usage report crosses the limit', async () => {
    const [dispatch] = toReview();
    scenario(dispatch!, [[init('worker-thread'), usageResult('done', 100_001, 0, 0.1)]]);
    const task = await create();
    await harness.waitForIdle();
    harness.tick();
    await harness.waitForIdle();
    expect(harness.store.listSessions(task.id).map((s) => s.role)).toEqual(['pm', 'worker']);
  });

  it('pauses the task when only a final usage report crosses the limit', async () => {
    const [dispatch] = toReview();
    scenario(dispatch!, [[init('worker-thread'), usageResult('done', 100_001, 0, 0.1)]]);
    const task = await create();
    await harness.waitForIdle();
    expect(harness.store.getTask(task.id)?.status).toBe('paused_safety');
  });

  it('allows other tasks to run after one pauses', async () => {
    scenario(pmSpike, ...toReviewAfter());
    const paused = await create();
    await harness.waitForIdle();
    const other = await create();
    await harness.waitForIdle();
    expect([
      harness.store.getTask(paused.id)?.status,
      harness.store.getTask(other.id)?.status,
    ]).toEqual(['paused_safety', 'review']);
  });

  it('keeps a paused task paused after restarting the harness', async () => {
    scenario(pmSpike);
    const task = await create();
    await harness.waitForIdle();
    await harness.shutdown();
    harness.store.close();
    harness = Harness.open(config);
    await harness.start();
    await harness.waitForIdle();
    expect([harness.store.getTask(task.id)?.status, harness.status().running]).toEqual([
      'paused_safety',
      [],
    ]);
  });

  it('resets the window and subtracts old conversation usage on manual resume', async () => {
    scenario(pmSpike, ...toReviewAfter(call('two', 50_000)));
    const task = await create();
    await harness.waitForIdle();
    harness.queueTask(task.id);
    await harness.waitForIdle();
    expect([
      harness.store.getTask(task.id)?.status,
      harness.store.eventsOfKind(task.id, 'safety_pause'),
    ]).toEqual(['review', [expect.anything()]]);
  });

  it('pauses again when new consumption exceeds the limit after resume', async () => {
    scenario(pmSpike, [[init('pm-thread'), call('two', 100_001), { __hang: true }]]);
    const task = await create();
    await harness.waitForIdle();
    harness.queueTask(task.id);
    await harness.waitForIdle();
    expect(harness.store.eventsOfKind(task.id, 'safety_pause')).toHaveLength(2);
  });

  it('monitors usage reported at the end of compaction', async () => {
    const [dispatch] = toReview();
    scenario(dispatch!, [
      [init('worker-thread'), assistantText('done', 35_000), usageResult('done', 10, 0, 0.01)],
      [compactBoundary(35_000, 4_000), usageResult('', 100_001, 0, 0.1)],
    ]);
    config.fallbackContextWindow = 100_000;
    const task = await create({ compactPct: 30 });
    await harness.waitForIdle();
    expect(harness.store.getTask(task.id)?.status).toBe('paused_safety');
  });

  it('leaves a task paused when protection is disabled', async () => {
    scenario(pmSpike);
    const task = await create();
    await harness.waitForIdle();
    harness.updateSettings({ tokenSpike: { ...config.tokenSpike, enabled: false } });
    expect(harness.store.getTask(task.id)?.status).toBe('paused_safety');
  });

  it('allows high consumption with protection disabled', async () => {
    harness.updateSettings({ tokenSpike: { ...config.tokenSpike, enabled: false } });
    scenario(...toReviewAfter(call('one', 100_001)));
    const task = await create();
    await harness.waitForIdle();
    expect(harness.store.getTask(task.id)?.status).toBe('review');
  });
});

describe('usage baseline', () => {
  it('retains earlier consumption when the most recent record has no usage', async () => {
    scenario(pmSpike, ...toReviewAfter(call('two', 50_000)));
    const task = await create();
    await harness.waitForIdle();
    const session = harness.store.listSessions(task.id)[0]!;
    harness.store.appendEvent(task.id, session.id, 'usage', {
      role: 'pm',
      agentId: 'claude',
      durationMs: 1,
      usage: null,
    });
    harness.queueTask(task.id);
    await harness.waitForIdle();
    expect(harness.store.eventsOfKind(task.id, 'safety_pause')).toHaveLength(1);
  });
});

describe('crash recovery of safety pauses', () => {
  it('retains the last checkpoint as the usage baseline after an interrupted shutdown', async () => {
    scenario(pmSpike, ...toReviewAfter(call('two', 50_000)));
    const task = await create();
    await harness.waitForIdle();
    harness.store.startSession('unfinished', task.id, 'pm', 'claude', 'sess');
    harness.store.updateSessionContext('unfinished', 1_000, null);
    harness.store.appendEvent(task.id, 'unfinished', 'usage_checkpoint', {
      usage: {
        costUsd: null,
        models: {
          'test-model': { input: 100_001, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: null },
        },
      },
    });
    await harness.shutdown();
    harness.store.close();
    harness = Harness.open(config);
    await harness.start();
    harness.queueTask(task.id);
    await harness.waitForIdle();
    expect([
      harness.store.getTask(task.id)?.status,
      harness.store.eventsOfKind(task.id, 'safety_pause'),
    ]).toEqual(['review', [expect.anything()]]);
  });
});

describe('provider consumption monitoring', () => {
  it('pauses Codex from a live cumulative usage update', async () => {
    const file = path.join(dir, 'codex.json');
    vi.stubEnv('FAKE_CODEX_SCENARIO', file);
    writeFileSync(
      file,
      JSON.stringify({
        hang: true,
        tokenUsage: {
          total: { inputTokens: 100_000, cachedInputTokens: 90_000, outputTokens: 1 },
          last: { inputTokens: 1_000 },
        },
      }),
    );
    const task = await create({ implementer: 'codex' });
    await harness.waitForIdle();
    expect(harness.store.lastEvent(task.id, 'safety_pause')?.data).toMatchObject({
      observedTokens: 100_001,
      source: 'codex',
    });
  });
});

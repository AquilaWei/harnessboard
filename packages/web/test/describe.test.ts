// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { TaskView } from '@harnessboard/shared';
import { describeTask } from '../src/describe';

const base = {
  status: 'backlog',
  agents: { implementer: 'claude' },
  activity: null,
  lastNotice: null,
  resumeAt: null,
  verifyCommand: null,
} as unknown as TaskView;

describe('describeTask', () => {
  it('says a queued task whose agent is still open waits for quota', () => {
    const task = {
      ...base,
      status: 'queued',
      activity: { phase: 'working', agentId: 'claude' },
    } as TaskView;
    expect(describeTask(task)).toEqual({ key: 'answerHeld', tone: 'working', vars: {} });
  });

  it('gives the failure reason from the latest notice', () => {
    const task = { ...base, status: 'failed', lastNotice: 'verify failed (exit 1)' } as TaskView;
    expect(describeTask(task)).toEqual({
      key: 'failed',
      tone: 'problem',
      vars: { reason: 'verify failed (exit 1)' },
    });
  });
});

describe('describeTask for acceptance criteria', () => {
  const proposal = { criteria: '- prints hi', reply: '## Acceptance criteria\n- prints hi' };

  it('asks the user to approve proposed criteria', () => {
    const task = {
      ...base,
      status: 'awaiting_approval',
      criteria: proposal,
    } as unknown as TaskView;
    expect(describeTask(task)).toEqual({
      key: 'criteriaReady',
      tone: 'attention',
      vars: { agent: 'claude' },
    });
  });

  it('asks the user to answer when the agent proposed no criteria', () => {
    const task = {
      ...base,
      status: 'awaiting_approval',
      criteria: { criteria: null, reply: 'What should it print?' },
    } as unknown as TaskView;
    expect(describeTask(task).key).toBe('criteriaMissing');
  });
});

describe('describeTask for merged tasks', () => {
  it('says where a done task was merged', () => {
    const merge = { base: 'main', branch: 'hb/1-x', commit: 'abc' };
    const task = { ...base, status: 'done', merge } as unknown as TaskView;
    expect(describeTask(task)).toEqual({ key: 'merged', tone: 'done', vars: { base: 'main' } });
  });

  it('just says done without a merge', () => {
    const task = { ...base, status: 'done', merge: null } as unknown as TaskView;
    expect(describeTask(task).key).toBe('done');
  });
});

describe('describeTask for permission requests', () => {
  it('names the agent, tool and command it waits on', () => {
    const task = {
      ...base,
      status: 'awaiting_permission',
      activity: { phase: 'working', agentId: 'claude' },
      permissionRequests: [
        {
          requestId: 'r1',
          sessionId: 's1',
          toolName: 'Bash',
          summary: 'node hello.js',
          suggestedRules: ['Bash(node *)'],
          ts: 1,
        },
      ],
    } as TaskView;
    expect(describeTask(task)).toEqual({
      key: 'permissionAsked',
      tone: 'attention',
      vars: { agent: 'claude', tool: 'Bash', summary: 'node hello.js' },
    });
  });
});

describe('safety pause description', () => {
  it('shows observed consumption and the configured limit', () => {
    expect(
      describeTask({
        ...base,
        status: 'paused_safety',
        safetyPause: {
          triggeredAt: 1,
          observedTokens: 100_001,
          windowSeconds: 60,
          maxTokens: 100_000,
          source: 'codex',
        },
      }),
    ).toEqual({
      key: 'tokenSpike',
      tone: 'attention',
      vars: { tokens: 100_001, seconds: 60, limit: 100_000 },
    });
  });
});

it('describes a PM question while approved workers continue', () => {
  expect(
    describeTask({
      ...base,
      status: 'running',
      pmQuestion: { kind: 'question', message: 'Install tool?' },
      work: [{ status: 'running' }],
    } as TaskView),
  ).toEqual({ key: 'pmWaitingContinuing', tone: 'attention', vars: {} });
});

it('describes a PM question as waiting for an answer rather than specification approval', () => {
  expect(
    describeTask({
      ...base,
      status: 'awaiting_approval',
      pmQuestion: { kind: 'question', message: 'Install tool?' },
      work: [],
    } as TaskView),
  ).toEqual({ key: 'pmWaiting', tone: 'attention', vars: {} });
});

describe('describeTask for a running task', () => {
  it('names the PM while it manages the task', () => {
    const task = {
      ...base,
      status: 'running',
      activity: { phase: 'managing', agentId: 'claude' },
    } as unknown as TaskView;
    expect(describeTask(task)).toEqual({
      key: 'managing',
      tone: 'working',
      vars: { agent: 'claude' },
    });
  });

  it('names the worker while one works', () => {
    const task = {
      ...base,
      status: 'running',
      activity: { phase: 'working', agentId: 'codex' },
    } as unknown as TaskView;
    expect(describeTask(task)).toEqual({
      key: 'implementing',
      tone: 'working',
      vars: { agent: 'codex' },
    });
  });
});

describe('describeTask for a task in review', () => {
  it('asks you to look at the finished work', () => {
    expect(describeTask({ ...base, status: 'review' } as TaskView)).toEqual({
      key: 'finished',
      tone: 'attention',
      vars: {},
    });
  });
});

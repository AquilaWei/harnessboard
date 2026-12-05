// SPDX-License-Identifier: Apache-2.0
import type { TaskView } from '@harnessboard/shared';

/** How a description should read: neutral, work in progress, needs you, or went wrong. */
export type Tone = 'idle' | 'working' | 'attention' | 'problem' | 'done';

/** A translation key under `describe.` with its values, so the rules stay testable. */
export interface Description {
  key: string;
  vars: Record<string, string | number>;
  tone: Tone;
}

const d = (key: string, tone: Tone, vars: Record<string, string | number> = {}): Description => ({
  key,
  tone,
  vars,
});

/**
 * One sentence that says what is happening with a task and, when it waits for you, what
 * to decide. Shown on cards and at the top of the task panel.
 */
export function describeTask(task: TaskView): Description {
  if (
    task.pmQuestion?.kind === 'question' &&
    ['running', 'awaiting_approval'].includes(task.status)
  )
    return d(
      task.work?.some((w) => ['running', 'queued'].includes(w.status))
        ? 'pmWaitingContinuing'
        : 'pmWaiting',
      'attention',
    );
  switch (task.status) {
    case 'backlog':
      return d('draft', 'idle');
    case 'pending':
      return d('pending', 'idle');
    case 'queued':
      // Only an answered tool use waiting for quota is queued with its agent still open.
      if (task.activity) return d('answerHeld', 'working');
      return d('queued', 'working');
    case 'running':
      return describeRunning(task);
    case 'waiting_quota':
      return task.resumeAt
        ? d('waitingQuota', 'working', { time: task.resumeAt })
        : d('waitingQuotaUnknown', 'working');
    case 'awaiting_permission': {
      const request = task.permissionRequests[0];
      return d('permissionAsked', 'attention', {
        agent: task.activity?.agentId ?? '',
        tool: request?.toolName ?? '',
        summary: request?.summary ?? '',
      });
    }
    case 'awaiting_approval':
      return d(task.criteria?.criteria ? 'criteriaReady' : 'criteriaMissing', 'attention', {
        agent: task.agents.implementer,
      });
    case 'review':
      return d('finished', 'attention');
    case 'failed':
      return d('failed', 'problem', { reason: task.lastNotice ?? '' });
    case 'paused_safety':
      return task.safetyPause
        ? d('tokenSpike', 'attention', {
            tokens: task.safetyPause.observedTokens,
            seconds: task.safetyPause.windowSeconds,
            limit: task.safetyPause.maxTokens,
          })
        : d('pausedSafety', 'attention');
    case 'stopped':
      return d('stopped', 'attention');
    case 'done':
      return task.merge ? d('merged', 'done', { base: task.merge.base }) : d('done', 'done');
  }
}

function describeRunning(task: TaskView): Description {
  const activity = task.activity;
  if (!activity) return d('starting', 'working');
  const agent = activity.agentId;
  return activity.phase === 'managing'
    ? d('managing', 'working', { agent })
    : d('implementing', 'working', { agent });
}

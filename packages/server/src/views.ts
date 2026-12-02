// SPDX-License-Identifier: Apache-2.0
import { pmWork, pmQuestion, pmSecretary } from '@harnessboard/core';
import type { PricingService } from '@harnessboard/core';
import type { PmAcceptance } from '@harnessboard/shared';
import {
  contextPct,
  estimateCodexCost,
  resolveThresholds,
  toQuestions,
} from '@harnessboard/shared';
import type {
  ChatEnd,
  ChatEntry,
  ChatMessage,
  ChatQueueCleared,
  ChatQueued,
  ContextView,
  CriteriaApproval,
  SpecRecord,
  TestReport,
  CriteriaProposal,
  MergeConflict,
  MergeRecord,
  FeatureSnapshot,
  LoopProgress,
  PermissionDecisionRecord,
  PermissionRequest,
  PlanApproval,
  PlanProposal,
  PlanView,
  ReviewRecord,
  ReviewRequest,
  Session,
  Task,
  TaskUsage,
  TaskView,
  TimelineEntry,
  TokenCounts,
  UsageRecord,
  SafetyPause,
} from '@harnessboard/shared';
import { readPlan } from '@harnessboard/core';
import type { Harness, HarnessConfig, Store } from '@harnessboard/core';

const SUMMARY_CHARS = 600;

export function taskView(task: Task, harness: Harness): TaskView {
  const { store, config } = harness;
  const sessions = store.listSessions(task.id);
  const pmTurnSession = store.lastEvent(task.id, 'pm_turn')?.sessionId;
  const pmSession =
    sessions.find((s) => s.id === pmTurnSession && s.agentId === task.pm?.agentId) ??
    sessions.findLast((s) => s.role === 'pm' && s.agentId === task.pm?.agentId);
  const works = task.workflow === 'pm' ? pmWork(store, task.id) : [];
  const secretary = task.workflow === 'pm' ? pmSecretary(store, task.id) : null;
  const permissions = harness.permissionRequests(task.id);
  const escalation = store.lastEvent(task.id, 'pm_secretary_escalation')?.data as
    | {
        workers?: { id: string; sessionId?: string | null; updatedAt?: number }[];
        permissions?: PermissionRequest[];
      }
    | undefined;
  const reviewStage = (work: (typeof works)[number]): 'pm' | 'secretary' => {
    const pending = permissions.filter((p) => p.sessionId === work.sessionId);
    if (
      !secretary ||
      secretary.status === 'failed' ||
      pending.some(
        (p) =>
          p.risk != null ||
          escalation?.permissions?.some(
            (e) => e.requestId === p.requestId && e.sessionId === p.sessionId && e.ts === p.ts,
          ),
      ) ||
      escalation?.workers?.some(
        (w) => w.id === work.id && w.sessionId === work.sessionId && w.updatedAt === work.updatedAt,
      )
    )
      return 'pm';
    return 'secretary';
  };
  const activityFor = (sessionId: string | null | undefined) => {
    const progress = sessionId ? store.lastSessionEvent(sessionId, 'pm_progress') : null;
    const tool = sessionId ? store.lastSessionEvent(sessionId, 'tool_use') : null;
    const event = (progress?.id ?? 0) > (tool?.id ?? 0) ? progress : tool;
    const data = event?.data as { message?: string; name?: string; summary?: string } | undefined;
    return {
      activity:
        data?.message ?? (data?.name ? `${data.name}: ${data.summary ?? ''}`.slice(0, 300) : null),
      updatedAt: event?.ts ?? undefined,
    };
  };
  const workflow = store.lastEvent(task.id, 'workflow_run');
  const chat = store.lastEvent(task.id, 'chat_message');
  const active = (chat?.id ?? 0) > (workflow?.id ?? 0) ? chat : workflow;
  const latest = sessions.find((session) => session.id === active?.sessionId) ?? sessions.at(-1);
  return {
    ...task,
    operations: harness.taskOperations(task.id),
    ...(task.workflow === 'pm'
      ? {
          secretary: secretary
            ? {
                ...secretary,
                // Older states also listed them; the session table is complete for all.
                sessionIds: sessions.filter((s) => s.role === 'secretary').map((s) => s.id),
                provider: config.agents[secretary.agentId]?.provider ?? secretary.agentId,
                usage: taskUsage(
                  task.id,
                  store,
                  sessions.filter((s) => s.role === 'secretary'),
                  secretary.status === 'running' && harness.activity(task.id) !== null,
                  Date.now(),
                  true,
                  (model, tokens, reported) =>
                    harness.pricing.modelCost(model, tokens, reported, (message) =>
                      harness.store.getTask(task.id)
                        ? harness.store.appendEvent(task.id, null, 'pricing', { message })
                        : undefined,
                    ),
                ),
              }
            : null,
          work: works.map((work) => ({
            ...work,
            provider: config.agents[work.agentId]?.provider ?? work.agentId,
            reportedModel: work.sessionId
              ? ((
                  store.lastSessionEvent(work.sessionId, 'init')?.data as
                    { model?: string } | undefined
                )?.model ?? null)
              : null,
            ...(work.status === 'running' && activityFor(work.sessionId).activity
              ? {
                  activity: activityFor(work.sessionId).activity,
                  updatedAt:
                    activityFor(work.sessionId).updatedAt ?? work.updatedAt ?? task.updatedAt,
                }
              : {}),
            ...(permissions.some((p) => p.sessionId === work.sessionId)
              ? { status: 'awaiting_permission' as const, reviewStage: reviewStage(work) }
              : work.status === 'awaiting_pm'
                ? { reviewStage: reviewStage(work) }
                : {}),
            usage: taskUsage(
              task.id,
              store,
              sessions.filter((s) => s.id === work.sessionId || work.sessionIds?.includes(s.id)),
              [
                'queued',
                'running',
                'awaiting_permission',
                'awaiting_children',
                'awaiting_pm',
              ].includes(work.status),
              Date.now(),
              true,
              (model, tokens, reported) =>
                harness.pricing.modelCost(model, tokens, reported, (message) =>
                  harness.store.getTask(task.id)
                    ? harness.store.appendEvent(task.id, null, 'pricing', { message })
                    : undefined,
                ),
            ),
          })),
          pmState: {
            provider: config.agents[task.pm!.agentId]?.provider ?? task.pm!.agentId,
            model: pmSession
              ? ((
                  store.lastSessionEvent(pmSession.id, 'init')?.data as
                    { model?: string } | undefined
                )?.model ?? null)
              : null,
            status: pmQuestion(store, task.id)
              ? 'awaiting_approval'
              : task.status === 'running' &&
                  (store.lastEvent(task.id, 'pm_reply')?.id ?? 0) >
                    (store.lastEvent(task.id, 'pm_turn')?.id ?? 0) &&
                  works.some((w) =>
                    [
                      'queued',
                      'running',
                      'awaiting_children',
                      'awaiting_pm',
                      'awaiting_permission',
                    ].includes(w.status),
                  )
                ? 'awaiting_children'
                : task.status,
            activity: activityFor(pmSession?.id).activity,
            updatedAt: activityFor(pmSession?.id).updatedAt ?? null,
          },
          pmUsage: taskUsage(
            task.id,
            store,
            sessions.filter((s) => s.role === 'pm'),
            harness.activity(task.id) !== null,
            Date.now(),
            true,
            (model, tokens, reported) =>
              harness.pricing.modelCost(model, tokens, reported, (message) =>
                harness.store.getTask(task.id)
                  ? harness.store.appendEvent(task.id, null, 'pricing', { message })
                  : undefined,
              ),
          ),
          pmAcceptanceCurrent: harness.pmAcceptanceCurrent(task.id),
          pmQuestion: pmQuestion(store, task.id),
          pmAcceptance: (store.lastEvent(task.id, 'pm_acceptance')?.data as PmAcceptance) ?? null,
        }
      : {}),
    safetyPause:
      task.status === 'paused_safety'
        ? ((store.lastEvent(task.id, 'safety_pause')?.data as SafetyPause | undefined) ?? null)
        : null,
    sessionCount: sessions.length,
    latestSessionId: latest?.id ?? null,
    context: latest ? contextView(task, latest, store, config) : null,
    loop: task.mode === 'loop' ? loopProgress(task, store) : null,
    activity: harness.activity(task.id),
    lastReview: (store.lastEvent(task.id, 'review')?.data as ReviewRecord | undefined) ?? null,
    reviewPending: harness.pendingReview(task.id) !== null,
    plan: task.mode === 'loop' ? planSummary(task.id, store) : null,
    planFeedbackPending: harness.pendingPlanFeedback(task.id) !== null,
    criteria: harness.criteriaProposal(task),
    specFile: harness.specFile(task.id),
    specChange: harness.specChange(task.id),
    specRevisionPending: harness.pendingSpecRevision(task.id) !== null,
    merge: harness.lastMerge(task.id),
    permissionRequests:
      task.workflow === 'pm' ? permissions.filter((p) => p.forwardNote !== undefined) : permissions,
    usage: taskUsage(
      task.id,
      store,
      sessions,
      harness.activity(task.id) !== null,
      Date.now(),
      false,
      (model, tokens, reported) =>
        harness.pricing.modelCost(model, tokens, reported, (message) =>
          harness.store.getTask(task.id)
            ? harness.store.appendEvent(task.id, null, 'pricing', { message })
            : undefined,
        ),
    ),
    lastNotice:
      (store.lastEvent(task.id, 'notice')?.data as { message?: string } | undefined)?.message ??
      null,
  };
}

type ModelTotals = TaskUsage['byModel'];

/**
 * Adds up what a task's agent runs used. A run reports its conversation's totals so far,
 * so each session counts with its latest report; a report lower than the one before (the
 * CLI lost the earlier totals) starts the count afresh on top of it.
 */
export function taskUsage(
  taskId: number,
  store: Store,
  sessions: Session[],
  running: boolean,
  now = Date.now(),
  onlySessions = false,
  modelCost: PricingService['modelCost'] = (model, tokens, reported) =>
    reported ?? estimateCodexCost(model, tokens),
): TaskUsage {
  const records = store
    .eventsOfKind(taskId, 'usage')
    .filter((event) => !onlySessions || sessions.some((session) => session.id === event.sessionId));
  const latest = new Map<string, ModelTotals>();
  const banked: ModelTotals = {};
  const latestCosts = new Map<string, number | null>();
  const bankedCosts: number[] = [];
  const reportedModels = new WeakSet<ModelTotals>();
  const estimate: PricingService['modelCost'] = (model, tokens, reported) =>
    modelCost(model, tokens, reported);
  let agentMs = 0;
  for (const event of records) {
    const record = event.data as UsageRecord;
    agentMs += record.durationMs;
    if (!record.usage) continue;
    const reported =
      record.usage.costUsd !== null &&
      Object.keys(record.usage.models).some((model) => model.startsWith('claude-'));
    if (reported) reportedModels.add(record.usage.models);
    const prices = Object.entries(record.usage.models).map(([model, tokens]) =>
      reported ? tokens.costUsd : estimate(model, tokens, tokens.costUsd),
    );
    const knownPrices = prices.filter((price): price is number => price !== null);
    const totalCost = reported
      ? record.usage.costUsd
      : knownPrices.length
        ? knownPrices.reduce((sum, price) => sum + price, 0)
        : null;
    if (record.cumulative === false) {
      addModels(
        banked,
        record.usage.models,
        reported ? (_model, _tokens, cost) => cost : modelCost,
      );
      if (totalCost !== null) bankedCosts.push(totalCost);
      continue;
    }
    const key = event.sessionId ?? '';
    const before = latest.get(key);
    if (before && totalTokens(record.usage.models) < totalTokens(before)) {
      addModels(
        banked,
        before,
        reportedModels.has(before) ? (_model, _tokens, cost) => cost : modelCost,
      );
      const prior = latestCosts.get(key);
      if (prior != null) bankedCosts.push(prior);
    }
    latest.set(key, record.usage.models);
    latestCosts.set(key, totalCost);
  }
  const byModel: ModelTotals = { ...banked };
  for (const models of latest.values())
    addModels(
      byModel,
      models,
      reportedModels.has(models) ? (_model, _tokens, cost) => cost : modelCost,
    );
  const counted = Object.values(byModel);
  const costs = [...bankedCosts, ...latestCosts.values()].filter(
    (cost): cost is number => cost !== null,
  );
  const ends = sessions.map((s) => s.endedAt ?? 0).concat(records.map((e) => e.ts));
  return {
    runs: records.length,
    agentMs,
    elapsedMs:
      sessions.length > 0 ? (running ? now : Math.max(...ends)) - sessions[0]!.startedAt : null,
    tokens: counted.length > 0 ? sumTokens(counted) : null,
    costUsd: costs.length > 0 ? costs.reduce((a, b) => a + b, 0) : null,
    byModel,
  };
}

function addModels(
  into: ModelTotals,
  models: ModelTotals,
  modelCost: PricingService['modelCost'],
): void {
  for (const [model, m] of Object.entries(models)) {
    const sum = into[model] ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: null };
    const costUsd = modelCost(model, m, m.costUsd);
    into[model] = {
      ...sumTokens([sum, m]),
      costUsd:
        sum.costUsd === null && costUsd === null ? null : (sum.costUsd ?? 0) + (costUsd ?? 0),
    };
  }
}

function sumTokens(counts: TokenCounts[]): TokenCounts {
  return counts.reduce(
    (a, c) => ({
      input: a.input + c.input,
      output: a.output + c.output,
      cacheRead: a.cacheRead + c.cacheRead,
      cacheWrite: a.cacheWrite + c.cacheWrite,
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  );
}

function totalTokens(models: ModelTotals): number {
  const t = sumTokens(Object.values(models));
  return t.input + t.output + t.cacheRead + t.cacheWrite;
}

/** Latest proposal while a loop task's plan is not approved yet. */
function planSummary(taskId: number, store: Store): TaskView['plan'] {
  if (store.lastEvent(taskId, 'plan_approved') && !store.planReopened(taskId)) return null;
  const proposal = store.lastEvent(taskId, 'plan')?.data as PlanProposal | undefined;
  if (!proposal) return null;
  return {
    total: proposal.features.length,
    questions: proposal.questions.length,
    suggestedVerify: proposal.suggestedVerify,
  };
}

/**
 * The plan as it is in the worktree right now (it may have been edited in an interactive
 * session), with the planner's latest reply and questions.
 */
export function planView(task: Task, store: Store): PlanView {
  const proposal = store.lastEvent(task.id, 'plan')?.data as PlanProposal | undefined;
  const approved =
    store.lastEvent(task.id, 'plan_approved') !== undefined && !store.planReopened(task.id);
  const base = {
    reply: proposal?.reply ?? null,
    approved,
  };
  if (!task.worktreePath) {
    return { ...base, features: null, error: null, suggestedVerify: null, questions: [] };
  }
  try {
    const plan = readPlan(task.worktreePath);
    return { ...base, ...plan, error: null };
  } catch (err) {
    return {
      ...base,
      features: null,
      error: (err as Error).message,
      suggestedVerify: proposal?.suggestedVerify ?? null,
      questions: toQuestions(proposal?.questions),
    };
  }
}

/**
 * A task's history as steps: sessions (at their start, with the final reply) interleaved
 * with feature snapshots, review requests, reviews and handoffs.
 */
export function timeline(taskId: number, store: Store): TimelineEntry[] {
  const entries: TimelineEntry[] = store.listSessions(taskId).map((session) => {
    const result = store.lastSessionEvent(session.id, 'result')?.data as
      { text?: string } | undefined;
    const text = result?.text?.trim();
    const summary = text
      ? text.length > SUMMARY_CHARS
        ? `${text.slice(0, SUMMARY_CHARS)}…`
        : text
      : null;
    return { kind: 'session', ts: session.startedAt, session, summary };
  });
  const kinds = [
    'features',
    'review_request',
    'review',
    'handoff',
    'plan',
    'plan_feedback',
    'plan_approved',
    'criteria',
    'criteria_approved',
    'test_report',
    'spec_written',
    'chat_message',
    'merge_conflict',
    'merged',
    'permission_request',
    'permission_decision',
  ] as const;
  for (const kind of kinds) {
    for (const e of store.eventsOfKind(taskId, kind)) {
      entries.push(timelineEvent(kind, e.ts, e.data));
    }
  }
  // Stable sort keeps a session ahead of events stamped in the same millisecond.
  return entries.sort((a, b) => a.ts - b.ts);
}

function timelineEvent(
  kind:
    | 'features'
    | 'review_request'
    | 'review'
    | 'handoff'
    | 'plan'
    | 'plan_feedback'
    | 'plan_approved'
    | 'criteria'
    | 'criteria_approved'
    | 'test_report'
    | 'spec_written'
    | 'chat_message'
    | 'merge_conflict'
    | 'merged'
    | 'permission_request'
    | 'permission_decision',
  ts: number,
  data: unknown,
): TimelineEntry {
  switch (kind) {
    case 'features':
      return { kind, ts, snapshot: data as FeatureSnapshot };
    case 'review_request':
      return { kind, ts, request: data as ReviewRequest };
    case 'review':
      return { kind, ts, review: data as ReviewRecord };
    case 'handoff':
      return { kind, ts, note: (data as { note: string | null }).note };
    case 'plan':
      return { kind, ts, proposal: data as PlanProposal };
    case 'plan_feedback':
      return { kind, ts, message: (data as { message: string }).message };
    case 'plan_approved':
      return { kind, ts, approval: data as PlanApproval };
    case 'criteria':
      return { kind, ts, proposal: data as CriteriaProposal };
    case 'criteria_approved':
      return { kind, ts, approval: data as CriteriaApproval };
    case 'test_report':
      return { kind, ts, report: data as TestReport };
    case 'spec_written':
      return { kind, ts, spec: data as SpecRecord };
    case 'chat_message':
      return { kind, ts, message: data as ChatMessage };
    case 'merge_conflict':
      return { kind, ts, conflict: data as MergeConflict };
    case 'merged':
      return { kind, ts, merge: data as MergeRecord };
    case 'permission_request':
      return { kind, ts, request: data as PermissionRequest };
    case 'permission_decision':
      return { kind, ts, decision: data as PermissionDecisionRecord };
  }
}

/**
 * The user's chat messages with the agent's text and tool uses in reply, oldest first,
 * then the messages still waiting to be sent. Only what happened in chats is included;
 * the workflow's sessions are on the timeline. Pending messages that were sent appear once,
 * as the message they were sent in.
 */
export function chatTranscript(taskId: number, store: Store): ChatEntry[] {
  if (store.getTask(taskId)?.workflow === 'pm') {
    return store.eventsOfKinds(taskId, ['pm_user', 'pm_reply']).flatMap<ChatEntry>((event) => {
      const text = (event.data as { text: string }).text;
      return event.kind === 'pm_user'
        ? [{ kind: 'user' as const, ts: event.ts, text }]
        : [
            { kind: 'agent' as const, ts: event.ts, text },
            { kind: 'end' as const, ts: event.ts, reason: 'completed' as const },
          ];
    });
  }
  const first = store.eventsOfKinds(taskId, ['chat_message', 'chat_queued'])[0];
  if (!first) return [];
  const entries: ChatEntry[] = [];
  let pending: { ts: number; text: string }[] = [];
  let inChat = false;
  const kinds = [
    'chat_message',
    'chat_end',
    'chat_queued',
    'chat_queue_cleared',
    'text',
    'tool_use',
    'compact',
  ];
  for (const e of store.eventsOfKinds(taskId, kinds, first.id - 1)) {
    if (e.kind === 'chat_queued') {
      pending.push({ ts: e.ts, text: (e.data as ChatQueued).text });
    } else if (e.kind === 'chat_queue_cleared') {
      const text = pending.map((p) => p.text).join('\n\n');
      entries.push({ kind: 'dropped', ts: e.ts, text, cleared: e.data as ChatQueueCleared });
      pending = [];
    } else if (e.kind === 'chat_message') {
      inChat = true;
      pending = [];
      entries.push({ kind: 'user', ts: e.ts, text: (e.data as ChatMessage).text });
    } else if (e.kind === 'chat_end') {
      inChat = false;
      entries.push({ kind: 'end', ts: e.ts, reason: (e.data as ChatEnd).reason });
    } else if (inChat && e.kind === 'text') {
      entries.push({ kind: 'agent', ts: e.ts, text: (e.data as { text: string }).text });
    } else if (inChat && e.kind === 'tool_use') {
      const tool = e.data as { name: string; summary: string };
      entries.push({ kind: 'tool', ts: e.ts, name: tool.name, summary: tool.summary });
    } else if (inChat && e.kind === 'compact') {
      const { preTokens, postTokens } = e.data as { preTokens: number; postTokens: number };
      entries.push({ kind: 'compact', ts: e.ts, preTokens, postTokens });
    }
  }
  return [...entries, ...pending.map((p) => ({ kind: 'pending' as const, ...p }))];
}

function contextView(
  task: Task,
  session: Session,
  store: Store,
  config: HarnessConfig,
): ContextView {
  const window =
    session.contextWindow ??
    store.lastKnownContextWindow(session.agentId) ??
    config.agents[session.agentId]?.contextWindow ??
    config.fallbackContextWindow;
  return {
    tokens: session.contextTokens,
    window,
    pct: contextPct(session.contextTokens, window),
    ...resolveThresholds(task.contextPolicy),
  };
}

/** Latest feature list the harness recorded for a loop task. */
export function latestSnapshot(store: Store, taskId: number): FeatureSnapshot | null {
  return (store.lastEvent(taskId, 'features')?.data as FeatureSnapshot | undefined) ?? null;
}

function loopProgress(task: Task, store: Store): LoopProgress | null {
  const snapshot = latestSnapshot(store, task.id);
  if (!snapshot) return null;
  return {
    total: snapshot.features.length,
    claimed: snapshot.features.filter((f) => f.passes).length,
    verified: snapshot.verifiedPassing,
    lastVerify: snapshot.verify,
  };
}

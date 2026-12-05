// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { assertToolRules } from '@harnessboard/shared';
import type {
  AgentEvent,
  AgentProvider,
  PermissionDecision,
  PermissionDecisionRecord,
  PermissionRequest,
  Task,
  TaskStatus,
} from '@harnessboard/shared';
import type { PermissionReply } from './agent.js';
import { matchingCodexRules } from './codex-app-server.js';
import { routineCommand } from './command-class.js';
import type { HarnessConfig } from './config.js';
import { pmQuestion } from './pm.js';
import { floorRisk } from './security.js';
import type { Security, SecurityAnswer, SecurityRequest } from './security.js';
import type { Store } from './store.js';
import { approvalInput, matchingApproval, reusableApproval } from './task-approval.js';

type PermissionRequestEvent = Extract<AgentEvent, { kind: 'permission_request' }>;
type DecisionOutcome = Omit<PermissionDecisionRecord, 'requestId' | 'toolName' | 'summary'>;

interface PendingPermission {
  request: PermissionRequest;
  /** Whose quota the reply waits for when the user answers while it is used up. */
  provider: AgentProvider;
  resolve: (reply: PermissionReply) => void;
}

/** Answers given while the provider's quota was used up, sent once it is free again. */
interface HeldReplies {
  provider: AgentProvider;
  replies: { pending: PendingPermission; reply: PermissionReply }[];
}

/** What the desk needs from the harness; every call runs on the harness's event loop. */
export interface PermissionHost {
  readonly store: Store;
  readonly config: HarnessConfig;
  readonly security: Security;
  requireTask(id: number): Task;
  setStatus(id: number, status: TaskStatus): void;
  notice(id: number, message: string): void;
  /** Tells the board the task changed. */
  changed(taskId: number): void;
  /** Wakes the task's PM, which reads a user's answer in its next turn. */
  wakePm(taskId: number): void;
  isRunning(taskId: number): boolean;
  quotaBlocked(provider: AgentProvider, now: number): boolean;
  /** Saves rules the user allowed for this task or, with `global`, for every task. */
  saveRules(taskId: number, rules: string[], scope: 'task' | 'global'): void;
}

/**
 * The tool uses agents wait on: decides what the fixed rules settle, hands the rest to
 * Security and, when Security is unsure, to the user. Holds the waiting agents' callbacks,
 * so the harness never answers a request itself.
 */
export class PermissionDesk {
  /** Tool uses each running task waits on, by request id. */
  private readonly permissions = new Map<number, Map<string, PendingPermission>>();
  /** Answered tool uses whose reply waits for quota; the task shows as `queued`. */
  private readonly held = new Map<number, HeldReplies>();

  constructor(private readonly host: PermissionHost) {}

  /** Tool uses a running task waits on, oldest first. */
  requests(taskId: number): PermissionRequest[] {
    return [...(this.permissions.get(taskId)?.values() ?? [])].map((p) => p.request);
  }

  /** Whether one of the task's requests waits on the user rather than on Security. */
  userWaiting(taskId: number): boolean {
    return this.requests(taskId).some((request) => request.forwardNote !== undefined);
  }

  /**
   * Settles a tool use an agent asks about, in this order: the safety floor denies what is
   * clearly dangerous (see {@link floorRisk}); the task's and global rules, an exact earlier
   * approval, or a routine read, build or test inside the task's folders allow it; the
   * Security list allows or denies a command it knows; anything left goes to the Security
   * agent, which allows, denies or hands the request to the user.
   */
  ask(
    taskId: number,
    sessionId: string,
    provider: AgentProvider,
    event: PermissionRequestEvent,
    cwd: string,
  ): Promise<PermissionReply> {
    const task = this.host.requireTask(taskId);
    const requestCwd = typeof event.input.cwd === 'string' ? event.input.cwd : cwd;
    const floor = floorRisk(
      event.toolName,
      event.input,
      task.worktreePath ?? requestCwd,
      this.host.config.dataDir,
    );
    // Codex flags requests that widen its sandbox; those are for Security, not the floor.
    const flagged = typeof event.input.approvalRisk === 'string' ? event.input.approvalRisk : null;
    const risk = floor ?? flagged;
    const request: PermissionRequest = {
      // Workers run in parallel, and each CLI numbers its own requests.
      requestId: sessionId + ':' + event.requestId,
      sessionId,
      toolName: event.toolName,
      summary: event.summary,
      input: structuredClone(event.input),
      cwd: requestCwd,
      // A dangerous command is answered once; it must not become a standing rule.
      suggestedRules: risk === null ? event.suggestedRules : [],
      risk,
      ts: Date.now(),
    };
    const review: SecurityRequest = {
      taskId,
      goal: task.prompt,
      acceptance: task.acceptance,
      roots: this.taskRoots(task),
      cwd: requestCwd,
      toolName: event.toolName,
      summary: event.summary,
      input: request.input!,
      command: shellCommand(provider, event.toolName, event.input),
      note: flagged,
    };
    if (floor) {
      const reason = `Blocked by Harnessboard's safety floor: it ${floor}.`;
      this.host.security.record(review, { behavior: 'deny', reason, source: 'floor' });
      return Promise.resolve(this.autoAnswer(taskId, request, 'deny', reason));
    }
    const fixed = this.byRules(taskId, task, provider, event.suggestedRules, request, review, risk);
    if (fixed) return Promise.resolve(fixed);
    return new Promise((resolve) => {
      let waiting = this.permissions.get(taskId);
      if (!waiting) this.permissions.set(taskId, (waiting = new Map()));
      waiting.set(request.requestId, { request, provider, resolve });
      this.host.store.appendEvent(taskId, sessionId, 'permission_request', request);
      this.host.changed(taskId);
      void this.host.security
        .review(review)
        .then((answer) => this.applySecurity(taskId, request, review, answer));
    });
  }

  /**
   * The answer the task's rules, a routine command or the Security list give without a
   * model call, already recorded; `null` when none of them settles the request.
   */
  private byRules(
    taskId: number,
    task: Task,
    provider: AgentProvider,
    /** The agent's own suggestions; `request` drops them for a risky request. */
    suggestedRules: string[],
    request: PermissionRequest,
    review: SecurityRequest,
    risk: string | null,
  ): PermissionReply | null {
    const { command, note: flagged } = review;
    const exactRule = matchingApproval(request, task.permission.approvalRules ?? []);
    const allowed = [...task.permission.allowedTools, ...this.host.config.allowedTools];
    const covered =
      provider === 'codex' && request.input!.rpcMethod === 'item/commandExecution/requestApproval'
        ? flagged === null && matchingCodexRules(command ?? '', allowed).length > 0
        : (suggestedRules.length > 0 && suggestedRules.every((rule) => allowed.includes(rule))) ||
          (command !== null && matchingCodexRules(command, allowed.map(prefixRule)).length > 0);
    // PM workers ask about every command; routine reads, builds and tests need no decision.
    const routine =
      risk === null && command !== null ? routineCommand(command, review.cwd, review.roots) : null;
    if (exactRule || covered || routine) {
      this.recordDecision(taskId, request, {
        behavior: 'allow',
        rules: [],
        message: null,
        auto: true,
        ...(exactRule ? { sourceRuleId: exactRule.id } : {}),
        ...(routine && !exactRule && !covered ? { routine } : {}),
      });
      return { behavior: 'allow' };
    }
    const listed = flagged === null ? this.host.security.listed(review) : null;
    if (!listed || listed.behavior === 'ask_user') return null;
    this.host.security.record(review, listed);
    return this.autoAnswer(taskId, request, listed.behavior, listed.reason);
  }

  /** Records Security's answer given without a model call, and the reply it makes. */
  private autoAnswer(
    taskId: number,
    request: PermissionRequest,
    behavior: 'allow' | 'deny',
    reason: string,
  ): PermissionReply {
    this.recordDecision(taskId, request, {
      behavior,
      rules: [],
      message: behavior === 'deny' ? reason : null,
      auto: true,
      actor: 'security',
    });
    return behavior === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: reason };
  }

  /**
   * Applies Security's answer to a request that is still pending; one the agent no longer
   * waits on (its session ended, the task stopped) is left alone.
   */
  private applySecurity(
    taskId: number,
    request: PermissionRequest,
    review: SecurityRequest,
    answer: SecurityAnswer,
  ): void {
    const pending = this.permissions.get(taskId)?.get(request.requestId);
    if (pending?.request.ts !== request.ts || pending.request.forwardNote !== undefined) return;
    this.host.security.record(review, answer);
    try {
      if (answer.behavior === 'ask_user') {
        const source = answer.source === 'unavailable' ? '' : 'Security is unsure: ';
        this.forward(
          taskId,
          request.requestId,
          request.sessionId,
          request.ts,
          source + answer.reason,
        );
      } else this.answerBySecurity(taskId, request.requestId, answer.behavior, answer.reason);
    } catch (error) {
      // The task may have been deleted meanwhile; nothing waits on the answer then.
      if (this.host.store.getTask(taskId))
        this.host.notice(taskId, `Permission answer failed: ${(error as Error).message}`);
    }
  }

  /** The directories a task's agents work in: its worktree and its PM workers' worktrees. */
  private taskRoots(task: Task): string[] {
    const workers = path.join(this.host.config.dataDir, 'workers', String(task.id));
    return task.worktreePath ? [task.worktreePath, workers] : [workers];
  }

  /** Hands a pending request to the user; exact session and time prevent stale approval. */
  private forward(id: number, requestId: string, sessionId: string, ts: number, message: string) {
    const pending = this.permissions.get(id)?.get(requestId);
    if (!pending || pending.request.sessionId !== sessionId || pending.request.ts !== ts)
      throw new Error('Permission request is expired or not pending');
    if (pending.request.forwardNote !== undefined)
      throw new Error('Permission request is already awaiting the user');
    if (!message.trim()) throw new Error('A reason for the user is required');
    this.host.store.appendEvent(id, sessionId, 'pm_permission_forwarded', {
      requestId,
      sessionId,
      ts,
      message,
    });
    pending.request = { ...pending.request, forwardNote: message.trim() };
    this.host.setStatus(id, 'awaiting_permission');
  }

  /**
   * Answers a request Security handed to the user. Allowing with `rules` also saves them
   * (see {@link PermissionHost.saveRules}). Throws when the request is not pending, is still
   * with Security, or a rule is invalid; nothing is answered then.
   */
  answer(id: number, decision: PermissionDecision): void {
    const pending = this.permissions.get(id)?.get(decision.requestId);
    if (!pending)
      throw new Error(`task ${id} has no pending permission request ${decision.requestId}`);
    if (pending.request.forwardNote === undefined)
      throw new Error('This request is with Security; it reaches you only if Security asks');
    const allow = decision.behavior === 'allow';
    const rules = allow
      ? [...new Set((decision.rules ?? []).map((r) => r.trim()).filter(Boolean))]
      : [];
    assertToolRules(rules);
    const scope = decision.scope === 'global' ? 'global' : 'task';
    if (rules.length > 0) this.host.saveRules(id, rules, scope);
    this.settle(id, pending, {
      behavior: decision.behavior,
      rules,
      ...(rules.length > 0 ? { scope } : {}),
      message: allow ? null : decision.message?.trim() || null,
      auto: false,
      actor: 'user',
    });
  }

  /**
   * Security's allow or deny. An allow is kept as an exact approval for the task, so the
   * same operation later passes without another model call.
   */
  answerBySecurity(id: number, requestId: string, behavior: 'allow' | 'deny', reason: string) {
    const pending = this.permissions.get(id)?.get(requestId);
    if (!pending) throw new Error('Permission request is expired or not pending');
    if (pending.request.forwardNote !== undefined)
      throw new Error('Permission request is awaiting the user; Security cannot answer it');
    if (behavior === 'allow') this.keepApproval(id, pending.request, reason);
    this.settle(id, pending, {
      behavior,
      rules: [],
      message: reason,
      auto: false,
      actor: 'security',
    });
    if (behavior !== 'allow') return;
    for (const queued of this.permissions.get(id)?.values() ?? []) {
      const rule = matchingApproval(
        queued.request,
        this.host.requireTask(id).permission.approvalRules ?? [],
      );
      if (rule && queued.request.forwardNote === undefined)
        this.settle(id, queued, {
          behavior: 'allow',
          rules: [],
          message: null,
          auto: true,
          sourceRuleId: rule.id,
        });
    }
  }

  /** Saves Security's allow as an exact approval; throws, leaving it pending, if it can not. */
  private keepApproval(id: number, request: PermissionRequest, reason: string): void {
    const current = this.host.requireTask(id);
    const rule = {
      id: randomUUID(),
      toolName: request.toolName,
      input: approvalInput(request.input ?? {}),
      cwd: request.cwd ?? '',
      actor: 'security' as const,
      reason,
      sourceRequestId: request.requestId,
      sourceSessionId: request.sessionId,
      createdAt: Date.now(),
      reusable: reusableApproval(request),
    };
    // Persist before releasing the worker; a storage error leaves it pending.
    this.host.store.updateTask(id, {
      permission: {
        ...current.permission,
        approvalRules: [...(current.permission.approvalRules ?? []), rule],
      },
    });
  }

  private settle(taskId: number, pending: PendingPermission, outcome: DecisionOutcome): void {
    const waiting = this.permissions.get(taskId);
    if (waiting?.get(pending.request.requestId) !== pending)
      throw new Error('Permission request is expired or already answered');
    waiting.delete(pending.request.requestId);
    this.recordDecision(taskId, pending.request, outcome);
    if (pending.request.forwardNote !== undefined)
      this.userEvent(taskId, pending.request, {
        behavior: outcome.behavior,
        message: outcome.message,
      });
    const reply: PermissionReply =
      outcome.behavior === 'allow'
        ? { behavior: 'allow' }
        : { behavior: 'deny', ...(outcome.message ? { message: outcome.message } : {}) };
    // Either answer lets the agent go on, so neither is sent past the quota limit.
    if (this.held.has(taskId) || this.host.quotaBlocked(pending.provider, Date.now())) {
      const held = this.held.get(taskId) ?? { provider: pending.provider, replies: [] };
      held.replies.push({ pending, reply });
      this.held.set(taskId, held);
    } else {
      pending.resolve(reply);
    }
    if (
      !this.userWaiting(taskId) &&
      this.host.isRunning(taskId) &&
      !pmQuestion(this.host.store, taskId)
    ) {
      this.host.setStatus(taskId, this.held.has(taskId) ? 'queued' : 'running');
    }
  }

  /** Sends held answers whose provider has quota again; the agents then go on. */
  releaseHeld(now: number): void {
    for (const [taskId, held] of this.held) {
      if (this.host.quotaBlocked(held.provider, now)) continue;
      this.held.delete(taskId);
      for (const { pending, reply } of held.replies) pending.resolve(reply);
      if (!this.permissions.get(taskId)?.size) this.host.setStatus(taskId, 'running');
    }
  }

  private recordDecision(taskId: number, request: PermissionRequest, outcome: DecisionOutcome) {
    const { requestId, toolName, summary } = request;
    const record: PermissionDecisionRecord = { requestId, toolName, summary, ...outcome };
    this.host.store.appendEvent(taskId, request.sessionId, 'permission_decision', record);
    this.host.changed(taskId);
  }

  /**
   * Marks a request the user was asked about as no longer answerable, e.g. one a server
   * restart left behind.
   */
  invalidate(
    taskId: number,
    request: Pick<PermissionRequest, 'requestId' | 'sessionId' | 'ts'>,
    message: string,
  ): void {
    this.userEvent(taskId, request, { invalidated: true, message });
  }

  private userEvent(
    taskId: number,
    request: Pick<PermissionRequest, 'requestId' | 'sessionId' | 'ts'>,
    outcome: { behavior?: 'allow' | 'deny'; message?: string | null; invalidated?: boolean },
  ): void {
    this.host.store.appendEvent(taskId, request.sessionId, 'pm_permission_user', {
      requestId: request.requestId,
      sessionId: request.sessionId,
      ts: request.ts,
      ...outcome,
    });
    // The worker gets the answer itself; the PM reads it in its next turn.
    this.host.wakePm(taskId);
    this.host.changed(taskId);
  }

  /** A finished or cancelled child cannot leave a live approval behind. */
  dropSession(taskId: number, sessionId: string): void {
    const ended = 'The agent session ended.';
    const waiting = this.permissions.get(taskId);
    for (const [id, pending] of waiting ?? []) {
      if (pending.request.sessionId !== sessionId) continue;
      waiting!.delete(id);
      if (pending.request.forwardNote !== undefined)
        this.invalidate(taskId, pending.request, ended);
      this.recordDecision(taskId, pending.request, {
        behavior: 'deny',
        rules: [],
        message: ended,
        auto: true,
      });
      pending.resolve({ behavior: 'deny', message: ended });
    }
    const task = this.host.requireTask(taskId);
    if (task.status === 'awaiting_permission' && !this.userWaiting(taskId))
      this.host.setStatus(
        taskId,
        pmQuestion(this.host.store, taskId) ? 'awaiting_approval' : 'running',
      );
    const held = this.held.get(taskId);
    if (held) {
      for (const reply of held.replies.filter((r) => r.pending.request.sessionId === sessionId))
        reply.pending.resolve({ behavior: 'deny', message: ended });
      held.replies = held.replies.filter((r) => r.pending.request.sessionId !== sessionId);
      if (!held.replies.length) this.held.delete(taskId);
    }
  }

  /** Denies whatever a task still waits on, e.g. when it is stopped; the agent is ending. */
  dropTask(taskId: number): void {
    const held = this.held.get(taskId)?.replies.map((r) => r.pending) ?? [];
    this.held.delete(taskId);
    const waiting = this.permissions.get(taskId);
    this.permissions.delete(taskId);
    for (const pending of [...held, ...(waiting?.values() ?? [])]) {
      if (waiting?.has(pending.request.requestId) && pending.request.forwardNote !== undefined)
        this.invalidate(taskId, pending.request, 'The task was stopped.');
      pending.resolve({ behavior: 'deny', message: 'The task was stopped.' });
    }
  }
}

/** The shell command a permission request would run, or `null` when it is not one. */
function shellCommand(
  provider: AgentProvider,
  toolName: string,
  input: Record<string, unknown>,
): string | null {
  const isCommand =
    provider === 'codex'
      ? input.rpcMethod === 'item/commandExecution/requestApproval'
      : toolName === 'Bash';
  return isCommand && typeof input.command === 'string' ? input.command : null;
}

/** Claude's `Bash(cargo test:*)` rule spelling, as the ` *` prefix form the matcher reads. */
function prefixRule(rule: string): string {
  return rule.replace(/^(Bash\(.*):\*\)$/, '$1 *)');
}

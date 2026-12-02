// SPDX-License-Identifier: Apache-2.0
import { draftSlug } from './localai-drafts.js';
import { PricingService } from './pricing.js';
import { LocalAiService } from './localai.js';
import { cleanTaskCaches } from './cache-cleanup.js';
import { PmWorkflow, pmQuestion, pmWork, quotaHeld, validatePm } from './pm.js';
import type { PmSessionPlan } from './pm.js';
import type { TaskOperations, PmConfig } from '@harnessboard/shared';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  AGENT_PROVIDERS,
  DEFAULT_COMMANDS,
  DEFAULT_PRESET,
  assertToolRules,
  contextPct,
  definedOnly,
  isEffortId,
  isModelId,
  isProfileId,
  presetRules,
  quotaPauseLevel,
  pmThresholds,
  resolveThresholds,
  roleEffort,
  roleModel,
} from '@harnessboard/shared';
import type {
  AgentEffortUpdate,
  AgentEvent,
  AgentInfo,
  AgentProfile,
  AgentProvider,
  AgentRole,
  DetectedAgent,
  ModelInfo,
  NewAgentProfile,
  Session,
  AgentsUpdate,
  ChatEnd,
  ChatMessage,
  ChatQueueCleared,
  ChatQueued,
  CommitInfo,
  CommitSpan,
  CreateTaskInput,
  CriteriaApproval,
  CriteriaProposal,
  MergeConflict,
  MergeRecord,
  MergeResult,
  HarnessEvent,
  FeatureSnapshot,
  HarnessStatus,
  PermissionDecision,
  PermissionDecisionRecord,
  PermissionRequest,
  PlanApproval,
  PlanProposal,
  QuotaInfo,
  UsageRecord,
  ReviewRequest,
  SpecChangeProposal,
  SpecRevisionRequest,
  Task,
  TaskActivity,
  TaskAgents,
  TaskNotes,
  TaskStatus,
  WorktreeDiff,
} from '@harnessboard/shared';
import type { AgentAdapter, PermissionReply } from './agent.js';
import { RunTokenCounter, TokenWatch, usageTokens } from './token-watch.js';
import { matchingCodexRules } from './codex-app-server.js';
import {
  DEFAULT_AGENT,
  EDITABLE_SETTINGS,
  loadProjectConfig,
  saveUserAgent,
  saveUserAgentEffort,
  withEffort,
  saveUserConfig,
  validate,
} from './config.js';
import { mergeMessage } from './commit-check.js';
import type { EditableSettings, HarnessConfig } from './config.js';
import { inspectFolder, resolveRepository } from './folders.js';
import { readGuidelines } from './guidelines.js';
import { readPlan } from './loop.js';
import { copyNotes } from './notes.js';
import { probe } from './process.js';
import { createAdapter } from './providers.js';
import type { AdapterFactory } from './providers.js';
import { reviewEvidence } from './review.js';
import { isQuotaLimited, runSession } from './runner.js';
import type { SessionOutcome } from './runner.js';
import { dueForRetry, promotable, quotaBlocks, quotaFreeAt, startable } from './scheduler.js';
import { Store } from './store.js';
import { riskOf } from './risk.js';
import { routineCommand } from './command-class.js';
import { approvalInput, matchingApproval, reusableApproval } from './task-approval.js';
import { Workflow } from './workflow.js';
import type { SessionPlan } from './workflow.js';
import {
  addWorktree,
  advanceBranch,
  branchName,
  commitDiff,
  commitLog,
  commitRange,
  commitTree,
  currentRef,
  git,
  deleteMergedBranch,
  diffBase,
  headCommit,
  isLocalBranch,
  isMergedInto,
  mergeTree,
  porcelainStatus,
  pruneWorktrees,
  rangeDiff,
  removeWorktree,
  resolveCommit,
  startMerge,
  worktreeDiff,
  worktreePath,
} from './worktree.js';

/** Rules a task gets when none are given: the git commands it needs to commit its work. */
export const DEFAULT_ALLOWED_TOOLS = presetRules([DEFAULT_PRESET]);

const TICK_MS = 5_000;
/** How often usage that CLIs record themselves (rather than report) is read again. */
const QUOTA_READ_MS = 60_000;
/** How long a profile's model list is reused before its CLI is asked again. */
const MODELS_TTL_MS = 10 * 60_000;
const DEFAULT_REVIEW_ROUNDS = 2;
/** Each role's model field with the effort field that belongs to it. */
const ROLE_MODEL_EFFORT = [
  ['implementerModel', 'implementerEffort'],
  ['implementerFallbackModel', 'implementerFallbackEffort'],
  ['reviewerModel', 'reviewerEffort'],
  ['specModel', 'specEffort'],
  ['testerModel', 'testerEffort'],
  ['designerModel', 'designerEffort'],
] as const;

export interface HarnessOptions {
  /** Where runtime setting changes are saved; omitted keeps them in memory (tests). */
  settingsFile?: string | null;
  /** Builds agent adapters from profiles; tests substitute fake CLIs. */
  adapterFactory?: AdapterFactory;
  /** Commands {@link Harness.detectAgents} looks for; tests point them at fake CLIs. */
  detectCommands?: Record<AgentProvider, string>;
}
type PermissionRequestEvent = Extract<AgentEvent, { kind: 'permission_request' }>;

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

const STARTABLE: TaskStatus[] = [
  'paused_safety',
  'backlog',
  'pending',
  'stopped',
  'failed',
  'review',
  'waiting_quota',
];
/** Statuses `toDraft` and `pendTask` can take a task out of; neither interrupts a session. */
/** Statuses you can close as done by hand: finished work, or work you decided to give up on. */
const COMPLETABLE: TaskStatus[] = ['review', 'failed', 'stopped'];
const MOVABLE: TaskStatus[] = ['pending', 'stopped', 'failed', 'review', 'done'];

function comparePending(a: Task, b: Task): number {
  return (a.queueOrder ?? a.id) - (b.queueOrder ?? b.id) || a.id - b.id;
}
/**
 * A `base` task in one of these is using the repository folder: it works there, or its
 * work there waits for an answer or a review that another task's commits would mix into.
 */
const HOLDS_FOLDER: TaskStatus[] = [
  'queued',
  'running',
  'awaiting_permission',
  'waiting_quota',
  'awaiting_approval',
  'review',
];
/** A task can be chatted with while nothing else is about to run in its conversation. */
const CHATTABLE: TaskStatus[] = ['stopped', 'failed', 'review', 'done'];

/** Where a chat goes: the conversation it continues, or a new one with this agent. */
type ChatTarget = { kind: 'resume'; session: Session } | { kind: 'new'; agentId: string };

/**
 * Owns task lifecycle and scheduling. Single-threaded: all state changes happen on the
 * event loop, and subscribers receive {@link HarnessEvent}s instead of sharing state.
 */
export class Harness {
  private readonly deleting = new Set<number>();
  private readonly cleaning = new Set<number>();
  private cleanupQueue: Promise<unknown> = Promise.resolve();
  private readonly tokenWatch = new TokenWatch();
  private readonly running = new Map<number, AbortController>();
  /** Merges in progress by task id, so no `base` task starts in the folder they change. */
  private readonly merging = new Map<number, { repo: string; base: string }>();
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  readonly localAi: LocalAiService;
  readonly pricing: PricingService;
  private readonly quotas = new Map<AgentProvider, QuotaInfo>();
  /** The context reading last stored per session, so a repeated one is not stored again. */
  private readonly lastContext = new Map<string, number>();
  /** Running sessions the pause level stops, by session id, with the platform they use. */
  private readonly quotaStops = new Map<string, { provider: AgentProvider; stop: () => void }>();
  private readonly adapters = new Map<string, AgentAdapter>();
  private quotaReadAt = 0;
  private readonly modelLists = new Map<string, { at: number; models: ModelInfo[] }>();
  private readonly activities = new Map<number, TaskActivity>();
  /** Tool uses each running task waits on the user for, by request id. */
  private readonly permissions = new Map<number, Map<string, PendingPermission>>();
  /** Answered tool uses whose reply waits for quota; the task shows as `queued`. */
  private readonly held = new Map<number, HeldReplies>();
  private timer: NodeJS.Timeout | null = null;
  private readonly workflow: Workflow;
  private readonly pms = new Map<number, PmWorkflow>();
  private readonly settingsFile: string | null;
  private readonly adapterFactory: AdapterFactory;
  private readonly detectCommands: Record<AgentProvider, string>;

  constructor(
    readonly config: HarnessConfig,
    readonly store: Store,
    options: HarnessOptions = {},
  ) {
    this.localAi = new LocalAiService(config.localAi, (localAi) =>
      this.emit({ type: 'localAi', localAi }),
    );
    this.pricing = new PricingService(
      this.localAi,
      options.settingsFile
        ? path.join(path.dirname(options.settingsFile), 'prices.json')
        : undefined,
    );
    this.settingsFile = options.settingsFile ?? null;
    this.adapterFactory = options.adapterFactory ?? createAdapter;
    this.detectCommands = options.detectCommands ?? DEFAULT_COMMANDS;
    this.workflow = new Workflow({
      store,
      config,
      setStatus: (id, status, extra) => this.setStatus(id, status, extra),
      notice: (taskId, message, sessionId) => this.notice(taskId, message, sessionId),
      setActivity: (taskId, activity) => this.setActivity(taskId, activity),
      quotaBlocked: (agentId) => this.agentBlocked(agentId, Date.now()),
      quotaFreeAt: (agentId) => {
        const provider = this.config.agents[agentId]?.provider;
        return provider ? quotaFreeAt(this.quotas.get(provider) ?? null) : null;
      },
    });
    // Restore the last known quotas so a restart does not forget a nearly used-up window.
    for (const provider of AGENT_PROVIDERS) {
      const event = store.lastAgentEvent('quota', this.profilesOf(provider));
      const quota = (event?.data as { quota?: QuotaInfo } | undefined)?.quota;
      if (quota) this.quotas.set(provider, quota);
    }
  }

  /** Opens the default database under the configured data directory. */
  static open(config: HarnessConfig, options: HarnessOptions = {}): Harness {
    const store = new Store(path.join(config.dataDir, 'harness.db'));
    return new Harness(config, store, options);
  }

  /** The adapter for an agent profile. Throws when the profile is not configured. */
  adapterFor(agentId: string): AgentAdapter {
    let adapter = this.adapters.get(agentId);
    if (!adapter) {
      const profile = this.config.agents[agentId];
      if (!profile) throw new Error(`agent profile "${agentId}" is not configured`);
      adapter = this.adapterFactory(profile);
      this.adapters.set(agentId, adapter);
    }
    return adapter;
  }

  /** Runs every profile's version command; a profile whose CLI fails is reported, not thrown. */
  async probeAgents(): Promise<AgentInfo[]> {
    return Promise.all(
      Object.entries(this.config.agents).map(async ([id, profile]) => {
        const adapter = this.adapterFor(id);
        try {
          const version = await probe(adapter.command, adapter.versionArgs);
          return { id, profile, ok: true, version, error: null };
        } catch (err) {
          return { id, profile, ok: false, version: null, error: (err as Error).message };
        }
      }),
    );
  }

  /**
   * Looks for each provider's CLI under its usual command and reports the ones that run,
   * with the profile already using it, if any. A CLI that is missing or fails is left out.
   */
  async detectAgents(): Promise<DetectedAgent[]> {
    const found = await Promise.all(
      AGENT_PROVIDERS.map(async (provider): Promise<DetectedAgent | null> => {
        const command = this.detectCommands[provider];
        const adapter = this.adapterFactory({ provider, command, model: null });
        try {
          const version = await probe(adapter.command, adapter.versionArgs);
          const profile = Object.entries(this.config.agents).find(
            ([, p]) => p.provider === provider && p.command === command,
          );
          return { provider, command, version, profileId: profile?.[0] ?? null };
        } catch {
          return null; // not installed here: nothing to offer
        }
      }),
    );
    return found.filter((agent) => agent !== null);
  }

  /**
   * Adds an agent profile and saves it to the user config file, so it can be picked for
   * tasks at once. Throws when the id is invalid or taken, the provider is unknown, the
   * command is empty, or the model or effort is not valid; nothing changes then.
   */
  addAgent(input: NewAgentProfile): AgentProfile {
    // Input comes from HTTP as well, so its field types are checked rather than trusted.
    const { id, provider } = input;
    if (typeof id !== 'string' || !isProfileId(id)) {
      throw new Error(`invalid agent profile id: ${JSON.stringify(id)}`);
    }
    if (this.config.agents[id]) throw new Error(`agent profile "${id}" already exists`);
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    const model = typeof input.model === 'string' ? input.model.trim() || null : null;
    if (model !== null && !isModelId(model)) {
      throw new Error(`invalid model id: ${JSON.stringify(model)}`);
    }
    const effort = effortOrNull(input.effort);
    const profile: AgentProfile = { provider, command, model, ...(effort ? { effort } : {}) };
    validate({ ...this.config, agents: { ...this.config.agents, [id]: profile } });
    this.config.agents[id] = profile;
    if (this.settingsFile) saveUserAgent(id, profile, this.settingsFile);
    return profile;
  }

  /**
   * Sets or (with `null`) removes a profile's default reasoning effort and saves it to the
   * user config file; sessions started from then on use it. Throws when the profile is not
   * configured or the effort is not an effort id; nothing changes then.
   */
  setAgentEffort(agentId: string, update: AgentEffortUpdate): AgentProfile {
    const current = this.config.agents[agentId];
    if (!current) throw new Error(`agent profile "${agentId}" is not configured`);
    const effort = effortOrNull(update.effort);
    const profile = withEffort(current, effort);
    this.config.agents[agentId] = profile;
    if (this.settingsFile) saveUserAgentEffort(agentId, effort, profile, this.settingsFile);
    return profile;
  }

  /**
   * The models an agent profile's CLI offers, cached for {@link MODELS_TTL_MS} because
   * listing them may start the CLI. Empty when the CLI can not list them or listing fails;
   * a model id can still be typed then. Throws when the profile is not configured.
   */
  async models(agentId: string): Promise<ModelInfo[]> {
    const adapter = this.adapterFor(agentId);
    const cached = this.modelLists.get(agentId);
    if (cached && cached.at > Date.now() - MODELS_TTL_MS) return cached.models;
    let models: ModelInfo[] = [];
    try {
      models = (await adapter.listModels?.()) ?? [];
    } catch {
      // An older CLI without a model catalog: the picker offers typing an id instead.
    }
    // The board offers an effort only from this list, so a CLI that ignores it offers none.
    if (!adapter.capabilities.effort) {
      models = models.map((m) => ({ ...m, efforts: [], defaultEffort: null }));
    }
    this.modelLists.set(agentId, { at: Date.now(), models });
    return models;
  }

  /** What a running task is doing right now; `null` when it is not running. */
  activity(taskId: number): TaskActivity | null {
    return this.activities.get(taskId) ?? null;
  }

  /** The user's reply to a plan that the planner has not handled yet. */
  pendingPlanFeedback(taskId: number): string | null {
    return this.workflow.pendingPlanFeedback(taskId);
  }

  /** The user's request to change a task's spec, while it waits for the spec author. */
  pendingSpecRevision(taskId: number): SpecRevisionRequest | null {
    return this.workflow.pendingSpecRevision(taskId);
  }

  /** The change to a task's spec that waits for the user to approve or reject it. */
  specChange(taskId: number): SpecChangeProposal | null {
    return this.workflow.specChange(taskId);
  }

  /** Repo-relative path of the task's spec file; `null` until the spec author wrote it. */
  specFile(taskId: number): string | null {
    return this.workflow.specFile(taskId);
  }

  /** The review a task is waiting for, if its latest step has not been reviewed yet. */
  pendingReview(taskId: number): ReviewRequest | null {
    return this.workflow.pendingReview(taskId);
  }

  /** Tool uses a running task waits on the user to allow or deny, oldest first. */
  permissionRequests(taskId: number): PermissionRequest[] {
    return [...(this.permissions.get(taskId)?.values() ?? [])].map((p) => p.request);
  }

  /**
   * Answers a tool use the agent is waiting on. Allowing with `rules` also adds them to the
   * task (or, with `scope: 'global'`, to the settings for every task), so this and later
   * sessions use them without asking. The task goes back to `running` once nothing else is
   * waiting. Throws when the request is not pending or a rule is invalid; nothing is
   * answered then. While the provider's quota is used up the answer is recorded at once,
   * but the agent only gets it once the quota is free again; the task is `queued` until then.
   */
  answerPermission(id: number, decision: PermissionDecision): Task {
    const task = this.requireTask(id);
    const pending = this.permissions.get(id)?.get(decision.requestId);
    if (task.workflow === 'pm' && pending?.request.forwardNote === undefined)
      throw new Error('PM permissions require internal review unless forwarded to the user');
    if (!pending)
      throw new Error(`task ${id} has no pending permission request ${decision.requestId}`);
    const allow = decision.behavior === 'allow';
    const rules = allow
      ? [...new Set((decision.rules ?? []).map((r) => r.trim()).filter(Boolean))]
      : [];
    assertToolRules(rules);
    const scope = decision.scope === 'global' ? 'global' : 'task';
    if (rules.length > 0 && scope === 'global') {
      this.updateSettings({ allowedTools: rules.reduce(withTool, this.config.allowedTools) });
    } else if (rules.length > 0) {
      const allowedTools = rules.reduce(withTool, task.permission.allowedTools);
      this.store.updateTask(id, { permission: { ...task.permission, allowedTools } });
    }
    const message = allow ? null : decision.message?.trim() || null;
    this.settlePermission(id, pending, {
      behavior: decision.behavior,
      rules,
      ...(rules.length > 0 ? { scope } : {}),
      message,
      auto: false,
      ...(task.workflow === 'pm' ? { actor: 'user' as const } : {}),
    });
    return this.requireTask(id);
  }

  settings(): EditableSettings {
    const {
      maxConcurrent,
      quotaPauseUtilization,
      defaultContextPolicy,
      defaultReviewer,
      defaultImplementerFallback,
    } = this.config;
    const allowedTools = [...this.config.allowedTools];
    const reviewGuidelines = [...this.config.reviewGuidelines];
    const remoteHosts = [...this.config.remoteHosts];
    const androidAppFingerprints = [...this.config.androidAppFingerprints];
    return {
      maxConcurrent,
      tokenSpike: { ...this.config.tokenSpike },
      quotaPauseUtilization,
      quotaPauseByProvider: { ...this.config.quotaPauseByProvider },
      defaultContextPolicy,
      defaultReviewer,
      defaultImplementerFallback,
      allowedTools,
      reviewGuidelines,
      remoteHosts,
      androidAppFingerprints,
    };
  }

  /**
   * Applies and saves setting changes. Throws on unknown keys, invalid values or a review
   * guideline file that can not be read, leaving the current settings untouched.
   */
  updateSettings(patch: Partial<EditableSettings>): EditableSettings {
    const unknown = Object.keys(patch).filter(
      (k) => !(EDITABLE_SETTINGS as readonly string[]).includes(k),
    );
    if (unknown.length > 0) throw new Error(`unknown settings: ${unknown.join(', ')}`);
    validate({ ...this.config, ...patch });
    if (patch.reviewGuidelines) readGuidelines(patch.reviewGuidelines);
    if (patch.tokenSpike && patch.tokenSpike.enabled !== this.config.tokenSpike.enabled) {
      for (const task of this.store.listTasks()) this.tokenWatch.clear(task.id);
    }
    Object.assign(this.config, patch);
    if (this.settingsFile) saveUserConfig(patch, this.settingsFile);
    this.tick(); // a higher concurrency limit may let queued tasks start now
    return this.settings();
  }

  /**
   * Starts periodic scheduling. Tasks left `running` or `awaiting_permission` by a previous
   * process that died are re-queued, because their agent process no longer exists.
   * A `base` task among them first gets the end its session never recorded, before any
   * other task can start, so the commits it made before the crash stay its work. A chat cut
   * off by the crash also rebuilds a review or test still waiting, so the chat's changes are
   * not blamed on the reviewer or tester. Usage only the CLIs' own records hold is read
   * before anything starts, so a used-up quota is not forgotten across a restart.
   */
  async start(): Promise<void> {
    for (const task of this.store.listTasks()) {
      const resolved = new Set(
        this.store.eventsOfKind(task.id, 'pm_permission_user').map((event) => {
          const { requestId, sessionId, ts } = event.data as PermissionRequest;
          return JSON.stringify([requestId, sessionId, ts]);
        }),
      );
      for (const event of this.store.eventsOfKind(task.id, 'pm_permission_forwarded')) {
        const request = event.data as PermissionRequest;
        if (!resolved.has(JSON.stringify([request.requestId, request.sessionId, request.ts])))
          this.permissionUserEvent(task.id, request, {
            invalidated: true,
            message: 'The server restarted.',
          });
      }
      if (task.status === 'paused_safety') {
        const unfinished = this.store
          .listSessions(task.id)
          .filter((session) => session.endedAt === null);
        if (unfinished.length > 0) await this.endInterrupted(task);
        for (const session of unfinished) this.store.endSession(session.id, 'safety_pause');
        const chat = this.unansweredChat(task.id);
        if (chat) {
          await this.refreshInterruptedChat(task.id);
          this.endChat(task.id, chat.sessionId, chat.message.returnTo, 'safety_pause');
        }
        continue;
      }
      const interrupted = task.status === 'running' || task.status === 'awaiting_permission';
      if (interrupted) await this.endInterrupted(task);
      // A chat is the user's own conversation, not workflow work to pick up again.
      const chat = this.unansweredChat(task.id);
      if (chat && interrupted) {
        await this.refreshInterruptedChat(task.id);
        this.endChat(task.id, chat.sessionId, chat.message.returnTo, 'stopped');
        continue;
      }
      // A task that waited for permission asks again once its session resumes.
      if (interrupted) this.setStatus(task.id, 'queued');
    }
    for (const task of this.store.listTasks()) {
      if (task.status === 'done') this.scheduleCleanup(task.id);
    }
    // Codex's usage is not in the store, so it is read before a queued task may go.
    await this.readQuotas(Date.now());
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  /**
   * Records where a `base` task's session cut off by a crash left HEAD. Without it the end
   * stays where that session started, so its commits would look like other work in the
   * folder. Commits made by hand before the restart count as its work too; there is no way
   * to tell them apart. When git cannot read the folder the task is told and keeps the old
   * end.
   */
  private async endInterrupted(task: Task): Promise<void> {
    if (task.workspace !== 'base' || !task.startCommit) return;
    try {
      await this.endOnBase(task);
    } catch (err) {
      this.notice(
        task.id,
        `could not record where the interrupted session left ${task.repoPath}: ` +
          (err as Error).message,
      );
    }
  }

  /**
   * Rebuilds a review or test still waiting when a chat was cut off by a crash, as
   * {@link runChat} would have when it ended. Without it the check keeps its old baseline
   * and the reviewer or tester is blamed for what the chat changed. When git cannot read
   * the folder the task is told and the check keeps its old scope.
   */
  private async refreshInterruptedChat(taskId: number): Promise<void> {
    const task = this.requireTask(taskId); // after endInterrupted recorded the end
    try {
      await this.workflow.refreshAfterChat(task);
    } catch (err) {
      this.notice(
        task.id,
        `could not update the waiting check after the interrupted chat: ` + (err as Error).message,
      );
    }
  }

  /** Stops scheduling and every running session; resolves once they have ended. */
  async shutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const ids = [...this.running.keys()];
    for (const controller of this.running.values()) controller.abort();
    await this.waitForIdle(ids);
    await this.cleanupQueue;
    await this.pricing.close();
    await this.localAi.close();
  }

  /** Persist only a registered model; legacy per-purpose defaults remain intact. */
  async selectLocalAiModel(model: string): Promise<void> {
    if (!(await this.localAi.models()).includes(model)) throw new Error('Model is not registered');
    const localAi = { ...this.config.localAi, selectedModel: model };
    if (this.settingsFile) saveUserConfig({ localAi }, this.settingsFile);
    this.localAi.selectModel(model);
  }

  subscribe(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Validates the repository and thresholds, then records the task.
   * Throws when `repo` is missing, a legacy task lacks a committed repository, the context policy is invalid, a
   * loop task has no verify command (from the input or the project's config file), an
   * allowed-tools entry is not a tool rule, an agent profile or model id is invalid, or the
   * workspace is unknown.
   */
  /** Creates a draft and starts spec discussion; supplied criteria still need approval. */
  async createTask(input: CreateTaskInput): Promise<Task> {
    const task = await this.createDraft(input);
    return this.planTask(task.id);
  }

  /** Validates and persists a draft before starting its initial discussion. */
  private async createDraft(input: CreateTaskInput): Promise<Task> {
    let workspace = input.workspace ?? 'worktree';
    if (workspace !== 'worktree' && workspace !== 'base') {
      throw new Error(`unknown workspace ${String(workspace)}; use worktree or base`);
    }
    const workflow = input.workflow ?? 'pm';
    if (workflow !== 'pm' && workflow !== 'legacy') throw new Error('Unknown workflow');
    const pm: PmConfig | null =
      workflow === 'pm'
        ? (input.pm ?? {
            agentId: input.implementer ?? DEFAULT_AGENT,
            model: modelOrNull(input.implementerModel),
            effort: effortOrNull(input.implementerEffort),
            workers: [{ agentId: input.implementer ?? DEFAULT_AGENT, models: [null] }],
          })
        : null;
    if (pm) validatePm(this.config, pm);
    const repoPath = await resolveRepository(input.repo, workflow === 'pm');
    const folder = await inspectFolder(repoPath);
    // Bootstrap in place so existing, untracked project files remain visible to workers.
    const bootstrap = workflow === 'pm' && !folder.hasCommits;
    if (bootstrap) workspace = 'base';
    const project = loadProjectConfig(repoPath);
    const contextPolicy = {
      ...this.config.defaultContextPolicy,
      ...project.contextPolicy,
      ...definedOnly({
        size: input.size,
        compactPct: input.compactPct,
        softPct: input.softPct,
        hardPct: input.hardPct,
      }),
    };
    resolveThresholds(contextPolicy);
    const mode = workflow === 'pm' ? 'single' : (input.mode ?? 'single');
    const verifyCommand = input.verifyCommand?.trim() || project.verifyCommand || null;
    const acceptance = optionalText(input.acceptance, 'acceptance')?.trim() || null;
    // Every new task agrees its spec before implementation, even with supplied criteria.
    const confirmPlan = true;
    const allowedTools = input.allowedTools ?? project.allowedTools ?? DEFAULT_ALLOWED_TOOLS;
    assertToolRules(allowedTools);
    const implementer = pm?.agentId ?? input.implementer ?? DEFAULT_AGENT;
    // The default stands in only for another agent; a task it implements has no fallback.
    const defaultFallback = this.config.defaultImplementerFallback;
    const agents: TaskAgents = {
      implementer,
      implementerFallback:
        input.implementerFallback !== undefined
          ? input.implementerFallback
          : defaultFallback === implementer
            ? null
            : defaultFallback,
      reviewer: input.reviewer === undefined ? this.config.defaultReviewer : input.reviewer,
      maxReviewRounds: DEFAULT_REVIEW_ROUNDS,
      implementerModel: modelOrNull(input.implementerModel),
      implementerEffort: effortOrNull(input.implementerEffort),
      implementerFallbackModel: modelOrNull(input.implementerFallbackModel),
      implementerFallbackEffort: effortOrNull(input.implementerFallbackEffort),
      reviewerModel: modelOrNull(input.reviewerModel),
      reviewerEffort: effortOrNull(input.reviewerEffort),
      spec: input.spec ?? null,
      specModel: modelOrNull(input.specModel),
      specEffort: effortOrNull(input.specEffort),
      tester: input.tester ?? null,
      testerModel: modelOrNull(input.testerModel),
      testerEffort: effortOrNull(input.testerEffort),
      designer: input.designer ?? null,
      designerModel: modelOrNull(input.designerModel),
      designerEffort: effortOrNull(input.designerEffort),
    };
    if (workflow === 'pm') {
      agents.reviewer = null;
      agents.spec = null;
      agents.tester = null;
      agents.designer = null;
      agents.implementerFallback = null;
    }
    this.checkProfiles(agents);
    const title = input.title ?? firstLine(input.prompt);
    const translation =
      branchName(0, title) === 'hb/0' ? await draftSlug(this.localAi, title) : null;
    const task = this.store.createTask({
      ...(translation ?? {}),
      workflow,
      pm,
      title,
      prompt: input.prompt,
      repoPath,
      baseRef: bootstrap
        ? folder.repoRoot
          ? (await git(repoPath, ['symbolic-ref', '--short', 'HEAD'])).trim()
          : 'main'
        : (input.baseRef ?? project.baseRef ?? (await currentRef(repoPath))),
      workspace,
      mode,
      verifyCommand:
        workflow === 'pm' ? verifyCommand : mode === 'loop' || agents.tester ? verifyCommand : null,
      acceptance,
      confirmPlan,
      contextPolicy,
      permission: {
        // A loop session is told to run the verify command, so it must be allowed to.
        allowedTools:
          (mode === 'loop' || agents.tester) && verifyCommand
            ? withTool(allowedTools, `Bash(${verifyCommand})`)
            : allowedTools,
        skipPermissions: workflow === 'pm' ? false : (input.skipPermissions ?? false),
        autoApprove: workflow === 'pm' ? false : (input.autoApprove ?? true),
      },
      agents,
    });
    this.emit({ type: 'task', taskId: task.id, status: task.status });
    return task;
  }

  /**
   * Puts a task in line to run. A task in review is sent back to work with the last review's
   * feedback and fresh review rounds. Throws when it is missing, running, queued or done,
   * or it works on the base while another such task holds the same repository folder.
   */
  queueTask(id: number): Task {
    this.assertTaskOperationFree(id);
    const task = this.requireTask(id);
    if (task.status === 'paused_safety' && this.running.has(id)) {
      throw new Error(`task ${id} is still stopping`);
    }
    if (!STARTABLE.includes(task.status)) {
      throw new Error(`task ${id} is ${task.status} and cannot be queued`);
    }
    if (task.status === 'backlog' && !this.hasApprovedSpec(task)) {
      throw new Error(`task ${id} needs spec approval; discuss it first`);
    }
    if (!this.hasApprovedSpec(task)) {
      this.store.updateTask(id, { confirmPlan: true, deferred: true });
    }
    if (task.workspace === 'base') this.assertFolderFree(task);
    if (task.status === 'paused_safety') this.tokenWatch.clear(id);
    if (task.status === 'review') {
      this.workflow.sendBack(id);
      this.notice(id, 'sent back to work by you; review rounds start again');
    } else if (task.status !== 'paused_safety') {
      this.workflow.resetImplementerProgress(id);
    }
    const queued = this.setStatus(id, 'queued', {
      resumeAt: null,
      deferred: !this.hasApprovedSpec(task),
    });
    this.tick();
    return queued;
  }

  /**
   * Plans a draft's spec with its agent without building: the discussion runs as for a
   * queued task, but the approved task waits as `pending`. A task that already has a spec
   * (one reopened from done, say) asks the spec author for `message`, the change wanted;
   * a loop task with an approved plan has the planner revise it, with or without `message`.
   * Throws when the task is not a draft, or a single task with a spec has no message.
   */
  planTask(id: number, message?: string): Task {
    this.assertTaskOperationFree(id);
    const task = this.requireTask(id);
    if (task.status !== 'backlog') {
      throw new Error(`task ${id} is ${task.status}; only a draft can be planned`);
    }
    if (task.workspace === 'base') this.assertFolderFree(task);
    if (task.workflow === 'pm') {
      if (message?.trim() || this.store.lastEvent(id, 'criteria_approved')) {
        const text =
          message?.trim() || 'Discuss the specification again before further implementation.';
        this.store.appendEvent(id, null, 'pm_user', { text });
        this.store.appendEvent(id, null, 'pm_answered', { discussing: true });
        this.store.appendEvent(id, null, 'criteria', {
          criteria: task.acceptance,
          reply: text,
          questions: [],
        });
      }
      this.store.updateTask(id, { deferred: true, confirmPlan: true });
      const queued = this.setStatus(id, 'queued', { resumeAt: null });
      this.tick();
      return queued;
    }
    const hasSpec = task.mode === 'single' && !!this.workflow.specFile(id);
    if (task.mode === 'loop' && this.workflow.hasPlan(id)) {
      // The planner revises the approved plan in its own conversation, then waits for approval.
      const text = message?.trim() || 'The user wants to discuss the plan again.';
      this.store.appendEvent(id, null, 'plan_reopened', { message: text });
      this.store.appendEvent(id, null, 'plan_feedback', { message: text });
      this.workflow.resetImplementerProgress(id);
    } else if (hasSpec) {
      this.workflow.requestSpecRevision(id, message ?? '', 'queued');
    } else {
      this.workflow.resetImplementerProgress(id);
    }
    this.store.updateTask(id, { deferred: true, confirmPlan: true });
    const queued = this.setStatus(id, 'queued', { resumeAt: null });
    this.tick();
    return queued;
  }

  /**
   * Puts a task in the pending line: the harness starts it by itself, one at a time, when
   * its agent's quota allows. A task in review or done goes back to work with fresh review
   * rounds. Throws when the task is a draft without agreed criteria, is not at rest, or
   * works on the base while another such task holds the folder.
   */
  pendTask(id: number): Task {
    this.assertTaskOperationFree(id);
    const task = this.requireTask(id);
    if (task.status === 'backlog') {
      if (!this.hasApprovedSpec(task)) {
        throw new Error(`task ${id} has no agreed spec yet; plan it first`);
      }
    } else if (!MOVABLE.includes(task.status)) {
      throw new Error(`task ${id} is ${task.status} and cannot be put in pending`);
    }
    if (!this.hasApprovedSpec(task)) {
      throw new Error(`task ${id} needs spec approval; discuss it first`);
    }
    if (task.status === 'pending') return task;
    this.prepareForRestart(task);
    this.putAtPendingEnd(task);
    return this.setStatus(id, 'pending', { resumeAt: null, deferred: false });
  }

  /** Legacy work already started keeps its execution eligibility. */
  private hasApprovedSpec(task: Task): boolean {
    return !!(
      (this.store.lastEvent(
        task.id,
        task.mode === 'loop' ? 'plan_approved' : 'criteria_approved',
      ) &&
        !this.store.planReopened(task.id)) ||
      (!task.deferred &&
        ((task.worktreePath && !this.workflow.isPlanningSession(task)) ||
          (!task.confirmPlan && task.status !== 'backlog')))
    );
  }

  /** Inserts a pending task before another one, or at the end when `beforeId` is null. */
  reorderPending(id: number, beforeId: number | null): Task {
    const task = this.requireTask(id);
    if (task.status !== 'pending') {
      throw new Error(`task ${id} is ${task.status}; only a pending task can be reordered`);
    }
    const ordered = this.store
      .listTasks()
      .filter((item) => item.status === 'pending')
      .sort(comparePending);
    if (beforeId === id) return task;
    const without = ordered.filter((item) => item.id !== id);
    const index =
      beforeId === null ? without.length : without.findIndex((item) => item.id === beforeId);
    if (index < 0) throw new Error(`task ${beforeId} is not pending`);
    for (const [position, item] of without.entries()) {
      if (item.queueOrder === null) this.store.updateTask(item.id, { queueOrder: position });
    }
    const previous = index > 0 ? without[index - 1] : undefined;
    const next = index < without.length ? without[index] : undefined;
    const low = previous ? (previous.queueOrder ?? index - 1) : null;
    const high = next ? (next.queueOrder ?? index) : null;
    const queueOrder = low === null ? (high ?? 0) - 1 : high === null ? low + 1 : (low + high) / 2;
    if (low !== null && high !== null && !(low < queueOrder && queueOrder < high)) {
      for (const [position, item] of without.entries()) {
        this.store.updateTask(item.id, { queueOrder: position < index ? position : position + 1 });
      }
      return this.store.updateTask(id, { queueOrder: index });
    }
    return this.store.updateTask(id, { queueOrder });
  }

  private putAtPendingEnd(task: Task): void {
    if (task.queueOrder !== null) return;
    const pending = this.store.listTasks().filter((item) => item.status === 'pending');
    const max = pending.reduce((value, item) => Math.max(value, item.queueOrder ?? item.id), 0);
    this.store.updateTask(task.id, { queueOrder: max + 1 });
  }

  /**
   * Takes a task back to Draft to discuss it again, keeping its branch, spec and history.
   * A queued or quota-waiting task is stopped first. Throws when the task is running or
   * waits for an answer, since that would drop the question.
   */
  toDraft(id: number): Task {
    this.assertTaskOperationFree(id);
    const task = this.requireTask(id);
    if (task.status === 'backlog') return task;
    const idle = task.status === 'queued' || task.status === 'waiting_quota';
    if (!idle && !MOVABLE.includes(task.status)) {
      throw new Error(`task ${id} is ${task.status} and cannot be moved to draft`);
    }
    if (this.running.has(id)) throw new Error(`task ${id} is running; stop it first`);
    this.prepareForRestart(task);
    return this.setStatus(id, 'backlog', { resumeAt: null, deferred: false });
  }

  /** Counts review rounds afresh for work taken up again after review or completion. */
  private prepareForRestart(task: Task): void {
    if (task.status === 'review' || task.status === 'done') this.workflow.sendBack(task.id);
    else this.workflow.resetImplementerProgress(task.id);
  }

  /**
   * Two agents in one folder would edit the same files and mix their commits into each
   * other's review, so only one `base` task may hold a repository folder at a time. A merge
   * into the branch checked out there moves its files, so none may start during one either.
   */
  private assertFolderFree(task: Task): void {
    const busy = this.folderBusy(task);
    if (busy) throw new Error(busy);
  }

  /** Why the `base` task may not use its repository folder now, or null when it may. */
  private folderBusy(task: Task): string | null {
    const other = this.folderHolder(task.repoPath, task.id);
    if (other) {
      return (
        `task ${other.id} already works directly on ${other.baseRef} in ${task.repoPath} ` +
        `(${other.status}); finish or stop it before starting task ${task.id}`
      );
    }
    const merge = [...this.merging].find(
      ([, m]) => m.repo === task.repoPath && m.base === task.baseRef,
    );
    if (merge) {
      return (
        `task ${merge[0]} is being merged into ${task.baseRef} in ${task.repoPath}; ` +
        `start task ${task.id} again once the merge is done`
      );
    }
    return null;
  }

  /**
   * The `base` task other than `except` using the repository folder, if any. A task whose
   * session is still being wound up holds it too, whatever status the workflow gave it.
   */
  private folderHolder(repo: string, except: number): Task | undefined {
    return this.store
      .listTasks()
      .find(
        (t) =>
          t.id !== except &&
          t.workspace === 'base' &&
          t.repoPath === repo &&
          (this.running.has(t.id) || HOLDS_FOLDER.includes(t.status)),
      );
  }

  /** Stops a running or queued task. The worktree and branch are kept. */
  stopTask(id: number): Task {
    const task = this.requireTask(id);
    const controller = this.running.get(id);
    if (controller) {
      controller.abort(); // the session's completion handler records the `stopped` status
      this.dropPermissions(id);
      return task;
    }
    if (['queued', 'waiting_quota', 'pending'].includes(task.status)) {
      return this.setStatus(id, 'stopped', { resumeAt: null });
    }
    return task;
  }

  /** Converts an idle legacy task without rewriting its history or resuming old approvals. */
  convertToPm(id: number, pm: PmConfig): Task {
    const task = this.requireTask(id);
    if (task.workflow === 'pm') throw new Error('Task already uses PM workflow');
    if (
      !['stopped', 'failed', 'backlog', 'review'].includes(task.status) ||
      this.running.has(id) ||
      this.permissionRequests(id).length
    )
      throw new Error('Stop the task and resolve pending permissions before conversion');
    validatePm(this.config, pm);
    this.store.appendEvent(id, null, 'pm_converted', {
      acceptance: task.acceptance,
      specFile: this.specFile(id),
      recentNotes: this.store
        .eventsOfKind(id, 'role_note')
        .slice(-3)
        .map((e) => e.data),
    });
    if (task.acceptance && this.hasApprovedSpec(task))
      this.store.appendEvent(id, null, 'criteria_approved', { criteria: task.acceptance });
    this.store.updateTask(id, {
      workflow: 'pm',
      mode: 'single',
      pm,
      agents: { ...task.agents, implementer: pm.agentId },
      permission: { ...task.permission, skipPermissions: false, autoApprove: false },
    });
    return this.setStatus(id, 'stopped');
  }

  /** Changes an initial PM discussion's folder without moving or deleting project files. */
  async setRepository(id: number, repo: string): Promise<Task> {
    const check = () => {
      const operation = this.taskOperations(id).repository!;
      if (!operation.enabled) throw new Error(operation.reason!);
    };
    check();
    if (typeof repo !== 'string' || !repo.trim()) throw new Error('Select a project folder');
    const task = this.requireTask(id);
    const repoPath = await resolveRepository(repo, true);
    if (repoPath === task.repoPath) return this.requireTask(id);
    const folder = await inspectFolder(repoPath);
    const baseRef = folder.hasCommits
      ? await currentRef(repoPath)
      : folder.repoRoot
        ? (await git(repoPath, ['symbolic-ref', '--short', 'HEAD'])).trim()
        : 'main';
    // Folder checks yield to scheduling and approvals; recheck before changing any state.
    check();
    if (this.requireTask(id).repoPath !== task.repoPath)
      throw new Error('Project folder changed while validating; reload and try again');
    const next = this.store.updateTask(id, {
      repoPath,
      baseRef,
      workspace: folder.hasCommits ? task.workspace : 'base',
      worktreePath: null,
      branch: null,
      startCommit: null,
      endCommit: null,
      priorSpans: [],
      status: 'backlog',
      deferred: true,
      confirmPlan: true,
      resumeAt: null,
    });
    this.store.appendEvent(id, null, 'repository_changed', {
      from: task.repoPath,
      to: repoPath,
      previousWorktree: task.worktreePath,
      previousBranch: task.branch,
      sessionIds: this.store.listSessions(id).map((session) => session.id),
    });
    this.store.appendEvent(id, null, 'pm_answered', { repositoryChanged: true });
    this.store.appendEvent(id, null, 'pm_user', {
      text: `The project folder changed from ${task.repoPath} to ${repoPath}. Use the new task workspace for all inspection and delegation. Previous files and worktrees are preserved, not moved. Recheck the draft specification against the new project and propose it again for explicit approval. Previous draft criteria: ${task.acceptance ?? '(none)'}`,
    });
    this.emit({ type: 'task', taskId: id, status: next.status });
    return next;
  }

  /** Updates the PM and allowed worker models only while all sessions are stopped. */
  setPm(id: number, pm: PmConfig): Task {
    const task = this.requireTask(id);
    if (
      task.workflow !== 'pm' ||
      this.running.has(id) ||
      !['stopped', 'failed', 'backlog', 'review', 'done'].includes(task.status)
    )
      throw new Error('Stop the PM task before changing its models');
    validatePm(this.config, pm);
    const next = this.store.updateTask(id, {
      pm,
      agents: { ...task.agents, implementer: pm.agentId },
    });
    this.emit({ type: 'task', taskId: id, status: next.status });
    return next;
  }

  /**
   * Changes who works on a task and with which models and efforts; fields left out stay as
   * they are. A role whose model changes loses its effort unless the update sets one too,
   * since the new model may not offer it. Takes effect from its next session, so models and
   * efforts may change while a session is open, but the agents (and so the provider) may
   * not. Throws when an agent changes while the task runs, a profile is not configured or
   * a model or effort id is invalid; nothing changes then.
   */
  setAgents(id: number, update: AgentsUpdate): Task {
    if (this.requireTask(id).workflow === 'pm') throw new Error('Use PM settings for this task');
    const task = this.requireTask(id);
    const swapsAgent =
      (update.implementer !== undefined && update.implementer !== task.agents.implementer) ||
      (update.reviewer !== undefined && update.reviewer !== task.agents.reviewer) ||
      (update.spec !== undefined && update.spec !== (task.agents.spec ?? null)) ||
      (update.tester !== undefined && update.tester !== (task.agents.tester ?? null)) ||
      (update.designer !== undefined && update.designer !== (task.agents.designer ?? null));
    if (swapsAgent && (this.running.has(id) || task.status === 'running')) {
      throw new Error(`task ${id} is running; stop it before changing its agents`);
    }
    const agents: TaskAgents = { ...task.agents };
    if (update.implementer !== undefined) agents.implementer = update.implementer;
    if (
      update.implementerFallback !== undefined &&
      update.implementerFallback !== (agents.implementerFallback ?? null)
    ) {
      agents.implementerFallback = update.implementerFallback;
      // Its model and effort were another platform's ids; an update may set new ones.
      agents.implementerFallbackModel = null;
      agents.implementerFallbackEffort = null;
    }
    if (update.reviewer !== undefined) agents.reviewer = update.reviewer;
    if (update.spec !== undefined) agents.spec = update.spec;
    if (update.tester !== undefined) agents.tester = update.tester;
    if (update.designer !== undefined) agents.designer = update.designer;
    for (const [modelKey, effortKey] of ROLE_MODEL_EFFORT) {
      const model = update[modelKey];
      if (model !== undefined) {
        const next = modelOrNull(model);
        if (next !== (agents[modelKey] ?? null)) agents[effortKey] = null;
        agents[modelKey] = next;
      }
      const effort = update[effortKey];
      if (effort !== undefined) agents[effortKey] = effortOrNull(effort);
    }
    this.checkProfiles(agents);
    const updated = this.store.updateTask(id, { agents });
    this.emit({ type: 'task', taskId: id, status: updated.status });
    return updated;
  }

  /** Updates a task's context budget; an active turn uses it from the next session. */
  setContextPolicy(id: number, policy: Task['contextPolicy']): Task {
    this.requireTask(id);
    if (!policy || typeof policy !== 'object' || Array.isArray(policy))
      throw new Error('invalid context policy');
    if (!['small', 'medium', 'large'].includes(policy.size ?? 'medium'))
      throw new Error('invalid context size');
    for (const value of [policy.softPct, policy.hardPct, policy.compactPct, policy.pmCompactPct]) {
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value)))
        throw new Error('context thresholds must be finite numbers');
    }
    resolveThresholds(policy);
    const updated = this.store.updateTask(id, { contextPolicy: policy });
    this.emit({ type: 'task', taskId: id, status: updated.status });
    return updated;
  }

  /**
   * Turns auto-approve on or off for a task. Takes effect from the next tool the agent asks
   * about, also while it runs.
   */
  setAutoApprove(id: number, on: boolean): Task {
    if (this.requireTask(id).workflow === 'pm' && on)
      throw new Error('PM tasks route unlisted permissions to the PM');
    const task = this.requireTask(id);
    const updated = this.store.updateTask(id, {
      permission: { ...task.permission, autoApprove: on },
    });
    this.emit({ type: 'task', taskId: id, status: updated.status });
    return updated;
  }

  /** Reads the complete delivery report recorded for this task's worker. */
  async workerReport(id: number, workId: string): Promise<string> {
    this.requireTask(id);
    const work = pmWork(this.store, id).find((entry) => entry.id === workId);
    if (!work?.evidence) throw new Error('Worker has no delivery report');
    return readFile(work.evidence, 'utf8');
  }

  /** Revokes a persisted exact approval without deleting its audit history. */
  revokeApprovalRule(id: number, ruleId: string): Task {
    const task = this.requireTask(id);
    if (!task.permission.approvalRules?.some((rule) => rule.id === ruleId))
      throw new Error('Unknown task approval rule');
    const updated = this.store.updateTask(id, {
      permission: {
        ...task.permission,
        approvalRules: task.permission.approvalRules.map((rule) =>
          rule.id === ruleId ? { ...rule, revokedAt: Date.now() } : rule,
        ),
      },
    });
    this.emit({ type: 'task', taskId: id, status: updated.status });
    return updated;
  }

  /**
   * Replaces the tool rules of a task, e.g. to fix rules that kept it from working. Takes
   * effect from its next session. Throws when the task is running or a rule is invalid.
   */
  setAllowedTools(id: number, rules: string[]): Task {
    const task = this.requireTask(id);
    if (this.running.has(id) || task.status === 'running') {
      throw new Error(`task ${id} is running; stop it before changing its tools`);
    }
    const unique = [...new Set(rules.map((rule) => rule.trim()).filter(Boolean))];
    assertToolRules(unique);
    const updated = this.store.updateTask(id, {
      permission: { ...task.permission, allowedTools: unique },
    });
    this.emit({ type: 'task', taskId: id, status: updated.status });
    return updated;
  }

  /**
   * Deletes a task with its history and review evidence, and removes its worktree directory, discarding any
   * uncommitted changes there. The branch is kept, so committed work can still be merged.
   * A `base` task's folder is the repository itself, so nothing on disk is touched.
   * Throws when the task is missing or running (stop it first), or git cannot remove the
   * worktree; the task is then left as it was.
   */
  async deleteTask(id: number): Promise<void> {
    this.assertTaskOperationFree(id);
    const task = this.requireTask(id);
    if (this.running.has(id) || task.status === 'running') {
      throw new Error(`task ${id} is running; stop it before deleting`);
    }
    this.deleting.add(id);
    try {
      // Take it out of the queue first so the scheduler cannot start it while git works.
      if (task.status === 'queued' || task.status === 'waiting_quota') {
        this.setStatus(id, 'stopped', { resumeAt: null });
      }
      if (task.workspace === 'worktree' && task.worktreePath) {
        await this.discardWorktree(task.repoPath, task.worktreePath);
      }
      await rm(this.evidenceDir(id), { recursive: true, force: true });
      await this.discardTaskScratch(task);
      this.store.deleteTask(id);
      this.tokenWatch.clear(id);
      this.emit({ type: 'deleted', taskId: id });
    } finally {
      this.deleting.delete(id);
    }
  }

  /**
   * Sends the user's reply on a proposed plan (a loop task's features or a single task's
   * acceptance criteria) back to the agent, which revises it in the same conversation.
   * Throws unless the task is waiting for approval.
   */
  planFeedback(id: number, message: string): Task {
    const task = this.requireTask(id);
    if (task.status !== 'awaiting_approval') {
      throw new Error(`task ${id} is ${task.status}, not waiting for plan approval`);
    }
    if (!message.trim()) throw new Error('feedback is empty');
    if (task.workflow === 'pm') {
      this.store.appendEvent(id, null, 'pm_user', { text: message.trim() });
      this.store.appendEvent(id, null, 'pm_answered', { feedback: true });
      const next = this.setStatus(id, 'queued');
      this.tick();
      return next;
    }
    const change = this.workflow.specChange(id);
    if (change) {
      // A reply to a proposed spec change goes to the spec author, who proposes it again.
      this.workflow.requestSpecRevision(id, message, change.onReject);
    } else {
      this.store.appendEvent(id, null, 'plan_feedback', { message: message.trim() });
    }
    const queued = this.setStatus(id, 'queued');
    this.tick();
    return queued;
  }

  /**
   * Approves the plan in the worktree and adds the task to Pending. The verify command is the given one or the
   * task's own; the planner's suggestion is never used unless the user passes it here.
   * Throws when the task is not waiting for approval, no command is given, or the feature
   * list is invalid.
   */
  approvePlan(id: number, verifyCommand?: string): Task {
    const task = this.requireTask(id);
    if (task.status !== 'awaiting_approval') {
      throw new Error(`task ${id} is ${task.status}, not waiting for plan approval`);
    }
    const command = verifyCommand?.trim() || task.verifyCommand;
    if (!command) {
      const proposal = this.store.lastEvent(id, 'plan')?.data as PlanProposal | undefined;
      const hint = proposal?.suggestedVerify
        ? `; the planner suggested: ${proposal.suggestedVerify}`
        : '';
      throw new Error(`choose a verify command to start building${hint}`);
    }
    const { features } = readPlan(task.worktreePath!);
    const others = task.permission.allowedTools.filter(
      (rule) => rule !== `Bash(${task.verifyCommand})`,
    );
    this.store.updateTask(id, {
      verifyCommand: command,
      permission: { ...task.permission, allowedTools: withTool(others, `Bash(${command})`) },
    });
    const approval: PlanApproval = { verifyCommand: command, features };
    this.store.appendEvent(id, null, 'plan_approved', approval);
    // The approved list is the baseline later sessions may not drop features from. A plan
    // approved again keeps its verified count, capped at the features still marked passing:
    // only a count is recorded, not which features were verified.
    const previous = this.store.lastEvent(id, 'features')?.data as FeatureSnapshot | undefined;
    const stillPassing = features.filter((f) => f.passes).length;
    const verifiedPassing = Math.min(previous?.verifiedPassing ?? 0, stillPassing);
    const baseline: FeatureSnapshot = { features, verify: null, verifiedPassing };
    this.store.appendEvent(id, null, 'features', baseline);
    this.notice(id, `plan approved: ${features.length} features, verify with ${command}`);
    this.putAtPendingEnd(task);
    const next = this.setStatus(id, 'pending', { deferred: false });
    this.tick();
    return next;
  }

  /**
   * Approves a single task's acceptance criteria and adds it to Pending.
   * `criteria` replaces the proposed ones, e.g. after the user edited them. Throws when the
   * task is not a single task waiting for approval, or there are no criteria to approve.
   */
  approveCriteria(id: number, criteria?: string): Task {
    const task = this.requireTask(id);
    if (task.workflow === 'pm' && pmQuestion(this.store, id)?.kind !== 'spec')
      throw new Error('No PM specification is waiting for approval');
    if (task.status === 'awaiting_approval' && this.workflow.specChange(id)) {
      return this.approveSpecChange(id, criteria);
    }
    if (task.mode !== 'single' || task.status !== 'awaiting_approval') {
      throw new Error(`task ${id} is not waiting for its acceptance criteria to be approved`);
    }
    const agreed =
      optionalText(criteria, 'criteria')?.trim() || this.criteriaProposal(task)?.criteria;
    if (!agreed) throw new Error('write the acceptance criteria to approve');
    this.store.updateTask(id, { acceptance: agreed });
    const approval: CriteriaApproval = { criteria: agreed };
    this.store.appendEvent(id, null, 'criteria_approved', approval);
    if (task.workflow === 'pm')
      this.store.appendEvent(id, null, 'pm_answered', { approved: agreed });
    this.notice(id, 'acceptance criteria approved');
    this.putAtPendingEnd(task);
    const next = this.setStatus(id, 'pending', { deferred: false });
    this.tick();
    return next;
  }

  /** Latest proposed criteria of a single task, until they are approved. */
  criteriaProposal(task: Task): CriteriaProposal | null {
    if (task.workflow === 'pm')
      return pmQuestion(this.store, task.id)?.kind === 'spec'
        ? ((this.store.lastEvent(task.id, 'criteria')?.data as CriteriaProposal) ?? null)
        : null;
    return this.workflow.criteriaProposal(task);
  }

  /**
   * Asks the spec author to propose a change to the spec of a single task that is already
   * being built. The task then waits for the user's approval as it did for the first spec.
   * A running task is asked once its current session ends; a task in review, stopped or
   * failed goes back in line for it. Throws when the task has no spec file yet, is waiting
   * for an approval or done, the message is empty, or it works on the base while another
   * task holds the folder.
   */
  requestSpecRevision(id: number, message: string): Task {
    if (this.requireTask(id).workflow === 'pm')
      return this.chat(id, `The user requests a specification revision: ${message}`);
    const task = this.requireTask(id);
    if (task.mode !== 'single' || !this.workflow.specFile(id)) {
      throw new Error(`task ${id} has no spec file to change`);
    }
    if (['backlog', 'awaiting_approval', 'done'].includes(task.status)) {
      throw new Error(`task ${id} is ${task.status}; a spec change needs work under way`);
    }
    const text = optionalText(message, 'message') ?? '';
    const idle = !this.running.has(id) && ['review', 'stopped', 'failed'].includes(task.status);
    if (idle && task.workspace === 'base') this.assertFolderFree(task);
    this.workflow.requestSpecRevision(id, text, task.status);
    if (!idle) {
      this.emit({ type: 'task', taskId: id, status: task.status });
      return this.requireTask(id);
    }
    // The change may need more work, so the reviewer's and tester's rounds count afresh.
    if (task.status === 'review') this.workflow.sendBack(id);
    const queued = this.setStatus(id, 'queued', { resumeAt: null });
    this.tick();
    return queued;
  }

  /**
   * Approves the waiting spec change: its criteria (or `criteria`, e.g. after the user
   * edited them) become the task's, the spec file is rewritten and committed before the next
   * session, and the implementer goes on against them. Throws when no change is waiting or
   * there are no criteria to approve.
   */
  approveSpecChange(id: number, criteria?: string): Task {
    const task = this.requireSpecChange(id);
    const decision = this.workflow.decideSpecChange(task, true, optionalText(criteria, 'criteria'));
    this.store.updateTask(id, { acceptance: decision.criteria });
    this.notice(id, 'spec change approved; revising the spec');
    const next = this.setStatus(id, 'queued');
    this.tick();
    return next;
  }

  /**
   * Rejects the waiting spec change: the spec file and criteria stay as they are, and the
   * task goes back to where it was, the implementer's work or review. Throws when no change
   * is waiting.
   */
  rejectSpecChange(id: number): Task {
    const task = this.requireSpecChange(id);
    const { onReject } = this.workflow.specChange(id)!;
    this.workflow.decideSpecChange(task, false);
    this.notice(id, 'spec change rejected; the spec stays as it is');
    // A change asked for in Draft that is rejected leaves the task in Draft, not building.
    const next = this.setStatus(id, task.deferred && onReject === 'queued' ? 'backlog' : onReject);
    if (onReject === 'queued') this.tick();
    return next;
  }

  private requireSpecChange(id: number): Task {
    const task = this.requireTask(id);
    if (task.status !== 'awaiting_approval' || !this.workflow.specChange(id)) {
      throw new Error(`task ${id} has no spec change waiting for a decision`);
    }
    return task;
  }

  /**
   * Writes `message` into the task's latest implementer conversation and runs the agent
   * until it replies, as if typed in that session: it may edit files, its tool rules and
   * permission prompts apply, and nothing moves on in the workflow. The task then returns
   * to the status it had. After the user switched the implementer to another agent, that
   * agent answers in a new conversation instead.
   * While the task is busy (running, queued, waiting for quota or approval) the message is
   * kept as pending instead and sent when the current step ends; see {@link pendingChat}.
   * Throws when the message is empty, or the task is idle and there is no conversation to
   * continue, its context is full, or it works on the base while another task holds or a
   * merge changes the same repository folder.
   */
  chat(id: number, message: string): Task {
    this.assertTaskOperationFree(id);
    const task = this.requireTask(id);
    const text = optionalText(message, 'message')?.trim();
    if (!text) throw new Error('message is empty');
    if (task.workflow === 'pm') {
      // planFeedback records the pm_user event itself; recording it here too would show the
      // message twice in the chat.
      if (pmQuestion(this.store, id)?.kind === 'spec') return this.planFeedback(id, text);
      this.store.appendEvent(id, null, 'pm_user', { text });
      // Only marks the question answered; the PM reads the text from `pm_user`.
      this.store.appendEvent(id, null, 'pm_answered', { chat: true });
      const pm = this.pms.get(id);
      if (pm) {
        pm.notify();
        return task;
      }
      if (task.workspace === 'base') this.assertFolderFree(task);
      const next = this.setStatus(id, 'queued');
      this.tick();
      return next;
    }
    if (this.running.has(id) || !CHATTABLE.includes(task.status)) {
      this.store.appendEvent(id, null, 'chat_queued', { text } satisfies ChatQueued);
      this.emit({ type: 'task', taskId: id, status: task.status });
      return task;
    }
    if (task.workspace === 'base') this.assertFolderFree(task);
    const target = this.chatTarget(task);
    if (typeof target === 'string') throw new Error(target);
    return this.startChat(task, target, text);
  }

  /**
   * The session `hb open` continues: the latest conversation the implementer worked in that
   * the agent CLI saved, which is the spec session when one agent both discussed and built
   * the task. Null before the implementer has started or for an unknown task.
   */
  implementerSessionId(taskId: number): string | null {
    if (this.store.getTask(taskId)?.workflow === 'pm')
      return (
        this.store
          .listSessions(taskId)
          .findLast((s) => s.role === 'pm' && s.agentSessionId !== null)?.id ?? null
      );
    const task = this.store.getTask(taskId);
    if (!task) return null;
    return (
      this.workflow.implementerConversations(task).findLast((s) => s.agentSessionId !== null)?.id ??
      null
    );
  }

  /**
   * Messages written while the task was busy that have not been sent or cancelled yet,
   * oldest first.
   */
  pendingChat(taskId: number): string[] {
    const after = Math.max(
      this.store.lastEvent(taskId, 'chat_message')?.id ?? 0,
      this.store.lastEvent(taskId, 'chat_queue_cleared')?.id ?? 0,
    );
    return this.store
      .eventsOfKinds(taskId, ['chat_queued'], after)
      .map((e) => (e.data as ChatQueued).text);
  }

  /** Drops the task's pending chat messages unsent. Throws when there are none. */
  cancelChat(id: number): Task {
    const task = this.requireTask(id);
    if (this.pendingChat(id).length === 0) throw new Error(`task ${id} has no pending message`);
    this.clearPendingChat(id, { reason: 'cancelled' });
    return task;
  }

  private clearPendingChat(taskId: number, cleared: ChatQueueCleared): void {
    this.store.appendEvent(taskId, null, 'chat_queue_cleared', cleared);
    this.emit({ type: 'task', taskId, status: this.requireTask(taskId).status });
  }

  /**
   * Sends the pending messages of an idle task as one turn. A task that has stopped drops
   * them when they cannot be sent, since nothing would change that; a queued one keeps them
   * for after its next step, which may start a conversation they fit into. A `base` task
   * whose folder another task holds keeps them until a later tick finds the folder free.
   * Returns true when a reply started.
   */
  private deliverPendingChat(task: Task): boolean {
    const pending = this.pendingChat(task.id);
    if (pending.length === 0) return false;
    if (task.workspace === 'base' && this.folderBusy(task)) return false;
    const target = this.chatTarget(task);
    if (typeof target === 'string') {
      if (CHATTABLE.includes(task.status)) {
        this.clearPendingChat(task.id, { reason: 'undeliverable', detail: target });
        this.notice(task.id, `pending message not sent: ${target}`);
      }
      return false;
    }
    this.startChat(task, target, pending.join('\n\n'));
    return true;
  }

  /**
   * The conversation a chat continues, or why there is none to continue. Once the user has
   * switched the implementer to another agent, that agent starts a new one instead, as its
   * next workflow session would.
   */
  private chatTarget(task: Task): ChatTarget | string {
    const session = this.workflow.implementerConversations(task).findLast(
      (s) =>
        s.agentSessionId !== null &&
        // Codex's exec fallback reports its thread id but no context size; zero does not mean
        // no conversation.
        (s.contextTokens > 0 || this.config.agents[s.agentId]?.provider === 'codex'),
    );
    if (!session) return `task ${task.id} has no conversation to continue yet`;
    if (session.agentId !== task.agents.implementer) {
      return { kind: 'new', agentId: task.agents.implementer };
    }
    const window = session.contextWindow ?? this.workflow.contextWindow(session.agentId);
    const thresholds = resolveThresholds(task.contextPolicy);
    const adapter = this.adapterFor(session.agentId);
    const canCompact =
      adapter.capabilities.midTurnInput ||
      (adapter.capabilities.compaction === true && !!adapter.createConnection);
    // Match the runner: compactable conversations can continue beyond the wrap-up budget.
    const limit =
      canCompact && thresholds.compactPct !== null
        ? Math.max(thresholds.hardPct, 90)
        : thresholds.hardPct;
    if (contextPct(session.contextTokens, window) >= limit) {
      // hb open refuses a `base` task, so it is not suggested for one.
      const hint = task.workspace === 'base' ? '' : `; continue it with hb open ${task.id}`;
      return `the conversation of task ${task.id} is full${hint}`;
    }
    return { kind: 'resume', session };
  }

  private startChat(task: Task, target: ChatTarget, text: string): Task {
    const session =
      target.kind === 'resume' ? target.session : this.startChatSession(task, target.agentId);
    const chat: ChatMessage = { text, returnTo: task.status };
    this.store.appendEvent(task.id, session.id, 'chat_message', chat);
    const controller = new AbortController();
    // Registered before returning, so the scheduler and other calls see the task as busy.
    this.running.set(task.id, controller);
    this.setActivity(task.id, { phase: 'chatting', agentId: session.agentId });
    const running = this.setStatus(task.id, 'running');
    void this.runChat(task, session, target.kind === 'new', text, controller);
    return running;
  }

  /** Records the new implementer conversation a chat opens with the task's current agent. */
  private startChatSession(task: Task, agentId: string): Session {
    const id = randomUUID();
    // CLIs that assign their own ids report them in `init`; see runOne.
    const own = this.adapterFor(agentId).capabilities.sessionIds === 'harness' ? id : null;
    this.store.startSession(id, task.id, 'implementer', agentId, own);
    return this.store.listSessions(task.id).find((s) => s.id === id)!;
  }

  private async runChat(
    task: Task,
    session: Session,
    isNew: boolean,
    text: string,
    controller: AbortController,
  ): Promise<void> {
    let reason: ChatEnd['reason'] = 'error';
    try {
      // Merging removes the scratch worktree; recreate it from the current base for follow-up chat.
      const ready = await this.ensureWorktree(task);
      const plan: SessionPlan = {
        role: 'implementer',
        agentId: session.agentId,
        access: 'edit',
        resume: isNew ? null : session,
        prompt: isNew ? this.workflow.chatTakeoverPrompt(ready, text) : text,
      };
      const adapter = this.adapterFor(session.agentId);
      await adapter.ensureReady?.();
      const outcome = await this.runOne(ready, session.id, plan, adapter, controller.signal, true)
        // Before the task returns to its status and may let go of the folder.
        .finally(async () => {
          await this.endOnBase(ready);
          await this.workflow.refreshAfterChat(ready);
        });
      reason = outcome.reason;
    } catch (err) {
      this.notice(task.id, `chat failed: ${(err as Error).message}`);
    } finally {
      this.dropPermissions(task.id);
      this.running.delete(task.id);
      this.pms.delete(task.id);
      this.activities.delete(task.id);
      const chat = this.unansweredChat(task.id);
      if (this.requireTask(task.id).status === 'paused_safety') reason = 'safety_pause';
      // A resumed conversation keeps how its own session ended; a new one ends with the chat.
      if (isNew) this.store.endSession(session.id, reason);
      if (chat) this.endChat(task.id, session.id, chat.message.returnTo, reason);
      if (this.timer) this.tick();
    }
  }

  /** The latest chat message when its reply has not ended yet. */
  private unansweredChat(
    taskId: number,
  ): { sessionId: string | null; message: ChatMessage } | null {
    const message = this.store.lastEvent(taskId, 'chat_message');
    const end = this.store.lastEvent(taskId, 'chat_end');
    if (!message || (end && end.id > message.id)) return null;
    return { sessionId: message.sessionId, message: message.data as ChatMessage };
  }

  private endChat(
    taskId: number,
    sessionId: string | null,
    returnTo: TaskStatus,
    reason: ChatEnd['reason'],
  ): void {
    this.store.appendEvent(taskId, sessionId, 'chat_end', { reason } satisfies ChatEnd);
    if (!this.store.getTask(taskId)) return;
    if (reason === 'safety_pause') {
      this.setStatus(taskId, 'paused_safety', { resumeAt: null });
      return;
    }
    this.setStatus(taskId, returnTo);
    // A spec change asked for during the chat would otherwise wait in review forever.
    this.workflow.reviseAfterStep(taskId);
  }

  /**
   * Merges a reviewed task's branch into its base branch with a merge commit named after the
   * task's commits (see {@link mergeMessage}), then marks the task done, removes its worktree and deletes the merged
   * branch. The merge is made without a worktree; the user's own checkout only changes when
   * it has the base branch checked out, and is then fast-forwarded, which git refuses when
   * local changes would be overwritten.
   * When the base has conflicting changes, nothing on the base changes: the base is merged
   * into the task's worktree instead, its agent is queued to resolve the conflicts and
   * commit, and the task comes back for review (and another merge) afterwards.
   * Throws when the shared operation eligibility rejects it, it has uncommitted changes or nothing to merge, its
   * base is not a local branch, git refuses, or a `base` task works on that base in the
   * repository folder (the merge would move its files underneath its agent). A `base` task
   * has nothing to merge: its commits are on the base already, and {@link completeTask}
   * finishes it.
   */
  async mergeTask(id: number): Promise<MergeResult> {
    const task = this.requireTask(id);
    const operation = this.taskOperations(id).merge;
    if (!operation.enabled) throw new Error(operation.reason ?? 'Merge is unavailable');
    const { repoPath: repo, baseRef: base, branch, worktreePath: dir } = task;
    if (!branch || !dir) throw new Error(`task ${id} has no branch to merge`);
    // Registered before the first await, so no `base` task can start while git works.
    this.merging.set(id, { repo, base });
    try {
      return await this.mergeInto(task, repo, base, branch, dir);
    } finally {
      this.merging.delete(id);
    }
  }

  private async mergeInto(
    task: Task,
    repo: string,
    base: string,
    branch: string,
    dir: string,
  ): Promise<MergeResult> {
    const id = task.id;
    if ((await porcelainStatus(dir)) !== '') {
      throw new Error(
        `task ${id} has uncommitted changes in its worktree; commit or discard them first`,
      );
    }
    if (!(await isLocalBranch(repo, base))) {
      throw new Error(`the base ${base} is not a local branch, so there is nothing to merge into`);
    }
    if (await isMergedInto(repo, branch, base)) {
      throw new Error(`${base} already has every commit of ${branch}`);
    }
    const merged = await mergeTree(repo, base, branch);
    if ('conflicts' in merged) return this.resolveConflicts(task, dir, merged.conflicts);

    const [from, head] = await Promise.all([
      resolveCommit(repo, base),
      resolveCommit(repo, branch),
    ]);
    // Named after the task's own commits, since the title is free text in any language; the
    // branch is in the `merged` event.
    const commits = await commitRange(repo, { from, to: head });
    const message = mergeMessage(
      id,
      commits.map((c) => c.subject),
    );
    const commit = await commitTree(repo, merged.tree, [from, head], message);
    await advanceBranch(repo, base, from, commit);
    const record: MergeRecord = { base, branch, commit };
    this.store.appendEvent(id, null, 'merged', record);
    this.notice(id, `merged ${branch} into ${base} (${commit.slice(0, 8)})`);
    // The branch is in the base now; only the scratch copy and the branch name go.
    await this.discardWorktree(repo, dir);
    await deleteMergedBranch(repo, branch, base);
    this.store.updateTask(id, { worktreePath: null });
    this.setStatus(id, 'done');
    this.scheduleScratchCleanup(id);
    return { status: 'merged', ...record };
  }

  private async resolveConflicts(task: Task, dir: string, files: string[]): Promise<MergeResult> {
    const conflict: MergeConflict = { base: task.baseRef, files };
    // Started here, not by the agent, so a task without `git merge` in its rules can resolve;
    // awaited before queueing, so the agent finds the conflict markers.
    await startMerge(dir, task.baseRef);
    this.store.appendEvent(task.id, null, 'merge_conflict', conflict);
    if (task.workflow === 'pm')
      this.store.appendEvent(task.id, null, 'pm_merge_conflict', {
        message: `The user requested merging into ${task.baseRef}. Resolve conflicts in ${files.join(', ')} using a worker, verify and review the result again.`,
      });
    this.notice(
      task.id,
      `merging ${task.baseRef} conflicts in ${files.length} files; agent resolves`,
    );
    this.setStatus(task.id, 'queued');
    this.tick();
    return { status: 'conflicts', ...conflict };
  }

  /** Latest merge of the task's branch into its base, if it was merged. */
  lastMerge(taskId: number): MergeRecord | null {
    return (this.store.lastEvent(taskId, 'merged')?.data as MergeRecord | undefined) ?? null;
  }

  /** A historical report remains visible, but only its exact commit is accepted. */
  pmAcceptanceCurrent(id: number): boolean {
    const task = this.requireTask(id);
    const report = this.store.lastEvent(id, 'pm_acceptance')?.data as { head: string } | undefined;
    if (!report || !task.worktreePath) return false;
    const head = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: task.worktreePath,
      encoding: 'utf8',
      timeout: 1000,
    });
    return head.status === 0 && head.stdout.trim() === report.head;
  }

  /** Keeps user operations independent from PM conversation state; execution rechecks git. */
  taskOperations(id: number): TaskOperations {
    const task = this.requireTask(id);
    const pm = task.workflow === 'pm';
    const approved = this.store.lastEvent(id, 'criteria_approved');
    const proposed = this.store.lastEvent(id, 'criteria');
    const specPending = pm && (!approved || approved.id < (proposed?.id ?? 0));
    const busy =
      this.running.has(id) ||
      this.merging.has(id) ||
      this.cleaning.has(id) ||
      this.deleting.has(id) ||
      ['running', 'queued', 'pending', 'awaiting_permission', 'waiting_quota'].includes(
        task.status,
      );
    const common = specPending
      ? 'Specification must be approved first'
      : busy
        ? `task ${id} is running or queued; wait for it to stop`
        : null;
    const holder = this.folderHolder(task.repoPath, id);
    const mergeReason =
      (!pm && task.status !== 'review' ? `task ${id} is ${task.status}, not review` : null) ??
      common ??
      (task.workspace === 'base'
        ? `task ${id} works directly on ${task.baseRef}, so there is nothing to merge; mark it done`
        : !task.branch || !task.worktreePath
          ? `task ${id} has no branch to merge`
          : !existsSync(task.worktreePath)
            ? `task ${id} worktree is missing`
            : holder?.baseRef === task.baseRef
              ? `task ${holder.id} works directly on ${task.baseRef} in ${task.repoPath} (${holder.status}); finish or stop it before merging task ${id}`
              : null);
    const completeReason =
      common ??
      (!(COMPLETABLE.includes(task.status) || (pm && task.status === 'awaiting_approval'))
        ? `task ${id} is ${task.status}; only a task in review, failed or stopped can be marked done`
        : null);
    const repositoryReason =
      !pm || approved || this.store.lastEvent(id, 'pm_work')
        ? 'Project folder can only change before the first specification approval'
        : this.running.has(id) ||
            this.merging.has(id) ||
            this.cleaning.has(id) ||
            this.deleting.has(id) ||
            !['backlog', 'stopped', 'failed', 'awaiting_approval', 'paused_safety'].includes(
              task.status,
            )
          ? 'Stop the task before changing its project folder'
          : null;
    return {
      repository: {
        visible: pm,
        enabled: !repositoryReason,
        reason: repositoryReason,
      },
      merge: {
        visible:
          task.workspace !== 'base' &&
          !!task.branch &&
          !!task.worktreePath &&
          (pm || task.status === 'review'),
        enabled: !mergeReason,
        reason: mergeReason,
      },
      complete: {
        visible: task.status !== 'done' && (pm || COMPLETABLE.includes(task.status)),
        enabled: !completeReason,
        reason: completeReason,
      },
    };
  }

  private assertTaskOperationFree(id: number): void {
    const operation = this.cleaning.has(id)
      ? 'cache cleanup'
      : this.deleting.has(id)
        ? 'deletion'
        : this.merging.has(id)
          ? 'merge'
          : null;
    if (operation) throw new Error(`task ${id} ${operation} is in progress`);
  }

  /** Serializes disk work and holds the task reservation while queued and running. */
  async cleanupTask(
    id: number,
    execute = false,
  ): Promise<import('@harnessboard/shared').CacheCleanup> {
    this.assertTaskOperationFree(id);
    const task = this.requireTask(id);
    if (
      this.running.has(id) ||
      this.merging.has(id) ||
      ['running', 'queued', 'pending', 'waiting_quota', 'awaiting_permission'].includes(task.status)
    )
      throw new Error(`task ${id} is busy; stop it before cleaning caches`);
    this.cleaning.add(id);
    const work = this.cleanupQueue.then(() =>
      cleanTaskCaches(this.requireTask(id), this.config.dataDir, execute),
    );
    this.cleanupQueue = work.catch(() => undefined);
    try {
      return await work;
    } finally {
      this.cleaning.delete(id);
    }
  }

  /** Waits for currently scheduled disk cleanup before closing storage or reopening tasks. */
  async waitForCleanup(): Promise<void> {
    await this.cleanupQueue;
  }

  private scheduleCleanup(id: number): void {
    void this.cleanupTask(id, true)
      .then((result) => {
        const errors = result.entries.filter((e) => e.status === 'failed');
        this.notice(
          id,
          `Cache cleanup: ${result.removedBytes} bytes removed` +
            (errors.length ? `; ${errors.map((e) => `${e.path}: ${e.reason}`).join('; ')}` : ''),
        );
      })
      .catch((error: Error) => this.notice(id, `Cache cleanup failed: ${error.message}`));
  }

  /** Closes a task after user verification, including an idle PM awaiting confirmation. */
  completeTask(id: number): Task {
    const operation = this.taskOperations(id).complete;
    if (!operation.enabled) throw new Error(operation.reason ?? 'Closing is unavailable');
    const task = this.setStatus(id, 'done');
    this.scheduleCleanup(id);
    this.scheduleScratchCleanup(id);
    return task;
  }

  /**
   * Removes what only a task's agents used while it ran: PM worker worktrees, reviewer
   * scratch folders and the secretary's folder. Runs when a task becomes done, not for tasks
   * that were already done, so folders from before this existed stay until deleted by hand.
   * Branches stay, so worker commits remain reachable.
   */
  private scheduleScratchCleanup(id: number): void {
    const task = this.requireTask(id);
    // Queued with cache cleanup, so shutdown waits for it before storage closes.
    this.cleanupQueue = this.cleanupQueue
      .then(() => this.discardTaskScratch(task))
      .catch((error: Error) => this.notice(id, `Workspace cleanup failed: ${error.message}`));
  }

  private async discardTaskScratch(task: Task): Promise<void> {
    const workers = path.join(this.config.dataDir, 'workers', String(task.id));
    const entries = existsSync(workers) ? await readdir(workers) : [];
    for (const entry of entries) {
      const dir = path.join(workers, entry);
      // A worktree is removed through git so the repository forgets it too.
      if (existsSync(path.join(dir, '.git'))) await this.discardWorktree(task.repoPath, dir);
    }
    for (const dir of [
      workers,
      ...['review-scratch', 'pm-secretary'].map((name) =>
        path.join(this.config.dataDir, name, String(task.id)),
      ),
    ])
      await rm(dir, { recursive: true, force: true });
  }

  /**
   * Everything the task changed. A `base` task's earlier stretches come first, one patch
   * each; untracked files are only shown while it holds the folder, since after that they
   * may be anyone's.
   */
  async diff(id: number): Promise<WorktreeDiff> {
    const task = this.requireTask(id);
    if (!task.worktreePath) return { diff: '', untracked: [] };
    if (task.workspace === 'worktree') return worktreeDiff(task.worktreePath, diffBase(task));
    const { closed, liveFrom } = this.baseHistory(task);
    const patches = await Promise.all(closed.map((span) => rangeDiff(task.repoPath, span)));
    const live = liveFrom
      ? await worktreeDiff(task.repoPath, liveFrom)
      : { diff: '', untracked: [] };
    return { diff: [...patches, live.diff].join(''), untracked: live.untracked };
  }

  /**
   * A `base` task's stretches of work in the repository folder. While it holds the folder its
   * current stretch runs up to the working tree (`liveFrom`); once it lets go, the stretch
   * ends where its last session left HEAD, so later work in the folder is not counted as its.
   */
  private baseHistory(task: Task): { closed: CommitSpan[]; liveFrom: string | null } {
    const holds = this.running.has(task.id) || HOLDS_FOLDER.includes(task.status);
    if (holds || task.endCommit === null) {
      return { closed: task.priorSpans, liveFrom: task.startCommit };
    }
    const last = { from: task.startCommit!, to: task.endCommit };
    return { closed: [...task.priorSpans, last], liveFrom: null };
  }

  /** The task's notes file: what each role reported, kept even after the worktree is gone. */
  notes(id: number): TaskNotes {
    return { markdown: this.workflow.renderedNotes(this.requireTask(id)) };
  }

  /**
   * Commits on the task's branch since its base, or a `base` task's commits since it
   * started, newest first; none before it has a worktree.
   */
  async commits(id: number): Promise<CommitInfo[]> {
    const task = this.requireTask(id);
    if (!task.worktreePath) return [];
    if (task.workspace === 'worktree') return commitLog(task.worktreePath, diffBase(task));
    const { closed, liveFrom } = this.baseHistory(task);
    const logs = await Promise.all([
      ...closed.map((span) => commitRange(task.repoPath, span)),
      ...(liveFrom ? [commitLog(task.repoPath, liveFrom)] : []),
    ]);
    return logs.reverse().flat();
  }

  /**
   * One commit of the task's branch as `git show` prints it. Only commits from
   * {@link commits} are accepted, so the caller cannot read other refs or pass git options.
   */
  async commitDiff(id: number, hash: string): Promise<string> {
    const task = this.requireTask(id);
    const known = (await this.commits(id)).some((c) => c.hash === hash);
    if (!known) throw new Error(`commit ${hash} is not on task ${id}'s branch`);
    return commitDiff(task.worktreePath!, hash);
  }

  status(): HarnessStatus {
    return {
      running: [...this.running.keys()],
      quotas: Object.fromEntries(this.quotas),
      localAi: this.localAi.status(),
      quotaPaused: AGENT_PROVIDERS.filter((p) => this.quotaBlocked(p, Date.now())),
      maxConcurrent: this.config.maxConcurrent,
      configFile: this.settingsFile,
    };
  }

  /** Resolves once none of `ids` is running any more. */
  async waitForIdle(ids: number[] = [...this.running.keys()]): Promise<void> {
    while (ids.some((id) => this.running.has(id))) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /** Starts queued tasks up to the concurrency limit and wakes quota-paused ones. */
  tick(now = Date.now()): void {
    if (now - this.quotaReadAt >= QUOTA_READ_MS) void this.readQuotas(now);
    this.releaseHeld(now);
    for (const task of dueForRetry(this.store.listTasks(), now)) {
      this.setStatus(task.id, 'queued', { resumeAt: null });
    }
    for (const task of this.store.listTasks()) {
      if (
        task.workflow === 'pm' &&
        task.status === 'waiting_quota' &&
        !this.agentBlocked(task.pm!.agentId, now) &&
        !quotaHeld(pmWork(this.store, task.id), task.pm!, (agentId) =>
          this.agentBlocked(agentId, now),
        ).length
      )
        this.setStatus(task.id, 'queued', { resumeAt: null });
    }
    // A task with a fallback goes on as soon as either agent has quota, not at one's reset.
    for (const task of this.store.listTasks()) {
      if (
        task.status === 'waiting_quota' &&
        task.agents.implementerFallback &&
        !this.nextSessionBlocked(task, now)
      ) {
        this.setStatus(task.id, 'queued', { resumeAt: null });
      }
    }
    this.promotePending(now);
    // Like a message written to an idle task, these do not wait for a free slot.
    for (const task of this.store.listTasks()) {
      if (CHATTABLE.includes(task.status) && !this.running.has(task.id)) {
        this.deliverPendingChat(task);
      }
    }
    // A task waits only when the provider of its next session is short of quota.
    const ready = this.store
      .listTasks()
      .filter(
        (t) =>
          !this.cleaning.has(t.id) && (t.status !== 'queued' || !this.nextSessionBlocked(t, now)),
      );
    const next = startable(ready, this.running, this.config.maxConcurrent);
    // Pending messages take the task's turn; its workflow goes on once the reply ends.
    for (const task of next) {
      if (!this.deliverPendingChat(task)) void this.runTask(task);
    }
  }

  /**
   * Lets pending tasks, oldest first, take the slots queued and running tasks leave free.
   * One whose agent is out of quota, or whose repository folder another `base` task holds,
   * stays pending; the tasks behind it may still go.
   */
  private promotePending(now: number): void {
    const tasks = this.store.listTasks();
    const busy = tasks.filter((t) => t.status === 'queued' || this.running.has(t.id)).length;
    const free = Math.max(0, this.config.maxConcurrent - busy);
    const ready = tasks
      .filter(
        (t) =>
          t.status === 'pending' &&
          !this.nextSessionBlocked(t, now) &&
          (t.workspace !== 'base' || this.folderBusy(t) === null),
      )
      .sort(comparePending);
    // A promoted `base` task holds its folder at once, so only one per folder goes in a pass.
    const folders = new Set<string>();
    for (const task of promotable(ready, free)) {
      if (task.workspace === 'base') {
        if (folders.has(task.repoPath)) continue;
        folders.add(task.repoPath);
      }
      this.notice(task.id, 'picked from pending');
      this.setStatus(task.id, 'queued', { resumeAt: null, deferred: false });
    }
  }

  private nextSessionBlocked(task: Task, now: number): boolean {
    if (task.workflow === 'pm')
      return (
        !!this.store.lastEvent(task.id, 'criteria_approved') &&
        this.agentBlocked(task.pm!.agentId, now)
      );
    if (this.workflow.isPlanningSession(task)) return false;
    return this.agentBlocked(this.workflow.nextAgentId(task), now);
  }

  /** The agent profile's platform is out of quota; never for an unknown profile. */
  private agentBlocked(agentId: string, now: number): boolean {
    const profile = this.config.agents[agentId];
    return profile !== undefined && this.quotaBlocked(profile.provider, now);
  }

  private quotaBlocked(provider: AgentProvider, now: number): boolean {
    const quota = this.quotas.get(provider) ?? null;
    return quotaBlocks(quota, now, quotaPauseLevel(this.config, provider));
  }

  /**
   * Stops the platform's running sessions once its latest usage reaches the pause level.
   * Past the limit itself the CLI ends them with the platform's own error and reset time.
   */
  private pauseOverQuota(provider: AgentProvider, now: number): void {
    const quota = this.quotas.get(provider) ?? null;
    if (isQuotaLimited(quota) || !this.quotaBlocked(provider, now)) return;
    for (const session of this.quotaStops.values()) {
      if (session.provider === provider) session.stop();
    }
  }

  /**
   * Reads usage from the records of CLIs that keep it there instead of reporting it while
   * they run (Codex), so it shows and pauses sessions like Claude Code's. Usage the user ran
   * up outside Harnessboard counts too.
   */
  private async readQuotas(now: number): Promise<void> {
    this.quotaReadAt = now;
    for (const provider of AGENT_PROVIDERS) {
      const agentId = this.profilesOf(provider)[0];
      const adapter = agentId ? this.adapterFor(agentId) : null;
      if (adapter) await this.readQuota(provider, adapter);
    }
  }

  /** The provider's usage from its records, also shown on the board; `null` when unknown. */
  private async readQuota(
    provider: AgentProvider,
    adapter: AgentAdapter,
  ): Promise<QuotaInfo | null> {
    if (!adapter.readQuota) return null;
    try {
      const quota = await adapter.readQuota();
      if (!quota) return null;
      this.quotas.set(provider, quota);
      this.emit({ type: 'quota', provider, quota });
      this.pauseOverQuota(provider, Math.max(Date.now(), this.quotaReadAt));
      return quota;
    } catch {
      return null; // its records could not be read this time; the last reading stays
    }
  }

  /**
   * Records a refusal whose usage figures do not show it, so the platform counts as out of
   * quota (and a fallback implementer takes over) until the reading's reset, or the retry
   * interval when it has none still ahead. A reading taken before the refusal (Codex writes
   * one per model call) still says requests are allowed, and a PM task would otherwise be
   * started again at once, only to be refused again.
   */
  private refusedQuota(provider: AgentProvider, reading: QuotaInfo | null): QuotaInfo {
    const now = Date.now();
    const quota: QuotaInfo = {
      fiveHourUtilization: null,
      sevenDayUtilization: null,
      fiveHourResetsAt: null,
      sevenDayResetsAt: null,
      ...reading,
      status: 'rejected',
      resetsAt:
        reading?.resetsAt && reading.resetsAt > now
          ? reading.resetsAt
          : now + this.config.quotaRetryMinutes * 60_000,
    };
    this.quotas.set(provider, quota);
    this.emit({ type: 'quota', provider, quota });
    return quota;
  }

  /** Where the git output for a reviewer without `readOnlyGit` is written (`reviewEvidence`). */
  private evidenceDir(taskId: number): string {
    return path.join(this.config.dataDir, 'evidence', String(taskId));
  }

  private profilesOf(provider: AgentProvider): string[] {
    return Object.entries(this.config.agents)
      .filter(([, profile]) => profile.provider === provider)
      .map(([id]) => id);
  }

  private async runTask(task: Task): Promise<void> {
    const controller = new AbortController();
    this.running.set(task.id, controller);
    try {
      const ready = await this.ensureWorktree(task);
      try {
        if (ready.workflow === 'pm') {
          const pm = new PmWorkflow(
            {
              store: this.store,
              config: this.config,
              localAi: this.localAi,
              run: async (current, plan, sessionId, signal) => {
                const adapter = this.adapterFor(plan.agentId);
                await adapter.ensureReady?.();
                this.setActivity(task.id, {
                  phase: plan.role === 'pm' ? 'managing' : 'working',
                  agentId: plan.agentId,
                });
                this.store.appendEvent(task.id, sessionId, 'workflow_run', { role: plan.role });
                try {
                  const outcome = await this.runOne(current, sessionId, plan, adapter, signal);
                  if (outcome.reason === 'quota' && signal.aborted)
                    this.setStatus(task.id, 'waiting_quota');
                  return outcome;
                } finally {
                  this.dropSessionPermissions(task.id, sessionId);
                }
              },
              status: (id, status) => {
                this.setStatus(
                  id,
                  status === 'running' &&
                    this.permissionRequests(id).some((p) => p.forwardNote !== undefined)
                    ? 'awaiting_permission'
                    : status,
                );
              },
              blocked: (agentId) => this.agentBlocked(agentId, Date.now()),
              quota: (agentId) => this.quotas.get(this.config.agents[agentId]!.provider) ?? null,
              permissions: (id) => this.permissionRequests(id),
              forwardPermission: (id, requestId, sessionId, ts, message) =>
                this.forwardPermission(id, requestId, sessionId, ts, message),
              answer: (id, requestId, behavior, reason, actor = 'pm') =>
                this.answerPmPermission(id, requestId, behavior, reason, actor),
              notice: (id, message) => this.notice(id, message),
              updated: (id) =>
                this.emit({ type: 'task', taskId: id, status: this.requireTask(id).status }),
            },
            ready,
            controller.signal,
          );
          this.pms.set(task.id, pm);
          this.setStatus(task.id, 'running');
          await pm.run();
          return;
        }
        await this.workflow.reviseSpecFile(ready);
        let plan = this.workflow.plan(ready);
        await this.workflow.syncNotes(ready);
        const adapter = this.adapterFor(plan.agentId);
        // Before any session is recorded, so a sandbox that can not run fails the task cleanly.
        await adapter.ensureReady?.();
        if (plan.role === 'reviewer' && !adapter.capabilities.readOnlyGit) {
          // The files stay until the next review, so a resumed reviewer can still read them.
          const evidenceDir = this.evidenceDir(task.id);
          if (plan.review) {
            const evidence = await reviewEvidence(ready.worktreePath!, plan.review, evidenceDir);
            plan = { ...plan, prompt: `${plan.prompt}\n\n${evidence}` };
          }
          const notes = this.workflow.renderedNotes(ready);
          if (notes !== null) {
            const copy = copyNotes(evidenceDir, notes);
            plan = { ...plan, prompt: `${plan.prompt}\n\n${copy}` };
          }
          if (existsSync(evidenceDir)) plan = { ...plan, readableDirs: [evidenceDir] };
        }
        const sessionId = plan.resume?.id ?? randomUUID();
        if (!plan.resume) {
          // CLIs that assign their own ids report them in `init`; see runOne.
          const agentSessionId = adapter.capabilities.sessionIds === 'harness' ? sessionId : null;
          this.store.startSession(sessionId, task.id, plan.role, plan.agentId, agentSessionId);
        }
        const blocked = this.store.lastEvent(task.id, 'commit_check')?.data as
          { ok: boolean; role: string; since: string } | undefined;
        const progressHead = await headCommit(ready.worktreePath!);
        plan = {
          ...plan,
          progressHead,
          commitBase:
            blocked && !blocked.ok && blocked.role === plan.role ? blocked.since : progressHead,
        };
        this.workflow.started(task.id, sessionId, plan);
        this.setActivity(task.id, this.workflow.phaseOf(ready, plan));
        this.setStatus(task.id, 'running');
        const outcome = await this.runOne(ready, sessionId, plan, adapter, controller.signal);
        this.store.endSession(sessionId, outcome.reason);
        await this.workflow.finish(ready, plan, outcome, controller.signal);
      } finally {
        // Also when a step before the session failed after the harness committed (a revised
        // spec): those commits are the task's work. After the workflow's own commits, and
        // while `running` still holds the folder, so no other task's commits can come first.
        await this.endOnBase(ready);
      }
    } catch (err) {
      this.notice(task.id, `task failed: ${(err as Error).message}`);
      if (this.requireTask(task.id).status !== 'paused_safety') this.setStatus(task.id, 'failed');
    } finally {
      this.dropPermissions(task.id);
      this.running.delete(task.id);
      this.pms.delete(task.id);
      this.activities.delete(task.id);
      if (this.timer) this.tick();
    }
  }

  private async ensureWorktree(task: Task): Promise<Task> {
    // Checked before every session: the user may have switched branches since the last one.
    if (task.workflow === 'pm') await this.preparePmRepository(task);
    if (task.workspace === 'base') return this.startOnBase(task);
    if (task.worktreePath) return task;
    // Retain old discussion worktrees, including when the user switches back to a folder.
    const relocation = this.store.lastEvent(task.id, 'repository_changed');
    const suffix = relocation ? `-r${relocation.id}` : '';
    const branch =
      (task.branchSlug ? `hb/${task.id}-${task.branchSlug}` : branchName(task.id, task.title)) +
      suffix;
    const dir = worktreePath(this.config.dataDir, task.repoPath, task.id) + suffix;
    await addWorktree(task.repoPath, dir, branch, task.baseRef);
    return this.store.updateTask(task.id, { branch, worktreePath: dir });
  }

  /** Establishes Git bookkeeping only; PM workers own project files and ignore rules. */
  private async preparePmRepository(task: Task): Promise<void> {
    const folder = await inspectFolder(task.repoPath);
    if (!folder.exists) throw new Error(`folder not found: ${task.repoPath}`);
    if (folder.hasCommits) return;
    if (!folder.repoRoot) await git(task.repoPath, ['init', '-b', task.baseRef]);
    // Never stage user files (or a pre-existing index) into the bootstrap commit.
    const tree = (await git(task.repoPath, ['mktree'])).trim();
    const commit = (
      await git(task.repoPath, [
        '-c',
        'user.name=Harnessboard',
        '-c',
        'user.email=harnessboard@localhost',
        'commit-tree',
        tree,
        '-m',
        'chore: initialize repository',
      ])
    ).trim();
    await git(task.repoPath, ['update-ref', `refs/heads/${task.baseRef}`, commit, '']);
  }

  /**
   * A `base` task works in the repository folder itself, so its commits land on the base
   * branch, which must be checked out there. The commit it starts at is kept, since without
   * a branch of its own that is the only way to tell its work from what came before.
   * When HEAD moved after its last session (another task or the user committed while it let
   * go of the folder), that stretch is closed and a new one starts here, so those commits
   * never count as its work; a review or test waiting to run is rebuilt to leave them out
   * too. Uncommitted changes already in the folder count as its work.
   * Throws when the base is not checked out there.
   */
  private async startOnBase(task: Task): Promise<Task> {
    await this.assertOnBase(task);
    const head = await headCommit(task.repoPath);
    if (!task.startCommit) {
      return this.store.updateTask(task.id, {
        worktreePath: task.repoPath,
        startCommit: head,
        endCommit: head,
      });
    }
    // No end: a task from before end commits were kept; its history stays as it was.
    if (task.endCommit === null || task.endCommit === head) return task;
    const resumed = this.store.updateTask(task.id, {
      priorSpans: [...task.priorSpans, { from: task.startCommit, to: task.endCommit }],
      startCommit: head,
      endCommit: head,
    });
    await this.workflow.refreshPending(resumed);
    return resumed;
  }

  /**
   * Records where a `base` task's session left HEAD: once the task lets go of the folder,
   * its history ends there. Throws when git cannot read HEAD.
   */
  private async endOnBase(task: Task): Promise<void> {
    if (task.workspace !== 'base') return;
    this.store.updateTask(task.id, { endCommit: await headCommit(task.repoPath) });
  }

  /**
   * Throws unless the repository folder has the task's base branch checked out, so a `base`
   * task's agent never edits and commits on whatever branch the user switched to.
   */
  private async assertOnBase(task: Task): Promise<void> {
    const repo = task.repoPath;
    if (!(await isLocalBranch(repo, task.baseRef)) || (await currentRef(repo)) !== task.baseRef) {
      throw new Error(
        `task ${task.id} works directly on ${task.baseRef}, but ${repo} does not have that ` +
          `branch checked out; check it out there and start the task again`,
      );
    }
  }

  private async discardWorktree(repo: string, dir: string): Promise<void> {
    if (!existsSync(repo)) {
      // Without its repository git cannot remove the worktree; the folder is ours to delete.
      await rm(dir, { recursive: true, force: true });
    } else if (existsSync(dir)) {
      await removeWorktree(repo, dir);
    } else {
      await pruneWorktrees(repo);
    }
  }

  private async runOne(
    task: Task,
    sessionId: string,
    plan: SessionPlan,
    adapter: AgentAdapter,
    signal: AbortSignal,
    chat = false,
  ): Promise<SessionOutcome> {
    // A read-only session has nothing to commit or hand off, and a chat is the user's own
    // turn: neither wraps up.
    const wrapUp = !chat && plan.access === 'edit';
    // A resumed conversation keeps its own window: the agent's last known one may belong
    // to another model (e.g. a reviewer with a larger window).
    const window = plan.resume?.contextWindow ?? this.workflow.contextWindow(plan.agentId);
    const provider = this.config.agents[plan.agentId]!.provider;
    // A resumed turn may report no usage (e.g. `/compact`), so start from what is known.
    let tokens = plan.resume?.contextTokens ?? 0;
    const started = Date.now();
    const secretaryQuota = new AbortController();
    const previous = this.store
      .eventsOfKinds(task.id, ['usage', 'usage_checkpoint'])
      .findLast(
        (event) => event.sessionId === sessionId && (event.data as UsageRecord).usage != null,
      )?.data as Pick<UsageRecord, 'usage'> | undefined;
    const counter = new RunTokenCounter(
      provider === 'gemini' ? 0 : usageTokens(previous?.usage ?? null),
    );
    let safetyPause = false;
    let quotaPause = false;
    let replied = false; // the agent gave its reply; usage reported after it stops the next one
    // The sessions the pause level keeps from starting also stop when it is reached mid-run.
    if (!chat && !this.workflow.isPlanningSession(task)) {
      this.quotaStops.set(sessionId, {
        provider,
        stop: () => {
          if (quotaPause || safetyPause || replied) return;
          quotaPause = true;
          const used = Math.round((this.quotas.get(provider)?.fiveHourUtilization ?? 0) * 100);
          const level = Math.round(quotaPauseLevel(this.config, provider) * 100);
          this.notice(task.id, `Paused for quota: ${provider} at ${used}% (pause level ${level}%)`);
          if (plan.role === 'secretary') secretaryQuota.abort();
          else this.running.get(task.id)?.abort();
        },
      });
      // Quota may have changed while this session was being prepared, before registration.
      this.pauseOverQuota(provider, Math.max(Date.now(), this.quotaReadAt));
    }
    let latestUsage = previous?.usage ?? null;
    const monitor = (event: AgentEvent) => {
      if (safetyPause) return;
      const usage = event.kind === 'usage_update' || event.kind === 'result' ? event.usage : null;
      if (!usage) return;
      const delta =
        event.kind === 'usage_update' && event.callId
          ? counter.call(event.callId, usageTokens(usage))
          : counter.snapshot(usageTokens(usage));
      const evidence = this.tokenWatch.check(task.id, delta, this.config.tokenSpike, provider);
      if (!evidence) return;
      safetyPause = true;
      this.store.appendEvent(task.id, sessionId, 'usage_checkpoint', { usage: latestUsage });
      this.store.appendEvent(task.id, sessionId, 'safety_pause', evidence);
      this.notice(
        task.id,
        `Token spike: ${evidence.observedTokens} tokens in ${evidence.windowSeconds}s (limit ${evidence.maxTokens}); resume manually.`,
      );
      // Persist the pause before killing the process, so a crash cannot requeue this task.
      this.setStatus(task.id, 'paused_safety', { resumeAt: null });
      this.running.get(task.id)?.abort();
      this.dropPermissions(task.id);
    };
    // The implementer's model and effort are its platform's; a fallback runs with its own.
    const agents =
      plan.role === 'implementer' && plan.agentId !== task.agents.implementer
        ? {
            ...task.agents,
            implementerModel: task.agents.implementerFallbackModel ?? null,
            implementerEffort: task.agents.implementerFallbackEffort ?? null,
          }
        : task.agents;
    const reviewScratchDir =
      provider === 'codex' && plan.access === 'readOnly' && plan.role !== 'secretary'
        ? path.join(this.config.dataDir, 'review-scratch', String(task.id), sessionId)
        : null;
    if (reviewScratchDir) await mkdir(reviewScratchDir, { recursive: true });
    const outcome = await runSession({
      adapter,
      initialUsage: provider === 'gemini' ? null : (previous?.usage ?? null),
      onUsage: (usage) => {
        latestUsage = this.pricing.usage(usage, provider, (message) => {
          if (this.store.getTask(task.id)) this.notice(task.id, message, sessionId);
        });
      },
      spec: {
        cwd: reviewScratchDir ?? (plan as PmSessionPlan).cwd ?? task.worktreePath!,
        ...(reviewScratchDir
          ? {
              reviewScratchDir,
              reviewSourceDir: (plan as PmSessionPlan).cwd ?? task.worktreePath!,
            }
          : {}),
        ...(task.workflow === 'pm' ? { managedWorker: true } : {}),
        sessionId: plan.resume
          ? plan.resume.agentSessionId
          : adapter.capabilities.sessionIds === 'harness'
            ? sessionId
            : null,
        resume: plan.resume !== null,
        prompt: plan.prompt,
        model:
          task.workflow === 'pm'
            ? ((plan as PmSessionPlan).pmModel ?? this.config.agents[plan.agentId]!.model)
            : (roleModel(agents, plan.role) ?? this.config.agents[plan.agentId]!.model),
        effort:
          task.workflow === 'pm'
            ? ((plan as PmSessionPlan).pmEffort ?? this.config.agents[plan.agentId]!.effort ?? null)
            : sessionEffort(agents, plan.role, this.config.agents[plan.agentId]!),
        ...((plan as PmSessionPlan).mcpServers
          ? { mcpServers: (plan as PmSessionPlan).mcpServers! }
          : {}),
        access: plan.access,
        ...((plan as PmSessionPlan).toolsOnly ? { toolsOnly: true } : {}),
        // A read-only session may run the task's own check, but nothing that edits.
        allowedTools: [
          ...((plan as PmSessionPlan).mcpServers ? ['mcp__harnessboard__*'] : []),
          ...(plan.access === 'readOnly'
            ? plan.role === 'pm' || plan.role === 'secretary'
              ? ['mcp__harnessboard__*']
              : task.verifyCommand && plan.role !== 'reviewer'
                ? [`Bash(${task.verifyCommand})`]
                : []
            : [...new Set([...task.permission.allowedTools, ...this.config.allowedTools])]),
        ],
        skipPermissions: task.permission.skipPermissions,
        // Read-only sessions must not change anything, so they are never offered more tools.
        askPermission: plan.access === 'edit' && adapter.capabilities.permissionPrompts,
        readableDirs: plan.readableDirs ?? [],
      },
      thresholds:
        plan.role === 'pm'
          ? pmThresholds(task.contextPolicy)
          : resolveThresholds(task.contextPolicy),
      wrapUp,
      // Every role: compacted only once its turn has ended, never in the middle of work.
      compact: plan.role !== 'secretary' && !(plan as PmSessionPlan).noCompact,
      contextWindow: window,
      signal: plan.role === 'secretary' ? AbortSignal.any([signal, secretaryQuota.signal]) : signal,
      onEvent: (event) => {
        if (event.kind === 'init' && event.sessionId) {
          this.store.setAgentSessionId(sessionId, event.sessionId);
        }
        if (event.kind === 'context' || event.kind === 'compact') {
          tokens = event.kind === 'context' ? event.tokens : event.postTokens;
          this.store.updateSessionContext(sessionId, tokens, null);
        }
        // Only a window the agent reported is stored; the fallback is a guess.
        if (event.kind === 'result' && event.contextWindow) {
          this.store.updateSessionContext(sessionId, tokens, event.contextWindow);
        }
        if (event.kind === 'result' && !event.isError) replied = true;
        (plan as PmSessionPlan).onEvent?.(event);
        this.recordAgentEvent(task.id, sessionId, provider, event);
        monitor(event);
      },
      onPermissionRequest: async (event) => {
        // The watchdog's clocks stand still while the agent waits for an answer.
        (plan as PmSessionPlan).onPermission?.(true);
        try {
          return await this.askPermission(
            task.id,
            sessionId,
            provider,
            event,
            (plan as PmSessionPlan).cwd ?? task.worktreePath!,
          );
        } finally {
          (plan as PmSessionPlan).onPermission?.(false);
        }
      },
      onNotice: (message) => this.notice(task.id, message, sessionId),
      onCompacted: () => this.store.appendEvent(task.id, sessionId, 'compacted', {}),
      onStderr: (line) => this.store.appendEvent(task.id, sessionId, 'stderr', { line }),
    });
    this.quotaStops.delete(sessionId);
    if (outcome.usage)
      outcome.usage = this.pricing.usage(outcome.usage, provider, (message) => {
        if (this.store.getTask(task.id)) this.notice(task.id, message, sessionId);
      });
    const record: UsageRecord = {
      role: plan.role,
      agentId: plan.agentId,
      durationMs: Date.now() - started,
      usage: outcome.usage,
      cumulative: provider !== 'gemini',
    };
    this.store.appendEvent(task.id, sessionId, 'usage', record);
    if (safetyPause) return { ...outcome, reason: 'safety_pause' };
    if (quotaPause && outcome.reason === 'stopped') {
      return { ...outcome, reason: 'quota', quota: this.quotas.get(provider) ?? null };
    }
    // Codex reports no usage while it runs, so its records say when the limit resets.
    if (outcome.reason === 'quota' && !outcome.quota) {
      const reading = await this.readQuota(provider, adapter);
      const quota =
        reading && this.quotaBlocked(provider, Date.now())
          ? reading
          : this.refusedQuota(provider, reading);
      return { ...outcome, quota };
    }
    return outcome;
  }

  /**
   * Allows a tool use the task's or the global rules already cover (they may have been
   * added after the CLI started), or that an auto-approving task (the default) may use because
   * it is not dangerous; otherwise records it and waits for the user.
   */
  private askPermission(
    taskId: number,
    sessionId: string,
    provider: AgentProvider,
    event: PermissionRequestEvent,
    cwd: string,
  ): Promise<PermissionReply> {
    const { requestId, toolName, summary, suggestedRules } = event;
    const task = this.requireTask(taskId);
    const auto = task.permission.autoApprove === true;
    const risk =
      auto || task.workflow === 'pm'
        ? typeof event.input.approvalRisk === 'string'
          ? event.input.approvalRisk
          : riskOf(toolName, event.input, task.worktreePath!)
        : null;
    const request: PermissionRequest = {
      requestId: task.workflow === 'pm' ? sessionId + ':' + requestId : requestId,
      sessionId,
      toolName,
      summary,
      input: structuredClone(event.input),
      cwd: typeof event.input.cwd === 'string' ? event.input.cwd : cwd,
      // A dangerous command is answered once; it must not become a standing rule.
      suggestedRules: risk === null ? suggestedRules : [],
      risk,
      ts: Date.now(),
    };
    const exactRule = matchingApproval(request, task.permission.approvalRules ?? []);
    const allowed = [...task.permission.allowedTools, ...this.config.allowedTools];
    const command = shellCommand(provider, toolName, event.input);
    const covered =
      provider === 'codex' && event.input.rpcMethod === 'item/commandExecution/requestApproval'
        ? typeof event.input.approvalRisk !== 'string' &&
          matchingCodexRules(command ?? '', allowed).length > 0
        : (suggestedRules.length > 0 && suggestedRules.every((rule) => allowed.includes(rule))) ||
          (command !== null && matchingCodexRules(command, allowed.map(prefixRule)).length > 0);
    // PM workers ask about every command; routine reads, builds and tests need no decision.
    const routine =
      task.workflow === 'pm' && risk === null && command !== null
        ? routineCommand(command, request.cwd ?? cwd, this.taskRoots(task))
        : null;
    if (exactRule || covered || routine || (auto && risk === null && task.workflow !== 'pm')) {
      this.recordDecision(taskId, request, {
        behavior: 'allow',
        rules: [],
        message: null,
        auto: true,
        ...(exactRule ? { sourceRuleId: exactRule.id } : {}),
        ...(routine && !exactRule && !covered ? { routine } : {}),
      });
      return Promise.resolve({ behavior: 'allow' });
    }
    return new Promise((resolve) => {
      let waiting = this.permissions.get(taskId);
      if (!waiting) this.permissions.set(taskId, (waiting = new Map()));
      waiting.set(request.requestId, { request, provider, resolve });
      this.store.appendEvent(taskId, sessionId, 'permission_request', request);
      if (task.workflow !== 'pm') this.setStatus(taskId, 'awaiting_permission');
      this.pms.get(taskId)?.notify('routine');
    });
  }

  /** The directories a task's agents work in: its worktree and its PM workers' worktrees. */
  private taskRoots(task: Task): string[] {
    const workers = path.join(this.config.dataDir, 'workers', String(task.id));
    return task.worktreePath ? [task.worktreePath, workers] : [workers];
  }

  /** Marks a pending PM request as user-owned; exact session and time prevent stale approval. */
  private forwardPermission(
    id: number,
    requestId: string,
    sessionId: string,
    ts: number,
    message: string,
  ): void {
    const pending = this.permissions.get(id)?.get(requestId);
    if (
      this.requireTask(id).workflow !== 'pm' ||
      !pending ||
      pending.request.sessionId !== sessionId ||
      pending.request.ts !== ts
    )
      throw new Error('Permission request is expired or not pending');
    if (pending.request.forwardNote !== undefined)
      throw new Error('Permission request is already awaiting the user');
    if (!message.trim()) throw new Error('A PM reason, impact and recommendation are required');
    this.store.appendEvent(id, sessionId, 'pm_permission_forwarded', {
      requestId,
      sessionId,
      ts,
      message,
    });
    pending.request = { ...pending.request, forwardNote: message.trim() };
    this.setStatus(id, 'awaiting_permission');
  }

  private permissionUserEvent(
    taskId: number,
    request: Pick<PermissionRequest, 'requestId' | 'sessionId' | 'ts'>,
    outcome: {
      behavior?: 'allow' | 'deny';
      message?: string | null;
      invalidated?: boolean;
    },
  ): void {
    this.store.appendEvent(taskId, request.sessionId, 'pm_permission_user', {
      requestId: request.requestId,
      sessionId: request.sessionId,
      ts: request.ts,
      ...outcome,
    });
    this.pms.get(taskId)?.notify('decision');
    this.emit({ type: 'task', taskId, status: this.requireTask(taskId).status });
  }

  private answerPmPermission(
    id: number,
    requestId: string,
    behavior: 'allow' | 'deny',
    reason: string,
    actor: 'pm' | 'secretary',
  ): void {
    const pending = this.permissions.get(id)?.get(requestId);
    if (!pending) throw new Error('Permission request is expired or not pending');
    if (pending.request.forwardNote !== undefined)
      throw new Error('Permission request is awaiting the user; PM and secretary cannot answer it');
    if (behavior === 'allow') {
      const current = this.requireTask(id);
      const rule = {
        id: randomUUID(),
        toolName: pending.request.toolName,
        input: approvalInput(pending.request.input ?? {}),
        cwd: pending.request.cwd ?? '',
        actor,
        reason,
        sourceRequestId: requestId,
        sourceSessionId: pending.request.sessionId,
        createdAt: Date.now(),
        reusable: reusableApproval(pending.request),
      };
      // Persist before releasing the worker; a storage error leaves it pending.
      this.store.updateTask(id, {
        permission: {
          ...current.permission,
          approvalRules: [...(current.permission.approvalRules ?? []), rule],
        },
      });
    }
    this.settlePermission(id, pending, {
      behavior,
      rules: [],
      message: reason,
      auto: false,
      actor,
    });
    if (behavior === 'allow') {
      for (const queued of this.permissions.get(id)?.values() ?? []) {
        const rule = matchingApproval(
          queued.request,
          this.requireTask(id).permission.approvalRules ?? [],
        );
        if (rule && queued.request.forwardNote === undefined)
          this.settlePermission(id, queued, {
            behavior: 'allow',
            rules: [],
            message: null,
            auto: true,
            sourceRuleId: rule.id,
          });
      }
    }
  }

  private settlePermission(
    taskId: number,
    pending: PendingPermission,
    outcome: Omit<PermissionDecisionRecord, 'requestId' | 'toolName' | 'summary'>,
  ): void {
    const waiting = this.permissions.get(taskId);
    if (waiting?.get(pending.request.requestId) !== pending)
      throw new Error('Permission request is expired or already answered');
    waiting.delete(pending.request.requestId);
    this.recordDecision(taskId, pending.request, outcome);
    if (pending.request.forwardNote !== undefined)
      this.permissionUserEvent(taskId, pending.request, {
        behavior: outcome.behavior,
        message: outcome.message,
      });
    const reply: PermissionReply =
      outcome.behavior === 'allow'
        ? { behavior: 'allow' }
        : { behavior: 'deny', ...(outcome.message ? { message: outcome.message } : {}) };
    // Either answer lets the agent go on, so neither is sent past the quota limit.
    if (this.held.has(taskId) || this.quotaBlocked(pending.provider, Date.now())) {
      const held = this.held.get(taskId) ?? { provider: pending.provider, replies: [] };
      held.replies.push({ pending, reply });
      this.held.set(taskId, held);
    } else {
      pending.resolve(reply);
    }
    const userWaiting = [...(waiting?.values() ?? [])].some(
      (p) => p.request.forwardNote !== undefined,
    );
    const pm = this.requireTask(taskId).workflow === 'pm';
    if (
      (pm ? !userWaiting : waiting?.size === 0) &&
      this.running.has(taskId) &&
      !pmQuestion(this.store, taskId)
    ) {
      this.setStatus(taskId, this.held.has(taskId) ? 'queued' : 'running');
    }
  }

  /** Sends held answers whose provider has quota again; the agents then go on. */
  private releaseHeld(now: number): void {
    for (const [taskId, held] of this.held) {
      if (this.quotaBlocked(held.provider, now)) continue;
      this.held.delete(taskId);
      for (const { pending, reply } of held.replies) pending.resolve(reply);
      if (!this.permissions.get(taskId)?.size) this.setStatus(taskId, 'running');
    }
  }

  private recordDecision(
    taskId: number,
    request: PermissionRequest,
    outcome: Omit<PermissionDecisionRecord, 'requestId' | 'toolName' | 'summary'>,
  ): void {
    const { requestId, toolName, summary } = request;
    const record: PermissionDecisionRecord = { requestId, toolName, summary, ...outcome };
    this.store.appendEvent(taskId, request.sessionId, 'permission_decision', record);
    this.emit({ type: 'task', taskId, status: this.requireTask(taskId).status });
  }

  /** A finished or cancelled child cannot leave a live approval behind. */
  private dropSessionPermissions(taskId: number, sessionId: string): void {
    const waiting = this.permissions.get(taskId);
    for (const [id, pending] of waiting ?? []) {
      if (pending.request.sessionId !== sessionId) continue;
      waiting!.delete(id);
      if (pending.request.forwardNote !== undefined)
        this.permissionUserEvent(taskId, pending.request, {
          invalidated: true,
          message: 'The agent session ended.',
        });
      this.recordDecision(taskId, pending.request, {
        behavior: 'deny',
        rules: [],
        message: 'The agent session ended.',
        auto: true,
      });
      pending.resolve({ behavior: 'deny', message: 'The agent session ended.' });
    }
    const task = this.requireTask(taskId);
    if (
      task.workflow === 'pm' &&
      task.status === 'awaiting_permission' &&
      !this.permissionRequests(taskId).some((request) => request.forwardNote !== undefined)
    )
      this.setStatus(taskId, pmQuestion(this.store, taskId) ? 'awaiting_approval' : 'running');
    const held = this.held.get(taskId);
    if (held) {
      for (const reply of held.replies.filter((r) => r.pending.request.sessionId === sessionId))
        reply.pending.resolve({ behavior: 'deny', message: 'The agent session ended.' });
      held.replies = held.replies.filter((r) => r.pending.request.sessionId !== sessionId);
      if (!held.replies.length) this.held.delete(taskId);
    }
  }

  /** Denies whatever a task still waits on, e.g. when it is stopped; the agent is ending. */
  private dropPermissions(taskId: number): void {
    const held = this.held.get(taskId)?.replies.map((r) => r.pending) ?? [];
    this.held.delete(taskId);
    const waiting = this.permissions.get(taskId);
    this.permissions.delete(taskId);
    for (const pending of [...held, ...(waiting?.values() ?? [])]) {
      if (waiting?.has(pending.request.requestId) && pending.request.forwardNote !== undefined)
        this.permissionUserEvent(taskId, pending.request, {
          invalidated: true,
          message: 'The task was stopped.',
        });
      pending.resolve({ behavior: 'deny', message: 'The task was stopped.' });
    }
  }

  private recordAgentEvent(
    taskId: number,
    sessionId: string,
    provider: AgentProvider,
    event: AgentEvent,
  ): void {
    // A permission request is recorded by askPermission, without the tool's full input. A tool
    // result only feeds the PM watchdog: its output is neither stored nor shown.
    if (event.kind === 'tool_result') return;
    // A reading that repeats the last one says nothing new; agents report one per message.
    if (event.kind === 'context' && this.lastContext.get(sessionId) === event.tokens) return;
    if (
      event.kind === 'quota' &&
      JSON.stringify(this.quotas.get(provider)) === JSON.stringify(event.quota)
    ) {
      this.pauseOverQuota(provider, Date.now());
      return;
    }
    if (event.kind === 'context') this.lastContext.set(sessionId, event.tokens);
    if (event.kind === 'compact' || event.kind === 'result') this.lastContext.delete(sessionId);
    // Live usage is kept in memory and shown from there; the final `usage` event is the record.
    if (event.kind !== 'permission_request' && event.kind !== 'usage_update') {
      this.store.appendEvent(taskId, sessionId, event.kind, event);
    }
    if (event.kind === 'quota') this.quotas.set(provider, event.quota);
    this.emit({ type: 'agent', taskId, sessionId, event });
    if (event.kind === 'quota') this.pauseOverQuota(provider, Date.now());
  }

  private checkProfiles(agents: TaskAgents): void {
    if (agents.implementerFallback === agents.implementer) {
      throw new Error('the implementer fallback must be another agent than the implementer');
    }
    for (const id of [
      agents.implementer,
      agents.implementerFallback ?? null,
      agents.reviewer,
      agents.spec ?? null,
      agents.tester ?? null,
      agents.designer ?? null,
    ]) {
      if (id !== null && !this.config.agents[id]) {
        throw new Error(`agent profile "${id}" is not configured`);
      }
    }
  }

  private requireTask(id: number): Task {
    const task = this.store.getTask(id);
    if (!task) throw new Error(`task ${id} not found`);
    return task;
  }

  private setStatus(
    id: number,
    status: TaskStatus,
    extra: { resumeAt?: number | null; deferred?: boolean } = {},
  ): Task {
    if (this.cleaning.has(id) || (this.deleting.has(id) && status !== 'stopped'))
      this.assertTaskOperationFree(id);
    const task = this.store.updateTask(id, { status, ...extra });
    this.emit({ type: 'task', taskId: id, status });
    return task;
  }

  private setActivity(taskId: number, activity: TaskActivity): void {
    this.activities.set(taskId, activity);
    this.emit({ type: 'task', taskId, status: 'running' });
  }

  private notice(taskId: number, message: string, sessionId: string | null = null): void {
    this.store.appendEvent(taskId, sessionId, 'notice', { message });
    this.emit({ type: 'harness', taskId, message });
  }

  private emit(event: HarnessEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

/** A trimmed model id, or `null` for empty; throws on anything that is not a model id. */
function modelOrNull(model: string | null | undefined): string | null {
  const trimmed = model?.trim();
  if (!trimmed) return null;
  if (!isModelId(trimmed)) {
    throw new Error(`"${trimmed}" is not a model id; use e.g. opus, sonnet or claude-opus-5-5`);
  }
  return trimmed;
}

/** A trimmed effort level, or `null` for empty; throws on anything that is not one. */
function effortOrNull(effort: string | null | undefined): string | null {
  const trimmed = effort?.trim();
  if (!trimmed) return null;
  if (!isEffortId(trimmed)) {
    throw new Error(`"${trimmed}" is not a reasoning effort; use e.g. low, medium or high`);
  }
  return trimmed;
}

/**
 * The effort a session of `role` runs with: the task's choice for the role, else the
 * profile's default effort, else `null` for the CLI's default.
 */
function sessionEffort(agents: TaskAgents, role: AgentRole, profile: AgentProfile): string | null {
  return roleEffort(agents, role) ?? profile.effort ?? null;
}

function withTool(tools: string[], rule: string): string[] {
  return tools.includes(rule) ? tools : [...tools, rule];
}

function firstLine(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

/** Checks a field that arrives from JSON; throws when it is set but not a string. */
function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${field} must be text`);
  return value;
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

// SPDX-License-Identifier: Apache-2.0
import { draftSlug } from './localai-drafts.js';
import { PricingService } from './pricing.js';
import { LocalAiService } from './localai.js';
import { cleanTaskCaches } from './cache-cleanup.js';
import { PmWorkflow, pmQuestion, pmWork, quotaHeld, validatePm } from './pm.js';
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
  definedOnly,
  isEffortId,
  isModelId,
  isProfileId,
  presetRules,
  quotaPauseLevel,
  pmThresholds,
  resolveThresholds,
} from '@harnessboard/shared';
import type {
  AgentEffortUpdate,
  AgentEvent,
  AgentInfo,
  AgentProfile,
  AgentProvider,
  DetectedAgent,
  ModelInfo,
  NewAgentProfile,
  CommitInfo,
  CommitSpan,
  CreateTaskInput,
  CriteriaApproval,
  CriteriaProposal,
  MergeConflict,
  MergeRecord,
  MergeResult,
  HarnessEvent,
  HarnessStatus,
  LegacyTask,
  PermissionDecision,
  PermissionDecisionRecord,
  PermissionRequest,
  QuotaInfo,
  UsageRecord,
  Task,
  TaskActivity,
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
import { probe } from './process.js';
import { createAdapter } from './providers.js';
import type { AdapterFactory } from './providers.js';
import { isQuotaLimited, runSession } from './runner.js';
import type { SessionOutcome } from './runner.js';
import { dueForRetry, promotable, quotaBlocks, startable } from './scheduler.js';
import { Store } from './store.js';
import { Security, floorRisk, sumTokens } from './security.js';
import type { SecurityAnswer, SecurityRun, SecurityRunResult } from './security.js';
import { routineCommand } from './command-class.js';
import { approvalInput, matchingApproval, reusableApproval } from './task-approval.js';
import type { SessionPlan } from './session-plan.js';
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
  private readonly pms = new Map<number, PmWorkflow>();
  /** Decides the permission requests the fixed rules do not settle; one for all tasks. */
  readonly security: Security;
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
    this.security = new Security({
      config,
      unavailable: (agentId) => this.securityUnavailable(agentId),
      run: (run, signal) => this.runSecurity(run, signal),
      notice: (message, taskIds) => {
        if (!taskIds.length) console.warn(message);
        for (const id of taskIds) if (this.store.getTask(id)) this.notice(id, message);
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
      actor: 'user',
    });
    return this.requireTask(id);
  }

  settings(): EditableSettings {
    const { maxConcurrent, quotaPauseUtilization, defaultContextPolicy } = this.config;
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
      allowedTools,
      reviewGuidelines,
      remoteHosts,
      androidAppFingerprints,
      security: { ...this.config.security },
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
    const securityChanged =
      patch.security !== undefined &&
      JSON.stringify(patch.security) !== JSON.stringify(this.config.security);
    Object.assign(this.config, patch);
    if (this.settingsFile) saveUserConfig(patch, this.settingsFile);
    // The outgoing Security conversation writes its handoff in the background.
    if (securityChanged)
      void this.security
        .settingsChanged()
        .catch((error: Error) => console.warn(`Security handoff failed: ${error.message}`));
    this.tick(); // a higher concurrency limit may let queued tasks start now
    return this.settings();
  }

  /**
   * Starts periodic scheduling. Tasks left `running` or `awaiting_permission` by a previous
   * process that died are re-queued, because their agent process no longer exists.
   * A `base` task among them first gets the end its session never recorded, before any
   * other task can start, so the commits it made before the crash stay its work. Usage only the CLIs' own records hold is read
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
        continue;
      }
      const interrupted = task.status === 'running' || task.status === 'awaiting_permission';
      if (interrupted) await this.endInterrupted(task);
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

  /** Stops scheduling and every running session; resolves once they have ended. */
  async shutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const ids = [...this.running.keys()];
    this.security.stop();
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
   * Validates the repository, PM configuration and thresholds, records the task as a draft and
   * starts its spec discussion; supplied criteria still need approval. Throws when `repo` is
   * missing, the context policy is invalid, an allowed-tools entry is not a tool rule, an
   * agent profile or model id is invalid, or the workspace is unknown.
   */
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
    const pm: PmConfig = input.pm ?? {
      agentId: input.implementer ?? DEFAULT_AGENT,
      model: modelOrNull(input.implementerModel),
      effort: effortOrNull(input.implementerEffort),
      workers: [{ agentId: input.implementer ?? DEFAULT_AGENT, models: [null] }],
    };
    validatePm(this.config, pm);
    const repoPath = await resolveRepository(input.repo, true);
    const folder = await inspectFolder(repoPath);
    // Bootstrap in place so existing, untracked project files remain visible to workers.
    const bootstrap = !folder.hasCommits;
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
    const verifyCommand = input.verifyCommand?.trim() || project.verifyCommand || null;
    const acceptance = optionalText(input.acceptance, 'acceptance')?.trim() || null;
    const allowedTools = input.allowedTools ?? project.allowedTools ?? DEFAULT_ALLOWED_TOOLS;
    assertToolRules(allowedTools);
    const title = input.title ?? firstLine(input.prompt);
    const translation =
      branchName(0, title) === 'hb/0' ? await draftSlug(this.localAi, title) : null;
    const task = this.store.createTask({
      ...(translation ?? {}),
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
      verifyCommand,
      acceptance,
      // Every new task agrees its spec before implementation, even with supplied criteria.
      confirmPlan: true,
      contextPolicy,
      permission: { allowedTools },
      agents: { implementer: pm.agentId },
    });
    this.emit({ type: 'task', taskId: task.id, status: task.status });
    return task;
  }

  /**
   * Puts a task in line to run. Throws when it is missing, running, queued or done,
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
    const queued = this.setStatus(id, 'queued', {
      resumeAt: null,
      deferred: !this.hasApprovedSpec(task),
    });
    this.tick();
    return queued;
  }

  /**
   * Plans a draft's spec with its PM without building: the discussion runs as for a queued
   * task, but the approved task waits as `pending`. A task whose spec was approved before
   * (one reopened from done, say) is discussed again, with `message` as the change wanted.
   * Throws when the task is not a draft.
   */
  planTask(id: number, message?: string): Task {
    this.assertTaskOperationFree(id);
    const task = this.requireTask(id);
    if (task.status !== 'backlog') {
      throw new Error(`task ${id} is ${task.status}; only a draft can be planned`);
    }
    if (task.workspace === 'base') this.assertFolderFree(task);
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

  /**
   * Puts a task in the pending line: the harness starts it by itself, one at a time, when
   * its agent's quota allows. Throws when the task is a draft without agreed criteria, is not at rest, or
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
    this.putAtPendingEnd(task);
    return this.setStatus(id, 'pending', { resumeAt: null, deferred: false });
  }

  private hasApprovedSpec(task: Task): boolean {
    return !!this.store.lastEvent(task.id, 'criteria_approved');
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
    return this.setStatus(id, 'backlog', { resumeAt: null, deferred: false });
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
      await this.discardTaskScratch(task);
      this.store.deleteTask(id);
      this.tokenWatch.clear(id);
      this.emit({ type: 'deleted', taskId: id });
    } finally {
      this.deleting.delete(id);
    }
  }

  /** Tasks of the retired kanban and Loop workflows; they wait for the user to delete them. */
  legacyTasks(): LegacyTask[] {
    return this.store.legacyTasks().map(({ id, title, status, repoPath }) => ({
      id,
      title,
      status,
      repoPath,
    }));
  }

  /**
   * Deletes every task of the retired kanban and Loop workflows with its history, worktree
   * and scratch folders, after copying the whole database to `backups/` in the data
   * directory. Branches are kept, as for {@link deleteTask}. Returns the backup's path, or
   * `null` when there was nothing to delete. Throws when the backup cannot be written;
   * nothing is deleted then. A worktree git cannot remove is reported and left in place.
   */
  async deleteLegacyTasks(): Promise<string | null> {
    const tasks = this.store.legacyTasks();
    if (tasks.length === 0) return null;
    const backup = path.join(
      this.config.dataDir,
      'backups',
      `harness-before-legacy-removal-${Date.now()}.db`,
    );
    this.store.backup(backup);
    for (const task of tasks) {
      if (task.workspace === 'worktree' && task.worktreePath) {
        try {
          await this.discardWorktree(task.repoPath, task.worktreePath);
        } catch (err) {
          console.warn(
            `could not remove the worktree of old task ${task.id}: ${(err as Error).message}`,
          );
        }
      }
      await this.discardTaskScratch(task);
      this.store.deleteTask(task.id);
    }
    return backup;
  }

  /**
   * Sends the user's reply on the proposed spec back to the PM, which revises it in the same
   * conversation.
   * Throws unless the task is waiting for approval.
   */
  planFeedback(id: number, message: string): Task {
    const task = this.requireTask(id);
    if (task.status !== 'awaiting_approval') {
      throw new Error(`task ${id} is ${task.status}, not waiting for plan approval`);
    }
    if (!message.trim()) throw new Error('feedback is empty');
    this.store.appendEvent(id, null, 'pm_user', { text: message.trim() });
    this.store.appendEvent(id, null, 'pm_answered', { feedback: true });
    const next = this.setStatus(id, 'queued');
    this.tick();
    return next;
  }

  /**
   * Approves the PM's proposed acceptance criteria and adds the task to Pending.
   * `criteria` replaces the proposed ones, e.g. after the user edited them. Throws when no
   * spec is waiting for approval, or there are no criteria to approve.
   */
  approveCriteria(id: number, criteria?: string): Task {
    const task = this.requireTask(id);
    if (pmQuestion(this.store, id)?.kind !== 'spec')
      throw new Error('No PM specification is waiting for approval');
    if (task.status !== 'awaiting_approval') {
      throw new Error(`task ${id} is not waiting for its acceptance criteria to be approved`);
    }
    const agreed =
      optionalText(criteria, 'criteria')?.trim() || this.criteriaProposal(task)?.criteria;
    if (!agreed) throw new Error('write the acceptance criteria to approve');
    this.store.updateTask(id, { acceptance: agreed });
    const approval: CriteriaApproval = { criteria: agreed };
    this.store.appendEvent(id, null, 'criteria_approved', approval);
    this.store.appendEvent(id, null, 'pm_answered', { approved: agreed });
    this.notice(id, 'acceptance criteria approved');
    this.putAtPendingEnd(task);
    const next = this.setStatus(id, 'pending', { deferred: false });
    this.tick();
    return next;
  }

  /** The PM's latest proposed criteria, while they wait for approval. */
  criteriaProposal(task: Task): CriteriaProposal | null {
    return pmQuestion(this.store, task.id)?.kind === 'spec'
      ? ((this.store.lastEvent(task.id, 'criteria')?.data as CriteriaProposal) ?? null)
      : null;
  }

  /** Passes the user's request to change an approved spec on to the PM, as a chat message. */
  requestSpecRevision(id: number, message: string): Task {
    return this.chat(id, `The user requests a specification revision: ${message}`);
  }

  /**
   * Gives the user's message to the task's PM: while the PM spec waits for approval it is
   * feedback on the spec; otherwise a running PM reads it on its next turn, and an idle task
   * is queued so its PM answers. Throws when the message is empty, or an idle `base` task's
   * folder is held by another task or a merge.
   */
  chat(id: number, message: string): Task {
    this.assertTaskOperationFree(id);
    const task = this.requireTask(id);
    const text = optionalText(message, 'message')?.trim();
    if (!text) throw new Error('message is empty');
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

  /**
   * The session `hb open` continues: the PM's latest conversation the agent CLI saved.
   * Null before the PM has started or for an unknown task.
   */
  implementerSessionId(taskId: number): string | null {
    return (
      this.store.listSessions(taskId).findLast((s) => s.role === 'pm' && s.agentSessionId !== null)
        ?.id ?? null
    );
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
    const approved = this.store.lastEvent(id, 'criteria_approved');
    const proposed = this.store.lastEvent(id, 'criteria');
    const specPending = !approved || approved.id < (proposed?.id ?? 0);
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
      (!(COMPLETABLE.includes(task.status) || task.status === 'awaiting_approval')
        ? `task ${id} is ${task.status}; only a task in review, failed or stopped can be marked done`
        : null);
    const repositoryReason =
      approved || this.store.lastEvent(id, 'pm_work')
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
        visible: true,
        enabled: !repositoryReason,
        reason: repositoryReason,
      },
      merge: {
        visible: task.workspace !== 'base' && !!task.branch && !!task.worktreePath,
        enabled: !mergeReason,
        reason: mergeReason,
      },
      complete: {
        visible: task.status !== 'done',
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
    // A finished task's live readings are no longer read by anything.
    this.store.pruneReadings(id);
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
   * scratch folders and the retired secretary's folder. Runs when a task becomes done, not for tasks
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

  private async discardTaskScratch(task: Pick<Task, 'id' | 'repoPath'>): Promise<void> {
    const workers = path.join(this.config.dataDir, 'workers', String(task.id));
    const entries = existsSync(workers) ? await readdir(workers) : [];
    for (const entry of entries) {
      const dir = path.join(workers, entry);
      // A worktree is removed through git so the repository forgets it too.
      if (existsSync(path.join(dir, '.git'))) await this.discardWorktree(task.repoPath, dir);
    }
    for (const dir of [
      workers,
      // `evidence` and `pm-secretary` only exist for tasks run before they were retired.
      ...['review-scratch', 'pm-secretary', 'evidence'].map((name) =>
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
        task.status === 'waiting_quota' &&
        !this.agentBlocked(task.pm!.agentId, now) &&
        !quotaHeld(pmWork(this.store, task.id), task.pm!, (agentId) =>
          this.agentBlocked(agentId, now),
        ).length
      )
        this.setStatus(task.id, 'queued', { resumeAt: null });
    }
    this.promotePending(now);
    // A task waits only when the provider of its next session is short of quota.
    const ready = this.store
      .listTasks()
      .filter(
        (t) =>
          !this.cleaning.has(t.id) && (t.status !== 'queued' || !this.nextSessionBlocked(t, now)),
      );
    for (const task of startable(ready, this.running, this.config.maxConcurrent)) {
      void this.runTask(task);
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

  /** A spec discussion always runs; after approval the PM waits for its platform's quota. */
  private nextSessionBlocked(task: Task, now: number): boolean {
    return (
      !!this.store.lastEvent(task.id, 'criteria_approved') &&
      this.agentBlocked(task.pm!.agentId, now)
    );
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
   * quota until the reading's reset, or the retry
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
      } finally {
        // While `running` still holds the folder, so no other task's commits can come first.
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
    await this.preparePmRepository(task);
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
   * never count as its work. Uncommitted changes already in the folder count as its work.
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
    return this.store.updateTask(task.id, {
      priorSpans: [...task.priorSpans, { from: task.startCommit, to: task.endCommit }],
      startCommit: head,
      endCommit: head,
    });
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
  ): Promise<SessionOutcome> {
    // A read-only session has nothing to commit or hand off, so it never wraps up.
    const wrapUp = plan.access === 'edit';
    // A resumed conversation keeps its own window: the agent's last known one may belong
    // to another model.
    const window = plan.resume?.contextWindow ?? this.contextWindow(plan.agentId);
    const provider = this.config.agents[plan.agentId]!.provider;
    // A resumed turn may report no usage (e.g. `/compact`), so start from what is known.
    let tokens = plan.resume?.contextTokens ?? 0;
    const started = Date.now();
    const previous = this.store
      .eventsOfKinds(task.id, ['usage', 'usage_checkpoint'])
      .findLast(
        (event) => event.sessionId === sessionId && (event.data as UsageRecord).usage != null,
      )?.data as Pick<UsageRecord, 'usage'> | undefined;
    const counter = new RunTokenCounter(usageTokens(previous?.usage ?? null));
    let safetyPause = false;
    let quotaPause = false;
    let replied = false; // the agent gave its reply; usage reported after it stops the next one
    // The sessions the pause level keeps from starting also stop when it is reached mid-run;
    // a spec discussion is never kept from starting, so it is not stopped either.
    if (this.store.lastEvent(task.id, 'criteria_approved')) {
      this.quotaStops.set(sessionId, {
        provider,
        stop: () => {
          if (quotaPause || safetyPause || replied) return;
          quotaPause = true;
          const used = Math.round((this.quotas.get(provider)?.fiveHourUtilization ?? 0) * 100);
          const level = Math.round(quotaPauseLevel(this.config, provider) * 100);
          this.notice(task.id, `Paused for quota: ${provider} at ${used}% (pause level ${level}%)`);
          this.running.get(task.id)?.abort();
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
    const reviewScratchDir =
      provider === 'codex' && plan.access === 'readOnly'
        ? path.join(this.config.dataDir, 'review-scratch', String(task.id), sessionId)
        : null;
    if (reviewScratchDir) await mkdir(reviewScratchDir, { recursive: true });
    const outcome = await runSession({
      adapter,
      initialUsage: previous?.usage ?? null,
      onUsage: (usage) => {
        latestUsage = this.pricing.usage(usage, provider, (message) => {
          if (this.store.getTask(task.id)) this.notice(task.id, message, sessionId);
        });
      },
      spec: {
        cwd: reviewScratchDir ?? plan.cwd ?? task.worktreePath!,
        ...(reviewScratchDir
          ? { reviewScratchDir, reviewSourceDir: plan.cwd ?? task.worktreePath! }
          : {}),
        managedWorker: true,
        sessionId: plan.resume
          ? plan.resume.agentSessionId
          : adapter.capabilities.sessionIds === 'harness'
            ? sessionId
            : null,
        resume: plan.resume !== null,
        prompt: plan.prompt,
        ...(plan.systemPrompt ? { systemPrompt: plan.systemPrompt } : {}),
        model: plan.model ?? this.config.agents[plan.agentId]!.model,
        effort: plan.effort ?? this.config.agents[plan.agentId]!.effort ?? null,
        ...(plan.mcpServers ? { mcpServers: plan.mcpServers } : {}),
        access: plan.access,
        ...(plan.toolsOnly ? { toolsOnly: true } : {}),
        // Read-only sessions (the PM) only get the harness's own tools.
        allowedTools: [
          ...(plan.mcpServers ? ['mcp__harnessboard__*'] : []),
          ...(plan.access === 'readOnly'
            ? ['mcp__harnessboard__*']
            : [...new Set([...task.permission.allowedTools, ...this.config.allowedTools])]),
        ],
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
      compact: !plan.noCompact,
      contextWindow: window,
      signal,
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
        plan.onEvent?.(event);
        this.recordAgentEvent(task.id, sessionId, provider, event);
        monitor(event);
      },
      onPermissionRequest: async (event) => {
        // The watchdog's clocks stand still while the agent waits for an answer.
        plan.onPermission?.(true);
        try {
          return await this.askPermission(
            task.id,
            sessionId,
            provider,
            event,
            plan.cwd ?? task.worktreePath!,
          );
        } finally {
          plan.onPermission?.(false);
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
      cumulative: true,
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
   * Settles a tool use an agent asks about, in this order: the safety floor denies what is
   * clearly dangerous (see {@link floorRisk}); the task's and global rules, an exact earlier
   * approval, or a routine read, build or test inside the task's folders allow it; the
   * Security list allows or denies a command it knows; anything left goes to the Security
   * agent, which allows, denies or hands the request to the user.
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
    const requestCwd = typeof event.input.cwd === 'string' ? event.input.cwd : cwd;
    const floor = floorRisk(
      toolName,
      event.input,
      task.worktreePath ?? requestCwd,
      this.config.dataDir,
    );
    // Codex flags requests that widen its sandbox; those are for Security, not the floor.
    const flagged = typeof event.input.approvalRisk === 'string' ? event.input.approvalRisk : null;
    const risk = floor ?? flagged;
    const request: PermissionRequest = {
      // Workers run in parallel, and each CLI numbers its own requests.
      requestId: sessionId + ':' + requestId,
      sessionId,
      toolName,
      summary,
      input: structuredClone(event.input),
      cwd: requestCwd,
      // A dangerous command is answered once; it must not become a standing rule.
      suggestedRules: risk === null ? suggestedRules : [],
      risk,
      ts: Date.now(),
    };
    const command = shellCommand(provider, toolName, event.input);
    const review = {
      taskId,
      goal: task.prompt,
      acceptance: task.acceptance,
      roots: this.taskRoots(task),
      cwd: requestCwd,
      toolName,
      summary,
      input: request.input!,
      command,
      note: flagged,
    };
    if (floor) {
      const reason = `Blocked by Harnessboard's safety floor: it ${floor}.`;
      this.security.record(review, { behavior: 'deny', reason, source: 'floor' });
      this.recordDecision(taskId, request, {
        behavior: 'deny',
        rules: [],
        message: reason,
        auto: true,
        actor: 'security',
      });
      return Promise.resolve({ behavior: 'deny', message: reason });
    }
    const exactRule = matchingApproval(request, task.permission.approvalRules ?? []);
    const allowed = [...task.permission.allowedTools, ...this.config.allowedTools];
    const covered =
      provider === 'codex' && event.input.rpcMethod === 'item/commandExecution/requestApproval'
        ? flagged === null && matchingCodexRules(command ?? '', allowed).length > 0
        : (suggestedRules.length > 0 && suggestedRules.every((rule) => allowed.includes(rule))) ||
          (command !== null && matchingCodexRules(command, allowed.map(prefixRule)).length > 0);
    // PM workers ask about every command; routine reads, builds and tests need no decision.
    const routine =
      risk === null && command !== null ? routineCommand(command, requestCwd, review.roots) : null;
    if (exactRule || covered || routine) {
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
    const listed = flagged === null ? this.security.listed(review) : null;
    if (listed && listed.behavior !== 'ask_user') {
      this.security.record(review, listed);
      this.recordDecision(taskId, request, {
        behavior: listed.behavior,
        rules: [],
        message: listed.behavior === 'deny' ? listed.reason : null,
        auto: true,
        actor: 'security',
      });
      return Promise.resolve(
        listed.behavior === 'allow'
          ? { behavior: 'allow' }
          : { behavior: 'deny', message: listed.reason },
      );
    }
    return new Promise((resolve) => {
      let waiting = this.permissions.get(taskId);
      if (!waiting) this.permissions.set(taskId, (waiting = new Map()));
      waiting.set(request.requestId, { request, provider, resolve });
      this.store.appendEvent(taskId, sessionId, 'permission_request', request);
      this.emit({ type: 'task', taskId, status: this.requireTask(taskId).status });
      void this.security
        .review(review)
        .then((answer) => this.applySecurity(taskId, request, review, answer));
    });
  }

  /**
   * Applies Security's answer to a request that is still pending; one the agent no longer
   * waits on (its session ended, the task stopped) is left alone.
   */
  private applySecurity(
    taskId: number,
    request: PermissionRequest,
    review: Parameters<Security['record']>[0],
    answer: SecurityAnswer,
  ): void {
    const pending = this.permissions.get(taskId)?.get(request.requestId);
    if (pending?.request.ts !== request.ts || pending.request.forwardNote !== undefined) return;
    this.security.record(review, answer);
    try {
      if (answer.behavior === 'ask_user') {
        const source = answer.source === 'unavailable' ? '' : 'Security is unsure: ';
        this.forwardPermission(
          taskId,
          request.requestId,
          request.sessionId,
          request.ts,
          source + answer.reason,
        );
      } else this.answerBySecurity(taskId, request.requestId, answer.behavior, answer.reason);
    } catch (error) {
      // The task may have been deleted meanwhile; nothing waits on the answer then.
      if (this.store.getTask(taskId))
        this.notice(taskId, `Permission answer failed: ${(error as Error).message}`);
    }
  }

  /** Why Security can not run on `agentId` right now, or `null` when it can. */
  private securityUnavailable(agentId: string): string | null {
    const profile = this.config.agents[agentId];
    if (!profile) return `the agent profile "${agentId}" is not configured`;
    if (profile.sandbox === 'docker') return `the agent profile "${agentId}" runs in a sandbox`;
    if (this.quotaBlocked(profile.provider, Date.now()))
      return `${profile.provider} is waiting for quota`;
    return null;
  }

  /** One Security turn: a read-only session with only Security's tools, in its own folder. */
  private async runSecurity(run: SecurityRun, signal: AbortSignal): Promise<SecurityRunResult> {
    const adapter = this.adapterFor(run.agentId);
    const profile = this.config.agents[run.agentId]!;
    let agentSessionId = run.resume;
    let contextTokens = 0;
    const outcome = await runSession({
      adapter,
      spec: {
        cwd: run.cwd,
        sessionId:
          run.resume ?? (adapter.capabilities.sessionIds === 'harness' ? randomUUID() : null),
        resume: run.resume !== null,
        prompt: run.prompt,
        model: run.model ?? profile.model,
        effort: run.effort ?? profile.effort ?? null,
        mcpServers: run.mcpServers,
        access: 'readOnly',
        toolsOnly: true,
        managedWorker: true,
        allowedTools: ['mcp__harnessboard__*'],
        askPermission: false,
      },
      thresholds: resolveThresholds({}),
      wrapUp: false,
      contextWindow: this.contextWindow(run.agentId),
      signal,
      onEvent: (event) => {
        if (event.kind === 'init' && event.sessionId) agentSessionId = event.sessionId;
        if (event.kind === 'context') contextTokens = event.tokens;
        if (event.kind === 'quota') {
          this.quotas.set(profile.provider, event.quota);
          this.pauseOverQuota(profile.provider, Date.now());
        }
      },
      onNotice: () => {},
      onStderr: () => {},
    });
    return {
      completed: outcome.reason === 'completed',
      detail: outcome.detail ?? (outcome.reason === 'completed' ? null : outcome.reason),
      agentSessionId,
      contextTokens,
      contextWindow: outcome.contextWindow ?? this.contextWindow(run.agentId),
      usage: outcome.usage ? sumTokens(outcome.usage) : null,
    };
  }

  /** Best known window for an agent profile: last reported, then configured, then fallback. */
  private contextWindow(agentId: string): number {
    return (
      this.store.lastKnownContextWindow(agentId) ??
      this.config.agents[agentId]?.contextWindow ??
      this.config.fallbackContextWindow
    );
  }

  /** The directories a task's agents work in: its worktree and its PM workers' worktrees. */
  private taskRoots(task: Task): string[] {
    const workers = path.join(this.config.dataDir, 'workers', String(task.id));
    return task.worktreePath ? [task.worktreePath, workers] : [workers];
  }

  /** Hands a pending request to the user; exact session and time prevent stale approval. */
  private forwardPermission(
    id: number,
    requestId: string,
    sessionId: string,
    ts: number,
    message: string,
  ): void {
    const pending = this.permissions.get(id)?.get(requestId);
    if (!pending || pending.request.sessionId !== sessionId || pending.request.ts !== ts)
      throw new Error('Permission request is expired or not pending');
    if (pending.request.forwardNote !== undefined)
      throw new Error('Permission request is already awaiting the user');
    if (!message.trim()) throw new Error('A reason for the user is required');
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
    // The worker gets the answer itself; the PM reads it in its next turn.
    this.pms.get(taskId)?.notify('state');
    this.emit({ type: 'task', taskId, status: this.requireTask(taskId).status });
  }

  /**
   * Security's allow or deny. An allow is kept as an exact approval for the task, so the
   * same operation later passes without another model call.
   */
  private answerBySecurity(
    id: number,
    requestId: string,
    behavior: 'allow' | 'deny',
    reason: string,
  ): void {
    const pending = this.permissions.get(id)?.get(requestId);
    if (!pending) throw new Error('Permission request is expired or not pending');
    if (pending.request.forwardNote !== undefined)
      throw new Error('Permission request is awaiting the user; Security cannot answer it');
    if (behavior === 'allow') {
      const current = this.requireTask(id);
      const rule = {
        id: randomUUID(),
        toolName: pending.request.toolName,
        input: approvalInput(pending.request.input ?? {}),
        cwd: pending.request.cwd ?? '',
        actor: 'security' as const,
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
      actor: 'security',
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
    if (!userWaiting && this.running.has(taskId) && !pmQuestion(this.store, taskId)) {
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

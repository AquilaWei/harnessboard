// SPDX-License-Identifier: Apache-2.0
import type { TaskUsage } from './usage.js';
/** Maximum concurrent workers supported by a PM task. */
export const MAX_PM_WORKERS = 6;
/** Historical tasks retain this concurrency when no policy was stored. */
export const DEFAULT_PM_WORKERS = 3;

/** PM configuration persists independently of the legacy role assignments. */
export interface PmConfig {
  agentId: string;
  model: string | null;
  effort: string | null;
  workers: PmWorkerProfile[];
  /** Missing on historical tasks: cost first, DEFAULT_PM_WORKERS, 20% overhead; maxWorkers supports 1..MAX_PM_WORKERS. */
  dispatchPolicy?: {
    strategy: 'costFirst';
    maxWorkers: number;
    maxExtraTokenRatio: number;
  };
}

export interface PmWorkerProfile {
  agentId: string;
  /** null permits the profile default; additional models must be explicitly listed. */
  models: (string | null)[];
}

/** PM-appointed coordinator; every batch uses a fresh conversation. */
export interface PmSecretary {
  id: string;
  parentSessionId: string;
  agentId: string;
  model: string | null;
  effort: string | null;
  status: 'waiting' | 'running' | 'failed';
  /**
   * The batch sessions, in order. Stored states keep this empty (older ones listed them);
   * the task view fills it from the session table.
   */
  sessionIds: string[];
  summary: string | null;
  updatedAt: number;
  usage?: TaskUsage;
  provider?: string;
}

export type WorkStatus =
  | 'queued'
  | 'running'
  | 'awaiting_permission'
  | 'awaiting_children'
  | 'awaiting_pm'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'cancelled';

/** The coordinator's cost and dependency assessment before opening a new conversation. */
export interface PmDispatchPlan {
  workType?: 'implementation' | 'review' | 'specialist';
  reuseWorkId?: string | null;
  sequentialTokens?: number | null;
  parallelTokens?: number | null;
  /** Evidence for estimates, or why an independent trial is useful with insufficient data. */
  estimateBasis?: string;
  /** Concrete delivery benefit over continuing an existing worker. */
  benefit: string;
  /** Expected repeated reading and integration work, and how it is kept bounded. */
  contextCost: string;
  /** Why an existing conversation cannot efficiently own this assignment. */
  reuse: string;
  /** Completed prerequisite job IDs; not a queue of future work. */
  dependencies: string[];
}

/** Latest durable snapshot of a delegated job; transcripts stay in session events. */
export interface PmWork {
  /** PM-owned implementation uses the managed job lifecycle and PM model. */
  executor?: 'pm';
  /** Missing on jobs dispatched before planning was required. */
  plan?: PmDispatchPlan;
  usage?: TaskUsage;
  /** Missing on historical snapshots: the PM is the parent. */
  parentWorkId?: string | null;
  sessionIds?: string[];
  provider?: string;
  reportedModel?: string | null;
  reviewStage?: 'secretary' | 'pm';
  activity?: string | null;
  /** The caller's estimate of the run time in minutes; the watchdog deadline derives from it. */
  expectedMinutes?: number;
  /** Actual time the worker spent running, in milliseconds, excluding waits; sums all turns. */
  runMs?: number;
  /**
   * Deadline budget left in milliseconds. Absent: not started yet; `null`: the deadline was
   * already reported and stays quiet until a new estimate arrives.
   */
  deadlineRemainingMs?: number | null;
  updatedAt?: number;
  observedHead?: string | null;
  id: string;
  parentSessionId: string;
  sessionId: string | null;
  agentId: string;
  model: string | null;
  effort: string | null;
  goal: string;
  acceptance: string;
  scope: string;
  access: 'edit' | 'readOnly';
  /** Absent on older jobs: use the task's shared directory. Branch jobs retain their workspace. */
  workspace?: 'shared' | 'branch';
  branch?: string;
  worktreePath?: string;
  baseCommit?: string;
  /** Repository-relative files or directory prefixes owned by this branch. */
  writePaths?: string[];
  /** Last branch HEAD integrated into its parent's workspace; later edits require integration again. */
  integratedHead?: string;
  integratedInto?: string;
  status: WorkStatus;
  summary: string | null;
  evidence: string | null;
  since: string | null;
  head: string | null;
  execution: 'managed';
}

export interface PmQuestion {
  message: string;
  kind: 'question' | 'spec';
}

/** PM inspection is tied to a concrete HEAD and to all completed child work. */
export interface PmAcceptance {
  head: string;
  architecture: string;
  functionality: string;
  verification: string;
  summary: string;
}

// SPDX-License-Identifier: Apache-2.0
import type { PmConfig } from './pm.js';
import type { AgentRole, TaskAgents } from './agents.js';

export const TASK_STATUSES = [
  'backlog',
  'pending',
  'queued',
  'running',
  'awaiting_permission',
  'waiting_quota',
  'paused_safety',
  'awaiting_approval',
  'review',
  'done',
  'failed',
  'stopped',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/**
 * Statuses worth a notification: the task waits for your answer or your review. `stopped`
 * is left out because only your own stop sets it. The board's notifications and the push to
 * paired phones both use this list.
 */
export const NOTIFY_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'awaiting_permission',
  'awaiting_approval',
  'review',
  'failed',
  'paused_safety',
]);

/**
 * Where a task works. `worktree`: on its own branch in a worktree of its own, merged into
 * the base after review. `base`: directly on the base branch in the repository folder, with
 * no worktree or branch, so its commits land on the base as it goes and nothing is merged.
 */
export type TaskWorkspace = 'worktree' | 'base';

/** Commits after `from` up to and including `to`, as in `git log from..to`. */
export interface CommitSpan {
  from: string;
  to: string;
}

/** Rough task size; selects the default soft context threshold. */
export type TaskSize = 'small' | 'medium' | 'large';

/**
 * Per-task context budget. `softPct`/`hardPct` override the values derived from `size`.
 * Percentages are of the model's context window (0–100).
 */
export interface ContextPolicy {
  size?: TaskSize;
  /**
   * Warning for compaction after successful turns. Defaults to 30; 0 disables automatic
   * compaction. Adapters without compaction support still use the soft/hard limits.
   */
  compactPct?: number;
  /**
   * The PM's own compaction threshold, so its long conversation can compact at a different
   * point than its workers. Absent means `compactPct`; 0 disables compaction for the PM.
   * Changeable at any time: it applies from the PM's next turn.
   */
  pmCompactPct?: number;
  softPct?: number;
  hardPct?: number;
}

export interface PermissionPolicy {
  approvalRules?: import('./permissions.js').TaskApprovalRule[];
  /** Tool rules passed to `--allowedTools`, e.g. `Bash(npm test)`. */
  allowedTools: string[];
}

export interface Task {
  pm: PmConfig;
  id: number;
  title: string;
  /** Optional local translation for display; never replaces the original title. */
  englishTitle?: string;
  /** Validated ASCII slug retained for worktree creation after a restart. */
  branchSlug?: string;
  prompt: string;
  /** Absolute path of the repository the task works on. */
  repoPath: string;
  /** Git ref the task branch starts from, or the branch a `base` task works on. */
  baseRef: string;
  /** Always `null` for a `base` task. */
  branch: string | null;
  /** Where the task's sessions run; the repository folder itself for a `base` task. */
  worktreePath: string | null;
  workspace: TaskWorkspace;
  /**
   * The base's commit where a `base` task's current stretch of work started; its diff and
   * commits count from here. `null` for `worktree` tasks, which count from where their
   * branch left the base.
   */
  startCommit: string | null;
  /**
   * HEAD of the repository folder when a `base` task's latest session there ended. Once the
   * task lets go of the folder its history stops here, so later tasks' commits are not
   * counted as its work. `null` for `worktree` tasks and before the first session.
   */
  endCommit: string | null;
  /**
   * Earlier stretches of a `base` task's work, oldest first. A stretch ends when the task
   * comes back to a folder whose HEAD moved after its last session; empty otherwise.
   */
  priorSpans: CommitSpan[];
  status: TaskStatus;
  /** Shell command the PM runs to verify integrated work; `null` when none was set. */
  verifyCommand: string | null;
  /** What must hold for the work to count as done, agreed with the user; `null` before. */
  acceptance: string | null;
  /** Wait for the user to approve the PM's proposed spec before building; always set now. */
  confirmPlan: boolean;
  /**
   * The task is being planned in Draft: when its criteria are approved it waits as
   * `pending` until the harness picks it, instead of starting at once.
   */
  deferred: boolean;
  /** User-controlled position in the pending queue; null preserves legacy id ordering. */
  queueOrder: number | null;
  contextPolicy: ContextPolicy;
  permission: PermissionPolicy;
  agents: TaskAgents;
  /** Unix ms; set while `status` is `waiting_quota`. */
  resumeAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** A decision the PM needs from the user, with choices to pick from (possibly none). */
export interface PlanQuestion {
  question: string;
  /** Short answers suggested, the recommendation first; empty for open questions. */
  options: string[];
}

/** Outcome of running a task's verify command. */
export interface VerifyResult {
  command: string;
  ok: boolean;
  /** `null` when the command was killed (timeout or stop). */
  exitCode: number | null;
  timedOut: boolean;
  /** Tail of combined stdout and stderr. */
  output: string;
}

/**
 * Stored as the `criteria` event each time the PM proposes the spec (first proposal and
 * every revision). Nothing is changed until the user approves.
 */
export interface CriteriaProposal {
  /** The criteria section of the reply; `null` when the agent did not write one. */
  criteria: string | null;
  /** The agent's whole reply, with its questions for the user. */
  reply: string;
  /** The questions section of the reply, with the options it lists for each. */
  questions: PlanQuestion[];
}

/** Stored as the `criteria_approved` event; the criteria are saved on the task too. */
export interface CriteriaApproval {
  criteria: string;
}

/** Stored as the `merged` event when a task's branch was merged into its base. */
export interface MergeRecord {
  base: string;
  branch: string;
  /** The merge commit on `base`. */
  commit: string;
}

/**
 * Stored as the `merge_conflict` event when the base had conflicting changes: the harness
 * started merging the base into the task's worktree, and its agent resolves `files`.
 */
export interface MergeConflict {
  base: string;
  files: string[];
}

/** Reply to `POST /api/tasks/:id/merge`. */
export type MergeResult =
  ({ status: 'merged' } & MergeRecord) | ({ status: 'conflicts' } & MergeConflict);

export type SessionEndReason =
  'completed' | 'handoff' | 'context_hard_limit' | 'quota' | 'stopped' | 'error' | 'safety_pause';

export interface Session {
  id: string;
  taskId: number;
  role: AgentRole;
  /** Agent profile id the session ran with. */
  agentId: string;
  /** The agent CLI's own id for the session, used to resume it; `null` until it reports one. */
  agentSessionId: string | null;
  startedAt: number;
  endedAt: number | null;
  endReason: SessionEndReason | null;
  /** Tokens in context after the latest model call. */
  contextTokens: number;
  contextWindow: number | null;
}

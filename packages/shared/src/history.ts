// SPDX-License-Identifier: Apache-2.0
import type {
  CriteriaApproval,
  CriteriaProposal,
  MergeConflict,
  MergeRecord,
  Session,
  SessionEndReason,
} from './task.js';
import type { PermissionDecisionRecord, PermissionRequest } from './permissions.js';

/** What a task's current session is doing, while it runs: the PM, or one of its workers. */
export type TaskPhase = 'managing' | 'working';

export interface TaskActivity {
  phase: TaskPhase;
  /** Agent profile running the phase. */
  agentId: string;
}

/** One line of a task's chat with its PM (`GET /api/tasks/:id/chat`), oldest first. */
export type ChatEntry =
  | { kind: 'user'; ts: number; text: string }
  | { kind: 'agent'; ts: number; text: string }
  | { kind: 'end'; ts: number; reason: SessionEndReason };

/** One step of a task's history (`GET /api/tasks/:id/timeline`), oldest first. */
export type TimelineEntry =
  | {
      kind: 'session';
      ts: number;
      session: Session;
      /** The agent's final reply, shortened; `null` while running or when it gave none. */
      summary: string | null;
    }
  | { kind: 'handoff'; ts: number; note: string | null }
  | { kind: 'criteria'; ts: number; proposal: CriteriaProposal }
  | { kind: 'criteria_approved'; ts: number; approval: CriteriaApproval }
  | { kind: 'merge_conflict'; ts: number; conflict: MergeConflict }
  | { kind: 'merged'; ts: number; merge: MergeRecord }
  | { kind: 'permission_request'; ts: number; request: PermissionRequest }
  | { kind: 'permission_decision'; ts: number; decision: PermissionDecisionRecord };

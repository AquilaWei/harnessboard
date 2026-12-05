// SPDX-License-Identifier: Apache-2.0
import type { AgentEvent, AgentRole, Session } from '@harnessboard/shared';
import type { SessionAccess, SessionMcpServer } from './agent.js';

/** Who runs a session, what it is asked, and whether it continues an earlier one. */
export interface SessionPlan {
  role: AgentRole;
  agentId: string;
  /** The PM only reads; workers edit. */
  access: SessionAccess;
  /** Session to continue; `null` starts a new one. */
  resume: Session | null;
  prompt: string;
  /** Model for this session; `null` uses the profile's own. */
  model: string | null;
  /** Reasoning effort for this session; `null` uses the profile's own. */
  effort: string | null;
  /** Directories outside the worktree the session reads; see `SessionSpec`. */
  readableDirs?: string[];
  mcpServers?: Record<string, SessionMcpServer>;
  toolsOnly?: boolean;
  /** Standing instructions for CLIs that take a system prompt; see `SessionSpec`. */
  systemPrompt?: string;
  /** Skip the compaction after this turn (a handoff turn retires the conversation anyway). */
  noCompact?: boolean;
  /** Every transport event of this session, for the watchdog. Not persisted. */
  onEvent?: (event: AgentEvent) => void;
  /** The agent started (`true`) or stopped waiting for a permission answer. */
  onPermission?: (waiting: boolean) => void;
  /** Where the session runs instead of the task's worktree (a worker's own worktree). */
  cwd?: string;
}

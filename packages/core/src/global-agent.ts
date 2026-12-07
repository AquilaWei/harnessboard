// SPDX-License-Identifier: Apache-2.0
import type { TokenCounts } from '@harnessboard/shared';
import type { SessionMcpServer } from './agent.js';
import { cumulativeGrowth } from './token-watch.js';

/**
 * One turn of a global agent (Security, Admin), run by the harness in a read-only session
 * whose only tools are the agent's own.
 */
export interface GlobalAgentRun {
  agentId: string;
  model: string | null;
  effort: string | null;
  prompt: string;
  /** The CLI's session id to continue, or `null` for a new conversation. */
  resume: string | null;
  cwd: string;
  mcpServers: Record<string, SessionMcpServer>;
  /** Compact the conversation once the turn has ended, whatever its size. */
  compactAfter?: boolean;
}

export interface GlobalAgentRunResult {
  /** The turn ended normally. */
  completed: boolean;
  /** Why it did not, for the notice. */
  detail: string | null;
  agentSessionId: string | null;
  contextTokens: number;
  contextWindow: number;
  /** The conversation's usage so far, as the CLI reports it (cumulative), or `null`. */
  usage: TokenCounts | null;
}

export const NO_TOKENS: TokenCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * `total` plus a turn's tokens. The CLI reports the conversation's running total, so only its
 * growth since `before` (the same conversation's previous report) counts.
 */
export function addGrowth(
  total: TokenCounts,
  usage: TokenCounts,
  before: TokenCounts,
): TokenCounts {
  const next = { ...total };
  for (const key of Object.keys(NO_TOKENS) as (keyof TokenCounts)[])
    next[key] += cumulativeGrowth(usage[key], before[key]);
  return next;
}

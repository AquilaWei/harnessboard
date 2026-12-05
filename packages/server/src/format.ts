// SPDX-License-Identifier: Apache-2.0
import type {
  AgentEvent,
  ModelInfo,
  PermissionDecisionRecord,
  PermissionRequest,
  PmWork,
  TaskView,
} from '@harnessboard/shared';
import { formatDuration } from '@harnessboard/shared';
import { t } from './i18n.js';

const STATUS_WIDTH = 13;

export function formatTaskRow(task: TaskView): string {
  const ctx = task.context ? `${task.context.pct.toFixed(1)}%`.padStart(6) : '     -';
  return `${String(task.id).padStart(4)}  ${task.status.padEnd(STATUS_WIDTH)} ${ctx}  ${task.title}`;
}

/**
 * `hb agents --models`: a model's line, then its effort ids (what `--effort` takes) on an
 * indented line when it offers a choice.
 */
export function formatModel(m: ModelInfo): string[] {
  const details = [m.description, m.note && `(${m.note})`, m.more && t('moreModel')];
  const line = `${m.id.padEnd(28)} ${m.name.padEnd(14)} ${details.filter(Boolean).join(' ')}`;
  if (m.efforts.length === 0) return [line.trimEnd()];
  const efforts = m.efforts.map((e) => e.id).join(', ');
  const fallback = m.defaultEffort ? ` ${t('effortDefault', { effort: m.defaultEffort })}` : '';
  return [line.trimEnd(), `  ${t('effortList', { efforts })}${fallback}`];
}

export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

/**
 * One log line per stored or live event, or `null` for events not worth a line.
 * Context updates arrive on every model call, so only whole-percent changes are shown.
 */
export function createEventFormatter(
  window: number,
): (kind: string, data: unknown) => string | null {
  let lastPct = -1;
  return (kind, data) => {
    switch (kind) {
      case 'text':
        return (data as Extract<AgentEvent, { kind: 'text' }>).text;
      case 'tool_use': {
        const e = data as Extract<AgentEvent, { kind: 'tool_use' }>;
        return `  ▸ ${e.name}: ${e.summary}`;
      }
      case 'context': {
        const pct = Math.floor(((data as { tokens: number }).tokens / window) * 100);
        if (pct === lastPct) return null;
        lastPct = pct;
        return `  · context ${pct}%`;
      }
      case 'compact': {
        const e = data as Extract<AgentEvent, { kind: 'compact' }>;
        return `  · compacted ${formatTokens(e.preTokens)} → ${formatTokens(e.postTokens)}`;
      }
      case 'notice':
        return `[harness] ${(data as { message: string }).message}`;
      case 'permission_request': {
        const e = data as PermissionRequest;
        return `  ? ${e.toolName}: ${e.summary} — waiting for permission`;
      }
      case 'permission_decision': {
        const e = data as PermissionDecisionRecord;
        const added = e.rules.length > 0 ? ` (+ ${e.rules.join(', ')})` : '';
        const why = e.message ? `: ${e.message}` : '';
        const who = e.auto
          ? 'allowed by task rules'
          : e.behavior === 'allow'
            ? 'allowed'
            : 'denied';
        return `  ${e.behavior === 'allow' ? '✓' : '✗'} ${e.toolName}: ${who}${added}${why}`;
      }
      case 'init':
        lastPct = -1;
        return `── session ${(data as { sessionId: string }).sessionId} ──`;
      default:
        return null;
    }
  };
}

/** One `hb show` line per managed job: the PM's estimate next to the time actually spent. */
export function formatWorkLine(work: PmWork): string {
  return t('workLine', {
    id: work.id.slice(0, 8),
    status: work.status,
    expected:
      work.expectedMinutes === undefined
        ? t('workNone')
        : formatDuration(work.expectedMinutes * 60_000),
    actual: work.runMs === undefined ? t('workNone') : formatDuration(work.runMs),
    goal: work.goal.replace(/\s+/g, ' ').slice(0, 60),
  });
}

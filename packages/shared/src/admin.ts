// SPDX-License-Identifier: Apache-2.0
import type { SecuritySettings } from './security.js';
import type { TokenCounts } from './usage.js';

/**
 * Which agent profile, model and effort Harnessboard's one global Admin agent runs on.
 * `agentId: null` turns it off: prices keep their last known values, branches keep
 * `hb/<id>`, integrations use the fixed commit message and questions are refused.
 */
export type AdminSettings = SecuritySettings;

/** The kinds of upkeep work the Admin does, one job at a time. */
export type AdminJobKind = 'pricing' | 'naming' | 'commit' | 'question';

/** One finished Admin job, newest last in {@link AdminView.recent}. */
export interface AdminJob {
  ts: number;
  kind: AdminJobKind;
  /** What the job was about, e.g. the provider or the task title. */
  summary: string;
  /** `failed`: the turn failed or the result did not pass validation; `skipped`: Admin was off or unavailable. */
  outcome: 'done' | 'failed' | 'skipped';
  /** The result in one line, or why there is none. */
  detail: string;
}

/**
 * One line of the Admin chat window, oldest first in {@link AdminView.chat}. `error`: the
 * Admin could not answer the question before it, and why.
 */
export interface AdminChatEntry {
  ts: number;
  role: 'user' | 'admin' | 'error';
  text: string;
  /** For an answer: when the task snapshot it is based on was taken (ISO 8601). */
  snapshotAt?: string;
}

/** What the settings page and the Admin chat window show about the Admin. */
export interface AdminView {
  settings: AdminSettings;
  /** The job running now, or `null`. */
  running: { kind: AdminJobKind; summary: string; startedAt: number } | null;
  queued: number;
  recent: AdminJob[];
  /** The chat with the user, kept on the server across restarts. */
  chat: AdminChatEntry[];
  /** Model turns the Admin has run since its data folder was created. */
  jobs: number;
  /** Tokens those turns used, summed over models. */
  tokens: TokenCounts;
}

/** Body of a `POST /api/admin/ask` reply. */
export interface AdminAnswer {
  answer: string;
  /** When the task snapshot the answer is based on was taken (ISO 8601). */
  snapshotAt: string;
}

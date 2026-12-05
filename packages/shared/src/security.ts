// SPDX-License-Identifier: Apache-2.0
import type { TokenCounts } from './usage.js';

/** What Security answers for one permission request. */
export type SecurityVerdict = 'allow' | 'deny' | 'ask_user';

/**
 * Which agent profile, model and effort Harnessboard's one global Security agent runs on.
 * `agentId: null` turns it off: every request the fixed rules do not settle goes to the user.
 */
export interface SecuritySettings {
  agentId: string | null;
  model: string | null;
  effort: string | null;
}

/**
 * A command prefix Security learned. Only Security adds or removes entries; agents and the
 * board only read them. `allow` entries apply to commands without shell operators whose
 * arguments stay inside the task's folders.
 */
export interface SecurityEntry {
  id: string;
  kind: 'allow' | 'deny';
  /** Leading words of a command, e.g. `cargo test`. */
  prefix: string;
  reason: string;
  createdAt: number;
}

/** How one request was settled, newest last in {@link SecurityView.recent}. */
export interface SecurityDecision {
  ts: number;
  taskId: number;
  toolName: string;
  summary: string;
  behavior: SecurityVerdict;
  reason: string;
  /**
   * `floor`: a built-in rule that can not be removed; `list`: a learned entry; `security`:
   * the Security model; `unavailable`: Security could not answer, so the user decides.
   */
  source: 'floor' | 'list' | 'security' | 'unavailable';
}

/** A handoff the outgoing Security conversation wrote for the next one. */
export interface SecurityHandoff {
  ts: number;
  /** Why the conversation was replaced: a settings change or a full context. */
  reason: string;
  from: SecuritySettings;
  file: string;
}

/** What the settings page shows about Security. */
export interface SecurityView {
  settings: SecuritySettings;
  /** Built-in rules, applied before anything else; they can not be removed. */
  floor: string[];
  entries: SecurityEntry[];
  recent: SecurityDecision[];
  handoffs: SecurityHandoff[];
  /** Model calls Security has made since its data folder was created. */
  batches: number;
  /** Tokens those calls used, summed over models. */
  tokens: TokenCounts;
}

/** The built-in rules, as the board lists them. */
export const SECURITY_FLOOR = [
  'Deleting the system or your home directory',
  'Writing to a disk device, or formatting one',
  'Fork bombs',
  'Shutting down or rebooting the machine',
  'Writing to system directories or to ~/.ssh and ~/.claude',
  "Recursive deletes outside the task's folder",
  'Recursive permission changes of the system or your home directory',
  "Writing to Harnessboard's own data: the Security list, the database and the settings",
];

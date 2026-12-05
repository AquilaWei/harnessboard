// SPDX-License-Identifier: Apache-2.0
import type { PmConfig, PmWork, PmQuestion, PmAcceptance } from './pm.js';
import type {
  ContextPolicy,
  CriteriaProposal,
  MergeRecord,
  Session,
  Task,
  TaskStatus,
  TaskWorkspace,
} from './task.js';
import type { TaskActivity } from './history.js';
import type { AgentProvider } from './agents.js';
import type { QuotaInfo } from './events.js';
import type { PermissionRequest } from './permissions.js';
import type { SecuritySettings } from './security.js';
import type { SafetyPause, TokenSpikePolicy, TaskUsage } from './usage.js';

/** Context usage of a task's latest session, as shown in the CLI and web UI. */
export interface ContextView {
  tokens: number;
  window: number;
  pct: number;
  compactPct: number | null;
  softPct: number;
  hardPct: number;
}

/** A task plus the derived fields list views need. */
export interface TaskView extends Task {
  operations?: TaskOperations;
  pmAcceptanceCurrent?: boolean;
  work?: PmWork[];
  pmQuestion?: PmQuestion | null;
  pmAcceptance?: PmAcceptance | null;
  pmUsage?: TaskUsage;
  /** PM activity is distinct from task status while it supervises running children. */
  pmState?: {
    model?: string | null;
    provider: string;
    status: string;
    activity: string | null;
    updatedAt: number | null;
  };
  sessionCount: number;
  latestSessionId: string | null;
  context: ContextView | null;
  /** What the running session is doing; `null` when the task is not running. */
  activity: TaskActivity | null;
  /** The harness's latest message about the task, e.g. why it failed. */
  lastNotice: string | null;
  /** The PM's latest proposed acceptance criteria, until they are approved. */
  criteria: CriteriaProposal | null;
  /** Set once the task's branch was merged into its base. */
  merge: MergeRecord | null;
  /** Tool uses the running session waits on the user to allow or deny, oldest first. */
  permissionRequests: PermissionRequest[];
  /** Tokens, estimated cost and time over all the task's sessions. */
  usage: TaskUsage;
  /** Latest guard evidence while paused; absent for older API clients. */
  safetyPause?: SafetyPause | null;
}

export interface TaskDetail extends TaskView {
  sessions: Session[];
  /** The session `hb open` continues: the PM's latest saved conversation. */
  implementerSessionId?: string | null;
}

/**
 * A task from the retired kanban or Loop workflow (`GET /api/legacy-tasks`). It no longer
 * runs or shows on the board; the user confirms deleting it.
 */
export interface LegacyTask {
  id: number;
  title: string;
  status: TaskStatus;
  repoPath: string;
}

/** The server's version, for showing next to the board's name. */
export interface VersionInfo {
  version: string;
}

/** Reply of `POST /api/pairing`: the one-time code the phone sends to `POST /api/pair`. */
export interface PairingCode {
  code: string;
  /** Epoch ms after which the code is refused. */
  expiresAt: number;
}

/** Reply of `POST /api/pairing`: the code, and the host name the phone opens it on. */
export interface PairingCreated extends PairingCode {
  host: string;
}

/** Reply of `GET /api/pairing/setup`: what the computer needs to let a phone reach it. */
export interface PairingSetup {
  /** This machine's Tailscale name, or `null` when Tailscale is missing or not running. */
  tailscaleHost: string | null;
  /** Why there is no name: `missing` (not installed), `stopped` (service off), `needs-login`. */
  tailscale: 'missing' | 'stopped' | 'needs-login' | 'running';
  /** Whether "Start Tailscale" can fix `stopped` here (Linux, through the system password prompt). */
  canStartTailscale: boolean;
}

/** Reply of `POST /api/pairing/tailscale/start`. */
export interface TailscaleStarted {
  tailscale: PairingSetup['tailscale'];
  /** Where to log in, when Tailscale is waiting for it. */
  loginUrl?: string;
}

/** Body of `POST /api/pair`. */
export interface PairRequest {
  code: string;
  /** What the device list calls the phone, e.g. "Pixel 9". */
  name: string;
}

/**
 * Reply of a passed `POST /api/passkey` or `POST /api/auth/verify`. The web sends `session` in
 * the `x-harnessboard-session` header (`?session=` on `GET /api/events`) and keeps it in page
 * memory only, so opening the board again needs another passkey check.
 */
export interface PasskeySession {
  ok: true;
  session: string;
}

/** Server-wide optional local AI helper; timestamps are Unix milliseconds. */
export interface LocalAiStatus {
  state: 'disabled' | 'missing' | 'idle' | 'running' | 'loading' | 'unloaded' | 'error';
  /** Resolved binary path, null when missing or disabled. */
  command: string | null;
  selectedModel?: string | null;
  loadedModel?: string | null;
  servicePid?: number | null;
  models: Record<string, string>;
  running: { useCase: string; model: string; startedAt: number } | null;
  queued: number;
  lastError: { useCase: string; message: string; at: number } | null;
}

export interface HarnessStatus {
  localAi: LocalAiStatus;
  running: number[];
  /** Latest quota snapshot per provider that has reported one. */
  quotas: Partial<Record<AgentProvider, QuotaInfo>>;
  /** Providers whose quota currently holds back new sessions. */
  quotaPaused: AgentProvider[];
  maxConcurrent: number;
  /** User config file that holds agent profiles; `null` when settings are not saved. */
  configFile: string | null;
}

export interface Settings {
  tokenSpike: TokenSpikePolicy;
  maxConcurrent: number;
  quotaPauseUtilization: number;
  /** Pause levels of single platforms; the others use `quotaPauseUtilization`. */
  quotaPauseByProvider: Partial<Record<AgentProvider, number>>;
  defaultContextPolicy: ContextPolicy;
  /** Tool rules every task may use without asking, on top of its own. */
  allowedTools: string[];
  /** Files with the rules the PM checks the work against; `~` is the home folder. */
  reviewGuidelines: string[];
  /** Host names a paired device may reach the board through; empty for loopback only. */
  remoteHosts: string[];
  /** SHA-256 fingerprints of the Android app builds verified through asset links. */
  androidAppFingerprints: string[];
  /** The profile, model and effort of the global Security agent; `agentId: null` is off. */
  security: SecuritySettings;
}

/** A phone or other remote device paired with the board. */
export interface Device {
  id: number;
  name: string;
  createdAt: number;
  /** Time of the device's last request, or of pairing before it made one. */
  lastSeenAt: number;
}

/** Body of `GET /api/push/key`: the board's VAPID public key, for `PushManager.subscribe`. */
export interface PushKey {
  /** Uncompressed P-256 public key, base64url. */
  publicKey: string;
}

/**
 * Body of `POST /api/push/subscribe`: what `PushSubscription.toJSON()` gives, without the
 * expiration time the board does not use.
 */
export interface PushSubscriptionInfo {
  /** The push service URL the board posts to; always https. */
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/**
 * What a push to a paired phone carries. It passes through the browser vendor's push service, so
 * it holds only what the notification shows: never the diff, the chat or the prompt.
 */
export interface PushPayload {
  taskId: number;
  title: string;
  status: TaskStatus;
}

/** Body of `POST /api/tasks`. */
export interface CreateTaskInput {
  /** The PM's agent and the models its workers may use; omitted builds one from `implementer`. */
  pm?: PmConfig;
  prompt: string;
  /** Any directory inside the target repository. */
  repo: string;
  title?: string;
  baseRef?: string;
  /**
   * Defaults to `worktree`. A `base` task needs `baseRef` checked out in the repository
   * folder when it starts, and only one at a time may work in that folder.
   */
  workspace?: TaskWorkspace;
  /** PM agent profile when `pm` is omitted; defaults to `claude`. */
  implementer?: string;
  /** PM model and reasoning effort when `pm` is omitted; `null` uses the profile's. */
  implementerModel?: string | null;
  implementerEffort?: string | null;
  /** Command the PM runs to verify integrated work; defaults to the project's config file. */
  verifyCommand?: string;
  /** What must hold for the work to count as done; see {@link Task.acceptance}. */
  acceptance?: string;
  size?: ContextPolicy['size'];
  compactPct?: number;
  softPct?: number;
  hardPct?: number;
  allowedTools?: string[];
}

/** One entry of a task's event log (`GET /api/tasks/:id/events`). */
export interface StoredEvent {
  id: number;
  taskId: number;
  sessionId: string | null;
  ts: number;
  kind: string;
  data: unknown;
}

export interface WorktreeDiff {
  /** Unified diff of commits plus uncommitted edits to tracked files. */
  diff: string;
  /** New files git does not track yet; not part of `diff`. */
  untracked: string[];
}

/** Reply to deleting a task; the branch is kept so its commits can still be merged. */
export interface DeletedTask {
  id: number;
  branch: string | null;
}

/** One commit on a task's branch since it left its base. */
export interface CommitInfo {
  hash: string;
  subject: string;
  author: string;
  /** Unix ms of the commit. */
  ts: number;
}

/** Core eligibility shared by presentation and execution; git is rechecked on merge. */
export interface TaskOperations {
  repository?: TaskOperation;
  merge: TaskOperation;
  complete: TaskOperation;
}
export interface TaskOperation {
  visible: boolean;
  enabled: boolean;
  reason: string | null;
}

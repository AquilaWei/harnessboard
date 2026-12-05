// SPDX-License-Identifier: Apache-2.0
import type {
  Settings,
  MergeResult,
  ChatEntry,
  AgentInfo,
  AgentProfile,
  DetectedAgent,
  LegacyTask,
  ModelInfo,
  NewAgentProfile,
  CommitInfo,
  CreateTaskInput,
  DeletedTask,
  PermissionDecision,
  StoredEvent,
  Task,
  TaskDetail,
  TaskView,
  TimelineEntry,
  WorktreeDiff,
} from '@harnessboard/shared';

import type { PricingPreview, PricingProvider, HarnessStatus } from '@harnessboard/shared';
import { CLIENT_HEADER } from './access.js';

export class ServerUnavailableError extends Error {}

/** Thin HTTP client used by the CLI; the server owns all state. */
export class ApiClient {
  constructor(private readonly base: string) {}

  status = () => this.get<HarnessStatus>('/status');
  pricingPreview = (provider: PricingProvider) =>
    this.post<PricingPreview & { id: string }>('/pricing/preview', { provider });
  pricingApply = (id: string) =>
    this.post<{ written: true; file: string }>('/pricing/apply', { id });
  agents = () => this.get<AgentInfo[]>('/agents');
  timeline = (id: number) => this.get<TimelineEntry[]>(`/tasks/${id}/timeline`);
  planFeedback = (id: number, message: string) =>
    this.post<Task>(`/tasks/${id}/plan/feedback`, { message });
  approveCriteria = (id: number, criteria?: string) =>
    this.post<Task>(`/tasks/${id}/criteria/approve`, criteria ? { criteria } : {});
  requestSpecRevision = (id: number, message: string) =>
    this.post<Task>(`/tasks/${id}/spec-revision`, { message });
  listTasks = () => this.get<TaskView[]>('/tasks');
  legacyTasks = () => this.get<LegacyTask[]>('/legacy-tasks');
  deleteLegacyTasks = () => this.send<{ backup: string | null }>('DELETE', '/legacy-tasks');
  getTask = (id: number) => this.get<TaskDetail>(`/tasks/${id}`);
  setRepository = (id: number, repo: string) =>
    this.send<Task>('PUT', `/tasks/${id}/repository`, { repo });
  setPm = (id: number, pm: import('@harnessboard/shared').PmConfig) =>
    this.send<Task>('PUT', `/tasks/${id}/pm`, pm);
  createTask = (input: CreateTaskInput) => this.post<TaskView>('/tasks', input);
  queueTask = (id: number) => this.post<Task>(`/tasks/${id}/queue`);
  planTask = (id: number, message?: string) =>
    this.post<Task>(`/tasks/${id}/plan`, message ? { message } : {});
  pendTask = (id: number) => this.post<Task>(`/tasks/${id}/pend`);
  reorderPending = (id: number, beforeId: number | null) =>
    this.post<Task>(`/tasks/${id}/reorder`, { beforeId });
  toDraft = (id: number) => this.post<Task>(`/tasks/${id}/draft`);
  stopTask = (id: number) => this.post<Task>(`/tasks/${id}/stop`);
  previewCleanup = (id: number) =>
    this.get<import('@harnessboard/shared').CacheCleanup>(`/tasks/${id}/cleanup`);
  cleanupTask = (id: number) =>
    this.post<import('@harnessboard/shared').CacheCleanup>(`/tasks/${id}/cleanup`);
  completeTask = (id: number) => this.post<Task>(`/tasks/${id}/complete`);
  agentModels = (id: string) => this.get<ModelInfo[]>(`/agents/${encodeURIComponent(id)}/models`);
  detectAgents = () => this.get<DetectedAgent[]>('/agents/detect');
  addAgent = (input: NewAgentProfile) => this.post<AgentProfile>('/agents', input);
  settings = () => this.get<Settings>('/settings');
  saveSettings = (patch: Partial<Settings>) => this.send<Settings>('PUT', '/settings', patch);
  mergeTask = (id: number) => this.post<MergeResult>(`/tasks/${id}/merge`);
  answerPermission = (id: number, decision: PermissionDecision) =>
    this.post<Task>(`/tasks/${id}/permission`, decision);
  setAllowedTools = (id: number, rules: string[]) =>
    this.send<Task>('PUT', `/tasks/${id}/allowed-tools`, { rules });
  deleteTask = (id: number) => this.send<DeletedTask>('DELETE', `/tasks/${id}`);
  events = (id: number, after = 0) => this.get<StoredEvent[]>(`/tasks/${id}/events?after=${after}`);
  chat = (id: number) => this.get<ChatEntry[]>(`/tasks/${id}/chat`);
  sendChat = (id: number, message: string) => this.post<Task>(`/tasks/${id}/chat`, { message });
  commits = (id: number) => this.get<CommitInfo[]>(`/tasks/${id}/commits`);
  diff = (id: number) => this.get<WorktreeDiff>(`/tasks/${id}/diff`);

  private async get<T>(path: string): Promise<T> {
    return (await this.request(path)).json() as Promise<T>;
  }

  private post<T>(path: string, body?: unknown): Promise<T> {
    return this.send<T>('POST', path, body);
  }

  private async send<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.request(path, {
      method,
      headers: { 'content-type': 'application/json', [CLIENT_HEADER]: 'cli' },
      body: body === undefined ? null : JSON.stringify(body),
    });
    return res.json() as Promise<T>;
  }

  /** Throws {@link ServerUnavailableError} when nothing listens, or the API's error text. */
  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${this.base}/api${path}`, init);
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      throw new ServerUnavailableError(this.base);
    }
    if (!res.ok) {
      const text = await res.text();
      let message = text;
      try {
        message = (JSON.parse(text) as { error?: string }).error ?? text;
      } catch {
        // plain-text error body; use it as is
      }
      throw new Error(message);
    }
    return res;
  }
}

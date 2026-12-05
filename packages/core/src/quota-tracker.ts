// SPDX-License-Identifier: Apache-2.0
import { AGENT_PROVIDERS, quotaPauseLevel } from '@harnessboard/shared';
import type { AgentProvider, HarnessEvent, QuotaInfo } from '@harnessboard/shared';
import type { AgentAdapter } from './agent.js';
import type { AgentRegistry } from './agent-registry.js';
import type { HarnessConfig } from './config.js';
import { isQuotaLimited } from './runner.js';
import { quotaBlocks } from './scheduler.js';
import type { Store } from './store.js';

/** How often usage that CLIs record themselves (rather than report) is read again. */
const QUOTA_READ_MS = 60_000;

/**
 * The latest quota reading of each platform, and the running sessions to stop when one
 * reaches its pause level. Readings come from agents as they run, or from the CLIs' own
 * records for CLIs that do not report them (Codex).
 */
export class QuotaTracker {
  private readonly quotas = new Map<AgentProvider, QuotaInfo>();
  /** Running sessions the pause level stops, by session id, with the platform they use. */
  private readonly stops = new Map<string, { provider: AgentProvider; stop: () => void }>();
  private readAt = 0;

  /** Restores the last stored readings, so a restart does not forget a nearly used-up window. */
  constructor(
    private readonly config: HarnessConfig,
    private readonly agents: AgentRegistry,
    private readonly emit: (event: HarnessEvent) => void,
    store: Store,
  ) {
    for (const provider of AGENT_PROVIDERS) {
      const event = store.lastAgentEvent('quota', this.profilesOf(provider));
      const quota = (event?.data as { quota?: QuotaInfo } | undefined)?.quota;
      if (quota) this.quotas.set(provider, quota);
    }
  }

  get(provider: AgentProvider): QuotaInfo | null {
    return this.quotas.get(provider) ?? null;
  }

  /** Every platform's latest reading, as the board shows them. */
  all(): Partial<Record<AgentProvider, QuotaInfo>> {
    return Object.fromEntries(this.quotas);
  }

  /** Stores a reading without acting on it; see {@link pauseOver}. */
  set(provider: AgentProvider, quota: QuotaInfo): void {
    this.quotas.set(provider, quota);
  }

  /** Whether `quota` says nothing the last reading did not. */
  unchanged(provider: AgentProvider, quota: QuotaInfo): boolean {
    return JSON.stringify(this.quotas.get(provider)) === JSON.stringify(quota);
  }

  blocked(provider: AgentProvider, now: number): boolean {
    return quotaBlocks(this.get(provider), now, quotaPauseLevel(this.config, provider));
  }

  /** The agent profile's platform is out of quota; never for an unknown profile. */
  agentBlocked(agentId: string, now: number): boolean {
    const profile = this.config.agents[agentId];
    return profile !== undefined && this.blocked(profile.provider, now);
  }

  /**
   * Stops the platform's running sessions once its latest usage reaches the pause level.
   * Past the limit itself the CLI ends them with the platform's own error and reset time.
   */
  pauseOver(provider: AgentProvider, now: number): void {
    if (isQuotaLimited(this.get(provider)) || !this.blocked(provider, now)) return;
    for (const session of this.stops.values()) {
      if (session.provider === provider) session.stop();
    }
  }

  /**
   * Has `stop` called when the platform reaches its pause level while the session runs,
   * including at once if it already has (quota may change while a session is prepared).
   */
  watch(sessionId: string, provider: AgentProvider, stop: () => void): void {
    this.stops.set(sessionId, { provider, stop });
    this.pauseOver(provider, Math.max(Date.now(), this.readAt));
  }

  unwatch(sessionId: string): void {
    this.stops.delete(sessionId);
  }

  /** Whether the CLIs' own records are due to be read again. */
  readDue(now: number): boolean {
    return now - this.readAt >= QUOTA_READ_MS;
  }

  /**
   * Reads usage from the records of CLIs that keep it there instead of reporting it while
   * they run (Codex), so it shows and pauses sessions like Claude Code's. Usage the user ran
   * up outside Harnessboard counts too.
   */
  async readAll(now: number): Promise<void> {
    this.readAt = now;
    for (const provider of AGENT_PROVIDERS) {
      const agentId = this.profilesOf(provider)[0];
      const adapter = agentId ? this.agents.adapterFor(agentId) : null;
      if (adapter) await this.read(provider, adapter);
    }
  }

  /** The provider's usage from its records, also shown on the board; `null` when unknown. */
  async read(provider: AgentProvider, adapter: AgentAdapter): Promise<QuotaInfo | null> {
    if (!adapter.readQuota) return null;
    try {
      const quota = await adapter.readQuota();
      if (!quota) return null;
      this.quotas.set(provider, quota);
      this.emit({ type: 'quota', provider, quota });
      this.pauseOver(provider, Math.max(Date.now(), this.readAt));
      return quota;
    } catch {
      return null; // its records could not be read this time; the last reading stays
    }
  }

  /**
   * Records a refusal whose usage figures do not show it, so the platform counts as out of
   * quota until the reading's reset, or the retry interval when it has none still ahead. A
   * reading taken before the refusal (Codex writes one per model call) still says requests
   * are allowed, and a PM task would otherwise be started again at once, only to be refused
   * again.
   */
  refused(provider: AgentProvider, reading: QuotaInfo | null): QuotaInfo {
    const now = Date.now();
    const quota: QuotaInfo = {
      fiveHourUtilization: null,
      sevenDayUtilization: null,
      fiveHourResetsAt: null,
      sevenDayResetsAt: null,
      ...reading,
      status: 'rejected',
      resetsAt:
        reading?.resetsAt && reading.resetsAt > now
          ? reading.resetsAt
          : now + this.config.quotaRetryMinutes * 60_000,
    };
    this.quotas.set(provider, quota);
    this.emit({ type: 'quota', provider, quota });
    return quota;
  }

  private profilesOf(provider: AgentProvider): string[] {
    return Object.entries(this.config.agents)
      .filter(([, profile]) => profile.provider === provider)
      .map(([id]) => id);
  }
}

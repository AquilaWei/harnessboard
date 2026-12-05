// SPDX-License-Identifier: Apache-2.0
import {
  AGENT_PROVIDERS,
  DEFAULT_COMMANDS,
  isEffortId,
  isModelId,
  isProfileId,
} from '@harnessboard/shared';
import type {
  AgentEffortUpdate,
  AgentInfo,
  AgentProfile,
  AgentProvider,
  DetectedAgent,
  ModelInfo,
  NewAgentProfile,
} from '@harnessboard/shared';
import type { AgentAdapter } from './agent.js';
import { saveUserAgent, saveUserAgentEffort, validate, withEffort } from './config.js';
import type { HarnessConfig } from './config.js';
import { probe } from './process.js';
import { createAdapter } from './providers.js';
import type { AdapterFactory } from './providers.js';

/** How long a profile's model list is reused before its CLI is asked again. */
const MODELS_TTL_MS = 10 * 60_000;

/**
 * The configured agent profiles and their adapters: finds installed CLIs, adds profiles,
 * changes their effort and lists their models. Changes are saved to the user config file
 * when one is given, and take effect in `config` at once.
 */
export class AgentRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();
  private readonly modelLists = new Map<string, { at: number; models: ModelInfo[] }>();

  constructor(
    private readonly config: HarnessConfig,
    /** Where profile changes are saved; `null` keeps them in memory (tests). */
    private readonly settingsFile: string | null,
    private readonly adapterFactory: AdapterFactory = createAdapter,
    /** Commands {@link detectAgents} looks for; tests point them at fake CLIs. */
    private readonly detectCommands: Record<AgentProvider, string> = DEFAULT_COMMANDS,
  ) {}

  /** The adapter for an agent profile. Throws when the profile is not configured. */
  adapterFor(agentId: string): AgentAdapter {
    let adapter = this.adapters.get(agentId);
    if (!adapter) {
      const profile = this.config.agents[agentId];
      if (!profile) throw new Error(`agent profile "${agentId}" is not configured`);
      adapter = this.adapterFactory(profile);
      this.adapters.set(agentId, adapter);
    }
    return adapter;
  }

  /** Runs every profile's version command; a profile whose CLI fails is reported, not thrown. */
  async probeAgents(): Promise<AgentInfo[]> {
    return Promise.all(
      Object.entries(this.config.agents).map(async ([id, profile]) => {
        const adapter = this.adapterFor(id);
        try {
          const version = await probe(adapter.command, adapter.versionArgs);
          return { id, profile, ok: true, version, error: null };
        } catch (err) {
          return { id, profile, ok: false, version: null, error: (err as Error).message };
        }
      }),
    );
  }

  /**
   * Looks for each provider's CLI under its usual command and reports the ones that run,
   * with the profile already using it, if any. A CLI that is missing or fails is left out.
   */
  async detectAgents(): Promise<DetectedAgent[]> {
    const found = await Promise.all(
      AGENT_PROVIDERS.map(async (provider): Promise<DetectedAgent | null> => {
        const command = this.detectCommands[provider];
        const adapter = this.adapterFactory({ provider, command, model: null });
        try {
          const version = await probe(adapter.command, adapter.versionArgs);
          const profile = Object.entries(this.config.agents).find(
            ([, p]) => p.provider === provider && p.command === command,
          );
          return { provider, command, version, profileId: profile?.[0] ?? null };
        } catch {
          return null; // not installed here: nothing to offer
        }
      }),
    );
    return found.filter((agent) => agent !== null);
  }

  /**
   * Adds an agent profile and saves it to the user config file, so it can be picked for
   * tasks at once. Throws when the id is invalid or taken, the provider is unknown, the
   * command is empty, or the model or effort is not valid; nothing changes then.
   */
  addAgent(input: NewAgentProfile): AgentProfile {
    // Input comes from HTTP as well, so its field types are checked rather than trusted.
    const { id, provider } = input;
    if (typeof id !== 'string' || !isProfileId(id)) {
      throw new Error(`invalid agent profile id: ${JSON.stringify(id)}`);
    }
    if (this.config.agents[id]) throw new Error(`agent profile "${id}" already exists`);
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    const model = typeof input.model === 'string' ? input.model.trim() || null : null;
    if (model !== null && !isModelId(model)) {
      throw new Error(`invalid model id: ${JSON.stringify(model)}`);
    }
    const effort = effortOrNull(input.effort);
    const profile: AgentProfile = { provider, command, model, ...(effort ? { effort } : {}) };
    validate({ ...this.config, agents: { ...this.config.agents, [id]: profile } });
    this.config.agents[id] = profile;
    if (this.settingsFile) saveUserAgent(id, profile, this.settingsFile);
    return profile;
  }

  /**
   * Sets or (with `null`) removes a profile's default reasoning effort and saves it to the
   * user config file; sessions started from then on use it. Throws when the profile is not
   * configured or the effort is not an effort id; nothing changes then.
   */
  setAgentEffort(agentId: string, update: AgentEffortUpdate): AgentProfile {
    const current = this.config.agents[agentId];
    if (!current) throw new Error(`agent profile "${agentId}" is not configured`);
    const effort = effortOrNull(update.effort);
    const profile = withEffort(current, effort);
    this.config.agents[agentId] = profile;
    if (this.settingsFile) saveUserAgentEffort(agentId, effort, profile, this.settingsFile);
    return profile;
  }

  /**
   * The models an agent profile's CLI offers, cached for {@link MODELS_TTL_MS} because
   * listing them may start the CLI. Empty when the CLI can not list them or listing fails;
   * a model id can still be typed then. Throws when the profile is not configured.
   */
  async models(agentId: string): Promise<ModelInfo[]> {
    const adapter = this.adapterFor(agentId);
    const cached = this.modelLists.get(agentId);
    if (cached && cached.at > Date.now() - MODELS_TTL_MS) return cached.models;
    let models: ModelInfo[] = [];
    try {
      models = (await adapter.listModels?.()) ?? [];
    } catch {
      // An older CLI without a model catalog: the picker offers typing an id instead.
    }
    // The board offers an effort only from this list, so a CLI that ignores it offers none.
    if (!adapter.capabilities.effort) {
      models = models.map((m) => ({ ...m, efforts: [], defaultEffort: null }));
    }
    this.modelLists.set(agentId, { at: Date.now(), models });
    return models;
  }
}

/** A trimmed model id, or `null` for empty; throws on anything that is not a model id. */
export function modelOrNull(model: string | null | undefined): string | null {
  const trimmed = model?.trim();
  if (!trimmed) return null;
  if (!isModelId(trimmed)) {
    throw new Error(`"${trimmed}" is not a model id; use e.g. opus, sonnet or claude-opus-5-5`);
  }
  return trimmed;
}

/** A trimmed effort level, or `null` for empty; throws on anything that is not one. */
export function effortOrNull(effort: string | null | undefined): string | null {
  const trimmed = effort?.trim();
  if (!trimmed) return null;
  if (!isEffortId(trimmed)) {
    throw new Error(`"${trimmed}" is not a reasoning effort; use e.g. low, medium or high`);
  }
  return trimmed;
}

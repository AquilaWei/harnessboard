// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import envPaths from 'env-paths';
import {
  AGENT_PROVIDERS,
  APP_NAME,
  ENV_PREFIX,
  PROJECT_CONFIG_FILE,
  assertToolRules,
  isEffortId,
  isModelId,
  resolveThresholds,
} from '@harnessboard/shared';
import type { LocalAiConfig } from './localai.js';
import { MAX_EXPECTED_MINUTES, WATCHDOG_DEFAULTS } from './watchdog.js';
import type { WatchdogSettings } from './watchdog.js';
import type {
  AgentProfile,
  AgentProvider,
  ContextPolicy,
  SecuritySettings,
  TokenSpikePolicy,
} from '@harnessboard/shared';

export interface HarnessConfig {
  tokenSpike: TokenSpikePolicy;
  /** Holds the database and task worktrees. */
  dataDir: string;
  /** Agent profiles by id. `claude` always exists and implements tasks by default. */
  agents: Record<string, AgentProfile>;
  port: number;
  maxConcurrent: number;
  /** 0–1; at or above this five-hour usage no session starts and running ones stop. */
  quotaPauseUtilization: number;
  /** The same per platform, for those that should pause at another level. */
  quotaPauseByProvider: Partial<Record<AgentProvider, number>>;
  /** Used until the agent reports the real window for a model. */
  fallbackContextWindow: number;
  /** Retry interval when a quota error carries no reset time. */
  quotaRetryMinutes: number;
  /** A PM integration's verify run that takes longer is killed and counts as failed. */
  verifyTimeoutMinutes: number;
  /** Applied to new tasks before project and per-task settings. */
  defaultContextPolicy: ContextPolicy;
  /** Tool rules every task's sessions may use without asking, on top of the task's own. */
  allowedTools: string[];
  /**
   * Text files (for example a coding-standards skill) whose rules every reviewer checks the
   * work against. Read at each review, so edits apply to the next one; `~` is the home folder.
   */
  reviewGuidelines: string[];
  /**
   * Host names (for example a Tailscale `*.ts.net` name) a paired device may reach the board
   * through. Empty means the board answers loopback requests only.
   */
  remoteHosts: string[];
  /**
   * SHA-256 signing certificate fingerprints (`AB:CD:…`, 32 bytes) of the Android app builds
   * whose Trusted Web Activity may open the board without a URL bar; served in
   * `/.well-known/assetlinks.json`. Empty means no app is verified.
   */
  androidAppFingerprints: string[];
  /** Optional shared local model service (`localai serve`); off unless enabled. */
  localAi: LocalAiConfig;
  /** PM workflow: when a running worker counts as stuck. No model is involved. */
  pmWatchdog: WatchdogSettings;
  /** PM workflow: how worker results that arrive together are grouped into one PM turn. */
  pmCoalescing: CoalescingSettings;
  /** The global Security agent that decides permission requests the fixed rules do not. */
  security: SecuritySettings;
}

/** Grouping of worker events while two or more managed workers run. */
export interface CoalescingSettings {
  /** Longest an event waits for others, in seconds; 0 turns grouping off. */
  maxDelaySeconds: number;
  /** A batch starts once this many events wait, or the number of running workers if fewer. */
  thresholdCap: number;
}

/** Settings the web UI may change at runtime; they are saved to the user config file. */
export type EditableSettings = Pick<
  HarnessConfig,
  | 'tokenSpike'
  | 'maxConcurrent'
  | 'quotaPauseUtilization'
  | 'quotaPauseByProvider'
  | 'defaultContextPolicy'
  | 'allowedTools'
  | 'reviewGuidelines'
  | 'remoteHosts'
  | 'androidAppFingerprints'
  | 'security'
>;
export const EDITABLE_SETTINGS = [
  'tokenSpike',
  'maxConcurrent',
  'quotaPauseUtilization',
  'quotaPauseByProvider',
  'defaultContextPolicy',
  'allowedTools',
  'reviewGuidelines',
  'remoteHosts',
  'androidAppFingerprints',
  'security',
] as const;

/** A SHA-256 certificate fingerprint as `keytool` prints it: 32 hex bytes joined by colons. */
const FINGERPRINT = /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/i;

/** Profile every config has; tasks use it unless they name another implementer. */
export const DEFAULT_AGENT = 'claude';

/** Defaults a repository can set in its `.harnessboard.json`. */
export interface ProjectConfig {
  baseRef?: string;
  allowedTools?: string[];
  contextPolicy?: ContextPolicy;
  /** Default verify command for loop tasks in this repository. */
  verifyCommand?: string;
}

type Env = Record<string, string | undefined>;

/** The built-in profiles, before the config file or the environment change them. */
function defaultAgents(): Record<string, AgentProfile> {
  return { [DEFAULT_AGENT]: { provider: 'claude-code', command: 'claude', model: null } };
}

export function defaultConfig(env: Env = process.env): HarnessConfig {
  const paths = envPaths(APP_NAME, { suffix: '' });
  return {
    dataDir: env[`${ENV_PREFIX}HOME`] ?? paths.data,
    agents: defaultAgents(),
    port: 4317,
    maxConcurrent: 1,
    tokenSpike: { enabled: true, windowSeconds: 60, maxTokens: 100_000 },
    quotaPauseUtilization: 0.95,
    quotaPauseByProvider: {},
    fallbackContextWindow: 200_000,
    quotaRetryMinutes: 15,
    verifyTimeoutMinutes: 10,
    defaultContextPolicy: { size: 'medium' },
    allowedTools: [],
    reviewGuidelines: [],
    remoteHosts: [],
    // TODO: docs/plans/android-app.md "After the release key exists" - add the release key's
    // public fingerprint once the user has created the key; CI prints it with each signed APK.
    androidAppFingerprints: [],
    localAi: {
      enabled: false,
      command: null,
      models: { pricing: 'gpt-oss-20b', slug: 'mellum2.1', commit: 'lfm2.5' },
    },
    pmWatchdog: { ...WATCHDOG_DEFAULTS },
    pmCoalescing: { maxDelaySeconds: 20, thresholdCap: 3 },
    // The CLI's own default model: no model is chosen for the user.
    security: { agentId: DEFAULT_AGENT, model: null, effort: null },
  };
}

/**
 * Location of the per-user config file: inside `HARNESSBOARD_HOME` when it is set, so a
 * separate home (for example a test instance) never reads or changes the user's settings;
 * otherwise in this platform's config folder.
 */
export function userConfigFile(env: Env = process.env): string {
  const home = env[`${ENV_PREFIX}HOME`];
  if (home) return path.join(home, 'config.json');
  return path.join(envPaths(APP_NAME, { suffix: '' }).config, 'config.json');
}

/**
 * Builds the effective config: defaults < user config file < environment < overrides.
 * Throws when a config file exists but is not valid JSON, or a numeric value is invalid;
 * a missing user config file is fine.
 */
export function loadConfig(
  options: { env?: Env; overrides?: Partial<HarnessConfig>; configFile?: string } = {},
): HarnessConfig {
  const env = options.env ?? process.env;
  const fromFile = readJsonIfExists(options.configFile ?? userConfigFile(env)) as
    Partial<HarnessConfig> | undefined;
  const defaults = defaultConfig(env);
  // Profiles merge by id so a file that only adds a profile keeps the default `claude`.
  const fromUser: HarnessConfig = {
    ...defaults,
    ...fromFile,
    agents: { ...defaults.agents, ...supportedProfiles(fromFile?.agents) },
    // Nested like agents: a file that only enables local AI keeps the default models.
    localAi: {
      ...defaults.localAi,
      ...fromFile?.localAi,
      models: { ...defaults.localAi.models, ...fromFile?.localAi?.models },
    },
    pmWatchdog: { ...defaults.pmWatchdog, ...fromFile?.pmWatchdog },
    pmCoalescing: { ...defaults.pmCoalescing, ...fromFile?.pmCoalescing },
    security: { ...defaults.security, ...fromFile?.security },
  };
  applyEnv(fromUser, env);
  const merged: HarnessConfig = {
    ...fromUser,
    ...options.overrides,
    agents: { ...fromUser.agents, ...options.overrides?.agents },
  };
  validate(merged);
  return merged;
}

/**
 * The profiles of a user config file without those for CLIs Harnessboard no longer drives
 * (the Gemini CLI was retired), so an old file still loads; each one dropped is reported.
 */
function supportedProfiles(
  agents: Record<string, AgentProfile> | undefined,
): Record<string, AgentProfile> {
  const kept: Record<string, AgentProfile> = {};
  for (const [id, profile] of Object.entries(agents ?? {})) {
    if ((profile.provider as string) === 'gemini') {
      console.warn(`Ignoring agent profile "${id}": the Gemini CLI is no longer supported.`);
    } else {
      kept[id] = profile;
    }
  }
  return kept;
}

/** Reads `.harnessboard.json` from a repository root; empty when absent. */
export function loadProjectConfig(repoPath: string): ProjectConfig {
  return (readJsonIfExists(path.join(repoPath, PROJECT_CONFIG_FILE)) as ProjectConfig) ?? {};
}

/**
 * Merges `patch` into the user config file, keeping keys it does not mention.
 * Environment variables still take precedence on the next start.
 */
export function saveUserConfig(patch: Partial<HarnessConfig>, file = userConfigFile()): void {
  const current = (readJsonIfExists(file) as Partial<HarnessConfig> | undefined) ?? {};
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ ...current, ...patch }, null, 2) + '\n');
}

/**
 * Adds or replaces one agent profile in the user config file, keeping the other profiles
 * and keys it holds. Only the file's own profiles are written, so defaults and environment
 * overrides never end up saved there.
 */
export function saveUserAgent(id: string, profile: AgentProfile, file = userConfigFile()): void {
  const current = (readJsonIfExists(file) as Partial<HarnessConfig> | undefined) ?? {};
  saveUserConfig({ agents: { ...current.agents, [id]: profile } }, file);
}

/**
 * Sets or (with `null`) removes one profile's `effort` in the user config file, keeping the
 * profile's other keys as the file has them. A profile the file does not hold yet is written
 * from its built-in default (the default `claude`), so environment overrides such as
 * `HARNESSBOARD_MODEL` never end up saved; `profile`, the one in effect, is the last resort
 * for a profile that is neither in the file nor built in.
 */
export function saveUserAgentEffort(
  id: string,
  effort: string | null,
  profile: AgentProfile,
  file = userConfigFile(),
): void {
  const current = (readJsonIfExists(file) as Partial<HarnessConfig> | undefined) ?? {};
  const base = current.agents?.[id] ?? defaultAgents()[id] ?? profile;
  saveUserAgent(id, withEffort(base, effort), file);
}

/** `profile` with `effort` as its default effort, or without one for `null`. */
export function withEffort(profile: AgentProfile, effort: string | null): AgentProfile {
  const copy = { ...profile };
  delete copy.effort;
  return effort ? { ...copy, effort } : copy;
}

/** Environment variables override the file; `CLAUDE_PATH` and `MODEL` apply to `claude`. */
function applyEnv(config: HarnessConfig, env: Env): void {
  const get = (name: string) => env[`${ENV_PREFIX}${name}`];
  const claude = config.agents[DEFAULT_AGENT];
  const command = get('CLAUDE_PATH');
  const model = get('MODEL');
  if (claude && (command || model)) {
    config.agents[DEFAULT_AGENT] = {
      ...claude,
      ...(command ? { command } : {}),
      ...(model ? { model } : {}),
    };
  }
  const port = get('PORT');
  if (port) config.port = Number(port);
  const maxConcurrent = get('MAX_CONCURRENT');
  if (maxConcurrent) config.maxConcurrent = Number(maxConcurrent);
}

/** Throws when a value is out of range; used for loaded config and runtime edits alike. */
export function validate(config: HarnessConfig): void {
  const spike = config.tokenSpike;
  if (
    !spike ||
    typeof spike.enabled !== 'boolean' ||
    !Number.isSafeInteger(spike.windowSeconds) ||
    spike.windowSeconds <= 0 ||
    !Number.isSafeInteger(spike.maxTokens) ||
    spike.maxTokens <= 0
  ) {
    throw new Error(
      'config tokenSpike requires enabled and positive integer windowSeconds/maxTokens',
    );
  }
  const positiveInts: (keyof HarnessConfig)[] = [
    'port',
    'maxConcurrent',
    'fallbackContextWindow',
    'quotaRetryMinutes',
    'verifyTimeoutMinutes',
  ];
  for (const key of positiveInts) {
    const value = config[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      throw new Error(`config ${key} must be a positive integer, got ${String(value)}`);
    }
  }
  if (!(config.quotaPauseUtilization > 0 && config.quotaPauseUtilization <= 1)) {
    throw new Error('config quotaPauseUtilization must be in (0, 1]');
  }
  const byProvider = config.quotaPauseByProvider;
  if (typeof byProvider !== 'object' || byProvider === null || Array.isArray(byProvider)) {
    throw new Error('config quotaPauseByProvider must map platforms to pause levels');
  }
  for (const [provider, level] of Object.entries(byProvider)) {
    if (!(AGENT_PROVIDERS as readonly string[]).includes(provider)) {
      throw new Error(
        `config quotaPauseByProvider has unknown platform "${provider}"; use ${AGENT_PROVIDERS.join(', ')}`,
      );
    }
    if (!(typeof level === 'number' && level > 0 && level <= 1)) {
      throw new Error(`config quotaPauseByProvider.${provider} must be in (0, 1]`);
    }
  }
  resolveThresholds(config.defaultContextPolicy);
  if (!Array.isArray(config.allowedTools)) throw new Error('config allowedTools must be a list');
  assertToolRules(config.allowedTools);
  if (
    !Array.isArray(config.reviewGuidelines) ||
    !config.reviewGuidelines.every((f) => typeof f === 'string' && f.trim() !== '')
  ) {
    throw new Error('config reviewGuidelines must be a list of file paths');
  }
  if (
    !Array.isArray(config.remoteHosts) ||
    !config.remoteHosts.every((h) => typeof h === 'string' && h.trim() !== '')
  ) {
    throw new Error('config remoteHosts must be a list of host names');
  }
  if (
    !Array.isArray(config.androidAppFingerprints) ||
    !config.androidAppFingerprints.every((f) => typeof f === 'string' && FINGERPRINT.test(f))
  ) {
    throw new Error(
      'config androidAppFingerprints must be a list of SHA-256 fingerprints (32 hex bytes separated by colons)',
    );
  }
  validateLocalAi(config.localAi);
  validatePmTuning(config);
  validateSecurity(config);
  if (!config.agents[DEFAULT_AGENT]) {
    throw new Error(`config agents must include "${DEFAULT_AGENT}"`);
  }
  for (const [id, profile] of Object.entries(config.agents)) {
    if (!(AGENT_PROVIDERS as readonly string[]).includes(profile.provider)) {
      throw new Error(
        `config agents.${id}.provider must be one of ${AGENT_PROVIDERS.join(', ')}, got ${String(profile.provider)}`,
      );
    }
    if (typeof profile.command !== 'string' || profile.command === '') {
      throw new Error(`config agents.${id}.command must be a non-empty string`);
    }
    if (profile.sandbox !== undefined && profile.sandbox !== 'docker') {
      throw new Error(`config agents.${id}.sandbox must be "docker" or absent`);
    }
    if (
      profile.sandbox === 'docker' &&
      (typeof profile.sandboxImage !== 'string' || profile.sandboxImage.trim() === '')
    ) {
      throw new Error(`config agents.${id}.sandboxImage must name an image for the sandbox`);
    }
    if (
      profile.effort !== undefined &&
      (typeof profile.effort !== 'string' || !isEffortId(profile.effort))
    ) {
      throw new Error(
        `config agents.${id}.effort must be a reasoning effort such as "high", got ${JSON.stringify(profile.effort)}`,
      );
    }
  }
}

function validateSecurity({ security, agents }: HarnessConfig): void {
  const { agentId, model, effort } = security ?? {};
  if (agentId !== null && (typeof agentId !== 'string' || !agents[agentId]))
    throw new Error('config security.agentId must name an agent profile, or be null for off');
  if (agentId && agents[agentId]!.sandbox === 'docker')
    throw new Error('config security.agentId must name a profile that runs without a sandbox');
  if (model !== null && (typeof model !== 'string' || !isModelId(model)))
    throw new Error('config security.model must be a model id or null');
  if (effort !== null && (typeof effort !== 'string' || !isEffortId(effort)))
    throw new Error('config security.effort must be a reasoning effort or null');
}

function validatePmTuning({ pmWatchdog: w, pmCoalescing: c }: HarnessConfig): void {
  const positive = (value: unknown, max: number): boolean =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= max;
  const count = (value: unknown): boolean => Number.isInteger(value) && (value as number) >= 1;
  if (
    !positive(w?.deadlineMultiplier, 100) ||
    !positive(w?.defaultMinutes, MAX_EXPECTED_MINUTES) ||
    !positive(w?.idleMinutes, MAX_EXPECTED_MINUTES) ||
    !count(w?.repeatedCallLimit) ||
    !count(w?.environmentRepeatLimit)
  ) {
    throw new Error(
      `config pmWatchdog needs positive deadlineMultiplier (≤100), defaultMinutes and idleMinutes (≤${MAX_EXPECTED_MINUTES}), and whole-number repeatedCallLimit and environmentRepeatLimit (≥1)`,
    );
  }
  if (
    typeof c?.maxDelaySeconds !== 'number' ||
    !Number.isFinite(c.maxDelaySeconds) ||
    c.maxDelaySeconds < 0 ||
    c.maxDelaySeconds > 3600 ||
    !count(c.thresholdCap)
  ) {
    throw new Error(
      'config pmCoalescing needs maxDelaySeconds from 0 (off) to 3600 and a whole-number thresholdCap ≥1',
    );
  }
}

function validateLocalAi(localAi: LocalAiConfig): void {
  if (typeof localAi?.enabled !== 'boolean')
    throw new Error('config localAi.enabled must be true or false');
  if (localAi.command !== null && (typeof localAi.command !== 'string' || localAi.command === '')) {
    throw new Error('config localAi.command must be a binary path or null');
  }
  if (
    localAi.selectedModel != null &&
    (typeof localAi.selectedModel !== 'string' || !localAi.selectedModel.trim())
  )
    throw new Error('config localAi.selectedModel must be a model name or null');
  for (const [useCase, model] of Object.entries(localAi.models ?? {})) {
    if (typeof model !== 'string' || model.trim() === '') {
      throw new Error(`config localAi.models.${useCase} must be a model name`);
    }
  }
}

function readJsonIfExists(file: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid JSON in ${file}: ${(err as Error).message}`);
  }
}

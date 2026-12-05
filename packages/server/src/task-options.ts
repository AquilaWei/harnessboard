// SPDX-License-Identifier: Apache-2.0
import { InvalidArgumentError, Option } from 'commander';
import type { Command } from 'commander';
import {
  AGENT_PROVIDERS,
  DEFAULT_PRESET,
  PERMISSION_PRESETS,
  definedOnly,
  presetRules,
} from '@harnessboard/shared';
import type {
  AgentProvider,
  CreateTaskInput,
  DetectedAgent,
  NewAgentProfile,
  TaskSize,
} from '@harnessboard/shared';

/** The parsed options of {@link withTaskOptions}. */
export interface AddOptions {
  pm?: string;
  pmModel?: string;
  pmEffort?: string;
  worker?: string[];
  repo: string;
  criteria?: string;
  verify?: string;
  title?: string;
  base?: string;
  onBase?: boolean;
  size?: TaskSize;
  compact?: number;
  soft?: number;
  hard?: number;
  preset?: string[];
  allow?: string[];
}

/** Options of `hb add`. */
export function withTaskOptions(command: Command): Command {
  return command
    .option('--pm <profile>', 'PM profile (default: claude)')
    .option('--pm-model <model>', 'PM model')
    .option('--pm-effort <level>', 'PM reasoning effort')
    .option('--worker <profile:model...>', 'permitted workers; omit :model for profile default')
    .option('-C, --repo <dir>', 'repository to work in', process.cwd())
    .option('--title <title>', 'short title (defaults to the first line of the prompt)')
    .option('--criteria <text>', 'acceptance criteria: what must hold for the work to be done')
    .option('--verify <command>', 'command the PM runs to verify integrated work')
    .option('--base <ref>', 'git ref to branch from (defaults to the current branch)')
    .option(
      '--on-base',
      'work directly on the base branch in the repository folder: no worktree, no branch, nothing to merge',
    )
    .addOption(
      new Option('--size <size>', 'task size; sets the soft context threshold').choices([
        'small',
        'medium',
        'large',
      ]),
    )
    .option(
      '--compact <pct>',
      'compact the conversation at this context % (0: never)',
      parseInteger,
    )
    .option('--soft <pct>', 'soft context threshold in percent', parseInteger)
    .option('--hard <pct>', 'hard context threshold in percent', parseInteger)
    .option(
      '--preset <ids>',
      `permission presets, comma-separated: ${PERMISSION_PRESETS.map((p) => p.id).join(', ')} or none (default ${DEFAULT_PRESET})`,
      parsePresets,
    )
    .option('--allow <rules...>', 'more tool rules the agent may use without asking');
}

/** The `POST /api/tasks` body for the parsed options; unset options are left to the server. */
export function taskInput(prompt: string, o: AddOptions): CreateTaskInput {
  return definedOnly({
    prompt,
    ...(o.pm || o.pmModel || o.pmEffort || o.worker
      ? {
          pm: {
            agentId: o.pm ?? 'claude',
            model: o.pmModel ?? null,
            effort: o.pmEffort ?? null,
            workers: (o.worker ?? [o.pm ?? 'claude']).map((entry) => {
              const at = entry.indexOf(':');
              return {
                agentId: at < 0 ? entry : entry.slice(0, at),
                models: [at < 0 ? null : entry.slice(at + 1)],
              };
            }),
          },
        }
      : {}),
    acceptance: o.criteria,
    verifyCommand: o.verify,
    repo: o.repo,
    title: o.title,
    baseRef: o.base,
    workspace: o.onBase ? ('base' as const) : undefined,
    size: o.size,
    compactPct: o.compact,
    softPct: o.soft,
    hardPct: o.hard,
    allowedTools: allowedTools(o.preset, o.allow),
  });
}

/** The parsed options of {@link withProfileOptions}. */
export interface AgentsOptions {
  models?: string;
  add?: AgentProvider;
  id?: string;
  model?: string;
  effort?: string;
}

/** Options of `hb agents`, which lists profiles and adds one for a CLI found here. */
export function withProfileOptions(command: Command): Command {
  return command
    .addOption(
      new Option('--add <provider>', 'add a profile for a CLI found on this machine').choices(
        AGENT_PROVIDERS,
      ),
    )
    .option('--models <id>', "list the models a profile's CLI offers")
    .option('--id <id>', 'profile id for --add (default: the command name)')
    .option('--model <model>', 'model for --add (default: the CLI default)')
    .option('--effort <level>', 'reasoning effort for --add (default: the CLI default)');
}

/** The `POST /agents` body `hb agents --add` sends for the CLI it found. */
export function profileInput(found: DetectedAgent, o: AgentsOptions): NewAgentProfile {
  return {
    id: o.id ?? found.command,
    provider: found.provider,
    command: found.command,
    model: o.model ?? null,
    effort: o.effort ?? null,
  };
}

/** Preset ids from a comma-separated list; throws on an unknown id. */
export function parsePresets(value: string): string[] {
  const ids = value
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id && id !== 'none');
  try {
    presetRules(ids);
  } catch (err) {
    throw new InvalidArgumentError((err as Error).message);
  }
  return ids;
}

/**
 * Rules to send, or `undefined` to let the server choose. `--allow` alone adds to the
 * default preset, so extra rules never silently take away the git commands.
 */
function allowedTools(presets?: string[], allow?: string[]): string[] | undefined {
  if (!presets && !allow) return undefined;
  return [...new Set([...presetRules(presets ?? [DEFAULT_PRESET]), ...(allow ?? [])])];
}

export function parseInteger(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n)) throw new InvalidArgumentError('not an integer');
  return n;
}

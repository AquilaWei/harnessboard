// SPDX-License-Identifier: Apache-2.0
import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import {
  profileInput,
  taskInput,
  withProfileOptions,
  withTaskOptions,
} from '../src/task-options.js';
import type { AddOptions, AgentsOptions } from '../src/task-options.js';

/** The request `hb add` would send for these arguments. */
const parse = (...args: string[]) => {
  const command = withTaskOptions(new Command('add').argument('<prompt...>')).exitOverride();
  command.parse([...args, 'fix the login'], { from: 'user' });
  return taskInput('fix the login', command.opts<AddOptions>());
};

/** The `PUT /tasks/:id/agents` body `hb models 3` would send for these arguments. */
describe('task options', () => {
  it('ask for the base workspace with --on-base', () => {
    expect(parse('--on-base', '-C', '/repo').workspace).toBe('base');
  });

  it('leave the workspace to the server without --on-base', () => {
    expect(parse('-C', '/repo')).not.toHaveProperty('workspace');
  });

  it('keep --base as the branch a --on-base task works on', () => {
    expect(parse('--on-base', '--base', 'develop', '-C', '/repo')).toMatchObject({
      workspace: 'base',
      baseRef: 'develop',
    });
  });

  it('pass --verify on as the verify command', () => {
    expect(parse('--verify', 'npm test', '-C', '/repo').verifyCommand).toBe('npm test');
  });

  it('pass --pm-model and --pm-effort on with the PM as the only worker', () => {
    expect(parse('--pm-model', 'opus', '--pm-effort', 'high', '-C', '/repo').pm).toEqual({
      agentId: 'claude',
      model: 'opus',
      effort: 'high',
      workers: [{ agentId: 'claude', models: [null] }],
    });
  });

  it('pass --worker entries on with their models', () => {
    expect(parse('--worker', 'codex:gpt-x', 'claude', '-C', '/repo').pm?.workers).toEqual([
      { agentId: 'codex', models: ['gpt-x'] },
      { agentId: 'claude', models: [null] },
    ]);
  });

  it('leave the PM to the server without PM options', () => {
    expect(parse('-C', '/repo')).not.toHaveProperty('pm');
  });
});

const parseAdd = (...args: string[]) => {
  const command = withProfileOptions(new Command('agents')).exitOverride();
  command.parse(['--add', 'codex', ...args], { from: 'user' });
  const found = { provider: 'codex' as const, command: 'codex', version: '1', profileId: null };
  return profileInput(found, command.opts<AgentsOptions>());
};

describe('agents --add options', () => {
  it('send --effort as the profile effort', () => {
    expect(parseAdd('--effort', 'medium')).toEqual({
      id: 'codex',
      provider: 'codex',
      command: 'codex',
      model: null,
      effort: 'medium',
    });
  });

  it('leave the effort to the CLI without --effort', () => {
    expect(parseAdd('--id', 'cx', '--model', 'gpt-6-sol')).toEqual({
      id: 'cx',
      provider: 'codex',
      command: 'codex',
      model: 'gpt-6-sol',
      effort: null,
    });
  });
});

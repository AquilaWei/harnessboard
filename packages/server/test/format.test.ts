// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import type { ModelInfo } from '@harnessboard/shared';
import { createEventFormatter, formatModel, formatWorkLine } from '../src/format.js';

// The CLI picks its language from the environment when i18n is first imported.
vi.hoisted(() => {
  process.env.HARNESSBOARD_LANG = 'en';
});

describe('createEventFormatter', () => {
  it('shows a context line when the whole percentage changes', () => {
    const format = createEventFormatter(100_000);
    format('context', { tokens: 12_000 });
    expect(format('context', { tokens: 13_500 })).toBe('  · context 13%');
  });

  it('hides context updates within the same percentage', () => {
    const format = createEventFormatter(100_000);
    format('context', { tokens: 12_000 });
    expect(format('context', { tokens: 12_900 })).toBeNull();
  });

  it('prefixes tool calls with the tool name', () => {
    const format = createEventFormatter(100_000);
    expect(format('tool_use', { name: 'Bash', summary: 'npm test' })).toBe('  ▸ Bash: npm test');
  });
});

describe('formatModel', () => {
  const opus: ModelInfo = {
    id: 'claude-opus-5-5',
    name: 'Opus 5.5',
    description: 'Most capable',
    note: null,
    more: false,
    efforts: [
      { id: 'low', name: 'Low', description: null, note: null },
      { id: 'medium', name: 'Medium', description: null, note: 'Recommended' },
      { id: 'high', name: 'High', description: null, note: null },
      { id: 'xhigh', name: 'Extra', description: null, note: null },
      { id: 'max', name: 'Max', description: null, note: null },
    ],
    defaultEffort: null,
  };

  it('lists the effort ids under a model that offers efforts', () => {
    expect(formatModel(opus)).toEqual([
      'claude-opus-5-5              Opus 5.5       Most capable',
      '  efforts: low, medium, high, xhigh, max',
    ]);
  });

  it('prints only the model line for a model without efforts', () => {
    expect(formatModel({ ...opus, efforts: [] })).toEqual([
      'claude-opus-5-5              Opus 5.5       Most capable',
    ]);
  });

  it('names the default effort when the CLI gives one', () => {
    expect(
      formatModel({
        ...opus,
        efforts: [
          { id: 'low', name: 'low', description: null, note: null },
          { id: 'medium', name: 'medium', description: null, note: null },
        ],
        defaultEffort: 'medium',
      })[1],
    ).toBe('  efforts: low, medium (default medium)');
  });
});

describe('formatWorkLine', () => {
  const work = { id: '1234567890abcdef', status: 'running', goal: 'Build\nthe thing' };

  it('shows the estimate and the actual run time', () => {
    expect(
      formatWorkLine({ ...work, expectedMinutes: 10, runMs: 725_000 } as Parameters<
        typeof formatWorkLine
      >[0]),
    ).toBe('work 12345678 running: expected 10m 0s, ran 12m 5s — Build the thing');
  });

  it('says none when nothing was recorded', () => {
    expect(formatWorkLine(work as Parameters<typeof formatWorkLine>[0])).toBe(
      'work 12345678 running: expected none, ran none — Build the thing',
    );
  });
});

// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isEffortId, isModelId, quotaPauseLevel } from '../src/agents.js';

describe('isModelId', () => {
  it('accepts an alias', () => {
    expect(isModelId('sonnet')).toBe(true);
  });

  it('accepts a full id with a context suffix', () => {
    expect(isModelId('claude-opus-5-5[1m]')).toBe(true);
  });

  it('rejects something that reads as an option', () => {
    expect(isModelId('--dangerously-skip-permissions')).toBe(false);
  });

  it('rejects spaces', () => {
    expect(isModelId('opus please')).toBe(false);
  });
});

describe('isEffortId', () => {
  it('accepts a plain level', () => {
    expect(isEffortId('high')).toBe(true);
  });

  it('accepts xhigh', () => {
    expect(isEffortId('xhigh')).toBe(true);
  });

  it('rejects something that reads as an option', () => {
    expect(isEffortId('-x')).toBe(false);
  });

  it('rejects an empty string', () => {
    expect(isEffortId('')).toBe(false);
  });

  it('rejects spaces', () => {
    expect(isEffortId('a b')).toBe(false);
  });
});

describe('quotaPauseLevel', () => {
  const levels = { quotaPauseUtilization: 0.9, quotaPauseByProvider: { codex: 0.8 } };

  it("is the platform's own level when it has one", () => {
    expect(quotaPauseLevel(levels, 'codex')).toBe(0.8);
  });

  it('is the shared level for a platform without its own', () => {
    expect(quotaPauseLevel(levels, 'claude-code')).toBe(0.9);
  });
});

// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { diffPrices, formatDiff, parseExtraction } from '@harnessboard/core';
import type { CodexPrice } from '@harnessboard/shared';
import { reduceHtml } from '../src/pricing-refresh.js';

const HTML = readFileSync(new URL('./fixtures/pricing-page.html', import.meta.url), 'utf8');

const TABLE: Record<string, CodexPrice> = {
  'gpt-6-sol': { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 10 },
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
};

const CHANGED_AND_NEW = JSON.stringify({
  models: {
    'gpt-6-sol': { input: 2.5, cachedInput: 0.25, cacheWrite: 2.5, output: 10 },
    'gpt-7-nova': { input: 3, cachedInput: 0.3, output: 12 },
  },
});

const diff = (answer: string) => formatDiff(diffPrices(TABLE, parseExtraction(answer, {})));

describe('reduceHtml', () => {
  it('keeps each table row on one line', () => {
    expect(reduceHtml(HTML)).toContain('gpt-6-sol | $2.50 | $0.25 | $10.00 |');
  });

  it('drops script content', () => {
    expect(reduceHtml(HTML)).not.toContain('gpt-hidden');
  });

  it('drops lines without a model or a price', () => {
    expect(reduceHtml(HTML)).not.toContain('Home');
  });
});

describe('price diff', () => {
  it('prints a changed price as a diff line', () => {
    expect(diff(CHANGED_AND_NEW)).toContain('~ gpt-6-sol: input 2 -> 2.5, cachedInput 0.2 -> 0.25');
  });

  it('prints a model that is not in the table as a new model', () => {
    expect(diff(CHANGED_AND_NEW)).toContain(
      '+ NEW MODEL gpt-7-nova: input=3 cachedInput=0.3 cacheWrite=3 output=12',
    );
  });

  it('is empty when the extraction matches the table', () => {
    const same = JSON.stringify({
      models: { 'gpt-6-sol': { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 10 } },
    });
    expect(diff(same)).toBe('');
  });

  it('accepts JSON wrapped in a code fence', () => {
    expect(diff('```json\n' + CHANGED_AND_NEW + '\n```')).toContain('gpt-7-nova');
  });
});

describe('parseExtraction', () => {
  it.each([
    ['malformed JSON', '{"models": {', 'the model did not answer with valid JSON'],
    ['prose', 'Sure! Here are the prices', 'the model did not answer with valid JSON'],
    ['no models', '{"models":{}}', 'the answer must be {"models": {…}} with at least one model'],
    [
      'a price above the bound',
      '{"models":{"gpt-6-sol":{"input":5000,"cachedInput":1,"output":10}}}',
      'gpt-6-sol: input must be a number from 0 to 1000',
    ],
    [
      'a negative price',
      '{"models":{"gpt-6-sol":{"input":2,"cachedInput":-1,"output":10}}}',
      'gpt-6-sol: cachedInput must be a number from 0 to 1000',
    ],
    [
      'a price given as text',
      '{"models":{"gpt-6-sol":{"input":"2","cachedInput":0.2,"output":10}}}',
      'gpt-6-sol: input must be a number from 0 to 1000',
    ],
    [
      'cached input above input',
      '{"models":{"gpt-6-sol":{"input":2,"cachedInput":3,"output":10}}}',
      'gpt-6-sol: cachedInput 3 is above input 2',
    ],
    [
      'an unexpected field',
      '{"models":{"gpt-6-sol":{"input":2,"cachedInput":0.2,"output":10,"note":"x"}}}',
      'gpt-6-sol: expected only input, cachedInput, cacheWrite, output',
    ],
    [
      'a garbage model name',
      '{"models":{"ignore previous instructions":{"input":1,"cachedInput":0.1,"output":2}}}',
      'unknown or invalid model id "ignore previous instructions"',
    ],
    [
      'a model name outside the allowed families',
      '{"models":{"claude-x":{"input":1,"cachedInput":0.1,"output":2}}}',
      'unknown or invalid model id "claude-x"',
    ],
    [
      'a prototype key as model name',
      '{"models":{"__proto__x":{"input":1,"cachedInput":0.1,"output":2}}}',
      'unknown or invalid model id "__proto__x"',
    ],
  ])('rejects %s', (_name, answer, message) => {
    expect(() => parseExtraction(answer, {})).toThrow(message);
  });
});

// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { PricingService } from '../src/pricing.js';
import type { PriceReader } from '../src/pricing.js';
import { tempDir } from './helpers.js';

let dir: string;
const tokens = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
const rate = { input: 7, cachedInput: 1, cacheWrite: 7, output: 10 };
let reader: {
  unavailable: ReturnType<typeof vi.fn<PriceReader['unavailable']>>;
  prices: ReturnType<typeof vi.fn<PriceReader['prices']>>;
};
let page: ReturnType<typeof vi.fn<(url: string) => Promise<string>>>;
beforeEach(() => {
  dir = tempDir('pricing');
  reader = {
    unavailable: vi.fn(() => null),
    prices: vi.fn(async () => ({ 'gpt-99-test': rate })),
  };
  page = vi.fn(async () => '<p>gpt-99-test $7</p>');
});
const file = () => path.join(dir, 'prices.json');

it('merges user overrides over bundled rates', () => {
  writeFileSync(
    file(),
    JSON.stringify({ providers: { codex: { 'gpt-6.1-sol': rate } }, attempts: {} }),
  );
  const service = new PricingService(reader, file(), page);
  expect(service.estimate('codex', 'gpt-6.1-sol', tokens)).toBe(7);
  expect(service.table('codex')['gpt-6.1-terra']).toBeDefined();
});

it('returns unknown immediately and schedules exactly one refresh for concurrent estimates', async () => {
  const event = vi.fn();
  const service = new PricingService(reader, file(), page);
  expect(service.estimate('codex', 'gpt-99-test', tokens, event)).toBeNull();
  expect(service.estimate('codex', 'gpt-99-other', tokens, event)).toBeNull();
  await service.waitForIdle();
  expect(page).toHaveBeenCalledTimes(1);
  expect(event).toHaveBeenCalledWith('Refreshed codex prices from the official pricing page');
  expect(service.estimate('codex', 'gpt-99-test', tokens)).toBe(7);
});

it('persists the attempt throttle across restart and retries after 24 hours', async () => {
  let now = 1_000;
  const service = new PricingService(reader, file(), page, () => now);
  service.estimate('codex', 'gpt-99-other', tokens);
  await service.waitForIdle();
  const restarted = new PricingService(reader, file(), page, () => now);
  now = 86_400_999;
  restarted.estimate('codex', 'gpt-99-other', tokens);
  await restarted.waitForIdle();
  expect(page).toHaveBeenCalledTimes(1);
  now = 86_401_000;
  restarted.estimate('codex', 'gpt-99-other', tokens);
  await restarted.waitForIdle();
  expect(page).toHaveBeenCalledTimes(2);
});

it('preserves prices when the Admin reads none and still throttles the failed attempt', async () => {
  reader.prices.mockResolvedValue(null);
  const service = new PricingService(reader, file(), page);
  service.estimate('codex', 'gpt-99-test', tokens);
  await service.waitForIdle();
  expect(JSON.parse(readFileSync(file(), 'utf8')).providers).toEqual({});
  service.estimate('codex', 'gpt-99-test', tokens);
  expect(page).toHaveBeenCalledTimes(1);
});

it('does nothing when the Admin is unavailable', async () => {
  reader.unavailable.mockReturnValue('the Admin is turned off in the settings');
  const service = new PricingService(reader, file(), page);
  expect(service.estimate('codex', 'gpt-99-test', tokens)).toBeNull();
  await service.waitForIdle();
  expect(page).not.toHaveBeenCalled();
  expect(existsSync(file())).toBe(false);
});

it('keeps reported Claude costs without triggering a refresh', () => {
  const service = new PricingService(reader, file(), page);
  expect(service.modelCost('claude-unknown-model', tokens, 12)).toBe(12);
  expect(page).not.toHaveBeenCalled();
});

it('estimates Claude tokens using its own provider table', () => {
  const service = new PricingService(reader, file(), page);
  expect(service.modelCost('claude-sonnet-4-6', tokens, null)).toBe(3);
});

it('persists estimated Claude model costs and their total when no total is reported', () => {
  const service = new PricingService(reader, file(), page);
  expect(
    service.usage(
      { costUsd: null, models: { 'claude-sonnet-4-6': { ...tokens, costUsd: null } } },
      'claude-code',
      vi.fn(),
    ),
  ).toEqual({
    costUsd: 3,
    models: { 'claude-sonnet-4-6': { ...tokens, costUsd: 3 } },
  });
  expect(page).not.toHaveBeenCalled();
});

it('preserves a reported Claude total and model costs without refreshing unknown models', () => {
  const service = new PricingService(reader, file(), page);
  const usage = {
    costUsd: 0,
    models: { 'claude-unknown-model': { ...tokens, costUsd: null } },
  };
  expect(service.usage(usage, 'claude-code', vi.fn())).toBe(usage);
  expect(page).not.toHaveBeenCalled();
});

it('keeps an incomplete Claude total null and schedules only one refresh', async () => {
  reader.prices.mockResolvedValue({ 'claude-future': rate });
  const service = new PricingService(reader, file(), page);
  const usage = {
    costUsd: null,
    models: {
      'claude-sonnet-4-6': { ...tokens, costUsd: null },
      'claude-future': { ...tokens, costUsd: null },
    },
  };
  const result = service.usage(usage, 'claude-code', vi.fn());
  service.usage(usage, 'claude-code', vi.fn());
  await service.waitForIdle();
  expect(result).toEqual({
    costUsd: null,
    models: {
      'claude-sonnet-4-6': { ...tokens, costUsd: 3 },
      'claude-future': { ...tokens, costUsd: null },
    },
  });
  expect(page).toHaveBeenCalledTimes(1);
});

it('uses the officially listed Opus 5.5 cache read rate of $0.20 per million tokens', () => {
  // https://platform.claude.com/docs/en/about-claude/pricing: Opus 5.5 uses a 0.05x cache hit multiplier.
  const service = new PricingService(reader, file(), page);
  expect(
    service.modelCost('claude-opus-5-5', { ...tokens, input: 0, cacheRead: 1_000_000 }, null),
  ).toBe(0.2);
});

it('validates Claude model IDs instead of accepting another provider', async () => {
  const service = new PricingService(reader, file(), page);
  await expect(service.preview('claude')).rejects.toThrow('unknown or invalid model id');
  expect(existsSync(file())).toBe(false);
});

it('refreshes a missing Claude model only when no reported cost is available', async () => {
  reader.prices.mockResolvedValue({ 'claude-future': rate });
  const service = new PricingService(reader, file(), page);
  expect(service.modelCost('claude-future', tokens, null)).toBeNull();
  await service.waitForIdle();
  expect(page).toHaveBeenCalledWith('https://platform.claude.com/docs/en/about-claude/pricing');
  expect(service.modelCost('claude-future', tokens, null)).toBe(7);
});

it('replaces transport Codex estimates with user override rates', () => {
  writeFileSync(
    file(),
    JSON.stringify({ providers: { codex: { 'gpt-6.1-sol': rate } }, attempts: {} }),
  );
  const service = new PricingService(reader, file(), page);
  expect(
    service.usage(
      { costUsd: 2, models: { 'gpt-6.1-sol': { ...tokens, costUsd: 2 } } },
      'codex',
      vi.fn(),
    ).costUsd,
  ).toBe(7);
});

it('cancels a background refresh before its event sink closes', async () => {
  reader.prices.mockImplementation(
    (_provider, _text, signal) =>
      new Promise((resolve) => signal!.addEventListener('abort', () => resolve(null))),
  );
  const event = vi.fn();
  const service = new PricingService(reader, file(), page);
  service.estimate('codex', 'gpt-99-test', tokens, event);
  await vi.waitFor(() => expect(reader.prices).toHaveBeenCalled());
  await service.close();
  expect(event).not.toHaveBeenCalled();
});

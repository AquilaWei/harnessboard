// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Settings } from '@harnessboard/shared';
import { SettingsDialog } from '../src/components/SettingsDialog';
import '../src/i18n';

const api = vi.hoisted(() => ({
  security: vi.fn(() =>
    Promise.resolve({
      settings: { agentId: 'claude', model: null, effort: null },
      floor: [],
      entries: [],
      recent: [],
      handoffs: [],
      batches: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
  ),
  admin: vi.fn(() =>
    Promise.resolve({
      settings: { agentId: 'claude', model: null, effort: null },
      running: null,
      queued: 0,
      recent: [],
      jobs: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
  ),
  agents: vi.fn(),
  detectAgents: vi.fn(),
  pairingSetup: vi.fn(),
  devices: vi.fn(),
  createPairing: vi.fn(),
  startTailscale: vi.fn(),
  revokeDevice: vi.fn(),
  saveSettings: vi.fn(),
}));
vi.mock('../src/api', () => ({ api }));
// happy-dom has no canvas; the QR image's content does not matter here.
vi.mock('qrcode', () => ({ default: { toDataURL: () => Promise.resolve('data:image/png;qr') } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const settings = {
  tokenSpike: { enabled: true, windowSeconds: 60, maxTokens: 100_000 },
  maxConcurrent: 2,
  quotaPauseUtilization: 0.9,
  quotaPauseByProvider: {},
  defaultContextPolicy: { size: 'medium' },
  defaultReviewer: null,
  defaultImplementerFallback: null,
  allowedTools: [],
  reviewGuidelines: [],
  remoteHosts: ['pc.tailnet.ts.net'],
  androidAppFingerprints: [],
  security: { agentId: 'claude', model: null, effort: null },
  admin: { agentId: 'claude', model: null, effort: null },
} as unknown as Settings;

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  api.agents.mockResolvedValue([]);
  api.detectAgents.mockResolvedValue([]);
  api.pairingSetup.mockResolvedValue({
    tailscaleHost: 'pc.tailnet.ts.net',
    tailscale: 'running',
    canStartTailscale: true,
  });
  api.devices.mockResolvedValue([]);
  api.createPairing.mockResolvedValue({ code: 'abc', expiresAt: 0, host: 'pc.tailnet.ts.net' });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
});

const open = async () =>
  act(async () =>
    root.render(
      <SettingsDialog
        settings={settings}
        configFile={null}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    ),
  );

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;

describe('Settings: phone access', () => {
  it('shows no field for remote hosts', async () => {
    await open();
    expect(container.textContent).not.toContain('Remote hosts');
  });

  it('shows no tailscale serve command', async () => {
    await open();
    expect(container.textContent).not.toContain('tailscale serve');
  });

  it('shows no Android app block', async () => {
    await open();
    expect(container.querySelector('.android-app')).toBeNull();
  });

  it('shows the pairing QR code after Pair a phone', async () => {
    await open();
    await act(async () => button('Pair a phone').click());
    expect(container.querySelectorAll('img').length).toBe(1);
  });

  it('puts the host the server returned in the pairing address', async () => {
    await open();
    await act(async () => button('Pair a phone').click());
    expect(container.querySelector('.pairing .mono')!.textContent).toBe(
      'https://pc.tailnet.ts.net/#pair=abc',
    );
  });

  it('disables pairing and says Tailscale is not installed when it is missing', async () => {
    api.pairingSetup.mockResolvedValue({
      tailscaleHost: null,
      tailscale: 'missing',
      canStartTailscale: true,
    });
    await open();
    expect([button('Pair a phone').disabled, container.textContent]).toEqual([
      true,
      expect.stringContaining('not installed'),
    ]);
  });

  it('offers to start Tailscale when its service is stopped', async () => {
    api.pairingSetup.mockResolvedValue({
      tailscaleHost: null,
      tailscale: 'stopped',
      canStartTailscale: true,
    });
    await open();
    expect(button('Start Tailscale')).toBeDefined();
  });

  it('does not offer to start a stopped Tailscale where it cannot be started from here', async () => {
    api.pairingSetup.mockResolvedValue({
      tailscaleHost: null,
      tailscale: 'stopped',
      canStartTailscale: false,
    });
    await open();
    expect(button('Start Tailscale')).toBeUndefined();
  });

  it('shows the login address Start Tailscale returns', async () => {
    api.pairingSetup.mockResolvedValue({
      tailscaleHost: null,
      tailscale: 'needs-login',
      canStartTailscale: true,
    });
    api.startTailscale.mockResolvedValue({
      tailscale: 'needs-login',
      loginUrl: 'https://login.tailscale.com/a/1',
    });
    await open();
    await act(async () => button('Start Tailscale').click());
    expect(container.querySelector('a')!.getAttribute('href')).toBe(
      'https://login.tailscale.com/a/1',
    );
  });

  it('lists the paired devices', async () => {
    api.devices.mockResolvedValue([{ id: 1, name: 'My phone', lastSeenAt: 0 }]);
    await open();
    expect(container.querySelector('tbody td')!.textContent).toBe('My phone');
  });

  it('saves settings without touching remote hosts or fingerprints', async () => {
    api.saveSettings.mockResolvedValue(settings);
    await open();
    await act(async () => container.querySelector('form')!.requestSubmit());
    const sent = api.saveSettings.mock.calls[0]![0] as Record<string, unknown>;
    expect(['remoteHosts', 'androidAppFingerprints'].filter((k) => k in sent)).toEqual([]);
  });
});

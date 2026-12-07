// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Security section of the settings dialog.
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
      entries: [
        {
          id: 'e1',
          kind: 'deny',
          prefix: 'git push --force',
          reason: 'Rewrites history.',
          createdAt: 1,
        },
      ],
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
  agentModels: vi.fn(),
  setAgentEffort: vi.fn(),
  detectAgents: vi.fn(),
  pairingSetup: vi.fn(),
  devices: vi.fn(),
  createPairing: vi.fn(),
  saveSettings: vi.fn(),
}));
vi.mock('../src/api', () => ({ api }));
// happy-dom has no canvas; the QR image's content does not matter here.
vi.mock('qrcode', () => ({ default: { toDataURL: () => Promise.resolve('data:image/png;qr') } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const settings = {
  tokenSpike: { enabled: true, windowSeconds: 60, maxTokens: 100_000 },
  maxConcurrent: 1,
  quotaPauseUtilization: 0.9,
  quotaPauseByProvider: { codex: 0.8 },
  defaultContextPolicy: { size: 'medium' },
  defaultReviewer: null,
  defaultImplementerFallback: null,
  allowedTools: [],
  reviewGuidelines: [],
  remoteHosts: [],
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
  api.agents.mockResolvedValue([
    {
      id: 'claude',
      profile: { provider: 'claude-code', command: 'claude', model: null },
      ok: true,
    },
    {
      id: 'boxed',
      profile: { provider: 'codex', command: 'codex', model: null, sandbox: 'docker' },
      ok: true,
    },
  ]);
  api.agentModels.mockResolvedValue([]);
  api.detectAgents.mockResolvedValue([]);
  api.pairingSetup.mockResolvedValue({
    tailscaleHost: null,
    tailscale: 'missing',
    canStartTailscale: false,
  });
  api.devices.mockResolvedValue([]);
  api.saveSettings.mockResolvedValue(settings);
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

const securitySelect = () =>
  [...container.querySelectorAll('label')]
    .find((label) => label.textContent?.startsWith('Agent profile'))!
    .querySelector('select')!;

const submit = async () => {
  await act(async () => container.querySelector('form')!.requestSubmit());
};

describe('Settings: Security', () => {
  it('shows the tokens Security used', async () => {
    await open();
    expect(container.querySelector('[aria-label="Security"]')!.textContent).toContain(
      '0 model calls, 0 tokens',
    );
  });

  it('shows what Security learned', async () => {
    await open();
    expect(container.querySelector('[aria-label="Security"]')!.textContent).toContain(
      'git push --force',
    );
  });

  it('does not offer a sandboxed profile', async () => {
    await open();
    expect([...securitySelect().options].map((o) => o.value)).toEqual(['', 'claude']);
  });

  it('saves Security turned off', async () => {
    await open();
    act(() => {
      securitySelect().value = '';
      securitySelect().dispatchEvent(new Event('change', { bubbles: true }));
    });
    await submit();
    expect(api.saveSettings.mock.calls[0]![0].security).toEqual({
      agentId: null,
      model: null,
      effort: null,
    });
  });
});

// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Admin section of the settings dialog.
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
      recent: [
        {
          ts: 1,
          kind: 'pricing',
          summary: 'codex',
          outcome: 'done',
          detail: '12 models',
        },
      ],
      jobs: 3,
      tokens: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
  ),
  askAdmin: vi.fn(),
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
vi.mock('qrcode', () => ({ default: { toDataURL: () => Promise.resolve('data:image/png;qr') } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const settings = {
  tokenSpike: { enabled: true, windowSeconds: 60, maxTokens: 100_000 },
  maxConcurrent: 1,
  quotaPauseUtilization: 0.9,
  quotaPauseByProvider: {},
  defaultContextPolicy: { size: 'medium' },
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

const panel = () => container.querySelector('[aria-label="Admin"]')!;
const adminSelect = () => panel().querySelector('select')!;

describe('Settings: Admin', () => {
  it('lists its recent jobs', async () => {
    await open();
    expect(panel().textContent).toContain('price refresh (done) codex — 12 models');
  });

  it('shows the tokens the Admin used', async () => {
    await open();
    expect(panel().textContent).toContain('3 model turns, 1k tokens');
  });

  it('saves the Admin turned off', async () => {
    await open();
    act(() => {
      adminSelect().value = '';
      adminSelect().dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => container.querySelector('form')!.requestSubmit());
    expect(api.saveSettings.mock.calls[0]![0].admin).toEqual({
      agentId: null,
      model: null,
      effort: null,
    });
  });

  it("shows the Admin's answer to a question", async () => {
    api.askAdmin.mockResolvedValue({ answer: 'Task #3 is running.', snapshotAt: 'T1' });
    await open();
    const box = panel().querySelector('textarea')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(box, 'What is running?');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => panel().querySelector<HTMLButtonElement>('button')!.click());
    expect(panel().textContent).toContain('Task #3 is running.');
  });
});

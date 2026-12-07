// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Admin chat window opened from the header.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AdminView } from '@harnessboard/shared';
import { AdminChat } from '../src/components/AdminChat';
import '../src/i18n';

const api = vi.hoisted(() => ({ admin: vi.fn(), askAdmin: vi.fn() }));
vi.mock('../src/api', () => ({ api }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const view = (over: Partial<AdminView> = {}): AdminView => ({
  settings: { agentId: 'claude', model: null, effort: null },
  running: null,
  queued: 0,
  recent: [],
  chat: [],
  jobs: 0,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  ...over,
});

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
});

const open = async () =>
  act(async () => root.render(<AdminChat onClose={() => {}} onError={() => {}} />));

const type = (text: string) =>
  act(() => {
    const box = container.querySelector('textarea')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });

const enter = () =>
  act(async () => {
    container
      .querySelector('textarea')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });

it('shows the saved conversation', async () => {
  api.admin.mockResolvedValue(
    view({
      chat: [
        { ts: 1, role: 'user', text: 'What runs?' },
        { ts: 2, role: 'admin', text: 'Task #3 is running.', snapshotAt: 'T1' },
      ],
    }),
  );
  await open();
  expect(container.textContent).toContain('What runs?');
  expect(container.textContent).toContain('Task #3 is running.');
});

it('shows upkeep jobs between the messages', async () => {
  api.admin.mockResolvedValue(
    view({
      recent: [
        { ts: 1, kind: 'naming', summary: '修正登入', outcome: 'done', detail: 'fix-login' },
      ],
    }),
  );
  await open();
  expect(container.textContent).toContain('branch name (done) 修正登入 — fix-login');
});

it('sends the typed question on Enter', async () => {
  api.admin.mockResolvedValue(view());
  api.askAdmin.mockResolvedValue({ answer: 'ok', snapshotAt: 'T1' });
  await open();
  type('What runs?');
  await enter();
  expect(api.askAdmin).toHaveBeenCalledWith('What runs?');
});

it('shows why a question got no answer', async () => {
  api.admin.mockResolvedValue(
    view({ chat: [{ ts: 1, role: 'error', text: 'the Admin is turned off in the settings' }] }),
  );
  await open();
  expect(container.textContent).toContain('No answer: the Admin is turned off in the settings');
});

it('disables the prompt while the Admin is off', async () => {
  api.admin.mockResolvedValue(view({ settings: { agentId: null, model: null, effort: null } }));
  await open();
  expect(container.querySelector('textarea')!.disabled).toBe(true);
});

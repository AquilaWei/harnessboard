// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LegacyTasks } from '../src/components/LegacyTasks';
import '../src/i18n';

const api = vi.hoisted(() => ({ legacyTasks: vi.fn(), deleteLegacyTasks: vi.fn() }));
vi.mock('../src/api', () => ({ api }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const old = [
  { id: 3, title: 'Loop task', status: 'review', repoPath: '/repo' },
  { id: 5, title: 'Kanban task', status: 'done', repoPath: '/repo' },
];

let root: Root;
let container: HTMLElement;
let onMessage: ReturnType<typeof vi.fn<(message: string) => void>>;

const render = async () => {
  await act(async () => root.render(<LegacyTasks onMessage={onMessage} />));
};
const button = (text: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent === text);

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  onMessage = vi.fn<(message: string) => void>();
  api.legacyTasks.mockResolvedValue(old);
  api.deleteLegacyTasks.mockResolvedValue({ backup: '/data/backups/before.db' });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
});

it('shows nothing when there are no old tasks', async () => {
  api.legacyTasks.mockResolvedValue([]);
  await render();
  expect(container.innerHTML).toBe('');
});

it('lists the old tasks with their ids and titles', async () => {
  await render();
  expect([...container.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
    '#3 Loop task /repo',
    '#5 Kanban task /repo',
  ]);
});

it('does not delete before the deletion is confirmed', async () => {
  await render();
  await act(async () => button('Delete them…')!.click());
  expect(api.deleteLegacyTasks).not.toHaveBeenCalled();
});

it('deletes the old tasks once confirmed', async () => {
  await render();
  await act(async () => button('Delete them…')!.click());
  await act(async () => button('Delete')!.click());
  expect(api.deleteLegacyTasks).toHaveBeenCalledOnce();
});

it('says where the backup went after deleting', async () => {
  await render();
  await act(async () => button('Delete them…')!.click());
  await act(async () => button('Delete')!.click());
  expect(onMessage).toHaveBeenCalledWith(
    'Deleted 2 old tasks. The database before the deletion is in /data/backups/before.db.',
  );
});

it('disappears after deleting', async () => {
  await render();
  await act(async () => button('Delete them…')!.click());
  await act(async () => button('Delete')!.click());
  expect(container.innerHTML).toBe('');
});

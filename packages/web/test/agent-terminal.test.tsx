// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The terminal beside the agent team tree.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StoredEvent, TaskView } from '@harnessboard/shared';
import { AgentTerminal } from '../src/components/AgentTerminal';
import '../src/i18n';

const api = vi.hoisted(() => ({ chat: vi.fn(), messageAgent: vi.fn() }));
vi.mock('../src/api', () => ({ api }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const task = {
  id: 1,
  status: 'running',
  workspace: 'worktree',
  latestSessionId: 'pm-session',
  pmQuestion: null,
  context: null,
  updatedAt: 1,
} as unknown as TaskView;

const prompt = (id: number, text: string): StoredEvent =>
  ({
    id,
    kind: 'pm_user_work',
    sessionId: null,
    ts: 1,
    data: { workId: 'w1', text },
  }) as StoredEvent;

let root: Root;
let container: HTMLElement;
beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  api.chat.mockResolvedValue([{ kind: 'agent', text: 'Spec is ready.' }]);
  api.messageAgent.mockResolvedValue({});
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
});

const show = (agent: string, events: StoredEvent[] = []) =>
  act(async () =>
    root.render(
      <AgentTerminal
        task={task}
        agent={agent}
        sessionEvents={[]}
        events={events}
        onSent={() => {}}
        onError={() => {}}
      />,
    ),
  );

/** Types `text` into the prompt line and presses a key there. */
async function type(text: string, key: { shiftKey?: boolean } = {}) {
  const box = container.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () =>
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...key })),
  );
}

it('sends the prompt to the selected worker on Enter', async () => {
  await show('w1');
  await type('Use a comma');
  expect(api.messageAgent).toHaveBeenCalledWith(1, 'w1', 'Use a comma');
});

it('starts a new line instead of sending on Shift+Enter', async () => {
  await show('w1');
  await type('Use a comma', { shiftKey: true });
  expect(api.messageAgent).not.toHaveBeenCalled();
});

it("shows a worker's prompt as waiting until it is delivered", async () => {
  await show('w1', [prompt(5, 'Use a comma')]);
  expect(container.textContent).toContain('Use a commawaiting for its turn to end');
});

it("shows a worker's prompt as delivered once it was given to the worker", async () => {
  await show('w1', [
    prompt(5, 'Use a comma'),
    {
      id: 6,
      kind: 'pm_user_work_done',
      sessionId: null,
      ts: 2,
      data: { eventId: 5, error: null },
    } as StoredEvent,
  ]);
  expect(container.textContent).toContain('Use a commadelivered');
});

it("shows the PM's conversation in the PM's terminal", async () => {
  await show('pm');
  expect(container.textContent).toContain('Spec is ready.');
});

it('sends a prompt typed to the PM to the PM', async () => {
  await show('pm');
  await type('Go ahead');
  expect(api.messageAgent).toHaveBeenCalledWith(1, 'pm', 'Go ahead');
});

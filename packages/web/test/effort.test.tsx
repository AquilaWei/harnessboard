// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentInfo, ModelInfo, Settings } from '@harnessboard/shared';
import { NewTaskDialog } from '../src/components/NewTaskDialog';
import '../src/i18n';

const api = vi.hoisted(() => ({
  agents: vi.fn(),
  agentModels: vi.fn(),
  createTask: vi.fn(),
  folders: vi.fn(),
  inspectFolder: vi.fn(),
}));
vi.mock('../src/api', () => ({ api }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const settings = {
  defaultContextPolicy: { size: 'medium' },
} as unknown as Settings;

const agents: AgentInfo[] = [
  {
    id: 'claude',
    profile: { provider: 'claude-code', command: 'claude', model: null },
    ok: true,
    version: '1',
    error: null,
  },
] as AgentInfo[];

const effort = (id: string, name: string, note: string | null = null) => ({
  id,
  name,
  description: null,
  note,
});

const models: ModelInfo[] = [
  {
    id: 'opus',
    name: 'Opus 5.5',
    description: null,
    note: null,
    more: false,
    efforts: [
      effort('low', 'Low'),
      effort('medium', 'Medium', 'Recommended'),
      effort('high', 'High'),
      effort('xhigh', 'Extra'),
      effort('max', 'Max', '3.5× or more usage'),
    ],
    defaultEffort: null,
  },
  {
    id: 'haiku',
    name: 'Haiku 5.5',
    description: null,
    note: null,
    more: false,
    efforts: [],
    defaultEffort: null,
  },
  {
    id: 'mini',
    name: 'Mini',
    description: null,
    note: null,
    more: false,
    efforts: [effort('low', 'low'), effort('medium', 'medium')],
    defaultEffort: 'medium',
  },
  {
    id: 'sonnet',
    name: 'Sonnet 5.5',
    description: null,
    note: null,
    more: false,
    efforts: [effort('low', 'Low'), effort('high', 'High')],
    defaultEffort: null,
  },
];

const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
};

const choose = (select: HTMLSelectElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
};

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  api.agents.mockResolvedValue(agents);
  api.agentModels.mockResolvedValue(models);
  api.createTask.mockResolvedValue({ id: 7 });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
});

const pmSelect = (label: string) =>
  [...container.querySelectorAll('label.field')]
    .find((field) => field.querySelector('span')?.textContent === label)
    ?.querySelector('select') ?? null;
const modelSelect = () => pmSelect('PM model')!;
const effortSelect = () => pmSelect('Reasoning effort');
const optionTexts = (s: HTMLSelectElement) => [...s.options].map((o) => o.textContent);

const openDialog = async () => {
  await act(async () =>
    root.render(<NewTaskDialog settings={settings} onClose={() => {}} onCreated={() => {}} />),
  );
  act(() => type(container.querySelector('textarea')!, 'Add a settings page'));
  act(() => type(container.querySelector<HTMLInputElement>('.input-row input')!, '/repo'));
};

const submit = async () => {
  await act(async () => container.querySelector('form')!.requestSubmit());
};

describe('effort selector', () => {
  it('lists Default and the chosen model’s efforts with their notes', async () => {
    await openDialog();
    act(() => choose(modelSelect(), 'opus'));
    expect(optionTexts(effortSelect()!)).toEqual([
      'Default',
      'Low',
      'Medium (Recommended)',
      'High',
      'Extra',
      'Max (3.5× or more usage)',
    ]);
  });

  it('names the default effort when the model gives one, raising its first letter', async () => {
    await openDialog();
    act(() => choose(modelSelect(), 'mini'));
    expect(optionTexts(effortSelect()!)).toEqual(['Default (Medium)', 'Low', 'Medium']);
  });

  it('names the profile’s effort as the default over the model’s', async () => {
    api.agents.mockResolvedValue([
      { ...agents[0]!, profile: { ...agents[0]!.profile, effort: 'high' } },
    ]);
    await openDialog();
    act(() => choose(modelSelect(), 'mini'));
    expect(optionTexts(effortSelect()!)).toEqual(['Default (High)', 'Low', 'Medium']);
  });

  it('is hidden for the profile default when the profile names no model', async () => {
    await openDialog();
    expect(effortSelect()).toBeNull();
  });

  it('is hidden for a model without efforts', async () => {
    await openDialog();
    act(() => choose(modelSelect(), 'haiku'));
    expect(effortSelect()).toBeNull();
  });

  it('sends the chosen effort when the task is created', async () => {
    await openDialog();
    act(() => choose(modelSelect(), 'opus'));
    act(() => choose(effortSelect()!, 'high'));
    await submit();
    expect(api.createTask.mock.calls[0]![0]).toMatchObject({
      pm: { model: 'opus', effort: 'high' },
    });
  });

  it('sends no effort after Default is chosen again', async () => {
    await openDialog();
    act(() => choose(modelSelect(), 'opus'));
    act(() => choose(effortSelect()!, 'high'));
    act(() => choose(effortSelect()!, ''));
    await submit();
    expect(api.createTask.mock.calls[0]![0]).toMatchObject({ pm: { effort: null } });
  });

  it('clears the effort when a model without efforts is chosen', async () => {
    await openDialog();
    act(() => choose(modelSelect(), 'opus'));
    act(() => choose(effortSelect()!, 'high'));
    act(() => choose(modelSelect(), 'haiku'));
    await submit();
    expect(api.createTask.mock.calls[0]![0]).toMatchObject({ pm: { effort: null } });
  });

  it('resets the effort when the new model does not offer it', async () => {
    await openDialog();
    act(() => choose(modelSelect(), 'opus'));
    act(() => choose(effortSelect()!, 'high'));
    act(() => choose(modelSelect(), 'mini'));
    await submit();
    expect(api.createTask.mock.calls[0]![0]).toMatchObject({ pm: { effort: null } });
  });

  it('keeps the effort when the new model offers it too', async () => {
    await openDialog();
    act(() => choose(modelSelect(), 'opus'));
    act(() => choose(effortSelect()!, 'high'));
    act(() => choose(modelSelect(), 'sonnet'));
    expect(effortSelect()!.value).toBe('high');
  });

  it('clears the effort when a model id is typed by hand', async () => {
    await openDialog();
    act(() => choose(modelSelect(), 'opus'));
    act(() => choose(effortSelect()!, 'high'));
    act(() => choose(modelSelect(), '__custom'));
    await submit();
    expect(api.createTask.mock.calls[0]![0]).toMatchObject({ pm: { effort: null } });
  });
});

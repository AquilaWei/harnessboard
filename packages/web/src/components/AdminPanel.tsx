// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AdminSettings, AdminView, AgentInfo } from '@harnessboard/shared';
import { api } from '../api';
import { formatTokens } from '../live';
import { ModelPicker } from './ModelPicker';

interface Props {
  value: AdminSettings;
  agents: AgentInfo[] | null;
  onChange: (value: AdminSettings) => void;
  onError: (message: string) => void;
}

/** Recent jobs shown; the server keeps more. */
const SHOWN = 10;

/**
 * The Admin's profile, model and effort (saved with the other settings) and its recent jobs.
 * Questions go to the Admin chat window in the header.
 */
export function AdminPanel({ value, agents, onChange, onError }: Props) {
  const { t } = useTranslation();
  const [view, setView] = useState<AdminView | null>(null);

  const load = useCallback(
    () => api.admin().then(setView, (e: Error) => onError(e.message)),
    [onError],
  );
  useEffect(() => void load(), [load]);

  // Only profiles that run on this computer can be the Admin.
  const local = (agents ?? []).filter((a) => a.profile.sandbox !== 'docker');
  const agent = local.find((a) => a.id === value.agentId);
  return (
    <section className="detail-section" aria-label={t('admin.title')}>
      <h3>{t('admin.title')}</h3>
      <div className="row">
        <label className="field">
          <span>{t('admin.agent')}</span>
          <select
            value={value.agentId ?? ''}
            onChange={(e) =>
              onChange({ agentId: e.target.value || null, model: null, effort: null })
            }
          >
            <option value="">{t('admin.off')}</option>
            {local.map((a) => (
              <option key={a.id} value={a.id}>
                {a.id}
              </option>
            ))}
          </select>
        </label>
        {agent && (
          <ModelPicker
            agent={agent}
            value={value.model}
            effort={value.effort}
            label={t('settingsForm.model')}
            onChange={(model, effort) => onChange({ ...value, model, effort })}
          />
        )}
      </div>
      <p className="hint">{t('admin.hint')}</p>
      {view && (
        <>
          {view.running && (
            <p className="hint">
              {t('admin.running', { kind: t(`admin.kinds.${view.running.kind}`) })}
            </p>
          )}
          <details>
            <summary>{t('admin.recent')}</summary>
            {view.recent.length ? (
              <ul>
                {view.recent
                  .slice(-SHOWN)
                  .reverse()
                  .map((job) => (
                    <li key={`${job.ts}-${job.kind}-${job.summary}`}>
                      {t(`admin.kinds.${job.kind}`)} ({t(`admin.outcomes.${job.outcome}`)}){' '}
                      <code>{job.summary}</code> — {job.detail}
                    </li>
                  ))}
              </ul>
            ) : (
              <p className="hint">{t('admin.noRecent')}</p>
            )}
          </details>
          <p className="hint">
            {t('admin.stats', {
              jobs: view.jobs,
              tokens: formatTokens(
                view.tokens.input +
                  view.tokens.output +
                  view.tokens.cacheRead +
                  view.tokens.cacheWrite,
              ),
            })}
          </p>
        </>
      )}
    </section>
  );
}

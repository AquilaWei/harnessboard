// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentInfo, SecuritySettings, SecurityView } from '@harnessboard/shared';
import { api } from '../api';
import { formatTokens } from '../live';
import { ModelPicker } from './ModelPicker';

interface Props {
  value: SecuritySettings;
  agents: AgentInfo[] | null;
  onChange: (value: SecuritySettings) => void;
  onError: (message: string) => void;
}

/** Recent decisions shown; the server keeps more. */
const SHOWN = 10;

/**
 * Security's profile, model and effort (saved with the other settings), and what it has
 * learned and decided, read-only: only Security itself changes its list.
 */
export function SecurityPanel({ value, agents, onChange, onError }: Props) {
  const { t } = useTranslation();
  const [view, setView] = useState<SecurityView | null>(null);

  useEffect(() => {
    let current = true;
    api.security().then(
      (v) => current && setView(v),
      (e: Error) => onError(e.message),
    );
    return () => {
      current = false;
    };
  }, [onError]);

  // Only profiles that run on this computer can be Security.
  const local = (agents ?? []).filter((a) => a.profile.sandbox !== 'docker');
  const agent = local.find((a) => a.id === value.agentId);
  return (
    <section className="detail-section" aria-label={t('security.title')}>
      <h3>{t('security.title')}</h3>
      <div className="row">
        <label className="field">
          <span>{t('security.agent')}</span>
          <select
            value={value.agentId ?? ''}
            onChange={(e) =>
              onChange({ agentId: e.target.value || null, model: null, effort: null })
            }
          >
            <option value="">{t('security.off')}</option>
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
      <p className="hint">{t('security.hint')}</p>
      {view && (
        <>
          <details>
            <summary>{t('security.floor')}</summary>
            <ul>
              {view.floor.map((rule) => (
                <li key={rule}>{rule}</li>
              ))}
            </ul>
          </details>
          <details>
            <summary>{t('security.entries')}</summary>
            {view.entries.length ? (
              <ul>
                {view.entries.map((entry) => (
                  <li key={entry.id}>
                    {t(`security.${entry.kind}`)} <code>{entry.prefix}</code> — {entry.reason}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="hint">{t('security.noEntries')}</p>
            )}
          </details>
          <details>
            <summary>{t('security.recent')}</summary>
            {view.recent.length ? (
              <ul>
                {view.recent
                  .slice(-SHOWN)
                  .reverse()
                  .map((d) => (
                    <li key={`${d.ts}-${d.taskId}-${d.summary}`}>
                      #{d.taskId} {t(`security.${d.behavior}`)} ({t(`security.sources.${d.source}`)}
                      ) <code>{d.summary}</code> — {d.reason}
                    </li>
                  ))}
              </ul>
            ) : (
              <p className="hint">{t('security.noRecent')}</p>
            )}
          </details>
          <p className="hint">
            {t('security.stats', {
              batches: view.batches,
              handoffs: view.handoffs.length,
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

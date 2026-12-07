// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AdminAnswer, AdminSettings, AdminView, AgentInfo } from '@harnessboard/shared';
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
 * The Admin's profile, model and effort (saved with the other settings), its recent jobs,
 * and a box to ask it about the board. Answers stay in page memory only.
 */
export function AdminPanel({ value, agents, onChange, onError }: Props) {
  const { t } = useTranslation();
  const [view, setView] = useState<AdminView | null>(null);
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [answers, setAnswers] = useState<(AdminAnswer & { question: string })[]>([]);

  const load = useCallback(
    () => api.admin().then(setView, (e: Error) => onError(e.message)),
    [onError],
  );
  useEffect(() => void load(), [load]);

  const ask = async () => {
    const text = question.trim();
    if (!text) return;
    setAsking(true);
    try {
      const answer = await api.askAdmin(text);
      setAnswers((current) => [...current, { ...answer, question: text }]);
      setQuestion('');
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setAsking(false);
      void load();
    }
  };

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
      {answers.map((a) => (
        <div key={a.snapshotAt}>
          <p>
            <strong>{t('admin.you')}</strong> {a.question}
          </p>
          <p className="admin-answer">{a.answer}</p>
          <p className="hint">{t('admin.snapshot', { at: a.snapshotAt })}</p>
        </div>
      ))}
      {/* Not a <form>: this panel sits inside the settings form. */}
      <div className="row">
        <label className="field">
          <span>{t('admin.question')}</span>
          <textarea
            rows={2}
            value={question}
            disabled={asking}
            onChange={(e) => setQuestion(e.target.value)}
          />
        </label>
        <button type="button" disabled={asking || !question.trim()} onClick={ask}>
          {asking ? t('admin.wait') : t('admin.ask')}
        </button>
      </div>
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

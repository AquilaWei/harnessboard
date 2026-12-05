// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { LegacyTask } from '@harnessboard/shared';
import { api } from '../api';

interface Props {
  /** Shows a short message: where the backup went, or why deleting failed. */
  onMessage: (message: string) => void;
}

/**
 * Tasks of the retired kanban and Loop workflows, which no longer load or run. They stay in
 * the database until the user deletes them here; the server backs the database up first.
 * Renders nothing when there are none.
 */
export function LegacyTasks({ onMessage }: Props) {
  const { t } = useTranslation();
  const [tasks, setTasks] = useState<LegacyTask[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.legacyTasks().then(setTasks, (e: Error) => onMessage(e.message));
  }, [onMessage]);

  if (tasks.length === 0) return null;

  const remove = async () => {
    setBusy(true);
    try {
      const { backup } = await api.deleteLegacyTasks();
      onMessage(t('legacy.deleted', { count: tasks.length, backup: backup ?? '-' }));
      setTasks([]);
    } catch (err) {
      onMessage((err as Error).message);
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <section className="legacy-notice" role="status">
      <strong>{t('legacy.title', { count: tasks.length })}</strong>
      <p>{t('legacy.body')}</p>
      <details>
        <summary>{t('legacy.list')}</summary>
        <ul>
          {tasks.map((task) => (
            <li key={task.id}>
              #{task.id} {task.title} <span className="hint mono">{task.repoPath}</span>
            </li>
          ))}
        </ul>
      </details>
      <div className="actions">
        {confirming ? (
          <>
            <span>{t('legacy.confirm', { count: tasks.length })}</span>
            <button
              type="button"
              className="btn danger"
              disabled={busy}
              onClick={() => void remove()}
            >
              {t('legacy.delete')}
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => setConfirming(false)}
            >
              {t('legacy.cancel')}
            </button>
          </>
        ) : (
          <button type="button" className="btn" onClick={() => setConfirming(true)}>
            {t('legacy.deleteAll')}
          </button>
        )}
      </div>
    </section>
  );
}

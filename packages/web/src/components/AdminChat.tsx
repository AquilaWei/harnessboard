// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { AdminChatEntry, AdminJob, AdminView } from '@harnessboard/shared';
import { api } from '../api';
import { Markdown } from './Markdown';

interface Props {
  onClose: () => void;
  onError: (message: string) => void;
}

/** How often the open window reads the Admin again, to show jobs and answers as they come. */
const POLL_MS = 3000;

type Line = { ts: number } & ({ chat: AdminChatEntry } | { job: AdminJob });

/**
 * The Admin's chat window: the user's questions and its answers, kept on the server, with
 * its upkeep jobs (prices, branch names, commit drafts) as lines between them. The Admin
 * works one job at a time, so a question waits while a job runs.
 */
export function AdminChat({ onClose, onError }: Props) {
  const { t } = useTranslation();
  const [view, setView] = useState<AdminView | null>(null);
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const end = useRef<HTMLDivElement>(null);

  const load = useCallback(
    () => api.admin().then(setView, (e: Error) => onError(e.message)),
    [onError],
  );
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  useEffect(() => {
    const close = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [onClose]);

  // Questions are already in the chat; the job list repeats them.
  const lines: Line[] = view
    ? [
        ...view.chat.map((chat) => ({ ts: chat.ts, chat })),
        ...view.recent.filter((j) => j.kind !== 'question').map((job) => ({ ts: job.ts, job })),
      ].sort((a, b) => a.ts - b.ts)
    : [];

  // A block body: scrollIntoView may return a promise, which React would take for a cleanup.
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'nearest' });
  }, [lines.length, sending]);

  const off = view !== null && !view.settings.agentId;
  const send = async () => {
    const text = message.trim();
    if (!text || sending || off) return;
    setSending(true);
    setMessage('');
    // The server records the question at once; read it back so it shows while the Admin works.
    window.setTimeout(() => void load(), 300);
    try {
      await api.askAdmin(text);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSending(false);
      void load();
    }
  };

  // Enter sends, as in a terminal; Shift+Enter starts a new line.
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <>
      <div className="scrim" onClick={onClose} />
      <section
        className="modal wide admin-chat"
        role="dialog"
        aria-modal="true"
        aria-labelledby="admin-chat"
      >
        <div className="admin-chat-head">
          <h2 id="admin-chat">{t('adminChat.title')}</h2>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('adminChat.close')}
          </button>
        </div>
        <div className="agent-terminal">
          <div className="terminal-output">
            {view && lines.length === 0 && <p className="hint">{t('adminChat.empty')}</p>}
            <ol className="chat-log">
              {lines.map((line, i) =>
                'chat' in line ? (
                  <ChatLine key={i} entry={line.chat} />
                ) : (
                  <JobLine key={i} job={line.job} />
                ),
              )}
              {view?.running && (
                <li className="chat-tool">
                  {t('admin.running', { kind: t(`admin.kinds.${view.running.kind}`) })}
                  {view.queued > 0 && ` ${t('adminChat.queued', { count: view.queued })}`}
                </li>
              )}
            </ol>
            <div ref={end} />
          </div>
          <div className="terminal-input">
            <span aria-hidden="true">›</span>
            <textarea
              rows={2}
              autoFocus
              value={message}
              disabled={sending || off}
              placeholder={off ? t('adminChat.off') : t('adminChat.placeholder')}
              onChange={(e) => setMessage(e.target.value)}
              onKeyDown={onKey}
              aria-label={t('adminChat.input')}
            />
          </div>
          <p className="hint">{sending ? t('admin.wait') : t('adminChat.hint')}</p>
        </div>
      </section>
    </>
  );
}

function ChatLine({ entry }: { entry: AdminChatEntry }) {
  const { t } = useTranslation();
  switch (entry.role) {
    case 'user':
      return (
        <li className="chat-user">
          <div className="chat-bubble">{entry.text}</div>
        </li>
      );
    case 'admin':
      return (
        <li className="chat-agent">
          <Markdown className="chat-bubble" text={entry.text} />
          {entry.snapshotAt && (
            <span className="chat-tag">{t('admin.snapshot', { at: entry.snapshotAt })}</span>
          )}
        </li>
      );
    case 'error':
      return <li className="chat-tool">{t('adminChat.noAnswer', { reason: entry.text })}</li>;
  }
}

function JobLine({ job }: { job: AdminJob }) {
  const { t } = useTranslation();
  return (
    <li className="chat-tool">
      {t(`admin.kinds.${job.kind}`)} ({t(`admin.outcomes.${job.outcome}`)}){' '}
      <code>{job.summary}</code> — {job.detail}
    </li>
  );
}

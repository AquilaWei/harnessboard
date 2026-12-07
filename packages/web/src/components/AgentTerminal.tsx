// SPDX-License-Identifier: Apache-2.0
import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChatEntry, StoredEvent, TaskView } from '@harnessboard/shared';
import { api } from '../api';
import { LogView } from './LogView';
import { Markdown } from './Markdown';

interface Props {
  task: TaskView;
  /** `pm`, or the work id of a worker or subagent. */
  agent: string;
  /** The agent's own session events (a worker's output). */
  sessionEvents: StoredEvent[];
  /** All loaded task events, for the prompts typed to a worker. */
  events: StoredEvent[];
  onSent: () => void;
  onError: (message: string) => void;
}

/**
 * A terminal beside the team tree for the selected agent: its output, and a prompt line.
 * The PM's terminal is the task conversation (and where its questions are answered); a
 * worker's prompt continues that worker's own conversation once its turn has ended.
 */
export function AgentTerminal({ task, agent, sessionEvents, events, onSent, onError }: Props) {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<ChatEntry[] | null>(null);
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [copied, setCopied] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const pm = agent === 'pm';

  // Read again whenever the task changes; live events update `updatedAt` while it replies.
  useEffect(() => {
    if (pm) api.chat(task.id).then(setEntries, (e: Error) => onError(e.message));
  }, [pm, task.id, task.updatedAt, task.status, onError]);

  // A block body: scrollIntoView may return a promise, which React would take for a cleanup.
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'nearest' });
  }, [entries?.length]);

  // The PM needs a conversation to continue; a worker always has one.
  const canSend = !pm || task.latestSessionId !== null;
  const delivered = new Map(
    events
      .filter((e) => e.kind === 'pm_user_work_done')
      .map((e) => {
        const data = e.data as { eventId: number; error: string | null };
        return [data.eventId, data.error] as const;
      }),
  );
  const prompts = pm
    ? []
    : events.filter(
        (e) => e.kind === 'pm_user_work' && (e.data as { workId: string }).workId === agent,
      );

  const send = async () => {
    if (!message.trim() || !canSend) return;
    setSending(true);
    try {
      await api.messageAgent(task.id, agent, message.trim());
      setMessage('');
      onSent();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSending(false);
    }
  };

  const copyOpen = async () => {
    try {
      await navigator.clipboard.writeText(`hb open ${task.id}`);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      onError(`hb open ${task.id}`);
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
    <section className="agent-terminal" aria-label={t('terminal.label')}>
      <div className="terminal-output">
        {pm ? (
          <>
            {entries?.length === 0 && <p className="hint">{t('terminal.emptyPm')}</p>}
            {task.pmQuestion && <Markdown text={task.pmQuestion.message} />}
            <ol className="chat-log">
              {entries?.map((entry, i) => (
                <ChatLine key={i} entry={entry} />
              ))}
            </ol>
          </>
        ) : (
          <>
            <LogView events={sessionEvents} window={task.context?.window ?? 1_000_000} />
            {prompts.length > 0 && (
              <ol className="chat-log">
                {prompts.map((p) => (
                  <li key={p.id} className="chat-user">
                    <div className="chat-bubble">{(p.data as { text: string }).text}</div>
                    <span className="chat-tag">
                      {!delivered.has(p.id)
                        ? t('terminal.waiting')
                        : (delivered.get(p.id) ?? t('terminal.delivered'))}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
        <div ref={end} />
      </div>
      <div className="terminal-input">
        <span aria-hidden="true">›</span>
        <textarea
          rows={2}
          value={message}
          disabled={!canSend || sending}
          placeholder={canSend ? t('terminal.placeholder') : t('terminal.unavailable')}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={onKey}
          aria-label={t('terminal.input')}
        />
      </div>
      <p className="hint">
        {pm ? t('terminal.hintPm') : t('terminal.hintWorker')}{' '}
        {/* hb open refuses a base task: it could not keep other agents out of the folder. */}
        {pm && task.workspace !== 'base' && (
          <button type="button" className="btn ghost" onClick={() => void copyOpen()}>
            {copied ? t('actions.copied') : t('actions.copyOpen')}
          </button>
        )}
      </p>
    </section>
  );
}

function ChatLine({ entry }: { entry: ChatEntry }) {
  const { t } = useTranslation();
  switch (entry.kind) {
    case 'user':
      return (
        <li className="chat-user">
          <div className="chat-bubble">{entry.text}</div>
        </li>
      );
    case 'agent':
      return (
        <li className="chat-agent">
          <Markdown className="chat-bubble" text={entry.text} />
        </li>
      );
    case 'end':
      return entry.reason === 'completed' ? null : (
        <li className="chat-tool">{t('terminal.ended', { reason: entry.reason })}</li>
      );
  }
}

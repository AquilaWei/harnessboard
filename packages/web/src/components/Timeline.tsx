// SPDX-License-Identifier: Apache-2.0
import { useTranslation } from 'react-i18next';
import type { TimelineEntry } from '@harnessboard/shared';
import { formatTokens } from '../live';
import { Markdown } from './Markdown';

const ROLE_ICONS = {
  pm: '📋',
  secretary: '📎',
  worker: '🛠',
} as const;

/**
 * The task's history as steps, so the harness's decisions are visible: who worked, when
 * context ran out, what was agreed and merged.
 */
export function Timeline({ entries }: { entries: TimelineEntry[] | null }) {
  const { t } = useTranslation();
  if (!entries) return null;
  if (entries.length === 0) return <p className="empty">{t('timeline.empty')}</p>;
  return (
    <ol className="timeline">
      {entries.map((entry, i) => (
        <Step key={i} entry={entry} />
      ))}
    </ol>
  );
}

function Step({ entry }: { entry: TimelineEntry }) {
  const { t, i18n } = useTranslation();
  const time = new Date(entry.ts).toLocaleTimeString(i18n.language, {
    hour: '2-digit',
    minute: '2-digit',
  });

  switch (entry.kind) {
    case 'session': {
      const s = entry.session;
      const reason = s.endReason ? t(`endReason.${s.endReason}`) : t('timeline.active');
      return (
        <li className={`step step-${s.role}`}>
          <StepHead
            icon={ROLE_ICONS[s.role]}
            title={t(`timeline.${s.role}`, { agent: s.agentId })}
            meta={`${reason} · ${formatTokens(s.contextTokens)} · ${time}`}
          />
          {entry.summary && (
            <details>
              <summary>{t('timeline.reply')}</summary>
              <Markdown className="reply" text={entry.summary} />
            </details>
          )}
        </li>
      );
    }
    case 'criteria':
      return (
        <li className="step">
          <StepHead
            icon="📋"
            title={t(entry.proposal.criteria ? 'timeline.criteria' : 'timeline.criteriaMissing')}
            meta={time}
          />
          <details>
            <summary>{t('timeline.reply')}</summary>
            <Markdown className="reply" text={entry.proposal.reply} />
          </details>
        </li>
      );
    case 'criteria_approved':
      return (
        <li className="step step-good">
          <StepHead icon="✓" title={t('timeline.criteriaApproved')} meta={time} />
          <Markdown className="reply" text={entry.approval.criteria} />
        </li>
      );
    case 'merge_conflict':
      return (
        <li className="step step-bad">
          <StepHead
            icon="⚠"
            title={t('timeline.mergeConflict', { base: entry.conflict.base })}
            meta={time}
          />
          <div className="reply mono">{entry.conflict.files.join('\n')}</div>
        </li>
      );
    case 'merged':
      return (
        <li className="step step-good">
          <StepHead
            icon="⇢"
            title={t('timeline.merged', { base: entry.merge.base })}
            meta={`${entry.merge.commit.slice(0, 8)} · ${time}`}
          />
        </li>
      );
    case 'permission_request': {
      const r = entry.request;
      return (
        <li className="step step-user">
          <StepHead
            icon="?"
            title={t('timeline.permissionRequest', { tool: r.toolName })}
            meta={time}
          />
          <pre className="reply">{r.summary}</pre>
        </li>
      );
    }
    case 'permission_decision': {
      const d = entry.decision;
      const key =
        d.actor === 'security'
          ? d.behavior === 'allow'
            ? 'permissionSecurityAllowed'
            : 'permissionSecurityDenied'
          : d.actor === 'secretary'
            ? d.behavior === 'allow'
              ? 'permissionSecretaryAllowed'
              : 'permissionSecretaryDenied'
            : d.actor === 'pm'
              ? d.behavior === 'allow'
                ? 'permissionPmAllowed'
                : 'permissionPmDenied'
              : d.behavior === 'deny'
                ? 'permissionDenied'
                : d.auto
                  ? 'permissionAuto'
                  : d.rules.length > 0
                    ? d.scope === 'global'
                      ? 'permissionAllowedGlobal'
                      : 'permissionAllowedRules'
                    : 'permissionAllowed';
      return (
        <li className={`step ${d.behavior === 'allow' ? 'step-good' : 'step-bad'}`}>
          <StepHead
            icon={d.behavior === 'allow' ? '✓' : '✗'}
            title={t(`timeline.${key}`, { tool: d.toolName, rules: d.rules.join(', ') })}
            meta={`${d.summary} · ${time}`}
          />
          {d.message && <p className="reply">{d.message}</p>}
        </li>
      );
    }
    case 'handoff':
      return (
        <li className="step">
          <StepHead icon="↻" title={t('timeline.handoff')} meta={time} />
          {entry.note && (
            <details>
              <summary>{t('timeline.note')}</summary>
              <Markdown className="reply" text={entry.note} />
            </details>
          )}
        </li>
      );
  }
}

function StepHead({ icon, title, meta }: { icon: string; title: string; meta: string }) {
  return (
    <div className="step-head">
      <span className="step-icon" aria-hidden>
        {icon}
      </span>
      <span className="step-title">{title}</span>
      <span className="step-meta">{meta}</span>
    </div>
  );
}

import type { ReactNode } from 'react';
import { useI18n } from '../i18n';
import type { TaskSummary } from '../types';
import { isAuthPauseReason, taskDisplayTitle } from '../utils/format';
import { SiteBadge } from './Controls';

export function TaskTable({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="tasks-table-wrap" role="region" tabIndex={0} aria-label={label}>
      <table className="tasks-table" aria-label={label}>
        {children}
      </table>
    </div>
  );
}

export function TaskSource({ task, history = false }: { task: TaskSummary; history?: boolean }) {
  const { t, tCode } = useI18n();
  const title = taskDisplayTitle(task);
  const reason = tCode(task.reason);
  return (
    <div className="tasks-path-cell">
      <div className="tasks-tag-row">
        {task.channel === 'files' ? (
          <span className="tasks-mini-tag dl-source-host" title={task.source_host}>
            {task.source_host}
          </span>
        ) : (
          <SiteBadge site={task.site} />
        )}
        <span className="tasks-mini-tag">{t(`kind.${task.kind}`)}</span>
        {task.kind === 'account' && (
          <span className="tasks-mini-tag">{t(`mode.${task.mode}`)}</span>
        )}
        {task.channel === 'gallery' && task.auth === 'cookie' && (
          <span className="tasks-mini-tag">{t('auth.cookie')}</span>
        )}
      </div>
      <div className="tasks-path-main" title={title}>
        {title}
      </div>
      {history && <code className="tasks-path-sub">{task.id.slice(0, 12)}</code>}
      {reason && (
        <div
          className={
            task.status === 'failed' || isAuthPauseReason(task.reason)
              ? 'tasks-row-error'
              : 'tasks-path-sub'
          }
          title={reason}
        >
          {reason}
        </div>
      )}
    </div>
  );
}

export function SaveTarget({ task }: { task: TaskSummary }) {
  const { t } = useI18n();
  if (task.channel === 'files')
    return (
      <div className="tasks-save-cell">
        <code className="tasks-path-sub" title={task.target}>
          files/{task.target}
        </code>
        <span className="muted">{task.plaintext ? 'HTTP' : 'HTTPS'}</span>
      </div>
    );
  const path = `galleries/${task.target}`;
  return (
    <div className="tasks-save-cell">
      <code className="tasks-path-sub" title={path}>
        {path}
      </code>
      <span className="muted">{t(`format.${task.output}`)}</span>
    </div>
  );
}

import { useEffect, useState } from 'react';
import { Check, Copy, RefreshCw } from 'lucide-react';
import { api, ApiError } from '../api/client';
import { useLatestRequest } from '../utils/polling';
import { useI18n } from '../i18n';
import type { TaskDetail, TaskEventLog, TaskItemDetail } from '../types';
import { formatBytes, formatTimestamp, summarizeCounts } from '../utils/format';
import { ErrorMessage, SiteBadge, StatusBadge } from './Controls';
import { Modal } from './Modal';
import { TaskProgress } from './TaskProgress';

interface TaskDetailModalProps {
  taskId: string | null;
  onClose: () => void;
}

type DetailTab = 'info' | 'items' | 'logs';

export function TaskDetailModal({ taskId, onClose }: TaskDetailModalProps) {
  const { lang, t, tCode } = useI18n();
  const [tab, setTab] = useState<DetailTab>('info');
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [items, setItems] = useState<TaskItemDetail[]>([]);
  const [logs, setLogs] = useState<TaskEventLog[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMoreItems, setHasMoreItems] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const load = useLatestRequest(async (signal, more: boolean = false) => {
    if (!taskId) return;
    setLoading(!more);
    setLoadingMore(more);
    setError(null);
    try {
      const offset = more ? items.length : 0;
      const [taskData, logData] = await Promise.all([
        api.getTask(taskId, offset, 100, signal),
        more ? null : api.getTaskLogs(taskId, { tail: 150 }, signal),
      ]);
      if (signal.aborted) return;
      setDetail(taskData);
      setItems((prev) => more ? [...prev, ...taskData.items] : taskData.items);
      setHasMoreItems(offset + taskData.items.length < summarizeCounts(taskData.counts).total);
      if (logData) setLogs(logData);
    } catch (err) {
      if (!signal.aborted) setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      if (!signal.aborted) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  });

  useEffect(() => {
    void load();
  }, [taskId, load]);

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1600);
    } catch {
      // Clipboard may be unavailable on non-HTTPS origins
    }
  };

  const summary = detail ? summarizeCounts(detail.counts) : null;

  return (
    <Modal
      open={Boolean(taskId)}
      title={t('detail.title')}
      wide
      onClose={onClose}
      footer={
        <>
          {taskId ? (
            <button
              type="button"
              className="button"
              onClick={() => void load()}
              disabled={loading}
            >
              <RefreshCw size={14} className={loading ? 'spin' : undefined} aria-hidden="true" />
              {t('common.refresh')}
            </button>
          ) : null}
          <button type="button" className="primary" onClick={onClose}>
            {t('common.close')}
          </button>
        </>
      }
    >
      <ErrorMessage message={error} onDismiss={() => setError(null)} />

      <div className="detail-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'info'}
          className={`tasks-tab${tab === 'info' ? ' active' : ''}`}
          onClick={() => setTab('info')}
        >
          {t('detail.tabInfo')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'items'}
          className={`tasks-tab${tab === 'items' ? ' active' : ''}`}
          onClick={() => setTab('items')}
        >
          {t('detail.tabItems', { count: summary?.total ?? items.length })}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'logs'}
          className={`tasks-tab${tab === 'logs' ? ' active' : ''}`}
          onClick={() => setTab('logs')}
        >
          {t('detail.tabLogs')}
        </button>
      </div>

      {loading && !detail ? <p className="muted">{t('common.loading')}</p> : null}

      {detail && tab === 'info' ? (
        <dl className="tasks-detail-list">
          <div>
            <dt>{t('detail.taskId')}</dt>
            <dd className="tasks-detail-id-row">
              <code>{detail.id}</code>
              <button
                type="button"
                className="button"
                onClick={() => void copyText('id', detail.id)}
              >
                {copiedKey === 'id' ? <Check size={13} /> : <Copy size={13} />}
                {copiedKey === 'id' ? t('common.copied') : t('common.copy')}
              </button>
            </dd>
          </div>
          <div>
            <dt>{t('detail.batchId')}</dt>
            <dd className="tasks-detail-id-row">
              <code>{detail.batch_id}</code>
              <button
                type="button"
                className="button"
                onClick={() => void copyText('batch', detail.batch_id)}
              >
                {copiedKey === 'batch' ? <Check size={13} /> : <Copy size={13} />}
                {copiedKey === 'batch' ? t('common.copied') : t('common.copy')}
              </button>
            </dd>
          </div>
          <div>
            <dt>{t('detail.sourceUrl')}</dt>
            <dd>
              <code>{detail.url}</code>
            </dd>
          </div>
          <div>
            <dt>{t('detail.siteAndKind')}</dt>
            <dd className="tasks-tag-row">
              <SiteBadge site={detail.site} />
              <span className="tasks-mini-tag">{t(`kind.${detail.kind}`)}</span>
              {detail.handle ? <span className="tasks-mini-tag">@{detail.handle}</span> : null}
            </dd>
          </div>
          <div>
            <dt>{t('detail.statusAndPhase')}</dt>
            <dd className="tasks-tag-row">
              <StatusBadge status={detail.status} />
              <span className="tasks-mini-tag">
                {t(`phase.${detail.phase}` as Parameters<typeof t>[0]) || detail.phase}
              </span>
            </dd>
          </div>
          {detail.reason ? (
            <div>
              <dt>{t('detail.pauseOrError')}</dt>
              <dd className={detail.status === 'failed' ? 'task-error' : undefined}>
                {tCode(detail.reason)} ({detail.reason})
              </dd>
            </div>
          ) : null}
          <div>
            <dt>{t('detail.modeAndRange')}</dt>
            <dd>
              {t(`mode.${detail.mode}`)}
              {detail.start || detail.end
                ? ` · ${formatTimestamp(detail.start, lang)} → ${formatTimestamp(detail.end, lang)}`
                : ''}
            </dd>
          </div>
          <div>
            <dt>{t('detail.mediaTypes')}</dt>
            <dd>{detail.media.map((m) => t(`media.${m}`)).join(' / ')}</dd>
          </div>
          <div>
            <dt>{t('detail.authMode')}</dt>
            <dd>{t(`auth.${detail.auth}`)}</dd>
          </div>
          <div>
            <dt>{t('detail.targetDir')}</dt>
            <dd>
              <code>galleries/{detail.target || ''}</code> · {t(`format.${detail.output}`)}
            </dd>
          </div>
          <div>
            <dt>{t('queue.colProgress')}</dt>
            <dd><TaskProgress task={detail} /></dd>
          </div>
          <div>
            <dt>{t('detail.retryInfo')}</dt>
            <dd>
              {t('queue.retriesCount', { count: detail.retries })}
              {detail.next_run > 0 ? ` · ${formatTimestamp(detail.next_run, lang)}` : ''}
            </dd>
          </div>
          <div>
            <dt>{t('detail.publishedPaths')}</dt>
            <dd>
              {detail.paths.length > 0 ? (
                <ul className="detail-paths">
                  {detail.paths.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              ) : (
                <span className="muted">{t('detail.noPaths')}</span>
              )}
            </dd>
          </div>
        </dl>
      ) : null}

      {detail && tab === 'items' ? (
        items.length === 0 ? (
          <p className="muted">{t('detail.itemsEmpty')}</p>
        ) : (
          <div>
            <div className="tasks-table-wrap">
              <table className="tasks-table">
                <thead>
                  <tr>
                    <th>{t('detail.itemOrdinal')}</th>
                    <th>{t('detail.itemName')}</th>
                    <th>{t('detail.itemState')}</th>
                    <th>{t('detail.itemSize')}</th>
                    <th>{t('detail.itemError')}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((it) => (
                    <tr key={it.item}>
                      <td data-label={t('detail.itemOrdinal')} className="tasks-num-cell">
                        {it.ordinal ?? '—'}
                      </td>
                      <td data-label={t('detail.itemName')}>
                        <div className="tasks-path-main">{it.name || it.item}</div>
                        <div className="tasks-path-sub">
                          {it.kind ? t(`media.${it.kind}` as Parameters<typeof t>[0]) : ''}
                          {it.page !== null ? ` · p.${it.page}` : ''}
                          {it.published ? ` · ${formatTimestamp(it.published, lang)}` : ''}
                        </div>
                      </td>
                      <td data-label={t('detail.itemState')}>
                        <span className="tasks-mini-tag">
                          {t(`itemState.${it.state}` as Parameters<typeof t>[0]) || it.state}
                        </span>
                      </td>
                      <td data-label={t('detail.itemSize')} className="tasks-num-cell">
                        {it.size > 0 ? formatBytes(it.size) : '—'}
                      </td>
                      <td data-label={t('detail.itemError')}>
                        {it.error ? (
                          <span className="tasks-row-error">{tCode(it.error)}</span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {hasMoreItems ? (
              <div className="modal-actions">
                <button
                  type="button"
                  className="button"
                  onClick={() => void load(true)}
                  disabled={loadingMore || loading}
                >
                  {loadingMore ? t('common.loading') : t('detail.loadMore')}
                </button>
              </div>
            ) : null}
          </div>
        )
      ) : null}

      {detail && tab === 'logs' ? (
        logs.length === 0 ? (
          <p className="muted">{t('detail.logsEmpty')}</p>
        ) : (
          <div className="detail-log-list">
            {logs.map((ev) => (
              <div key={ev.id} className="detail-log-row">
                <span className="detail-log-time">{formatTimestamp(ev.at, lang)}</span>
                <span>
                  {tCode(ev.code)}
                  {ev.item ? ` (${ev.item})` : ''}
                </span>
              </div>
            ))}
          </div>
        )
      ) : null}
    </Modal>
  );
}

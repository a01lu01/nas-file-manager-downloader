import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { api, ApiError } from '../api/client';
import { useLatestRequest } from '../utils/polling';
import { useI18n } from '../i18n';
import type { TaskDetail, TaskEventLog, TaskItemDetail } from '../types';
import { formatBytes, formatTimestamp, summarizeCounts } from '../utils/format';
import { TaskTable } from './TaskCells';
import { Tabs } from './Tabs';
import { Empty, ErrorMessage, RefreshButton, SiteBadge, StatusBadge } from './Controls';
import { Modal } from './Modal';
import { TaskProgress } from './TaskProgress';

interface TaskDetailModalProps {
  taskId: string | null;
  onRestart?: () => void;
  onClose: () => void;
}

type DetailTab = 'info' | 'items' | 'logs';

// Media Worker copy feedback is local to each value and survives a detail refresh.
function CopyValue({ value }: { value: string }) {
  const { t } = useI18n();
  const [notice, setNotice] = useState<'common.copied' | 'common.copyFailed' | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <dd className="tasks-detail-id-row">
      <code>{value}</code>
      <button
        type="button"
        className="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setNotice('common.copied');
          } catch {
            setNotice('common.copyFailed');
          }
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setNotice(null), 2500);
        }}
      >
        {notice === 'common.copied' ? (
          <Check size={14} aria-hidden="true" />
        ) : (
          <Copy size={14} aria-hidden="true" />
        )}
        <span role="status">{t(notice ?? 'common.copy')}</span>
      </button>
    </dd>
  );
}

export function TaskDetailModal({ taskId, onClose, onRestart }: TaskDetailModalProps) {
  const { lang, t, tCode } = useI18n();
  const [replacement, setReplacement] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<DetailTab>('info');
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [items, setItems] = useState<TaskItemDetail[]>([]);
  const [logs, setLogs] = useState<TaskEventLog[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMoreItems, setHasMoreItems] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
      setItems((prev) => (more ? [...prev, ...taskData.items] : taskData.items));
      setHasMoreItems(offset + taskData.items.length < summarizeCounts(taskData.counts).total);
      if (logData) setLogs(logData);
    } catch (err) {
      if (!signal.aborted)
        setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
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

  const summary = detail ? summarizeCounts(detail.counts) : null;

  return (
    <Modal
      open={Boolean(taskId)}
      title={t('detail.title')}
      wide
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <RefreshButton
            loading={loading}
            disabled={loadingMore || busy}
            onClick={() => void load()}
          />
          <button type="button" className="primary" disabled={busy} onClick={onClose}>
            {t('common.close')}
          </button>
        </>
      }
    >
      <ErrorMessage message={error} onDismiss={() => setError(null)} />

      <Tabs<DetailTab>
        label={t('detail.title')}
        value={tab}
        onChange={setTab}
        items={[
          { id: 'info', label: t('detail.tabInfo') },
          ...(detail?.channel === 'files'
            ? []
            : [
                {
                  id: 'items' as const,
                  label: t('detail.tabItems', { count: summary?.total ?? items.length }),
                },
              ]),
          { id: 'logs', label: t('detail.tabLogs') },
        ]}
      >
        {loading && !detail ? <Empty loading compact title={t('common.loading')} /> : null}

        {detail && tab === 'info' ? (
          <>
            <dl className="tasks-detail-list">
              <div>
                <dt>{t('detail.taskId')}</dt>
                <CopyValue value={detail.id} />
              </div>
              <div>
                <dt>{t('detail.batchId')}</dt>
                <CopyValue value={detail.batch_id} />
              </div>
              {detail.channel === 'files' ? (
                <>
                  <div>
                    <dt>{t('file.files')}</dt>
                    <dd>
                      {detail.source_host} · {detail.filename || '—'}
                    </dd>
                  </div>
                  <div>
                    <dt>{t('detail.targetDir')}</dt>
                    <dd>files/{detail.target}</dd>
                  </div>
                  <div>
                    <dt>{t('file.resumeLabel')}</dt>
                    <dd>
                      {t(
                        detail.resume_support === 'unknown'
                          ? 'file.unknownSupport'
                          : `file.${detail.resume_support}`
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>{t('file.verification')}</dt>
                    <dd>{t(`file.${detail.verification}`)}</dd>
                  </div>
                  {detail.expected_sha256 && (
                    <div>
                      <dt>{t('file.digest')}</dt>
                      <CopyValue value={detail.expected_sha256} />
                    </div>
                  )}
                  {detail.sha256 && (
                    <div>
                      <dt>SHA-256</dt>
                      <CopyValue value={detail.sha256} />
                    </div>
                  )}
                </>
              ) : (
                <>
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
                      {detail.handle ? (
                        <span className="tasks-mini-tag">@{detail.handle}</span>
                      ) : null}
                    </dd>
                  </div>
                </>
              )}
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
              {detail.channel === 'gallery' ? (
                <>
                  {Object.entries(detail.excluded ?? {}).map(([code, count]) => (
                    <div key={code}>
                      <dt>{t('file.excluded')}</dt>
                      <dd>
                        {tCode(code)} · {count}
                      </dd>
                    </div>
                  ))}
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
                </>
              ) : null}
              <div>
                <dt>{t('queue.colProgress')}</dt>
                <dd>
                  <TaskProgress task={detail} />
                </dd>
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
            {detail.channel === 'files' &&
              (detail.status === 'paused' || detail.status === 'failed') && (
                <fieldset className="dl-file-row" disabled={busy || loading}>
                  <legend>{t('file.restart')}</legend>
                  <label className="settings-field">
                    <span>{t('file.replace')}</span>
                    <input
                      autoComplete="off"
                      spellCheck={false}
                      value={replacement}
                      onChange={(e) => {
                        setConfirmed(false);
                        setReplacement(e.target.value);
                      }}
                    />
                  </label>
                  {/^(http:)/i.test(replacement.trim()) && (
                    <p className="task-error">{t('file.risk')}</p>
                  )}
                  <label className="add-check-label">
                    <input
                      type="checkbox"
                      checked={confirmed}
                      onChange={(e) => setConfirmed(e.target.checked)}
                    />
                    {t('file.confirm')}
                  </label>
                  <button
                    type="button"
                    className="danger"
                    disabled={!confirmed}
                    onClick={async () => {
                      setBusy(true);
                      setError(null);
                      try {
                        await api.restartFile(
                          detail.id,
                          detail.file_revision,
                          replacement.trim() || undefined
                        );
                        setReplacement('');
                        onRestart?.();
                        await load();
                      } catch (err) {
                        setError(tCode(err instanceof ApiError ? err.code : 'network_error'));
                      } finally {
                        setBusy(false);
                        setConfirmed(false);
                      }
                    }}
                  >
                    {t('file.restart')}
                  </button>
                </fieldset>
              )}
          </>
        ) : null}

        {detail && tab === 'items' ? (
          items.length === 0 ? (
            <Empty compact title={t('detail.itemsEmpty')} />
          ) : (
            <div>
              <TaskTable label={t('detail.itemName')}>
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
                        <div className="tasks-item-name">{it.name || it.item}</div>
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
              </TaskTable>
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
            <Empty compact title={t('detail.logsEmpty')} />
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
      </Tabs>
    </Modal>
  );
}
